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
