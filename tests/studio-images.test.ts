/**
 * Image stages of the studio pipeline (image-prompt, image-gen, image-edit, vectorize) and the
 * openai-image provider. Only fake providers and a mocked fetch run here: no network, no cost.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { Workspace } from '../studio/server/workspace.ts';
import type { JobInfo, Plan } from '../studio/server/pipeline/assistant.ts';
import { ConfigStore, DEFAULT_CONFIG_FILE } from '../studio/server/pipeline/config.ts';
import { LEDGER_FILE, type LedgerEntry } from '../studio/server/pipeline/ledger.ts';
import { pipelinePlugin, STAGES } from '../studio/server/pipeline/plugin.ts';
import type { FakeProvider } from '../studio/server/pipeline/providers/fake.ts';
import { imageApiUsage, OpenAiImageProvider } from '../studio/server/pipeline/providers/openai-image.ts';
import { createRegistry } from '../studio/server/pipeline/registry.ts';
import { imageOutputTokens, priceOf, type PipelineRuntime } from '../studio/server/pipeline/runtime.ts';
import { downscale, imageParams, sizeForBox } from '../studio/server/pipeline/stages/image-common.ts';
import { parseImagePrompts } from '../studio/server/pipeline/stages/image-prompt.ts';
import { addIconEntries, iconMask, normalizeIconSvg, vectorizeIcon, vectorizeOptions } from '../studio/server/pipeline/stages/vectorize.ts';
import { StageError, type StepConfig } from '../studio/server/pipeline/types.ts';

const ROOT = resolve(import.meta.dirname, '..');
const FIXTURE = join(ROOT, 'tests/fixtures/studio-images/ring.png');
const LIMITS = { maxTextBytes: 1024 * 1024, maxUploadBytes: 4 * 1024 * 1024 };

/** Text stages on the free fake; image stages on `paid`, a fake billed in USD with GPT Image 2.5 prices. */
const IMAGE_CONFIG = `
providers:
  paid: { type: fake, billing: usd, options: { imageTokens: 1000 } }
prices:
  fake-image: { input: 5, imageInput: 8, imageOutput: 30 }
router: { provider: fake, model: fake-router, effort: low, fallback: null }
intents:
  style-reference:
    stages:
      - { stage: image-prompt, provider: fake, model: fake-text }
      - { stage: image-gen, provider: paid, model: fake-image, params: { size: 256x384, quality: medium } }
  art:
    stages:
      - { stage: image-prompt, provider: fake, model: fake-text }
      - { stage: image-edit, provider: paid, model: fake-image, params: { size: match-art, quality: low } }
  icons:
    stages:
      - { stage: image-prompt, provider: fake, model: fake-text }
      - { stage: image-gen, provider: paid, model: fake-image, params: { size: 256x256, quality: low, background: transparent } }
      - { stage: vectorize, provider: local, model: vtracer, params: { mode: spline, filterSpeckle: 4 } }
jobs: { previews: false }
`;

