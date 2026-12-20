/**
 * Render session (Node): renders decks with <cf-card> in headless Chromium, for the export
 * CLI (src/export/cli.ts) and for other Node modules (e.g. a server that snaps cards).
 *
 *   const session = await openRenderSession({ libraryBase: 'http://127.0.0.1:8080/files/' });
 *   try {
 *     const { png, problems } = await session.snapCard({ deck: 'demo', card: 'kabel', mode: 'debug' });
 *     await session.exportDeck({ deck: 'demo', format: 'png' });
 *   } finally {
 *     await session.close();
 *   }
 *
 * By default a Vite dev server (with the private library, CF_PRIVATE_DIR) serves
 * src/export/page.html on 127.0.0.1; Playwright drives it through window.cfExport.
 * Playwright and Vite are imported lazily, so importing this module needs neither Chromium
 * nor a server. See docs/design.md (§8, Rendering from Node).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { modeGeometry, type RenderMode } from '../units.ts';
import {
  CROP_MARK,
  duplexBackPages,
  expandCounts,
  exportStyles,
  formatDir,
  packPages,
  pixelSize,
  printLayout,
  printPages,
  ttsSheets,
  type Paper,
} from './layout.ts';
import {
  backCell,
  BACK_PREFIX,
  exportPageUrl,
  isBackCell,
  type CellReport,
  type DeckBack,
  type DeckInfo,
  type GridSpec,
  type InlineSpec,
  type LibraryBaseInfo,
  type PrintSpec,
} from './protocol.ts';

const ROOT = resolve(import.meta.dirname, '../..');

/** Bad input (unknown card or style, colliding file names). The CLI exits with code 2. */
export class UsageError extends Error {}
/** The deck has problems (overflow, missing fields or icons) and `allowWarnings` was not set. */
export class ExportFailed extends Error {}

