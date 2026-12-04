/**
 * Runtime: how stages (and the router) call text and image providers. Every call goes through
 *
 *   cache lookup -> budget check (paid providers) -> provider -> ledger -> validation -> cache
 *
 * and, when the provider fails or its answer does not validate, the step's fallback
 * (provider + model) is tried the same way.
 */
import { cacheKey, fileHash, type StageCache } from './cache.ts';
import { providerConfig, type ConfigStore, type PipelineConfig, type ProviderConfig } from './config.ts';
import type { Registry } from './registry.ts';
import { ProviderError } from './types.ts';
import { BudgetError, round, type Ledger } from './ledger.ts';
import type {
  AgentCall,
  AgentCallOptions,
  AgentOutcome,
  Billing,
  CallOptions,
  CallOutcome,
  Effort,
  ImageCall,
  ImageCallOptions,
  ImageOutcome,
  ImageResult,
  StageEstimate,
  StageRuntime,
  StepConfig,
  TextCall,
  TextResult,
  Usage,
} from './types.ts';

/** One provider call, as reported to the job's progress. */
export interface CallEvent {
  stage: string;
  provider: string;
  model: string;
  billing: Billing;
  cached: boolean;
  costUsd: number;
  /** Set when the call failed; the fallback may follow. */
  error?: string;
}

export interface RuntimeOptions {
  config: ConfigStore;
  registry: Registry;
  ledger: Ledger;
  cache: StageCache;
  now?: () => number;
}

interface Attempt {
  provider: string;
  model: string;
  effort?: Effort;
}

/** An image result as stored in the cache (pictures as base64). */
interface CachedImages extends Omit<ImageResult, 'images'> {
  images: { data: string; mediaType: string }[];
}

/** Rough tokens of a text (Polish and YAML run below 4 characters per token). */
export const textTokens = (chars: number): number => Math.ceil(chars / 3);
/** Rough input tokens of a picture. */
export const IMAGE_TOKENS = 1600;

export function callInputTokens(call: TextCall): number {
  const chars = call.system.length + call.messages.reduce((n, m) => n + m.content.length, 0) + (call.schema ? JSON.stringify(call.schema.schema).length : 0);
  return textTokens(chars) + (call.images?.length ?? 0) * IMAGE_TOKENS;
}

/** USD of a call from the price list (0 for an unknown model). */
export function priceOf(config: PipelineConfig, model: string, usage: Usage): number {
  const p = config.prices[model];
  if (!p) return 0;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens ?? 0);
  const perMillion =
    ((usage.inputTokens ?? 0) - cached) * p.input +
    cached * (p.cachedInput ?? p.input) +
    (usage.outputTokens ?? 0) * p.output +
    (usage.inputImageTokens ?? 0) * p.imageInput +
    (usage.outputImageTokens ?? 0) * p.imageOutput;
  return round(perMillion / 1e6 + (usage.images ?? 0) * p.image + p.call);
}

/** Rough image input tokens of one reference picture (a 512x768 downscale). */
export const REF_IMAGE_TOKENS = 600;

/**
 * Rough image output tokens of one picture. OpenAI does not publish the figures of the
 * gpt-image-2.5 models; these are gpt-image-1's (1024x1024: low 272, medium 1056, high 4160)
 * scaled by area. Stages take the step param `outputTokens` instead when it is set.
 */
export function imageOutputTokens(size: string | undefined, quality: string | undefined): number {
  const m = /^(\d+)x(\d+)$/.exec(size ?? '');
  const area = m ? (Number(m[1]) * Number(m[2])) / (1024 * 1024) : 1.5;
  const base = quality === 'low' ? 272 : quality === 'medium' ? 1056 : quality === 'xhigh' || quality === 'max' ? 6240 : 4160;
  return Math.ceil(base * area);
}

/** Usage estimate of one image call. */
export function imageUsage(promptChars: number, refs: number, outputImageTokens: number): Usage {
  return { inputTokens: textTokens(promptChars), inputImageTokens: refs * REF_IMAGE_TOKENS, outputImageTokens, images: 1 };
}

