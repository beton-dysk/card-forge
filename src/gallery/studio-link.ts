/**
 * Links from the gallery into the studio (served under /studio/ on the same host). Pure, so
 * it is unit-tested (tests/gallery.test.ts).
 *
 * A published deck came from the studio. When it is the deck of a card type
 * (`decks/<game>-<type>`, the game's game.yaml is published with it), it opens in the type's
 * card editor; any other deck opens in the studio's deck editor.
 */
import { parse } from 'yaml';

export const STUDIO_HOME = '/studio/';

export interface PublishedGame {
  id: string;
  types: string[];
}

/** Game ids and their type ids from published `games/<id>/game.yaml` texts (invalid files are skipped). */
export function publishedGames(files: Record<string, string>): PublishedGame[] {
  const out: PublishedGame[] = [];
  for (const [path, text] of Object.entries(files)) {
    const id = /(?:^|\/)games\/([^/]+)\/game\.yaml$/.exec(path)?.[1];
    if (!id) continue;
    try {
      const raw = parse(text) as { types?: { id?: unknown }[] } | null;
      const types = (Array.isArray(raw?.types) ? raw.types : []).map((t) => t?.id).filter((t): t is string => typeof t === 'string');
      out.push({ id, types });
    } catch {
      // Not YAML: not a game the studio can open.
    }
  }
  return out;
}

/** Where „Edytuj w studio” goes for a deck. */
export function studioDeckHref(deck: string, games: readonly PublishedGame[] = []): string {
  for (const g of games) {
    if (!deck.startsWith(`${g.id}-`)) continue;
    const type = deck.slice(g.id.length + 1);
    if (g.types.includes(type)) return `${STUDIO_HOME}#/game/${encodeURIComponent(g.id)}/type/${encodeURIComponent(type)}/cards`;
  }
  return `${STUDIO_HOME}#/deck/${encodeURIComponent(deck)}`;
}
