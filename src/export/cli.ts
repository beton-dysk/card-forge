/**
 * Export CLI (Node): renders decks with <cf-card> in headless Chromium.
 *
 *   npm run export -- --deck <id> --format png|tts|pdf [--style <id>|all] [options]
 *   npm run snap -- --deck <id> [--style <id>|all] [--card <id>] [--mode trim|bleed|debug] [--width px]
 *
 * A Vite dev server (with the private library, CF_PRIVATE_DIR) serves src/export/page.html
 * on 127.0.0.1; Playwright drives it through window.cfExport. Output goes to out/<deck>/
 * (out/<deck>/<style>/ for a deck with styles).
 * See docs/authoring.md ("Exporting").
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Browser, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { modeGeometry, type RenderMode } from '../units.ts';
import { CROP_MARK, expandCounts, exportStyles, formatDir, PAPER, pixelSize, printLayout, printPages, ttsSheets, type Paper } from './layout.ts';
import { BACK, type CellReport, type DeckInfo, type GridSpec, type PrintSpec } from './protocol.ts';

const ROOT = resolve(import.meta.dirname, '../..');

class UsageError extends Error {}
/** The deck has problems (overflow, missing fields or icons) and --allow-warnings was not given. */
class ExportFailed extends Error {}

/* ------------------------------------------------------------------ args */

const USAGE = `usage:
  npm run export -- --deck <id> --format png|tts|pdf [--style <id>|all] [--dpi 300] [--mode trim|bleed]
                    [--max-width 4096] [--paper A4|Letter] [--bleed] [--allow-warnings] [--out dir]
  npm run snap   -- --deck <id> [--style <id>|all] [--card <id>|back] [--mode trim|bleed|debug] [--width px] [--out dir]`;

function num(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new UsageError(`--${name} must be a number between ${min} and ${max}`);
  return n;
}

function oneOf<T extends string>(value: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`--${name} must be one of ${allowed.join(', ')}`);
  return value as T;
}

/* ------------------------------------------------------------------ browser session */

interface Session {
  server: ViteDevServer;
  browser: Browser;
  page: Page;
}

async function startSession(): Promise<Session> {
  const server = await createServer({
    root: ROOT,
    configFile: join(ROOT, 'vite.config.ts'),
    logLevel: 'warn',
    clearScreen: false,
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, ws: false, watch: null },
    optimizeDeps: { entries: ['index.html', 'src/export/page.html'] },
  });
  let browser: Browser | undefined;
  try {
    await server.listen();
    const base = server.resolvedUrls?.local[0];
    if (!base) throw new Error('the Vite dev server did not report a URL');
    browser = await chromium.launch().catch((err: unknown) => {
      throw new Error(
        `cannot start Chromium (${String(err).split('\n')[0]}).\n` +
          'Install it with `npx playwright install --with-deps chromium`, or use scripts/export-docker.sh (see docs/authoring.md).',
      );
    });
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1 });
    page.on('pageerror', (err) => console.error(`page error: ${err.message}`));
    page.on('console', (msg) => {
      // The Vite client cannot reach its HMR websocket (disabled on purpose); ignore its complaints.
      if (msg.type() === 'error' && !/\[vite\]|WebSocket/.test(msg.text())) console.error(`page: ${msg.text()}`);
    });
    await page.goto(new URL('src/export/page.html', base).href);
    await page.waitForFunction(() => document.body.dataset.cfExport === 'ready', undefined, { timeout: 60_000 });
    return { server, browser, page };
  } catch (err) {
    await browser?.close();
    await server.close();
    throw err;
  }
}

async function stopSession(s: Session): Promise<void> {
  await s.browser.close();
  await s.server.close();
}

const openDeck = (page: Page, id: string, style: string | null = null) =>
  page.evaluate(([deck, s]) => window.cfExport.open(deck, s ?? undefined), [id, style] as const);

