/**
 * The assistant: plan -> run -> accept or reject.
 *
 * - plan(request): the router names the intent and target (or asks a question); the
 *   configured stages of the intent are listed with their provider, model and estimate.
 *   Plans are kept on the server; the client runs a plan by id.
 * - run(planId): a job copies the files the stages need into a temporary directory and runs
 *   the stages there, never in the workspace. Progress goes to subscribers (SSE). The result
 *   is a file diff plus rendered previews of the changed cards.
 * - A stage may ask for confirmation (StageOutput.confirm): the job pauses (status `waiting`,
 *   event `confirm` with the rest's estimate) until proceed(jobId) („Dalej”), correct(jobId,
 *   text) („Popraw”: the stage runs again with ctx.state.confirmCorrections) or reject(jobId).
 * - accept(jobId): writes the changed files into the workspace (each write snapshots the
 *   previous version into .history/, so „Cofnij” works); refused when a file changed in the
 *   workspace meanwhile. reject(jobId): discards the job.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import type { Library } from '../../../src/library.ts';
import { parseGame } from '../../../src/game-schema.ts';
import type { RenderPool } from '../render.ts';
import { checkPath, extensionOf, StudioError } from '../paths.ts';
import { studioLibrary } from '../publish.ts';
import type { Workspace } from '../workspace.ts';
import { activeSteps, requestMode, routerStep, usesBilling, type ConfigStatus } from './config.ts';
import { unifiedDiff } from './diff.ts';
import { BudgetError, round, type MonthSpend } from './ledger.ts';
import { routeRequest, type KnownGame } from './router.ts';
import type { CallEvent, PipelineRuntime } from './runtime.ts';
import {
  ProviderError,
  StageError,
  type AssistantRequest,
  type Billing,
  type Confirmation,
  type ConfirmRequest,
  type DesignSummary,
  type Effort,
  type EstimateCall,
  type InputImage,
  type Intent,
  type PipelineMode,
  type PreviewMode,
  type QualityVerdict,
  type RoutedRequest,
  type StageContext,
  type StageOutput,
  type Target,
} from './types.ts';

export interface PlannedStage {
  stage: string;
  provider: string;
  model: string;
  effort?: Effort;
  billing: Billing;
  estimateUsd: number;
  planUsd: number;
  cached: boolean;
  fallback?: { provider: string; model: string };
  /** The provider calls behind the estimate (e.g. 1 × odczyt karty, 10 × ikona), with their prices. */
  calls?: EstimateCall[];
}

export interface CallInfo {
  provider: string;
  model: string;
  billing: Billing;
  cached: boolean;
  costUsd: number;
}

export interface Plan {
  id: string;
  createdAt: string;
  intent: Intent;
  target: Target;
  params: Record<string, string>;
  /** The request's mode (template intents: rebuild, trace or frame). */
  mode?: PipelineMode;
  /** Cost cap of the job, USD (`intents.<intent>.maxUsd`). */
  maxUsd?: number;
  /** The assistant needs an answer first; there are no stages. */
  question?: string;
  /** The intent is recognised but has no stages configured (yet). */
  unsupported?: string;
  /** Running would exceed the budget. */
  blocked?: string;
  stages: PlannedStage[];
  estimate: { usd: number; planUsd: number };
  router: CallInfo;
  budget: { spentUsd: number; limitUsd: number };
  /** The override $CF_STUDIO_DIR/pipeline.yaml is invalid; the default config was used. */
  configError?: string;
}

/** `waiting`: paused for the user's confirmation (a stage's StageOutput.confirm). */
export type JobStatus = 'running' | 'waiting' | 'done' | 'failed' | 'accepted' | 'rejected';

/** A job still in progress: running, or paused for the user's confirmation. */
export const isLive = (status: JobStatus): boolean => status === 'running' || status === 'waiting';

/** Most corrections („Popraw”) at one confirmation step; each costs one more text call. */
export const MAX_CORRECTIONS = 3;
/** Longest correction, characters. */
const MAX_CORRECTION = 1000;
/** A job waiting for confirmation this long is cancelled. */
const WAIT_TTL_MS = 30 * 60 * 1000;

type Decision = { kind: 'continue' } | { kind: 'correct'; text: string };

