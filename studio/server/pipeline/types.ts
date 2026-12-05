/**
 * Interfaces of the AI pipeline (docs/studio.md, "AI assistant"). Every provider and stage is
 * picked by name from the pipeline config (studio/pipeline.default.yaml, overridable at
 * $CF_STUDIO_DIR/pipeline.yaml), so swapping a model or a vendor never changes code.
 *
 * - TextProvider: one structured completion (router, deck edits).
 * - ImageProvider: image generation and editing (image-gen, image-edit).
 * - AgentProvider: an agent run in a job sandbox with the tools a stage gives it (template-agent).
 * - Stage: one step of an intent; it estimates its cost and runs against a job.
 */
import type { Library } from '../../../src/library.ts';

/** Reasoning effort, as the Claude Code CLI names it; providers map it to their own scale. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Who pays for a provider's calls:
 * - `usd`: a paid API; counts against the monthly USD budget,
 * - `claude-plan`: the owner's Claude subscription; tracked separately, never counts against the budget,
 * - `free`: local or fake; costs nothing.
 */
export type Billing = 'usd' | 'claude-plan' | 'free';

/** A JSON Schema for structured output, with a name (OpenAI needs one; the fake provider dispatches on it). */
export interface JsonSchema {
  name: string;
  schema: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** A picture on disk given to a model. */
export interface InputImage {
  /** Absolute path. */
  path: string;
  /** Workspace path (e.g. uploads/x.png), for prompts and logs. */
  name: string;
  mediaType: string;
}

/** Token usage and cost as reported by a provider (any field may be missing). */
export interface Usage {
  /** Text input tokens (all of them, cached ones included). */
  inputTokens?: number;
  /** Of inputTokens, those served from the provider's prompt cache (priced at `cachedInput`). */
  cachedInputTokens?: number;
  /** Text output tokens. */
  outputTokens?: number;
  /** Image input tokens (image models: the reference pictures). */
  inputImageTokens?: number;
  /** Image output tokens (image models: the generated pictures). */
  outputImageTokens?: number;
  /** Images produced (image providers). */
  images?: number;
  /** Cost reported by the provider itself (Claude Code's total_cost_usd). */
  costUsd?: number;
}

export interface TextRequest {
  system: string;
  messages: ChatMessage[];
  images?: InputImage[];
  /** Structured output: the result's `data` follows this schema. */
  schema?: JsonSchema;
  model: string;
  effort?: Effort;
  /** Per-call directory the provider may use as its working directory. */
  workdir?: string;
  signal?: AbortSignal;
}

export interface TextResult {
  /** Raw text of the answer. */
  text: string;
  /** Parsed structured output (with `schema`). */
  data?: unknown;
  usage: Usage;
  model: string;
}

export interface TextProvider {
  readonly name: string;
  complete(request: TextRequest): Promise<TextResult>;
}

export type ImageQuality = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';
export type ImageBackground = 'transparent' | 'opaque' | 'auto';

export interface ImageRequest {
  prompt: string;
  /** Reference pictures (style, the card art to edit); edit() needs at least one. */
  refs?: InputImage[];
  /** e.g. 1024x1536; omitted: the API's default. */
  size?: string;
  quality?: ImageQuality;
  background?: ImageBackground;
  /** png (default), webp or jpeg. */
  outputFormat?: string;
  /** Extra API parameters passed through as they are (e.g. input_fidelity, moderation). */
  extra?: Record<string, unknown>;
  model: string;
  signal?: AbortSignal;
}

export interface ImageResult {
  images: { data: Buffer; mediaType: string }[];
  usage: Usage;
  model: string;
}

export interface ImageProvider {
  readonly name: string;
  generate(request: ImageRequest): Promise<ImageResult>;
  edit(request: ImageRequest): Promise<ImageResult>;
}

/** What a tool returns to the agent: text, optionally with pictures (e.g. a rendered card). */
export interface AgentToolOutput {
  text: string;
  images?: { data: Buffer; mediaType: string }[];
}

/**
 * A tool an agent may call. The stage implements it (e.g. scoped to a job sandbox); the
 * provider only describes it to the model and runs it. A throw is reported to the model as
 * a tool error, so it can correct itself.
 */
export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments (an object). */
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolOutput>;
}

