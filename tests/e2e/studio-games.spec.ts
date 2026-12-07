/**
 * Game workspace end to end (the user's Bomb Busters flow), with the `fake` provider: the
 * real studio server on a temporary workspace with an original fixture design, the built
 * embed and studio UI, Chromium.
 *
 *   `/` redirects to the studio -> login -> game Bomb Busters, its settings: variable kolor
 *   (niebieski, żółty, czerwony) -> element Kabel (karty) from the fixture design (numer,
 *   kolor) -> element Wyposażenie (żetony; nazwa, numer, efekt) -> a Kabel card: kolor changes
 *   the preview's colour -> a Wyposażenie card with a long name widens its plate -> pasted rows
 *   -> element tabs Pola and Wygląd, old hashes -> assistant adds cards, „Zachowaj i otwórz”
 *   opens them -> the game's Galeria -> export PNG
 *
 * nginx has no server here: page.route answers every path outside /studio on the studio's
 * origin as nginx does (`/` redirects to /studio/, dist/ for the rest).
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
  const shell = process.platform === 'win32';
  execFileSync('npx', ['vite', 'build', '--mode', 'embed', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit', shell });
  execFileSync('npx', ['vite', 'build', '--mode', 'studio', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit', shell });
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

/** Answers every path outside /studio like nginx in production (docker/nginx.conf). */
async function serveSite(page: Page): Promise<void> {
  await page.route(
    (url) => url.origin === ORIGIN && !url.pathname.startsWith('/studio'),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ status: 302, headers: { Location: '/studio/' } });
      if (path === '/published/index.json') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"generated":0,"files":[]}' });
      const file = join(DIST, decodeURIComponent(path));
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
  page.on('dialog', (d) => void (d.type() === 'prompt' || d.accept()));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await serveSite(page);

  // card-forge's home is the studio; without a session it asks for the password.
  await page.goto(`${ORIGIN}/`);
  await expect(page).toHaveURL(`${ORIGIN}/studio/login`);
  await page.getByLabel('Hasło').fill(PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByRole('heading', { name: 'Gry', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Wygląd kart' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Zaawansowane' })).toBeVisible();
  await expect(page.locator('.design-list li[data-design="bb-ramka"]')).toContainText('Ramka testowa');
  // There is no public gallery any more, so no link to it.
  await expect(page.getByRole('link', { name: 'Galeria' })).toHaveCount(0);

  // „Nowy wygląd z opisu” prepares the assistant (the design generator).
  await page.getByRole('button', { name: 'Nowy wygląd z opisu' }).click();
  await expect(page.locator('aside.assistant textarea')).toHaveValue(/Zaprojektuj ramkę karty/);

  // New game: its page has breadcrumbs and the tabs Elementy, Galeria, Eksport, Ustawienia.
  const form = page.locator('form.new-item');
  await form.getByLabel('Nazwa').fill('Bomb Busters');
  await form.getByLabel('Cudza gra (prywatna)').check();
  await form.getByRole('button', { name: 'Utwórz grę' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters$/);
  await expect(page.getByRole('heading', { name: /Bomb Busters/ })).toBeVisible();
  await expect(page.locator('nav.crumb')).toHaveText('Gry › Bomb Busters');
  const gameTabs = page.locator('nav.tabs');
  await expect(gameTabs.getByRole('link')).toHaveText(['Elementy', 'Galeria', 'Eksport', 'Ustawienia']);
  await expect(gameTabs.getByRole('link', { name: 'Elementy' })).toHaveAttribute('aria-current', 'page');

  // Settings: variable kolor with three values; colours come from the names, the picker can change them.
  await gameTabs.getByRole('link', { name: 'Ustawienia' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/settings$/);
  await page.getByLabel('Nowy słownik').fill('Kolor');
  await page.getByLabel('Wartości nowego słownika').fill('Niebieski, Żółty, Czerwony');
  await page.getByRole('button', { name: 'Dodaj słownik' }).click();
  const kolor = page.locator('.variable[data-variable="kolor"]');
  await expect(kolor.locator('li[data-value="zolty"] input[type="color"]')).toHaveValue('#e6b800');
  await kolor.getByLabel('Kod koloru: Czerwony').fill('#c62828');
  await page.getByRole('button', { name: 'Zapisz grę' }).click();
  await expect(page.locator('.status')).toContainText('Zapisano grę.');
  expect(gameFile()).toMatchObject({ name: 'Bomb Busters', private: true, variables: { kolor: { label: 'Kolor', values: { niebieski: { color: '#1e5bb8' }, czerwony: { color: '#c62828' } } } } });

  // Element Kabel (kind: karty, the default): number in the title slot (grows sideways), the band zone coloured by kolor.
  await page.locator('nav.tabs').getByRole('link', { name: 'Elementy' }).click();
  await page.getByRole('link', { name: 'Nowy element', exact: true }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/new-element$/);
  await expect(page.getByRole('heading', { name: 'Nowy element' })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Karty' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.generator-links').getByRole('link', { name: 'Nowy wygląd z opisu' })).toHaveAttribute('href', '#/designs?generate=description');
  await page.getByLabel('Nazwa elementu').fill('Kabel');
  // A new element starts in the workshop („Pracownia”); this one goes straight into the base game.
  await expect(page.getByLabel('Zestaw', { exact: true })).toHaveValue('draft');
  await page.getByLabel('Zestaw', { exact: true }).selectOption('base');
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
  await expect(page.locator('.wizard-problems')).toContainText('Element pasuje do wyglądu.');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-type-wizard.png'), fullPage: true });
  await page.getByRole('button', { name: 'Zapisz i przejdź do kart' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/kabel$/);
  await expect(page.locator('nav.crumb')).toHaveText('Gry › Bomb Busters › Kabel');
  await expect(page.locator('nav.tabs').getByRole('link')).toHaveText(['Dane', 'Pola', 'Wygląd']);
  await expect(page.locator('nav.tabs').getByRole('link', { name: 'Dane' })).toHaveAttribute('aria-current', 'page');
  const kabel = (gameFile().types as Record<string, unknown>[])[0]!;
  // The base game is the default set: it is not written.
  expect(kabel).not.toHaveProperty('set');
  expect(kabel).toMatchObject({
    id: 'kabel',
    name: 'Kabel',
    kind: 'cards',
    // The slots are bindings of the style (docs/studio.md, „Wiązania miejsc”).
    designs: { podstawowy: { design: 'bb-ramka', bind: { title: 'numer' } } },
    fields: [
      { id: 'numer', label: 'Numer', kind: 'number', required: true, grow: 'x', range: [1, 12] },
      { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true },
    ],
    colorBy: { band: 'kolor' },
  });

  // A new Kabel card: picking a colour recolours the preview at once and saves.
  const preview = page.locator('.preview-pane cf-card');
  await expect(preview.locator('.cf-card')).toBeVisible();
  // New cards go to the workshop unless another set is picked (kept for the game while the studio is open).
  await expect(page.getByLabel('Nowa karta w zestawie')).toHaveValue('draft');
  await page.getByLabel('Nowa karta w zestawie').selectOption('base');
  await page.getByRole('button', { name: 'Nowa karta' }).click();
  await expect(page.locator('.sheet tbody tr')).toHaveCount(2);
  const zone = preview.locator('.cf-zone').first();
  await expect(zone).toHaveCSS('background-color', 'rgb(30, 91, 184)');
  await page.getByLabel('Kolor, wiersz 2').selectOption({ label: 'Czerwony' });
  await expect(zone).toHaveCSS('background-color', 'rgb(198, 40, 40)');
  await page.getByLabel('Numer, wiersz 2').fill('7');
  await page.getByLabel('Numer, wiersz 2').press('Tab');
  await expect(preview).toContainText('7');
  await expect(page.locator('.sheet-state')).toHaveText('Zapisano.');
  expect(deckFile('kabel').cards.some((c) => c.numer === 7 && c.kolor === 'czerwony')).toBe(true);

  // Element Wyposażenie (kind: żetony): name (grows), number, optional effect text.
  await page.locator('nav.crumb').getByRole('link', { name: 'Bomb Busters' }).click();
  await page.getByRole('link', { name: 'Nowy element', exact: true }).click();
  await page.getByRole('radio', { name: 'Żetony' }).click();
  await page.getByLabel('Nazwa elementu').fill('Wyposażenie');
  await page.getByLabel('Zestaw', { exact: true }).selectOption('base');
  await expect(page.locator('.wizard-step input[placeholder="np. kabel"]')).toHaveValue('wyposazenie');
  await page.locator('.design-pick[data-design="bb-ramka"]').click();
  await assignSlot(page, 'title', 'Nazwa');
  await editor.getByRole('radio', { name: 'poziomo' }).click();
  await assignSlot(page, 'value', 'Numer', 'number');
  await assignSlot(page, 'rules', 'Efekt');
  await expect(editor.getByLabel('Rodzaj')).toHaveValue('richtext');
  await expect(page.locator('.wizard-problems')).toContainText('Element pasuje do wyglądu.');
  await page.getByRole('button', { name: 'Zapisz i przejdź do kart' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/wyposazenie$/);
  expect((gameFile().types as { kind: string }[])[1]!.kind).toBe('tokens');
  expect((gameFile().types as { fields: unknown[] }[])[1]!.fields).toEqual([
    { id: 'nazwa', label: 'Nazwa', kind: 'text', required: true, grow: 'x' },
    { id: 'numer', label: 'Numer', kind: 'number', required: true },
    { id: 'efekt', label: 'Efekt', kind: 'richtext' },
  ]);
  expect((gameFile().types as { designs: unknown }[])[1]!.designs).toEqual({ podstawowy: { design: 'bb-ramka', bind: { title: 'nazwa', value: 'numer', rules: 'efekt' } } });

  // A Wyposażenie card with a long name: the plate behind the name widens with it.
  await page.getByRole('button', { name: 'Nowa karta' }).click();
  await expect(page.locator('.sheet tbody tr')).toHaveCount(2);
  const plate = preview.locator('[data-layer="plate"]').first();
  const name = page.getByLabel('Nazwa, wiersz 2');
  await name.fill('Klucz');
  await expect(preview).toContainText('Klucz');
  const narrow = (await plate.boundingBox())!.width;
  await name.fill('Bardzo długie nożyce saperskie');
  await expect(preview).toContainText('Bardzo długie nożyce saperskie');
  await expect.poll(async () => (await plate.boundingBox())!.width).toBeGreaterThan(narrow * 1.5);
  await page.getByLabel('Efekt, wiersz 2').fill('Przetnij **dowolny** kabel.');
  await page.getByLabel('Efekt, wiersz 2').press('Tab');
  await expect(page.locator('.sheet-state')).toHaveText('Zapisano.');
  if (process.env.CF_E2E_SHOTS) await page.screenshot({ path: join(ROOT, 'out/e2e/studio-cards.png'), fullPage: true });
  expect(deckFile('wyposazenie').cards.find((c) => c.nazwa === 'Bardzo długie nożyce saperskie')).toMatchObject({ efekt: 'Przetnij **dowolny** kabel.' });

  // Duplicate a row, then paste rows.
  await page.getByRole('button', { name: 'Duplikuj' }).nth(1).click();
  await expect(page.locator('.sheet tbody tr')).toHaveCount(3);
  await page.locator('.paste summary').click();
  await page.getByLabel('Wklej wiersze').fill('Nazwa\tNumer\tKopie\nDetektor\t5\t2\nLatarka\t6\t1\n');
  await page.getByRole('button', { name: 'Dodaj wiersze jako karty' }).click();
  await expect(page.locator('.sheet tbody tr')).toHaveCount(5);
  expect(deckFile('wyposazenie').cards.find((c) => c.nazwa === 'Detektor')).toMatchObject({ numer: 5, count: 2 });

  // The assistant works in the type: it sees the game and the type.
  const panel = page.locator('aside.assistant[data-view="cards"]');
  await expect(panel.locator('.chip', { hasText: 'Gra: bomb-busters' })).toBeVisible();
  await expect(panel.locator('.chip', { hasText: 'Typ: wyposazenie' })).toBeVisible();

  // Tab Pola: the slots of the design with their fields; tab Wygląd: the design, zones, the generator.
  await page.locator('nav.tabs').getByRole('link', { name: 'Pola' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/wyposazenie\/fields$/);
  await expect(page.locator('.slot-layer .slot.assigned')).toHaveCount(3);
  await expect(page.getByRole('radio', { name: 'Żetony' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.design-pick')).toHaveCount(0);
  await page.locator('nav.tabs').getByRole('link', { name: 'Wygląd' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/wyposazenie\/look$/);
  await expect(page.locator('.design-pick[data-design="bb-ramka"]')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByLabel('Kolor: strefa band')).toBeVisible();
  await expect(page.locator('.generator-links').getByRole('link', { name: 'Nowy wygląd ze zdjęcia' })).toHaveAttribute('href', '#/designs?generate=photo');
  await expect(page.locator('.slot-layer')).toHaveCount(0);

  // Hashes of the earlier studio open the same views under their new hashes.
  await page.goto(`${ORIGIN}/studio/#/game/bomb-busters/type/kabel/cards`);
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/kabel$/);
  await expect(page.locator('.sheet tbody tr')).toHaveCount(2);
  await page.goto(`${ORIGIN}/studio/#/game/bomb-busters/type/kabel`);
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/kabel\/fields$/);
  await expect(page.locator('.slot-layer .slot[data-slot="title"]')).toHaveText('Numer');
  await page.goto(`${ORIGIN}/studio/#/game/bomb-busters/new-type`);
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/new-element$/);
  await expect(page.getByRole('heading', { name: 'Nowy element' })).toBeVisible();

  // From the game page: „Dodaj 2 karty wyposażenia” -> „Zachowaj i otwórz karty” opens the element's cards.
  await page.locator('nav.crumb').getByRole('link', { name: 'Bomb Busters' }).click();
  await expect(page.locator('.type-card[data-type="wyposazenie"] .badge.kind')).toHaveText('Żetony');
  // Sets: both elements are in the base game; the workshop is empty.
  await expect(page.locator('.set-section')).toHaveCount(2);
  await expect(page.locator('.set-section[data-set="base"] .type-card')).toHaveCount(2);
  await expect(page.locator('.set-section[data-set="base"] h2')).toContainText('2 elementy');
  await expect(page.locator('.set-section[data-set="draft"] .type-card')).toHaveCount(0);
  const gamePanel = page.locator('aside.assistant[data-view="game"]');
  await gamePanel.getByLabel('Prośba do asystenta').fill('Dodaj 2 karty wyposażenia');
  await gamePanel.getByRole('button', { name: 'Zaplanuj' }).click();
  await expect(gamePanel.locator('.plan-card').getByRole('heading')).toContainText('Nowe karty');
  await gamePanel.getByRole('button', { name: 'Wykonaj' }).click();
  await expect(gamePanel.locator('.job').getByRole('heading', { name: 'Wynik' })).toBeVisible({ timeout: 120_000 });
  await gamePanel.getByRole('button', { name: 'Zachowaj i otwórz karty' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/element\/wyposazenie$/);
  await expect(page.locator('.sheet tbody tr')).toHaveCount(7);

  // Cost and effects are edited from a cell popover; a new art field takes a dragged picture.
  const raw = gameFile() as { variables: Record<string, unknown>; effects?: Record<string, unknown>; types: { fields: unknown[] }[] };
  raw.variables.zasob = { values: { drewno: { label: 'Drewno' } } };
  raw.effects = { dobierz: { label: 'Dobierz', text: 'Dobierz {ile}.', params: [{ id: 'ile', label: 'Ile', kind: 'number', default: 1 }] } };
  raw.types[1]!.fields.push({ id: 'koszt', label: 'Koszt', kind: 'amounts', variable: 'zasob' }, { id: 'akcje', label: 'Akcje', kind: 'effects' }, { id: 'obraz', label: 'Obraz', kind: 'art' });
  const saved = await page.evaluate(async (game) => (await fetch('/studio/api/games/bomb-busters', { method: 'PUT', headers: { 'content-type': 'application/json', 'X-CF-Studio': '1' }, body: JSON.stringify({ game }) })).status, raw);
  expect(saved).toBe(200);
  await page.reload();
  await expect(page.locator('.sheet thead th')).toHaveText(['Nazwa *', 'Numer *', 'Efekt', 'Koszt', 'Akcje', 'Obraz', 'Id', 'Kopie', 'Zestaw', '']);
  await page.getByRole('button', { name: 'Koszt, wiersz 1' }).click();
  await page.getByRole('button', { name: '+ dodaj' }).click();
  await page.getByRole('button', { name: 'Gotowe' }).click();
  await expect(page.getByRole('button', { name: 'Koszt, wiersz 1' })).toContainText('Drewno: 1');
  await page.getByRole('button', { name: 'Akcje, wiersz 1' }).click();
  await page.getByRole('button', { name: '+ dodaj efekt' }).click();
  await page.getByRole('button', { name: 'Gotowe' }).click();
  await expect(page.getByRole('button', { name: 'Akcje, wiersz 1' })).toContainText('Dobierz 1.');
  await expect(page.locator('.sheet-state')).toHaveText('Zapisano.');
  expect(deckFile('wyposazenie').cards[0]).toMatchObject({ koszt: { drewno: 1 }, akcje: [{ type: 'dobierz' }] });

  await page.getByRole('link', { name: 'Galeria' }).last().click();
  await expect(page).toHaveURL(/element\/wyposazenie\/gallery$/);
  await page.locator('.art-panel input[type="file"]').setInputFiles({ name: 'kwadrat.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(RECT('#336699')) });
  await expect(page.locator('.art-item')).toHaveCount(1);
  await page.locator('.art-item').dragTo(page.locator('.art-target').first());
  await expect(page.locator('.art-item .badge')).toHaveText('użyta');
  await expect.poll(() => deckFile('wyposazenie').cards[0]!.obraz).toMatch(/^art\/kwadrat.*\.svg$/);
  await page.getByRole('link', { name: 'Arkusz' }).click();
  await expect(page.getByLabel('Obraz, wiersz 1')).toHaveValue(/^art\/kwadrat/);

  // Galeria: every card of every element, grouped by element; a tap enlarges a card.
  await page.locator('nav.crumb').getByRole('link', { name: 'Bomb Busters' }).click();
  await page.locator('nav.tabs').getByRole('link', { name: 'Galeria' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/gallery$/);
  await expect(page.locator('.gallery-element')).toHaveCount(2);
  await expect(page.locator('.gallery-element[data-element="kabel"] .gallery-card')).toHaveCount(2);
  await expect(page.locator('.gallery-element[data-element="wyposazenie"] .gallery-card')).toHaveCount(7);
  await page.locator('.gallery-element[data-element="wyposazenie"] .gallery-card').first().click();
  const lightbox = page.locator('dialog.lightbox');
  await expect(lightbox.locator('cf-card')).toBeVisible();
  await expect(lightbox).toContainText('(3/9)');
  await lightbox.getByRole('button', { name: 'Następna →' }).click();
  await expect(lightbox).toContainText('(4/9)');
  await lightbox.getByRole('button', { name: 'Zamknij' }).click();
  await expect(lightbox).toBeHidden();

  // Export: every card of both elements as PNG.
  await page.locator('nav.tabs').getByRole('link', { name: 'Eksport' }).click();
  await expect(page).toHaveURL(/#\/game\/bomb-busters\/export$/);
  await expect(page.locator('nav.tabs').getByRole('link', { name: 'Eksport' })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: 'Renderuj PNG' }).click();
  await expect(page.locator('.png-grid img')).toHaveCount(9, { timeout: 120_000 });
  await expect(page.getByRole('status').filter({ hasText: 'Gotowe: 9 PNG' })).toBeVisible({ timeout: 120_000 });
  const widths = await page.locator('.png-grid img').evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).naturalWidth));
  expect(widths.every((w) => w >= 600)).toBe(true);
  await expect(page.locator('.png-grid a[download]').first()).toHaveAttribute('download', /^bomb-busters-.*\.png$/);

  // Styles: „Nowy styl” copying the default style's looks; the gallery re-renders in it.
  const switcher = page.locator('.style-switcher');
  await expect(switcher.getByLabel('Styl gry')).toHaveValue('podstawowy');
  await expect(switcher.getByRole('button', { name: 'Usuń styl' })).toBeDisabled();
  await page.locator('nav.tabs').getByRole('link', { name: 'Galeria' }).click();
  await expect(page.locator('.gallery-element')).toHaveCount(2);
  await switcher.getByRole('button', { name: 'Nowy styl' }).click();
  const styleDialog = page.locator('dialog.style-dialog');
  await styleDialog.getByLabel('Nazwa stylu').fill('Anime');
  await styleDialog.getByRole('button', { name: 'Utwórz styl' }).click();
  await expect(page.locator('.style-switcher').getByLabel('Styl gry')).toHaveValue('anime');
  await expect(page.locator('.gallery-element[data-element="kabel"] .gallery-card')).toHaveCount(2);
  expect(parse(readFileSync(join(WORKSPACE, 'decks/bomb-busters-kabel/deck.yaml'), 'utf8')).styles.anime).toEqual({ template: 'bomb-busters-kabel-anime', label: 'Anime' });
  // Rename (the label; the id stays).
  page.once('dialog', (d) => void d.accept('Anime 2'));
  await page.locator('.style-switcher').getByRole('button', { name: 'Zmień nazwę' }).click();
  await expect(page.getByLabel('Styl gry').locator('option[value="anime"]')).toHaveText('Anime 2');
  // A style without looks: each element offers to pick a design or open the generator.
  await page.locator('.style-switcher').getByRole('button', { name: 'Nowy styl' }).click();
  await styleDialog.getByLabel('Nazwa stylu').fill('Pusty');
  await styleDialog.getByLabel('Na start').selectOption('');
  await styleDialog.getByRole('button', { name: 'Utwórz styl' }).click();
  await expect(page.locator('.gallery-element .missing-style')).toHaveCount(2);
  await expect(page.locator('.gallery-element[data-element="kabel"] .missing-style')).toContainText('Brak wyglądu w stylu „Pusty”');
  await expect(page.locator('.gallery-element[data-element="kabel"] .missing-style').getByRole('link', { name: 'Generator wyglądu' })).toHaveAttribute(
    'href',
    '#/designs?generate=description&style=Pusty',
  );
  // Switching back re-renders the cards; deleting the empty style leaves the other two.
  await page.locator('.style-switcher').getByLabel('Styl gry').selectOption('podstawowy');
  await expect(page.locator('.gallery-element[data-element="kabel"] .gallery-card')).toHaveCount(2);
  await page.locator('.style-switcher').getByLabel('Styl gry').selectOption('pusty');
  await expect(page.locator('.gallery-element .missing-style')).toHaveCount(2);
  await page.locator('.style-switcher').getByRole('button', { name: 'Usuń styl' }).click();
  await expect(page.getByLabel('Styl gry').locator('option')).toHaveText(['Podstawowy', 'Anime 2']);
  await expect(page.locator('.style-switcher').getByLabel('Styl gry')).toHaveValue('podstawowy');

  expect(errors).toEqual([]);
});
