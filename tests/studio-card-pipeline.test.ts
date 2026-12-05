/**
 * The fixed-cost design pipeline (docs/studio.md, "Template pipeline"): card-read parsing,
 * fractions -> mm, template-build output that loads and validates, the default plan (1 read
 * on gpt-6.1-terra, 1 frame, N icons, the local zones; at most ~0.125 $ with 10 icons, under
 * the 0.15 $ cap), colour zones end to end, the design summary for the result view, trace mode
 * without image calls, the per-job cost cap and cached input tokens in the ledger. Fake
 * providers only: nothing is paid.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { Workspace } from '../studio/server/workspace.ts';
import type { DraftShot, DraftSnapper } from '../studio/agent/snap.ts';
import type { JobInfo, Plan } from '../studio/server/pipeline/assistant.ts';
import { DEFAULT_CONFIG_FILE, requestMode } from '../studio/server/pipeline/config.ts';
import { LEDGER_FILE, type LedgerEntry } from '../studio/server/pipeline/ledger.ts';
import { pipelinePlugin, STAGES } from '../studio/server/pipeline/plugin.ts';
import type { FakeProvider } from '../studio/server/pipeline/providers/fake.ts';
import { createRegistry } from '../studio/server/pipeline/registry.ts';
import type { PipelineRuntime } from '../studio/server/pipeline/runtime.ts';
import { fakeCardRead, fieldName, fractionBoxOf, hexColor, parseCardRead } from '../studio/server/pipeline/stages/card-read.ts';
import { mapLimit } from '../studio/server/pipeline/stages/image-gen.ts';
import { boxMm, buildSampleDeck, buildTemplate, createTemplateBuildStage, escapeMarkup, fontSize } from '../studio/server/pipeline/stages/template-build.ts';
import { StageError, type RoutedRequest } from '../studio/server/pipeline/types.ts';
import { Library } from '../src/library.ts';
import { loadDeck, loadTemplate, validateDeck } from '../src/loader.ts';

const ROOT = resolve(import.meta.dirname, '..');
const LIMITS = { maxTextBytes: 1024 * 1024, maxUploadBytes: 4 * 1024 * 1024 };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cf-cardpipe-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const pngOf = (w: number, h: number, color = '#c84') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

/** A card photo: parchment with a band across the middle in the fake read's accent colour (#7a3b2e). */
const bandCard = () =>
  sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="630" height="880"><rect width="630" height="880" fill="#e8dcc0"/><rect y="350" width="630" height="180" fill="#7a3b2e"/></svg>'))
    .png()
    .toBuffer();

/* ------------------------------------------------------------------ card-read */

