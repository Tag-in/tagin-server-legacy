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

interface Attempt {
  provider: ReadyProvider;
  model: string;
}

interface Failure {
  attempt: string;
  status: number;
  detail: string;
}

interface ModelEntry {
  id: string;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
}

const TIMEOUT_MS = 45_000;
const COOLDOWN_MS = 60_000;
const DAY_SECONDS = 86_400;
const FREE_MODEL_TRIES = 4;
const FREE_LIST_TTL_MS = 10 * 60_000;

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
  private readonly freeModels = new Map<
    string,
    { ids: string[]; until: number }
  >();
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

    for (const attempt of await this.attempts(failures)) {
      const name = nameOf(attempt);

      try {
        return await this.send(attempt, dto);
      } catch (error) {
        const failure = this.toFailure(name, error);

        failures.push(failure);
        this.logger.warn(
          `무료 AI ${failure.attempt} 실패 (${failure.status}): ${failure.detail}`,
        );
        this.cooldownUntil.set(name, Date.now() + COOLDOWN_MS);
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

  /** 제공사·모델 시도 순서. 시작 위치를 돌리고, 최근 실패해 쉬는 중인 것은 뒤로 보낸다 */
  private async attempts(failures: Failure[]): Promise<Attempt[]> {
    const start = this.nextStart;

    this.nextStart += 1;

    const providers = rotate(this.providers, start);
    const attempts: Attempt[] = [];

    for (const provider of providers) {
      try {
        const models = await this.modelsOf(provider);
        const tried = rotate(models, start).slice(0, FREE_MODEL_TRIES);

        attempts.push(...tried.map((model) => ({ provider, model })));
      } catch (error) {
        failures.push(this.toFailure(provider.name, error));
      }
    }

    const now = Date.now();
    const isResting = (attempt: Attempt) =>
      (this.cooldownUntil.get(nameOf(attempt)) ?? 0) > now;

    return [
      ...attempts.filter((attempt) => !isResting(attempt)),
      ...attempts.filter(isResting),
    ];
  }

  /** 정한 모델이 있으면 그것을, 없으면 제공사의 무료·도구 지원 모델 목록을 쓴다 */
  private async modelsOf(provider: ReadyProvider): Promise<string[]> {
    if (provider.model !== '' || provider.listsFreeModels !== true) {
      return [provider.model];
    }

    const cached = this.freeModels.get(provider.name);

    if (cached !== undefined && cached.until > Date.now()) {
      return cached.ids;
    }

    const response = await fetch(`${provider.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${provider.key}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new UpstreamError(
        response.status,
        '무료 모델 목록을 받지 못했습니다',
      );
    }

    const body = (await response.json()) as { data?: ModelEntry[] };
    const ids = (body.data ?? [])
      .filter(isFreeWithTools)
      .map((entry) => entry.id);

    this.freeModels.set(provider.name, {
      ids,
      until: Date.now() + FREE_LIST_TTL_MS,
    });

    return ids;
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
    { provider, model }: Attempt,
    dto: ChatCompletionDto,
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      model,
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

  private toFailure(attempt: string, error: unknown): Failure {
    if (error instanceof UpstreamError) {
      return { attempt, status: error.status, detail: error.message };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return { attempt, status: 503, detail };
  }
}

function nameOf({ provider, model }: Attempt): string {
  return `${provider.name}/${model}`;
}

function rotate<T>(items: readonly T[], start: number): T[] {
  if (items.length === 0) {
    return [];
  }

  const offset = start % items.length;

  return [...items.slice(offset), ...items.slice(0, offset)];
}

function isFreeWithTools(entry: ModelEntry): boolean {
  const isFree =
    entry.pricing?.prompt === '0' && entry.pricing.completion === '0';
  const hasTools = entry.supported_parameters?.includes('tools') === true;

  return isFree && hasTools;
}

class UpstreamError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(detail);
  }
}