export interface FileChange {
  path: string;
  action: 'create' | 'update';
  /** Unified diff (text files). */
  diff?: string;
  binary?: boolean;
  /** A picture (PNG, JPG, WebP, SVG): GET /studio/api/assistant/jobs/<id>/files/<path>. */
  image?: boolean;
  /** What making this file cost (generated pictures), USD. */
  costUsd?: number;
}

export interface JobResult {
  summary: string[];
  details: string[];
  warnings: string[];
  files: FileChange[];
  /** Preview images: GET /studio/api/assistant/jobs/<id>/previews/<n>.png */
  previews: { n: number; card: string; deck: string; mode?: PreviewMode }[];
  costUsd: number;
  planUsd: number;
  /** A new design the job made (template-build): the result view shows it and links to it. */
  design?: DesignSummary;
  /** The quality gate's verdict (quality-gate): a failed one is shown as a warning at the top. */
  quality?: QualityVerdict;
}

export type JobEvent =
  | { type: 'stage'; stage: string; status: 'start' | 'done'; message?: string }
  | { type: 'call'; stage: string; call: CallInfo; error?: string }
  | { type: 'progress'; stage: string; message: string }
  /** The job paused: the user confirms („Dalej”), corrects („Popraw”) or cancels („Anuluj”). */
  | { type: 'confirm'; stage: string; confirm: Confirmation }
  | { type: 'done'; result: JobResult }
  | { type: 'error'; message: string; details: string[] }
  | { type: 'end'; status: JobStatus };

export interface JobInfo {
  id: string;
  plan: string;
  status: JobStatus;
  createdAt: string;
  events: (JobEvent & { seq: number })[];
  result?: JobResult;
  error?: { message: string; details: string[] };
  /** What the paused job asks (status `waiting`). */
  confirm?: Confirmation;
}

interface Job extends JobInfo {
  dir: string;
  request: RoutedRequest;
  /** Workspace path -> sha256 of the file when the job started (null: did not exist). */
  originals: Map<string, string | null>;
  listeners: Set<(e: JobEvent & { seq: number }) => void>;
  abort: AbortController;
  finishedAt?: number;
  /** Set while the job waits for confirmation: resumes it. */
  decide?: (d: Decision) => void;
}

export interface AssistantOptions {
  runtime: PipelineRuntime;
  workspace: Workspace;
  repoRoot: string;
  publishedDir: string | null;
  render?: RenderPool;
  /** Parent of job directories (default: <os tmp>/cf-studio-jobs). */
  tmpRoot?: string;
  now?: () => number;
  log?: Pick<Console, 'error' | 'warn' | 'log'>;
}

const PLAN_TTL_MS = 30 * 60 * 1000;
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_PROMPT = 4000;
const MAX_ATTACHMENTS = 6;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/** Pictures the diff view shows (the job's changed files). */
const PICTURE_TYPES: Record<string, string> = { ...IMAGE_TYPES, '.svg': 'image/svg+xml' };

const usd = (n: number) => `${n.toFixed(n > 0 && n < 0.01 ? 4 : 2).replace('.', ',')} $`;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const isText = (path: string) => /\.(ya?ml|svg|txt|md)$/i.test(path);

export class Assistant {
  private readonly opts: AssistantOptions;
  private readonly runtime: PipelineRuntime;
  private readonly workspace: Workspace;
  private readonly plans = new Map<string, { plan: Plan; request: RoutedRequest; at: number }>();
  private readonly jobs = new Map<string, Job>();
  /** A job is being set up (between the one-job check and its registration). */
  private starting = false;
  /** Jobs whose accept is in progress (a second accept or a reject is refused meanwhile). */
  private readonly accepting = new Set<string>();
  private readonly now: () => number;
  private readonly log: Pick<Console, 'error' | 'warn' | 'log'>;

  constructor(opts: AssistantOptions) {
    this.opts = opts;
    this.runtime = opts.runtime;
    this.workspace = opts.workspace;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? console;
  }

  /* ---------------------------------------------------------------- spend */

  async spend(): Promise<MonthSpend & { limitUsd: number; config: ConfigStatus; claudePlan: boolean }> {
    const config = this.runtime.config.get();
    return {
      ...(await this.runtime.ledger.month(new Date(this.now()))),
      limitUsd: config.budget.monthlyUsd,
      config: this.runtime.config.status(),
      claudePlan: usesBilling(config, 'claude-plan'),
    };
  }

  /* ---------------------------------------------------------------- plan */

