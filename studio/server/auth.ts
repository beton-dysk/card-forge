/**
 * Studio authentication: one shared password, an HMAC-signed session cookie and a login
 * rate limit. See docs/studio.md ("Security").
 *
 * Session token: `v1.<expiry ms, base36>.<random nonce>.<HMAC-SHA256 of the rest, base64url>`.
 * The server keeps no session state: changing STUDIO_SESSION_SECRET logs everybody out.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const COOKIE_NAME = 'cf_studio';
/** Cookie path: the studio lives under /studio. */
export const COOKIE_PATH = '/studio';

const VERSION = 'v1';

function mac(secret: string, data: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

/** Creates a session token valid until `now + ttlMs`. */
export function signSession(secret: string, now: number, ttlMs: number): string {
  const body = `${VERSION}.${(now + ttlMs).toString(36)}.${randomBytes(12).toString('base64url')}`;
  return `${body}.${mac(secret, body).toString('base64url')}`;
}

/** Checks a session token: a valid signature and an expiry in the future. */
export function verifySession(token: string | undefined, secret: string, now: number): boolean {
  if (!token || token.length > 256) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return false;
  const body = parts.slice(0, 3).join('.');
  const given = Buffer.from(parts[3]!, 'base64url');
  const expected = mac(secret, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  const expiry = parseInt(parts[1]!, 36);
  return Number.isFinite(expiry) && expiry > now;
}

/** Constant-time password check (both sides are hashed first, so lengths do not leak). */
export function passwordMatches(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export interface RateLimitOptions {
  /** Failed attempts allowed per client within the window. */
  perClient: number;
  /** Failed attempts allowed from all clients together within the window. */
  global: number;
  windowMs: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = { perClient: 5, global: 30, windowMs: 15 * 60 * 1000 };

/**
 * Sliding-window limit of failed logins, per client and in total (so rotating addresses does
 * not help). Only failures count; a successful login clears the client's failures.
 */
export class LoginRateLimiter {
  readonly options: RateLimitOptions;
  private readonly failures = new Map<string, number[]>();
  private all: number[] = [];

  constructor(options: RateLimitOptions = DEFAULT_RATE_LIMIT) {
    this.options = options;
  }

  /** Seconds until the client may try again, or 0 when it may try now. */
  retryAfter(client: string, now: number): number {
    const since = now - this.options.windowMs;
    this.all = this.all.filter((t) => t > since);
    const mine = (this.failures.get(client) ?? []).filter((t) => t > since);
    if (mine.length) this.failures.set(client, mine);
    else this.failures.delete(client);
    let until = 0;
    if (mine.length >= this.options.perClient) until = Math.max(until, mine[mine.length - this.options.perClient]! + this.options.windowMs);
    if (this.all.length >= this.options.global) until = Math.max(until, this.all[this.all.length - this.options.global]! + this.options.windowMs);
    return until > now ? Math.ceil((until - now) / 1000) : 0;
  }

  fail(client: string, now: number): void {
    this.all.push(now);
    const mine = this.failures.get(client) ?? [];
    mine.push(now);
    this.failures.set(client, mine);
    // Bound the memory: forget the oldest clients.
    if (this.failures.size > 10_000) {
      for (const key of [...this.failures.keys()].slice(0, 1000)) this.failures.delete(key);
    }
  }

  succeed(client: string): void {
    this.failures.delete(client);
  }
}

/**
 * The client address for rate limiting. Requests through the Cloudflare tunnel carry
 * CF-Connecting-IP (set by Cloudflare, so it cannot be forged from outside); otherwise the
 * last X-Forwarded-For entry is the address Traefik saw (earlier entries come from the
 * client and can be forged), else the socket address.
 */
export function clientAddress(forwardedFor: string | undefined, remote: string | undefined, cloudflareIp?: string): string {
  const cf = cloudflareIp?.trim();
  if (cf) return cf;
  const last = forwardedFor?.split(',').pop()?.trim();
  return last || remote || 'unknown';
}
