import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clientAddress, LoginRateLimiter, passwordMatches, signSession, verifySession } from '../studio/server/auth.ts';
import { createStudioApp } from '../studio/server/app.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { Workspace } from '../studio/server/workspace.ts';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const HOUR = 3600_000;

describe('session tokens', () => {
  it('accepts a fresh token and rejects it after expiry', () => {
    const now = 1_800_000_000_000;
    const token = signSession(SECRET, now, HOUR);
    expect(verifySession(token, SECRET, now + 1000)).toBe(true);
    expect(verifySession(token, SECRET, now + HOUR + 1)).toBe(false);
  });

  it('rejects forged, tampered or foreign tokens', () => {
    const now = 1_800_000_000_000;
    const token = signSession(SECRET, now, HOUR);
    const [v, exp, nonce, sig] = token.split('.');
    // Longer expiry with the old signature.
    const later = (parseInt(exp!, 36) + 10 * HOUR).toString(36);
    expect(verifySession(`${v}.${later}.${nonce}.${sig}`, SECRET, now)).toBe(false);
    expect(verifySession(signSession('another-secret', now, HOUR), SECRET, now)).toBe(false);
    expect(verifySession(`${v}.${exp}.${nonce}.`, SECRET, now)).toBe(false);
    expect(verifySession('garbage', SECRET, now)).toBe(false);
    expect(verifySession(undefined, SECRET, now)).toBe(false);
    expect(verifySession(`v2.${exp}.${nonce}.${sig}`, SECRET, now)).toBe(false);
  });

  it('compares passwords of any length', () => {
    expect(passwordMatches('tajne hasło', 'tajne hasło')).toBe(true);
    expect(passwordMatches('tajne', 'tajne hasło')).toBe(false);
    expect(passwordMatches('', 'x')).toBe(false);
  });
});

