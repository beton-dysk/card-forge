/**
 * Runtime: how stages (and the router) call text and image providers. Every call goes through
 *
 *   cache lookup -> budget check (paid providers: the month, then the job's own cap)
 *     -> provider -> ledger -> validation -> cache
 *
 * and, when the provider fails or its answer does not validate, the step's fallback
 * (provider + model) is tried the same way.
 */
import { cacheKey, fileHash, type StageCache } from './cache.ts';
import { providerConfig, type ConfigStore, type PipelineConfig, type ProviderConfig } from './config.ts';
import type { Registry } from './registry.ts';
import { ProviderError } from './types.ts';
import { BudgetError, JobBudgetError, round, type Ledger } from './ledger.ts';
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

/**
 * The cost cap of one job (`intents.<intent>.maxUsd`): shared by every stage of the job, so
 * the runtime refuses a paid call once the job's spend plus the call's estimate would pass it.
 */
export interface JobBudget {
  /** The cap, USD; undefined: no cap (only the monthly budget applies). */
  maxUsd?: number;
  /** Paid (billing: usd) spend of the job so far, USD. */
  spentUsd: number;
  /** Estimates of paid calls still running (concurrent icon calls), counted against the cap too. */
  reservedUsd?: number;
}

/** Who a call is for: the job id (ledger), the progress callback and the job's cost cap. */
export interface JobContext {
  id?: string;
  onCall?: (e: CallEvent) => void;
  budget?: JobBudget;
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
 * Rough image output tokens of one 1024x1024 picture per quality, GPT Image 2.5 (flare and
 * sunburst), from OpenAI's per-image calculator as pricing pages quote it (checked
 * 2026-12-04; at 30 $/M: low 0.0059 $, medium 0.0132 $, high 0.0527 $, xhigh 0.094 $, max
 * 0.211 $). Verify on the pricing page before relying on them.
 */
export const IMAGE_TOKENS_1024: Record<string, number> = { low: 196, medium: 439, high: 1756, xhigh: 3133, max: 7033 };

/**
 * Rough image output tokens of one picture: IMAGE_TOKENS_1024 scaled by area (quality auto:
 * as high). Stages take the step param `outputTokens` instead when it is set.
 */