export class PipelineRuntime {
  readonly config: ConfigStore;
  readonly registry: Registry;
  readonly ledger: Ledger;
  readonly cache: StageCache;
  readonly now: () => number;

  constructor(opts: RuntimeOptions) {
    this.config = opts.config;
    this.registry = opts.registry;
    this.ledger = opts.ledger;
    this.cache = opts.cache;
    this.now = opts.now ?? Date.now;
  }

  /** A StageRuntime for one job: calls are tagged with the job id and reported to `onCall`. */
  forJob(jobId: string | undefined, onCall: (e: CallEvent) => void = () => {}): StageRuntime {
    return {
      complete: (step, call, options) => this.complete(step, call, options ?? {}, jobId, onCall),
      estimateText: (step, call, outputTokens) => this.estimateText(step, call, outputTokens),
      image: (step, call, options) => this.image(step, call, options ?? {}, jobId, onCall),
      estimateImages: (step, spec) => this.estimateImages(step, spec),
      agent: (step, call, options) => this.agent(step, call, options, jobId, onCall),
      estimateAgent: (step, usage) => this.estimateAgent(step, usage),
    };
  }

  private async key(stage: string, a: Attempt, call: TextCall): Promise<string> {
    const inputs = await Promise.all((call.images ?? []).map((img) => fileHash(img.path)));
    return cacheKey({
      stage,
      provider: a.provider,
      model: a.model,
      params: { effort: a.effort ?? null, schema: call.schema ?? null },
      prompt: { system: call.system, messages: call.messages },
      inputs,
    });
  }

  private async imageKey(stage: string, a: Attempt, call: ImageCall): Promise<string> {
    const inputs = await Promise.all((call.refs ?? []).map((img) => fileHash(img.path)));
    return cacheKey({
      stage,
      provider: a.provider,
      model: a.model,
      params: {
        op: call.op,
        size: call.size ?? null,
        quality: call.quality ?? null,
        background: call.background ?? null,
        outputFormat: call.outputFormat ?? null,
        extra: call.extra ?? null,
      },
      prompt: call.prompt,
      inputs,
    });
  }

  async estimateText(step: StepConfig, call: TextCall, outputTokens: number): Promise<StageEstimate> {
    const config = this.config.get();
    const billing = providerConfig(config, step.provider).billing;
    const cached = await this.cache.has(await this.key(step.stage, step, call));
    const usd = cached || billing === 'free' ? 0 : priceOf(config, step.model, { inputTokens: callInputTokens(call), outputTokens });
    return { usd: billing === 'usd' ? usd : 0, planUsd: billing === 'claude-plan' ? usd : 0, cached };
  }

  /** Estimate of image calls whose prompts are not written yet (plan time, so never cached). */
  estimateImages(step: StepConfig, spec: { count: number; promptChars: number; refs: number; outputImageTokens: number }): StageEstimate {
    const config = this.config.get();
    const billing = providerConfig(config, step.provider).billing;
    if (billing === 'free') return { usd: 0, planUsd: 0, cached: false };
    const usd = round(priceOf(config, step.model, imageUsage(spec.promptChars, spec.refs, spec.outputImageTokens)) * spec.count);
    return { usd: billing === 'usd' ? usd : 0, planUsd: billing === 'claude-plan' ? usd : 0, cached: false };
  }

  /** Estimate of an agent run (agent runs are never cached). */
  estimateAgent(step: StepConfig, usage: Usage): StageEstimate {
    const config = this.config.get();
    const billing = providerConfig(config, step.provider).billing;
    if (billing === 'free') return { usd: 0, planUsd: 0, cached: false };
    const usd = priceOf(config, step.model, usage);
    return { usd: billing === 'usd' ? usd : 0, planUsd: billing === 'claude-plan' ? usd : 0, cached: false };
  }

