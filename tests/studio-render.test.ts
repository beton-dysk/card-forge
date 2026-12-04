import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RenderSession } from '../src/export/session.ts';
import { RenderPool } from '../studio/server/render.ts';

const quiet = { log: () => {}, error: () => {} };

describe('RenderPool', () => {
  afterEach(() => vi.useRealTimers());

  it('opens lazily, reuses the session and closes it after the idle time', async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {});
    const open = vi.fn(async () => ({ close }) as unknown as RenderSession);
    const pool = new RenderPool({ open, idleMs: 1000, log: quiet });
    expect(open).not.toHaveBeenCalled();
    expect(await pool.use(async () => 1)).toBe(1);
    expect(await pool.use(async () => 2)).toBe(2);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(pool.running).toBe(false);
    await pool.use(async () => 3);
    expect(open).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it('runs calls one at a time and survives a failed open', async () => {
    let fail = true;
    const open = vi.fn(async () => {
      if (fail) throw new Error('no chromium');
      return { close: async () => {} } as unknown as RenderSession;
    });
    const pool = new RenderPool({ open, idleMs: 10_000, log: quiet });
    await expect(pool.use(async () => 1)).rejects.toThrow('no chromium');
    fail = false;
    const order: number[] = [];
    await Promise.all([
      pool.use(async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push(1);
      }),
      pool.use(async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);
    await pool.close();
  });
});
