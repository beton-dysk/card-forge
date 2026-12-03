/**
 * Hash routes of the gallery: `#/`, `#/deck/<id>`, `#/deck/<id>/<card id>`, each deck route
 * optionally with `?style=<style>` for a deck with styles. A query string link
 * (`?deck=<id>[&card=<card id>][&style=<style>]`) is accepted too (see parseLocation).
 */

export type Route =
  | { view: 'home' }
  | { view: 'deck'; deck: string; style?: string }
  | { view: 'card'; deck: string; card: string; style?: string };

function decode(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#\/?/, '');
  const q = raw.indexOf('?');
  const parts = (q < 0 ? raw : raw.slice(0, q)).split('/').filter(Boolean).map(decode);
  const style = q < 0 ? null : new URLSearchParams(raw.slice(q + 1)).get('style');
  if (parts[0] === 'deck' && parts[1]) {
    const extra = style ? { style } : {};
    return parts[2] ? { view: 'card', deck: parts[1], card: parts[2], ...extra } : { view: 'deck', deck: parts[1], ...extra };
  }
  return { view: 'home' };
}

/**
 * The route of a page URL: a query string link `?deck=<id>[&card=<id>][&style=<id>]` wins
 * over the hash, so such links can be shared; the gallery then rewrites the URL to the hash form.
 */
export function parseLocation(search: string, hash: string): { route: Route; fromQuery: boolean } {
  const params = new URLSearchParams(search);
  const deck = params.get('deck');
  if (!deck) return { route: parseRoute(hash), fromQuery: false };
  const card = params.get('card');
  const style = params.get('style');
  const extra = style ? { style } : {};
  return { route: card ? { view: 'card', deck, card, ...extra } : { view: 'deck', deck, ...extra }, fromQuery: true };
}

export function routeHref(route: Route): string {
  if (route.view === 'home') return '#/';
  const style = route.style ? `?style=${encodeURIComponent(route.style)}` : '';
  const deck = `#/deck/${encodeURIComponent(route.deck)}`;
  return route.view === 'deck' ? `${deck}${style}` : `${deck}/${encodeURIComponent(route.card)}${style}`;
}
