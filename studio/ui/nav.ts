/**
 * Navigation parts of the game and element pages: breadcrumbs (Gry › <gra> › <element>), the
 * style switcher (game-style.ts, under the title) and tabs. Game tabs: Elementy, Galeria,
 * Eksport, Ustawienia; element tabs: Dane, Pola, Wygląd.
 */
import { h } from './dom.ts';
import { elementHash, elementKindLabel, gameHash, type ElementTab, type GameTab } from './routes.ts';

export interface Crumb {
  label: string;
  /** Omitted for the current page. */
  href?: string;
}

export function breadcrumbs(crumbs: readonly Crumb[]): HTMLElement {
  const nav = h('nav', { class: 'crumb', ariaLabel: 'Okruszki' });
  crumbs.forEach((c, i) => {
    if (i) nav.append(h('span', { class: 'sep', ariaHidden: 'true' }, ' › '));
    if (c.href) nav.append(h('a', { href: c.href }, c.label));
    else {
      const here = h('span', {}, c.label);
      here.setAttribute('aria-current', 'page');
      nav.append(here);
    }
  });
  return nav;
}

export function tabs(label: string, items: readonly { label: string; href: string; active: boolean }[]): HTMLElement {
  const nav = h('nav', { class: 'tabs', ariaLabel: label });
  for (const item of items) {
    const a = h('a', { href: item.href, class: 'tab' }, item.label);
    if (item.active) a.setAttribute('aria-current', 'page');
    nav.append(a);
  }
  return nav;
}

const GAME_TABS: { tab: GameTab; label: string }[] = [
  { tab: 'elements', label: 'Elementy' },
  { tab: 'gallery', label: 'Galeria' },
  { tab: 'export', label: 'Eksport' },
  { tab: 'settings', label: 'Ustawienia' },
];

const ELEMENT_TABS: { tab: ElementTab; label: string }[] = [
  { tab: 'data', label: 'Dane' },
  { tab: 'fields', label: 'Pola' },
  { tab: 'look', label: 'Wygląd' },
];

/** Breadcrumbs, title (with the style switcher) and tabs of a game page. */
export function gameHead(game: { id: string; name: string; private?: boolean }, tab: GameTab, switcher?: HTMLElement | null): HTMLElement[] {
  return [
    breadcrumbs([{ label: 'Gry', href: '#/' }, { label: game.name }]),
    h('div', { class: 'page-title' }, h('h1', {}, game.name, game.private ? h('span', { class: 'badge', title: 'Cudza gra: nigdy nie jest publikowana' }, 'prywatna') : null), switcher),
    tabs('Gra', GAME_TABS.map((t) => ({ label: t.label, href: gameHash(game.id, t.tab), active: t.tab === tab }))),
  ];
}

/** Breadcrumbs, title (with the style switcher) and tabs of an element page. */
export function elementHead(game: { id: string; name: string }, element: { id: string; name: string; kind?: string }, tab: ElementTab, switcher?: HTMLElement | null): HTMLElement[] {
  return [
    breadcrumbs([{ label: 'Gry', href: '#/' }, { label: game.name, href: gameHash(game.id) }, { label: element.name }]),
    h('div', { class: 'page-title' }, h('h1', {}, element.name, h('span', { class: 'badge kind' }, elementKindLabel(element.kind))), switcher),
    tabs('Element', ELEMENT_TABS.map((t) => ({ label: t.label, href: elementHash(game.id, element.id, t.tab), active: t.tab === tab }))),
  ];
}
