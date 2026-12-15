import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { ChatCompletionDto } from '../../dto/chat-completion.dto.js';
import { AiRelayService } from '../ai-relay.service.js';

describe('AiRelayService', () => {
  const fetchMock = vi.fn();
  const redis = { incr: vi.fn(), expire: vi.fn() };
  const dto: ChatCompletionDto = {
    model: 'client-model',
    messages: [{ role: 'user', content: '안녕' }],
    tools: [{ type: 'function', function: { name: 'list_pipelines' } }],
  };
  const reply = { choices: [{ message: { content: '안녕하세요' } }] };

  const create = (env: Record<string, unknown>) => {
    const values: Record<string, unknown> = {
      AI_DAILY_LIMIT: 3,
      GEMINI_MODEL: 'gemini-fixed',
      GROQ_MODEL: 'groq-fixed',
      MISTRAL_MODEL: 'mistral-fixed',
      ...env,
    };
    const config = {
      get: (key: string) => values[key],
      getOrThrow: (key: string) => values[key],
    };

    return new AiRelayService(
      config as unknown as ConfigService,
      redis as unknown as Redis,
    );
  };

  const respond = (status: number, body: unknown) =>
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(body), { status }),
    );

  beforeEach(() => {
    fetchMock.mockReset();
    redis.incr.mockReset().mockResolvedValue(1);
    redis.expire.mockReset().mockResolvedValue(1);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('키가 있는 제공사만 쓰고, 서버가 정한 모델로 요청한다', async () => {
    const service = create({ GROQ_API_KEY: 'groq-key' });
    respond(200, reply);

    await expect(service.complete(dto, '1.2.3.4')).resolves.toEqual(reply);

    expect(service.available()).toEqual(['groq']);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer groq-key');
    expect(JSON.parse(init.body)).toEqual({
      model: 'groq-fixed',
      messages: dto.messages,
      tools: dto.tools,
    });
  });

  it('한도에 걸린 제공사는 건너뛰고 다음 제공사의 답을 돌려준다', async () => {
    const service = create({ GEMINI_API_KEY: 'g', MISTRAL_API_KEY: 'm' });
    respond(429, { error: { message: 'quota' } });
    respond(200, reply);

    await expect(service.complete(dto, 'ip')).resolves.toEqual(reply);

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      'https://api.mistral.ai/v1/chat/completions',
    ]);
  });

  it('요청마다 시작 제공사를 돌리고, 쉬는 중인 제공사는 뒤로 미룬다', async () => {
    const service = create({ GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q' });
    respond(503, {});
    respond(200, reply);
    await service.complete(dto, 'ip');
    fetchMock.mockReset();
    respond(200, reply);

    await service.complete(dto, 'ip');

    expect(String(fetchMock.mock.calls[0]![0])).toContain('api.groq.com');
  });

  it('모든 제공사가 한도에 걸리면 429를 알린다', async () => {
    const service = create({ GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q' });
    respond(429, {});
    respond(429, {});

    await expect(service.complete(dto, 'ip')).rejects.toMatchObject({
      status: 429,
    });
  });

  it('응답이 모두 실패하면 502를 알리고 키를 메시지에 넣지 않는다', async () => {
    const service = create({ GEMINI_API_KEY: 'secret-key' });
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    const error = await service.complete(dto, 'ip').catch((caught) => caught);

    expect(error).toMatchObject({ status: 502 });
    expect(JSON.stringify(error.getResponse())).not.toContain('secret-key');
  });

  it('키가 하나도 없으면 503을 알린다', async () => {
    const service = create({});

    await expect(service.complete(dto, 'ip')).rejects.toMatchObject({
      status: 503,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('하루 한도를 넘으면 제공사를 부르지 않고 429를 알린다', async () => {
    const service = create({ GEMINI_API_KEY: 'g' });
    redis.incr.mockResolvedValueOnce(4);

    await expect(service.complete(dto, 'ip')).rejects.toMatchObject({
      status: 429,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('하루 첫 요청에 카운터 만료를 건다', async () => {
    const service = create({ GEMINI_API_KEY: 'g' });
    respond(200, reply);

    await service.complete(dto, 'ip');

    expect(redis.expire).toHaveBeenCalledWith(
      expect.stringMatching(/^ai:daily:\d{4}-\d{2}-\d{2}:ip$/),
      86_400,
    );
  });

  it('OpenRouter는 무료·도구 지원 모델 목록을 받아 실패한 모델 다음 모델로 넘어간다', async () => {
    const service = create({ OPENROUTER_API_KEY: 'or' });
    respond(200, {
      data: [
        {
          id: 'a:free',
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: ['tools'],
        },
        {
          id: 'paid',
          pricing: { prompt: '1', completion: '1' },
          supported_parameters: ['tools'],
        },
        {
          id: 'b:free',
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: ['tools'],
        },
        {
          id: 'c:free',
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: [],
        },
      ],
    });
    respond(404, { error: { message: 'unavailable for free' } });
    respond(200, reply);

    await expect(service.complete(dto, 'ip')).resolves.toEqual(reply);

    const models = fetchMock.mock.calls
      .slice(1)
      .map(([, init]) => JSON.parse(init.body).model);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://openrouter.ai/api/v1/models',
    );
    expect(models).toEqual(['a:free', 'b:free']);
  });

  it('모델을 정하지 않으면 제공사의 지금 모델 목록에서 대화용 모델을 골라 쓴다', async () => {
    const service = create({ GROQ_API_KEY: 'q', GROQ_MODEL: '' });
    respond(200, {
      data: [
        { id: 'whisper-large-v3' },
        { id: 'llama-guard-4' },
        { id: 'new-chat-model' },
      ],
    });
    respond(200, reply);

    await expect(service.complete(dto, 'ip')).resolves.toEqual(reply);

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://api.groq.com/openai/v1/models',
    );
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).model).toBe(
      'new-chat-model',
    );
  });

  it('모델 목록을 받지 못하면 기본 모델로 요청한다', async () => {
    const service = create({ GROQ_API_KEY: 'q', GROQ_MODEL: '' });
    respond(500, {});
    respond(200, reply);

    await expect(service.complete(dto, 'ip')).resolves.toEqual(reply);

    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).model).toBe(
      'llama-3.3-70b-versatile',
    );
  });

  it('도구 호출을 못 하는 모델은 다음 요청부터 뒤로 미룬다', async () => {
    const service = create({ GROQ_API_KEY: 'q', GROQ_MODEL: '' });
    respond(200, { data: [{ id: 'no-tools' }, { id: 'with-tools' }] });
    respond(400, {
      error: { message: '`tool calling` is not supported with this model' },
    });
    respond(200, reply);
    await service.complete(dto, 'ip');
    fetchMock.mockReset();
    respond(200, reply);
    respond(200, reply);

    await service.complete(dto, 'ip');
    await service.complete(dto, 'ip');

    const models = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(init.body).model,
    );
    expect(models).toEqual(['with-tools', 'with-tools']);
  });

  it('Groq처럼 값 정보가 있어도 직접 연결한 제공사는 도구를 지원하는 모델을 쓴다', async () => {
    const service = create({ GROQ_API_KEY: 'q', GROQ_MODEL: '' });
    respond(200, {
      data: [
        {
          id: 'allam-2-7b',
          pricing: { prompt: '0.1', completion: '0.1' },
          supported_features: ['json_mode'],
        },
        {
          id: 'openai/gpt-oss-120b',
          pricing: { prompt: '0.3', completion: '0.7' },
          supported_features: ['tools'],
        },
        { id: 'whisper-large-v3', output_modalities: ['transcription'] },
      ],
    });
    respond(200, reply);

    await service.complete(dto, 'ip');

    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).model).toBe(
      'openai/gpt-oss-120b',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
