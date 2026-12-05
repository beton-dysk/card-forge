/**
 * The AI pipeline as a studio plugin: routes under /studio/api (session and the
 * X-CF-Studio header are already required there by app.ts).
 *
 * | Route | What it does |
 * |---|---|
 * | GET  /spend | month-to-date spend, budget, config status (+ Claude plan usage when a claude-plan provider is in use) |
 * | POST /assistant/plan | {prompt, attachments, context} -> plan (intent, stages, estimate) or a question |
 * | POST /assistant/run | {plan} -> job |
 * | GET  /assistant/jobs/:id | job state and result |
 * | GET  /assistant/jobs/:id/events | progress (Server-Sent Events; stays open while the job waits for confirmation) |
 * | POST /assistant/jobs/:id/continue | „Dalej”: a job paused for confirmation goes on |
 * | POST /assistant/jobs/:id/correct | {text} „Popraw”: the paused stage runs again with the correction |
 * | GET  /assistant/jobs/:id/previews/:n.png | rendered card preview |
 * | GET  /assistant/jobs/:id/files/<path> | a picture the job produced (PNG, SVG), for the diff view |
 * | POST /assistant/jobs/:id/accept | applies the result to the workspace |
 * | POST /assistant/jobs/:id/reject | discards the job |
 */
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { StudioContext, StudioPlugin } from '../app.ts';
import { StudioError } from '../paths.ts';
import { Assistant, isLive } from './assistant.ts';
import { StageCache } from './cache.ts';
import { ConfigStore } from './config.ts';
import { BudgetError, Ledger } from './ledger.ts';
import { createRegistry, type Registry } from './registry.ts';
import { PipelineRuntime } from './runtime.ts';
import { cardReadStage } from './stages/card-read.ts';
import { deckEditStage } from './stages/deck-edit.ts';
import { gameSetupStage } from './stages/game-setup.ts';
import { imageEditStage, imageGenStage } from './stages/image-gen.ts';
import { imagePromptStage } from './stages/image-prompt.ts';
import { qualityGateStage } from './stages/quality-gate.ts';
import { templateAgentStage } from './stages/template-agent.ts';
import { templateBuildStage } from './stages/template-build.ts';
import { vectorizeStage } from './stages/vectorize.ts';
import { zonesStage } from './stages/zones.ts';
import { ProviderError } from './types.ts';

export interface PipelineOptions {
  /** Default: the built-in providers and stages. */
  registry?: Registry;
  /** Default: studio/pipeline.default.yaml. */
  defaultConfigFile?: string;
  /** Environment for providers (tokens, keys). Default: process.env. */
  env?: Record<string, string | undefined>;
  /** Parent of job and provider temp directories. */
  tmpRoot?: string;
  /** Called with the assistant once created (tests). */
  onReady?: (assistant: Assistant, runtime: PipelineRuntime) => void;
}

/**
 * The stages this build knows. template-agent stays registered as an optional plugin (an agent
 * loop; no default intent uses it): point an intent at it in pipeline.yaml to use it.
 */
export const STAGES = [deckEditStage, gameSetupStage, imagePromptStage, imageGenStage, imageEditStage, vectorizeStage, cardReadStage, zonesStage, templateBuildStage, qualityGateStage, templateAgentStage];

export function createPipeline(ctx: StudioContext, opts: PipelineOptions = {}): { assistant: Assistant; runtime: PipelineRuntime } {
  const registry = opts.registry ?? createRegistry({ env: opts.env ?? process.env, tmpRoot: opts.tmpRoot }, STAGES);
  const config = new ConfigStore({
    studioDir: ctx.config.studioDir,
    defaultFile: opts.defaultConfigFile,
    knownStages: registry.stageIds(),
    knownProviderTypes: registry.providerTypes(),
  });
  const runtime = new PipelineRuntime({ config, registry, ledger: new Ledger(ctx.config.studioDir), cache: new StageCache(ctx.config.studioDir), now: ctx.now });
  const assistant = new Assistant({
    runtime,
    workspace: ctx.workspace,
    repoRoot: ctx.config.repoRoot,
    publishedDir: ctx.config.publishedDir,
    render: ctx.render,
    tmpRoot: opts.tmpRoot,
    now: ctx.now,
  });
  return { assistant, runtime };
}

