/**
 * Deck index for the gallery home page, built from raw `decks/<id>/deck.yaml` texts.
 * The browser entry feeds it from `import.meta.glob('/decks/*\/deck.yaml')` for committed
 * decks and from the library for published decks (see mergeDeckIndexes); the private
 * library is never part of the index.
 */
import { CardForgeError } from '../errors.ts';
import type { Library, Origin } from '../library.ts';
import { deckStyles } from '../loader.ts';
import { DeckSchema } from '../schema.ts';
import { parseYamlWith } from '../yaml.ts';

export interface DeckIndexEntry {
  id: string;
  name: string;
  /** Where the deck comes from: committed ("public") or the runtime published library. */
  origin: Origin;
  /** Template id (of the default style for a deck with styles). */
  template: string;
  /** Styles (id and label) of a deck with `styles`; absent without. */
  styles?: { id: string; label: string }[];
  /** Distinct cards in the deck. */
  cards: number;
  /** Physical copies (sum of `count`). */
  copies: number;
  /** Parse or validation error, if the deck file is invalid. */
  error?: string;
}

/** Builds the index from glob results keyed by path (`/decks/<id>/deck.yaml` or `decks/<id>/deck.yaml`). */
export function buildDeckIndex(raw: Record<string, string>, origin: Origin = 'public'): DeckIndexEntry[] {
  const out: DeckIndexEntry[] = [];
  for (const [path, text] of Object.entries(raw)) {
    const m = /(?:^|\/)decks\/([^/]+)\/deck\.ya?ml$/.exec(path);
    if (!m) continue;
    const id = m[1]!;
    const file = `decks/${id}/deck.yaml`;
    try {
      const def = parseYamlWith(file, text, DeckSchema);
      const styles = deckStyles(def);
      const main = styles.find((s) => s.id === def.defaultStyle) ?? styles[0];
      out.push({
        id,
        name: def.name ?? id,
        origin,
        template: main?.template ?? def.template!,
        ...(styles.length ? { styles: styles.map((s) => ({ id: s.id, label: s.label })) } : {}),
        cards: def.cards.length,
        copies: def.cards.reduce((n, c) => n + (c.count ?? 1), 0),
      });
    } catch (err) {
      const message = err instanceof CardForgeError ? err.message : String(err);
      out.push({ id, name: id, origin, template: '', cards: 0, copies: 0, error: message });
    }
  }
  return sortIndex(out);
}

function sortIndex(entries: DeckIndexEntry[]): DeckIndexEntry[] {
  return entries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Merges indexes; on a duplicate deck id the entry of the earlier index wins (public before published). */
export function mergeDeckIndexes(...indexes: DeckIndexEntry[][]): DeckIndexEntry[] {
  const byId = new Map<string, DeckIndexEntry>();
  for (const index of indexes) for (const e of index) if (!byId.has(e.id)) byId.set(e.id, e);
  return sortIndex([...byId.values()]);
}

/**
 * Index of the published decks in `library` (decks whose deck.yaml has origin "published";
 * a published deck.yaml shadowed by a committed one is not listed). A deck.yaml that cannot
 * be fetched is listed with an error.
 */
export async function publishedDeckIndex(library: Library): Promise<DeckIndexEntry[]> {
  const raw: Record<string, string> = {};
  const failed: DeckIndexEntry[] = [];
  await Promise.all(
    library.deckIds('published').map(async (id) => {
      const path = `decks/${id}/deck.yaml`;
      try {
        raw[path] = await library.text(path);
      } catch (err) {
        const message = err instanceof CardForgeError ? err.message : String(err);
        failed.push({ id, name: id, origin: 'published', template: '', cards: 0, copies: 0, error: message });
      }
    }),
  );
  return sortIndex([...buildDeckIndex(raw, 'published'), ...failed]);
}
