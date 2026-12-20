/**
 * The studio HTTP app (Hono), served under /studio. See docs/studio.md.
 *
 * Without a session only these answer: the login page (/studio/login), the UI's static
 * assets (/studio/assets/), GET /studio/api/session and POST /studio/api/login. Everything
 * else needs the signed session cookie. Mutating API requests also need the header
 * `X-CF-Studio: 1` (a cross-site form cannot set it; the cookie is SameSite=Strict as well).
 *
 * Extension point: `plugins` get the authenticated API router (mounted at /studio/api) and
 * the shared context, so later features (the AI pipeline) add routes without touching this
 * file.
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { clientAddress, COOKIE_NAME, COOKIE_PATH, LoginRateLimiter, passwordMatches, signSession, verifySession } from './auth.ts';
import type { StudioConfig } from './config.ts';
import { scanLibrary } from '../../src/node/library.ts';
import { gameRoutes } from './games-api.ts';
import { BOMBA_ID, BOMBA_STARTER } from './bomba-starter.ts';
import { Games } from './games.ts';
import { checkDir, checkPath, extensionOf, resolvePath, StudioError } from './paths.ts';
import { publishDeck } from './publish.ts';
import { captureTrack, launchBrowser, poolBrowser } from './track-capture.ts';
import { TRACKS_ID, tracksStarter, type TracksOptions } from './tracks-starter.ts';
import type { RenderPool } from './render.ts';
import type { Workspace, WorkspaceFile } from './workspace.ts';

export interface StudioContext {
  config: StudioConfig;
  workspace: Workspace;
  /** Games and card types (games/, derived templates, type decks); createStudioApp always sets it. */
  games?: Games;
  /** Lazy Chromium render session (absent in tests). */
  render?: RenderPool;
  /** Current time, ms (tests override it). */
  now: () => number;
}

/** Adds routes to the authenticated API router (/studio/api). */
export type StudioPlugin = (api: Hono, ctx: StudioContext) => void;