/** Renders a grid and saves it as a PNG of exactly the grid's size. */
async function shoot(page: Page, spec: GridSpec, file: string): Promise<CellReport[]> {
  const result = await page.evaluate((s) => window.cfExport.grid(s), spec);
  const viewport = page.viewportSize();
  if (!viewport || viewport.width < result.width || viewport.height < result.height) {
    await page.setViewportSize({ width: Math.max(result.width, 1024), height: Math.max(result.height, 768) });
  }
  await page.screenshot({
    path: file,
    clip: { x: 0, y: 0, width: result.width, height: result.height },
    omitBackground: true,
    animations: 'disabled',
  });
  return result.reports;
}

/* ------------------------------------------------------------------ reports */

/** Problems that fail an export: overflowing text, missing fields, missing icons. */
function problemsOf(reports: CellReport[]): string[] {
  const out: string[] = [];
  for (const { cell, report } of reports) {
    if (!report) continue;
    const name = cell === BACK ? 'back' : cell;
    for (const o of report.overflows) out.push(`${name}: text in "${o.layer}" does not fit`);
    if (report.missingFields.length) out.push(`${name}: missing fields: ${report.missingFields.join(', ')}`);
    if (report.missingIcons.length) out.push(`${name}: missing icons: ${report.missingIcons.join(', ')}`);
  }
  return out;
}

function warningsOf(info: DeckInfo, reports: CellReport[]): string[] {
  const out = new Set(info.problems);
  for (const { cell, report } of reports) {
    for (const w of report?.warnings ?? []) out.add(`${cell === BACK ? 'back' : cell}: ${w}`);
  }
  return [...out];
}

/** Renders every distinct card (and the back) once and checks the reports. Throws unless allowed. */
async function preflight(page: Page, info: DeckInfo, allowWarnings: boolean): Promise<void> {
  const cells = [...info.cards.map((c) => c.id), ...(info.back ? [BACK] : [])];
  const width = 240;
  const geo = modeGeometry({ ...info.size, bleed: info.bleed }, 'trim');
  const { reports } = await page.evaluate((s) => window.cfExport.grid(s), {
    cells,
    columns: Math.min(cells.length, 8),
    cellWidth: width,
    cellHeight: Math.round((width * geo.totalHeight) / geo.totalWidth),
    mode: 'trim',
  } satisfies GridSpec);
  // validateDeck problems already name the style; render problems get it here.
  const tag = info.style === null ? '' : `[${info.style}] `;
  for (const w of warningsOf(info, reports)) console.warn(`warning: ${w.startsWith('decks/') ? w : tag + w}`);
  const problems = problemsOf(reports);
  if (!problems.length) return;
  for (const p of problems) console.error(`${allowWarnings ? 'warning' : 'error'}: ${tag}${p}`);
  if (!allowWarnings) {
    const deck = info.style === null ? `deck ${info.id}` : `deck ${info.id} (style ${info.style})`;
    throw new ExportFailed(`${problems.length} problem(s) in ${deck}; fix them or pass --allow-warnings`);
  }
}


/* ------------------------------------------------------------------ formats */

function freshDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

