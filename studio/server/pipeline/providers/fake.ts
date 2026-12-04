/**
 * Provider `fake`: deterministic answers without any network or cost, for tests and CI.
 *
 * Text answers come from, in order:
 * 1. `options.responses[<schema name>]` in the provider config (a fixed answer),
 * 2. a handler registered with registerFakeAnswer(<schema name>, fn) by the module that owns
 *    the schema (the router, each stage), which derives an answer from the request.
 *
 * `options.fail: true` makes every call fail (to test fallbacks); `options.costUsd` is
 * reported as the provider's own cost. Every request is kept in `calls`.
 */
import { ProviderError, type AgentProvider, type AgentRequest, type AgentResult, type ImageProvider, type ImageRequest, type ImageResult, type TextProvider, type TextRequest, type TextResult } from '../types.ts';

export type FakeAnswer = (request: TextRequest) => unknown;

const answers = new Map<string, FakeAnswer>();

export function registerFakeAnswer(schemaName: string, fn: FakeAnswer): void {
  answers.set(schemaName, fn);
}

/** The ```json fenced blocks of a text, parsed (unparseable blocks are skipped). */
export function jsonBlocks(text: string): unknown[] {
  const out: unknown[] = [];
  for (const m of text.matchAll(/```json\n([\s\S]*?)\n```/g)) {
    try {
      out.push(JSON.parse(m[1]!));
    } catch {
      // Not JSON.
    }
  }
  return out;
}

export interface FakeOptions {
  name: string;
  options?: Record<string, unknown>;
}

/** A 1x1 transparent PNG. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const tokens = (s: string) => Math.ceil(s.length / 4);

export class FakeProvider implements TextProvider, ImageProvider, AgentProvider {
  readonly name: string;
  readonly calls: TextRequest[] = [];
  private readonly options: Record<string, unknown>;

  constructor(opts: FakeOptions) {
    this.name = opts.name;
    this.options = opts.options ?? {};
  }

  private check(): void {
    if (this.options.fail) throw new ProviderError(this.name, String(typeof this.options.fail === 'string' ? this.options.fail : 'fake failure'));
  }

  private cost(): number | undefined {
    return typeof this.options.costUsd === 'number' ? this.options.costUsd : undefined;
  }

  async complete(req: TextRequest): Promise<TextResult> {
    this.calls.push(req);
    this.check();
    const fixed = (this.options.responses as Record<string, unknown> | undefined) ?? {};
    let data: unknown;
    if (req.schema && Object.hasOwn(fixed, req.schema.name)) data = fixed[req.schema.name];
    else if (req.schema && answers.has(req.schema.name)) data = answers.get(req.schema.name)!(req);
    else if (req.schema) throw new ProviderError(this.name, `no fake answer for schema "${req.schema.name}"`);
    const text = req.schema ? JSON.stringify(data) : 'ok';
    const input = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
    return { text, data, model: req.model, usage: { inputTokens: tokens(' '.repeat(input)), outputTokens: tokens(text), costUsd: this.cost() } };
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    this.check();
    return { images: [{ data: PIXEL, mediaType: 'image/png' }], model: req.model, usage: { images: 1, costUsd: this.cost() } };
  }

  async edit(req: ImageRequest): Promise<ImageResult> {
    return this.generate(req);
  }

  async run(req: AgentRequest): Promise<AgentResult> {
    this.check();
    return { text: `fake agent: ${req.task.slice(0, 40)}`, usage: { inputTokens: tokens(req.task), outputTokens: 1, costUsd: this.cost() }, turns: 1 };
  }
}
