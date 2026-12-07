/**
 * Studio end to end: the real server (node --experimental-strip-types studio/server/main.ts)
 * on a temporary workspace and published folder, the built UI, Chromium.
 *
 *   login -> new deck from demo-equipment -> edit a text field -> preview changes -> save
 *   -> file on disk -> publish -> deck appears in the published index
 *
 * Run with `scripts/export-docker.sh test:e2e` (or `npm run test:e2e` where Chromium works).
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.CF_E2E_STUDIO_PORT ?? 5196);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'e2e-hasło';
const DATA = join(ROOT, 'out/e2e/studio-data');
const WORKSPACE = join(DATA, 'studio');
const PUBLISHED = join(DATA, 'public');

let server: ChildProcess | undefined;
let serverLog = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(PUBLISHED, { recursive: true });
  execFileSync('npx', ['vite', 'build', '--mode', 'studio', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'studio/server/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      STUDIO_PASSWORD: PASSWORD,
      STUDIO_SESSION_SECRET: 'e2e-session-secret-0123456789abcdef',
      COOKIE_SECURE: '0',
      CF_STUDIO_DIR: WORKSPACE,
      CF_PUBLISHED_DIR: PUBLISHED,
      STUDIO_HOST: '127.0.0.1',
      STUDIO_PORT: String(PORT),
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

test('login, new deck, edit with live preview, save, publish', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Without a session the studio redirects to the login page; a wrong password is refused.
  await page.goto(`${ORIGIN}/studio/`);
  await expect(page).toHaveURL(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill('zle-haslo');
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.locator('.login .error')).toHaveText('Nieprawidłowe hasło.');
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  // Home: games, decks and designs.
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await page.locator('header.top').getByRole('link', { name: 'Talie' }).click();
  await expect(page.getByRole('heading', { name: 'Talie studia' })).toBeVisible();
  await expect(page.locator('aside.assistant[data-view="decks"]')).toBeVisible();

  // New deck from the bundled demo template.
  const form = page.locator('form.new-item');
  await expect(form.getByLabel('Szablon')).toHaveValue('demo-equipment');
  await form.getByLabel('Id').fill('e2e-talia');
  await form.getByLabel('Nazwa').fill('Talia E2E');
  await form.getByRole('button', { name: 'Utwórz talię' }).click();
  await expect(page).toHaveURL(/#\/deck\/e2e-talia$/);
  await expect(page.getByRole('heading', { name: 'Talia E2E' })).toBeVisible();

  // The sheet: a cell edit updates the preview and saves; rows are duplicated and deleted.
  const deckFile = join(WORKSPACE, 'decks/e2e-talia/deck.yaml');
  const names = () => (parse(readFileSync(deckFile, 'utf8')) as { cards: { name: string }[] }).cards.map((c) => c.name);
  const cell = page.locator('.sheet tbody tr').first().locator('[data-column="name"] input');
  await cell.fill('Z arkusza');
  await expect(page.locator('.preview cf-card')).toContainText('Z arkusza');
  await cell.press('Tab');
  await expect.poll(names).toEqual(['Z arkusza']);
  await page.getByRole('button', { name: 'Duplikuj' }).click();
  await expect.poll(names).toEqual(['Z arkusza', 'Z arkusza']);
  await page.getByRole('button', { name: 'Dodaj kartę' }).click();
  await expect.poll(names).toEqual(['Z arkusza', 'Z arkusza', 'Nowa karta']);
  await page.getByRole('button', { name: 'Usuń' }).last().click();
  await page.getByRole('button', { name: 'Usuń' }).last().click();
  await expect.poll(names).toEqual(['Z arkusza']);
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-sheet.png'), fullPage: true });
  await page.locator('.editor-head').getByRole('link', { name: 'Formularz' }).click();

  // Edit a text field: the preview follows every keystroke.
  const preview = page.locator('.preview cf-card');
  await expect(preview).toContainText('Z arkusza');
  const name = page.locator('.field[data-field="name"] input');
  await name.fill('');
  await expect(page.locator('.field[data-field="name"] .field-errors')).toHaveText('Wymagane pole jest puste.');
  await name.pressSequentially('Smok testowy');
  await expect(preview).toContainText('Smok testowy');
  await expect(page.locator('.field[data-field="name"] .field-errors')).toHaveText('');
  await page.locator('.field[data-field="text"] textarea').fill('Zadaj obrażenia ');
  await page.locator('.field[data-field="text"] .icon-picker button', { hasText: 'bolt' }).click();
  await expect(page.locator('.field[data-field="text"] textarea')).toHaveValue('Zadaj obrażenia :bolt:');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-deck.png'), fullPage: true });

  // Save: the file on disk keeps the comment and has the new values.
  await page.getByRole('button', { name: 'Zapisz' }).click();
  await expect(page.locator('.status')).toContainText('Zapisano decks/e2e-talia/deck.yaml');
  const file = join(WORKSPACE, 'decks/e2e-talia/deck.yaml');
  const saved = readFileSync(file, 'utf8');
  expect(saved).toContain('# Talia utworzona w studiu');
  expect(parse(saved)).toMatchObject({ name: 'Talia E2E', template: 'demo-equipment', cards: [{ id: 'karta-1', name: 'Smok testowy', text: 'Zadaj obrażenia :bolt:' }] });

  // Publish: the deck lands in the published folder and its index.
  await page.getByRole('button', { name: 'Publikuj' }).click();
  await expect(page.locator('.status')).toContainText('Opublikowano talię e2e-talia');
  expect(existsSync(join(PUBLISHED, 'decks/e2e-talia/deck.yaml'))).toBe(true);
  const index = (await (await page.request.get(`${ORIGIN}/studio/published/index.json`)).json()) as { files: { path: string }[] };
  expect(index.files.map((f) => f.path)).toContain('decks/e2e-talia/deck.yaml');

  // Back on the list the deck has the "published" badge.
  await page.locator('header.top').getByRole('link', { name: 'Talie' }).click();
  await expect(page.locator('.decks li', { hasText: 'Talia E2E' })).toContainText('opublikowana');
  expect(errors).toEqual([]);
});

test('template editor: copy a template, live validation, debug preview, undo', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await page.locator('header.top').getByRole('link', { name: 'Szablony' }).click();
  await expect(page.getByRole('heading', { name: 'Szablony studia' })).toBeVisible();
  const form = page.locator('form.new-item');
  await form.getByLabel('Id').fill('e2e-ramka');
  await form.getByLabel('Kopiuj z').selectOption('demo-equipment');
  await form.getByRole('button', { name: 'Utwórz szablon' }).click();
  await expect(page).toHaveURL(/#\/template\/e2e-ramka$/);
  expect(existsSync(join(WORKSPACE, 'templates/e2e-ramka/frame.svg'))).toBe(true);

  // Valid template: debug preview with the reference slider.
  await expect(page.locator('.deck-errors')).toContainText('Szablon jest poprawny.');
  await expect(page.locator('.preview cf-card .cf-card')).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Wzorzec' })).toBeVisible();
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-template.png'), fullPage: true });

  // A schema error shows up live.
  const area = page.locator('textarea.yaml-editor');
  const original = await area.inputValue();
  await area.fill(original.replace('bleed: 3', 'bleed: -1'));
  await expect(page.locator('.deck-errors')).toContainText('bleed');
  await area.fill(original.replace('name: Demo equipment', 'name: Ramka E2E'));
  await expect(page.locator('.deck-errors')).toContainText('Szablon jest poprawny.');
  await page.getByRole('button', { name: 'Zapisz' }).click();
  await expect(page.locator('.status')).toContainText('Zapisano templates/e2e-ramka/template.yaml');
  expect(readFileSync(join(WORKSPACE, 'templates/e2e-ramka/template.yaml'), 'utf8')).toContain('name: Ramka E2E');

  // Undo the last change restores the copied file.
  await page.getByRole('button', { name: 'Cofnij ostatnią zmianę' }).click();
  await expect(page.locator('.status')).toContainText('Cofnięto zmianę: templates/e2e-ramka/template.yaml');
  expect(readFileSync(join(WORKSPACE, 'templates/e2e-ramka/template.yaml'), 'utf8')).toContain('name: Demo equipment');
});

test('the studio refuses requests without a session', async ({ request }) => {
  for (const path of ['/studio/files/index.json', '/studio/api/files', '/studio/published/index.json']) {
    expect((await request.get(`${ORIGIN}${path}`)).status(), path).toBe(401);
  }
});
