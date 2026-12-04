import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStudioApp, uploadName } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { checkPath, StudioError } from '../studio/server/paths.ts';
import { HISTORY_DIR, Workspace } from '../studio/server/workspace.ts';
import { parsePublishedIndex } from '../src/library.ts';

const LIMITS = { maxTextBytes: 1024, maxUploadBytes: 4096 };

const status = (fn: () => unknown): number | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof StudioError ? err.status : -1;
  }
};

describe('path guard', () => {
  it('accepts library and upload paths', () => {
    expect(checkPath('decks/moja-talia/deck.yaml')).toMatchObject({ path: 'decks/moja-talia/deck.yaml', top: 'decks', kind: 'text' });
    expect(checkPath('decks/moja/art/smok (1).png').kind).toBe('image');
    expect(checkPath('uploads/zdjęcie karty.jpg').top).toBe('uploads');
    expect(checkPath('templates/x/fonts/a.woff2').kind).toBe('font');
  });

  it('rejects traversal, absolute paths and odd segments', () => {
    for (const bad of [
      '../etc/passwd',
      'decks/../../x.yaml',
      'decks/./x.yaml',
      'decks//x.yaml',
      '/etc/passwd.yaml',
      'C:/x/deck.yaml',
      'decks\\x\\deck.yaml',
      'decks/x/.hidden.yaml',
      '.history/x/previous.yaml',
      'decks/x/deck.yaml\u0000.png',
      'deck.yaml',
      'other/x.yaml',
      '',
    ]) {
      expect(status(() => checkPath(bad)), bad).toBe(400);
    }
  });

  it('rejects disallowed extensions', () => {
    for (const bad of ['decks/x/run.sh', 'decks/x/page.html', 'decks/x/deck', 'templates/x/a.js', 'uploads/notes.yaml', 'uploads/a.txt']) {
      expect(status(() => checkPath(bad)), bad).toBe(415);
    }
  });

  it('makes safe upload names', () => {
    expect(uploadName('Zażółć Gęślą Jaźń.PNG')).toBe('zazolc-gesla-jazn.png');
    expect(uploadName('../../x.jpg')).toBe('x.jpg');
    expect(uploadName('Ł.webp')).toBe('l.webp');
    expect(uploadName('???.gif')).toBe('plik.gif');
  });
});

