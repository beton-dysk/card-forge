/**
 * studio-snap: renders a draft template from a directory (the template agent's sandbox, or
 * any library folder) with the render session of src/export/session.ts, so the agent (or a
 * person) can compare the result with the reference picture.
 *
 *   npm run studio-snap -- [--dir <library dir>] [--deck <id> | --template <id>] [--card <id>]
 *                          [--mode debug|trim|bleed] [--width <px>] [--out <dir>]
 *
 * - The directory is served on 127.0.0.1 in the published format (`index.json` + files under
 *   templates/, decks/, icons/, fonts/) and loaded as the session's `libraryBase`; repository
 *   files win on path conflicts, so drafts need their own ids.
 * - Without --deck, the first deck of the directory that uses --template (or the only deck)
 *   is taken; without --card, every card of the deck.
 * - Writes `<out>/<card>-<mode>.png` (default out: ./snap; mode: debug, which draws the slot
 *   boxes and overlays the template's `reference:` picture) and prints `problem:` lines
 *   (overflowing text, missing fields or icons) and `warning:` lines.
 *
 * In Docker: `scripts/export-docker.sh studio-snap --template demo-equipment` (the Playwright
 * image has Chromium). The studio's template-agent stage uses openDraftSnapper() directly.
 */
import { createServer, type Server } from 'node:http';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import type { RenderLog, RenderSession } from '../../src/export/session.ts';
import type { RenderMode } from '../../src/units.ts';
import { checkSandboxPath } from './sandbox.ts';

const LIBRARY_TOPS = ['templates', 'decks', 'icons', 'fonts'] as const;
const TYPES: Record<string, string> = {
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** Library files of a directory in the published index format (no hidden files, no links). */
export async function libraryIndex(dir: string): Promise<{ path: string; size: number; mtime: number }[]> {
  const out: { path: string; size: number; mtime: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(join(dir, rel))).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const childRel = `${rel}/${name}`;
      const info = await lstat(join(dir, childRel));
      if (info.isDirectory()) await walk(childRel);
      else if (info.isFile()) out.push({ path: childRel, size: info.size, mtime: info.mtimeMs });
    }
  };
  for (const top of LIBRARY_TOPS) await walk(top);
  return out;
}

/** Serves `dir` as a published-format library on 127.0.0.1 (random port). */
export async function serveLibrary(dir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const headers = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' };
      try {
        const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1));
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new Error('method');
        if (path === 'index.json') {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ generated: Math.floor(Date.now() / 1000), files: await libraryIndex(dir) }));
          return;
        }
        const checked = checkSandboxPath(path);
        if (!(LIBRARY_TOPS as readonly string[]).includes(checked.split('/')[0]!)) throw new Error('outside');
        // No links anywhere on the way.
        let abs = dir;
        for (const s of checked.split('/')) {
          abs = join(abs, s);
          if ((await lstat(abs)).isSymbolicLink()) throw new Error('link');
        }
        const ext = checked.slice(checked.lastIndexOf('.')).toLowerCase();
        res.writeHead(200, { ...headers, 'Content-Type': TYPES[ext] ?? 'application/octet-stream' });
        res.end(req.method === 'HEAD' ? undefined : await readFile(abs));
      } catch {
        res.writeHead(404, headers);
        res.end();
      }
    })();
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('library server has no port');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

export interface DraftShot {
  png: Buffer;
  /** The card ids of the deck. */
  cards: string[];
  fileName: string;
  /** Overflowing text, missing fields or icons. */
  problems: string[];
  warnings: string[];
}

export interface DraftSnapOptions {
  deck: string;
  /** Default: the first card. */
  card?: string;
  mode?: RenderMode;
  /** Card width in px (default 600). */
  width?: number;
}

/** Renders drafts of one directory; every snap sees the files as they are now. */
export interface DraftSnapper {
  snap(options: DraftSnapOptions): Promise<DraftShot>;
  close(): Promise<void>;
}

export interface DraftSnapperOptions {
  log?: RenderLog;
  /** Opens the render session (default: openRenderSession with the served directory as libraryBase). */
  openSession?: (libraryBase: string) => Promise<RenderSession>;
}

/** Waits for the export page after a (re)load. */
async function pageReady(session: RenderSession): Promise<void> {
  await session.page.waitForFunction(() => ['ready', 'error'].includes(document.body.dataset.cfExport ?? ''), undefined, { timeout: 60_000 });
  const failed = await session.page.evaluate(() => document.body.dataset.cfExportError);
  if (failed !== undefined) throw new Error(`export page: ${failed}`);
}

