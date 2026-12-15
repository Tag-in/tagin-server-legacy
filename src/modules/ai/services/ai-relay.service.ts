import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../../core/redis/redis.constants.js';
import {
  FREE_PROVIDERS,
  type FreeProvider,
} from '../constants/free-providers.js';
import type { ChatCompletionDto } from '../dto/chat-completion.dto.js';

interface ReadyProvider extends FreeProvider {
  key: string;
  model: string;
}

interface Failure {
  provider: string;
  status: number;
  detail: string;
}

const TIMEOUT_MS = 45_000;
const COOLDOWN_MS = 60_000;
const DAY_SECONDS = 86_400;

/**
 * 서비스가 가진 무료 AI 키로 OpenAI 호환 요청을 중계한다.
 * 키는 서버 환경변수에만 있고 응답·로그에 남기지 않는다.
 * 한 제공사가 실패(한도, 장애, 시간 초과, 요청 거부)하면 다음 제공사로 넘어간다.
 */
@Injectable()
export class AiRelayService {
  private readonly logger = new Logger(AiRelayService.name);
  private readonly providers: ReadyProvider[];
  private readonly dailyLimit: number;
  private readonly cooldownUntil = new Map<string, number>();
  private nextStart = 0;

  constructor(
    config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.dailyLimit = config.getOrThrow<number>('AI_DAILY_LIMIT');
    this.providers = FREE_PROVIDERS.flatMap((provider) => {
      const key = config.get<string>(provider.keyEnv) ?? '';
      const model =
        config.get<string>(provider.modelEnv) || provider.defaultModel;

      return key === '' ? [] : [{ ...provider, key, model }];
    });
  }

  /** 키가 설정된 제공사 이름 (키 값은 내보내지 않는다) */
  available(): string[] {
    return this.providers.map((provider) => provider.name);
  }

  async complete(dto: ChatCompletionDto, clientId: string): Promise<unknown> {
    if (this.providers.length === 0) {
      throw new ServiceUnavailableException(
        '무료 AI가 아직 설정되지 않았습니다.',
      );
    }

    await this.countDaily(clientId);

    const failures: Failure[] = [];

    for (const provider of this.order()) {
      try {
        return await this.send(provider, dto);
      } catch (error) {
        const failure = this.toFailure(provider, error);

        failures.push(failure);
        this.logger.warn(
          `무료 AI ${failure.provider} 실패 (${failure.status}): ${failure.detail}`,
        );

        if (failure.status === 429 || failure.status >= 500) {
          this.cooldownUntil.set(provider.name, Date.now() + COOLDOWN_MS);
        }
      }
    }

    if (failures.every((failure) => failure.status === 429)) {
      throw new HttpException(
        '무료 AI가 모두 바쁩니다. 잠시 뒤에 다시 시도해 주세요.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    throw new BadGatewayException(
      '무료 AI가 응답하지 않았습니다. 잠시 뒤에 다시 시도해 주세요.',
    );
  }

  /** 시작 위치를 돌리고, 쉬는 중인 제공사는 뒤로 보낸다 */
  private order(): ReadyProvider[] {
    const count = this.providers.length;
    const start = this.nextStart % count;

    this.nextStart = start + 1;

    const rotated = [
      ...this.providers.slice(start),
      ...this.providers.slice(0, start),
    ];
    const now = Date.now();
    const isResting = (provider: ReadyProvider) =>
      (this.cooldownUntil.get(provider.name) ?? 0) > now;

    return [
      ...rotated.filter((provider) => !isResting(provider)),
      ...rotated.filter(isResting),
    ];
  }

  private async countDaily(clientId: string): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    const key = `ai:daily:${day}:${clientId}`;
    const used = await this.redis.incr(key);

    if (used === 1) {
      await this.redis.expire(key, DAY_SECONDS);
    }

    if (used > this.dailyLimit) {
      throw new HttpException(
        `오늘 쓸 수 있는 무료 AI 요청(${this.dailyLimit}회)을 모두 썼습니다. 내일 다시 쓰거나 내 API 키를 연결해 주세요.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async send(
    provider: ReadyProvider,
    dto: ChatCompletionDto,
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      model: provider.model,
      messages: dto.messages,
    };

    if (dto.tools !== undefined && dto.tools.length > 0) {
      body.tools = dto.tools;
    }

    const response = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.key}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');

      throw new UpstreamError(response.status, detail.slice(0, 200));
    }

    return response.json();
  }

  private toFailure(provider: ReadyProvider, error: unknown): Failure {
    if (error instanceof UpstreamError) {
      return {
        provider: provider.name,
        status: error.status,
        detail: error.message,
      };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return { provider: provider.name, status: 503, detail };
  }
}

class UpstreamError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(detail);
  }
}