  /**
   * One agent run. A paid run gets a cost cap: `maxUsd`, lowered to what is left of the
   * monthly budget; the provider stops once the run's usage (priced from the config) passes
   * it. The whole run is one ledger entry, also when it fails (with the usage so far).
   * Agent runs change files in a sandbox, so there is no cache and no fallback.
   */
  async agent(step: StepConfig, call: AgentCall, options: AgentCallOptions, jobId?: string, onCall: (e: CallEvent) => void = () => {}): Promise<AgentOutcome> {
    const config = this.config.get();
    const pc = providerConfig(config, step.provider);
    const billing = pc.billing;
    const at = new Date(this.now());
    const base = { at: at.toISOString(), job: jobId, stage: step.stage, provider: step.provider, model: step.model, billing };
    let maxUsd: number | undefined;
    if (billing === 'usd') {
      const { usd } = await this.ledger.month(at);
      const left = round(config.budget.monthlyUsd - usd);
      maxUsd = Math.min(options.maxUsd, left);
      // Not even a few turns fit: refuse before anything is spent.
      if (maxUsd < Math.min(options.maxUsd, 0.01)) {
        const err = new BudgetError(usd, options.maxUsd, config.budget.monthlyUsd);
        onCall({ stage: step.stage, provider: step.provider, model: step.model, billing, cached: false, costUsd: 0, error: err.message });
        throw err;
      }
    }
    const costOf = (u: Usage) => this.cost(config, billing, step.model, u);
    const entry = (usage: Usage | undefined, costUsd: number, error?: string) =>
      this.ledger.append({
        ...base,
        estimateUsd: maxUsd ?? 0,
        costUsd,
        cached: false,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        ...(error ? { error: error.slice(0, 300) } : {}),
      });
    let result;
    try {
      result = await this.registry.agent(step.provider, pc).run({ ...call, model: step.model, effort: step.effort, maxUsd, costOf, signal: options.signal });
    } catch (err) {
      const usage = (err as { usage?: Usage }).usage;
      const costUsd = usage ? costOf(usage) : 0;
      const message = err instanceof Error ? err.message : String(err);
      await entry(usage, costUsd, message);
      onCall({ stage: step.stage, provider: step.provider, model: step.model, billing, cached: false, costUsd, error: message });
      throw err instanceof ProviderError || err instanceof BudgetError ? err : new ProviderError(step.provider, message);
    }
    const costUsd = costOf(result.usage);
    await entry(result.usage, costUsd);
    onCall({ stage: step.stage, provider: step.provider, model: step.model, billing, cached: false, costUsd });
    return { ...result, provider: step.provider, billing, costUsd };
  }

  async complete(
    step: StepConfig,
    call: TextCall,
    options: CallOptions & { signal?: AbortSignal; workdir?: string },
    jobId?: string,
    onCall: (e: CallEvent) => void = () => {},
  ): Promise<CallOutcome> {
    return this.withFallback(step, options.signal, async (a) =>
      this.attempt<TextResult, TextResult>({
        stage: step.stage,
        a,
        key: await this.key(step.stage, a, call),
        estimateUsd: priceOf(this.config.get(), a.model, { inputTokens: callInputTokens(call), outputTokens: options.outputTokens ?? 1000 }),
        invoke: (pc) => this.registry.text(a.provider, pc).complete({ ...call, model: a.model, effort: a.effort, signal: options.signal, workdir: options.workdir }),
        validate: options.validate,
        encode: (r) => r,
        decode: (r) => r,
        jobId,
        onCall,
      }),
    );
  }

  /** One image call (generate or edit). */
  async image(step: StepConfig, call: ImageCall, options: ImageCallOptions = {}, jobId?: string, onCall: (e: CallEvent) => void = () => {}): Promise<ImageOutcome> {
    const { op, ...request } = call;
    const outputImageTokens = options.outputImageTokens ?? imageOutputTokens(call.size, call.quality);
    return this.withFallback(step, options.signal, async (a) =>
      this.attempt<ImageResult, CachedImages>({
        stage: step.stage,
        a,
        key: await this.imageKey(step.stage, a, call),
        estimateUsd: priceOf(this.config.get(), a.model, imageUsage(call.prompt.length, call.refs?.length ?? 0, outputImageTokens)),
        invoke: (pc) => {
          const provider = this.registry.image(a.provider, pc);
          const req = { ...request, model: a.model, signal: options.signal };
          return op === 'edit' ? provider.edit(req) : provider.generate(req);
        },
        validate: (r) => {
          if (!r.images.length) throw new Error('the image provider returned no picture');
        },
        encode: (r) => ({ ...r, images: r.images.map((img) => ({ data: img.data.toString('base64'), mediaType: img.mediaType })) }),
        decode: (c) => ({ ...c, images: c.images.map((img) => ({ data: Buffer.from(img.data, 'base64'), mediaType: img.mediaType })) }),
        jobId,
        onCall,
      }),
    );
  }