export interface AgentRequest {
  /** The task (first user message). */
  task: string;
  /** System prompt. */
  system?: string;
  /** Pictures attached to the task (e.g. the reference card). */
  images?: InputImage[];
  /** The agent's working directory (a job sandbox; it may write only there). */
  workdir: string;
  /**
   * CLI tool names for agents that bring their own tools (claude-code), e.g.
   * ["Read", "Write", "Edit"]. Providers with a tool loop (openai-agent) use `toolset`.
   */
  tools: string[];
  /** Tools implemented by the stage (openai-agent). */
  toolset?: AgentTool[];
  model: string;
  maxTurns?: number;
  effort?: Effort;
  /** Structured final answer. */
  schema?: JsonSchema;
  /** Stop once the run would cost more than this (USD, with `costOf`). */
  maxUsd?: number;
  /** Cost of usage so far, USD (from the price list). */
  costOf?: (usage: Usage) => number;
  /** Progress messages for the user (Polish), e.g. the tool being run. */
  progress?: (message: string) => void;
  signal?: AbortSignal;
}

export interface AgentResult {
  text: string;
  data?: unknown;
  usage: Usage;
  turns?: number;
}

export interface AgentProvider {
  readonly name: string;
  run(request: AgentRequest): Promise<AgentResult>;
}

/**
 * A provider failed (not configured, network, bad output, timeout). The runtime may try the fallback.
 * `permanent`: the request itself was refused (a 400 such as an invalid schema, a local schema
 * check): the same request fails the same way on any model of this provider, so the runtime
 * skips a fallback on the same provider. Rate limits, 5xx and timeouts are not permanent.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly permanent: boolean;
  constructor(provider: string, message: string, opts: { permanent?: boolean } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.permanent = opts.permanent ?? false;
  }
}

/**
 * True for an HTTP status of a request error that a retry or another model will not fix: 4xx
 * other than 408 (timeout), 409 (conflict) and 429 (rate limit).
 */
export function isPermanentStatus(status: unknown): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

/* ------------------------------------------------------------------ stages */

/** What the router understood. */
export const INTENTS = [
  'edit-cards',
  'add-cards',
  'style-reference',
  'art',
  'icons',
  'template-from-reference',
  'frame-from-description',
  'game-setup',
  'unknown',
] as const;
export type Intent = (typeof INTENTS)[number];

/**
 * How an intent runs (config.ts requestMode): template-from-reference redraws the frame
 * (`rebuild`, default) or keeps the picture as the frame (`trace`); frame-from-description is
 * `frame`. Steps with `modes:` in the config run only in those modes.
 */
export const PIPELINE_MODES = ['trace', 'rebuild', 'frame'] as const;
export type PipelineMode = (typeof PIPELINE_MODES)[number];

export interface Target {
  deck?: string;
  card?: string;
  template?: string;
  /** A game (games/<game>/game.yaml) and one of its card types: their deck is decks/<game>-<type>/. */
  game?: string;
  type?: string;
}

/** The user's request as the stages see it. */
export interface AssistantRequest {
  prompt: string;
  /** Workspace paths of attached pictures (uploads/...). */
  attachments: string[];
  /** Where the user is (the view's deck, card and template). */
  context: Target & { view?: string };
}

export interface RoutedRequest extends AssistantRequest {
  intent: Intent;
  target: Target;
  params: Record<string, string>;
}

/** One configured step: which stage, with which provider and model. */
export interface StepConfig {
  stage: string;
  provider: string;
  model: string;
  effort?: Effort;
  params: Record<string, unknown>;
  fallback?: { provider: string; model: string; effort?: Effort };
  /** Run only in these request modes (see PipelineMode); omitted: always. */
  modes?: PipelineMode[];
}

/** One kind of provider call in a stage's estimate (e.g. „9 × ikona”), for the plan card. */
export interface EstimateCall {
  /** What the call makes, Polish (e.g. „odczyt karty”, „ramka”, „ikona”). */
  label: string;
  model: string;
  /** How many such calls (an upper bound when it depends on an earlier stage's answer). */
  count: number;
  /** USD of all `count` calls together. */
  usd: number;
}

