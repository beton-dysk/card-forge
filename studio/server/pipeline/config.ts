/**
 * Pipeline config: studio/pipeline.default.yaml (in the repository) deep-merged with the
 * optional override $CF_STUDIO_DIR/pipeline.yaml (objects merge key by key, lists and
 * scalars replace, `null` removes a key). The override is re-read when its modification time or size changes, so
 * switching a provider needs no deploy. An invalid override is reported (status().error)
 * and the default is used instead.
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { INTENTS, PIPELINE_MODES, type Billing, type PipelineMode, type RoutedRequest, type StepConfig } from './types.ts';

export const DEFAULT_CONFIG_FILE = resolve(import.meta.dirname, '../../pipeline.default.yaml');
export const OVERRIDE_FILE = 'pipeline.yaml';

const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const name = z.string().regex(/^[a-z][a-z0-9_-]*$/, 'must be a lowercase name (letters, digits, _ or -)');

export const ProviderConfigSchema = z.strictObject({
  /** Implementation (registry.ts): claude-code, openai-text, fake. */
  type: z.string().min(1),
  billing: z.enum(['usd', 'claude-plan', 'free']),
  /** Per-call timeout, seconds. */
  timeoutSec: z.number().positive().max(3600).default(120),
  /** Implementation-specific options. */
  options: z.record(z.string(), z.unknown()).default({}),
});

export const PriceSchema = z.strictObject({
  /** USD per million input tokens. */
  input: z.number().min(0).default(0),
  /** USD per million cached input tokens (prompt cache hits); default: `input`. */
  cachedInput: z.number().min(0).optional(),
  /** USD per million output tokens. */
  output: z.number().min(0).default(0),
  /** USD per million image input tokens (image models: reference pictures). */
  imageInput: z.number().min(0).default(0),
  /** USD per million image output tokens (image models: generated pictures). */
  imageOutput: z.number().min(0).default(0),
  /** USD per generated image (image models). */
  image: z.number().min(0).default(0),
  /** USD per call, on top of the rest. */
  call: z.number().min(0).default(0),
});

const FallbackSchema = z.strictObject({ provider: name, model: z.string().min(1), effort: EffortSchema.optional() });

export const StepSchema = z.strictObject({
  stage: name,
  provider: name,
  model: z.string().min(1),
  effort: EffortSchema.optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  fallback: FallbackSchema.optional(),
  /** Run the step only in these modes of the request (requestMode); omitted: always. */
  modes: z.array(z.enum(PIPELINE_MODES)).min(1).optional(),
});

export const IntentSchema = z.strictObject({
  stages: z.array(StepSchema),
  /** Cost cap of one job of this intent, USD: the runtime refuses a paid call that would pass it. */
  maxUsd: z.number().positive().optional(),
});

export const PipelineConfigSchema = z
  .strictObject({
    version: z.literal(1),
    budget: z.strictObject({
      /** Monthly limit of paid (billing: usd) calls, USD. */
      monthlyUsd: z.number().min(0),
    }),
    providers: z.record(name, ProviderConfigSchema),
    /** Model id -> price. A paid model without a price is estimated at 0 (and warned about). */
    prices: z.record(z.string(), PriceSchema).default({}),
    router: z.strictObject({
      provider: name,
      model: z.string().min(1),
      effort: EffortSchema.optional(),
      fallback: FallbackSchema.optional(),
    }),
    intents: z.partialRecord(z.enum(INTENTS), IntentSchema).default({}),
    jobs: z
      .strictObject({
        /** Render previews of changed cards with the server's render session. */
        previews: z.boolean().default(true),
        maxPreviews: z.number().int().min(0).max(24).default(6),
      })
      .default({ previews: true, maxPreviews: 6 }),
  })
  .superRefine((c, ctx) => {
    const provider = (p: string, path: (string | number)[]) => {
      if (!Object.hasOwn(c.providers, p)) ctx.addIssue({ code: 'custom', path, message: `unknown provider "${p}" (providers: ${Object.keys(c.providers).join(', ')})` });
    };
    provider(c.router.provider, ['router', 'provider']);
    if (c.router.fallback) provider(c.router.fallback.provider, ['router', 'fallback', 'provider']);
    for (const [intent, def] of Object.entries(c.intents)) {
      def?.stages.forEach((s, i) => {
        provider(s.provider, ['intents', intent, 'stages', i, 'provider']);
        if (s.fallback) provider(s.fallback.provider, ['intents', intent, 'stages', i, 'fallback', 'provider']);
      });
    }
  });

export type PipelineConfig = z.output<typeof PipelineConfigSchema>;
export type ProviderConfig = z.output<typeof ProviderConfigSchema>;
export type Price = z.output<typeof PriceSchema>;

/** Objects merge key by key; `null` removes a key; anything else in `over` replaces `base`. */
export function deepMerge(base: unknown, over: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === null) delete out[k];
    else out[k] = deepMerge(base[k], v);
  }
  return out;
}

function formatIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`).join('; ');
}

/** Parses and validates a config (raw YAML values); throws an Error with every problem listed. */
export function parsePipelineConfig(raw: unknown, knownStages?: ReadonlySet<string>, knownProviderTypes?: ReadonlySet<string>): PipelineConfig {
  const r = PipelineConfigSchema.safeParse(raw);
  if (!r.success) throw new Error(formatIssues(r.error));
  const problems: string[] = [];
  if (knownProviderTypes) {
    for (const [n, p] of Object.entries(r.data.providers)) {
      if (!knownProviderTypes.has(p.type)) problems.push(`providers.${n}.type: unknown provider type "${p.type}" (known: ${[...knownProviderTypes].join(', ')})`);
    }
  }
  if (knownStages) {
    for (const [intent, def] of Object.entries(r.data.intents)) {
      def?.stages.forEach((s, i) => {
        if (!knownStages.has(s.stage)) problems.push(`intents.${intent}.stages.${i}.stage: unknown stage "${s.stage}" (known: ${[...knownStages].join(', ')})`);
      });
    }
  }
  if (problems.length) throw new Error(problems.join('; '));
  return r.data;
}

export interface ConfigStatus {
  /** Where the active config came from. */
  source: 'default' | 'override';
  /** Path of the override file. */
  overrideFile: string;
  /** Why the override was not used (it exists but is invalid). */
  error?: string;
}

export interface ConfigStoreOptions {
  /** Workspace root ($CF_STUDIO_DIR); the override is <studioDir>/pipeline.yaml. */
  studioDir: string;
  defaultFile?: string;
  knownStages?: ReadonlySet<string>;
  knownProviderTypes?: ReadonlySet<string>;
  log?: Pick<Console, 'warn' | 'log'>;
}

/** The active config, re-validated whenever the override file changes. */
export class ConfigStore {
  readonly overrideFile: string;
  private readonly defaultRaw: unknown;
  private readonly defaultConfig: PipelineConfig;
  private readonly opts: ConfigStoreOptions;
  private seen = '';
  private current: PipelineConfig;
  private state: ConfigStatus;

  constructor(opts: ConfigStoreOptions) {
    this.opts = opts;
    this.overrideFile = resolve(opts.studioDir, OVERRIDE_FILE);
    const file = opts.defaultFile ?? DEFAULT_CONFIG_FILE;
    this.defaultRaw = parse(readFileSync(file, 'utf8'));
    try {
      this.defaultConfig = parsePipelineConfig(this.defaultRaw, opts.knownStages, opts.knownProviderTypes);
    } catch (err) {
      throw new Error(`${file}: ${(err as Error).message}`);
    }
    this.current = this.defaultConfig;
    this.state = { source: 'default', overrideFile: this.overrideFile };
  }

  /** The active config (reloads the override when it changed). */
  get(): PipelineConfig {
    this.refresh();
    return this.current;
  }

  status(): ConfigStatus {
    this.refresh();
    return this.state;
  }

  private refresh(): void {
    let stamp = 'missing';
    try {
      const info = statSync(this.overrideFile);
      stamp = `${info.mtimeMs}:${info.size}`;
    } catch {
      // No override.
    }
    if (stamp === this.seen) return;
    this.seen = stamp;
    if (stamp === 'missing') {
      this.current = this.defaultConfig;
      this.state = { source: 'default', overrideFile: this.overrideFile };
      return;
    }
    try {
      const raw = parse(readFileSync(this.overrideFile, 'utf8')) as unknown;
      if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) throw new Error('the file must hold a mapping');
      this.current = parsePipelineConfig(deepMerge(this.defaultRaw, raw ?? {}), this.opts.knownStages, this.opts.knownProviderTypes);
      this.state = { source: 'override', overrideFile: this.overrideFile };
      this.opts.log?.log(`studio: pipeline config loaded from ${this.overrideFile}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.current = this.defaultConfig;
      this.state = { source: 'default', overrideFile: this.overrideFile, error: message };
      (this.opts.log ?? console).warn(`studio: ${this.overrideFile} is invalid, using the default pipeline config: ${message}`);
    }
  }
}

/** The provider config of a name, or an error. */
export function providerConfig(config: PipelineConfig, provider: string): ProviderConfig {
  const p = config.providers[provider];
  if (!p) throw new Error(`unknown provider "${provider}"`);
  return p;
}

export function billingOf(config: PipelineConfig, provider: string): Billing {
  return providerConfig(config, provider).billing;
}

/** The router as a step (so it goes through the same runtime as stages). */
export function routerStep(config: PipelineConfig): StepConfig {
  const r = config.router;
  return { stage: 'router', provider: r.provider, model: r.model, effort: r.effort, params: {}, fallback: r.fallback };
}

/**
 * The mode of a request, which picks the steps that run (`modes:` of a step):
 * - frame-from-description: `frame`;
 * - template-from-reference: `trace` when the router's param says so or the request asks to
 *   keep the picture („jak na zdjęciu”, „odrysuj”, „trace”); otherwise `rebuild`;
 * - other intents: none (steps with `modes:` never run there).
 */
export function requestMode(request: Pick<RoutedRequest, 'intent' | 'params' | 'prompt'>): PipelineMode | undefined {
  if (request.intent === 'frame-from-description') return 'frame';
  if (request.intent !== 'template-from-reference') return undefined;
  const p = (request.params.mode ?? '').toLowerCase();
  if (p === 'trace' || p === 'rebuild') return p;
  return /jak na zdj|\btrace\b|odrys|obrys/i.test(request.prompt) ? 'trace' : 'rebuild';
}

/** The steps of a request's intent that run in its mode. */
export function activeSteps(config: PipelineConfig, request: Pick<RoutedRequest, 'intent' | 'params' | 'prompt'>): StepConfig[] {
  const mode = requestMode(request);
  return (config.intents[request.intent]?.stages ?? []).filter((s) => !s.modes || (mode !== undefined && s.modes.includes(mode)));
}

/** Whether the router or any stage (or fallback) uses a provider billed as `billing`. */
export function usesBilling(config: PipelineConfig, billing: Billing): boolean {
  const steps = [config.router, ...Object.values(config.intents).flatMap((d) => d?.stages ?? [])];
  const names = steps.flatMap((s) => [s.provider, s.fallback?.provider]).filter((n): n is string => Boolean(n));
  return names.some((n) => config.providers[n]?.billing === billing);
}