  /** Validates the raw request body. */
  async parseRequest(body: unknown): Promise<AssistantRequest> {
    const b = (body ?? {}) as { prompt?: unknown; attachments?: unknown; context?: unknown };
    const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
    if (!prompt) throw new StudioError(400, 'Napisz, co mam zrobić.');
    if (prompt.length > MAX_PROMPT) throw new StudioError(400, `Prośba jest za długa (limit ${MAX_PROMPT} znaków).`);
    const attachments: string[] = [];
    if (Array.isArray(b.attachments)) {
      if (b.attachments.length > MAX_ATTACHMENTS) throw new StudioError(400, `Najwyżej ${MAX_ATTACHMENTS} załączników.`);
      for (const a of b.attachments) {
        if (typeof a !== 'string') throw new StudioError(400, 'Niepoprawny załącznik.');
        const checked = checkPath(a);
        if (checked.kind !== 'image' || !IMAGE_TYPES[extensionOf(checked.path)]) throw new StudioError(400, `Załącznik ${a} nie jest obrazem (PNG, JPG, WebP, GIF).`);
        if (!(await this.workspace.has(checked.path))) throw new StudioError(404, `Nie ma pliku ${a}.`);
        attachments.push(checked.path);
      }
    }
    const c = (b.context ?? {}) as Record<string, unknown>;
    const id = (v: unknown) => (typeof v === 'string' && ID_RE.test(v) ? v : undefined);
    const context: AssistantRequest['context'] = {};
    if (typeof c.view === 'string' && /^[a-z]{1,20}$/.test(c.view)) context.view = c.view;
    for (const key of ['deck', 'card', 'template', 'game', 'type'] as const) {
      const v = id(c[key]);
      if (v) context[key] = v;
    }
    return { prompt, attachments, context };
  }

  private async studioDecks(): Promise<string[]> {
    const files = await this.workspace.list(['decks']);
    return files.map((f) => /^decks\/([^/]+)\/deck\.yaml$/.exec(f.path)?.[1]).filter((d): d is string => Boolean(d));
  }

  /** Games of the workspace with their card types (valid games only). */
  private async knownGames(): Promise<KnownGame[]> {
    const out: KnownGame[] = [];
    const files = await this.workspace.list(['games']);
    for (const f of files) {
      const id = /^games\/([a-z][a-z0-9_-]*)\/game\.yaml$/.exec(f.path)?.[1];
      if (!id) continue;
      try {
        const r = parseGame(parse(await this.workspace.readText(f.path)));
        if (r.ok) out.push({ id, name: r.game.name, types: r.game.types.map((t) => ({ id: t.id, name: t.name })) });
      } catch {
        // An unreadable game is left out.
      }
    }
    return out;
  }

  private async baseLibrary(): Promise<Library> {
    return (await studioLibrary(this.workspace, this.opts.repoRoot, this.opts.publishedDir)).lib;
  }

  private images(request: AssistantRequest): InputImage[] {
    return request.attachments.map((path) => ({ path: join(this.workspace.root, path), name: path, mediaType: IMAGE_TYPES[extensionOf(path)] ?? 'image/png' }));
  }

  private prune(): void {
    const now = this.now();
    for (const [id, p] of this.plans) if (now - p.at > PLAN_TTL_MS) this.plans.delete(id);
    for (const [id, job] of this.jobs) {
      if (!isLive(job.status) && now - (job.finishedAt ?? now) > JOB_TTL_MS) {
        void rm(job.dir, { recursive: true, force: true });
        this.jobs.delete(id);
      }
    }
  }

