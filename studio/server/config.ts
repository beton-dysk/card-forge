/**
 * Studio configuration from the environment (docs/studio.md, "Environment").
 *
 * Every value has a development default, so `npm run studio` works without a `.env`:
 * the workspace goes to ./private/studio (gitignored, never in an image) and publishing is
 * disabled until CF_PUBLISHED_DIR is set.
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

export interface StudioConfig {
  /** Shared login password (STUDIO_PASSWORD); null disables the login. */
  password: string | null;
  /** HMAC key of the session cookie (STUDIO_SESSION_SECRET). */
  sessionSecret: string;
  /** True when STUDIO_SESSION_SECRET was not set and a random per-process key is used. */
  sessionSecretEphemeral: boolean;
  /** Session lifetime, ms. */
  sessionTtlMs: number;
  /** `Secure` attribute of the session cookie (COOKIE_SECURE=0 turns it off for plain HTTP). */
  cookieSecure: boolean;
  /** Repository root (bundled library, built UI). */
  repoRoot: string;
  /** Workspace root (CF_STUDIO_DIR). */
  studioDir: string;
  /** The gallery's runtime published library (CF_PUBLISHED_DIR); null disables publishing. */
  publishedDir: string | null;
  /** Built UI (vite build --mode studio). */
  uiDir: string;
  host: string;
  port: number;
  /** Size limit of text files (YAML, SVG, ...), bytes. */
  maxTextBytes: number;
  /** Size limit of binary files and uploads, bytes. */
  maxUploadBytes: number;
  /** Close the render browser after this much idle time, ms. */
  renderIdleMs: number;
}

export const REPO_ROOT = resolve(import.meta.dirname, '../..');

/** Output directory of `vite build --mode studio` (relative to the repository root). */
export const UI_OUT_DIR = 'build/studio-ui';

const DAY = 24 * 60 * 60 * 1000;

function positiveNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env: Record<string, string | undefined> = process.env, root = REPO_ROOT): StudioConfig {
  const secret = env.STUDIO_SESSION_SECRET?.trim();
  return {
    password: env.STUDIO_PASSWORD ? env.STUDIO_PASSWORD : null,
    sessionSecret: secret || randomBytes(32).toString('base64url'),
    sessionSecretEphemeral: !secret,
    sessionTtlMs: positiveNumber(env.STUDIO_SESSION_DAYS, 7) * DAY,
    cookieSecure: env.COOKIE_SECURE !== '0',
    repoRoot: root,
    studioDir: resolve(root, env.CF_STUDIO_DIR || 'private/studio'),
    publishedDir: env.CF_PUBLISHED_DIR ? resolve(root, env.CF_PUBLISHED_DIR) : null,
    uiDir: resolve(root, env.STUDIO_UI_DIR || UI_OUT_DIR),
    host: env.STUDIO_HOST || '0.0.0.0',
    port: positiveNumber(env.STUDIO_PORT, 8080),
    maxTextBytes: 2 * 1024 * 1024,
    maxUploadBytes: positiveNumber(env.STUDIO_MAX_UPLOAD_MB, 25) * 1024 * 1024,
    renderIdleMs: 5 * 60 * 1000,
  };
}
