import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiErrorResponse } from '../../../common/swagger/swagger.decorators.js';
import { ChatCompletionDto } from '../dto/chat-completion.dto.js';
import { AiRelayService } from '../services/ai-relay.service.js';

/** 사용자 API 키가 없는 앱을 위한 무료 AI 중계 (계정 없이 IP별 한도) */
@ApiTags('AI')
@Throttle({ default: { limit: 20, ttl: 60_000 } })
@Controller('ai')
export class AiController {
  constructor(private readonly relay: AiRelayService) {}

  /** 무료 AI 상태 (설정된 제공사 이름) */
  @Get('status')
  status(): { providers: string[] } {
    return { providers: this.relay.available() };
  }

  /** OpenAI 호환 chat/completions. 무료 제공사를 돌려 가며 중계한다 */
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, '요청 값 검증 실패')
  @ApiErrorResponse(
    HttpStatus.TOO_MANY_REQUESTS,
    '요청 한도 초과 또는 모든 무료 AI가 바쁨',
  )
  @ApiErrorResponse(HttpStatus.BAD_GATEWAY, '무료 AI가 응답하지 않음')
  @ApiErrorResponse(
    HttpStatus.SERVICE_UNAVAILABLE,
    '무료 AI 키가 설정되지 않음',
  )
  @HttpCode(HttpStatus.OK)
  @Post('chat/completions')
  complete(@Body() dto: ChatCompletionDto, @Ip() ip: string): Promise<unknown> {
    return this.relay.complete(dto, ip);
  }
}