describe('workspace', () => {
  let dir: string;
  let ws: Workspace;
  let clock: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cf-studio-ws-'));
    clock = Date.UTC(2026, 11, 4, 12, 0, 0);
    ws = new Workspace(join(dir, 'ws'), LIMITS, () => new Date((clock += 1000)));
    await ws.init();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses symlinks anywhere on the path, for reads and writes', async () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'deck.yaml'), 'secret');
    symlinkSync(outside, join(ws.root, 'decks', 'link'));
    symlinkSync(join(outside, 'deck.yaml'), join(ws.root, 'icons', 'evil.svg'));
    await expect(ws.read('decks/link/deck.yaml')).rejects.toMatchObject({ status: 403 });
    await expect(ws.write('decks/link/new.yaml', 'x')).rejects.toMatchObject({ status: 403 });
    await expect(ws.read('icons/evil.svg')).rejects.toMatchObject({ status: 403 });
    expect(readFileSync(join(outside, 'deck.yaml'), 'utf8')).toBe('secret');
    // Listings and the index skip symlinks.
    expect((await ws.list()).map((f) => f.path)).toEqual([]);
  });

  it('enforces size limits per kind', async () => {
    await expect(ws.write('decks/a/deck.yaml', 'x'.repeat(2000))).rejects.toMatchObject({ status: 413 });
    await expect(ws.write('decks/a/art/a.png', Buffer.alloc(3000))).resolves.toMatchObject({ action: 'create' });
    await expect(ws.write('decks/a/art/b.png', Buffer.alloc(5000))).rejects.toMatchObject({ status: 413 });
  });

  it('writes index.json in the published-index.sh format, without uploads/ and hidden files', async () => {
    await ws.write('decks/a/deck.yaml', 'template: t\n');
    await ws.write('templates/t/template.yaml', 'layers: []\n');
    await ws.write('icons/star.svg', '<svg/>');
    await ws.write('uploads/ref.png', Buffer.from('png'));
    writeFileSync(join(ws.root, 'decks', 'a', '.swap.yaml'), 'x');
    const index = await ws.index();
    expect(Object.keys(index)).toEqual(['generated', 'files']);
    expect(Number.isInteger(index.generated)).toBe(true);
    expect(index.files.map((f) => f.path)).toEqual(['decks/a/deck.yaml', 'icons/star.svg', 'templates/t/template.yaml']);
    for (const f of index.files) {
      expect(Object.keys(f)).toEqual(['path', 'size', 'mtime']);
      expect(Number.isInteger(f.mtime)).toBe(true);
    }
    // The browser's parser keeps every entry.
    expect(parsePublishedIndex(JSON.parse(JSON.stringify(index))).map((e) => e.path)).toEqual(index.files.map((f) => f.path));
  });

  it('matches docker/published-index.sh on the same folder', async () => {
    await ws.write('decks/a/deck.yaml', 'template: t\n');
    await ws.write('decks/a/art/x y.png', Buffer.from('png'));
    await ws.write('templates/t/template.yaml', 'layers: []\n');
    const out = join(dir, 'index.json');
    execFileSync('sh', [resolve('docker/published-index.sh'), '--once'], { env: { ...process.env, CF_PUBLISHED_ROOT: ws.root, CF_PUBLISHED_INDEX: out } });
    const shell = JSON.parse(readFileSync(out, 'utf8')) as { files: { path: string; size: number; mtime: number }[] };
    const ours = await ws.index();
    const sort = (files: { path: string }[]) => [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
    expect(sort(ours.files)).toEqual(sort(shell.files));
  });

  it('snapshots before every change and undoes the newest change first', async () => {
    await ws.write('decks/a/deck.yaml', 'v1');
    await ws.write('decks/a/deck.yaml', 'v2');
    await ws.write('decks/a/art/x.png', Buffer.from('img'));
    await ws.remove('decks/a/art/x.png');

    const history = await ws.history();
    expect(history.map((h) => [h.action, h.path])).toEqual([
      ['delete', 'decks/a/art/x.png'],
      ['create', 'decks/a/art/x.png'],
      ['update', 'decks/a/deck.yaml'],
      ['create', 'decks/a/deck.yaml'],
    ]);
    // The update snapshot holds the previous content.
    const snapshots = readdirSync(join(ws.root, HISTORY_DIR)).sort();
    expect(readFileSync(join(ws.root, HISTORY_DIR, snapshots[1]!, 'previous'), 'utf8')).toBe('v1');

    expect(await ws.undo()).toMatchObject({ action: 'delete', path: 'decks/a/art/x.png' });
    expect(readFileSync(join(ws.root, 'decks/a/art/x.png'), 'utf8')).toBe('img');
    expect(await ws.undo()).toMatchObject({ action: 'create' });
    expect(existsSync(join(ws.root, 'decks/a/art/x.png'))).toBe(false);
    expect(await ws.undo()).toMatchObject({ action: 'update' });
    expect(readFileSync(join(ws.root, 'decks/a/deck.yaml'), 'utf8')).toBe('v1');
    expect(await ws.undo()).toMatchObject({ action: 'create' });
    expect(existsSync(join(ws.root, 'decks/a/deck.yaml'))).toBe(false);
    expect(await ws.undo()).toBeNull();
  });

  it('prunes old snapshots', async () => {
    const small = new Workspace(ws.root, { ...LIMITS, maxHistory: 3 });
    for (let i = 0; i < 6; i++) await small.write('decks/a/deck.yaml', `v${i}`);
    expect(await small.history()).toHaveLength(3);
  });
});