/**
 * A snapper for `dir`: one library server and one browser for its lifetime (start-up costs a
 * few seconds); before each snap after the first, the page reloads so the library is re-read.
 */
export async function openDraftSnapper(dir: string, opts: DraftSnapperOptions = {}): Promise<DraftSnapper> {
  const server = await serveLibrary(dir);
  let session: RenderSession;
  try {
    session = opts.openSession
      ? await opts.openSession(server.url)
      : await (await import('../../src/export/session.ts')).openRenderSession({ libraryBase: server.url, log: opts.log ?? quietLog });
  } catch (err) {
    await server.close();
    throw err;
  }
  let fresh = true;
  return {
    async snap(o) {
      if (!fresh) {
        await session.page.reload();
        await pageReady(session);
      }
      fresh = false;
      const info = await session.open(o.deck);
      const card = o.card ?? info.cards[0]?.id;
      if (!card) throw new Error(`deck ${o.deck} has no cards`);
      const shot = await session.snapCard({ deck: o.deck, card, mode: o.mode ?? 'debug', width: o.width ?? 600 });
      return { png: shot.png, cards: info.cards.map((c) => c.id), fileName: shot.fileName, problems: shot.problems, warnings: shot.warnings };
    },
    async close() {
      await session.close().catch(() => undefined);
      await server.close();
    },
  };
}

/** Browser console noise stays out of the agent's way; errors still surface through snaps. */
const quietLog: RenderLog = { log: () => {}, warn: () => {}, error: () => {} };

/** The deck of `dir` to snap: `deck`, else the first one using `template`, else the only one. */
export async function pickDeck(dir: string, deck?: string, template?: string): Promise<string> {
  if (deck) return deck;
  let names: string[] = [];
  try {
    names = (await readdir(join(dir, 'decks'))).filter((n) => !n.startsWith('.')).sort();
  } catch {
    // No decks.
  }
  const decks: { id: string; templates: string[] }[] = [];
  for (const id of names) {
    try {
      const def = parse(await readFile(join(dir, 'decks', id, 'deck.yaml'), 'utf8')) as { template?: string; styles?: Record<string, { template?: string }> } | null;
      decks.push({ id, templates: [def?.template, ...Object.values(def?.styles ?? {}).map((s) => s?.template)].filter((t): t is string => Boolean(t)) });
    } catch {
      // Not a deck.
    }
  }
  if (template) {
    const hit = decks.find((d) => d.templates.includes(template));
    if (!hit) throw new Error(`no deck in ${join(dir, 'decks')} uses template ${template}; pass --deck`);
    return hit.id;
  }
  if (decks.length === 1) return decks[0]!.id;
  throw new Error(decks.length ? `several decks (${decks.map((d) => d.id).join(', ')}); pass --deck or --template` : `no deck in ${join(dir, 'decks')}`);
}

/* ------------------------------------------------------------------ CLI */

const MODES = new Set(['debug', 'trim', 'bleed']);

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      deck: { type: 'string' },
      template: { type: 'string' },
      card: { type: 'string' },
      mode: { type: 'string', default: 'debug' },
      width: { type: 'string', default: '600' },
      out: { type: 'string', default: 'snap' },
    },
    strict: true,
  });
  const mode = values.mode!;
  if (!MODES.has(mode)) throw new Error(`--mode must be debug, trim or bleed`);
  const width = Number(values.width);
  if (!Number.isFinite(width) || width < 100 || width > 2400) throw new Error('--width must be 100..2400');
  const dir = resolve(values.dir ?? '.');
  const deck = await pickDeck(dir, values.deck, values.template);
  const out = resolve(values.out!);
  await mkdir(out, { recursive: true });
  const snapper = await openDraftSnapper(dir, { log: { log: () => {}, warn: (m) => console.error(m), error: (m) => console.error(m) } });
  try {
    const first = await snapper.snap({ deck, card: values.card, mode: mode as RenderMode, width });
    const shots = [first];
    if (!values.card) for (const card of first.cards.slice(1)) shots.push(await snapper.snap({ deck, card, mode: mode as RenderMode, width }));
    for (const shot of shots) {
      const file = join(out, shot.fileName);
      await writeFile(file, shot.png);
      for (const w of shot.warnings) console.log(`warning: ${w}`);
      for (const p of shot.problems) console.log(`problem: ${p}`);
      console.log(relative(process.cwd(), file) || file);
    }
  } finally {
    await snapper.close();
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`studio-snap: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
