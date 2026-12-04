/**
 * AI pipeline core (studio/server/pipeline): config, router, budget, ledger, cache, deck-edit
 * and the plan -> run -> accept/reject flow. Only the `fake` provider runs here: no network,
 * no cost.
 */
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { createStudioApp, type StudioContext } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { Workspace } from '../studio/server/workspace.ts';
import type { Assistant, JobInfo, Plan } from '../studio/server/pipeline/assistant.ts';
import { cacheKey, StageCache } from '../studio/server/pipeline/cache.ts';
import { ConfigStore, deepMerge, DEFAULT_CONFIG_FILE, parsePipelineConfig, routerStep } from '../studio/server/pipeline/config.ts';
import { unifiedDiff } from '../studio/server/pipeline/diff.ts';
import { BudgetError, Ledger, LEDGER_FILE, type LedgerEntry } from '../studio/server/pipeline/ledger.ts';
import { createPipeline, pipelinePlugin, STAGES } from '../studio/server/pipeline/plugin.ts';
import type { FakeProvider } from '../studio/server/pipeline/providers/fake.ts';
import { createRegistry } from '../studio/server/pipeline/registry.ts';
import { fakeRoute, parseRouterAnswer, routeRequest } from '../studio/server/pipeline/router.ts';
import type { PipelineRuntime } from '../studio/server/pipeline/runtime.ts';
import { applyDeckEdit } from '../studio/server/pipeline/stages/deck-edit.ts';
import { StageError, type AssistantRequest, type StepConfig } from '../studio/server/pipeline/types.ts';
import { loadTemplate } from '../src/loader.ts';
import { createNodeLibrary } from '../src/node/library.ts';

const ROOT = resolve(import.meta.dirname, '..');
const LIMITS = { maxTextBytes: 1024 * 1024, maxUploadBytes: 1024 * 1024 };

/** Everything on the fake provider; `paid` is a fake billed in USD at 1 $ per 1M tokens each way. */
const FAKE_CONFIG = `
providers:
  paid: { type: fake, billing: usd }
prices:
  fake-paid: { input: 1, output: 1 }
router: { provider: fake, model: fake-router, effort: low, fallback: null }
intents:
  edit-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
  add-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
jobs: { previews: false }
`;

const DECK = `# Talia testowa (komentarz zostaje)
name: Test
template: demo-equipment
lang: pl
defaults:
  type: Wyposażenie
  kind: gear
cards:
  - id: kabel
    name: Kabel
    text: Zyskaj :bolt:.
  - id: lampa
    name: Lampa
    text: Dobierz kartę.
`;

/** Writes the override: FAKE_CONFIG deep-merged with `extra`. */
function writeOverride(extra: Record<string, unknown> = {}): void {
  writeFileSync(join(config.studioDir, 'pipeline.yaml'), stringify(deepMerge(parse(FAKE_CONFIG), extra)));
}

const request = (prompt: string, context: AssistantRequest['context'] = {}): AssistantRequest => ({ prompt, attachments: [], context });

let dir: string;
let ws: Workspace;
let config: StudioConfig;