/** Cost estimate of a stage (USD for paid providers; Claude plan usage separately). */
export interface StageEstimate {
  usd: number;
  planUsd: number;
  /** The answer is already in the cache: running costs nothing. */
  cached: boolean;
  /** The calls behind `usd`, listed in the plan. */
  calls?: EstimateCall[];
}

export interface StageProgress {
  (message: string): void;
}

/** A provider call as a stage asks for it (the model and effort come from the step). */
export type TextCall = Omit<TextRequest, 'model' | 'effort' | 'workdir' | 'signal'>;

export interface CallOptions {
  /** Checks the answer; a throw means "bad answer": not cached, the fallback is tried. */
  validate?: (result: TextResult) => void;
  /** Expected output tokens, for the budget check before the call (default 1000). */
  outputTokens?: number;
}

export interface CallOutcome extends TextResult {
  cached: boolean;
  /** Provider that answered (the fallback's name when it was used). */
  provider: string;
  billing: Billing;
  /** Actual cost, USD (Claude plan usage for `claude-plan`). */
  costUsd: number;
}

/** An image provider call as a stage asks for it (the model comes from the step). */
export interface ImageCall extends Omit<ImageRequest, 'model' | 'signal'> {
  /** generate: a new picture; edit: from the reference pictures. */
  op: 'generate' | 'edit';
}

export interface ImageCallOptions {
  /** Expected image output tokens per picture, for the budget check (see imageOutputTokens). */
  outputImageTokens?: number;
  signal?: AbortSignal;
}

export interface ImageOutcome extends ImageResult {
  cached: boolean;
  provider: string;
  billing: Billing;
  /** Actual cost, USD. */
  costUsd: number;
}

/** An agent run as a stage asks for it (the model, effort and turns come from the step). */
export type AgentCall = Omit<AgentRequest, 'model' | 'effort' | 'maxUsd' | 'costOf' | 'signal'>;

export interface AgentCallOptions {
  /** Most the run may cost, USD (lowered to what is left of the monthly budget). */
  maxUsd: number;
  signal?: AbortSignal;
}

export interface AgentOutcome extends AgentResult {
  provider: string;
  billing: Billing;
  /** Actual cost, USD. */
  costUsd: number;
}

/** Provider access for stages: cache, budget, ledger and fallback included (runtime.ts). */
export interface StageRuntime {
  complete(step: StepConfig, call: TextCall, options?: CallOptions & { signal?: AbortSignal; workdir?: string }): Promise<CallOutcome>;
  /** Estimate of one text call: input from the prompt size, `outputTokens` as given. */
  estimateText(step: StepConfig, call: TextCall, outputTokens: number): Promise<StageEstimate>;
  /** One image call (generate or edit), with the same cache, budget, ledger and fallback as text. */
  image(step: StepConfig, call: ImageCall, options?: ImageCallOptions): Promise<ImageOutcome>;
  /** Estimate of image calls whose prompt is not known yet: `count` pictures with `refs` reference pictures each. */
  estimateImages(step: StepConfig, spec: { count: number; promptChars: number; refs: number; outputImageTokens: number }): StageEstimate;
  /** One agent run: budget check, a cost cap, one ledger entry; never cached, no fallback. */
  agent(step: StepConfig, call: AgentCall, options: AgentCallOptions): Promise<AgentOutcome>;
  /** Estimate of an agent run from its expected usage. */
  estimateAgent(step: StepConfig, usage: Usage): StageEstimate;
}

