/**
 * Lazy render session for the studio: Chromium (through the render session of
 * src/export/session.ts) starts on the first use and closes after `idleMs` without use,
 * so the container stays small while nobody renders. Calls are serialised: one page, one
 * card at a time.
 */
import type { RenderSession } from '../../src/export/session.ts';

export interface RenderPoolOptions {
  /** Opens a session (e.g. openRenderSession with the workspace as libraryBase). */
  open: () => Promise<RenderSession>;
  /** Close after this much idle time, ms (default 5 minutes). */
  idleMs?: number;
  log?: Pick<Console, 'log' | 'error'>;
}

export class RenderPool {
  private readonly open: () => Promise<RenderSession>;
  private readonly idleMs: number;
  private readonly log: Pick<Console, 'log' | 'error'>;
  private session: Promise<RenderSession> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RenderPoolOptions) {
    this.open = options.open;
    this.idleMs = options.idleMs ?? 5 * 60 * 1000;
    this.log = options.log ?? console;
  }

  /** True while a browser is open (or opening). */
  get running(): boolean {
    return this.session !== null;
  }

  /** Runs `fn` with the session, starting it if needed; calls run one after another. */
  use<T>(fn: (session: RenderSession) => Promise<T>): Promise<T> {
    this.active++;
    this.clearTimer();
    const run = this.queue.then(async () => {
      if (!this.session) {
        this.log.log('studio: starting the render browser');
        this.session = this.open();
        this.session.catch(() => (this.session = null));
      }
      return fn(await this.session);
    });
    this.queue = run.catch(() => undefined);
    return run.finally(() => {
      this.active--;
      if (this.active === 0) this.armTimer();
    });
  }

  /** Closes the browser now (idle timeout, shutdown). */
  async close(): Promise<void> {
    this.clearTimer();
    const session = this.session;
    this.session = null;
    if (!session) return;
    try {
      await (await session).close();
      this.log.log('studio: render browser closed');
    } catch (err) {
      this.log.error(`studio: closing the render browser failed: ${String(err)}`);
    }
  }

  private armTimer(): void {
    this.clearTimer();
    if (!this.session) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.active === 0) void this.close();
    }, this.idleMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