/** Where messages go; the default is the console. */
export interface RenderLog {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** A cookie for the browser context (Playwright's `BrowserContext.addCookies` format). */
export interface SessionCookie {
  name: string;
  value: string;
  /** Either `url`, or `domain` and `path`. */
  url?: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface RenderSessionOptions {
  /**
   * Base URL of an extra library in the published format (`<base>index.json` plus the
   * files), passed to the page as `?base=`. Relative URLs resolve against the page.
   * Bundled (repository) and private files win on path conflicts.
   */
  libraryBase?: string;
  /**
   * URL of a server that already serves the repository (`<server>src/export/page.html`),
   * e.g. a running `npm run dev`. Default: start a Vite dev server on 127.0.0.1.
   */
  server?: string;
  /** Extra HTTP headers for every request of the browser (e.g. an auth header). */
  headers?: Record<string, string>;
  /** Cookies for the browser context (e.g. the auth cookie of the server behind `libraryBase`). */
  cookies?: SessionCookie[];
  /** Default: console. */
  log?: RenderLog;
  /** How long to wait for the page to get ready, ms (default 60 000). */
  timeout?: number;
}

/** Selects what to snap: a deck on disk, or one card given in memory. */
export type SnapTarget = { deck: string; style?: string; inline?: never } | { inline: InlineSpec; deck?: never; style?: never };

export type SnapOptions = SnapTarget & {
  /** Card id, `back` or a back's file stem (`back-<key>`); omitted: a contact sheet of the deck (the card, for `inline`). */
  card?: string;
  /** Default trim. */
  mode?: RenderMode;
  /** Card width in CSS px (default 600 for a card, 300 per card on a contact sheet). */
  width?: number;
};

export interface DeckSnapOptions {
  deck: string;
  /** Style id, `all`, or omitted for the deck's default style. */
  style?: string;
  card?: string;
  mode?: RenderMode;
  width?: number;
  out?: string;
}

export interface SnapResult {
  png: Buffer;
  /** Image size, px. */
  width: number;
  height: number;
  info: DeckInfo;
  /** `<card>-<mode>.png` or `contact-<mode>.png`, the name the CLI writes. */
  fileName: string;
  reports: CellReport[];
  /** Render problems (overflowing text, missing fields, missing icons). */
  problems: string[];
  /** Deck validation problems and render warnings. */
  warnings: string[];
}

export interface ExportOptions {
  deck: string;
  format: 'png' | 'tts' | 'pdf';
  /** Style id, `all`, or omitted for the deck's default style. */
  style?: string;
  /** Output directory (default `out/<deck>`); the format's directory below it is replaced. */
  out?: string;
  /** Default 300. */
  dpi?: number;
  /** PNG only: default bleed. */
  mode?: 'trim' | 'bleed';
  /** TTS only: maximum sheet width in px (default 4096). */
  maxWidth?: number;
  /** PDF only: default A4. */
  paper?: Paper;
  /** PDF only: cells include the bleed. */
  bleed?: boolean;
  /** PDF only: every front page is followed by its back page (duplex). */
  backs?: boolean;
  /** Write files even when the deck has problems (they are logged as warnings). */
  allowWarnings?: boolean;
}

export interface ExportResult {
  /** The styles exported (null for a deck without styles). */
  styles: (string | null)[];
  /** Written directories (png, tts) or PDF files, one per style. */
  outputs: string[];
}

export interface RenderSession {
  /** The Playwright page (escape hatch; prefer the methods). */
  readonly page: Page;
  /** What `libraryBase` loaded. */
  libraryBase(): Promise<LibraryBaseInfo>;
  /** Opens a deck in a style on the page. */
  open(deck: string, style?: string): Promise<DeckInfo>;
  /** Opens one card given in memory as a virtual deck `inline-<n>` (see InlineSpec). */
  openInline(spec: InlineSpec): Promise<DeckInfo>;
  /** Renders one card (or a contact sheet) to a PNG in memory. */
  snapCard(options: SnapOptions): Promise<SnapResult>;
  /**
   * `npm run snap`: snaps a deck in one style or `all`, writes `<out>/[<style>/]snap/<fileName>`
   * (default out: `out/<deck>`) and logs the files and problems. Returns the files.
   */
  snap(options: DeckSnapOptions): Promise<string[]>;
  /** Exports a deck like `npm run export`. Throws ExportFailed on problems unless allowWarnings. */
  exportDeck(options: ExportOptions): Promise<ExportResult>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ browser session */

const LAUNCH_HINT =
  'Install it with `npx playwright install --with-deps chromium`, or use scripts/export-docker.sh (see docs/authoring.md).';

/** Starts the browser (and a Vite dev server unless `server` is given) and opens the export page. */
export async function openRenderSession(options: RenderSessionOptions = {}): Promise<RenderSession> {
  const log = options.log ?? console;
  const { chromium } = await import('@playwright/test');
  let server: ViteDevServer | undefined;
  let browser: Browser | undefined;
  try {
    let origin = options.server;
    if (origin === undefined) {
      const { createServer } = await import('vite');
      server = await createServer({
        root: ROOT,
        configFile: join(ROOT, 'vite.config.ts'),
        logLevel: 'warn',
        clearScreen: false,
        server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, ws: false, watch: null },
        optimizeDeps: { entries: ['index.html', 'src/export/page.html'] },
      });
      await server.listen();
      origin = server.resolvedUrls?.local[0];
      if (!origin) throw new Error('the Vite dev server did not report a URL');
    }
    const url = exportPageUrl(origin, options.libraryBase);
    browser = await chromium.launch().catch((err: unknown) => {
      throw new Error(`cannot start Chromium (${String(err).split('\n')[0]}).\n${LAUNCH_HINT}`);
    });
    const context = await browser.newContext({
      viewport: { width: 1024, height: 768 },
      deviceScaleFactor: 1,
      ...(options.headers ? { extraHTTPHeaders: options.headers } : {}),
    });
    if (options.cookies?.length) await context.addCookies(options.cookies);
    if (options.libraryBase) await allowLibraryBase(context, new URL(options.libraryBase, url).href, new URL(url).origin);
    const page = await context.newPage();
    page.on('pageerror', (err) => log.error(`page error: ${err.message}`));
    page.on('console', (msg) => {
      // The Vite client cannot reach its HMR websocket (disabled on purpose); ignore its complaints.
      if (msg.type() === 'error' && !/\[vite\]|WebSocket/.test(msg.text())) log.error(`page: ${msg.text()}`);
    });
    await page.goto(url);
    const timeout = options.timeout ?? 60_000;
    await page.waitForFunction(() => ['ready', 'error'].includes(document.body.dataset.cfExport ?? ''), undefined, { timeout });
    const failed = await page.evaluate(() => document.body.dataset.cfExportError);
    if (failed !== undefined) throw new Error(`export page: ${failed}`);
    return createSession(page, log, async () => {
      await browser?.close();
      await server?.close();
    });
  } catch (err) {
    await browser?.close();
    await server?.close();
    throw err;
  }
}

/**
 * Lets the page fetch the library at `base` even from another origin: requests under `base`
 * are made by Playwright (with the context's headers and cookies) and answered with CORS
 * headers for the page.
 */
async function allowLibraryBase(context: BrowserContext, base: string, pageOrigin: string): Promise<void> {
  const root = base.replace(/[?#].*$/, '').replace(/\/?$/, '/');
  if (new URL(root).origin === pageOrigin) return;
  await context.route(
    (u) => u.href.startsWith(root),
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': pageOrigin } });
    },
  );
}

function createSession(page: Page, log: RenderLog, stop: () => Promise<void>): RenderSession {
  const open = (deck: string, style?: string) => page.evaluate(([d, s]) => window.cfExport.open(d, s ?? undefined), [deck, style ?? null] as const);
  const openInline = (spec: InlineSpec) => page.evaluate((s) => window.cfExport.openInline(s), spec);
  const openTarget = (t: SnapTarget) => (t.inline ? openInline(t.inline) : open(t.deck, t.style));

  const snapCard = async (o: SnapOptions): Promise<SnapResult> => {
    const info = await openTarget(o);
    // An inline target has one card: snap it rather than a contact sheet.
    const card = o.card ?? (o.inline ? info.cards[0]?.id : undefined);
    const plan = snapPlan(info, card, o.mode ?? 'trim', o.width);
    const { png, width, height, reports } = await shoot(page, plan.spec);
    return { png, width, height, info, fileName: plan.fileName, reports, problems: problemsOf(info, reports), warnings: warningsOf(info, reports) };
  };

  /** The styles a run covers (`style`: id, `all` or the default); notes where the deck comes from. */
  const deckRun = async (deck: string, style: string | undefined, out: string): Promise<(string | null)[]> => {
    const first = await open(deck);
    let styles: (string | null)[];
    try {
      styles = exportStyles(style, first);
    } catch (err) {
      throw err instanceof RangeError ? new UsageError(err.message) : err;
    }
    if (first.origin === 'private') log.log(`deck ${first.id} comes from the private library; ${rel(out)} must not be committed or published`);
    if (first.origin === 'published') log.log(`deck ${first.id} comes from the published library; ${rel(out)} must not be committed`);
    return styles;
  };

  return {
    page,
    libraryBase: () => page.evaluate(() => window.cfExport.libraryBase()),
    open,
    openInline,
    snapCard,
    async snap(o) {
      const out = resolve(o.out ?? join('out', o.deck));
      const files: string[] = [];
      for (const style of await deckRun(o.deck, o.style, out)) {
        const result = await snapCard({ deck: o.deck, style: style ?? undefined, card: o.card, mode: o.mode, width: o.width });
        const dir = formatDir(out, result.info.style, 'snap');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, result.fileName);
        writeFileSync(file, result.png);
        for (const w of result.warnings) log.warn(`warning: ${w}`);
        for (const p of result.problems) log.warn(`problem: ${p}`);
        log.log(rel(file));
        files.push(file);
      }
      return files;
    },
    async exportDeck(o) {
      const out = resolve(o.out ?? join('out', o.deck));
      const styles = await deckRun(o.deck, o.style, out);
      const ctx: Ctx = { page, log };
      // Every style passes the preflight before anything is written.
      for (const style of styles) await preflight(ctx, await open(o.deck, style ?? undefined), o.allowWarnings ?? false);
      const dpi = o.dpi ?? 300;
      const outputs: string[] = [];
      for (const style of styles) {
        const info = await open(o.deck, style ?? undefined);
        if (o.format === 'png') outputs.push(await exportPng(ctx, info, out, dpi, o.mode ?? 'bleed'));
        else if (o.format === 'tts') outputs.push(await exportTts(ctx, info, out, dpi, o.maxWidth ?? 4096));
        else outputs.push(await exportPdf(ctx, info, out, o.paper ?? 'A4', o.bleed ?? false, o.backs ?? false));
      }
      return { styles, outputs };
    },
    close: stop,
  };
}

interface Ctx {
  page: Page;
  log: RenderLog;
}

/** Renders a grid and returns a PNG of exactly the grid's size. */
async function shoot(page: Page, spec: GridSpec): Promise<{ png: Buffer; width: number; height: number; reports: CellReport[] }> {
  const result = await page.evaluate((s) => window.cfExport.grid(s), spec);
  const viewport = page.viewportSize();
  if (!viewport || viewport.width < result.width || viewport.height < result.height) {
    await page.setViewportSize({ width: Math.max(result.width, 1024), height: Math.max(result.height, 768) });
  }
  const png = await page.screenshot({
    clip: { x: 0, y: 0, width: result.width, height: result.height },
    omitBackground: true,
    animations: 'disabled',
  });
  return { png, width: result.width, height: result.height, reports: result.reports };
}

/** Renders a grid and saves it as a PNG. */
async function shootTo(page: Page, spec: GridSpec, file: string): Promise<CellReport[]> {
  const { png, reports } = await shoot(page, spec);
  writeFileSync(file, png);
  return reports;
}

/* ------------------------------------------------------------------ reports */

/** Backs that are drawn from a definition (template or image), not the placeholder. */
const definedBacks = (info: DeckInfo): DeckBack[] => info.backs.filter((b) => b.kind !== 'placeholder');

/** Name of a cell in messages: the card id, or the back's file stem. */
function cellName(info: DeckInfo, cell: string): string {
  if (!isBackCell(cell)) return cell;
  const key = cell.slice(BACK_PREFIX.length);
  return info.backs.find((b) => b.key === key)?.name ?? 'back';
}

/** Problems that fail an export: overflowing text, missing fields, missing icons. */
export function problemsOf(info: DeckInfo, reports: CellReport[]): string[] {
  const out: string[] = [];
  for (const { cell, report } of reports) {
    if (!report) continue;
    const name = cellName(info, cell);
    for (const o of report.overflows) out.push(`${name}: text in "${o.layer}" does not fit`);
    if (report.missingFields.length) out.push(`${name}: missing fields: ${report.missingFields.join(', ')}`);
    if (report.missingIcons.length) out.push(`${name}: missing icons: ${report.missingIcons.join(', ')}`);
  }
  return out;
}

/** Deck validation problems and render warnings, without duplicates. */
export function warningsOf(info: DeckInfo, reports: CellReport[]): string[] {
  const out = new Set(info.problems);
  for (const { cell, report } of reports) {
    for (const w of report?.warnings ?? []) out.add(`${cellName(info, cell)}: ${w}`);
  }
  return [...out];
}

/** Renders every distinct card (and back) once and checks the reports. Throws unless allowed. */
async function preflight({ page, log }: Ctx, info: DeckInfo, allowWarnings: boolean): Promise<void> {
  const cells = [...info.cards.map((c) => c.id), ...definedBacks(info).map((b) => backCell(b.key))];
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
  for (const w of warningsOf(info, reports)) log.warn(`warning: ${w.startsWith('decks/') ? w : tag + w}`);
  const problems = problemsOf(info, reports);
  if (!problems.length) return;
  for (const p of problems) log.error(`${allowWarnings ? 'warning' : 'error'}: ${tag}${p}`);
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

async function exportPng({ page, log }: Ctx, info: DeckInfo, out: string, dpi: number, mode: 'trim' | 'bleed'): Promise<string> {
  const backs = definedBacks(info);
  for (const b of backs) {
    if (info.cards.some((c) => c.id === b.name)) throw new UsageError(`card id "${b.name}" collides with ${b.name}.png`);
  }
  const dir = formatDir(out, info.style, 'png');
  freshDir(dir);
  const size = pixelSize({ ...info.size, bleed: info.bleed }, mode, dpi);
  const base = { columns: 1, cellWidth: size.width, cellHeight: size.height, mode } as const;
  for (const card of info.cards) {
    const own = card.size ? pixelSize({ ...card.size, bleed: info.bleed }, mode, dpi) : size;
    await shootTo(page, { ...base, cellWidth: own.width, cellHeight: own.height, cells: [card.id] }, join(dir, `${card.id}.png`));
  }
  for (const b of backs) await shootTo(page, { ...base, cells: [backCell(b.key)] }, join(dir, `${b.name}.png`));
  const fileOf = new Map(backs.map((b) => [b.key, `${b.name}.png`]));
  writeJson(join(dir, 'manifest.json'), {
    deck: info.id,
    ...(info.style === null ? {} : { style: info.style }),
    template: info.template,
    format: 'png',
    mode,
    dpi,
    width: size.width,
    height: size.height,
    cards: info.cards.map((c) => ({ id: c.id, file: `${c.id}.png`, count: c.count, back: fileOf.get(c.back) ?? null })),
    back: backs.length === 1 ? `${backs[0]!.name}.png` : null,
    backs: backs.map((b) => ({
      file: `${b.name}.png`,
      kind: b.kind,
      source: b.spec,
      cards: info.cards.filter((c) => c.back === b.key).map((c) => c.id),
    })),
    counts: { designs: info.cards.length, total: info.cards.reduce((n, c) => n + c.count, 0) },
  });
  const backNote = backs.length === 0 ? '' : backs.length === 1 ? ' + back' : ` + ${backs.length} backs`;
  log.log(`${rel(dir)}: ${info.cards.length} cards${backNote}, ${size.width} x ${size.height} px (${mode}, ${dpi} DPI)`);
  return dir;
}

async function exportTts({ page, log }: Ctx, info: DeckInfo, out: string, dpi: number, maxWidth: number): Promise<string> {
  const dir = formatDir(out, info.style, 'tts');
  freshDir(dir);
  const geo = { ...info.size, bleed: info.bleed };
  const trim = pixelSize(geo, 'trim', dpi);
  // One set of sheets per distinct back: the hidden slot of a sheet shows its cards' back.
  const groups = info.backs
    .map((back) => ({ back, cards: expandCounts(info.cards.filter((c) => c.back === back.key)) }))
    .filter((g) => g.cards.length > 0);
  const written: { file: string; back: string; columns: number; rows: number; cards: number; ids: string[]; cardWidth: number; width: number; height: number }[] = [];
  for (const { back, cards } of groups) {
    const backFile = `${back.name}.png`;
    for (const sheet of ttsSheets(cards, { size: info.size, maxWidth, maxCardWidth: trim.width })) {
      const cells: (string | null)[] = Array<string | null>(sheet.columns * sheet.rows).fill(null);
      sheet.cards.forEach((id, j) => (cells[j] = id));
      cells[cells.length - 1] = backCell(back.key);
      const file = `sheet-${written.length + 1}.png`;
      await shootTo(
        page,
        { cells, columns: sheet.columns, cellWidth: sheet.cardWidth, cellHeight: sheet.cardHeight, mode: 'trim', square: true },
        join(dir, file),
      );
      written.push({
        file,
        back: backFile,
        columns: sheet.columns,
        rows: sheet.rows,
        cards: sheet.cards.length,
        ids: sheet.cards,
        cardWidth: sheet.cardWidth,
        width: sheet.columns * sheet.cardWidth,
        height: sheet.rows * sheet.cardHeight,
      });
    }
    const spec: GridSpec = { cells: [backCell(back.key)], columns: 1, cellWidth: trim.width, cellHeight: trim.height, mode: 'trim', square: true };
    await shootTo(page, spec, join(dir, backFile));
  }
  writeJson(join(dir, 'tts.json'), {
    deck: info.id,
    ...(info.style === null ? {} : { style: info.style }),
    back: groups.length === 1 ? `${groups[0]!.back.name}.png` : null,
    backs: groups.map((g) => `${g.back.name}.png`),
    hiddenSlot: 'last',
    sheets: written,
  });
  const total = written.reduce((n, s) => n + s.cards, 0);
  const placeholder = groups.some((g) => g.back.kind === 'placeholder') ? ' (no back defined: placeholder back)' : '';
  const backNote = groups.length > 1 ? `, ${groups.length} backs` : '';
  log.log(`${rel(dir)}: ${written.length} sheet(s), ${total} cards${backNote}, ${written[0]?.cardWidth ?? 0} px per card${placeholder}`);
  return dir;
}

async function exportPdf({ page, log }: Ctx, info: DeckInfo, out: string, paper: Paper, bleed: boolean, backs: boolean): Promise<string> {
  const dir = formatDir(out, info.style, 'pdf');
  mkdirSync(dir, { recursive: true });
  const inset = bleed ? info.bleed : 0;
  // Actual-size cards are packed by their own size and get the ruler; duplex keeps the grid.
  const packed = info.ruler && !backs;
  const odd = backs ? info.cards.find((c) => c.size) : undefined;
  if (odd) throw new UsageError(`card "${odd.id}" has its own size and cannot be printed duplex; export without --backs`);
  const layout = printLayout(info.size, paper, inset);
  const sizes = new Map(info.cards.map((c) => [c.id, c.size ?? info.size]));
  const fronts = packed
    ? packPages(expandCounts(info.cards).map((id) => ({ id, width: sizes.get(id)!.width + 2 * inset, height: sizes.get(id)!.height + 2 * inset, inset })), paper)
    : printPages(expandCounts(info.cards), layout);
  let pages = fronts;
  if (backs) {
    // Duplex: every front page is followed by its back page, mirrored for a long-edge flip.
    const backOf = new Map(info.cards.map((c) => [c.id, backCell(c.back)]));
    const backPages = duplexBackPages(fronts, layout, (id) => backOf.get(id)!);
    pages = fronts.flatMap((front, i) => [front, backPages[i]!]);
  }
  const spec: PrintSpec = { paper: layout.paper, cell: layout.cell, mode: bleed ? 'bleed' : 'trim', pages, markStroke: CROP_MARK.stroke };
  await page.evaluate((s) => window.cfExport.print(s), spec);
  const name = `${info.id}${info.style === null ? '' : `-${info.style}`}-${paper}${bleed ? '-bleed' : ''}${backs ? '-duplex' : ''}`;
  const file = join(dir, `${name}.pdf`);
  await page.pdf({ path: file, preferCSSPageSize: true, printBackground: true });
  const note = backs ? ', every front page followed by its back page (duplex, flip on the long edge)' : '';
  const perPage = packed ? 'cards packed at actual size, with a 50 mm ruler' : `${layout.columns} x ${layout.rows} cards per page`;
  log.log(`${rel(file)}: ${pages.length} page(s), ${perPage}${bleed ? ' with bleed' : ''}${note}`);
  return file;
}

/**
 * The grid and file name of a snap: one card (`card` is a card id, `back` or a back's file
 * stem) or, without `card`, a contact sheet of every card and defined back.
 */
export function snapPlan(info: DeckInfo, card: string | undefined, mode: RenderMode, width: number | undefined): { spec: GridSpec; fileName: string } {
  // A card with its own size gets its own cell; a contact sheet fits the tallest.
  const sizes = info.cards.filter((c) => !card || c.id === card).map((c) => c.size ?? info.size);
  const largest = sizes.reduce((a, b) => (b.height > a.height ? b : a), sizes[0] ?? info.size);
  const geo = modeGeometry({ ...largest, bleed: info.bleed }, mode);
  const cellWidth = Math.round(width ?? (card ? 600 : 300));
  const cellHeight = Math.round((cellWidth * geo.totalHeight) / geo.totalWidth);
  if (card) {
    const isCard = info.cards.some((c) => c.id === card);
    // `back` names the only back, or the first one of a deck with several.
    const back = isCard ? undefined : (info.backs.find((b) => b.name === card) ?? (card === 'back' ? info.backs[0] : undefined));
    if (!isCard && !back) {
      const names = [...info.cards.map((c) => c.id), ...info.backs.map((b) => b.name)];
      throw new UsageError(`deck ${info.id} has no card "${card}" (cards: ${names.join(', ')})`);
    }
    const cell = back ? backCell(back.key) : card;
    return { spec: { cells: [cell], columns: 1, cellWidth, cellHeight, mode }, fileName: `${card}-${mode}.png` };
  }
  const cells = [...info.cards.map((c) => c.id), ...definedBacks(info).map((b) => backCell(b.key))];
  const columns = Math.min(cells.length, Math.max(1, Math.floor(2400 / (cellWidth + 16))));
  return {
    spec: { cells, columns, cellWidth, cellHeight, mode, gap: 16, padding: 16, background: '#eceae4', labels: true },
    fileName: `contact-${mode}.png`,
  };
}
