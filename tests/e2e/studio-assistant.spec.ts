/**
 * Studio assistant end to end, with the `fake` provider (no network, no cost): the real
 * server on a temporary workspace whose pipeline.yaml switches the router and stages to
 * `fake`, the built UI, Chromium.
 *
 *   assistant panel: question -> plan (intent, stages, estimate) -> run (SSE progress)
 *   -> diff + preview -> „Zachowaj” -> deck.yaml on disk -> „Cofnij”
 *
 *   a design from a photo: the pause after the read („Rozumiem to tak”, wireframe) -> „Dalej”
 *   -> big preview, slots by role, colour zones -> „Zachowaj i otwórz wygląd” -> the template
 *   view -> „Użyj w grze” -> the studio home with the design chosen
 *
 *   a photo of many cards in a new style (the 7 Wonders case): the pause says so, „Popraw”
 *   asks again, „Dalej” draws a fresh frame; the saved design has no photo reference
 *
 * Run with `scripts/export-docker.sh test:e2e tests/e2e/studio-assistant.spec.ts`.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.CF_E2E_ASSISTANT_PORT ?? 5197);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'e2e-asystent';
const DATA = join(ROOT, 'out/e2e/studio-ai-data');
const WORKSPACE = join(DATA, 'studio');
const DECK_FILE = join(WORKSPACE, 'decks/e2e-ai/deck.yaml');

const DECK = `# Talia do testu asystenta
name: Talia AI
template: demo-equipment
lang: pl
defaults:
  type: Wyposażenie
  kind: gear
cards:
  - id: kabel
    name: Kabel
    text: Zyskaj :bolt:.
`;

const PIPELINE = `# e2e: everything on the fake provider
router: { provider: fake, model: fake-router, effort: low, fallback: null }
intents:
  edit-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
  add-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
  template-from-reference:
    stages:
      - { stage: card-read, provider: fake, model: fake-model, params: { maxIcons: 2 } }
      - { stage: image-edit, provider: fake, model: fake-image, modes: [rebuild] }
      - { stage: image-gen, provider: fake, model: fake-image, modes: [rebuild], params: { size: 1024x1024, quality: low, background: transparent } }
      - { stage: vectorize, provider: local, model: vtracer, modes: [rebuild] }
      - { stage: zones, provider: local, model: sharp, modes: [rebuild] }
      - { stage: template-build, provider: local, model: code }
      - { stage: quality-gate, provider: fake, model: fake-model, modes: [rebuild] }
`;

let server: ChildProcess | undefined;
let serverLog = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(dirname(DECK_FILE), { recursive: true });
  writeFileSync(DECK_FILE, DECK);
  writeFileSync(join(WORKSPACE, 'pipeline.yaml'), PIPELINE);
  execFileSync('npx', ['vite', 'build', '--mode', 'studio', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'studio/server/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      STUDIO_PASSWORD: PASSWORD,
      STUDIO_SESSION_SECRET: 'e2e-assistant-secret-0123456789abcdef',
      COOKIE_SECURE: '0',
      CF_STUDIO_DIR: WORKSPACE,
      STUDIO_HOST: '127.0.0.1',
      STUDIO_PORT: String(PORT),
      // Never reach a real model from a test, whatever the config says.
      CLAUDE_CODE_OAUTH_TOKEN: '',
      OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', (d: Buffer) => (serverLog += d.toString()));
  server.stderr?.on('data', (d: Buffer) => (serverLog += d.toString()));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${ORIGIN}/studio/api/session`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline || server.exitCode !== null) throw new Error(`studio server did not start:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 200));
  }
});

test.afterAll(() => {
  server?.kill('SIGTERM');
});

test('assistant: plan -> run -> diff -> accept with the fake provider', async ({ page }) => {
  test.setTimeout(180_000);
  page.on('dialog', (d) => void d.accept());
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await expect(page.locator('.spend')).toContainText('Wydatki AI');
  // No claude-plan provider in use: no Claude plan meter.
  await expect(page.locator('.spend')).not.toContainText('plan Claude');

  await page.goto(`${ORIGIN}/studio/#/deck/e2e-ai`);
  await expect(page.getByRole('heading', { name: 'Talia AI' })).toBeVisible();
  const panel = page.locator('aside.assistant[data-view="deck"]');
  await expect(panel.getByRole('heading', { name: 'Asystent' })).toBeVisible();
  await expect(panel.locator('.chip', { hasText: 'Talia: e2e-ai' })).toBeVisible();
  await expect(panel.locator('.chip', { hasText: 'Karta: kabel' })).toBeVisible();

  // An unclear request gets a question instead of a plan.
  const prompt = panel.getByLabel('Prośba do asystenta');
  await prompt.fill('??');
  await panel.getByRole('button', { name: 'Zaplanuj' }).click();
  await expect(panel.locator('.question')).toContainText('Asystent pyta');

  // Plan: intent, stage, provider/model and the estimate.
  await prompt.fill('Dodaj 2 karty pułapek');
  await panel.getByRole('button', { name: 'Zaplanuj' }).click();
  const plan = panel.locator('.plan-card');
  await expect(plan.getByRole('heading')).toContainText('Nowe karty · talia e2e-ai');
  await expect(plan.locator('.stages')).toContainText('Edycja talii — fake / fake-model · bez kosztów');
  await expect(plan.locator('.estimate')).toContainText('Szacunek: 0,00 $ z budżetu');

  // Run: progress, then the diff (and a preview when the render session works).
  await plan.getByRole('button', { name: 'Wykonaj' }).click();
  const job = panel.locator('.job');
  await expect(job.getByRole('heading', { name: 'Wynik' })).toBeVisible({ timeout: 120_000 });
  await expect(job).toContainText('Dodano 2 karty.');
  await expect(job.locator('.progress')).toContainText('fake / fake-model: bez kosztów');
  await expect(job.locator('pre.diff .add', { hasText: '- id: nowa-1' })).toBeVisible();
  await expect(job.locator('pre.diff .add', { hasText: 'name: Nowa karta 2' })).toBeVisible();
  // Previews of the new cards from the server's render session.
  await expect(job.locator('.previews img')).toHaveCount(2);
  await expect(job.locator('.previews figcaption')).toHaveText(['nowa-1', 'nowa-2']);
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-assistant.png'), fullPage: true });
  // Nothing is written before „Zachowaj”.
  expect(readFileSync(DECK_FILE, 'utf8')).toBe(DECK);

  await job.getByRole('button', { name: 'Zachowaj' }).click();
  await expect(panel).toContainText('Zachowano: decks/e2e-ai/deck.yaml');
  const saved = readFileSync(DECK_FILE, 'utf8');
  expect(saved).toContain('# Talia do testu asystenta');
  expect((parse(saved) as { cards: { id: string }[] }).cards.map((c) => c.id)).toEqual(['kabel', 'nowa-1', 'nowa-2']);
  // The editor reloaded with the new cards.
  await expect(page.locator('.sheet tr[data-card="nowa-2"]')).toBeVisible();

  // „Cofnij ostatnią zmianę” takes the assistant's change back.
  await page.getByRole('button', { name: 'Cofnij ostatnią zmianę' }).click();
  await expect(page.locator('.status')).toContainText('Cofnięto zmianę: decks/e2e-ai/deck.yaml');
  expect(readFileSync(DECK_FILE, 'utf8')).toBe(DECK);
  expect(errors).toEqual([]);
});

test('assistant: reject leaves the workspace unchanged', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await page.goto(`${ORIGIN}/studio/#/deck/e2e-ai`);
  const panel = page.locator('aside.assistant[data-view="deck"]');
  await panel.getByLabel('Prośba do asystenta').fill('Popraw nazwę tej karty');
  await panel.getByRole('button', { name: 'Zaplanuj' }).click();
  await expect(panel.locator('.plan-card').getByRole('heading')).toContainText('Zmiana kart');
  await panel.getByRole('button', { name: 'Wykonaj' }).click();
  await expect(panel.locator('pre.diff .add', { hasText: 'name: Kabel (poprawione)' })).toBeVisible({ timeout: 120_000 });
  await panel.getByRole('button', { name: 'Odrzuć' }).click();
  await expect(panel).toContainText('Odrzucono wynik');
  expect(readFileSync(DECK_FILE, 'utf8')).toBe(DECK);
});

test('assistant: a design from a photo shows its preview, slots and zones, and opens after „Zachowaj”', async ({ page }) => {
  test.setTimeout(180_000);
  page.on('dialog', (d) => void d.accept());
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  const panel = page.locator('aside.assistant[data-view="home"]');

  // A card photo with a band in the accent colour of the fake read.
  const photo = await sharp(
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="630" height="880"><rect width="630" height="880" fill="#e8dcc0"/><rect y="350" width="630" height="180" fill="#7a3b2e"/></svg>'),
  )
    .png()
    .toBuffer();
  await panel.getByLabel('Załącz obraz').setInputFiles({ name: 'karta.png', mimeType: 'image/png', buffer: photo });
  await expect(panel.locator('.attachments')).toContainText('karta');
  await panel.getByLabel('Prośba do asystenta').fill('zrób szablon z tej karty 63x88');
  await panel.getByRole('button', { name: 'Zaplanuj' }).click();
  const plan = panel.locator('.plan-card');
  await expect(plan.getByRole('heading')).toContainText('Wygląd karty ze zdjęcia');
  await expect(plan.locator('.stages')).toContainText('Strefy koloru — local / sharp · bez kosztów');
  await expect(plan.locator('.stages')).toContainText('Kontrola jakości — fake / fake-model');
  await plan.getByRole('button', { name: 'Wykonaj' }).click();

  // The job pauses after the read: what was understood, the wireframe, then „Dalej”.
  const confirm = panel.locator('.confirm-card');
  await expect(confirm.getByRole('heading', { name: 'Sprawdź, zanim narysuję' })).toBeVisible({ timeout: 120_000 });
  await expect(confirm.locator('.understanding')).toContainText('Rozumiem to tak');
  await expect(confirm.locator('.facts')).toContainText('przerysowana ze zdjęcia');
  await confirm.getByRole('button', { name: 'Dalej' }).click();

  const job = panel.locator('.job');
  await expect(job.getByRole('heading', { name: 'Nowy wygląd: Karta testowa' })).toBeVisible({ timeout: 120_000 });
  // The big preview of the card, the overlays (debug, zones, another colour).
  await expect(job.locator('.design-preview img')).toBeVisible();
  await expect(job.locator('.design-overlays figcaption')).toContainText(['Nakładka debug: wzor', 'Strefy koloru', 'W innym kolorze']);
  // Slots by role, and the zone.
  await expect(job.locator('.design-slots')).toContainText('title');
  await expect(job.locator('.design-slots')).toContainText('tytuł');
  await expect(job.locator('.design-slots')).toContainText('tekst zasad');
  await expect(job.locator('.design-zones')).toContainText('accent #7a3b2e');
  await expect(job).toContainText('Koszt: 0,00 $');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-design.png'), fullPage: true });

  // „Zachowaj i otwórz wygląd”: the files are saved and the design opens.
  await job.getByRole('button', { name: 'Zachowaj i otwórz wygląd' }).click();
  await expect(page).toHaveURL(/#\/template\/karta-testowa$/);
  expect(parse(readFileSync(join(WORKSPACE, 'templates/karta-testowa/template.yaml'), 'utf8')).vars.accent).toBe('#7a3b2e');
  const templatePanel = page.locator('aside.assistant[data-view="template"]');
  await expect(templatePanel).toContainText('Zachowano wygląd „Karta testowa”');
  await templatePanel.getByRole('link', { name: 'Użyj w grze' }).click();
  await expect(page).toHaveURL(/#\/\?design=karta-testowa$/);
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await expect(page.locator('.design-banner')).toContainText('Wybrany wygląd: karta-testowa');
  // No game yet: create one, then the banner offers a new element with this design picked.
  await page.locator('form.new-item').getByLabel('Nazwa').fill('Gra testowa');
  await page.locator('form.new-item').getByRole('button', { name: 'Utwórz grę' }).click();
  await expect(page).toHaveURL(/#\/game\/gra-testowa$/);
  // The earlier hash of this link still works (rewritten to `#/?design=`).
  await page.goto(`${ORIGIN}/studio/#/games?design=karta-testowa`);
  await expect(page).toHaveURL(/#\/\?design=karta-testowa$/);
  await page.locator('.design-banner').getByRole('link', { name: 'Gra testowa: nowy element' }).click();
  await expect(page).toHaveURL(/#\/game\/gra-testowa\/new-element\?design=karta-testowa$/);
  await expect(page.locator('.design-pick[data-design="karta-testowa"]')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.slot-layer .slot').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('assistant: a photo of many cards in a new style is confirmed first (wireframe, Popraw), then drawn as a fresh frame', async ({ page }) => {
  test.setTimeout(180_000);
  page.on('dialog', (d) => void d.accept());
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  const panel = page.locator('aside.assistant[data-view="home"]');

  // Stands in for the marketing photo of many cards on a table.
  const photo = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#6b4a2f"/><rect x="80" y="60" width="200" height="300" fill="#b03a2e" transform="rotate(-12 180 210)"/><rect x="380" y="120" width="200" height="300" fill="#2e7d32" transform="rotate(8 480 270)"/></svg>',
    ),
  )
    .png()
    .toBuffer();
  await panel.getByLabel('Załącz obraz').setInputFiles({ name: 'cuda.png', mimeType: 'image/png', buffer: photo });
  await expect(panel.locator('.attachments')).toContainText('cuda');
  await panel.getByLabel('Prośba do asystenta').fill('Gra to 7 cudow swiata. Chce design blizszy temu pod wzgledem ukladu karty. Szata graficzna moze byc w stylu anime. 65x100');
  await panel.getByRole('button', { name: 'Zaplanuj' }).click();
  await panel.locator('.plan-card').getByRole('button', { name: 'Wykonaj' }).click();

  const confirm = panel.locator('.confirm-card');
  await expect(confirm.getByRole('heading', { name: 'Sprawdź, zanim narysuję' })).toBeVisible({ timeout: 120_000 });
  await expect(confirm.locator('.understanding')).toContainText('Rozumiem to tak: chcesz układ kart z 7 Cudów Świata');
  await expect(confirm.locator('.facts')).toContainText('zdjęcie wielu kart');
  await expect(confirm.locator('.facts')).toContainText('narysowana od nowa');
  await expect(confirm.locator('.facts')).toContainText('65×100 mm');
  await expect(confirm.locator('.wireframe img')).toBeVisible();
  expect(await confirm.locator('.wireframe img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(confirm.locator('.estimate')).toContainText('Dalej kosztuje ok.');

  // „Popraw”: the read runs again with the correction and asks again.
  await confirm.getByLabel('Poprawka').fill('Kolumna kosztu ma być po prawej stronie.');
  await confirm.getByRole('button', { name: 'Popraw' }).click();
  await expect(panel.locator('.confirm-card')).toContainText('zostało 2', { timeout: 60_000 });
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-design-confirm.png'), fullPage: true });

  await panel.locator('.confirm-card').getByRole('button', { name: 'Dalej' }).click();
  const job = panel.locator('.job');
  await expect(job.getByRole('heading', { name: 'Nowy wygląd: Karta cudu' })).toBeVisible({ timeout: 120_000 });
  await expect(job.locator('.understanding')).toContainText('Rozumiem to tak');
  await expect(job.locator('.quality')).toHaveCount(0);
  await expect(job.locator('.design-zones')).toContainText('kolor');
  await job.getByRole('button', { name: 'Zachowaj i otwórz wygląd' }).click();
  await expect(page).toHaveURL(/#\/template\/karta-cudu$/);
  const saved = parse(readFileSync(join(WORKSPACE, 'templates/karta-cudu/template.yaml'), 'utf8')) as { size: unknown; reference?: unknown };
  expect(saved.size).toEqual({ width: 65, height: 100 });
  // A fresh frame: the photo of someone else's cards is not part of the design.
  expect(saved.reference).toBeUndefined();
  expect(errors).toEqual([]);
});
