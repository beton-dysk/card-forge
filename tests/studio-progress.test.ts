/**
 * The compact progress list of the assistant panel (studio/ui/progress.ts): repeated lines
 * merged with a counter, agent tool steps grouped, the final error left out on request.
 */
import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../studio/server/pipeline/assistant.ts';
import { compactProgress, counted, stepsLabel } from '../studio/ui/progress.ts';

const progress = (message: string, seq: number): JobEvent & { seq: number } => ({ type: 'progress', stage: 'template-agent', message, seq });

describe('assistant progress list', () => {
  const events: (JobEvent & { seq?: number })[] = [
    { type: 'stage', stage: 'template-agent', status: 'start', seq: 1 },
    progress('Agent buduje szablon…', 2),
    progress('Agent zapisuje templates/k/template.yaml…', 3),
    progress('Agent zapisuje templates/k/icons/a.svg…', 4),
    progress('Agent renderuje podgląd…', 5),
    progress('Agent renderuje podgląd…', 6),
    progress('Agent renderuje podgląd…', 7),
    progress('Agent czyta examples/demo/deck.yaml…', 8),
    progress('Agent renderuje podgląd…', 9),
    progress('Agent kończy pracę (limit)…', 10),
    { type: 'call', stage: 'template-agent', call: { provider: 'openai-agent', model: 'm', billing: 'usd', cached: false, costUsd: 0.39 }, error: 'no final answer', seq: 11 },
    { type: 'error', message: 'Agent nie zdążył…', details: [], seq: 12 },
    { type: 'end', status: 'failed', seq: 13 },
  ];

  it('groups the agent steps, merges repeats with a counter and keeps other lines', () => {
    const items = compactProgress(events);
    expect(items.map((i) => i.kind)).toEqual(['event', 'event', 'agent', 'event', 'event']);
    const group = items[2]!;
    expect(group).toEqual({
      kind: 'agent',
      steps: 8,
      lines: [
        { message: 'Agent zapisuje templates/k/template.yaml…', count: 1 },
        { message: 'Agent zapisuje templates/k/icons/a.svg…', count: 1 },
        { message: 'Agent renderuje podgląd…', count: 3 },
        { message: 'Agent czyta examples/demo/deck.yaml…', count: 1 },
        { message: 'Agent renderuje podgląd…', count: 1 },
        { message: 'Agent kończy pracę (limit)…', count: 1 },
      ],
    });
    // "Agent buduje szablon…" is a stage line, not a tool step.
    expect(items[1]).toMatchObject({ kind: 'event', event: { message: 'Agent buduje szablon…' } });
  });

  it('merges identical consecutive lines outside a group too (sequence numbers aside)', () => {
    const items = compactProgress([progress('Sprawdzam render…', 1), progress('Sprawdzam render…', 2), progress('Inne', 3), progress('Sprawdzam render…', 4)]);
    expect(items.map((i) => (i.kind === 'event' ? i.count : -1))).toEqual([2, 1, 1]);
  });

  it('leaves out the final error when the panel shows it, and never shows done/end', () => {
    expect(compactProgress(events, { hideError: true }).some((i) => i.kind === 'event' && i.event.type === 'error')).toBe(false);
    expect(compactProgress(events).filter((i) => i.kind === 'event' && i.event.type === 'error')).toHaveLength(1);
    expect(compactProgress(events).some((i) => i.kind === 'event' && i.event.type === 'end')).toBe(false);
  });

  it('labels steps in Polish and counts repeats', () => {
    expect([1, 2, 4, 5, 12, 17, 22, 25].map(stepsLabel)).toEqual(['1 krok', '2 kroki', '4 kroki', '5 kroków', '12 kroków', '17 kroków', '22 kroki', '25 kroków']);
    expect(counted('Agent renderuje podgląd…', 4)).toBe('Agent renderuje podgląd… ×4');
    expect(counted('x', 1)).toBe('x');
  });
});
