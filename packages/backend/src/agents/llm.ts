/**
 * Minimal Claude wrapper. Each agent calls `structured()`: we give Claude ONE
 * tool whose input_schema is the output we want and force it with tool_choice,
 * so the reply is always a JSON object matching the schema (no prose parsing).
 *
 * The interface is tiny so tests can swap in a fake LLM.
 */
import Anthropic from '@anthropic-ai/sdk';
import { componentLogger, type Logger } from '../logger.js';

export interface StructuredRequest {
  agent: string; // for logs: planner | coder | reviewer
  system: string;
  user: string;
  toolName: string;
  toolDescription: string;
  schema: Record<string, unknown>; // JSON schema of the output
  maxTokens?: number;
}

export interface StructuredResult<T> {
  output: T;
  tokens: { in: number; out: number };
}

export interface LLM {
  model: string;
  structured<T>(req: StructuredRequest, log?: Logger): Promise<StructuredResult<T>>;
}

export class ClaudeLLM implements LLM {
  private readonly client: Anthropic;
  constructor(apiKey: string, readonly model: string) {
    this.client = new Anthropic({ apiKey });
  }

  async structured<T>(req: StructuredRequest, log: Logger = componentLogger('llm')): Promise<StructuredResult<T>> {
    const started = Date.now();
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: req.maxTokens ?? 8000,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      tools: [{ name: req.toolName, description: req.toolDescription, input_schema: req.schema as Anthropic.Tool['input_schema'] }],
      tool_choice: { type: 'tool', name: req.toolName },
    });
    const block = msg.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') throw new Error(`${req.agent}: model returned no ${req.toolName} call (stop_reason=${msg.stop_reason})`);
    if (msg.stop_reason === 'max_tokens') throw new Error(`${req.agent}: output truncated at max_tokens`);
    const tokens = { in: msg.usage.input_tokens, out: msg.usage.output_tokens };
    log.info({ agent: req.agent, model: this.model, ms: Date.now() - started, tokens }, 'llm call');
    return { output: block.input as T, tokens };
  }
}

/**
 * Any OpenAI-compatible Chat Completions API with tool calling. Free options:
 *  - Google Gemini (AI Studio key):  LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
 *  - Groq (free plan key):           LLM_BASE_URL=https://api.groq.com/openai/v1
 *  - Ollama on your machine:         LLM_BASE_URL=http://host.docker.internal:11434/v1  (no key needed)
 *
 * Same contract as ClaudeLLM: one tool whose parameters are the output schema. Providers differ in
 * how strictly they honour "call exactly this tool", so we degrade gracefully:
 *   1. tool_choice = that function   → 2. on HTTP 400, tool_choice = "auto" + a firm instruction
 *   3. if the model answers in plain text, accept a JSON object found in the text.
 * 429s (free-tier rate limits) are retried with backoff.
 */
