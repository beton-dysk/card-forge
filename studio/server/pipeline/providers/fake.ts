/**
 * Provider `fake`: deterministic answers without any network or cost, for tests and CI.
 *
 * Text answers come from, in order:
 * 1. `options.responses[<schema name>]` in the provider config (a fixed answer),
 * 2. a handler registered with registerFakeAnswer(<schema name>, fn) by the module that owns
 *    the schema (the router, each stage), which derives an answer from the request.
 *
 * Agent runs: a script registered with registerFakeAgent(<schema name>, fn) by the stage that
 * owns the schema drives the stage's tools (AgentRequest.toolset) like a model would; without
 * one, the run just answers.
 *
 * Structured output schemas are checked against OpenAI's strict rules (assertStrictSchema), as
 * the OpenAI providers do before sending, so a schema OpenAI would refuse fails in tests too.
 *
 * `options.fail: true` makes every call fail (to test fallbacks; with `options.permanent: true`
 * as a permanent error, like a 400, which skips a fallback on the same provider); `options.costUsd` is
 * reported as the provider's own cost; `options.cachedInputTokens` as prompt cache hits of text calls. Every request is kept in `calls` (`imageCalls` for
 * pictures).
 *
 * Pictures are real PNGs of the requested size (sharp): a black ring with a bar on a
 * transparent canvas for `background: transparent` (so vectorize has a shape to trace), else
 * an opaque two-colour picture. Usage reports `options.imageTokens` (default 1000) image
 * output tokens, so price lists can be tested.
 */
import { ProviderError, type AgentProvider, type AgentRequest, type AgentResult, type ImageProvider, type ImageRequest, type ImageResult, type TextProvider, type TextRequest, type TextResult } from '../types.ts';
import { assertStrictSchema } from './strict-schema.ts';

export type FakeAnswer = (request: TextRequest) => unknown;

const answers = new Map<string, FakeAnswer>();

export function registerFakeAnswer(schemaName: string, fn: FakeAnswer): void {
  answers.set(schemaName, fn);
}

export type FakeAgent = (request: AgentRequest, options: Record<string, unknown>) => Promise<unknown>;

const agents = new Map<string, FakeAgent>();

/** A deterministic agent for a final-answer schema: it calls the request's tools and returns the answer. */
export function registerFakeAgent(schemaName: string, fn: FakeAgent): void {
  agents.set(schemaName, fn);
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

/** A deterministic PNG of `size` (WxH, default 1024x1024). */
export async function fakePicture(size: string | undefined, transparent: boolean): Promise<Buffer> {
  const m = /^(\d{1,4})x(\d{1,4})$/.exec(size ?? '');
  const width = m ? Number(m[1]) : 1024;
  const height = m ? Number(m[2]) : 1024;
  const r = Math.min(width, height) * 0.3;
  const cx = width / 2;
  const cy = height / 2;
  const shape = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#000" stroke-width="${r * 0.35}"/><rect x="${cx - r * 0.12}" y="${cy - r * 1.4}" width="${r * 0.24}" height="${r * 2.8}" fill="#000"/>`;
  const svg = transparent
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shape}</svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#d9c7a0"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="#7a3b2e"/></svg>`;
  const { default: sharp } = await import('sharp');
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const tokens = (s: string) => Math.ceil(s.length / 4);

export class FakeProvider implements TextProvider, ImageProvider, AgentProvider {
  readonly name: string;
  readonly calls: TextRequest[] = [];
  readonly imageCalls: ImageRequest[] = [];
  private readonly options: Record<string, unknown>;

  constructor(opts: FakeOptions) {
    this.name = opts.name;
    this.options = opts.options ?? {};
  }

  private check(): void {
    if (this.options.fail) {
      throw new ProviderError(this.name, String(typeof this.options.fail === 'string' ? this.options.fail : 'fake failure'), { permanent: this.options.permanent === true });
    }
  }

  private cost(): number | undefined {
    return typeof this.options.costUsd === 'number' ? this.options.costUsd : undefined;
  }

  async complete(req: TextRequest): Promise<TextResult> {
    this.calls.push(req);
    this.check();
    if (req.schema) assertStrictSchema(req.schema, this.name);
    const fixed = (this.options.responses as Record<string, unknown> | undefined) ?? {};
    let data: unknown;
    if (req.schema && Object.hasOwn(fixed, req.schema.name)) data = fixed[req.schema.name];
    else if (req.schema && answers.has(req.schema.name)) data = answers.get(req.schema.name)!(req);
    else if (req.schema) throw new ProviderError(this.name, `no fake answer for schema "${req.schema.name}"`);
    const text = req.schema ? JSON.stringify(data) : 'ok';
    const input = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
    const inputTokens = tokens(' '.repeat(input));
    const cachedInputTokens = typeof this.options.cachedInputTokens === 'number' ? Math.min(inputTokens, this.options.cachedInputTokens) : undefined;
    return { text, data, model: req.model, usage: { inputTokens, cachedInputTokens, outputTokens: tokens(text), costUsd: this.cost() } };
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    this.imageCalls.push(req);
    this.check();
    const data = await fakePicture(req.size, req.background === 'transparent');
    const imageTokens = typeof this.options.imageTokens === 'number' ? this.options.imageTokens : 1000;
    return {
      images: [{ data, mediaType: 'image/png' }],
      model: req.model,
      usage: { inputTokens: tokens(req.prompt), inputImageTokens: (req.refs?.length ?? 0) * 100, outputImageTokens: imageTokens, images: 1, costUsd: this.cost() },
    };
  }

  /** Edit requests (also in imageCalls), so tests can tell an edit of a picture from a generation. */
  readonly edits: ImageRequest[] = [];

  async edit(req: ImageRequest): Promise<ImageResult> {
    this.edits.push(req);
    return this.generate(req);
  }

  readonly agentRuns: AgentRequest[] = [];

  async run(req: AgentRequest): Promise<AgentResult> {
    this.agentRuns.push(req);
    this.check();
    if (req.schema) assertStrictSchema(req.schema, this.name);
    const script = req.schema ? agents.get(req.schema.name) : undefined;
    const usage = { inputTokens: tokens(req.task), outputTokens: 1, costUsd: this.cost() };
    if (!script) return { text: `fake agent: ${req.task.slice(0, 40)}`, usage, turns: 1 };
    const data = await script(req, this.options);
    return { text: JSON.stringify(data), data, usage, turns: 1 };
  }
}
