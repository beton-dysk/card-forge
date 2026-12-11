/**
 * Hash routes of the studio (pure, unit-tested in tests/studio-game-ui.test.ts).
 *
 * | Hash | View |
 * |---|---|
 * | `#/` (`?design=<id>`: „Użyj w grze” of a new design) | home: Gry, Wygląd kart, Zaawansowane |
 * | `#/designs` (`?generate=photo\|description`, `&style=<label>`) | Wygląd kart (designs); `generate` opens the design generator (`style`: its name goes into the prompt) |
 * | `#/game/<g>` | game: its elements |
 * | `#/game/<g>/gallery` | game: every card of every element |
 * | `#/game/<g>/export` | game: PNG, TTS, PDF |
 * | `#/game/<g>/settings` | game: name, variables, publishing |
 * | `#/game/<g>/new-element` (`?design=<id>`, `&set=<set>`) | new element: kind, name, set (default: the workshop), look, fields |
 * | `#/game/<g>/element/<e>` | element: Dane (the sheet) |
 * | `#/game/<g>/element/<e>/gallery` | element: Dane as a gallery with the art panel |
 * | `#/game/<g>/element/<e>/fields` | element: Pola |
 * | `#/game/<g>/element/<e>/look` | element: Wygląd |
 * | `#/decks`, `#/deck/<id>` | decks; a deck opens as a sheet |
 * | `#/deck/<id>/form` | the same deck in the card form |
 * | `#/deck/<id>/gallery` | the same deck as a gallery with the art panel |
 * | `#/templates`, `#/template/<id>` | Zaawansowane |
 *
 * An element is a card type of game.yaml (`types[]`). Hashes of the earlier studio still
 * work; they are rewritten to the current ones (see `redirect`):
 * `#/games` -> `#/`, `#/game/<g>/new-type` -> `new-element`,
 * `#/game/<g>/type/<t>` -> `element/<t>/fields`, `#/game/<g>/type/<t>/cards` -> `element/<t>`.
 */
import type { GameTypeKind } from '../../src/game-schema.ts';

export type GameTab = 'elements' | 'gallery' | 'export' | 'settings';
export type ElementTab = 'data' | 'fields' | 'look';
export type Generate = 'photo' | 'description';

export type Route =
  | { view: 'home'; design?: string }
  | { view: 'designs'; generate?: Generate; style?: string }
  | { view: 'game'; game: string; tab: GameTab }
  | { view: 'new-element'; game: string; design?: string; set?: string }
  | { view: 'element'; game: string; element: string; tab: ElementTab; gallery?: true }
  | { view: 'decks' }
  | { view: 'deck'; deck: string; form?: true; gallery?: true }
  | { view: 'templates' }
  | { view: 'template'; template: string };

const enc = encodeURIComponent;

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const GAME_TABS: readonly GameTab[] = ['gallery', 'export', 'settings'];
const ELEMENT_TABS: Record<string, ElementTab> = { fields: 'fields', look: 'look' };

/** The route of a hash, and the current hash to show instead when it is an old one. */
export function parseHash(hash: string): { route: Route; redirect?: string } {
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  const params = new URLSearchParams(query);
  const parts = path.split('/').filter((p, i, all) => p !== '' || i < all.length - 1).map(decode);
  const [head, a, b, c, d] = parts;
  const design = params.get('design') || undefined;
  const set = params.get('set') || undefined;
  const route = ((): Route => {
    if (head === 'game' && a) {
      if (b === 'new-type' || b === 'new-element') return { view: 'new-element', game: a, ...(design ? { design } : {}), ...(set ? { set } : {}) };
      if ((b === 'type' || b === 'element') && c) {
        const tab: ElementTab = b === 'type' ? (d === 'cards' ? 'data' : 'fields') : (ELEMENT_TABS[d ?? ''] ?? 'data');
        return { view: 'element', game: a, element: c, tab, ...(b === 'element' && d === 'gallery' ? { gallery: true as const } : {}) };
      }
      return { view: 'game', game: a, tab: GAME_TABS.find((t) => t === b) ?? 'elements' };
    }
    if (head === 'designs') {
      const generate = params.get('generate');
      const style = params.get('style')?.trim();
      return { view: 'designs', ...(generate === 'photo' || generate === 'description' ? { generate } : {}), ...(generate && style ? { style } : {}) };
    }
    if (head === 'decks') return { view: 'decks' };
    if (head === 'deck' && a) return { view: 'deck', deck: a, ...(b === 'form' ? { form: true as const } : {}), ...(b === 'gallery' ? { gallery: true as const } : {}) };
    if (head === 'templates') return { view: 'templates' };
    if (head === 'template' && a) return { view: 'template', template: a };
    return { view: 'home', ...(design ? { design } : {}) };
  })();
  const old = head === 'games' || (head === 'game' && (b === 'new-type' || b === 'type'));
  return old ? { route, redirect: routeHash(route) } : { route };
}

/** The hash of a route (the inverse of parseHash). */
export function routeHash(route: Route): string {
  switch (route.view) {
    case 'home':
      return route.design ? `#/?design=${enc(route.design)}` : '#/';
    case 'designs':
      return route.generate ? `#/designs?generate=${route.generate}${route.style ? `&style=${enc(route.style)}` : ''}` : '#/designs';
    case 'game':
      return gameHash(route.game, route.tab);
    case 'new-element':
      return newElementHash(route.game, route.design, route.set);
    case 'element':
      return route.gallery ? `${elementHash(route.game, route.element)}/gallery` : elementHash(route.game, route.element, route.tab);
    case 'decks':
      return '#/decks';
    case 'deck':
      return `#/deck/${enc(route.deck)}${route.form ? '/form' : route.gallery ? '/gallery' : ''}`;
    case 'templates':
      return '#/templates';
    case 'template':
      return `#/template/${enc(route.template)}`;
  }
}

export function gameHash(game: string, tab: GameTab = 'elements'): string {
  return `#/game/${enc(game)}${tab === 'elements' ? '' : `/${tab}`}`;
}

export function elementHash(game: string, element: string, tab: ElementTab = 'data'): string {
  return `#/game/${enc(game)}/element/${enc(element)}${tab === 'data' ? '' : `/${tab}`}`;
}

/** `set`: the set the new element starts in (default: the workshop). */
export function newElementHash(game: string, design?: string, set?: string): string {
  const query = [design ? `design=${enc(design)}` : '', set ? `set=${enc(set)}` : ''].filter(Boolean).join('&');
  return `#/game/${enc(game)}/new-element${query ? `?${query}` : ''}`;
}

/** Polish names of the element kinds (`kind` of a type in game.yaml, src/schema.ts). */
export const ELEMENT_KINDS: Record<GameTypeKind, string> = { cards: 'Karty', tokens: 'Żetony', board: 'Plansza', other: 'Inne' };

export function elementKindLabel(kind: string | undefined): string {
  return ELEMENT_KINDS[(kind ?? 'cards') as GameTypeKind] ?? ELEMENT_KINDS.cards;
}