export class OpenAICompatibleLLM implements LLM {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    readonly model: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly retryBaseMs = 5000,
  ) {}

  async structured<T>(req: StructuredRequest, log: Logger = componentLogger('llm')): Promise<StructuredResult<T>> {
    const started = Date.now();
    const tool = { type: 'function', function: { name: req.toolName, description: req.toolDescription, parameters: req.schema } };
    const messages = [
      { role: 'system', content: `${req.system}\n\nAlways answer by calling the function "${req.toolName}" exactly once with arguments that match its schema.` },
      { role: 'user', content: req.user },
    ];
    const body = (toolChoice: unknown) => ({ model: this.model, max_tokens: req.maxTokens ?? 8000, messages, tools: [tool], tool_choice: toolChoice });

    let res = await this.post(body({ type: 'function', function: { name: req.toolName } }), req.agent, log);
    if (res.status === 400) {
      log.warn({ agent: req.agent, detail: (await res.text()).slice(0, 200) }, 'provider rejected forced tool_choice, retrying with "auto"');
      res = await this.post(body('auto'), req.agent, log);
    }
    if (!res.ok) throw new Error(`${req.agent}: LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const data = (await res.json()) as {
      choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error(`${req.agent}: output truncated at max_tokens`);
    const call = choice?.message?.tool_calls?.find((c) => c.function?.name === req.toolName) ?? choice?.message?.tool_calls?.[0];
    const raw = call?.function?.arguments ?? extractJson(choice?.message?.content ?? '');
    if (!raw) throw new Error(`${req.agent}: model returned no ${req.toolName} call`);
    let output: T;
    try {
      output = JSON.parse(raw) as T;
    } catch {
      throw new Error(`${req.agent}: model returned invalid JSON arguments`);
    }
    const tokens = { in: data.usage?.prompt_tokens ?? 0, out: data.usage?.completion_tokens ?? 0 };
    log.info({ agent: req.agent, model: this.model, ms: Date.now() - started, tokens, via: call ? 'tool_call' : 'text_json' }, 'llm call');
    return { output, tokens };
  }

  private async post(body: unknown, agent: string, log: Logger): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchFn(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
      if ((res.status !== 429 && res.status !== 503) || attempt >= 4) return res;
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : this.retryBaseMs * 2 ** attempt;
      log.warn({ agent, status: res.status, attempt, waitMs }, 'LLM rate limited (free tier?), retrying');
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** First balanced {...} object in a text answer (models sometimes wrap it in ```json fences). */
export function extractJson(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * Google Gemini, NATIVE API (generateContent + function calling).
 *
 * Why not the OpenAI-compatible endpoint for Gemini: AI Studio now issues "Auth keys"
 * (prefix AQ.) that the native endpoint accepts but the OpenAI-compatible one rejects
 * with "Invalid Auth key". The native route works with both AQ. and the older AIza keys.
 *
 * Same contract as the other providers: one function declaration = the output schema,
 * forced with functionCallingConfig mode ANY + allowedFunctionNames.
 */
export class GeminiLLM implements LLM {
  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
    private readonly fetchFn: typeof fetch = fetch,
    private readonly retryBaseMs = 5000,
  ) {}

  async structured<T>(req: StructuredRequest, log: Logger = componentLogger('llm')): Promise<StructuredResult<T>> {
    const started = Date.now();
    const body = {
      systemInstruction: { parts: [{ text: `${req.system}\n\nAlways answer by calling the function "${req.toolName}" exactly once.` }] },
      contents: [{ role: 'user', parts: [{ text: req.user }] }],
      tools: [{ functionDeclarations: [{ name: req.toolName, description: req.toolDescription, parameters: toGeminiSchema(req.schema) }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [req.toolName] } },
      generationConfig: { maxOutputTokens: Math.max(req.maxTokens ?? 8000, 8192) },
    };
    const url = `${this.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(this.model)}:generateContent`;
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
      if ((res.status !== 429 && res.status !== 503) || attempt >= 4) break;
      const waitMs = this.retryBaseMs * 2 ** attempt;
      log.warn({ agent: req.agent, status: res.status, attempt, waitMs }, 'Gemini rate limited (free tier?), retrying');
      await new Promise((r) => setTimeout(r, waitMs));
    }
    if (!res.ok) throw new Error(`${req.agent}: Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const data = (await res.json()) as {
      candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean; functionCall?: { name?: string; args?: unknown } }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      promptFeedback?: { blockReason?: string };
    };
    if (data.promptFeedback?.blockReason) throw new Error(`${req.agent}: Gemini blocked the prompt (${data.promptFeedback.blockReason})`);
    const cand = data.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    const call = parts.find((p) => p.functionCall?.name === req.toolName) ?? parts.find((p) => p.functionCall);
    let output: T;
    if (call?.functionCall?.args && typeof call.functionCall.args === 'object') {
      output = call.functionCall.args as T;
    } else {
      if (cand?.finishReason === 'MAX_TOKENS') throw new Error(`${req.agent}: output truncated at max tokens`);
      const raw = extractJson(parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('\n'));
      if (!raw) throw new Error(`${req.agent}: Gemini returned no ${req.toolName} call (finishReason=${cand?.finishReason ?? 'none'})`);
      try {
        output = JSON.parse(raw) as T;
      } catch {
        throw new Error(`${req.agent}: Gemini returned invalid JSON`);
      }
    }
    const tokens = { in: data.usageMetadata?.promptTokenCount ?? 0, out: data.usageMetadata?.candidatesTokenCount ?? 0 };
    log.info({ agent: req.agent, model: this.model, ms: Date.now() - started, tokens, via: call ? 'function_call' : 'text_json' }, 'llm call');
    return { output, tokens };
  }
}

/** JSON Schema → the OpenAPI subset Gemini accepts: upper-case types, drop keywords it may reject (pattern, maxLength…). */
export function toGeminiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  if (!s || typeof s !== 'object') return s;
  const KEEP = new Set(['type', 'description', 'enum', 'properties', 'required', 'items', 'minItems', 'maxItems', 'nullable', 'format']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (!KEEP.has(k)) continue;
    if (k === 'type' && typeof v === 'string') out.type = v.toUpperCase();
    else if (k === 'properties' && v && typeof v === 'object')
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    else if (k === 'items') out.items = toGeminiSchema(v);
    else out[k] = v;
  }
  return out;
}
