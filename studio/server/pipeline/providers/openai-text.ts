/**
 * Provider `openai-text`: the OpenAI Responses API through the official `openai` SDK, with
 * structured output (`text.format = json_schema`, strict). Needs env OPENAI_API_KEY.
 * Pictures go in as data URLs. Effort maps to `reasoning.effort` (xhigh and max -> high).
 */
import { readFile } from 'node:fs/promises';
import { isPermanentStatus, ProviderError, type Effort, type TextProvider, type TextRequest, type TextResult } from '../types.ts';
import { assertStrictSchema } from './strict-schema.ts';

export interface OpenAiTextOptions {
  name: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  /** Custom fetch (tests). */
  fetch?: typeof fetch;
  /** API base URL (default: the SDK's). */
  baseURL?: string;
}

const REASONING: Record<Effort, 'low' | 'medium' | 'high'> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

type OpenAiClient = InstanceType<(typeof import('openai'))['default']>;

export class OpenAiTextProvider implements TextProvider {
  readonly name: string;
  private readonly opts: OpenAiTextOptions;
  private client: OpenAiClient | undefined;

  constructor(opts: OpenAiTextOptions) {
    this.name = opts.name;
    this.opts = opts;
  }

  private async getClient(): Promise<OpenAiClient> {
    if (this.client) return this.client;
    const apiKey = (this.opts.env ?? process.env).OPENAI_API_KEY;
    if (!apiKey) throw new ProviderError(this.name, 'OPENAI_API_KEY is not set');
    const { default: OpenAI } = await import('openai');
    this.client = new OpenAI({ apiKey, timeout: this.opts.timeoutMs, maxRetries: 1, fetch: this.opts.fetch, baseURL: this.opts.baseURL });
    return this.client;
  }

  async complete(req: TextRequest): Promise<TextResult> {
    // A schema OpenAI would refuse fails here, before anything is paid.
    if (req.schema) assertStrictSchema(req.schema, this.name);
    const client = await this.getClient();
    const images = await Promise.all(
      (req.images ?? []).map(async (img) => ({
        type: 'input_image' as const,
        detail: 'auto' as const,
        image_url: `data:${img.mediaType};base64,${(await readFile(img.path)).toString('base64')}`,
      })),
    );
    const input = req.messages.map((m, i) => {
      const last = i === req.messages.length - 1;
      if (m.role === 'assistant') return { role: 'assistant' as const, content: m.content };
      return {
        role: 'user' as const,
        content: [{ type: 'input_text' as const, text: m.content }, ...(last ? images : [])],
      };
    });
    let res;
    try {
      res = await client.responses.create(
        {
          model: req.model,
          instructions: req.system,
          input,
          ...(req.schema ? { text: { format: { type: 'json_schema' as const, name: req.schema.name, schema: req.schema.schema, strict: true } } } : {}),
          ...(req.effort ? { reasoning: { effort: REASONING[req.effort] } } : {}),
          store: false,
        },
        { signal: req.signal },
      );
    } catch (err) {
      throw new ProviderError(this.name, `OpenAI request failed: ${err instanceof Error ? err.message : String(err)}`, { permanent: isPermanentStatus((err as { status?: unknown }).status) });
    }
    if (res.status && res.status !== 'completed') {
      throw new ProviderError(this.name, `OpenAI response ${res.status}${res.incomplete_details?.reason ? ` (${res.incomplete_details.reason})` : ''}`);
    }
    const text = res.output_text ?? '';
    let data: unknown;
    if (req.schema) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new ProviderError(this.name, 'OpenAI returned no valid JSON');
      }
    }
    return {
      text,
      data,
      model: res.model ?? req.model,
      usage: {
        inputTokens: res.usage?.input_tokens,
        // Prompt cache hits, priced at `cachedInput` and recorded separately in the ledger.
        cachedInputTokens: res.usage?.input_tokens_details?.cached_tokens,
        outputTokens: res.usage?.output_tokens,
      },
    };
  }
}