  async plan(request: AssistantRequest, signal?: AbortSignal): Promise<Plan> {
    this.prune();
    const config = this.runtime.config.get();
    const lib = await this.baseLibrary();
    const known = { decks: await this.studioDecks(), templates: lib.templateIds(), games: await this.knownGames() };
    const { route, call } = await routeRequest(this.runtime.forJob(undefined), routerStep(config), request, known, signal).catch((err: unknown) => {
      if (err instanceof BudgetError || err instanceof ProviderError) throw err;
      // A malformed answer from the last router provider tried.
      throw new ProviderError(config.router.fallback?.provider ?? config.router.provider, `invalid router answer: ${err instanceof Error ? err.message : String(err)}`);
    });
    const routed: RoutedRequest = { ...request, intent: route.intent, target: route.target, params: route.params };
    const month = await this.runtime.ledger.month(new Date(this.now()));
    const plan: Plan = {
      id: randomUUID(),
      createdAt: new Date(this.now()).toISOString(),
      intent: route.intent,
      target: route.target,
      params: route.params,
      stages: [],
      estimate: { usd: 0, planUsd: 0 },
      router: { provider: call.provider, model: call.model, billing: call.billing, cached: call.cached, costUsd: call.costUsd },
      budget: { spentUsd: month.usd, limitUsd: config.budget.monthlyUsd },
    };
    const configError = this.runtime.config.status().error;
    if (configError) plan.configError = configError;
    if (route.question) return { ...plan, question: route.question };
    const steps = activeSteps(config, routed);
    if (!steps.length) return { ...plan, unsupported: `Rozpoznano zadanie „${route.intent}”, ale ten rodzaj zadań nie jest jeszcze dostępny.` };
    const mode = requestMode(routed);
    if (mode) plan.mode = mode;
    const maxUsd = config.intents[route.intent]?.maxUsd;
    if (maxUsd !== undefined) plan.maxUsd = maxUsd;

    // The estimates of one plan share a state, like the stages of a job do.
    const state: Record<string, unknown> = {};
    for (const step of steps) {
      const stage = this.runtime.registry.stage(step.stage);
      const ctx = this.stageContext({
        step,
        request: routed,
        jobId: 'plan',
        // Estimates only read: the workspace itself stands in for the job copy.
        filesDir: this.workspace.root,
        workDir: this.workspace.root,
        library: () => Promise.resolve(lib),
        progress: () => {},
        state,
      });
      let estimate;
      try {
        estimate = await stage.estimate(ctx);
      } catch (err) {
        if (err instanceof StageError) return { ...plan, stages: [], question: err.message };
        throw err;
      }
      const billing = config.providers[step.provider]!.billing;
      plan.stages.push({
        stage: step.stage,
        provider: step.provider,
        model: step.model,
        effort: step.effort,
        billing,
        estimateUsd: estimate.usd,
        planUsd: estimate.planUsd,
        cached: estimate.cached,
        fallback: step.fallback ? { provider: step.fallback.provider, model: step.fallback.model } : undefined,
        ...(estimate.calls?.length ? { calls: estimate.calls } : {}),
      });
      plan.estimate.usd = round(plan.estimate.usd + estimate.usd);
      plan.estimate.planUsd = round(plan.estimate.planUsd + estimate.planUsd);
    }
    if (plan.estimate.usd > 0 && month.usd + plan.estimate.usd > config.budget.monthlyUsd + 1e-9) {
      plan.blocked = new BudgetError(month.usd, plan.estimate.usd, config.budget.monthlyUsd).message;
    } else if (maxUsd !== undefined && plan.estimate.usd > maxUsd + 1e-9) {
      plan.blocked = `Szacowany koszt (${usd(plan.estimate.usd)}) przekracza limit jednego zadania (${usd(maxUsd)}, intents.${route.intent}.maxUsd).`;
    }
    this.plans.set(plan.id, { plan, request: routed, at: this.now() });
    return plan;
  }

  private stageContext(parts: Omit<StageContext, 'runtime' | 'images' | 'state'> & Partial<Pick<StageContext, 'runtime' | 'state'>>): StageContext {
    return { ...parts, runtime: parts.runtime ?? this.runtime.forJob(undefined), images: this.images(parts.request), state: parts.state ?? {} };
  }

  /* ---------------------------------------------------------------- jobs */

  job(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new StudioError(404, 'Nie ma takiego zadania (mogło wygasnąć).');
    return job;
  }

  info(id: string): JobInfo {
    const { dir: _d, request: _r, originals: _o, listeners: _l, abort: _a, finishedAt: _f, decide: _c, ...info } = this.job(id);
    return info;
  }

  /** Subscribes to a job's events: past events are replayed first. Returns the unsubscribe function. */
  subscribe(id: string, listener: (e: JobEvent & { seq: number }) => void): () => void {
    const job = this.job(id);
    for (const e of job.events) listener(e);
    // A paused job keeps its subscribers: after „Dalej” the same stream goes on.
    if (isLive(job.status)) job.listeners.add(listener);
    return () => job.listeners.delete(listener);
  }

  private emit(job: Job, event: JobEvent): void {
    const e = { ...event, seq: job.events.length + 1 };
    job.events.push(e);
    for (const l of job.listeners) l(e);
  }

