/**
 * Deck index for the gallery home page, built from raw `decks/<id>/deck.yaml` texts.
 * The browser entry feeds it from `import.meta.glob('/decks/*\/deck.yaml')`, so only
 * committed decks are listed; the private library is never part of the index.
 */
import { CardForgeError } from '../errors.ts';
import { DeckSchema } from '../schema.ts';
import { parseYamlWith } from '../yaml.ts';

export interface DeckIndexEntry {
  id: string;
  name: string;
  template: string;
  /** Distinct cards in the deck. */
  cards: number;
  /** Physical copies (sum of `count`). */
  copies: number;
  /** Parse or validation error, if the deck file is invalid. */
  error?: string;
}

/** Builds the index from glob results keyed by path (`/decks/<id>/deck.yaml` or `decks/<id>/deck.yaml`). */
export function buildDeckIndex(raw: Record<string, string>): DeckIndexEntry[] {
  const out: DeckIndexEntry[] = [];
  for (const [path, text] of Object.entries(raw)) {
    const m = /(?:^|\/)decks\/([^/]+)\/deck\.ya?ml$/.exec(path);
    if (!m) continue;
    const id = m[1]!;
    const file = `decks/${id}/deck.yaml`;
    try {
      const def = parseYamlWith(file, text, DeckSchema);
      out.push({
        id,
        name: def.name ?? id,
        template: def.template,
        cards: def.cards.length,
        copies: def.cards.reduce((n, c) => n + (c.count ?? 1), 0),
      });
    } catch (err) {
      const message = err instanceof CardForgeError ? err.message : String(err);
      out.push({ id, name: id, template: '', cards: 0, copies: 0, error: message });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