/** Provider and budget failures become user-facing errors; others go to app.ts's handler. */
function userError(err: unknown): never {
  if (err instanceof BudgetError) throw new StudioError(409, err.message);
  if (err instanceof ProviderError) throw new StudioError(503, 'Model jest niedostępny; spróbuj później albo zmień dostawcę w pipeline.yaml.', [err.message]);
  throw err;
}

export function pipelinePlugin(opts: PipelineOptions = {}): StudioPlugin {
  return (api: Hono, ctx: StudioContext) => {
    const { assistant, runtime } = createPipeline(ctx, opts);
    opts.onReady?.(assistant, runtime);
    const small = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Za duże żądanie.' }, 413) });
    const body = async (c: { req: { json: () => Promise<unknown> } }) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const noStore = { 'Cache-Control': 'no-store' };

    api.get('/spend', async (c) => {
      const s = await assistant.spend();
      return c.json(
        {
          enabled: true,
          month: s.month,
          spentUsd: s.usd,
          limitUsd: s.limitUsd,
          // The Claude plan meter only when a claude-plan provider is in use (or was this month).
          ...(s.claudePlan || s.planUsd > 0 ? { planUsd: s.planUsd } : {}),
          calls: s.calls,
          cachedCalls: s.cachedCalls,
          config: s.config.error ? { source: s.config.source, error: s.config.error } : { source: s.config.source },
        },
        200,
        noStore,
      );
    });

    api.post('/assistant/plan', small, async (c) => {
      const request = await assistant.parseRequest(await body(c));
      const plan = await assistant.plan(request, c.req.raw.signal).catch(userError);
      return c.json(plan, 200, noStore);
    });

    api.post('/assistant/run', small, async (c) => {
      const b = await body(c);
      if (typeof b.plan !== 'string') throw new StudioError(400, 'Podaj plan.');
      return c.json(await assistant.run(b.plan), 200, noStore);
    });

    api.get('/assistant/jobs/:id', (c) => c.json(assistant.info(c.req.param('id')), 200, noStore));

    api.get('/assistant/jobs/:id/events', (c) => {
      const id = c.req.param('id');
      assistant.job(id); // 404 before the stream starts
      c.header('Cache-Control', 'no-store');
      c.header('X-Accel-Buffering', 'no');
      return streamSSE(c, async (stream) => {
        let unsubscribe = () => {};
        // Writes are chained so every event is flushed, in order, before the stream closes.
        let writes = Promise.resolve();
        await new Promise<void>((resolve) => {
          unsubscribe = assistant.subscribe(id, (e) => {
            writes = writes.then(() => stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) })).catch(() => undefined);
            if (e.type === 'end') resolve();
          });
          // A paused job keeps the stream open: after „Dalej” its events go on here.
          if (!isLive(assistant.info(id).status)) resolve();
          stream.onAbort(() => resolve());
        });
        unsubscribe();
        await writes;
      });
    });

    api.get('/assistant/jobs/:id/previews/:file', async (c) => {
      const m = /^(\d{1,2})\.png$/.exec(c.req.param('file'));
      if (!m) throw new StudioError(404, 'Nie ma takiego podglądu.');
      const png = await assistant.preview(c.req.param('id'), Number(m[1]));
      return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    });

    api.get('/assistant/jobs/:id/files/*', async (c) => {
      const prefix = `/assistant/jobs/${c.req.param('id')}/files/`;
      const rest = c.req.path.slice(c.req.path.indexOf(prefix) + prefix.length);
      let path: string;
      try {
        path = decodeURIComponent(rest);
      } catch {
        throw new StudioError(404, 'Nie ma takiego pliku w wyniku zadania.');
      }
      // Only an exact path among the job's changed pictures is served (Assistant.file).
      const { data, mediaType } = await assistant.file(c.req.param('id'), path);
      return new Response(new Uint8Array(data), {
        headers: {
          'Content-Type': mediaType,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          // SVGs from a model are shown as pictures only: no scripts, no external loads.
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
      });
    });

    api.post('/assistant/jobs/:id/continue', (c) => c.json(assistant.proceed(c.req.param('id')), 200, noStore));

    api.post('/assistant/jobs/:id/correct', small, async (c) => c.json(assistant.correct(c.req.param('id'), (await body(c)).text), 200, noStore));

    api.post('/assistant/jobs/:id/accept', async (c) => c.json(await assistant.accept(c.req.param('id')), 200, noStore));

    api.post('/assistant/jobs/:id/reject', async (c) => {
      await assistant.reject(c.req.param('id'));
      return c.json({ ok: true }, 200, noStore);
    });
  };
}