export interface StudioAppOptions extends Omit<StudioContext, 'now' | 'games'> {
  now?: () => number;
  limiter?: LoginRateLimiter;
  plugins?: StudioPlugin[];
  /** Remote address of a request (default: from @hono/node-server's bindings). */
  remoteAddress?: (c: Context) => string | undefined;
  /** Set when the workspace cannot be used (e.g. not writable): workspace routes answer 503. */
  workspaceError?: string;
  /** How flight track pictures are drawn (default: the track generator in headless Chromium). */
  captureTrack?: TracksOptions['capture'];
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const contentType = (path: string) => CONTENT_TYPES[extensionOf(path)] ?? 'application/octet-stream';

/** CSP of the UI page: only own scripts; inline styles are used by the card renderer. */
const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Headers for user files: never executed, never cached by shared caches. */
const FILE_HEADERS = {
  'Content-Security-Policy': 'sandbox',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'private, no-cache',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function bytes(data: Uint8Array, type: string, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(data), { headers: { 'Content-Type': type, ...headers } });
}

/** Lists the files of the published folder in the index format (read-only view). */
async function publishedIndex(ctx: StudioContext): Promise<{ generated: number; files: WorkspaceFile[] }> {
  const dir = ctx.config.publishedDir;
  const files: WorkspaceFile[] = [];
  if (dir) {
    for (const f of scanLibrary(dir, 'published')) {
      const info = await lstat(f.file).catch(() => null);
      if (info?.isFile()) files.push({ path: f.path, size: info.size, mtime: Math.floor(info.mtimeMs / 1000) });
    }
  }
  return { generated: Math.floor(ctx.now() / 1000), files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** Reads a file of the published folder through the same path rules as the workspace. */
async function publishedFile(ctx: StudioContext, rel: string): Promise<{ data: Buffer; path: string }> {
  const dir = ctx.config.publishedDir;
  if (!dir) throw new StudioError(404, 'Publikowanie jest wyłączone.');
  // The published library has the gallery's layout (fonts/ too, never uploads/).
  const checked = checkPath(rel, ['templates', 'decks', 'icons', 'fonts', 'games']);
  const { abs } = await resolvePath(dir, checked);
  return { data: await readFile(abs), path: checked.path };
}

function errorResponse(err: unknown): Response {
  if (err instanceof StudioError) return json(err.status, { error: err.message, details: err.details });
  if (err instanceof SyntaxError) return json(400, { error: 'Niepoprawne dane żądania.' });
  console.error('studio: request failed', err);
  return json(500, { error: 'Błąd serwera; szczegóły w logach.' });
}

/** The path after a route prefix, URL-decoded (`/studio/files/a%20b.png` -> `a b.png`). */
function restOf(c: Context, prefix: string): string {
  const path = new URL(c.req.url).pathname;
  const rest = path.slice(path.indexOf(prefix) + prefix.length);
  try {
    return decodeURIComponent(rest);
  } catch {
    throw new StudioError(400, 'Niepoprawne kodowanie ścieżki.');
  }
}

/** A safe file name for an upload: ASCII slug of the stem plus the lowercase extension. */
export function uploadName(original: string): string {
  const ext = extensionOf(original);
  const stem = original
    .slice(0, original.length - ext.length)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${stem || 'plik'}${ext}`;
}

export function createStudioApp(options: StudioAppOptions): Hono {
  const now = options.now ?? Date.now;
  const browser = options.render ? poolBrowser(options.render) : launchBrowser;
  const capture: TracksOptions['capture'] = options.captureTrack ?? ((set) => captureTrack(set, { browser, cacheDir: join(options.config.studioDir, '.track-cache') }));
  const starters = { [BOMBA_ID]: BOMBA_STARTER, [TRACKS_ID]: tracksStarter({ capture }) };
  const games = new Games({ workspace: options.workspace, repoRoot: options.config.repoRoot, publishedDir: options.config.publishedDir, now, starters });
  const ctx: StudioContext = { config: options.config, workspace: options.workspace, games, render: options.render, now };
  const { config, workspace } = ctx;
  const limiter = options.limiter ?? new LoginRateLimiter();
  const remote =
    options.remoteAddress ??
    ((c: Context) => (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress);

  const app = new Hono();
  const authed = (c: Context) => verifySession(getCookie(c, COOKIE_NAME), config.sessionSecret, ctx.now());

  app.onError((err) => errorResponse(err));

  // Common headers.
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    c.header('X-Frame-Options', 'DENY');
  });

  /* ------------------------------------------------------------ public routes */

  const uiPage = async () => {
    try {
      const html = await readFile(join(config.uiDir, 'studio/ui/index.html'));
      return bytes(html, CONTENT_TYPES['.html']!, { 'Content-Security-Policy': UI_CSP, 'Cache-Control': 'no-cache' });
    } catch {
      return new Response('Studio UI is not built (npm run build:studio).', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    }
  };

  app.get('/studio/login', () => uiPage());
  const home = async (c: Context): Promise<Response> => (authed(c) ? uiPage() : c.redirect('/studio/login', 302));
  app.get('/studio', home);
  app.get('/studio/', home);

  app.get('/studio/assets/*', async (c) => {
    const rel = restOf(c, '/studio/assets/');
    if (!rel || rel.split('/').some((s) => !s || s === '..' || s.startsWith('.')) || rel.includes('\\')) return c.notFound();
    try {
      const data = await readFile(join(config.uiDir, 'assets', rel));
      return bytes(data, contentType(rel), { 'Cache-Control': 'public, max-age=31536000, immutable' });
    } catch {
      return c.notFound();
    }
  });

  app.get('/studio/api/session', (c) =>
    json(200, {
      authenticated: authed(c),
      loginEnabled: config.password !== null,
      message: config.password === null ? 'Logowanie jest wyłączone: na serwerze nie ustawiono STUDIO_PASSWORD.' : undefined,
    }),
  );

  // Mutating API requests must carry the studio header (CSRF defence in depth).
  app.use('/studio/api/*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('x-cf-studio') !== '1') {
      return json(403, { error: 'Brak nagłówka X-CF-Studio.' });
    }
    await next();
  });

  const tooLarge = () => json(413, { error: 'Za duże żądanie.' });
  app.post('/studio/api/login', bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }), async (c) => {
    if (config.password === null) return json(503, { error: 'Logowanie jest wyłączone: na serwerze nie ustawiono STUDIO_PASSWORD.' });
    const client = clientAddress(c.req.header('x-forwarded-for'), remote(c), c.req.header('cf-connecting-ip'));
    const now = ctx.now();
    const wait = limiter.retryAfter(client, now);
    if (wait > 0) {
      return new Response(JSON.stringify({ error: `Za dużo nieudanych prób. Spróbuj ponownie za ${Math.ceil(wait / 60)} min.` }), {
        status: 429,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(wait) },
      });
    }
    const body = (await c.req.json().catch(() => ({}))) as { password?: unknown };
    const password = typeof body.password === 'string' ? body.password.slice(0, 1024) : '';
    if (!password || !passwordMatches(password, config.password)) {
      limiter.fail(client, now);
      return json(401, { error: 'Nieprawidłowe hasło.' });
    }
    limiter.succeed(client);
    setCookie(c, COOKIE_NAME, signSession(config.sessionSecret, now, config.sessionTtlMs), {
      path: COOKIE_PATH,
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'Strict',
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
    // c.json keeps the Set-Cookie header set on the context.
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true });
  });

  app.post('/studio/api/logout', (c) => {
    deleteCookie(c, COOKIE_NAME, { path: COOKIE_PATH, secure: config.cookieSecure, httpOnly: true, sameSite: 'Strict' });
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true });
  });

  /* ------------------------------------------------------------ session required */

  app.use('/studio/*', async (c, next) => {
    if (!authed(c)) return json(401, { error: 'Wymagane logowanie.' });
    await next();
  });

  if (options.workspaceError) {
    const message = `Przestrzeń robocza jest niedostępna (${options.workspaceError}). Katalog musi należeć do 1000:100; zobacz docs/studio.md.`;
    app.use('/studio/files/*', () => Promise.resolve(json(503, { error: message })));
    app.use('/studio/api/*', () => Promise.resolve(json(503, { error: message })));
  }

  // Workspace files in the published format: <base>index.json plus the files (loadPublished).
  app.get('/studio/files/index.json', async () => json(200, await workspace.index()));
  app.get('/studio/files/*', async (c) => {
    const { data, checked } = await workspace.read(restOf(c, '/studio/files/'));
    return bytes(data, contentType(checked.path), FILE_HEADERS);
  });

  // Read-only view of the published library (same format), so the UI does not depend on the gallery.
  app.get('/studio/published/index.json', async () => json(200, await publishedIndex(ctx)));
  app.get('/studio/published/*', async (c) => {
    const { data, path } = await publishedFile(ctx, restOf(c, '/studio/published/'));
    return bytes(data, contentType(path), FILE_HEADERS);
  });

  const api = new Hono();

  /** A design or game changed: rebuild the card types built from it (best effort). */
  const refreshGames = (path: string) =>
    games.refreshAfter(path).catch((err: unknown) => console.warn(`studio: card types not rebuilt after ${path}: ${String(err)}`));

  api.get('/files', async (c) => {
    const dir = c.req.query('dir');
    const files = await workspace.list(dir ? [checkDir(dir)] : undefined);
    return json(200, { files });
  });

  // Bodies are capped while streaming (also without Content-Length); the workspace then
  // applies the per-kind limit (text files are smaller).
  const uploadLimit = bodyLimit({ maxSize: config.maxUploadBytes + 64 * 1024, onError: () => json(413, { error: 'Plik jest za duży.' }) });

  api.put('/files/*', uploadLimit, async (c) => {
    const path = restOf(c, '/studio/api/files/');
    const checked = checkPath(path);
    const data = Buffer.from(await c.req.arrayBuffer());
    const result = await workspace.write(checked.path, data);
    await refreshGames(result.path);
    return json(200, result);
  });

  api.delete('/files/*', async (c) => {
    const result = await workspace.remove(restOf(c, '/studio/api/files/'));
    await refreshGames(result.path);
    return json(200, result);
  });

  // Multipart upload: `file` plus `dir` (e.g. uploads or decks/<id>/art); never overwrites.
  api.post('/upload', uploadLimit, async (c) => {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get('file');
    const dir = form?.get('dir');
    if (!form || !(file instanceof File) || typeof dir !== 'string') throw new StudioError(400, 'Brak pliku albo katalogu.');
    const base = checkDir(dir);
    const name = uploadName(file.name);
    const dot = name.lastIndexOf('.');
    let path = `${base}/${name}`;
    for (let n = 2; await workspace.has(path); n++) path = `${base}/${name.slice(0, dot)}-${n}${name.slice(dot)}`;
    checkPath(path);
    const result = await workspace.write(path, Buffer.from(await file.arrayBuffer()));
    return json(200, result);
  });

  api.get('/history', async () => json(200, { changes: await workspace.history() }));
  api.post('/undo', async () => {
    const undone = await workspace.undo();
    // A group (e.g. a game import) restored several files: refresh the games of each.
    if (undone) for (const path of new Set(undone.paths)) await refreshGames(path);
    return undone ? json(200, { undone }) : json(409, { error: 'Nie ma nic do cofnięcia.' });
  });

  api.post('/publish', bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }), async (c) => {
    if (!config.publishedDir) throw new StudioError(503, 'Publikowanie jest wyłączone: nie ustawiono CF_PUBLISHED_DIR.');
    const body = (await c.req.json().catch(() => ({}))) as { deck?: unknown };
    if (typeof body.deck !== 'string') throw new StudioError(400, 'Podaj talię.');
    const result = await publishDeck({ workspace, publishedDir: config.publishedDir, repoRoot: config.repoRoot, deck: body.deck });
    return json(200, result);
  });

  // Server-side render (Chromium starts on first use, closes after 5 min idle).
  api.post('/render/snap', bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }), async (c) => {
    if (!ctx.render) throw new StudioError(503, 'Renderowanie po stronie serwera jest niedostępne.');
    const body = (await c.req.json().catch(() => ({}))) as { deck?: unknown; card?: unknown; style?: unknown; mode?: unknown; width?: unknown };
    if (typeof body.deck !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(body.deck)) throw new StudioError(400, 'Podaj talię.');
    const mode = body.mode === 'debug' || body.mode === 'bleed' ? body.mode : 'trim';
    const width = typeof body.width === 'number' && body.width >= 40 && body.width <= 2000 ? body.width : undefined;
    // The render page reads the workspace once: reload it when files changed since (new cards, edits).
    const state = JSON.stringify((await workspace.index()).files.map((f) => [f.path, f.mtime, f.size]));
    const result = await ctx.render.useFresh(state, (s) =>
      s.snapCard({
        deck: body.deck as string,
        style: typeof body.style === 'string' ? body.style : undefined,
        card: typeof body.card === 'string' ? body.card : undefined,
        mode,
        width,
      }),
    );
    return bytes(result.png, 'image/png', { 'Cache-Control': 'no-store', 'X-CF-Problems': String(result.problems.length) });
  });

  gameRoutes(api, games);

  for (const plugin of options.plugins ?? []) plugin(api, ctx);

  // Spend counter fallback when the AI pipeline plugin is not installed (its route wins).
  api.get('/spend', () => json(200, { enabled: false, spentUsd: 0, limitUsd: 2, planUsd: 0, note: 'Asystent AI nie jest włączony.' }));

  app.route('/studio/api', api);
  app.all('/studio/*', () => json(404, { error: 'Nie ma takiej strony.' }));
  return app;
}
