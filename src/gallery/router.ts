/** Hash routes of the gallery: `#/`, `#/deck/<id>`, `#/deck/<id>/<card id>`. */

export type Route =
  | { view: 'home' }
  | { view: 'deck'; deck: string }
  | { view: 'card'; deck: string; card: string };

export function parseRoute(hash: string): Route {
  const parts = hash
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts[0] === 'deck' && parts[1]) {
    return parts[2] ? { view: 'card', deck: parts[1], card: parts[2] } : { view: 'deck', deck: parts[1] };
  }
  return { view: 'home' };
}

export function routeHref(route: Route): string {
  switch (route.view) {
    case 'home':
      return '#/';
    case 'deck':
      return `#/deck/${encodeURIComponent(route.deck)}`;
    case 'card':
      return `#/deck/${encodeURIComponent(route.deck)}/${encodeURIComponent(route.card)}`;
  }
}
