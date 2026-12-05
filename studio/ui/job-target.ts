/**
 * Where „Otwórz” goes after an assistant job (pure, unit-tested): the object the job created
 * or changed, from its files and the plan's target.
 *
 * | Changed file | Opens |
 * |---|---|
 * | games/<g>/game.yaml | the game page |
 * | decks/<g>-<t>/... of a card type | the element's cards (tab Dane) |
 * | decks/<d>/... | the deck editor |
 * | templates/<t>/... | the design (template editor) |
 */
import { elementHash } from './routes.ts';

export interface JobTarget {
  /** Hash route, e.g. `#/game/bomb-busters`. */
  hash: string;
  /** What it is, Polish (button text „Otwórz <label>”). */
  label: string;
}

export interface KnownTypes {
  /** Game id -> its card type ids. */
  [game: string]: readonly string[];
}

const enc = encodeURIComponent;

/** The card type a deck id belongs to (`<game>-<type>`), if any. */
export function typeOfDeck(deck: string, games: KnownTypes): { game: string; type: string } | undefined {
  for (const [game, types] of Object.entries(games)) {
    if (!deck.startsWith(`${game}-`)) continue;
    const type = deck.slice(game.length + 1);
    if (types.includes(type)) return { game, type };
  }
  return undefined;
}

/** The card editor of a card type (the element page, tab Dane). */
export function cardsHash(game: string, type: string): string {
  return elementHash(game, type);
}

export function jobTarget(
  files: readonly string[],
  target: { deck?: string; template?: string; game?: string; type?: string } = {},
  games: KnownTypes = {},
): JobTarget | undefined {
  const game = files.map((f) => /^games\/([^/]+)\/game\.yaml$/.exec(f)?.[1]).find(Boolean);
  if (game) return { hash: `#/game/${enc(game)}`, label: 'grę' };
  const deck = files.map((f) => /^decks\/([^/]+)\//.exec(f)?.[1]).find(Boolean);
  if (deck) {
    const type = (target.game && target.type && deck === `${target.game}-${target.type}` ? { game: target.game, type: target.type } : undefined) ?? typeOfDeck(deck, games);
    if (type) return { hash: cardsHash(type.game, type.type), label: 'karty' };
    return { hash: `#/deck/${enc(deck)}`, label: 'talię' };
  }
  const template = files.map((f) => /^templates\/([^/]+)\//.exec(f)?.[1]).find(Boolean);
  if (template) return { hash: `#/template/${enc(template)}`, label: 'wygląd' };
  return undefined;
}