  /** Runs the step's provider, then its fallback when the first one fails. */
  private async withFallback<T>(step: StepConfig, signal: AbortSignal | undefined, run: (a: Attempt) => Promise<T>): Promise<T> {
    const attempts: Attempt[] = [{ provider: step.provider, model: step.model, effort: step.effort }];
    if (step.fallback) attempts.push(step.fallback);
    let lastError: unknown;
    for (const a of attempts) {
      try {
        return await run(a);
      } catch (err) {
        lastError = err;
        if (signal?.aborted) break;
      }
    }
    throw lastError;
  }

  /** cache -> budget -> provider -> ledger -> validation -> cache, for one provider and model. */
  private async attempt<R extends { usage: Usage }, C>(p: {
    stage: string;
    a: Attempt;
    key: string;
    /** Price-list estimate (ignored for free providers). */
    estimateUsd: number;
    invoke: (pc: ProviderConfig) => Promise<R>;
    validate?: (result: R) => void;
    /** To and from the JSON stored in the cache. */
    encode: (result: R) => C;
    decode: (stored: C) => R;
    jobId: string | undefined;
    onCall: (e: CallEvent) => void;
  }): Promise<R & { cached: boolean; provider: string; billing: Billing; costUsd: number }> {
    const { stage, a, key, jobId, onCall } = p;
    const config = this.config.get();
    const pc = providerConfig(config, a.provider);
    const billing = pc.billing;
    const base = { at: new Date(this.now()).toISOString(), job: jobId, stage, provider: a.provider, model: a.model, billing };

    const stored = await this.cache.get<C>(key);
    if (stored !== undefined) {
      let hit: R | undefined;
      try {
        hit = p.decode(stored);
        p.validate?.(hit);
      } catch {
        hit = undefined;
      }
      if (hit) {
        await this.ledger.append({ ...base, estimateUsd: 0, costUsd: 0, cached: true });
        onCall({ stage, provider: a.provider, model: a.model, billing, cached: true, costUsd: 0 });
        return { ...hit, cached: true, provider: a.provider, billing, costUsd: 0 };
      }
    }

    const estimateUsd = billing === 'free' ? 0 : p.estimateUsd;
    try {
      await this.ledger.check(billing, estimateUsd, config.budget.monthlyUsd, new Date(this.now()));
    } catch (err) {
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd: 0, error: (err as BudgetError).message });
      throw err;
    }

    let result: R;
    try {
      result = await p.invoke(pc);
    } catch (err) {
      const usage = (err as { usage?: Usage }).usage;
      const costUsd = usage ? this.cost(config, billing, a.model, usage) : 0;
      const message = err instanceof Error ? err.message : String(err);
      await this.ledger.append({ ...base, estimateUsd, costUsd, cached: false, error: message.slice(0, 300) });
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd, error: message });
      throw err;
    }

    const costUsd = this.cost(config, billing, a.model, result.usage);
    const u = result.usage;
    await this.ledger.append({
      ...base,
      estimateUsd,
      costUsd,
      cached: false,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      inputImageTokens: u.inputImageTokens,
      outputImageTokens: u.outputImageTokens,
      images: u.images,
    });
    try {
      p.validate?.(result);
    } catch (err) {
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd });
    await this.cache.set(key, p.encode(result));
    return { ...result, cached: false, provider: a.provider, billing, costUsd };
  }

  /** Actual cost: what the provider reported, else the price list; 0 for free providers. */
  private cost(config: PipelineConfig, billing: Billing, model: string, usage: Usage): number {
    if (billing === 'free') return 0;
    return round(usage.costUsd ?? priceOf(config, model, usage));
  }
}