describe('card-read answer', () => {
  it('normalises slots, boxes, names and colours, and caps the components', () => {
    const answer = fakeCardRead({ maxIcons: 10 }) as Record<string, unknown> & { slots: Record<string, unknown>[]; components: Record<string, unknown>[] };
    answer.slots.push(
      // Percent instead of fractions, a reserved and a repeated field name, a short colour.
      { id: 'x', kind: 'value', field: 'Count', box: { x: 50, y: 90, w: 80, h: 20 }, align: 'center', valign: 'middle', fontRole: 'number', color: 'fff', sampleText: '2' },
      { id: 'y', kind: 'text', field: 'name', box: { x: 0.1, y: 0.9, w: 0.5, h: 0.05 }, align: 'left', valign: 'top', fontRole: 'body', color: 'nope', sampleText: 'Drugi' },
      // No area: dropped.
      { id: 'z', kind: 'text', field: 'empty', box: { x: 0.5, y: 0.5, w: 0, h: 0.1 }, align: 'left', valign: 'top', fontRole: 'body', color: '#000', sampleText: '' },
    );
    answer.components.push({ name: 'Złoty Klucz!', kind: 'icon', description: 'a key', imagePrompt: '' });
    const r = parseCardRead(answer, { maxIcons: 2 });
    // Fields by role; the pushed slots have no role (other): the model's names, made valid.
    expect(r.slots.map((s) => s.field)).toEqual(['title', 'cost', 'art', 'body', 'count_field', 'name']);
    const count = r.slots.find((s) => s.field === 'count_field')!;
    // 50..130 % clamped to the card.
    expect(count.box).toEqual([0.5, 0.9, 0.5, 0.1]);
    expect(count.color).toBe('#ffffff');
    expect(r.slots.find((s) => s.field === 'name')!.color).toBe('#222222');
    // The frame entry is not an icon; the cap keeps the first two, the rest is reported.
    expect(r.components.map((c) => c.name)).toEqual(['coin', 'sword']);
    expect(r.dropped).toEqual(['zloty-klucz']);
    expect(r.slots.find((s) => s.field === 'body')!.sampleText).toContain(':coin:');
    expect(r.zones).toEqual([{ name: 'accent', color: '#7a3b2e', description: 'the round gem and the coloured band' }]);
    expect(r.fontsMood).toBe('display');
    expect(r.palette).toEqual(['#8a5a2b', '#f1e6c8']);
  });

  it('keeps :symbols: only for drawn components and refuses a card without slots', () => {
    const answer = fakeCardRead({}) as { slots: { sampleText: string }[] };
    answer.slots[3]!.sampleText = 'Zapłać :coin: i :unknown: oraz 12:30:00.';
    const r = parseCardRead(answer, { maxIcons: 0 });
    expect(r.components).toEqual([]);
    expect(r.slots[3]!.sampleText).toBe('Zapłać coin i unknown oraz 12:30:00.');
    // No slots and no art region (an art region alone would give an art slot).
    expect(() => parseCardRead({ ...answer, slots: [], regions: [] })).toThrow(StageError);
    expect(() => parseCardRead({ slots: 'x' })).toThrow(StageError);
  });

  it('helpers: fraction boxes, field names, colours', () => {
    expect(fractionBoxOf({ x: -0.1, y: 0.2, w: 1.2, h: 0.3 })).toEqual([0, 0.2, 1, 0.3]);
    expect(fractionBoxOf({ x: 10, y: 20, w: 50, h: 30 })).toEqual([0.1, 0.2, 0.5, 0.3]);
    expect(fractionBoxOf({ x: 0.2, y: 0.2, w: 0.001, h: 0.3 })).toBeNull();
    const taken = new Set<string>();
    expect(fieldName('Koszt many', 'f', taken)).toBe('koszt_many');
    expect(fieldName('koszt many', 'f', taken)).toBe('koszt_many_2');
    expect(fieldName('id', 'f', taken)).toBe('id_field');
    expect(fieldName('123', 'f1', taken)).toBe('f1');
    expect(hexColor('#ABC')).toBe('#aabbcc');
    expect(hexColor('red')).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ template-build */

describe('template-build', () => {
  it('converts fractions to mm and sizes fonts from the box', () => {
    expect(boxMm([0.1, 0.5, 0.8, 0.25], { width: 63, height: 88 })).toEqual([6.3, 44, 50.4, 22]);
    expect(boxMm([0, 0, 0.001, 0.001], { width: 63, height: 88 })).toEqual([0, 0, 0.5, 0.5]);
    // A 7.04 mm title box: one line of ~12.5 pt; body text 8 pt on a poker card.
    expect(fontSize({ role: 'title', kind: 'text' }, 7.04, { width: 63 })).toBe(12.5);
    expect(fontSize({ role: 'body', kind: 'richtext' }, 22, { width: 63 })).toBe(8);
    expect(fontSize({ role: 'number', kind: 'value' }, 1, { width: 63 })).toBe(5);
  });

  it('builds a template that loads and a sample deck that validates', async () => {
    const read = parseCardRead(fakeCardRead({}));
    const size = { width: 63, height: 88 };
    const ids = { template: 'karta', deck: 'karta-sample' };
    const icons = ['coin', 'sword'];
    const template = buildTemplate(read, { size, name: read.name, frame: 'frame.png', reference: 'reference.png', icons });
    const deck = buildSampleDeck(read, ids, read.name, icons);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M2 2L22 2L22 22Z"/></svg>';
    const lib = new Library([
      { path: 'templates/karta/template.yaml', origin: 'public', text: stringify(template) },
      { path: 'templates/karta/frame.png', origin: 'public', url: 'file:///frame.png' },
      { path: 'templates/karta/reference.png', origin: 'public', url: 'file:///reference.png' },
      ...icons.map((n) => ({ path: `templates/karta/icons/${n}.svg`, origin: 'public' as const, text: svg })),
      { path: 'decks/karta-sample/deck.yaml', origin: 'public', text: stringify(deck) },
    ]);
    const t = await loadTemplate(lib, 'karta');
    expect([...t.icons.keys()]).toEqual(expect.arrayContaining(icons));
    expect(t.layers.map((l) => `${l.id}:${l.type}`)).toEqual(['frame:image', 'title:text', 'cost:text', 'art:art', 'body:richtext']);
    // The cost box (0.8, 0.04, 0.1, 0.08 of the card) in mm.
    expect(t.layers.find((l) => l.id === 'cost')!.box).toEqual([50.4, 3.52, 6.3, 7.04]);
    expect(t.def.reference).toEqual({ src: 'reference.png', opacity: 0.5 });
    expect(t.def.fonts.map((f) => f.family)).toEqual(expect.arrayContaining(['Oswald', 'Source Sans 3']));
    const d = await loadDeck(lib, 'karta-sample');
    expect(d.cards.map((c) => c.id)).toEqual(['wzor', 'krotka', 'dluga']);
    expect(d.cards[0]!.title).toBe('Miecz Świtu');
    expect(String(d.cards[2]!.body).length).toBeGreaterThan(String(d.cards[0]!.body).length);
    expect(String(d.cards[1]!.body).length).toBeLessThan(String(d.cards[0]!.body).length);
    expect(validateDeck(lib, d, t)).toEqual([]);
  });

  it('escapes markup in read text but keeps known icons', () => {
    expect(escapeMarkup('Zapłać :coin: *2* [x] ~ :foo:', ['coin'])).toBe('Zapłać :coin: \\*2\\* \\[x\\] \\~ \\:foo\\:');
  });

  it('runs icon calls with limited concurrency, in order', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });

  it('starts no further (paid) call after one fails', async () => {
    const started: number[] = [];
    await expect(
      mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
        started.push(n);
        await new Promise((r) => setTimeout(r, n === 1 ? 1 : 10));
        if (n === 1) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual([1, 2]);
  });
});

/* ------------------------------------------------------------------ the pipeline over HTTP */

/** The default pipeline on fake providers (billed in USD with the default prices). */
const FAKE_PROVIDERS = (opts: { imageTokens?: number; cachedInputTokens?: number } = {}) => `
providers:
  openai-text: { type: fake, billing: usd, options: { cachedInputTokens: ${opts.cachedInputTokens ?? 0} } }
  openai-image: { type: fake, billing: usd, options: { imageTokens: ${opts.imageTokens ?? 196} } }
router: { provider: fake, model: fake-router, effort: low, fallback: null }
jobs: { previews: false }
`;

describe('template pipeline (fake providers, fake snapper)', () => {
  let config: StudioConfig;
  let ws: Workspace;
  let app: ReturnType<typeof createStudioApp>;
  let runtime: PipelineRuntime;
  let cookie: string;
  let snaps: { dir: string; deck: string; card?: string; mode?: string }[];
  let problems: string[];

  async function setup(override: string, defaultConfigFile?: string): Promise<void> {
    writeFileSync(join(config.studioDir, 'pipeline.yaml'), override);
    const openSnapper = async (filesDir: string): Promise<DraftSnapper> => ({
      async snap(o): Promise<DraftShot> {
        snaps.push({ dir: filesDir, ...o });
        const deck = parse(readFileSync(join(filesDir, 'decks', o.deck, 'deck.yaml'), 'utf8')) as { cards: { id: string }[] };
        return { png: await pngOf(60, 84, '#123'), cards: deck.cards.map((c) => c.id), fileName: `${o.card}-${o.mode}.png`, problems, warnings: [] };
      },
      async close() {},
    });
    const stages = [...STAGES.filter((s) => s.id !== 'template-build'), createTemplateBuildStage({ openSnapper })];
    const registry = createRegistry({ env: {}, tmpRoot: join(dir, 'tmp') }, stages);
    app = createStudioApp({ config, workspace: ws, plugins: [pipelinePlugin({ registry, env: {}, tmpRoot: join(dir, 'tmp'), defaultConfigFile, onReady: (_a, r) => (runtime = r) })] });
  }

  beforeEach(async () => {
    config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published') }, ROOT);
    ws = new Workspace(config.studioDir, LIMITS);
    await ws.init();
    await ws.write('uploads/karta.png', await pngOf(630, 880));
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    snaps = [];
    problems = [];
  });

  const http = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
  const post = (path: string, body: unknown = {}) => http(path, { method: 'POST', body: JSON.stringify(body) });

  async function plan(prompt: string, attachments: string[] = []): Promise<Plan> {
    const res = await post('/studio/api/assistant/plan', { prompt, attachments, context: {} });
    expect(res.status).toBe(200);
    return (await res.json()) as Plan;
  }

  const getJob = async (id: string) => (await (await http(`/studio/api/assistant/jobs/${id}`)).json()) as JobInfo;

  /** Polls the job until it is no longer running (done, failed, or waiting for confirmation). */
  async function settle(id: string): Promise<JobInfo> {
    for (let i = 0; i < 3000; i++) {
      const job = await getJob(id);
      if (job.status !== 'running') return job;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`job ${id} did not settle`);
  }

  async function start(p: Plan): Promise<string> {
    const started = await post('/studio/api/assistant/run', { plan: p.id });
    expect(started.status).toBe(200);
    return ((await started.json()) as JobInfo).id;
  }

  /** Runs a plan to the end, confirming („Dalej”) every pause; the SSE stream ends with the job. */
  async function run(p: Plan): Promise<JobInfo> {
    const id = await start(p);
    let job = await settle(id);
    while (job.status === 'waiting') {
      expect(job.confirm?.understanding).toBeTruthy();
      expect((await post(`/studio/api/assistant/jobs/${id}/continue`)).status).toBe(200);
      job = await settle(id);
    }
    expect(await (await http(`/studio/api/assistant/jobs/${id}/events`)).text()).toContain('event: end');
    return getJob(id);
  }

  const fake = (name: string) => runtime.registry.image(name, runtime.config.get().providers[name]!) as unknown as FakeProvider;
  const ledger = (): LedgerEntry[] =>
    readFileSync(join(config.studioDir, LEDGER_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LedgerEntry);

  it('plans 1 read (terra, effort high), 1 frame and N icons under the cap, and lists each call', async () => {
    // The default config with the icon cap at 9.
    const file = join(dir, 'pipeline.default.yaml');
    const text = readFileSync(DEFAULT_CONFIG_FILE, 'utf8');
    expect(text).toContain('params: { maxIcons: 10, confirm: true }');
    writeFileSync(file, text.replace('params: { maxIcons: 10, confirm: true }', 'params: { maxIcons: 9, confirm: true }'));
    await setup(FAKE_PROVIDERS(), file);

    const p = await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']);
    expect(p).toMatchObject({ intent: 'template-from-reference', mode: 'rebuild', maxUsd: 0.15 });
    expect(p.stages.map((s) => `${s.stage}/${s.model}`)).toEqual([
      'card-read/gpt-6.1-terra',
      'image-edit/gpt-image-2.5-sunburst',
      'image-gen/gpt-image-2.5-flare',
      'vectorize/vtracer',
      'zones/sharp',
      'template-build/code',
      'quality-gate/gpt-6-luna',
    ]);
    expect(p.stages[0]).toMatchObject({ effort: 'high', fallback: { provider: 'openai-text', model: 'gpt-6-luna' } });
    const calls = p.stages.flatMap((s) => s.calls ?? []);
    // Before the read it is not known whether the photo is redrawn or a fresh frame drawn: the dearer one counts.
    expect(calls.map((c) => `${c.count} × ${c.label} (${c.model})`)).toEqual([
      '1 × odczyt karty (gpt-6.1-terra)',
      '1 × ramka (przerysowanie albo nowa) (gpt-image-2.5-sunburst)',
      '9 × ikona (gpt-image-2.5-flare)',
      '1 × kontrola jakości (gpt-6-luna)',
    ]);
    for (const c of calls) expect(c.usd).toBeGreaterThan(0);
    // The read on terra with high effort (reasoning counted as output): ~0.03 $.
    expect(calls[0]!.usd).toBeGreaterThan(0.01);
    expect(calls[0]!.usd).toBeLessThan(0.035);
    expect(calls[1]!.usd).toBeLessThan(0.04);
    expect(calls[2]!.usd / 9).toBeLessThan(0.008);
    // The quality gate on luna: about a tenth of a cent.
    expect(calls[3]!.usd).toBeLessThan(0.002);
    expect(p.estimate.usd).toBeCloseTo(calls.reduce((n, c) => n + c.usd, 0), 6);
    expect(p.estimate.usd).toBeGreaterThan(0.05);
    expect(p.estimate.usd).toBeLessThanOrEqual(0.13);
    expect(p.blocked).toBeUndefined();
    // Local stages: free, no calls listed.
    expect(p.stages.filter((s) => s.provider === 'local').every((s) => s.estimateUsd === 0 && !s.calls)).toBe(true);
  });

  it('rebuild: reads once, redraws the frame, draws and vectorises the icons, cuts the zones, builds the design; ledger records cached input', async () => {
    await setup(FAKE_PROVIDERS({ cachedInputTokens: 100 }));
    // A card with a band in the accent colour the fake read reports.
    await ws.write('uploads/karta.png', await bandCard());
    const p = await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']);
    // Default cap 10 icons (the most it can cost), still under the job's cap.
    expect(p.estimate.usd).toBeLessThanOrEqual(0.135);
    expect(p.maxUsd).toBe(0.15);
    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');

    // One cropped card in the same look: the job paused once, then redrew the photo.
    const confirms = job.events.filter((e) => e.type === 'confirm');
    expect(confirms).toHaveLength(1);
    const confirm = (confirms[0] as Extract<JobInfo['events'][number], { type: 'confirm' }>).confirm;
    expect(confirm.facts.join('\n')).toMatch(/jedna karta przycięta do krawędzi/);
    expect(confirm.facts.join('\n')).toMatch(/przerysowana ze zdjęcia/);
    expect(confirm.remaining.calls.map((c) => `${c.count} × ${c.label} (${c.model})`)).toEqual([
      '1 × ramka (przerysowanie zdjęcia) (gpt-image-2.5-sunburst)',
      '2 × ikona (gpt-image-2.5-flare)',
      '1 × kontrola jakości (gpt-6-luna)',
    ]);
    expect(confirm.spentUsd).toBeGreaterThan(0);
    expect(confirm.spentUsd + confirm.remaining.usd).toBeLessThan(0.15);
    expect(job.result!.quality).toEqual({ ok: true, problems: [] });

    const id = 'karta-testowa';
    const paths = job.result!.files.map((f) => f.path).sort();
    expect(paths).toEqual([
      `decks/${id}-sample/deck.yaml`,
      `templates/${id}/frame.png`,
      `templates/${id}/icons/coin.svg`,
      `templates/${id}/icons/icons.yaml`,
      `templates/${id}/icons/sword.svg`,
      `templates/${id}/reference.png`,
      `templates/${id}/template.yaml`,
      `templates/${id}/zones/accent.png`,
    ]);
    expect(job.result!.files.find((f) => f.path.endsWith('frame.png'))?.costUsd).toBeGreaterThan(0);

    // Calls: the read and the quality gate (text), one edit (the frame), one generation per icon.
    const text = runtime.registry.text('openai-text', runtime.config.get().providers['openai-text']!) as unknown as FakeProvider;
    expect(text.calls.map((c) => c.schema?.name)).toEqual(['card-read', 'quality-gate']);
    // The gate looked at the trim preview.
    expect(text.calls[1]!.images?.[0]?.name).toBe('trim.png');
    expect(text.calls[1]!.model).toBe('gpt-6-luna');
    expect(text.calls[0]!.images).toHaveLength(1);
    expect(text.calls[0]!.model).toBe('gpt-6.1-terra');
    expect(text.calls[0]!.effort).toBe('high');
    const images = fake('openai-image').imageCalls;
    expect(images.map((c) => c.model).sort()).toEqual(['gpt-image-2.5-flare', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']);
    const edit = images.find((c) => c.model === 'gpt-image-2.5-sunburst')!;
    expect(edit).toMatchObject({ size: '1024x1536', quality: 'medium' });
    expect(edit.refs).toHaveLength(1);
    expect(edit.prompt).toMatch(/all text and symbols removed/);
    // The accent zones are asked for in neutral grey.
    expect(edit.prompt).toMatch(/neutral light grey.*the round gem and the coloured band \(now #7a3b2e\)/);
    for (const c of images.filter((i) => i.model === 'gpt-image-2.5-flare')) expect(c).toMatchObject({ size: '1024x1024', quality: 'low', background: 'transparent' });

    const read = ledger().find((e) => e.stage === 'card-read')!;
    expect(read).toMatchObject({ model: 'gpt-6.1-terra', cachedInputTokens: 100 });
    expect(read.inputTokens).toBeGreaterThanOrEqual(100);
    expect(ledger().filter((e) => e.stage === 'image-gen')).toHaveLength(2);
    expect(job.result!.costUsd).toBeLessThan(0.15);

    // Previews: trim and debug of the card as read, the zones overview, the card in another
    // colour, then the other sample cards in debug.
    expect(snaps.map((s) => `${s.card}/${s.mode}`)).toEqual(['wzor/trim', 'wzor/debug', 'inny-kolor/trim', 'krotka/debug', 'dluga/debug']);
    expect(job.result!.previews.map((pv) => `${pv.card}/${pv.mode}`)).toEqual([
      'wzor/trim',
      'wzor (debug)/debug',
      'strefy koloru/zones',
      'w innym kolorze/trim',
      'krotka (debug)/debug',
      'dluga (debug)/debug',
    ]);

    // The design summary for the result view: slots by role, the zone.
    expect(job.result!.design).toMatchObject({ template: id, deck: `${id}-sample`, name: 'Karta testowa' });
    expect(job.result!.design!.slots.map((s) => `${s.id}:${s.role}`)).toEqual(['title:title', 'cost:cost', 'art:art', 'body:body']);
    expect(job.result!.design!.zones).toEqual([{ name: 'accent', color: '#7a3b2e', description: 'the round gem and the coloured band', coverage: expect.any(Number) }]);
    expect(job.result!.design!.zones[0]!.coverage).toBeGreaterThan(0.05);

    const accepted = await post(`/studio/api/assistant/jobs/${job.id}/accept`);
    expect(accepted.status).toBe(200);
    const yaml = parse(readFileSync(join(ws.root, `templates/${id}/template.yaml`), 'utf8')) as {
      reference?: { src: string };
      vars: Record<string, string>;
      layers: { id: string; src?: string; zones?: unknown[]; grow?: { axis: string } }[];
    };
    expect(yaml.layers[0]).toMatchObject({ id: 'frame', src: 'frame.png', zones: [{ mask: 'zones/accent.png', color: 'var(--accent)', blend: 'multiply' }] });
    expect(yaml.vars.accent).toBe('#7a3b2e');
    expect(yaml.layers.find((l) => l.id === 'title')?.grow?.axis).toBe('x');
    expect(yaml.layers.find((l) => l.id === 'body')?.grow?.axis).toBe('y');
    expect(yaml.reference?.src).toBe('reference.png');
    // The frame under the zone is neutral now (the fake redraw painted the disc brown).
    const frame = await sharp(readFileSync(join(ws.root, `templates/${id}/frame.png`))).raw().toBuffer({ resolveWithObject: true });
    const centre = (frame.info.height / 2) * frame.info.width + frame.info.width / 2;
    const [r, g, b] = [...frame.data.subarray(centre * frame.info.channels, centre * frame.info.channels + 3)];
    expect(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(4);
    expect(readFileSync(join(ws.root, `templates/${id}/icons/coin.svg`), 'utf8')).toContain('fill="currentColor"');
  });

  it('overflow in the sample is a warning, not a failure', async () => {
    await setup(FAKE_PROVIDERS());
    problems = ['dluga: text in "text" does not fit'];
    const job = await run(await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']));
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.result!.warnings.join('\n')).toMatch(/Do poprawienia w edytorze szablonu.*does not fit/);
  });

  it('trace mode: one read call, no image calls, no zones, the photo is the frame', async () => {
    await setup(FAKE_PROVIDERS());
    const p = await plan('zrób szablon z tej karty jak na zdjęciu 63x88', ['uploads/karta.png']);
    expect(p.mode).toBe('trace');
    expect(p.stages.map((s) => s.stage)).toEqual(['card-read', 'template-build']);
    expect(p.estimate.usd).toBeGreaterThan(0);
    expect(p.estimate.usd).toBeLessThan(0.035);
    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(fake('openai-image').imageCalls).toHaveLength(0);
    const text = runtime.registry.text('openai-text', runtime.config.get().providers['openai-text']!) as unknown as FakeProvider;
    expect(text.calls).toHaveLength(1);
    expect(job.result!.files.map((f) => f.path).sort()).toEqual(['decks/karta-testowa-sample/deck.yaml', 'templates/karta-testowa/reference.png', 'templates/karta-testowa/template.yaml']);
    expect(job.result!.warnings.join('\n')).toMatch(/Tryb trace/);
    expect(job.result!.design!.zones).toEqual([]);
  });

  it('a zone colour that is not on the card is dropped with a warning', async () => {
    await setup(FAKE_PROVIDERS());
    // The default upload is one flat colour: no accent band.
    const job = await run(await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']));
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.result!.warnings.join('\n')).toMatch(/Strefy koloru „accent” \(#7a3b2e\) nie znaleziono/);
    expect(job.result!.files.map((f) => f.path)).not.toContain('templates/karta-testowa/zones/accent.png');
    expect(job.result!.design!.zones).toEqual([]);
    expect(job.result!.previews.map((pv) => pv.mode)).toEqual(['trim', 'debug', 'debug', 'debug']);
  });

  it('asks for a picture first', async () => {
    await setup(FAKE_PROVIDERS());
    const p = await plan('zrób szablon z tej karty 63x88');
    expect(p.question).toMatch(/Załącz zdjęcie/);
  });

  it('the per-job cap stops further paid calls', async () => {
    // Every picture really costs 5000 image tokens (0.15 $): after the frame, no icon fits under 0.15 $.
    await setup(FAKE_PROVIDERS({ imageTokens: 5000 }));
    const job = await run(await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(/Limit kosztu zadania przekroczony/);
    expect(fake('openai-image').imageCalls.map((c) => c.model)).toEqual(['gpt-image-2.5-sunburst']);
    expect(ledger().filter((e) => e.stage === 'image-gen')).toHaveLength(0);
    expect(await ws.has('templates/karta-testowa/template.yaml')).toBe(false);
  });

  it('a plan over the job cap is blocked up front', async () => {
    await setup(`${FAKE_PROVIDERS()}intents:\n  template-from-reference:\n    maxUsd: 0.01\n`);
    const p = await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']);
    expect(p.blocked).toMatch(/limit jednego zadania/);
    expect((await post('/studio/api/assistant/run', { plan: p.id })).status).toBe(409);
  });

  /** The live failure of 2026-12-04: a photo of many 7 Wonders cards, „same variables, layout closer to it, anime style”, 65x100. */
  const WONDERS = 'Gra to 7 cudow swiata. Te same zmienne beda, ale chce design blizszy temu pod wzgledem ukladu karty. Szata graficzna moze byc w stylu anime. 65x100';
  const textFake = () => runtime.registry.text('openai-text', runtime.config.get().providers['openai-text']!) as unknown as FakeProvider;

  it('many cards + a new style: pauses with the understanding and a wireframe before any image, then draws a FRESH frame (flare), never edits the photo', async () => {
    await setup(FAKE_PROVIDERS());
    const p = await plan(WONDERS, ['uploads/karta.png']);
    expect(p).toMatchObject({ intent: 'template-from-reference', mode: 'rebuild' });
    const id = await start(p);
    const waiting = await settle(id);
    expect(waiting.status).toBe('waiting');
    // Nothing paid for pictures yet: only the read.
    expect(fake('openai-image').imageCalls).toHaveLength(0);
    expect(textFake().calls.map((c) => c.schema?.name)).toEqual(['card-read']);
    const read = textFake().calls[0]!;
    const input = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(read.messages[0]!.content)![1]!) as { request: string; cardSizeMm: unknown };
    expect(input.request).toContain('w stylu anime');
    expect(input.cardSizeMm).toEqual({ width: 65, height: 100 });
    // The read is asked to classify the picture and describe one flat card, never the photo.
    expect(read.system).toMatch(/Classify the picture/);
    expect(read.system).toMatch(/FLAT and straight/);

    const c = waiting.confirm!;
    expect(c.understanding).toMatch(/^Rozumiem to tak:.*7 Cudów.*anime/);
    expect(c.facts.join('\n')).toMatch(/zdjęcie wielu kart/);
    expect(c.facts.join('\n')).toMatch(/nowy styl \(anime/);
    expect(c.facts.join('\n')).toMatch(/narysowana od nowa .*zdjęcie nie jest jej podstawą/);
    expect(c.facts.join('\n')).toMatch(/65×100 mm/);
    // The wireframe at the target size, the type-colour band tinted, the slots labelled.
    expect(c.wireframe).toContain('viewBox="0 0 65 100"');
    expect(c.wireframe).toMatch(/data-zone="kolor"><rect [^>]*fill="#b03a2e" fill-opacity="0.35"/);
    expect(c.wireframe).toContain('>tytuł<');
    // Normalisation: the duplicated title dropped, the icons moved into the icon area, an art slot added.
    expect(c.warnings.join('\n')).toMatch(/Pominięto powtórzone pola: tytuł/);
    expect(c.warnings.join('\n')).toMatch(/Przeniesiono do pola ikon: icons/);
    expect(c.warnings.join('\n')).toMatch(/Dodano pole ilustracji/);
    // The rest of the job, exactly: a fresh frame on flare, the icons, the gate.
    expect(c.remaining.calls.map((x) => `${x.count} × ${x.label} (${x.model})`)).toEqual([
      '1 × ramka (nowa, z układu) (gpt-image-2.5-flare)',
      '2 × ikona (gpt-image-2.5-flare)',
      '1 × kontrola jakości (gpt-6-luna)',
    ]);
    expect(c.spentUsd + c.remaining.usd).toBeLessThanOrEqual(0.15);
    expect(c.blocked).toBeUndefined();

    expect((await post(`/studio/api/assistant/jobs/${id}/continue`)).status).toBe(200);
    const job = await settle(id);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(await (await http(`/studio/api/assistant/jobs/${id}/events`)).text()).toContain('event: confirm');

    // The frame was generated by flare from the layout, with no input picture; nothing was edited.
    const images = fake('openai-image');
    expect(images.edits).toHaveLength(0);
    const frame = images.imageCalls.find((x) => x.size === '1024x1536')!;
    expect(frame).toMatchObject({ model: 'gpt-image-2.5-flare', quality: 'medium' });
    expect(frame.refs ?? []).toHaveLength(0);
    expect(frame.prompt).toMatch(/Art style: anime/);
    expect(frame.prompt).toMatch(/a band at x 0%–100%, y 0%–20%: .*neutral light grey/);
    expect(frame.prompt).toMatch(/illustration area .*no illustration/);
    expect(frame.prompt).toMatch(/No text/);

    // A design at 65x100 without the photo: no reference picture, the zone cut from the band's geometry.
    const files = job.result!.files.map((f) => f.path);
    expect(files).toContain('templates/karta-cudu/frame.png');
    expect(files).toContain('templates/karta-cudu/zones/kolor.png');
    expect(files).not.toContain('templates/karta-cudu/reference.png');
    expect(job.result!.design!.zones.map((z) => z.name)).toEqual(['kolor']);
    expect(job.result!.design!.zones[0]!.coverage).toBeCloseTo(0.2, 1);
    expect(job.result!.design!.understanding).toMatch(/^Rozumiem to tak/);
    // One title, an art slot, the icons in the icon area.
    expect(job.result!.design!.slots.map((s) => s.role).sort()).toEqual(['art', 'cost', 'icons', 'title', 'value']);
    expect(job.result!.quality).toEqual({ ok: true, problems: [] });
    expect(job.result!.costUsd).toBeLessThanOrEqual(0.15);

    expect((await post(`/studio/api/assistant/jobs/${id}/accept`)).status).toBe(200);
    const yaml = parse(readFileSync(join(ws.root, 'templates/karta-cudu/template.yaml'), 'utf8')) as {
      size: unknown;
      reference?: unknown;
      layers: { id: string; box: number[]; zones?: unknown[] }[];
    };
    expect(yaml.size).toEqual({ width: 65, height: 100 });
    expect(yaml.reference).toBeUndefined();
    expect(yaml.layers[0]!.zones).toEqual([{ mask: 'zones/kolor.png', color: 'var(--kolor)', blend: 'multiply' }]);
    expect(yaml.layers.filter((l) => l.id.startsWith('title'))).toHaveLength(1);
    // The icons slot sits in the icon area (0.25, 0.11, 0.5, 0.08 of 65x100).
    expect(yaml.layers.find((l) => l.id === 'icons')!.box).toEqual([16.25, 11, 32.5, 8]);
    expect(job.result!.warnings.join('\n')).not.toMatch(/Przyjęto rozmiar karty/);
  });

  it('„Popraw” sends the correction back into the read as an extra message and asks again; „Anuluj” stops before any image', async () => {
    await setup(FAKE_PROVIDERS());
    const id = await start(await plan(WONDERS, ['uploads/karta.png']));
    const first = await settle(id);
    expect(first.status).toBe('waiting');
    expect(first.confirm).toMatchObject({ corrections: 0, correctionsLeft: 3 });
    expect((await post(`/studio/api/assistant/jobs/${id}/correct`, { text: '  ' })).status).toBe(400);
    expect((await post(`/studio/api/assistant/jobs/${id}/correct`, { text: 'Kolumna kosztu ma być po prawej stronie.' })).status).toBe(200);
    const second = await settle(id);
    expect(second.status).toBe('waiting');
    expect(second.confirm).toMatchObject({ corrections: 1, correctionsLeft: 2 });
    // The second read: the request, the first answer, the correction (the picture goes with it).
    const reads = textFake().calls.filter((c) => c.schema?.name === 'card-read');
    expect(reads).toHaveLength(2);
    expect(reads[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(JSON.parse(reads[1]!.messages[1]!.content)).toMatchObject({ input: { kind: 'many-cards' } });
    expect(reads[1]!.messages[2]!.content).toContain('Kolumna kosztu ma być po prawej stronie.');
    expect(reads[1]!.images).toHaveLength(1);
    // Still no picture paid for; the cost so far is two reads.
    expect(fake('openai-image').imageCalls).toHaveLength(0);
    expect(ledger().filter((e) => e.stage === 'card-read')).toHaveLength(2);
    expect(second.confirm!.spentUsd).toBeGreaterThan(first.confirm!.spentUsd);

    // „Anuluj”: the job ends, nothing more is called or written.
    expect((await post(`/studio/api/assistant/jobs/${id}/reject`)).status).toBe(200);
    expect((await getJob(id)).status).toBe('rejected');
    expect((await post(`/studio/api/assistant/jobs/${id}/continue`)).status).toBe(409);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake('openai-image').imageCalls).toHaveLength(0);
    expect(await ws.has('templates/karta-cudu/template.yaml')).toBe(false);
    // The next request may start.
    expect((await post('/studio/api/assistant/run', { plan: (await plan(WONDERS, ['uploads/karta.png'])).id })).status).toBe(200);
  });

  it('a paused job blocks another run; continue is refused when not waiting', async () => {
    await setup(FAKE_PROVIDERS());
    const id = await start(await plan(WONDERS, ['uploads/karta.png']));
    expect((await settle(id)).status).toBe('waiting');
    const other = await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']);
    expect((await post('/studio/api/assistant/run', { plan: other.id })).status).toBe(409);
    expect((await post(`/studio/api/assistant/jobs/${id}/continue`)).status).toBe(200);
    expect((await settle(id)).status).toBe('done');
    expect((await post(`/studio/api/assistant/jobs/${id}/continue`)).status).toBe(409);
  });

  it('the quality gate puts a clear warning on a bad result instead of presenting it as a success', async () => {
    const verdict = { singleCard: false, clean: false, layoutMatches: true, problems: ['Na karcie widać fragment innej karty i plamy koloru.'] };
    await setup(FAKE_PROVIDERS().replace('options: { cachedInputTokens: 0 }', `options: { cachedInputTokens: 0, responses: { quality-gate: ${JSON.stringify(verdict)} } }`));
    const job = await run(await plan(WONDERS, ['uploads/karta.png']));
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.result!.quality).toEqual({ ok: false, problems: ['Na karcie widać fragment innej karty i plamy koloru.'] });
    expect(job.result!.warnings.join('\n')).toMatch(/Kontrola jakości: wynik nie wygląda na pojedynczą, czystą kartę .*fragment innej karty/);
  });

  it('confirm: false runs straight through (no pause)', async () => {
    await setup(`${FAKE_PROVIDERS()}intents:\n  template-from-reference:\n    maxUsd: 0.15\n    stages:\n      - { stage: card-read, provider: openai-text, model: gpt-6.1-terra, params: { maxIcons: 2, confirm: false } }\n      - { stage: image-edit, provider: openai-image, model: gpt-image-2.5-sunburst, modes: [rebuild], params: { generateModel: gpt-image-2.5-flare } }\n      - { stage: template-build, provider: local, model: code }\n`);
    const id = await start(await plan(WONDERS, ['uploads/karta.png']));
    const job = await settle(id);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.events.some((e) => e.type === 'confirm')).toBe(false);
    expect(fake('openai-image').imageCalls.map((c) => c.model)).toEqual(['gpt-image-2.5-flare']);
  });

  it('frame from a description: draws the frame, reads it, draws its symbols, builds the template', async () => {
    await setup(FAKE_PROVIDERS());
    const p = await plan('nowa ramka karty w stylu art deco, bez tekstu');
    expect(p).toMatchObject({ intent: 'frame-from-description', mode: 'frame' });
    expect(p.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen', 'card-read', 'image-gen', 'vectorize', 'zones', 'template-build']);
    expect(p.estimate.usd).toBeLessThanOrEqual(0.15);
    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const files = job.result!.files.map((f) => f.path);
    expect(files).toContain('templates/karta-testowa/frame.png');
    expect(files).toContain('templates/karta-testowa/icons/coin.svg');
    // The fake frame has a disc in the accent colour: the frame is the picture the zone comes from.
    expect(files).toContain('templates/karta-testowa/zones/accent.png');
    expect(job.result!.design!.zones.map((z) => z.name)).toEqual(['accent']);
    expect(files).not.toContain('templates/karta-testowa/reference.png');
    expect(job.result!.files.find((f) => f.path.endsWith('frame.png'))?.costUsd).toBeGreaterThan(0);
    // The read looked at the generated frame.
    const text = runtime.registry.text('openai-text', runtime.config.get().providers['openai-text']!) as unknown as FakeProvider;
    expect(text.calls.map((c) => c.schema?.name)).toEqual(['image-prompt', 'card-read']);
    expect(text.calls[1]!.images?.[0]?.name).toBe('frame.png');
  });
});

describe('request mode', () => {
  const req = (over: Partial<RoutedRequest>): RoutedRequest => ({ prompt: 'szablon', attachments: [], context: {}, intent: 'template-from-reference', target: {}, params: {}, ...over });
  it('rebuild by default, trace on request, frame for a described frame', () => {
    expect(requestMode(req({}))).toBe('rebuild');
    expect(requestMode(req({ prompt: 'szablon jak na zdjęciu' }))).toBe('trace');
    expect(requestMode(req({ prompt: 'odrysuj tę kartę' }))).toBe('trace');
    expect(requestMode(req({ params: { mode: 'trace' } }))).toBe('trace');
    expect(requestMode(req({ params: { mode: 'rebuild' }, prompt: 'jak na zdjęciu' }))).toBe('rebuild');
    expect(requestMode(req({ intent: 'frame-from-description' }))).toBe('frame');
    expect(requestMode(req({ intent: 'icons' }))).toBeUndefined();
  });
});