const DECK = `# Talia testowa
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

let dir: string;
let ws: Workspace;
let config: StudioConfig;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-images-'));
  config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio') }, ROOT);
  ws = new Workspace(config.studioDir, LIMITS);
  await ws.init();
  await ws.write('decks/test/deck.yaml', DECK);
  writeFileSync(join(config.studioDir, 'pipeline.yaml'), IMAGE_CONFIG);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Checks a card-forge icon: one <svg> root, viewBox 0 0 24 24, painted only with currentColor. */
function expectIconSvg(svg: string): void {
  expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24">/);
  expect(svg.trim().endsWith('</svg>')).toBe(true);
  expect(svg.match(/<svg\b/g)).toHaveLength(1);
  expect(svg).toContain('fill="currentColor"');
  for (const m of svg.matchAll(/\s(fill|stroke)="([^"]*)"/g)) expect(m[2]).toBe('currentColor');
  expect(svg).not.toMatch(/transform=|<script|#[0-9a-f]{3,6}\b/i);
}

/* ------------------------------------------------------------------ units */

describe('image helpers', () => {
  it('downscales the style reference to 512x768', async () => {
    const big = await sharp({ create: { width: 1024, height: 1536, channels: 3, background: '#a33' } }).png().toBuffer();
    const meta = await sharp(await downscale(big)).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([512, 768, 'png']);
    // Another aspect ratio is centre-cropped to the same size.
    const wide = await sharp({ create: { width: 1536, height: 1024, channels: 3, background: '#3a3' } }).png().toBuffer();
    const m2 = await sharp(await downscale(wide)).metadata();
    expect([m2.width, m2.height]).toEqual([512, 768]);
  });

  it('reads image params from the step: defaults, null drops a parameter, bad values are refused', () => {
    const step = (params: Record<string, unknown>): StepConfig => ({ stage: 'image-gen', provider: 'x', model: 'm', params });
    expect(imageParams(step({}), { size: '1024x1536', quality: 'medium' })).toMatchObject({ size: '1024x1536', quality: 'medium' });
    expect(imageParams(step({ quality: 'low', background: null, extra: { input_fidelity: 'high' } }), { quality: 'medium', background: 'transparent' })).toMatchObject({
      quality: 'low',
      background: undefined,
      extra: { input_fidelity: 'high' },
    });
    expect(() => imageParams(step({ quality: 'ultra' }), {})).toThrow(StageError);
    expect(() => imageParams(step({ size: '12' }), {})).toThrow(StageError);
    expect(sizeForBox([5, 15.5, 53, 31.5])).toBe('1536x1024');
    expect(sizeForBox([0, 0, 40, 60])).toBe('1024x1536');
    expect(sizeForBox([0, 0, 40, 40])).toBe('1024x1024');
  });

  it('prices image calls from the config (text in, image in, image out per million tokens)', () => {
    const store = new ConfigStore({ studioDir: join(dir, 'none') });
    const c = store.get();
    for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']) {
      expect(c.prices[model]).toMatchObject({ input: 5, imageInput: 8, imageOutput: 30 });
      // 100 text tokens, 600 image tokens in, 1000 image tokens out.
      expect(priceOf(c, model, { inputTokens: 100, inputImageTokens: 600, outputImageTokens: 1000 })).toBeCloseTo(0.0005 + 0.0048 + 0.03, 6);
    }
    expect(imageOutputTokens('1024x1536', 'low')).toBe(408);
    expect(imageOutputTokens('1024x1024', 'medium')).toBe(1056);
  });

  it('ships the image intents in the default config (flare for references and icons, sunburst for art)', () => {
    const known = { knownStages: new Set(STAGES.map((s) => s.id)), knownProviderTypes: createRegistry({ env: {} }, []).providerTypes() };
    const c = new ConfigStore({ studioDir: join(dir, 'none'), ...known }).get();
    expect(c.providers['openai-image']).toMatchObject({ type: 'openai-image', billing: 'usd' });
    expect(c.intents['style-reference']?.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen']);
    expect(c.intents['style-reference']?.stages[1]).toMatchObject({ model: 'gpt-image-2.5-flare', params: { size: '1024x1536', quality: 'medium' } });
    expect(c.intents.art?.stages[1]).toMatchObject({ stage: 'image-edit', model: 'gpt-image-2.5-sunburst' });
    expect(c.intents.icons?.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen', 'vectorize']);
    expect(c.intents.icons?.stages[1]?.params).toMatchObject({ background: 'transparent', quality: 'low' });
    expect(readFileSync(DEFAULT_CONFIG_FILE, 'utf8')).toMatch(/imageOutput: 30/);
  });

  it('checks image prompts: one per style/art, icon names normalised and kept unique', () => {
    const style = parseImagePrompts({ summary: 's', style: 'watercolour', images: [{ name: 'x', prompt: 'p' }] }, 'style-reference');
    expect(style).toMatchObject({ style: 'watercolour', images: [{ name: 'reference', prompt: 'p' }] });
    expect(() => parseImagePrompts({ summary: 's', style: null, images: [{ name: 'x', prompt: 'p' }] }, 'style-reference')).toThrow(/nie opisał stylu/);
    expect(parseImagePrompts({ summary: '', style: null, images: [{ name: 'zzz', prompt: 'p' }] }, 'art', { card: 'kabel' }).images[0]?.name).toBe('kabel');
    const icons = parseImagePrompts(
      {
        summary: '',
        style: null,
        images: [
          { name: 'Miecz', prompt: 'a' },
          { name: 'tarcza', prompt: 'b' },
          { name: 'Łuk ognia', prompt: 'c' },
          { name: 'miecz', prompt: 'd' },
        ],
      },
      'icons',
      { existingIcons: new Set(['tarcza']) },
    );
    expect(icons.images.map((i) => i.name)).toEqual(['miecz', 'tarcza-2', 'luk-ognia', 'miecz-2']);
    expect(() => parseImagePrompts({ summary: '', images: [] }, 'icons')).toThrow(StageError);
  });

  it('adds icons.yaml entries and keeps comments and existing entries', () => {
    const fresh = addIconEntries(null, ['miecz']);
    expect(parse(fresh)).toEqual({ miecz: { scale: 1 } });
    expect(fresh).toMatch(/^# Per-icon metrics/);
    const kept = addIconEntries('# moje\nwire:\n  scale: 1.15\n', ['wire', 'tarcza']);
    expect(kept).toContain('# moje');
    expect(parse(kept)).toEqual({ wire: { scale: 1.15 }, tarcza: { scale: 1 } });
  });
});

describe('vectorize (local vtracer)', () => {
  it('turns the fixture PNG into a single-colour 24x24 currentColor icon', async () => {
    const svg = await vectorizeIcon(readFileSync(FIXTURE), vectorizeOptions({ mode: 'spline', filterSpeckle: 4, colorPrecision: 6 }));
    expectIconSvg(svg);
    // Valid SVG: librsvg renders it. The ring is drawn, its hole stays empty.
    const { data, info } = await sharp(Buffer.from(svg.replace('currentColor', '#000')), { density: 288 })
      .resize(96, 96)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const alpha = (x: number, y: number) => data[(y * info.width + x) * 4 + 3]!;
    expect([info.width, info.height]).toEqual([96, 96]);
    // Pixels: the ring's left edge at mid-height is solid; the centre of the hole is empty.
    let solid = 0;
    for (let x = 0; x < 30; x++) if (alpha(x, 60) > 200) solid++;
    expect(solid).toBeGreaterThan(3);
    expect(alpha(48, 62)).toBe(0);
  });

  it('builds the mask from contrast when the picture is opaque, and refuses an empty picture', async () => {
    const opaque = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#fff"/><rect x="10" y="5" width="20" height="30" fill="#123"/></svg>'))
      .png()
      .toBuffer();
    const mask = await sharp(await iconMask(opaque, { threshold: 128, padding: 0, traceSize: 60 })).raw().toBuffer({ resolveWithObject: true });
    expect([mask.info.width, mask.info.height]).toEqual([60, 60]);
    const empty = await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    await expect(iconMask(empty)).rejects.toThrow(/nie ma żadnego kształtu/);
  });

  it('normalises traced paths: translate folded into the coordinates, white background dropped', () => {
    const raw = '<svg width="240" height="240"><path d="M0 0 L240 0 L240 240 Z" fill="#FFFFFF"/><path d="M0 0 C10 0 10 10 0 10 Z" fill="#000000" transform="translate(120,60)"/></svg>';
    expect(normalizeIconSvg(raw, 240)).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M 12 6 C 13 6 13 7 12 7Z"/></svg>\n');
    expect(() => normalizeIconSvg('<svg><path d="m0 0 l1 1z"/></svg>', 24)).toThrow(StageError);
  });
});

/* ------------------------------------------------------------------ openai-image */

describe('openai-image provider (mocked fetch)', () => {
  const pngB64 = Buffer.from('fake-png').toString('base64');

  function mock() {
    const requests: { url: string; body: unknown; contentType: string }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const contentType = req.headers.get('content-type') ?? '';
      const body = contentType.includes('json') ? await req.json() : await req.formData();
      requests.push({ url: req.url, body, contentType });
      return new Response(
        JSON.stringify({
          created: 1,
          data: [{ b64_json: pngB64 }],
          output_format: 'png',
          usage: { input_tokens: 130, input_tokens_details: { text_tokens: 30, image_tokens: 100 }, output_tokens: 400, total_tokens: 530 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    return { requests, fetchFn };
  }

  it('generates with only the parameters set, and maps usage to text/image tokens', async () => {
    const { requests, fetchFn } = mock();
    const p = new OpenAiImageProvider({ name: 'openai-image', timeoutMs: 5000, env: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchFn, baseURL: 'http://mock.invalid/v1' });
    const r = await p.generate({ prompt: 'a sword', model: 'gpt-image-2.5-flare', size: '1024x1024', quality: 'low', background: 'transparent', extra: { moderation: 'low' } });
    expect(requests[0]?.url).toBe('http://mock.invalid/v1/images/generations');
    expect(requests[0]?.body).toEqual({ model: 'gpt-image-2.5-flare', prompt: 'a sword', n: 1, size: '1024x1024', quality: 'low', background: 'transparent', moderation: 'low' });
    expect(r.images[0]?.data.toString()).toBe('fake-png');
    expect(r.usage).toEqual({ inputTokens: 30, inputImageTokens: 100, outputTokens: 0, outputImageTokens: 400, images: 1 });
  });

  it('edits with the reference pictures as image[] uploads', async () => {
    const { requests, fetchFn } = mock();
    const ref = join(dir, 'ref.png');
    writeFileSync(ref, readFileSync(FIXTURE));
    const p = new OpenAiImageProvider({ name: 'openai-image', timeoutMs: 5000, env: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchFn, baseURL: 'http://mock.invalid/v1' });
    await p.edit({ prompt: 'art', model: 'gpt-image-2.5-sunburst', refs: [{ path: ref, name: 'ref.png', mediaType: 'image/png' }], quality: 'medium' });
    expect(requests[0]?.url).toBe('http://mock.invalid/v1/images/edits');
    const form = requests[0]?.body as FormData;
    expect(form.get('model')).toBe('gpt-image-2.5-sunburst');
    expect(form.get('quality')).toBe('medium');
    expect(form.has('size')).toBe(false);
    const file = (form.get('image') ?? form.getAll('image[]')[0]) as File;
    expect(file).toBeInstanceOf(Blob);
    await expect(p.edit({ prompt: 'x', model: 'm' })).rejects.toThrow(/reference picture/);
  });

  it('fails clearly without a key, and maps usage without details', async () => {
    const p = new OpenAiImageProvider({ name: 'openai-image', timeoutMs: 5000, env: {} });
    await expect(p.generate({ prompt: 'x', model: 'm' })).rejects.toThrow(/OPENAI_API_KEY/);
    expect(imageApiUsage({ input_tokens: 50, output_tokens: 272 }, 1)).toEqual({ inputTokens: 50, inputImageTokens: 0, outputTokens: 0, outputImageTokens: 272, images: 1 });
    expect(imageApiUsage({ output_tokens: 300, output_tokens_details: { text_tokens: 20, image_tokens: 280 } }, 1)).toMatchObject({ outputTokens: 20, outputImageTokens: 280 });
  });
});

/* ------------------------------------------------------------------ pipelines over HTTP */

describe('image pipelines (fake image provider)', () => {
  let app: ReturnType<typeof createStudioApp>;
  let runtime: PipelineRuntime;
  let cookie: string;

  beforeEach(() => {
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    app = createStudioApp({
      config,
      workspace: ws,
      plugins: [pipelinePlugin({ env: {}, tmpRoot: join(dir, 'tmp'), onReady: (_a, r) => (runtime = r) })],
    });
  });

  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
  const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  async function plan(prompt: string, context: Record<string, string>): Promise<Plan> {
    const res = await post('/studio/api/assistant/plan', { prompt, context });
    expect(res.status).toBe(200);
    return (await res.json()) as Plan;
  }

  async function run(p: Plan): Promise<JobInfo> {
    const started = await post('/studio/api/assistant/run', { plan: p.id });
    expect(started.status).toBe(200);
    const { id } = (await started.json()) as JobInfo;
    expect(await (await call(`/studio/api/assistant/jobs/${id}/events`)).text()).toContain('event: end');
    return (await (await call(`/studio/api/assistant/jobs/${id}`)).json()) as JobInfo;
  }

  const paid = () => runtime.registry.image('paid', runtime.config.get().providers.paid!) as unknown as FakeProvider;
  const ledger = (): LedgerEntry[] =>
    readFileSync(join(config.studioDir, LEDGER_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LedgerEntry);

  it('style reference: writes reference.png and style.yaml, records the cost, then hits the cache', async () => {
    const p = await plan('Styl talii: akwarela', { view: 'deck', deck: 'test' });
    expect(p).toMatchObject({ intent: 'style-reference', target: { deck: 'test' } });
    expect(p.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen']);
    expect(p.stages[1]).toMatchObject({ provider: 'paid', billing: 'usd' });
    expect(p.stages[1]!.estimateUsd).toBeGreaterThan(0);

    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const files = job.result!.files;
    expect(files.map((f) => f.path).sort()).toEqual(['decks/test/style/reference.png', 'decks/test/style/style.yaml']);
    const ref = files.find((f) => f.path.endsWith('.png'))!;
    expect(ref).toMatchObject({ action: 'create', binary: true, image: true });
    // 1000 image output tokens at 30 $/M plus the prompt's text tokens at 5 $/M.
    expect(ref.costUsd).toBeGreaterThan(0.03);
    expect(ref.costUsd).toBeLessThan(0.031);
    expect(job.result!.costUsd).toBeCloseTo(ref.costUsd!, 6);

    const entry = ledger().find((e) => e.stage === 'image-gen')!;
    expect(entry).toMatchObject({ provider: 'paid', model: 'fake-image', billing: 'usd', outputImageTokens: 1000, images: 1, cached: false });
    expect(entry.costUsd).toBeCloseTo(ref.costUsd!, 6);

    // The picture is served for the diff view; other paths are not.
    const pic = await call(`/studio/api/assistant/jobs/${job.id}/files/decks/test/style/reference.png`);
    expect(pic.status).toBe(200);
    expect(pic.headers.get('content-type')).toBe('image/png');
    expect((await sharp(Buffer.from(await pic.arrayBuffer())).metadata()).height).toBe(384);
    expect((await call(`/studio/api/assistant/jobs/${job.id}/files/decks/test/deck.yaml`)).status).toBe(404);

    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(200);
    const style = parse((await ws.read('decks/test/style/style.yaml')).data.toString('utf8')) as Record<string, unknown>;
    expect(style).toMatchObject({ description: 'flat test style, two colours', image: 'reference.png', model: 'fake-image', params: { size: '256x384', quality: 'medium' } });

    // Same request again: the image comes from the cache at no cost.
    const again = await run(await plan('Styl talii: akwarela', { view: 'deck', deck: 'test' }));
    expect(again.status).toBe('done');
    expect(again.result!.costUsd).toBe(0);
    expect(ledger().filter((e) => e.stage === 'image-gen').at(-1)).toMatchObject({ cached: true, costUsd: 0 });
  });

  it('art: asks for a style reference first, then writes art/<card>.png, sets the art field, sends 512x768', async () => {
    const early = await plan('Zrób ilustrację do tej karty', { view: 'deck', deck: 'test', card: 'kabel' });
    expect(early.intent).toBe('art');
    expect(early.question).toMatch(/grafiki referencyjnej stylu/);

    await ws.write('decks/test/style/reference.png', await sharp({ create: { width: 1024, height: 1536, channels: 3, background: '#468' } }).png().toBuffer());
    await ws.write('decks/test/style/style.yaml', 'description: ink and wash\n');
    const p = await plan('Zrób ilustrację do tej karty', { view: 'deck', deck: 'test', card: 'kabel' });
    expect(p.question).toBeUndefined();
    expect(p.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-edit']);

    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const paths = job.result!.files.map((f) => f.path).sort();
    expect(paths).toEqual(['decks/test/art/kabel.png', 'decks/test/deck.yaml']);
    expect(job.result!.files.find((f) => f.path === 'decks/test/art/kabel.png')).toMatchObject({ image: true, action: 'create' });
    expect(job.result!.files.find((f) => f.path === 'decks/test/deck.yaml')?.diff).toContain('+    art: art/kabel.png');

    // The edit got the style reference reduced to 512x768; the prompt carries the deck's style.
    const edit = paid().imageCalls.at(-1)!;
    expect(edit.refs).toHaveLength(1);
    const ref = await sharp(edit.refs![0]!.path).metadata();
    expect([ref.width, ref.height]).toEqual([512, 768]);
    // match-art: the demo template's art box is landscape.
    expect(edit.size).toBe('1536x1024');
    expect(edit.prompt).toMatch(/No text, letters/);

    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(200);
    const deck = parse((await ws.read('decks/test/deck.yaml')).data.toString('utf8')) as { cards: Record<string, unknown>[] };
    expect(deck.cards[0]).toMatchObject({ id: 'kabel', art: 'art/kabel.png' });
    expect((await ws.read('decks/test/deck.yaml')).data.toString('utf8')).toContain('# Talia testowa');
    expect((await sharp((await ws.read('decks/test/art/kabel.png')).data).metadata()).width).toBe(1536);
  });

  it('icons: several icons, vectorised to 24x24 currentColor SVGs with icons.yaml entries', async () => {
    const p = await plan('Zrób ikony: miecz, tarcza', { view: 'deck', deck: 'test' });
    expect(p.intent).toBe('icons');
    expect(p.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen', 'vectorize']);
    expect(p.stages[2]).toMatchObject({ provider: 'local', billing: 'free', estimateUsd: 0 });

    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const files = job.result!.files;
    expect(files.map((f) => f.path).sort()).toEqual(['icons/icons.yaml', 'icons/miecz.svg', 'icons/tarcza.svg']);
    for (const name of ['miecz', 'tarcza']) {
      const f = files.find((x) => x.path === `icons/${name}.svg`)!;
      expect(f).toMatchObject({ action: 'create', image: true });
      expect(f.costUsd).toBeGreaterThan(0);
    }
    // Transparent background, low quality, as configured.
    expect(paid().imageCalls.slice(-2).map((c) => [c.background, c.quality, c.size])).toEqual([
      ['transparent', 'low', '256x256'],
      ['transparent', 'low', '256x256'],
    ]);

    const svgRes = await call(`/studio/api/assistant/jobs/${job.id}/files/icons/miecz.svg`);
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(svgRes.headers.get('content-security-policy')).toMatch(/sandbox/);

    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(200);
    const svg = (await ws.read('icons/miecz.svg')).data.toString('utf8');
    expectIconSvg(svg);
    await sharp(Buffer.from(svg)).png().toBuffer(); // parses as SVG
    expect(parse((await ws.read('icons/icons.yaml')).data.toString('utf8'))).toEqual({ miecz: { scale: 1 }, tarcza: { scale: 1 } });

    // Names already taken get a suffix.
    const second = await run(await plan('Zrób ikony: miecz', { view: 'deck', deck: 'test' }));
    expect(second.result!.files.map((f) => f.path).sort()).toEqual(['icons/icons.yaml', 'icons/miecz-2.svg']);
  });
});