export function imageOutputTokens(size: string | undefined, quality: string | undefined): number {
  const m = /^(\d+)x(\d+)$/.exec(size ?? '');
  const area = m ? (Number(m[1]) * Number(m[2])) / (1024 * 1024) : 1.5;
  const base = IMAGE_TOKENS_1024[quality ?? ''] ?? IMAGE_TOKENS_1024.high!;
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

  /**
   * A StageRuntime for one job: calls are tagged with the job id and reported to `onCall`.
   * Pass the same `budget` to every stage of a job, so its cap covers the whole job.
   */
  forJob(jobId: string | undefined, onCall: (e: CallEvent) => void = () => {}, budget?: JobBudget): StageRuntime {
    const job: JobContext = { id: jobId, onCall, budget };
    return {
      complete: (step, call, options) => this.complete(step, call, options ?? {}, job),
      estimateText: (step, call, outputTokens) => this.estimateText(step, call, outputTokens),
      image: (step, call, options) => this.image(step, call, options ?? {}, job),
      estimateImages: (step, spec) => this.estimateImages(step, spec),
      agent: (step, call, options) => this.agent(step, call, options, job),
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
  async agent(step: StepConfig, call: AgentCall, options: AgentCallOptions, job: JobContext = {}): Promise<AgentOutcome> {
    const onCall = job.onCall ?? (() => {});
    const config = this.config.get();
    const pc = providerConfig(config, step.provider);
    const billing = pc.billing;
    const at = new Date(this.now());
    const base = { at: at.toISOString(), job: job.id, stage: step.stage, provider: step.provider, model: step.model, billing };
    let maxUsd: number | undefined;
    if (billing === 'usd') {
      const { usd } = await this.ledger.month(at);
      const left = round(config.budget.monthlyUsd - usd);
      const cap = job.budget?.maxUsd;
      // Calls still running (reserved) count too; a negative rest is refused below.
      const jobLeft = cap === undefined ? Infinity : round(cap - job.budget!.spentUsd - (job.budget!.reservedUsd ?? 0));
      maxUsd = Math.min(options.maxUsd, left, jobLeft);
      // Not even a few turns fit: refuse before anything is spent.
      if (maxUsd < Math.min(options.maxUsd, 0.01)) {
        const err = cap !== undefined && jobLeft < left ? new JobBudgetError(job.budget!.spentUsd, options.maxUsd, cap) : new BudgetError(usd, options.maxUsd, config.budget.monthlyUsd);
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
        cachedInputTokens: usage?.cachedInputTokens,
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
      this.spend(job, billing, costUsd);
      await entry(usage, costUsd, message);
      onCall({ stage: step.stage, provider: step.provider, model: step.model, billing, cached: false, costUsd, error: message });
      throw err instanceof ProviderError || err instanceof BudgetError ? err : new ProviderError(step.provider, message);
    }
    const costUsd = costOf(result.usage);
    this.spend(job, billing, costUsd);
    await entry(result.usage, costUsd);
    onCall({ stage: step.stage, provider: step.provider, model: step.model, billing, cached: false, costUsd });
    return { ...result, provider: step.provider, billing, costUsd };
  }

  async complete(
    step: StepConfig,
    call: TextCall,
    options: CallOptions & { signal?: AbortSignal; workdir?: string },
    job: JobContext = {},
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
        job,
      }),
    );
  }

  /** One image call (generate or edit). */
  async image(step: StepConfig, call: ImageCall, options: ImageCallOptions = {}, job: JobContext = {}): Promise<ImageOutcome> {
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
        job,
      }),
    );
  }

  /**
   * Runs the step's provider, then its fallback when the first one fails. A permanent
   * ProviderError (the request was refused, e.g. an invalid schema: a 400) skips a fallback on
   * the same provider, which would fail the same way; rate limits, 5xx and timeouts still fall back.
   */
  private async withFallback<T>(step: StepConfig, signal: AbortSignal | undefined, run: (a: Attempt) => Promise<T>): Promise<T> {
    const attempts: Attempt[] = [{ provider: step.provider, model: step.model, effort: step.effort }];
    if (step.fallback) attempts.push(step.fallback);
    let lastError: unknown;
    for (const a of attempts) {
      if (lastError instanceof ProviderError && lastError.permanent && lastError.provider === a.provider) break;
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
    job: JobContext;
  }): Promise<R & { cached: boolean; provider: string; billing: Billing; costUsd: number }> {
    const { stage, a, key, job } = p;
    const onCall = job.onCall ?? (() => {});
    const config = this.config.get();
    const pc = providerConfig(config, a.provider);
    const billing = pc.billing;
    const base = { at: new Date(this.now()).toISOString(), job: job.id, stage, provider: a.provider, model: a.model, billing };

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
      const cap = job.budget?.maxUsd;
      const held = (job.budget?.spentUsd ?? 0) + (job.budget?.reservedUsd ?? 0);
      if (billing === 'usd' && cap !== undefined && held + estimateUsd > cap + 1e-9) throw new JobBudgetError(round(held), estimateUsd, cap);
    } catch (err) {
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd: 0, error: (err as BudgetError).message });
      throw err;
    }

    // Held against the job's cap while the call runs, so concurrent calls cannot all pass it.
    const reserve = (sign: 1 | -1) => {
      if (job.budget && billing === 'usd') job.budget.reservedUsd = round(Math.max(0, (job.budget.reservedUsd ?? 0) + sign * estimateUsd));
    };
    let result: R;
    reserve(1);
    try {
      result = await p.invoke(pc);
    } catch (err) {
      reserve(-1);
      const usage = (err as { usage?: Usage }).usage;
      const costUsd = usage ? this.cost(config, billing, a.model, usage) : 0;
      const message = err instanceof Error ? err.message : String(err);
      this.spend(job, billing, costUsd);
      await this.ledger.append({ ...base, estimateUsd, costUsd, cached: false, error: message.slice(0, 300) });
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd, error: message });
      throw err;
    }

    reserve(-1);
    const costUsd = this.cost(config, billing, a.model, result.usage);
    this.spend(job, billing, costUsd);
    const u = result.usage;
    await this.ledger.append({
      ...base,
      estimateUsd,
      costUsd,
      cached: false,
      inputTokens: u.inputTokens,
      cachedInputTokens: u.cachedInputTokens,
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

  /** Adds a paid call's cost to the job's spend (its cap). */
  private spend(job: JobContext, billing: Billing, costUsd: number): void {
    if (job.budget && billing === 'usd') job.budget.spentUsd = round(job.budget.spentUsd + costUsd);
  }

  /** Actual cost: what the provider reported, else the price list; 0 for free providers. */
  private cost(config: PipelineConfig, billing: Billing, model: string, usage: Usage): number {
    if (billing === 'free') return 0;
    return round(usage.costUsd ?? priceOf(config, model, usage));
  }
}