  async run(planId: string): Promise<JobInfo> {
    this.prune();
    const entry = this.plans.get(planId);
    if (!entry) throw new StudioError(404, 'Plan wygasł; zaplanuj ponownie.');
    const { plan, request } = entry;
    if (plan.question || plan.unsupported || !plan.stages.length) throw new StudioError(409, 'Tego planu nie da się wykonać.');
    if (plan.blocked) throw new StudioError(409, plan.blocked);
    if (this.starting || [...this.jobs.values()].some((j) => isLive(j.status))) throw new StudioError(409, 'Inne zadanie jeszcze trwa (albo czeka na potwierdzenie); poczekaj na nie albo je anuluj.');
    // Claimed before the first await, so two runs sent together cannot both start.
    this.starting = true;
    try {
      return await this.start(planId, request);
    } finally {
      this.starting = false;
    }
  }

  private async start(planId: string, request: RoutedRequest): Promise<JobInfo> {
    this.plans.delete(planId);

    const config = this.runtime.config.get();
    const root = this.opts.tmpRoot ?? join(tmpdir(), 'cf-studio-jobs');
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'job-'));
    const job: Job = {
      id: randomUUID(),
      plan: planId,
      status: 'running',
      createdAt: new Date(this.now()).toISOString(),
      events: [],
      dir,
      request,
      originals: new Map(),
      listeners: new Set(),
      abort: new AbortController(),
    };
    this.jobs.set(job.id, job);

    // Copy what the stages read and change.
    const filesDir = join(dir, 'files');
    const steps = activeSteps(config, request);
    try {
      await mkdir(filesDir, { recursive: true });
      await mkdir(join(dir, 'work'), { recursive: true });
      for (const step of steps) {
        for (const path of this.runtime.registry.stage(step.stage).inputs(request)) {
          if (job.originals.has(path)) continue;
          if (await this.workspace.has(path)) {
            const { data } = await this.workspace.read(path);
            await mkdir(dirname(join(filesDir, path)), { recursive: true });
            await writeFile(join(filesDir, path), data);
            job.originals.set(path, sha256(data));
          } else job.originals.set(path, null);
        }
      }
    } catch (err) {
      // A job that cannot start must not block the next one.
      this.jobs.delete(job.id);
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    void this.execute(job, steps).catch((err) => this.log.error('studio: job failed unexpectedly', err));
    return this.info(job.id);
  }

  private async jobLibrary(job: Job): Promise<Library> {
    const lib = await this.baseLibrary();
    const filesDir = join(job.dir, 'files');
    const files = await walk(filesDir);
    lib.add(
      files.map((path) => ({
        path,
        origin: 'published' as const,
        url: `file://${join(filesDir, path)}`,
        text: isText(path) ? () => readFile(join(filesDir, path), 'utf8') : undefined,
      })),
    );
    return lib;
  }

  private async execute(job: Job, steps: StageContext['step'][]): Promise<void> {
    const config = this.runtime.config.get();
    // By step index: a stage run again after a correction replaces its output.
    const ran: StageOutput[] = [];
    let costUsd = 0;
    let planUsd = 0;
    const state: Record<string, unknown> = {};
    // One cost cap for the whole job, across its stages.
    const budget = { maxUsd: config.intents[job.request.intent]?.maxUsd, spentUsd: 0 };
    try {
      for (let i = 0; i < steps.length; ) {
        const step = steps[i]!;
        const stage = this.runtime.registry.stage(step.stage);
        this.emit(job, { type: 'stage', stage: step.stage, status: 'start' });
        const runtime = this.runtime.forJob(
          job.id,
          (e: CallEvent) => {
            if (e.billing === 'usd') costUsd += e.costUsd;
            if (e.billing === 'claude-plan') planUsd += e.costUsd;
            this.emit(job, { type: 'call', stage: e.stage, call: { provider: e.provider, model: e.model, billing: e.billing, cached: e.cached, costUsd: e.costUsd }, error: e.error });
          },
          budget,
        );
        const out = await stage.run(
          this.stageContext({
            runtime,
            step,
            request: job.request,
            jobId: job.id,
            filesDir: join(job.dir, 'files'),
            workDir: join(job.dir, 'work'),
            library: () => this.jobLibrary(job),
            progress: (message) => this.emit(job, { type: 'progress', stage: step.stage, message }),
            state,
            signal: job.abort.signal,
          }),
        );
        ran[i] = out;
        this.emit(job, { type: 'stage', stage: step.stage, status: 'done', message: out.summary });
        // A stage that asks for confirmation pauses the job before the next one (none after the last).
        if (out.confirm && i < steps.length - 1 && !job.abort.signal.aborted) {
          const decision = await this.awaitDecision(job, step, out.confirm, steps.slice(i + 1), state, budget);
          if (decision.kind === 'correct') {
            // The same stage again, with the correction (it reads ctx.state.confirmCorrections).
            state.confirmCorrections = [...((state.confirmCorrections as string[] | undefined) ?? []), decision.text];
            continue;
          }
        }
        i++;
      }
      const outputs = ran.filter((o): o is StageOutput => Boolean(o));
      if (job.abort.signal.aborted) return;
      const fileCosts = Object.assign({}, ...outputs.map((o) => o.fileCosts ?? {})) as Record<string, number>;
      const files = (await this.changes(job)).map((f) => (Object.hasOwn(fileCosts, f.path) ? { ...f, costUsd: round(fileCosts[f.path]!) } : f));
      const warnings = outputs.flatMap((o) => o.warnings ?? []);
      // Stage-rendered previews are shown even when server-side rendering is off.
      const previews = await this.previews(job, outputs, config.jobs.maxPreviews, config.jobs.previews, warnings);
      const result: JobResult = {
        summary: outputs.map((o) => o.summary).filter(Boolean),
        details: outputs.flatMap((o) => o.details ?? []),
        warnings,
        files,
        previews,
        costUsd: round(costUsd),
        planUsd: round(planUsd),
      };
      const design = outputs.findLast((o) => o.design)?.design;
      if (design) result.design = design;
      const quality = outputs.findLast((o) => o.quality)?.quality;
      if (quality) result.quality = quality;
      if (job.abort.signal.aborted) return;
      job.result = result;
      job.status = 'done';
      this.emit(job, { type: 'done', result });
    } catch (err) {
      if (job.abort.signal.aborted) return;
      const message = err instanceof StageError || err instanceof BudgetError ? err.message : `Zadanie nie powiodło się: ${err instanceof Error ? err.message : String(err)}`;
      const details = err instanceof StageError ? err.details : [];
      if (!(err instanceof StageError) && !(err instanceof BudgetError)) this.log.warn(`studio: job ${job.id} failed: ${String(err)}`);
      job.error = { message, details };
      job.status = 'failed';
      this.emit(job, { type: 'error', message, details });
      void rm(job.dir, { recursive: true, force: true });
    } finally {
      if (!job.abort.signal.aborted) {
        job.finishedAt = this.now();
        this.emit(job, { type: 'end', status: job.status });
        job.listeners.clear();
      }
    }
  }

  /* ---------------------------------------------------------------- confirmation */

  /**
   * Pauses the job (status `waiting`, event `confirm`) until „Dalej” (proceed), „Popraw”
   * (correct) or „Anuluj” (reject, which aborts it); cancelled after WAIT_TTL_MS. The question
   * carries the estimate of the rest of the job, made now that the stage's answer is known
   * (e.g. the frame call card-read chose and the number of icons it listed).
   */
  private async awaitDecision(job: Job, step: StageContext['step'], ask: ConfirmRequest, rest: StageContext['step'][], state: Record<string, unknown>, budget: { maxUsd?: number; spentUsd: number }): Promise<Decision> {
    const remaining: Confirmation['remaining'] = { usd: 0, calls: [] };
    // Estimates only read; a copy keeps them from leaving anything in the job's state.
    const scratch = { ...state };
    for (const s of rest) {
      try {
        const est = await this.runtime.registry.stage(s.stage).estimate(
          this.stageContext({
            step: s,
            request: job.request,
            jobId: job.id,
            filesDir: join(job.dir, 'files'),
            workDir: join(job.dir, 'work'),
            library: () => this.jobLibrary(job),
            progress: () => {},
            state: scratch,
          }),
        );
        remaining.usd = round(remaining.usd + est.usd);
        remaining.calls.push(...(est.calls ?? []));
      } catch (err) {
        this.log.warn(`studio: job ${job.id}: estimate of ${s.stage} failed: ${String(err)}`);
      }
    }
    const corrections = (state.confirmCorrections as string[] | undefined)?.length ?? 0;
    const confirm: Confirmation = {
      ...ask,
      stage: step.stage,
      remaining,
      spentUsd: round(budget.spentUsd),
      ...(budget.maxUsd !== undefined ? { maxUsd: budget.maxUsd } : {}),
      corrections,
      correctionsLeft: Math.max(0, MAX_CORRECTIONS - corrections),
    };
    if (budget.maxUsd !== undefined && budget.spentUsd + remaining.usd > budget.maxUsd + 1e-9) {
      confirm.blocked = `Dalsze etapy (ok. ${usd(remaining.usd)}) razem z wydanym już ${usd(budget.spentUsd)} przekroczyłyby limit zadania (${usd(budget.maxUsd)}). Anuluj i zacznij od nowa.`;
    }
    job.status = 'waiting';
    job.confirm = confirm;
    this.emit(job, { type: 'confirm', stage: step.stage, confirm });
    return new Promise<Decision>((resolve, reject) => {
      const timer = setTimeout(() => void this.reject(job.id).catch(() => undefined), WAIT_TTL_MS);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        job.abort.signal.removeEventListener('abort', onAbort);
        job.decide = undefined;
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('cancelled'));
      };
      job.abort.signal.addEventListener('abort', onAbort, { once: true });
      job.decide = (d) => {
        cleanup();
        job.status = 'running';
        job.confirm = undefined;
        resolve(d);
      };
    });
  }

  private waiting(id: string): Job & { confirm: Confirmation; decide: (d: Decision) => void } {
    const job = this.job(id);
    if (job.status !== 'waiting' || !job.decide || !job.confirm) throw new StudioError(409, 'To zadanie nie czeka na potwierdzenie.');
    return job as Job & { confirm: Confirmation; decide: (d: Decision) => void };
  }

  /** „Dalej”: the paused job goes on (the paid steps after the confirmation run). */
  proceed(id: string): JobInfo {
    const job = this.waiting(id);
    if (job.confirm.blocked) throw new StudioError(409, job.confirm.blocked);
    this.emit(job, { type: 'progress', stage: job.confirm.stage, message: 'Potwierdzono układ: dalej.' });
    job.decide({ kind: 'continue' });
    return this.info(id);
  }

  /** „Popraw”: the stage that asked runs again with the user's correction, then asks again. */
  correct(id: string, text: unknown): JobInfo {
    const job = this.waiting(id);
    const correction = typeof text === 'string' ? text.trim() : '';
    if (!correction) throw new StudioError(400, 'Napisz, co poprawić.');
    if (correction.length > MAX_CORRECTION) throw new StudioError(400, `Poprawka jest za długa (limit ${MAX_CORRECTION} znaków).`);
    if (job.confirm.correctionsLeft <= 0) throw new StudioError(409, `Limit poprawek (${MAX_CORRECTIONS}) wyczerpany: wybierz „Dalej” albo „Anuluj”.`);
    this.emit(job, { type: 'progress', stage: job.confirm.stage, message: `Poprawka: ${correction.slice(0, 200)}` });
    job.decide({ kind: 'correct', text: correction });
    return this.info(id);
  }

  /** Files of the job copy that differ from the workspace state at the start. */
  private async changes(job: Job): Promise<FileChange[]> {
    const filesDir = join(job.dir, 'files');
    const out: FileChange[] = [];
    for (const path of await walk(filesDir)) {
      try {
        checkPath(path);
      } catch {
        this.log.warn(`studio: job ${job.id} produced a file outside the workspace rules, ignored: ${path}`);
        continue;
      }
      const data = await readFile(join(filesDir, path));
      const original = job.originals.get(path);
      if (original && original === sha256(data)) continue;
      const action = original ? 'update' : 'create';
      const image = Boolean(PICTURE_TYPES[extensionOf(path)]);
      if (!isText(path)) {
        out.push({ path, action, binary: true, ...(image ? { image } : {}) });
        continue;
      }
      const before = original ? (await this.workspace.read(path)).data.toString('utf8') : null;
      out.push({ path, action, diff: unifiedDiff(path, before, data.toString('utf8')), ...(image ? { image } : {}) });
    }
    return out;
  }

  private async previews(job: Job, outputs: StageOutput[], max: number, renderCards: boolean, warnings: string[]): Promise<JobResult['previews']> {
    const render = renderCards ? this.opts.render : undefined;
    const out: JobResult['previews'] = [];
    const own = outputs.some((o) => o.snapshots?.length);
    if ((!render && !own) || max <= 0) return out;
    const dir = join(job.dir, 'previews');
    await mkdir(dir, { recursive: true });
    // Previews a stage rendered itself (e.g. a template that exists only in the job).
    for (const snap of outputs.flatMap((o) => o.snapshots ?? [])) {
      if (out.length >= max) return out;
      const n = out.length + 1;
      try {
        await writeFile(join(dir, `${n}.png`), await readFile(snap.file));
        out.push({ n, card: snap.card, deck: snap.deck, ...(snap.mode ? { mode: snap.mode } : {}) });
      } catch (err) {
        warnings.push(`Podgląd karty ${snap.card} nie powstał: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const p of outputs.flatMap((o) => o.previews ?? [])) {
      for (const card of p.cards) {
        if (out.length >= max || !render) return out;
        const n = out.length + 1;
        try {
          const shot = await render.use((s) => s.snapCard({ inline: { template: p.template, card, deck: p.deck }, mode: 'trim', width: 360 }));
          await writeFile(join(dir, `${n}.png`), shot.png);
          out.push({ n, card: String(card.id ?? n), deck: p.deck });
        } catch (err) {
          warnings.push(`Podgląd karty ${String(card.id ?? n)} nie powstał: ${err instanceof Error ? err.message : String(err)}`);
          return out;
        }
      }
    }
    return out;
  }

  /** A picture among the job's changed files (for the diff view). */
  async file(id: string, path: string): Promise<{ data: Buffer; mediaType: string }> {
    const job = this.job(id);
    const change = job.status === 'done' ? job.result?.files.find((f) => f.path === path && f.image) : undefined;
    if (!change) throw new StudioError(404, 'Nie ma takiego pliku w wyniku zadania.');
    return { data: await readFile(join(job.dir, 'files', change.path)), mediaType: PICTURE_TYPES[extensionOf(change.path)]! };
  }

  async preview(id: string, n: number): Promise<Buffer> {
    const job = this.job(id);
    if (!job.result?.previews.some((p) => p.n === n)) throw new StudioError(404, 'Nie ma takiego podglądu.');
    return readFile(join(job.dir, 'previews', `${n}.png`));
  }

  /** Writes the job's changes into the workspace (with history snapshots). */
  async accept(id: string): Promise<{ files: string[] }> {
    const job = this.job(id);
    if (job.status !== 'done' || !job.result || this.accepting.has(id)) throw new StudioError(409, 'Tego zadania nie można już zachować.');
    const result = job.result;
    // Claimed before the first await: a double click or a retried request is refused.
    this.accepting.add(id);
    try {
      // Refuse when the workspace changed under the job.
      for (const f of result.files) {
        const original = job.originals.get(f.path) ?? null;
        let current: string | null = null;
        if (await this.workspace.has(f.path)) current = sha256((await this.workspace.read(f.path)).data);
        if (current !== original) throw new StudioError(409, `Plik ${f.path} zmienił się od rozpoczęcia zadania; odrzuć wynik i zaplanuj ponownie.`);
      }
      const written: string[] = [];
      for (const f of result.files) {
        await this.workspace.write(f.path, await readFile(join(job.dir, 'files', f.path)));
        written.push(f.path);
      }
      job.status = 'accepted';
      job.finishedAt = this.now();
      await rm(job.dir, { recursive: true, force: true });
      return { files: written };
    } finally {
      this.accepting.delete(id);
    }
  }

  async reject(id: string): Promise<void> {
    const job = this.job(id);
    if (job.status === 'accepted' || this.accepting.has(id)) throw new StudioError(409, 'Wynik został już zachowany.');
    if (isLive(job.status)) {
      job.confirm = undefined;
      job.decide = undefined;
      job.abort.abort();
      job.finishedAt = this.now();
      job.status = 'rejected';
      this.emit(job, { type: 'end', status: 'rejected' });
      job.listeners.clear();
    }
    job.status = 'rejected';
    job.finishedAt ??= this.now();
    await rm(job.dir, { recursive: true, force: true });
  }
}

/** Relative paths of the regular files under `root` (no symlinks). */
async function walk(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  let names: string[];
  try {
    names = await readdir(join(root, rel));
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    const childRel = rel ? `${rel}/${name}` : name;
    const info = await lstat(join(root, childRel));
    if (info.isDirectory()) out.push(...(await walk(root, childRel)));
    else if (info.isFile()) out.push(childRel);
  }
  return out;
}
