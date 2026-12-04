/**
 * Spend ledger: one JSON line per provider call in $CF_STUDIO_DIR/.ledger.jsonl, and the
 * monthly budget check.
 *
 * - `usd` calls count against the monthly budget (calendar month, UTC).
 * - `claude-plan` calls (Claude Code on the owner's subscription) are summed separately as
 *   "Claude plan usage" and never count against the budget.
 * - Cache hits are logged with cost 0 and `cached: true`.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Billing } from './types.ts';

export const LEDGER_FILE = '.ledger.jsonl';

export interface LedgerEntry {
  /** ISO time. */
  at: string;
  job?: string;
  stage: string;
  provider: string;
  model: string;
  billing: Billing;
  estimateUsd: number;
  costUsd: number;
  cached: boolean;
  /** Text input tokens, cached ones included. */
  inputTokens?: number;
  /** Of inputTokens, those served from the provider's prompt cache (priced at `cachedInput`). */
  cachedInputTokens?: number;
  outputTokens?: number;
  inputImageTokens?: number;
  outputImageTokens?: number;
  images?: number;
  /** Set when the call failed (its cost is still recorded when known). */
  error?: string;
}

export interface MonthSpend {
  /** YYYY-MM (UTC). */
  month: string;
  /** Paid calls this month, USD. */
  usd: number;
  /** Claude plan usage this month (USD equivalent reported by Claude Code). */
  planUsd: number;
  calls: number;
  cachedCalls: number;
}

/** The budget would be exceeded: the paid call is refused. */
export class BudgetError extends Error {
  readonly spentUsd: number;
  readonly estimateUsd: number;
  readonly limitUsd: number;
  constructor(spentUsd: number, estimateUsd: number, limitUsd: number) {
    const money = (n: number) => `${n.toFixed(2).replace('.', ',')} $`;
    super(`Limit wydatków przekroczony: w tym miesiącu wydano ${money(spentUsd)} z ${money(limitUsd)}, a to wywołanie kosztowałoby ok. ${money(estimateUsd)}.`);
    this.name = 'BudgetError';
    this.spentUsd = spentUsd;
    this.estimateUsd = estimateUsd;
    this.limitUsd = limitUsd;
  }
}

/** The job's own cost cap (`intents.<intent>.maxUsd`) would be exceeded: the paid call is refused. */
export class JobBudgetError extends BudgetError {
  constructor(spentUsd: number, estimateUsd: number, limitUsd: number) {
    super(spentUsd, estimateUsd, limitUsd);
    const money = (n: number) => `${n.toFixed(n > 0 && n < 0.01 ? 4 : 2).replace('.', ',')} $`;
    this.name = 'JobBudgetError';
    this.message = `Limit kosztu zadania przekroczony: zadanie wydało ${money(spentUsd)} z ${money(limitUsd)}, a następne wywołanie kosztowałoby ok. ${money(estimateUsd)}.`;
  }
}

export const monthOf = (time: Date | string | number): string => new Date(time).toISOString().slice(0, 7);

export class Ledger {
  readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(studioDir: string) {
    this.file = join(studioDir, LEDGER_FILE);
  }

  /** Appends an entry (serialised, so lines never interleave). */
  append(entry: LedgerEntry): Promise<void> {
    const run = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, `${JSON.stringify(entry)}\n`);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** All entries; broken lines are skipped. */
  async entries(): Promise<LedgerEntry[]> {
    await this.queue;
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch {
      return [];
    }
    const out: LedgerEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LedgerEntry;
        if (typeof e.at === 'string' && typeof e.costUsd === 'number') out.push(e);
      } catch {
        // A torn line (crash while writing) is ignored.
      }
    }
    return out;
  }

  /** Spend of the calendar month (UTC) that contains `now`. */
  async month(now: Date): Promise<MonthSpend> {
    const month = monthOf(now);
    const spend: MonthSpend = { month, usd: 0, planUsd: 0, calls: 0, cachedCalls: 0 };
    for (const e of await this.entries()) {
      if (monthOf(e.at) !== month) continue;
      spend.calls++;
      if (e.cached) spend.cachedCalls++;
      if (e.billing === 'usd') spend.usd += e.costUsd;
      else if (e.billing === 'claude-plan') spend.planUsd += e.costUsd;
    }
    spend.usd = round(spend.usd);
    spend.planUsd = round(spend.planUsd);
    return spend;
  }

  /** Throws BudgetError when a paid call of `estimateUsd` would exceed the monthly limit. */
  async check(billing: Billing, estimateUsd: number, limitUsd: number, now: Date): Promise<void> {
    if (billing !== 'usd') return;
    const { usd } = await this.month(now);
    if (usd + estimateUsd > limitUsd + 1e-9) throw new BudgetError(usd, estimateUsd, limitUsd);
  }
}

export const round = (n: number): number => Math.round(n * 1e6) / 1e6;
