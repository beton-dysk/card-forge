/**
 * Provider `openai-image`: the OpenAI Image API (images.generate, images.edit) through the
 * official `openai` SDK. Needs env OPENAI_API_KEY.
 *
 * Models (checked against the API reference, 2026-12): gpt-image-2.5-flare ("fast,
 * high-quality everyday generation") and gpt-image-2.5-sunburst ("editing precision"). Both
 * take size 1024x1024, 1024x1536, 1536x1024 or a custom WxH (edges divisible by 16), quality
 * low|medium|high|xhigh|max|auto, background transparent|opaque|auto (transparent needs png
 * or webp output), output_format png|webp|jpeg. edit() sends the reference pictures as
 * `image[]` (1 to 16).
 *
 * Only the parameters a request sets are sent: a stage omits a parameter whose config value is
 * null, so a parameter a model refuses can be dropped in pipeline.yaml without a code change.
 * `extra` holds any other API parameter (e.g. input_fidelity, moderation), passed as is.
 *
 * Usage: input_tokens_details {text_tokens, image_tokens} -> inputTokens, inputImageTokens;
 * output tokens are image tokens unless output_tokens_details splits them.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { ProviderError, type ImageProvider, type ImageRequest, type ImageResult, type Usage } from '../types.ts';

export interface OpenAiImageOptions {
  name: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  /** Custom fetch (tests). */
  fetch?: typeof fetch;
  /** API base URL (default: the SDK's). */
  baseURL?: string;
}

type OpenAiModule = typeof import('openai');
type OpenAiClient = InstanceType<OpenAiModule['default']>;

/** The `usage` of an Image API response (all fields optional: older models report less). */
export interface ImageApiUsage {
  input_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number };
  output_tokens?: number;
  output_tokens_details?: { text_tokens?: number; image_tokens?: number };
}

/** Maps the Image API usage to the pipeline's Usage. */
export function imageApiUsage(u: ImageApiUsage | undefined, images: number): Usage {
  if (!u) return { images };
  const inText = u.input_tokens_details?.text_tokens;
  const inImage = u.input_tokens_details?.image_tokens;
  const out = u.output_tokens_details;
  return {
    inputTokens: inText ?? (inImage === undefined ? u.input_tokens : Math.max(0, (u.input_tokens ?? 0) - inImage)),
    inputImageTokens: inImage ?? 0,
    outputTokens: out?.text_tokens ?? 0,
    outputImageTokens: out?.image_tokens ?? (out ? 0 : u.output_tokens),
    images,
  };
}

interface ImageApiResponse {
  data?: { b64_json?: string | null }[];
  usage?: ImageApiUsage;
  output_format?: string;
}

const MEDIA: Record<string, string> = { png: 'image/png', webp: 'image/webp', jpeg: 'image/jpeg' };

export class OpenAiImageProvider implements ImageProvider {
  readonly name: string;
  private readonly opts: OpenAiImageOptions;
  private client: OpenAiClient | undefined;
  private mod: OpenAiModule | undefined;

  constructor(opts: OpenAiImageOptions) {
    this.name = opts.name;
    this.opts = opts;
  }

  private async getClient(): Promise<{ client: OpenAiClient; mod: OpenAiModule }> {
    if (this.client && this.mod) return { client: this.client, mod: this.mod };
    const apiKey = (this.opts.env ?? process.env).OPENAI_API_KEY;
    if (!apiKey) throw new ProviderError(this.name, 'OPENAI_API_KEY is not set');
    this.mod = await import('openai');
    this.client = new this.mod.default({ apiKey, timeout: this.opts.timeoutMs, maxRetries: 1, fetch: this.opts.fetch, baseURL: this.opts.baseURL });
    return { client: this.client, mod: this.mod };
  }

  /** The parameters both endpoints share; unset values are not sent. */
  private params(req: ImageRequest): Record<string, unknown> {
    const out: Record<string, unknown> = { ...req.extra, model: req.model, prompt: req.prompt, n: 1 };
    if (req.size) out.size = req.size;
    if (req.quality) out.quality = req.quality;
    if (req.background) out.background = req.background;
    if (req.outputFormat) out.output_format = req.outputFormat;
    return out;
  }

  private result(res: ImageApiResponse, req: ImageRequest): ImageResult {
    const images = (res.data ?? []).filter((d) => d.b64_json).map((d) => ({ data: Buffer.from(d.b64_json!, 'base64'), mediaType: MEDIA[res.output_format ?? req.outputFormat ?? 'png'] ?? 'image/png' }));
    if (!images.length) throw new ProviderError(this.name, 'OpenAI returned no image');
    return { images, model: req.model, usage: imageApiUsage(res.usage, images.length) };
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const { client } = await this.getClient();
    let res;
    try {
      res = await client.images.generate(this.params(req) as unknown as Parameters<OpenAiClient['images']['generate']>[0], { signal: req.signal });
    } catch (err) {
      throw new ProviderError(this.name, `OpenAI image request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.result(res as ImageApiResponse, req);
  }

  async edit(req: ImageRequest): Promise<ImageResult> {
    if (!req.refs?.length) throw new ProviderError(this.name, 'an image edit needs at least one reference picture');
    const { client, mod } = await this.getClient();
    const files = await Promise.all(req.refs.map(async (r) => mod.toFile(await readFile(r.path), basename(r.path), { type: r.mediaType })));
    let res;
    try {
      res = await client.images.edit({ ...this.params(req), image: files.length === 1 ? files[0]! : files } as unknown as Parameters<OpenAiClient['images']['edit']>[0], { signal: req.signal });
    } catch (err) {
      throw new ProviderError(this.name, `OpenAI image request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.result(res as ImageApiResponse, req);
  }
}
