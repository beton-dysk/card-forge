/**
 * The set filter of the game's Galeria and Eksport (docs/studio.md, „Zestawy”): a checkbox per
 * set — „Gra podstawowa” (ticked at first), each „Dodatek: <nazwa>” and „Pracownia”. The
 * choice is kept per game while the studio is open, shared by both tabs.
 */
import { h } from './dom.ts';
import { DEFAULT_SHOWN_SETS, gameSets } from './game-model.ts';

const shown = new Map<string, Set<string>>();

/** The sets ticked for a game (a copy; the base game at first). */
export function shownSets(gameId: string): Set<string> {
  return new Set(shown.get(gameId) ?? DEFAULT_SHOWN_SETS);
}

/**
 * Checkboxes of the game's sets; `onChange` gets the ticked sets after every change.
 * `counts`: cards per set, shown next to each name.
 */
export function setFilter(
  gameId: string,
  expansions: Record<string, { label: string }> | undefined,
  onChange: (picked: Set<string>) => void,
  counts: Record<string, number> = {},
): HTMLElement {
  const picked = shownSets(gameId);
  const box = h('fieldset', { class: 'set-filter' }, h('legend', {}, 'Zestawy'));
  for (const s of gameSets(expansions)) {
    const check = h('input', { type: 'checkbox', checked: picked.has(s.id) });
    check.dataset.set = s.id;
    check.addEventListener('change', () => {
      if (check.checked) picked.add(s.id);
      else picked.delete(s.id);
      shown.set(gameId, new Set(picked));
      onChange(new Set(picked));
    });
    const n = counts[s.id];
    box.append(h('label', { class: 'check' }, check, ` ${s.label}${n !== undefined ? ` (${n})` : ''}`));
  }
  return box;
}
