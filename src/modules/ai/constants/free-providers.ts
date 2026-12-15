/** 서비스 키로 돌려쓰는 무료 AI 제공사. 모두 OpenAI 호환 /chat/completions를 제공한다. */
export interface FreeProvider {
  name: string;
  baseUrl: string;
  keyEnv: string;
  modelEnv: string;
  /** 모델 목록에 있으면 먼저 쓰고, 목록을 못 받으면 대신 쓰는 모델 */
  defaultModel: string;
  /** 유료 모델도 파는 중계라 무료 모델만 골라 쓴다 */
  freeOnly?: boolean;
}

/** 기본 순서. 요청마다 시작 위치를 돌려 부하를 나눈다. `<NAME>_MODEL` 환경변수로 모델을 하나로 고정할 수 있다. */
export const FREE_PROVIDERS: readonly FreeProvider[] = [
  {
    name: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyEnv: 'GEMINI_API_KEY',
    modelEnv: 'GEMINI_MODEL',
    defaultModel: 'gemini-2.5-flash',
  },
  {
    name: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    modelEnv: 'GROQ_MODEL',
    defaultModel: 'llama-3.3-70b-versatile',
  },
  {
    name: 'cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    keyEnv: 'CEREBRAS_API_KEY',
    modelEnv: 'CEREBRAS_MODEL',
    defaultModel: 'gpt-oss-120b',
  },
  {
    name: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    keyEnv: 'MISTRAL_API_KEY',
    modelEnv: 'MISTRAL_MODEL',
    defaultModel: 'mistral-small-latest',
  },
  {
    name: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    modelEnv: 'OPENROUTER_MODEL',
    defaultModel: '',
    freeOnly: true,
  },
];
