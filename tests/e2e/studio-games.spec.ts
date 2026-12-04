/**
 * Game workspace end to end (the user's Bomb Busters flow), with the `fake` provider: the
 * real studio server on a temporary workspace with an original fixture design, the built
 * gallery and studio UI, Chromium.
 *
 *   gallery „Studio” link -> login -> game Bomb Busters with variable kolor (niebieski, żółty,
 *   czerwony) -> type Kabel from the fixture design (numer, kolor) -> type Wyposażenie (nazwa,
 *   numer, efekt) -> a Kabel card: kolor changes the preview's colour -> a Wyposażenie card
 *   with a long name widens its plate -> table view -> assistant adds cards, „Zachowaj i
 *   otwórz” opens them -> export PNG
 *
 * The gallery has no server of its own here: page.route serves dist/ on the studio's origin,
 * so the „Studio” link and the session cookie behave as in production.
 *
 * Run with `scripts/export-docker.sh test:e2e tests/e2e/studio-games.spec.ts`.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.CF_E2E_GAMES_PORT ?? 5198);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'e2e-gry';
const DATA = join(ROOT, 'out/e2e/studio-games-data');
const WORKSPACE = join(DATA, 'studio');
const PUBLISHED = join(DATA, 'public');
const DIST = join(ROOT, 'dist');

/** An original fixture design: a grey frame with a recolourable band, a name plate, three text slots. */
const DESIGN = `# Wygląd testowy e2e (oryginalny)
name: Ramka testowa
size: { width: 63, height: 88 }
bleed: 3
fonts:
  - { family: Oswald, weight: 600 }
  - { family: Source Sans 3, weight: 400 }
styles:
  title: { font: Oswald, weight: 600, size: 10, color: "#1b1f24" }
  body: { font: Source Sans 3, weight: 400, size: 8, color: "#1b1f24" }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], fit: fill, zones: [{ mask: masks/band.svg, color: "#777777" }] }
  - { id: plate, type: image, src: plate.svg, box: [22, 5, 19, 9], fit: fill }
  - { id: title, type: text, field: title, style: title, box: [23, 6, 17, 7], align: center, valign: middle, maxLines: 1 }
  - { id: value, type: text, field: value, style: title, box: [4, 5, 7, 8], align: center, valign: middle }
  - { id: rules, type: richtext, field: rules, style: body, box: [7, 52, 49, 24], when: rules }
`;
const RECT = (fill: string, h = 10) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" preserveAspectRatio="none"><rect width="10" height="${h}" fill="${fill}"/></svg>`;

const PIPELINE = `# e2e: everything on the fake provider
router: { provider: fake, model: fake-router, effort: low, fallback: null }
intents:
  edit-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
  add-cards: { stages: [{ stage: deck-edit, provider: fake, model: fake-model }] }
`;

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png' };

let server: ChildProcess | undefined;
let serverLog = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(300_000);
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(join(WORKSPACE, 'templates/bb-ramka/masks'), { recursive: true });
  mkdirSync(PUBLISHED, { recursive: true });
  writeFileSync(join(WORKSPACE, 'templates/bb-ramka/template.yaml'), DESIGN);
  writeFileSync(join(WORKSPACE, 'templates/bb-ramka/frame.svg'), RECT('#d9d4c7'));
  writeFileSync(join(WORKSPACE, 'templates/bb-ramka/plate.svg'), RECT('#ffffff'));
  writeFileSync(join(WORKSPACE, 'templates/bb-ramka/masks/band.svg'), RECT('#000', 3));
  writeFileSync(join(WORKSPACE, 'pipeline.yaml'), PIPELINE);
  execFileSync('npx', ['vite', 'build', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
  execFileSync('npx', ['vite', 'build', '--mode', 'studio', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
  server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'studio/server/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      STUDIO_PASSWORD: PASSWORD,
      STUDIO_SESSION_SECRET: 'e2e-games-secret-0123456789abcdef',
      COOKIE_SECURE: '0',
      CF_STUDIO_DIR: WORKSPACE,
      CF_PUBLISHED_DIR: PUBLISHED,
      STUDIO_HOST: '127.0.0.1',
      STUDIO_PORT: String(PORT),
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

test.afterEach(({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`studio server log (tail):\n${serverLog.slice(-4000)}`);
});

/** Serves the built gallery (dist/) for every path outside /studio, like nginx in production. */
async function serveGallery(page: Page): Promise<void> {
  await page.route(
    (url) => url.origin === ORIGIN && !url.pathname.startsWith('/studio'),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/published/index.json') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"generated":0,"files":[]}' });
      const file = join(DIST, path === '/' ? 'index.html' : decodeURIComponent(path));
      if (!file.startsWith(DIST) || !existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
      return route.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) });
    },
  );
}