/** Everything a stage gets (see jobs.ts). */
export interface StageContext {
  runtime: StageRuntime;
  /** The card library the job sees: repository, published, workspace, then the job's own files on top. */
  library: () => Promise<Library>;
  step: StepConfig;
  request: RoutedRequest;
  /** Job id (for logs and cache-independent naming). */
  jobId: string;
  /** Root of the job's copy of the workspace files (same layout as the workspace). */
  filesDir: string;
  /** A scratch directory for providers. */
  workDir: string;
  /** The request's attached pictures. */
  images: InputImage[];
  progress: StageProgress;
  /**
   * Values earlier stages left for later ones. During planning the estimates of one plan
   * share it too (e.g. card-read leaves the planned icon count for image-gen's estimate).
   */
  state: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface StageOutput {
  /** One Polish sentence for the user. */
  summary: string;
  /** Short lines with what changed. */
  details?: string[];
  /** Problems that do not block the result (Polish or engine messages). */
  warnings?: string[];
  /** Cards to render as previews. */
  previews?: { deck: string; template: string; cards: Record<string, unknown>[] }[];
  /** Previews the stage rendered itself (absolute PNG paths), e.g. of a template that is only in the job. */
  snapshots?: { deck: string; card: string; file: string; mode?: PreviewMode }[];
  /** Cost of a produced file (workspace path -> USD), shown next to the picture in the diff view. */
  fileCosts?: Record<string, number>;
  /** A new design (template) the stage built: the result view shows it and links to it. */
  design?: DesignSummary;
  /**
   * The job pauses after this stage until the user confirms („Dalej”), corrects („Popraw”: the
   * stage runs again with the correction) or cancels („Anuluj”). Nothing after it runs before.
   */
  confirm?: ConfirmRequest;
  /** The quality gate's verdict on the result (quality-gate stage). */
  quality?: QualityVerdict;
}

/** What a stage asks the user to confirm before the job goes on (StageOutput.confirm). */
export interface ConfirmRequest {
  /** Polish paragraph „Rozumiem to tak: …”. */
  understanding: string;
  /** Short Polish facts: what the picture is, the style, where the frame comes from, the size. */
  facts: string[];
  /** A wireframe of the layout (SVG, mm units), drawn in code. */
  wireframe: string;
  /** Problems worth a look before paying (Polish). */
  warnings: string[];
}

/** A paused job's question to the user, as the panel shows it (JobInfo.confirm, event `confirm`). */
export interface Confirmation extends ConfirmRequest {
  /** The stage that asked. */
  stage: string;
  /** What the rest of the job is estimated to cost (the calls after „Dalej”). */
  remaining: { usd: number; calls: EstimateCall[] };
  /** Paid so far in this job, USD. */
  spentUsd: number;
  /** The job's cost cap, USD. */
  maxUsd?: number;
  /** Corrections sent so far, and how many more are allowed. */
  corrections: number;
  correctionsLeft: number;
  /** Set when „Dalej” would pass the job's cap (Polish). */
  blocked?: string;
}

/** The quality gate's verdict (one cheap vision call on the finished card). */
export interface QualityVerdict {
  ok: boolean;
  /** What is wrong, Polish (empty when ok). */
  problems: string[];
  /** The gate did not run (no preview, provider failure): the result is unchecked. */
  skipped?: string;
}

/** What a preview picture shows: the card (trim), its debug overlay, or the colour zones. */
export type PreviewMode = 'trim' | 'debug' | 'zones';

/** A design (look only) made by the design pipeline, as the result view shows it. */
export interface DesignSummary {
  /** Template id of the design. */
  template: string;
  /** Its sample deck. */
  deck: string;
  name: string;
  /** Slots (layer id = field name), by role. */
  slots: { id: string; role: string; kind: string; sample: string; grow?: 'x' | 'y' }[];
  /** Recolourable zones (name = mask file name = CSS var). */
  zones: { name: string; color: string; description: string; coverage: number }[];
  /** What card-read understood („Rozumiem to tak: …”), when the read gave it. */
  understanding?: string;
}

export interface Stage {
  readonly id: string;
  /** Workspace paths the stage reads and may change (copied into the job before it runs). */
  inputs(request: RoutedRequest): string[];
  estimate(ctx: StageContext): Promise<StageEstimate>;
  run(ctx: StageContext): Promise<StageOutput>;
}

/** A stage refused its input or its model's output; the message is shown to the user. */
export class StageError extends Error {
  readonly details: string[];
  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = 'StageError';
    this.details = details;
  }
}
