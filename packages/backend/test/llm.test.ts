import { describe, it, expect, vi } from 'vitest';
import { pino } from 'pino';
import { OpenAICompatibleLLM, extractJson, type StructuredRequest } from '../src/agents/llm.js';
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

describe('pickLlm', () => {
  const base = { DATABASE_URL: 'postgres://x@y/z', FLAGSMITH_ADMIN_API_KEY: 'k', FLAGSMITH_PROJECT_ID: '1', FLAGSMITH_ENVIRONMENT_KEY: 'e', FLAGSMITH_BOOTSTRAP_FILE: '/nonexistent' };
  it('uses Gemini (OpenAI-compatible) by default when only LLM_API_KEY is set', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'g' }).llm).toEqual({
      provider: 'openai', apiKey: 'g', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash',
    });
  });
  it('prefers Claude when its key is set, unless LLM_PROVIDER says otherwise', () => {
    expect(loadConfig({ ...base, LLM_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' }).llm?.provider).toBe('anthropic');
    expect(loadConfig({ ...base, LLM_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', LLM_PROVIDER: 'openai' }).llm?.provider).toBe('openai');
  });
  it('allows a keyless local Ollama endpoint, and nothing when unconfigured', () => {
    expect(loadConfig({ ...base, LLM_BASE_URL: 'http://host.docker.internal:11434/v1', LLM_MODEL: 'qwen2.5-coder:7b' }).llm?.provider).toBe('openai');
    expect(loadConfig(base).llm).toBeUndefined();
    expect(pickLlm).toBeTypeOf('function');
  });
});
