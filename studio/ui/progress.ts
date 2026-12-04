/**
 * The compact progress list of an assistant job (pure, no DOM, so it is unit tested):
 *
 * - consecutive identical lines become one with a counter („Agent renderuje podgląd… ×4”),
 * - the agent's tool lines (one per tool call) are grouped, so the panel can show them as one
 *   collapsible entry („Agent: 17 kroków”) with only the latest line visible,
 * - the job's final error can be left out when the panel shows it on its own.
 */
import type { JobEvent } from '../server/pipeline/assistant.ts';

/** A progress line of one agent tool call (see toolLabel in providers/openai-agent.ts). */
export const AGENT_TOOL_LINE = /^Agent (zapisuje|czyta|przegląda|renderuje|kończy)\b|^Agent: /;

export interface AgentLine {
  message: string;
  count: number;
}

export type ProgressItem = { kind: 'event'; event: JobEvent; count: number } | { kind: 'agent'; steps: number; lines: AgentLine[] };

/** What makes two events the same line (the sequence number does not). */
function lineKey(e: JobEvent): string {
  const { seq: _seq, ...rest } = e as JobEvent & { seq?: number };
  return JSON.stringify(rest);
}

/** The events of a job as list items: merged repeats, grouped agent steps; done/end never show. */
export function compactProgress(events: readonly JobEvent[], opts: { hideError?: boolean } = {}): ProgressItem[] {
  const items: ProgressItem[] = [];
  for (const e of events) {
    if (e.type === 'done' || e.type === 'end') continue;
    if (e.type === 'error' && opts.hideError) continue;
    const last = items.at(-1);
    if (e.type === 'progress' && AGENT_TOOL_LINE.test(e.message)) {
      let group = last?.kind === 'agent' ? last : undefined;
      if (!group) {
        group = { kind: 'agent', steps: 0, lines: [] };
        items.push(group);
      }
      group.steps++;
      const prev = group.lines.at(-1);
      if (prev?.message === e.message) prev.count++;
      else group.lines.push({ message: e.message, count: 1 });
      continue;
    }
    if (last?.kind === 'event' && lineKey(last.event) === lineKey(e)) last.count++;
    else items.push({ kind: 'event', event: e, count: 1 });
  }
  return items;
}

/** 1 krok, 2 kroki, 5 kroków, 22 kroki. */
export function stepsLabel(n: number): string {
  const tens = n % 100;
  const ones = n % 10;
  if (n === 1) return '1 krok';
  if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return `${n} kroki`;
  return `${n} kroków`;
}

/** A line with its repeat counter. */
export const counted = (text: string, count: number): string => (count > 1 ? `${text} ×${count}` : text);
