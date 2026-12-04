/**
 * Runtime: how stages (and the router) call providers. Every call goes through
 *
 *   cache lookup -> budget check (paid providers) -> provider -> ledger -> validation -> cache
 *
 * and, when the provider fails or its answer does not validate, the step's fallback
 * (provider + model) is tried the same way.
 */
import { round, type BudgetError, type Ledger } from './ledger.ts';
import { cacheKey, fileHash, type StageCache } from './cache.ts';
import { providerConfig, type ConfigStore, type PipelineConfig } from './config.ts';
import type { Registry } from './registry.ts';
import type { Billing, CallOptions, CallOutcome, Effort, StageEstimate, StageRuntime, StepConfig, TextCall, TextResult, Usage } from './types.ts';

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
  return round(((usage.inputTokens ?? 0) * p.input + (usage.outputTokens ?? 0) * p.output) / 1e6 + (usage.images ?? 0) * p.image + p.call);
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

  async estimateText(step: StepConfig, call: TextCall, outputTokens: number): Promise<StageEstimate> {
    const config = this.config.get();
    const billing = providerConfig(config, step.provider).billing;
    const cached = await this.cache.has(await this.key(step.stage, step, call));
    const usd = cached || billing === 'free' ? 0 : priceOf(config, step.model, { inputTokens: callInputTokens(call), outputTokens });
    return { usd: billing === 'usd' ? usd : 0, planUsd: billing === 'claude-plan' ? usd : 0, cached };
  }

  async complete(
    step: StepConfig,
    call: TextCall,
    options: CallOptions & { signal?: AbortSignal; workdir?: string },
    jobId?: string,
    onCall: (e: CallEvent) => void = () => {},
  ): Promise<CallOutcome> {
    const attempts: Attempt[] = [{ provider: step.provider, model: step.model, effort: step.effort }];
    if (step.fallback) attempts.push(step.fallback);
    let lastError: unknown;
    for (const a of attempts) {
      try {
        return await this.attempt(step.stage, a, call, options, jobId, onCall);
      } catch (err) {
        lastError = err;
        if (options.signal?.aborted) break;
      }
    }
    throw lastError;
  }

  private async attempt(
    stage: string,
    a: Attempt,
    call: TextCall,
    options: CallOptions & { signal?: AbortSignal; workdir?: string },
    jobId: string | undefined,
    onCall: (e: CallEvent) => void,
  ): Promise<CallOutcome> {
    const config = this.config.get();
    const pc = providerConfig(config, a.provider);
    const billing = pc.billing;
    const key = await this.key(stage, a, call);
    const at = () => new Date(this.now()).toISOString();
    const base = { at: at(), job: jobId, stage, provider: a.provider, model: a.model, billing };

    const hit = await this.cache.get<TextResult>(key);
    if (hit) {
      let valid = true;
      try {
        options.validate?.(hit);
      } catch {
        valid = false;
      }
      if (valid) {
        await this.ledger.append({ ...base, estimateUsd: 0, costUsd: 0, cached: true });
        onCall({ stage, provider: a.provider, model: a.model, billing, cached: true, costUsd: 0 });
        return { ...hit, cached: true, provider: a.provider, billing, costUsd: 0 };
      }
    }

    const estimateUsd = billing === 'free' ? 0 : priceOf(config, a.model, { inputTokens: callInputTokens(call), outputTokens: options.outputTokens ?? 1000 });
    try {
      await this.ledger.check(billing, estimateUsd, config.budget.monthlyUsd, new Date(this.now()));
    } catch (err) {
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd: 0, error: (err as BudgetError).message });
      throw err;
    }

    const provider = this.registry.text(a.provider, pc);
    let result: TextResult;
    try {
      result = await provider.complete({ ...call, model: a.model, effort: a.effort, signal: options.signal, workdir: options.workdir });
    } catch (err) {
      const usage = (err as { usage?: Usage }).usage;
      const costUsd = usage ? this.cost(config, billing, a.model, usage) : 0;
      const message = err instanceof Error ? err.message : String(err);
      await this.ledger.append({ ...base, estimateUsd, costUsd, cached: false, error: message.slice(0, 300) });
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd, error: message });
      throw err;
    }

    const costUsd = this.cost(config, billing, a.model, result.usage);
    await this.ledger.append({
      ...base,
      estimateUsd,
      costUsd,
      cached: false,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      images: result.usage.images,
    });
    try {
      options.validate?.(result);
    } catch (err) {
      onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    onCall({ stage, provider: a.provider, model: a.model, billing, cached: false, costUsd });
    await this.cache.set(key, result);
    return { ...result, cached: false, provider: a.provider, billing, costUsd };
  }

  /** Actual cost: what the provider reported, else the price list; 0 for free providers. */
  private cost(config: PipelineConfig, billing: Billing, model: string, usage: Usage): number {
    if (billing === 'free') return 0;
    return round(usage.costUsd ?? priceOf(config, model, usage));
  }
}
