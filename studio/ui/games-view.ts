/**
 * `#/games` (optionally `?design=<id>`): the studio's games with their card types, where
 * „Użyj w grze” of a new design lands. A type's cards open in the deck editor. With a design
 * chosen, the page says how to give it to a card type: the assistant („gra … ma karty …”,
 * game-setup) picks a listed design, or `design: <id>` in the type of games/<game>/game.yaml.
 * The game workspace with the type wizard replaces this page (docs/studio.md, "Gry i typy kart").
 * UI strings are Polish.
 */
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { cardsLabel, h } from './dom.ts';
import type { ViewContext } from './view.ts';

export async function gamesView(ctx: ViewContext, design?: string): Promise<HTMLElement> {
  const games = await api.games();
  const list = h(
    'ul',
    { class: 'games' },
    ...games.map((g) =>
      h(
        'li',
        {},
        h('strong', {}, g.name),
        h('span', { class: 'muted small' }, ` · ${g.id}${g.private ? ' · prywatna' : ''}`),
        g.problems.length ? h('ul', { class: 'error small' }, ...g.problems.map((p) => h('li', {}, p))) : null,
        h(
          'ul',
          { class: 'small' },
          ...g.types.map((t) =>
            h(
              'li',
              {},
              `${t.name} — `,
              t.design ? `wygląd ${t.design}${design && t.design === design ? ' (ten)' : ''}` : h('em', {}, 'bez wyglądu'),
              ' · ',
              t.cards ? h('a', { href: `#/deck/${encodeURIComponent(t.deck)}` }, cardsLabel(t.cards)) : 'brak kart',
            ),
          ),
        ),
      ),
    ),
  );
  const banner = design
    ? h(
        'section',
        { class: 'design-banner' },
        h('p', {}, h('strong', {}, `Wybrany wygląd: ${design}. `), 'Przypisz go typowi karty: napisz asystentowi, jakie karty ma gra, i podaj ten wygląd, np. ', h('em', {}, `„gra Bomb Busters ma karty kabli z numerem 1-12 w kolorach niebieski, żółty, czerwony, na wyglądzie ${design}”`), '.'),
        h('p', { class: 'muted small' }, `Można też wpisać design: ${design} w typie karty w pliku games/<gra>/game.yaml. `, h('a', { href: `#/template/${encodeURIComponent(design)}` }, 'Otwórz wygląd')),
      )
    : null;
  return h(
    'main',
    { class: 'page with-assistant' },
    h(
      'div',
      {},
      h('h1', {}, 'Gry'),
      h('p', { class: 'lead' }, 'Gra ma zmienne (np. kolor) i typy kart; każdy typ to wygląd z przypisanymi polami. Karty typu edytujesz w jego talii.'),
      banner,
      games.length ? list : h('p', {}, 'Brak gier w studiu. Opisz grę asystentowi, a przygotuje jej plik.'),
    ),
    assistantPanel({ view: 'games', template: design, refresh: ctx.rerender }),
  );
}