const gameFile = () => parse(readFileSync(join(WORKSPACE, 'games/bomb-busters/game.yaml'), 'utf8')) as Record<string, unknown>;
const deckFile = (type: string) => parse(readFileSync(join(WORKSPACE, `decks/bomb-busters-${type}/deck.yaml`), 'utf8')) as { cards: Record<string, unknown>[] };

async function assignSlot(page: Page, slot: string, label: string, kind?: string): Promise<void> {
  await page.locator(`.slot-layer .slot[data-slot="${slot}"]`).click();
  const editor = page.locator('.slot-editor');
  await editor.getByRole('button', { name: 'Przypisz nowe pole' }).click();
  await editor.getByLabel('Etykieta').fill(label);
  if (kind) await editor.getByLabel('Rodzaj').selectOption(kind);
}

test('Bomb Busters: game, card types from a design, cards with live preview, export', async ({ page }) => {
  test.setTimeout(300_000);
  page.on('dialog', (d) => void d.accept());
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await serveGallery(page);

  // The gallery links to the studio; without a session the studio asks for the password.
  await page.goto(`${ORIGIN}/`);
  await expect(page.getByRole('heading', { name: 'Talie' })).toBeVisible();
  await page.getByRole('link', { name: 'Studio' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Studio kart' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Wygląd kart' })).toBeVisible();
  await expect(page.locator('.design-list li[data-design="bb-ramka"]')).toContainText('Ramka testowa');
  // The studio header keeps the way back to the gallery.
  await expect(page.locator('header.top').getByRole('link', { name: 'Galeria' })).toBeVisible();

  // „Nowy wygląd z opisu” prepares the assistant.
  await page.getByRole('button', { name: 'Nowy wygląd z opisu' }).click();
  await expect(page.locator('aside.assistant textarea')).toHaveValue(/Zaprojektuj ramkę karty/);

  // New game.
  const form = page.locator('form.new-item');
  await form.getByLabel('Nazwa').fill('Bomb Busters');
  await form.getByLabel('Cudza gra (prywatna)').check();
  await form.getByRole('button', { name: 'Utwórz grę' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters$/);
  await expect(page.getByRole('heading', { name: /Bomb Busters/ })).toBeVisible();

  // Variable kolor with three values; colours come from the names, the picker can change them.
  await page.getByLabel('Nowa zmienna').fill('Kolor');
  await page.getByLabel('Wartości nowej zmiennej').fill('Niebieski, Żółty, Czerwony');
  await page.getByRole('button', { name: 'Dodaj zmienną' }).click();
  const kolor = page.locator('.variable[data-variable="kolor"]');
  await expect(kolor.locator('li[data-value="zolty"] input[type="color"]')).toHaveValue('#e6b800');
  await kolor.getByLabel('Kod koloru: Czerwony').fill('#c62828');
  await page.getByRole('button', { name: 'Zapisz grę' }).click();
  await expect(page.locator('.status')).toContainText('Zapisano grę.');
  expect(gameFile()).toMatchObject({ name: 'Bomb Busters', private: true, variables: { kolor: { label: 'Kolor', values: { niebieski: { color: '#1e5bb8' }, czerwony: { color: '#c62828' } } } } });

  // Type Kabel: number in the title slot (grows sideways), the band zone coloured by kolor.
  await page.getByRole('link', { name: 'Nowy typ karty' }).click();
  await expect(page.getByRole('heading', { name: 'Nowy typ karty' })).toBeVisible();
  await page.getByLabel('Nazwa typu').fill('Kabel');
  await page.locator('.design-pick[data-design="bb-ramka"]').click();
  await expect(page.locator('.slot-layer .slot')).toHaveCount(3);
  await assignSlot(page, 'title', 'Numer', 'number');
  const editor = page.locator('.slot-editor');
  await editor.getByLabel('Zakres od').fill('1');
  await editor.getByLabel('Zakres od').press('Tab');
  await editor.getByLabel('Zakres do').fill('12');
  await editor.getByLabel('Zakres do').press('Tab');
  await editor.getByRole('radio', { name: 'poziomo' }).click();
  await page.getByLabel('Kolor: strefa band').selectOption('kolor');
  await expect(page.locator('.slot-layer .slot[data-slot="title"]')).toHaveText('Numer');
  await expect(page.locator('.wizard-problems')).toContainText('Typ pasuje do wyglądu.');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-type-wizard.png'), fullPage: true });
  await page.getByRole('button', { name: 'Zapisz i przejdź do kart' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/type\/kabel\/cards$/);
  const kabel = (gameFile().types as Record<string, unknown>[])[0]!;
  expect(kabel).toMatchObject({
    id: 'kabel',
    name: 'Kabel',
    design: 'bb-ramka',
    fields: [
      { id: 'numer', label: 'Numer', kind: 'number', slot: 'title', required: true, grow: 'x', range: [1, 12] },
      { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true },
    ],
    colorBy: { band: 'kolor' },
  });

  // A new Kabel card: picking a colour recolours the preview at once and saves.
  const preview = page.locator('.preview-pane cf-card');
  await expect(preview.locator('.cf-card')).toBeVisible();
  await page.getByRole('button', { name: 'Nowa karta' }).click();
  await expect(page.locator('.thumbs li')).toHaveCount(2);
  const zone = preview.locator('.cf-zone').first();
  await expect(zone).toHaveCSS('background-color', 'rgb(30, 91, 184)');
  await page.locator('.field[data-field="kolor"]').getByRole('radio', { name: 'Czerwony' }).click();
  await expect(zone).toHaveCSS('background-color', 'rgb(198, 40, 40)');
  await page.locator('.field[data-field="numer"] input').fill('7');
  await expect(preview).toContainText('7');
  await expect(page.locator('.save-state')).toHaveText('Zapisano.');
  expect(deckFile('kabel').cards.some((c) => c.numer === 7 && c.kolor === 'czerwony')).toBe(true);

  // Type Wyposażenie: name (grows), number, optional effect text.
  await page.getByRole('link', { name: '← Bomb Busters' }).click();
  await page.getByRole('link', { name: 'Nowy typ karty' }).click();
  await page.getByLabel('Nazwa typu').fill('Wyposażenie');
  await expect(page.locator('.wizard-step input[placeholder="np. kabel"]')).toHaveValue('wyposazenie');
  await page.locator('.design-pick[data-design="bb-ramka"]').click();
  await assignSlot(page, 'title', 'Nazwa');
  await editor.getByRole('radio', { name: 'poziomo' }).click();
  await assignSlot(page, 'value', 'Numer', 'number');
  await assignSlot(page, 'rules', 'Efekt');
  await expect(editor.getByLabel('Rodzaj')).toHaveValue('richtext');
  await expect(page.locator('.wizard-problems')).toContainText('Typ pasuje do wyglądu.');
  await page.getByRole('button', { name: 'Zapisz i przejdź do kart' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/type\/wyposazenie\/cards$/);
  expect((gameFile().types as { fields: unknown[] }[])[1]!.fields).toEqual([
    { id: 'nazwa', label: 'Nazwa', kind: 'text', slot: 'title', required: true, grow: 'x' },
    { id: 'numer', label: 'Numer', kind: 'number', slot: 'value', required: true },
    { id: 'efekt', label: 'Efekt', kind: 'richtext', slot: 'rules' },
  ]);

  // A Wyposażenie card with a long name: the plate behind the name widens with it.
  await page.getByRole('button', { name: 'Nowa karta' }).click();
  await expect(page.locator('.thumbs li')).toHaveCount(2);
  const plate = preview.locator('[data-layer="plate"]').first();
  const name = page.locator('.field[data-field="nazwa"] input');
  await name.fill('Klucz');
  await expect(preview).toContainText('Klucz');
  const narrow = (await plate.boundingBox())!.width;
  await name.fill('Bardzo długie nożyce saperskie');
  await expect(preview).toContainText('Bardzo długie nożyce saperskie');
  await expect.poll(async () => (await plate.boundingBox())!.width).toBeGreaterThan(narrow * 1.5);
  await page.locator('.field[data-field="efekt"] textarea').fill('Przetnij **dowolny** kabel.');
  await expect(page.locator('.save-state')).toHaveText('Zapisano.');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-cards.png'), fullPage: true });
  expect(deckFile('wyposazenie').cards.find((c) => c.nazwa === 'Bardzo długie nożyce saperskie')).toMatchObject({ efekt: 'Przetnij **dowolny** kabel.' });

  // Duplicate, then the table: inline editing and pasting rows.
  await page.getByRole('button', { name: 'Duplikuj' }).click();
  await expect(page.locator('.thumbs li')).toHaveCount(3);
  await page.getByRole('button', { name: 'Tabela' }).click();
  await expect(page.locator('.cards-table tbody tr')).toHaveCount(3);
  await page.locator('.paste summary').click();
  await page.getByLabel('Wklej wiersze').fill('Nazwa\tNumer\tKopie\nDetektor\t5\t2\nLatarka\t6\t1\n');
  await page.getByRole('button', { name: 'Dodaj wiersze jako karty' }).click();
  await expect(page.locator('.cards-table tbody tr')).toHaveCount(5);
  expect(deckFile('wyposazenie').cards.find((c) => c.nazwa === 'Detektor')).toMatchObject({ numer: 5, count: 2 });
  await page.getByRole('button', { name: 'Formularz' }).click();

  // The assistant works in the type: it sees the game and the type.
  const panel = page.locator('aside.assistant[data-view="cards"]');
  await expect(panel.locator('.chip', { hasText: 'Gra: bomb-busters' })).toBeVisible();
  await expect(panel.locator('.chip', { hasText: 'Typ: wyposazenie' })).toBeVisible();

  // From the game page: „Dodaj 2 karty wyposażenia” -> „Zachowaj i otwórz karty” opens the type's cards.
  await page.getByRole('link', { name: '← Bomb Busters' }).click();
  const gamePanel = page.locator('aside.assistant[data-view="game"]');
  await gamePanel.getByLabel('Prośba do asystenta').fill('Dodaj 2 karty wyposażenia');
  await gamePanel.getByRole('button', { name: 'Zaplanuj' }).click();
  await expect(gamePanel.locator('.plan-card').getByRole('heading')).toContainText('Nowe karty');
  await gamePanel.getByRole('button', { name: 'Wykonaj' }).click();
  await expect(gamePanel.locator('.job').getByRole('heading', { name: 'Wynik' })).toBeVisible({ timeout: 120_000 });
  await gamePanel.getByRole('button', { name: 'Zachowaj i otwórz karty' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/type\/wyposazenie\/cards$/);
  await expect(page.locator('.thumbs li')).toHaveCount(7);

  // Export: every card of both types as PNG.
  await page.goto(`${ORIGIN}/studio/#/game/bomb-busters/export`);
  await expect(page.getByRole('heading', { name: 'Eksport: Bomb Busters' })).toBeVisible();
  await page.getByRole('button', { name: 'Renderuj PNG' }).click();
  await expect(page.locator('.png-grid img')).toHaveCount(9, { timeout: 120_000 });
  await expect(page.getByRole('status').filter({ hasText: 'Gotowe: 9 PNG' })).toBeVisible({ timeout: 120_000 });
  const widths = await page.locator('.png-grid img').evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).naturalWidth));
  expect(widths.every((w) => w >= 600)).toBe(true);
  await expect(page.locator('.png-grid a[download]').first()).toHaveAttribute('download', /^bomb-busters-.*\.png$/);

  // The gallery's studio link is in the header of every page.
  expect(errors).toEqual([]);
});
