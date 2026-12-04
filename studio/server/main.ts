/**
 * Studio server entry point (Node 22+, TypeScript through --experimental-strip-types):
 *
 *   npm run studio            # build the UI, then serve on :8080
 *   npm run studio:server     # serve only (UI already built)
 *
 * Environment: docs/studio.md ("Environment").
 */
import { serve } from '@hono/node-server';
import { COOKIE_NAME, signSession } from './auth.ts';
import { createStudioApp } from './app.ts';
import { loadConfig } from './config.ts';
import { pipelinePlugin } from './pipeline/plugin.ts';
import { RenderPool } from './render.ts';
import { Workspace } from './workspace.ts';

const config = loadConfig();
const workspace = new Workspace(config.studioDir, config);

// A workspace that cannot be created (e.g. a bind mount created by Docker as root) does not
// crash-loop the container: the server stays up and the workspace routes answer 503.
let workspaceError: string | undefined;
try {
  await workspace.init();
} catch (err) {
  workspaceError = (err as NodeJS.ErrnoException).code ?? String(err);
  console.error(`studio: cannot create the workspace in ${config.studioDir} (${String(err)}); it must be writable by uid 1000, gid 100`);
}
if (config.password === null) console.warn('studio: STUDIO_PASSWORD is not set; the login is disabled');
if (config.sessionSecretEphemeral) console.warn('studio: STUDIO_SESSION_SECRET is not set; sessions end when the server restarts');
if (!config.publishedDir) console.warn('studio: CF_PUBLISHED_DIR is not set; publishing is disabled');

const internalOrigin = `http://127.0.0.1:${config.port}`;
const render = new RenderPool({
  idleMs: config.renderIdleMs,
  // The render page loads the workspace like the browser does, with an internal session cookie.
  open: async () => {
    const { openRenderSession } = await import('../../src/export/session.ts');
    return openRenderSession({
      libraryBase: `${internalOrigin}/studio/files/`,
      cookies: [{ name: COOKIE_NAME, value: signSession(config.sessionSecret, Date.now(), config.sessionTtlMs), url: internalOrigin }],
    });
  },
});

const app = createStudioApp({ config, workspace, render, workspaceError, plugins: [pipelinePlugin()] });

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`studio: listening on http://${config.host}:${info.port}/studio/ (workspace ${config.studioDir})`);
});

const shutdown = async () => {
  await render.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
