import { describe, it, expect, vi } from 'vitest';
import { pino } from 'pino';
import { OpenAICompatibleLLM, GeminiLLM, extractJson, toGeminiSchema, type StructuredRequest } from '../src/agents/llm.js';
import { pickLlm, loadConfig } from '../src/config.js';

const req: StructuredRequest = {
  agent: 'planner', system: 'sys', user: 'u', toolName: 'submit_plan', toolDescription: 'd',
  schema: { type: 'object', properties: { flag_name: { type: 'string' } } },
};
const silent = pino({ level: 'silent' });
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const toolReply = (args: object) => ok({
  choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'submit_plan', arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

function llmWith(replies: Response[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return replies.shift()!;
  }) as unknown as typeof fetch;
  return { llm: new OpenAICompatibleLLM('https://example/v1/', 'KEY', 'gemini-x', fetchFn, 1), bodies, fetchFn };
}

describe('OpenAICompatibleLLM (Gemini / Groq / Ollama)', () => {
  it('forces the tool and parses its arguments', async () => {
    const { llm, bodies, fetchFn } = llmWith([toolReply({ flag_name: 'relay_x' })]);
    const r = await llm.structured<{ flag_name: string }>(req, silent);
    expect(r.output.flag_name).toBe('relay_x');
    expect(r.tokens).toEqual({ in: 10, out: 5 });
    expect(bodies[0]).toMatchObject({ model: 'gemini-x', tool_choice: { type: 'function', function: { name: 'submit_plan' } } });
    expect((fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]![0]).toBe('https://example/v1/chat/completions');
  });

  it('falls back to tool_choice "auto" when the provider rejects forcing', async () => {
    const { llm, bodies } = llmWith([new Response('bad tool_choice', { status: 400 }), toolReply({ flag_name: 'relay_y' })]);
    expect((await llm.structured<{ flag_name: string }>(req, silent)).output.flag_name).toBe('relay_y');
    expect(bodies[1]!.tool_choice).toBe('auto');
  });

  it('accepts a JSON object in a plain-text answer', async () => {
    const { llm } = llmWith([ok({ choices: [{ message: { content: 'Here you go:\n```json\n{"flag_name":"relay_z","note":"has } brace"}\n```' } }] })]);
    expect((await llm.structured<{ flag_name: string }>(req, silent)).output.flag_name).toBe('relay_z');
  });

  it('retries free-tier rate limits (429)', async () => {
    const { llm, bodies } = llmWith([new Response('slow down', { status: 429 }), toolReply({ flag_name: 'relay_w' })]);
    expect((await llm.structured<{ flag_name: string }>(req, silent)).output.flag_name).toBe('relay_w');
    expect(bodies).toHaveLength(2);
  });

  it('errors clearly on truncation and on missing output', async () => {
    await expect(llmWith([ok({ choices: [{ finish_reason: 'length', message: {} }] })]).llm.structured(req, silent)).rejects.toThrow(/truncated/);
    await expect(llmWith([ok({ choices: [{ message: { content: 'no json here' } }] })]).llm.structured(req, silent)).rejects.toThrow(/no submit_plan/);
  });
});

describe('extractJson', () => {
  it('finds the first balanced object, ignoring braces in strings', () => {
    expect(extractJson('x {"a":"}{","b":{"c":1}} y')).toBe('{"a":"}{","b":{"c":1}}');
    expect(extractJson('nothing')).toBeNull();
  });
});

describe('GeminiLLM (native API, works with AQ. auth keys)', () => {
  const gem = (replies: Response[]) => {
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return replies.shift()!;
    }) as unknown as typeof fetch;
    return { llm: new GeminiLLM('AQ.test-key', 'gemini-3.8-flash', 'https://generativelanguage.googleapis.com/v1beta', fetchFn, 1), calls };
  };
  const fnReply = (args: object, finishReason = 'STOP') => ok({
    candidates: [{ finishReason, content: { parts: [{ text: 'thinking', thought: true }, { functionCall: { name: 'submit_plan', args } }] } }],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
  });

  it('calls generateContent with the key header, a forced function and a Gemini-safe schema', async () => {
    const { llm, calls } = gem([fnReply({ flag_name: 'relay_x' })]);
    const r = await llm.structured<{ flag_name: string }>({ ...req, schema: { type: 'object', required: ['flag_name'], properties: { flag_name: { type: 'string', pattern: '^relay_', maxLength: 40 }, files: { type: 'array', items: { type: 'string' }, maxItems: 4 } } } }, silent);
    expect(r.output.flag_name).toBe('relay_x');
    expect(r.tokens).toEqual({ in: 120, out: 30 });
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(calls[0]!.headers.get('x-goog-api-key')).toBe('AQ.test-key');
    expect(calls[0]!.headers.get('authorization')).toBeNull();
    expect(calls[0]!.body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['submit_plan'] } });
    const decl = (calls[0]!.body.tools as { functionDeclarations: { parameters: unknown }[] }[])[0]!.functionDeclarations[0]!;
    expect(decl.parameters).toEqual({ type: 'OBJECT', required: ['flag_name'], properties: { flag_name: { type: 'STRING' }, files: { type: 'ARRAY', items: { type: 'STRING' }, maxItems: 4 } } });
  });

  it('retries 429 and falls back to JSON in text', async () => {
    const { llm } = gem([new Response('quota', { status: 429 }), ok({ candidates: [{ content: { parts: [{ text: '```json\n{"flag_name":"relay_t"}\n```' }] } }] })]);
    expect((await llm.structured<{ flag_name: string }>(req, silent)).output.flag_name).toBe('relay_t');
  });

  it('surfaces auth errors, truncation and blocked prompts clearly', async () => {
    await expect(gem([new Response('{"error":{"message":"API key not valid"}}', { status: 400 })]).llm.structured(req, silent)).rejects.toThrow(/Gemini HTTP 400/);
    await expect(gem([ok({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a":' }] } }] })]).llm.structured(req, silent)).rejects.toThrow(/truncated/);
    await expect(gem([ok({ promptFeedback: { blockReason: 'SAFETY' } })]).llm.structured(req, silent)).rejects.toThrow(/blocked/);
  });

  it('toGeminiSchema keeps enums and nesting', () => {
    expect(toGeminiSchema({ type: 'object', properties: { t: { type: 'string', enum: ['a', 'b'] } } })).toEqual({ type: 'OBJECT', properties: { t: { type: 'STRING', enum: ['a', 'b'] } } });
  });
});

describe('pickLlm', () => {
  const base = { DATABASE_URL: 'postgres://x@y/z', FLAGSMITH_ADMIN_API_KEY: 'k', FLAGSMITH_PROJECT_ID: '1', FLAGSMITH_ENVIRONMENT_KEY: 'e', FLAGSMITH_BOOTSTRAP_FILE: '/nonexistent' };
  it('uses Gemini NATIVE by default when only LLM_API_KEY is set', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'AQ.k' }).llm).toEqual({
      provider: 'gemini', apiKey: 'AQ.k', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash',
    });
  });
  it('maps an old .env pointing at Google\'s /openai path to the native API (AQ. keys)', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'AQ.k', LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai' }).llm).toMatchObject({
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });
  });
  it('uses the OpenAI-compatible provider for Groq', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'g', LLM_BASE_URL: 'https://api.groq.com/openai/v1' }).llm?.provider).toBe('openai');
  });
  it('prefers Claude when its key is set, unless LLM_PROVIDER says otherwise', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' }).llm?.provider).toBe('anthropic');
    expect(loadConfig({ ...base, LLM_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', LLM_PROVIDER: 'gemini' }).llm?.provider).toBe('gemini');
  });
  it('allows a keyless local Ollama endpoint, and nothing when unconfigured', () => {
    expect(loadConfig({ ...base, LLM_BASE_URL: 'http://host.docker.internal:11434/v1', LLM_MODEL: 'qwen2.5-coder:7b' }).llm?.provider).toBe('openai');
    expect(loadConfig(base).llm).toBeUndefined();
    expect(pickLlm).toBeTypeOf('function');
  });
});