describe('workspace over HTTP', () => {
  let dir: string;
  let config: StudioConfig;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cf-studio-http-'));
    config = loadConfig({ STUDIO_PASSWORD: 'x', STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef', CF_STUDIO_DIR: join(dir, 'ws') });
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const setup = async () => {
    const workspace = new Workspace(config.studioDir, config);
    await workspace.init();
    return createStudioApp({ config, workspace });
  };
  const send = (app: Awaited<ReturnType<typeof setup>>, path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', ...(init.headers as Record<string, string>) } });

  it('writes, serves, lists, undoes and deletes files', async () => {
    const app = await setup();
    expect((await send(app, '/studio/api/files/decks/a/deck.yaml', { method: 'PUT', body: 'template: demo-equipment\n' })).status).toBe(200);
    const file = await send(app, '/studio/files/decks/a/deck.yaml');
    expect(await file.text()).toBe('template: demo-equipment\n');
    expect(file.headers.get('content-security-policy')).toBe('sandbox');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    const index = (await (await send(app, '/studio/files/index.json')).json()) as { files: { path: string }[] };
    expect(index.files.map((f) => f.path)).toEqual(['decks/a/deck.yaml']);
    expect((await send(app, '/studio/api/undo', { method: 'POST' })).status).toBe(200);
    expect((await send(app, '/studio/files/decks/a/deck.yaml')).status).toBe(404);
    expect((await send(app, '/studio/api/undo', { method: 'POST' })).status).toBe(409);
  });

  it('refuses traversal in URLs, encoded or not', async () => {
    const app = await setup();
    writeFileSync(join(dir, 'secret.yaml'), 'secret');
    // `%2e%2e` is resolved by the URL parser before routing: it never reaches a file route.
    expect((await send(app, '/studio/files/decks/%2e%2e/%2e%2e/%2e%2e/secret.yaml')).status).toBe(404);
    for (const path of ['/studio/files/decks%2F..%2F..%2F..%2Fsecret.yaml', '/studio/files/%2Fetc%2Fpasswd.yaml', '/studio/files/decks/a%5C..%5Cx.yaml']) {
      expect((await send(app, path)).status, path).toBe(400);
    }
    expect((await send(app, '/studio/api/files/decks/a/x.sh', { method: 'PUT', body: 'x' })).status).toBe(415);
  });

  it('serves the published folder read-only, with fonts/ but never uploads/', async () => {
    const pub = join(dir, 'public');
    mkdirSync(join(pub, 'fonts/x'), { recursive: true });
    mkdirSync(join(pub, 'uploads'), { recursive: true });
    writeFileSync(join(pub, 'fonts/x/a.woff2'), 'font');
    writeFileSync(join(pub, 'uploads/scan.png'), 'scan');
    config = { ...config, publishedDir: pub };
    const app = await setup();
    const index = (await (await send(app, '/studio/published/index.json')).json()) as { files: { path: string }[] };
    expect(index.files.map((f) => f.path)).toEqual(['fonts/x/a.woff2']);
    expect((await send(app, '/studio/published/fonts/x/a.woff2')).status).toBe(200);
    expect((await send(app, '/studio/published/uploads/scan.png')).status).toBe(400);
    expect((await send(app, '/studio/published/fonts/x/a.woff2', { method: 'PUT', body: 'x' })).status).toBe(404);
  });

  it('caps request bodies while reading them', async () => {
    config = { ...config, maxUploadBytes: 1024 };
    const app = await setup();
    const big = new Uint8Array(200 * 1024);
    expect((await send(app, '/studio/api/files/decks/a/art/x.png', { method: 'PUT', body: big })).status).toBe(413);
    expect((await send(app, '/studio/api/files/decks/a/art/x.png', { method: 'PUT', body: new Uint8Array(512) })).status).toBe(200);
  });

  it('uploads with a safe, unique name', async () => {
    const app = await setup();
    const upload = async () => {
      const form = new FormData();
      form.set('dir', 'uploads');
      form.set('file', new File([Buffer.from('png')], 'Moja Karta.PNG'));
      return (await (await send(app, '/studio/api/upload', { method: 'POST', body: form })).json()) as { path: string };
    };
    expect((await upload()).path).toBe('uploads/moja-karta.png');
    expect((await upload()).path).toBe('uploads/moja-karta-2.png');
  });
});