function writeJson(file: string, data: unknown): void {
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

const rel = (file: string) => relative(process.cwd(), file) || '.';

async function exportPng(page: Page, info: DeckInfo, out: string, dpi: number, mode: 'trim' | 'bleed'): Promise<void> {
  if (info.back && info.cards.some((c) => c.id === 'back')) throw new UsageError('card id "back" collides with back.png');
  const dir = formatDir(out, info.style, 'png');
  freshDir(dir);
  const size = pixelSize({ ...info.size, bleed: info.bleed }, mode, dpi);
  const base = { columns: 1, cellWidth: size.width, cellHeight: size.height, mode } as const;
  for (const card of info.cards) {
    await shoot(page, { ...base, cells: [card.id] }, join(dir, `${card.id}.png`));
  }
  if (info.back) await shoot(page, { ...base, cells: [BACK] }, join(dir, 'back.png'));
  writeJson(join(dir, 'manifest.json'), {
    deck: info.id,
    ...(info.style === null ? {} : { style: info.style }),
    template: info.template,
    format: 'png',
    mode,
    dpi,
    width: size.width,
    height: size.height,
    cards: info.cards.map((c) => ({ id: c.id, file: `${c.id}.png`, count: c.count })),
    back: info.back ? 'back.png' : null,
    counts: { designs: info.cards.length, total: info.cards.reduce((n, c) => n + c.count, 0) },
  });
  console.log(`${rel(dir)}: ${info.cards.length} cards${info.back ? ' + back' : ''}, ${size.width} x ${size.height} px (${mode}, ${dpi} DPI)`);
}

async function exportTts(page: Page, info: DeckInfo, out: string, dpi: number, maxWidth: number): Promise<void> {
  const dir = formatDir(out, info.style, 'tts');
  freshDir(dir);
  const geo = { ...info.size, bleed: info.bleed };
  const trim = pixelSize(geo, 'trim', dpi);
  const sheets = ttsSheets(expandCounts(info.cards), { size: info.size, maxWidth, maxCardWidth: trim.width });
  const written = [];
  for (const [i, sheet] of sheets.entries()) {
    const cells: (string | null)[] = Array<string | null>(sheet.columns * sheet.rows).fill(null);
    sheet.cards.forEach((id, j) => (cells[j] = id));
    cells[cells.length - 1] = BACK;
    const file = `sheet-${i + 1}.png`;
    await shoot(
      page,
      { cells, columns: sheet.columns, cellWidth: sheet.cardWidth, cellHeight: sheet.cardHeight, mode: 'trim', square: true },
      join(dir, file),
    );
    written.push({
      file,
      columns: sheet.columns,
      rows: sheet.rows,
      cards: sheet.cards.length,
      ids: sheet.cards,
      width: sheet.columns * sheet.cardWidth,
      height: sheet.rows * sheet.cardHeight,
    });
  }
  await shoot(page, { cells: [BACK], columns: 1, cellWidth: trim.width, cellHeight: trim.height, mode: 'trim', square: true }, join(dir, 'back.png'));
  writeJson(join(dir, 'tts.json'), { deck: info.id, ...(info.style === null ? {} : { style: info.style }), back: 'back.png', hiddenSlot: 'last', sheets: written });
  const total = written.reduce((n, s) => n + s.cards, 0);
  console.log(`${rel(dir)}: ${written.length} sheet(s), ${total} cards, ${sheets[0]?.cardWidth ?? 0} px per card${info.back ? '' : ' (no back defined: placeholder back)'}`);
}

async function exportPdf(page: Page, info: DeckInfo, out: string, paper: Paper, bleed: boolean): Promise<void> {
  const dir = formatDir(out, info.style, 'pdf');
  mkdirSync(dir, { recursive: true });
  const layout = printLayout(info.size, paper, bleed ? info.bleed : 0);
  const pages = printPages(expandCounts(info.cards), layout);
  const spec: PrintSpec = { paper: layout.paper, cell: layout.cell, mode: bleed ? 'bleed' : 'trim', pages, markStroke: CROP_MARK.stroke };
  await page.evaluate((s) => window.cfExport.print(s), spec);
  const file = join(dir, `${info.id}${info.style === null ? '' : `-${info.style}`}-${paper}${bleed ? '-bleed' : ''}.pdf`);
  await page.pdf({ path: file, preferCSSPageSize: true, printBackground: true });
  console.log(`${rel(file)}: ${pages.length} page(s), ${layout.columns} x ${layout.rows} cards per page${bleed ? ' with bleed' : ''}`);
}

async function snap(page: Page, info: DeckInfo, out: string, card: string | undefined, mode: RenderMode, width: number | undefined): Promise<void> {
  const dir = formatDir(out, info.style, 'snap');
  mkdirSync(dir, { recursive: true });
  const geo = modeGeometry({ ...info.size, bleed: info.bleed }, mode);
  const cellWidth = Math.round(width ?? (card ? 600 : 300));
  const cellHeight = Math.round((cellWidth * geo.totalHeight) / geo.totalWidth);
  let spec: GridSpec;
  let file: string;
  if (card) {
    const cell = card === 'back' && !info.cards.some((c) => c.id === 'back') ? BACK : card;
    if (cell !== BACK && !info.cards.some((c) => c.id === cell)) {
      throw new UsageError(`deck ${info.id} has no card "${card}" (cards: ${info.cards.map((c) => c.id).join(', ')}, back)`);
    }
    spec = { cells: [cell], columns: 1, cellWidth, cellHeight, mode };
    file = join(dir, `${card}-${mode}.png`);
  } else {
    const cells = [...info.cards.map((c) => c.id), ...(info.back ? [BACK] : [])];
    const columns = Math.min(cells.length, Math.max(1, Math.floor(2400 / (cellWidth + 16))));
    spec = { cells, columns, cellWidth, cellHeight, mode, gap: 16, padding: 16, background: '#eceae4', labels: true };
    file = join(dir, `contact-${mode}.png`);
  }
  const reports = await shoot(page, spec, file);
  for (const w of warningsOf(info, reports)) console.warn(`warning: ${w}`);
  for (const p of problemsOf(reports)) console.warn(`problem: ${p}`);
  console.log(rel(file));
}

/* ------------------------------------------------------------------ main */

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'export' && command !== 'snap') throw new UsageError(USAGE);
  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      deck: { type: 'string' },
      style: { type: 'string' },
      format: { type: 'string' },
      dpi: { type: 'string' },
      mode: { type: 'string' },
      'max-width': { type: 'string' },
      paper: { type: 'string' },
      bleed: { type: 'boolean', default: false },
      'allow-warnings': { type: 'boolean', default: false },
      card: { type: 'string' },
      width: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!values.deck) throw new UsageError(`--deck is required\n${USAGE}`);
  const out = resolve(values.out ?? join('out', values.deck));

  // Validate options before starting the browser.
  let check: ((page: Page, info: DeckInfo) => Promise<void>) | null = null;
  let run: (page: Page, info: DeckInfo) => Promise<void>;
  if (command === 'snap') {
    const mode = oneOf(values.mode, 'mode', ['trim', 'bleed', 'debug'] as const, 'trim');
    const width = values.width === undefined ? undefined : num(values.width, 'width', 0, 40, 4000);
    run = (page, info) => snap(page, info, out, values.card, mode, width);
  } else {
    const format = oneOf(values.format, 'format', ['png', 'tts', 'pdf'] as const, 'png');
    if (values.format === undefined) throw new UsageError(`--format is required\n${USAGE}`);
    const dpi = num(values.dpi, 'dpi', 300, 50, 1200);
    const allow = values['allow-warnings'];
    const exporter =
      format === 'png'
        ? (() => {
            const mode = oneOf(values.mode, 'mode', ['trim', 'bleed'] as const, 'bleed');
            return (page: Page, info: DeckInfo) => exportPng(page, info, out, dpi, mode);
          })()
        : format === 'tts'
          ? (() => {
              const maxWidth = num(values['max-width'], 'max-width', 4096, 64, 16384);
              return (page: Page, info: DeckInfo) => exportTts(page, info, out, dpi, maxWidth);
            })()
          : (() => {
              const paper = oneOf(values.paper, 'paper', Object.keys(PAPER) as Paper[], 'A4');
              return (page: Page, info: DeckInfo) => exportPdf(page, info, out, paper, values.bleed);
            })();
    check = (page, info) => preflight(page, info, allow);
    run = exporter;
  }

  const session = await startSession();
  try {
    const { page } = session;
    const first = await openDeck(page, values.deck);
    let styles: (string | null)[];
    try {
      styles = exportStyles(values.style, first);
    } catch (err) {
      throw err instanceof RangeError ? new UsageError(err.message) : err;
    }
    if (first.origin === 'private') console.log(`deck ${first.id} comes from the private library; ${rel(out)} must not be committed or published`);
    // Every style passes the preflight before anything is written.
    if (check) {
      for (const style of styles) await check(page, await openDeck(page, values.deck, style));
    }
    for (const style of styles) await run(page, await openDeck(page, values.deck, style));
  } finally {
    await stopSession(session);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(err.message);
      process.exit(2);
    }
    if (err instanceof ExportFailed) console.error(`export failed: ${err.message}`);
    else if (err instanceof Error && !process.env.CF_DEBUG) {
      // Errors thrown in the page (e.g. invalid YAML) arrive as "page.evaluate: <error>\n    at ...".
      const message = err.message
        .replace(/^page\.\w+: /, '')
        .split('\n')
        .filter((line) => !/^\s+at /.test(line))
        .join('\n');
      console.error(`${message}\n(set CF_DEBUG=1 for the stack trace)`);
    } else console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  },
);