function studioContext(now: () => number = Date.now): StudioContext {
  return { config, workspace: ws, now };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-pipeline-'));
  config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio') }, ROOT);
  ws = new Workspace(config.studioDir, LIMITS);
  await ws.init();
  await ws.write('decks/test/deck.yaml', DECK);
  writeOverride();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ config */

describe('pipeline config', () => {
  const known = { knownStages: new Set(STAGES.map((s) => s.id)), knownProviderTypes: createRegistry({ env: {} }, []).providerTypes() };

  it('ships a valid default: OpenAI router with a small model, low effort, OpenAI fallback, 2 USD', () => {
    const store = new ConfigStore({ studioDir: join(dir, 'none'), ...known });
    const c = store.get();
    expect(store.status()).toMatchObject({ source: 'default' });
    expect(c.budget.monthlyUsd).toBe(2);
    expect(c.router).toMatchObject({ provider: 'openai-text', model: 'gpt-6-luna', effort: 'low', fallback: { provider: 'openai-text' } });
    // Optional and unused by default.
    expect(c.providers['claude-code']).toMatchObject({ type: 'claude-code', billing: 'claude-plan' });
    expect(c.providers['openai-text']).toMatchObject({ type: 'openai-text', billing: 'usd' });
    expect(c.intents['edit-cards']?.stages[0]?.stage).toBe('deck-edit');
    // The policy note travels with the default config.
    expect(readFileSync(DEFAULT_CONFIG_FILE, 'utf8')).toMatch(/owner alone/);
  });

  it('merges the override over the default (null removes a key)', () => {
    const store = new ConfigStore({ studioDir: config.studioDir, ...known });
    const c = store.get();
    expect(store.status()).toEqual({ source: 'override', overrideFile: join(config.studioDir, 'pipeline.yaml') });
    expect(c.router).toEqual({ provider: 'fake', model: 'fake-router', effort: 'low' });
    // Untouched sections come from the default.
    expect(c.budget.monthlyUsd).toBe(2);
    expect(c.providers['claude-code']?.type).toBe('claude-code');
    expect(c.providers.paid).toMatchObject({ type: 'fake', billing: 'usd', timeoutSec: 120 });
    expect(deepMerge({ a: { b: 1, c: [1, 2] } }, { a: { c: [3] } })).toEqual({ a: { b: 1, c: [3] } });
  });

  it('falls back to the default with a clear error when the override is invalid, and reloads when it changes', () => {
    const file = join(config.studioDir, 'pipeline.yaml');
    const log = { warn: () => {}, log: () => {} };
    writeFileSync(file, 'budget: { monthlyUsd: -1 }\nrouter: { provider: nope }\n');
    const store = new ConfigStore({ studioDir: config.studioDir, ...known, log });
    expect(store.get().router.provider).toBe('openai-text');
    const status = store.status();
    expect(status.source).toBe('default');
    expect(status.error).toMatch(/budget\.monthlyUsd/);

    writeFileSync(file, 'intents: { edit-cards: { stages: [{ stage: no-such-stage, provider: fake, model: m }] } }\n');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(store.get().intents['edit-cards']?.stages[0]?.stage).toBe('deck-edit');
    expect(store.status().error).toMatch(/unknown stage "no-such-stage"/);

    writeFileSync(file, 'router: { provider: ghost, model: x }\n');
    utimesSync(file, new Date(), new Date(Date.now() + 10000));
    store.get();
    expect(store.status().error).toMatch(/unknown provider "ghost"/);

    writeFileSync(file, 'budget: { monthlyUsd: 5 }\n');
    utimesSync(file, new Date(), new Date(Date.now() + 15000));
    expect(store.get().budget.monthlyUsd).toBe(5);
    expect(store.status()).toMatchObject({ source: 'override' });
    expect(store.status().error).toBeUndefined();

    rmSync(file);
    expect(store.get().budget.monthlyUsd).toBe(2);
  });

  it('rejects unknown provider types and keys', () => {
    const raw = parse(readFileSync(DEFAULT_CONFIG_FILE, 'utf8')) as Record<string, unknown>;
    expect(() => parsePipelineConfig(deepMerge(raw, { providers: { x: { type: 'weird', billing: 'usd' } } }), undefined, known.knownProviderTypes)).toThrow(/unknown provider type "weird"/);
    expect(() => parsePipelineConfig(deepMerge(raw, { surprise: 1 }))).toThrow(/surprise/);
  });
});

/* ------------------------------------------------------------------ router */

describe('router', () => {
  const known = { decks: ['test'], templates: ['demo-equipment'] };

  it('parses an answer and fills the target from the context', () => {
    const r = parseRouterAnswer(
      { intent: 'add-cards', target: { deck: null, card: null, template: null }, params: [{ name: 'count', value: '5' }], question: null },
      request('dodaj 5 kart pułapek', { deck: 'test', card: 'kabel', template: 'demo-equipment' }),
      known,
    );
    expect(r).toEqual({ intent: 'add-cards', target: { deck: 'test', card: 'kabel', template: 'demo-equipment' }, params: { count: '5' } });
  });

  it('returns the question instead of guessing', () => {
    const r = parseRouterAnswer(
      { intent: 'edit-cards', target: { deck: null, card: null, template: null }, params: [], question: 'Którą kartę zmienić?' },
      request('zmień to'),
      known,
    );
    expect(r.question).toBe('Którą kartę zmienić?');
    // Card intents without a deck, unknown decks and the unknown intent ask too.
    expect(parseRouterAnswer({ intent: 'edit-cards', target: {}, params: [], question: null }, request('popraw karty'), known).question).toMatch(/talii/);
    expect(parseRouterAnswer({ intent: 'edit-cards', target: { deck: 'inna' }, params: [], question: null }, request('popraw'), known).question).toMatch(/inna/);
    expect(parseRouterAnswer({ intent: 'unknown', target: {}, params: [], question: null }, request('hm'), known).question).toBeTruthy();
  });

  it('rejects malformed answers', () => {
    expect(() => parseRouterAnswer({ intent: 'dance', target: {}, params: [] }, request('x'), known)).toThrow();
    expect(() => parseRouterAnswer('nope', request('x'), known)).toThrow();
  });

  it('runs through the runtime and falls back when the primary answer is malformed', async () => {
    const { runtime } = createPipeline(studioContext(), { env: {} });
    writeOverride({ providers: { broken: { type: 'fake', billing: 'free', options: { responses: { router: { intent: 42 } } } } } });
    const step: StepConfig = { stage: 'router', provider: 'broken', model: 'm', params: {}, fallback: { provider: 'fake', model: 'fake-router' } };
    const { route, call } = await routeRequest(runtime.forJob(undefined), step, request('dodaj 2 karty', { deck: 'test' }), known);
    expect(call.provider).toBe('fake');
    expect(route).toMatchObject({ intent: 'add-cards', target: { deck: 'test' }, params: { count: '2' } });
    const ledger = await runtime.ledger.entries();
    expect(ledger.map((e) => e.provider)).toEqual(['broken', 'fake']);
  });

  it('the fake router is deterministic', () => {
    expect(fakeRoute('Dodaj 3 karty', { deck: 'd' })).toMatchObject({ intent: 'add-cards', params: [{ name: 'count', value: '3' }] });
    expect(fakeRoute('popraw nazwę', {})).toMatchObject({ intent: 'edit-cards' });
    expect(fakeRoute('??', {}).question).toBeTruthy();
  });
});

/* ------------------------------------------------------------------ ledger, budget, cache */

const entry = (at: string, billing: LedgerEntry['billing'], costUsd: number, cached = false): LedgerEntry => ({
  at,
  stage: 's',
  provider: 'p',
  model: 'm',
  billing,
  estimateUsd: costUsd,
  costUsd,
  cached,
});

describe('ledger and budget', () => {
  it('sums the current month only; Claude plan usage is separate', async () => {
    const ledger = new Ledger(config.studioDir);
    await ledger.append(entry('2026-11-30T23:59:59.000Z', 'usd', 1.5));
    await ledger.append(entry('2026-12-01T00:00:00.000Z', 'usd', 0.25));
    await ledger.append(entry('2026-12-03T10:00:00.000Z', 'claude-plan', 0.4));
    await ledger.append(entry('2026-12-03T11:00:00.000Z', 'usd', 0, true));
    writeFileSync(join(config.studioDir, LEDGER_FILE), `${readFileSync(join(config.studioDir, LEDGER_FILE), 'utf8')}{torn line\n`);
    expect(await ledger.month(new Date('2026-12-15T12:00:00Z'))).toEqual({ month: '2026-12', usd: 0.25, planUsd: 0.4, calls: 3, cachedCalls: 1 });
    expect(await ledger.month(new Date('2026-11-15T12:00:00Z'))).toMatchObject({ month: '2026-11', usd: 1.5 });
    expect(await ledger.month(new Date('2027-01-01T00:00:01Z'))).toMatchObject({ usd: 0, calls: 0 });
  });

  it('refuses paid calls over the budget, never Claude plan or free calls', async () => {
    const ledger = new Ledger(config.studioDir);
    const now = new Date('2026-12-10T00:00:00Z');
    await ledger.append(entry('2026-12-02T00:00:00.000Z', 'usd', 1.9));
    await ledger.append(entry('2026-12-02T00:00:00.000Z', 'claude-plan', 50));
    await expect(ledger.check('usd', 0.05, 2, now)).resolves.toBeUndefined();
    await expect(ledger.check('usd', 0.2, 2, now)).rejects.toBeInstanceOf(BudgetError);
    await expect(ledger.check('claude-plan', 10, 2, now)).resolves.toBeUndefined();
    await expect(ledger.check('free', 10, 2, now)).resolves.toBeUndefined();
  });

  it('the runtime refuses a paid call before calling the provider', async () => {
    const now = () => Date.parse('2026-12-10T00:00:00Z');
    const { runtime } = createPipeline(studioContext(now), { env: {} });
    await runtime.ledger.append(entry('2026-12-01T00:00:00.000Z', 'usd', 2));
    const step: StepConfig = { stage: 'router', provider: 'paid', model: 'fake-paid', params: {} };
    await expect(routeRequest(runtime.forJob(undefined), step, request('dodaj kartę', { deck: 'test' }), { decks: ['test'], templates: [] })).rejects.toBeInstanceOf(BudgetError);
    const paid = runtime.registry.text('paid', runtime.config.get().providers.paid!) as FakeProvider;
    expect(paid.calls).toHaveLength(0);
  });

  it('prices paid calls in the ledger and plans', async () => {
    const now = () => Date.parse('2026-12-10T00:00:00Z');
    writeOverride({ router: { provider: 'paid', model: 'fake-paid' } });
    const { runtime } = createPipeline(studioContext(now), { env: {} });
    const step = routerStep(runtime.config.get());
    const out = await routeRequest(runtime.forJob(undefined), step, request('dodaj kartę', { deck: 'test' }), { decks: ['test'], templates: [] });
    expect(out.call.billing).toBe('usd');
    expect(out.call.costUsd).toBeGreaterThan(0);
    expect((await runtime.ledger.month(new Date(now()))).usd).toBe(out.call.costUsd);
  });
});

describe('stage cache', () => {
  it('keys on every part', () => {
    const base = { stage: 's', provider: 'p', model: 'm', params: { a: 1, b: 2 }, prompt: 'x', inputs: ['h'] };
    expect(cacheKey(base)).toBe(cacheKey({ ...base, params: { b: 2, a: 1 } }));
    for (const change of [{ stage: 't' }, { provider: 'q' }, { model: 'n' }, { params: { a: 2, b: 2 } }, { prompt: 'y' }, { inputs: ['i'] }]) {
      expect(cacheKey({ ...base, ...change })).not.toBe(cacheKey(base));
    }
  });

  it('a hit avoids the provider call and costs nothing', async () => {
    const { runtime } = createPipeline(studioContext(), { env: {} });
    const step = routerStep(runtime.config.get());
    const known = { decks: ['test'], templates: [] };
    const first = await routeRequest(runtime.forJob(undefined), step, request('dodaj kartę', { deck: 'test' }), known);
    const second = await routeRequest(runtime.forJob(undefined), step, request('dodaj kartę', { deck: 'test' }), known);
    expect(first.call.cached).toBe(false);
    expect(second.call.cached).toBe(true);
    expect(second.route).toEqual(first.route);
    const fake = runtime.registry.text('fake', runtime.config.get().providers.fake!) as FakeProvider;
    expect(fake.calls).toHaveLength(1);
    const entries = await runtime.ledger.entries();
    expect(entries.map((e) => [e.cached, e.costUsd])).toEqual([
      [false, 0],
      [true, 0],
    ]);
    expect(await new StageCache(config.studioDir).has('0'.repeat(64))).toBe(false);
  });
});

/* ------------------------------------------------------------------ deck-edit */

describe('deck-edit validation', () => {
  const template = async () => loadTemplate(createNodeLibrary({ root: ROOT }), 'demo-equipment');

  it('applies changes and additions, keeping comments', async () => {
    const t = await template();
    const out = applyDeckEdit(
      DECK,
      {
        summary: 'Zmieniono i dodano.',
        cards: [
          { id: 'kabel', name: 'Kabel miedziany', flavor: null, count: null },
          { id: 'pulapka', name: 'Pułapka', text: 'Odrzuć :bolt:.', kind: 'eye', cost: ['wire|1'] },
        ],
        remove: [],
      },
      t,
    );
    expect(out.changed).toEqual(['kabel']);
    expect(out.added).toEqual(['pulapka']);
    const text = out.doc.toString();
    expect(text).toContain('# Talia testowa (komentarz zostaje)');
    const def = parse(text) as { cards: Record<string, unknown>[] };
    expect(def.cards[0]).toEqual({ id: 'kabel', name: 'Kabel miedziany', text: 'Zyskaj :bolt:.' });
    expect(def.cards[2]).toMatchObject({ id: 'pulapka', name: 'Pułapka' });
  });

  it('rejects unknown fields, missing required fields, bad values and unknown icons', async () => {
    const t = await template();
    const problems = (data: unknown) => {
      try {
        applyDeckEdit(DECK, data, t);
        return [];
      } catch (err) {
        expect(err).toBeInstanceOf(StageError);
        return (err as StageError).details;
      }
    };
    expect(problems({ summary: '', cards: [{ id: 'kabel', name: 'X', power: 9 }], remove: [] }).join('\n')).toMatch(/nieznane pola „power”/);
    expect(problems({ summary: '', cards: [{ id: 'nowa', text: 'Bez nazwy' }], remove: [] }).join('\n')).toMatch(/brak wymaganego pola „name”/);
    expect(problems({ summary: '', cards: [{ id: 'kabel', kind: 'Nie Ikona' }], remove: [] }).join('\n')).toMatch(/kind: must be an icon name/);
    expect(problems({ summary: '', cards: [{ id: 'kabel', text: 'Użyj :laser:.' }], remove: [] }).join('\n')).toMatch(/nieznana ikona „laser”/);
    expect(problems({ summary: '', cards: [{ id: '9zly', name: 'X' }], remove: [] }).join('\n')).toMatch(/niepoprawne id/);
    expect(problems({ summary: '', cards: [], remove: [] }).join('\n')).toMatch(/nie zmienił/);
    expect(problems({ cards: 'x' }).join('\n')).toMatch(/cards/);
    expect(problems({ summary: '', cards: [], remove: ['kabel', 'lampa'] }).join('\n')).toMatch(/co najmniej jedną/);
  });
});

/* ------------------------------------------------------------------ jobs over HTTP */

describe('assistant over HTTP (fake provider)', () => {
  let app: ReturnType<typeof createStudioApp>;
  let assistant: Assistant;
  let runtime: PipelineRuntime;
  let cookie: string;

  beforeEach(() => {
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    app = createStudioApp({
      config,
      workspace: ws,
      plugins: [
        pipelinePlugin({
          env: {},
          tmpRoot: join(dir, 'tmp'),
          onReady: (a, r) => {
            assistant = a;
            runtime = r;
          },
        }),
      ],
    });
  });

  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
  const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  async function planAndRun(prompt: string, context: Record<string, string>): Promise<{ plan: Plan; job: JobInfo }> {
    const res = await post('/studio/api/assistant/plan', { prompt, context });
    expect(res.status).toBe(200);
    const plan = (await res.json()) as Plan;
    const run = await post('/studio/api/assistant/run', { plan: plan.id });
    expect(run.status).toBe(200);
    const started = (await run.json()) as JobInfo;
    // The SSE stream ends when the job ends.
    const events = await (await call(`/studio/api/assistant/jobs/${started.id}/events`)).text();
    expect(events).toContain('event: end');
    const job = (await (await call(`/studio/api/assistant/jobs/${started.id}`)).json()) as JobInfo;
    return { plan, job };
  }

  it('plans with intent, stages, models and estimate; asks when unclear', async () => {
    const res = await post('/studio/api/assistant/plan', { prompt: 'Dodaj 2 karty pułapek', context: { view: 'deck', deck: 'test' } });
    const plan = (await res.json()) as Plan;
    expect(plan).toMatchObject({
      intent: 'add-cards',
      target: { deck: 'test' },
      params: { count: '2' },
      stages: [{ stage: 'deck-edit', provider: 'fake', model: 'fake-model', billing: 'free', estimateUsd: 0, cached: false }],
      estimate: { usd: 0, planUsd: 0 },
      router: { provider: 'fake', cached: false },
      budget: { limitUsd: 2 },
    });
    expect(plan.question).toBeUndefined();

    const unclear = (await (await post('/studio/api/assistant/plan', { prompt: '??' })).json()) as Plan;
    expect(unclear.question).toBeTruthy();
    expect(unclear.stages).toEqual([]);
    expect((await post('/studio/api/assistant/run', { plan: unclear.id })).status).toBe(404);

    const later = (await (await post('/studio/api/assistant/plan', { prompt: 'zrób szablon z tego zdjęcia', context: { deck: 'test' } })).json()) as Plan;
    // Configured now: without an attached picture the stage asks for one.
    expect(later).toMatchObject({ intent: 'template-from-reference', stages: [] });
    expect(later.question).toMatch(/Załącz zdjęcie/);

    expect((await post('/studio/api/assistant/plan', { prompt: '' })).status).toBe(400);
    expect((await post('/studio/api/assistant/plan', { prompt: 'x', attachments: ['../etc/passwd.png'] })).status).toBe(400);
    expect((await post('/studio/api/assistant/plan', { prompt: 'x', attachments: ['uploads/brak.png'] })).status).toBe(404);
  });

  it('plan -> run -> diff -> accept writes the workspace with a history snapshot', async () => {
    const { job } = await planAndRun('Dodaj 2 karty', { view: 'deck', deck: 'test' });
    expect(job.status).toBe('done');
    expect(job.result?.summary).toEqual(['Dodano 2 karty.']);
    expect(job.result?.files).toHaveLength(1);
    const change = job.result!.files[0]!;
    expect(change).toMatchObject({ path: 'decks/test/deck.yaml', action: 'update' });
    expect(change.diff).toContain('+  - id: nowa-1');
    expect(change.diff).toContain('+    name: Nowa karta 2');
    // Nothing is written before „Zachowaj”.
    expect(readFileSync(join(ws.root, 'decks/test/deck.yaml'), 'utf8')).toBe(DECK);
    expect(job.events.map((e) => e.type)).toEqual(['stage', 'progress', 'call', 'stage', 'done', 'end']);

    const accepted = await post(`/studio/api/assistant/jobs/${job.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ files: ['decks/test/deck.yaml'] });
    const saved = readFileSync(join(ws.root, 'decks/test/deck.yaml'), 'utf8');
    expect(saved).toContain('# Talia testowa (komentarz zostaje)');
    expect((parse(saved) as { cards: { id: string }[] }).cards.map((c) => c.id)).toEqual(['kabel', 'lampa', 'nowa-1', 'nowa-2']);
    expect((await ws.history())[0]).toMatchObject({ path: 'decks/test/deck.yaml', action: 'update' });
    // Twice is refused.
    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(409);

    // Undo restores the deck as before the assistant.
    await ws.undo();
    expect(readFileSync(join(ws.root, 'decks/test/deck.yaml'), 'utf8')).toBe(DECK);
  });

  it('reject discards the job and leaves the workspace alone', async () => {
    const { job } = await planAndRun('popraw nazwę karty', { view: 'deck', deck: 'test', card: 'lampa' });
    expect(job.result?.files[0]?.diff).toContain('+    name: Lampa (poprawione)');
    expect((await post(`/studio/api/assistant/jobs/${job.id}/reject`)).status).toBe(200);
    expect(readFileSync(join(ws.root, 'decks/test/deck.yaml'), 'utf8')).toBe(DECK);
    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(409);
    expect(assistant.info(job.id).status).toBe('rejected');
  });

  it('runs one job at a time and accepts a result only once, even for simultaneous requests', async () => {
    const plans = await Promise.all(
      ['Dodaj kartę', 'Dodaj 2 karty'].map(async (prompt) => ((await (await post('/studio/api/assistant/plan', { prompt, context: { deck: 'test' } })).json()) as Plan).id),
    );
    const runs = await Promise.all(plans.map((plan) => post('/studio/api/assistant/run', { plan })));
    expect(runs.map((r) => r.status).sort()).toEqual([200, 409]);
    const started = (await runs.find((r) => r.status === 200)!.json()) as JobInfo;
    await (await call(`/studio/api/assistant/jobs/${started.id}/events`)).text();

    const before = (await ws.history()).length;
    const accepts = await Promise.all([post(`/studio/api/assistant/jobs/${started.id}/accept`), post(`/studio/api/assistant/jobs/${started.id}/accept`)]);
    expect(accepts.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await ws.history()).length).toBe(before + 1);
  });

  it('refuses to accept when the file changed in the workspace meanwhile', async () => {
    const { job } = await planAndRun('Dodaj kartę', { deck: 'test' });
    await ws.write('decks/test/deck.yaml', `${DECK}# edited\n`);
    const res = await post(`/studio/api/assistant/jobs/${job.id}/accept`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/zmienił się/);
  });

  it('a stage whose model output fails validation fails the job without touching anything', async () => {
    writeOverride({ providers: { fake: { options: { responses: { 'deck-edit': { summary: 'x', cards: [{ id: 'kabel', power: 9 }], remove: [] } } } } } });
    const { job } = await planAndRun('popraw kartę', { deck: 'test' });
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(/walidacji/);
    expect(job.error?.details.join('\n')).toMatch(/power/);
    expect(readFileSync(join(ws.root, 'decks/test/deck.yaml'), 'utf8')).toBe(DECK);
  });

  it('blocks plans over the budget and reports spend', async () => {
    writeOverride({ intents: { 'add-cards': { stages: [{ stage: 'deck-edit', provider: 'paid', model: 'fake-paid' }] } } });
    await new Ledger(config.studioDir).append(entry(new Date().toISOString(), 'usd', 2));
    await new Ledger(config.studioDir).append(entry(new Date().toISOString(), 'claude-plan', 0.3));
    const plan = (await (await post('/studio/api/assistant/plan', { prompt: 'dodaj kartę', context: { deck: 'test' } })).json()) as Plan;
    expect(plan.stages[0]).toMatchObject({ provider: 'paid', billing: 'usd' });
    expect(plan.estimate.usd).toBeGreaterThan(0);
    expect(plan.blocked).toMatch(/Limit wydatków/);
    expect((await post('/studio/api/assistant/run', { plan: plan.id })).status).toBe(409);

    const spend = (await (await call('/studio/api/spend')).json()) as Record<string, unknown>;
    expect(spend).toMatchObject({ enabled: true, spentUsd: 2, limitUsd: 2, planUsd: 0.3, config: { source: 'override' } });
    expect(runtime).toBeDefined();
  });
});

describe('unified diff', () => {
  it('shows hunks with context', () => {
    const d = unifiedDiff('a.yaml', 'a\nb\nc\n', 'a\nB\nc\nd\n', 1);
    expect(d).toBe('--- a/a.yaml\n+++ b/a.yaml\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d\n');
    expect(unifiedDiff('x', 'same\n', 'same\n')).toBe('');
    expect(unifiedDiff('n.yaml', null, 'x\n')).toContain('--- /dev/null');
  });
});
