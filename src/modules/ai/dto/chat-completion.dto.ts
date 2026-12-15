import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';

/** OpenAI 호환 chat/completions 요청. 모델은 서버가 제공사별로 정하므로 보내도 무시한다. */
export class ChatCompletionDto {
  /** 대화 메시지 (system, user, assistant, tool) */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(400)
  @IsObject({ each: true })
  messages: Record<string, unknown>[];

  /** 함수 도구 정의 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(64)
  @IsObject({ each: true })
  tools?: Record<string, unknown>[];

  /** 무시한다 (서버가 제공사별 모델을 쓴다) */
  @IsOptional()
  @IsString()
  model?: string;
}