describe('login rate limiter', () => {
  it('blocks a client after too many failures and lets it in after the window', () => {
    const limiter = new LoginRateLimiter({ perClient: 3, global: 100, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      expect(limiter.retryAfter('a', i)).toBe(0);
      limiter.fail('a', i);
    }
    expect(limiter.retryAfter('a', 10)).toBeGreaterThan(0);
    expect(limiter.retryAfter('b', 10)).toBe(0);
    expect(limiter.retryAfter('a', 60_001)).toBe(0);
  });

  it('has a global limit across clients', () => {
    const limiter = new LoginRateLimiter({ perClient: 100, global: 4, windowMs: 60_000 });
    for (let i = 0; i < 4; i++) limiter.fail(`client-${i}`, i);
    expect(limiter.retryAfter('fresh', 10)).toBeGreaterThan(0);
  });

  it('uses the address Traefik appended, not a forged first entry', () => {
    expect(clientAddress('1.2.3.4, 10.0.0.7', '172.18.0.2')).toBe('10.0.0.7');
    expect(clientAddress(undefined, '172.18.0.2')).toBe('172.18.0.2');
    expect(clientAddress('1.2.3.4, 10.0.0.7', '172.18.0.2', '203.0.113.9')).toBe('203.0.113.9');
  });
});

describe('studio HTTP auth', () => {
  let dir: string;
  let config: StudioConfig;
  let now: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cf-studio-auth-'));
    now = 1_800_000_000_000;
    config = {
      ...loadConfig({ STUDIO_PASSWORD: 'sekret', STUDIO_SESSION_SECRET: SECRET, CF_STUDIO_DIR: join(dir, 'ws') }),
      uiDir: join(dir, 'ui'),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const makeApp = (overrides: Partial<StudioConfig> = {}) => {
    const cfg = { ...config, ...overrides };
    const workspace = new Workspace(cfg.studioDir, cfg);
    return {
      app: createStudioApp({
        config: cfg,
        workspace,
        now: () => now,
        limiter: new LoginRateLimiter({ perClient: 3, global: 50, windowMs: 15 * 60_000 }),
        remoteAddress: () => '192.0.2.1',
      }),
      workspace,
    };
  };

  const login = (app: ReturnType<typeof makeApp>['app'], password: string, headers: Record<string, string> = {}) =>
    app.request('/studio/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cf-studio': '1', ...headers },
      body: JSON.stringify({ password }),
    });

  const cookieOf = (res: Response) => res.headers.get('set-cookie')?.split(';')[0] ?? '';

  it('rejects a wrong password and sets no cookie', async () => {
    const { app } = makeApp();
    const res = await login(app, 'zle');
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await res.json()) as unknown).toEqual({ error: 'Nieprawidłowe hasło.' });
  });

  it('logs in with the right password: httpOnly, Secure, SameSite=Strict cookie with an expiry', async () => {
    const { app, workspace } = makeApp();
    await workspace.init();
    const res = await login(app, 'sekret');
    expect(res.status).toBe(200);
    const header = res.headers.get('set-cookie')!;
    expect(header).toMatch(/^cf_studio=v1\./);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain('Path=/studio');
    expect(header).toMatch(/Max-Age=\d+/);
    const files = await app.request('/studio/api/files', { headers: { cookie: cookieOf(res) } });
    expect(files.status).toBe(200);
  });

  it('omits Secure with COOKIE_SECURE=0', async () => {
    const { app } = makeApp({ cookieSecure: false });
    const res = await login(app, 'sekret');
    expect(res.headers.get('set-cookie')).not.toContain('Secure');
  });

  it('needs the session on every studio route except the login', async () => {
    const { app } = makeApp();
    for (const path of ['/studio/api/files', '/studio/files/index.json', '/studio/files/decks/x/deck.yaml', '/studio/published/index.json', '/studio/api/history', '/studio/api/spend']) {
      expect((await app.request(path)).status, path).toBe(401);
    }
    expect((await app.request('/studio/api/undo', { method: 'POST', headers: { 'x-cf-studio': '1' } })).status).toBe(401);
    expect((await app.request('/studio/api/files/decks/x/deck.yaml', { method: 'PUT', headers: { 'x-cf-studio': '1' }, body: 'x' })).status).toBe(401);
    const home = await app.request('/studio/');
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/studio/login');
    // Login page and session probe are public.
    expect((await app.request('/studio/login')).status).toBe(503); // UI not built in this test
    expect(await (await app.request('/studio/api/session')).json()).toMatchObject({ authenticated: false, loginEnabled: true });
  });

  it('rejects forged and expired cookies', async () => {
    const { app } = makeApp();
    const forged = signSession('not-the-secret-0123456789abcdef', now, HOUR);
    expect((await app.request('/studio/api/files', { headers: { cookie: `cf_studio=${forged}` } })).status).toBe(401);
    const res = await login(app, 'sekret');
    const cookie = cookieOf(res);
    now += config.sessionTtlMs + 1;
    expect((await app.request('/studio/api/files', { headers: { cookie } })).status).toBe(401);
  });

  it('rate-limits failed logins with 429 and Retry-After, even for the right password', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 3; i++) expect((await login(app, `zle-${i}`)).status).toBe(401);
    const blocked = await login(app, 'sekret');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    now += 15 * 60_000 + 1;
    expect((await login(app, 'sekret')).status).toBe(200);
  });

  it('disables the login when STUDIO_PASSWORD is unset', async () => {
    const { app } = makeApp({ password: null });
    const res = await login(app, '');
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/STUDIO_PASSWORD/);
    expect(await (await app.request('/studio/api/session')).json()).toMatchObject({ loginEnabled: false });
  });

  it('refuses mutating API requests without the X-CF-Studio header', async () => {
    const { app } = makeApp();
    const res = await app.request('/studio/api/login', { method: 'POST', body: JSON.stringify({ password: 'sekret' }) });
    expect(res.status).toBe(403);
  });
});
