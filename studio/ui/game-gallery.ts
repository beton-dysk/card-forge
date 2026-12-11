/**
 * Galeria of a game (`#/game/<game>/gallery`): every card of every element rendered in a grid,
 * grouped by element, in the style shown (the switcher re-renders it in another style). The
 * set filter picks which sets are shown (the base game at first; expansions and the workshop
 * by ticking them; a card's own `set`, else its element's). Tap a card to enlarge it (a dialog
 * with the previous/next card; arrow keys work too). Read only: the cards are edited in the
 * element's tab Dane.
 */
import type { LoadedDeck, LoadedTemplate } from '../../src/loader.ts';
import { type CardData } from '../../src/schema.ts';
import { selectedCards } from '../../src/game-schema.ts';
import { api, type TypeStatus } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { button, cardsLabel, h } from './dom.ts';
import { cardElement, loadTypeAssets } from './game-render.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { gameHead } from './nav.ts';
import { setCounts } from './game-model.ts';
import { setFilter, shownSets } from './set-filter.ts';
import { elementHash, elementKindLabel } from './routes.ts';
import type { ViewContext } from './view.ts';

interface Shown {
  element: string;
  template: LoadedTemplate;
  deck: LoadedDeck;
  card: CardData;
}

export async function gameGalleryView(gameId: string, ctx: ViewContext): Promise<HTMLElement> {
  const view = await api.game(gameId);
  const lib = await loadStudioLibrary();
  const head = gameHead({ id: gameId, name: view.game?.name ?? gameId, private: view.game?.private }, 'gallery', styleSwitcher(gameId, view, ctx));
  const style = shownStyle(gameId, view.game?.styles ?? {});
  const all: Shown[] = [];
  const grid = h('div', { class: 'gallery-sets' });

  /* ------------------------------------------------------------ enlarged card */

  const big = h('div', { class: 'lightbox-card' });
  const caption = h('p', { class: 'lightbox-caption' });
  const dialog = h('dialog', { class: 'lightbox', ariaLabel: 'Powiększona karta' });
  let at = -1;
  const show = (i: number) => {
    if (!all.length) return;
    at = (i + all.length) % all.length;
    const s = all[at]!;
    big.replaceChildren(cardElement(s.template, s.card, 'trim', s.deck.resolveAsset));
    caption.textContent = `${s.element} · ${s.card.id}${s.card.count !== 1 ? ` ×${s.card.count}` : ''} (${at + 1}/${all.length})`;
    if (!dialog.open) dialog.showModal();
  };
  dialog.append(
    big,
    caption,
    h(
      'div',
      { class: 'controls' },
      button('← Poprzednia', () => show(at - 1)),
      button('Następna →', () => show(at + 1)),
      button('Zamknij', () => dialog.close(), { class: 'primary' }),
    ),
  );
  // A tap on the backdrop (outside the dialog's box) closes it.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') show(at - 1);
    else if (e.key === 'ArrowRight') show(at + 1);
  });

  /* ------------------------------------------------------------ grid */

  // Each element's look and cards in the style, loaded once; the filter only re-draws.
  const loaded: { t: TypeStatus; template: LoadedTemplate | null; deck: LoadedDeck | null }[] = [];
  for (const t of view.types) {
    loaded.push({ t, ...(t.designs[style.id] ? await loadTypeAssets(lib, gameId, t.id, style.id) : { template: null, deck: null }) });
  }

  const render = (picked: Set<string>) => {
    all.length = 0;
    const sections: HTMLElement[] = [];
    for (const { t, template, deck } of loaded) {
      const cards = view.game ? selectedCards(view.game, t, deck?.cards ?? [], picked) : [];
      // An element with nothing in the ticked sets is left out (it may have cards elsewhere).
      if (!picked.has(t.set) && !cards.length) continue;
      const title = h('h2', {}, h('a', { href: elementHash(gameId, t.id) }, t.name), h('span', { class: 'badge kind' }, elementKindLabel(t.kind)));
      const section = h('section', { class: 'gallery-element' }, title);
      section.dataset.element = t.id;
      sections.push(section);
      if (!t.designs[style.id]) {
        section.append(missingDesign(gameId, t.id, style));
        continue;
      }
      if (!template || !cards.length) {
        section.append(h('p', { class: 'muted' }, template ? (deck?.cards.length ? 'Brak kart w zaznaczonych zestawach.' : 'Brak kart.') : 'Element nie ma jeszcze zbudowanego wyglądu w tym stylu.'));
        continue;
      }
      section.append(h('p', { class: 'muted small' }, cardsLabel(cards.length)));
      const list = h('ul', { class: 'gallery-grid' });
      for (const card of cards) {
        const index = all.push({ element: t.name, template, deck: deck!, card }) - 1;
        const b = h('button', { type: 'button', class: 'gallery-card', title: `Powiększ: ${card.id}` }, cardElement(template, card, 'trim', deck!.resolveAsset));
        b.dataset.card = card.id;
        b.addEventListener('click', () => show(index));
        list.append(h('li', {}, b, h('span', { class: 'gallery-label' }, `${card.id}${card.count !== 1 ? ` ×${card.count}` : ''}`)));
      }
      section.append(list);
    }
    grid.replaceChildren(...(sections.length ? sections : [h('p', { class: 'muted' }, 'W zaznaczonych zestawach nie ma elementów ani kart.')]));
  };
  render(shownSets(gameId));
  const cardsPerSet = Object.fromEntries(Object.entries(setCounts(view.types)).map(([set, n]) => [set, n.cards]));
  const filter = view.game ? setFilter(gameId, view.game.expansions, render, cardsPerSet) : null;

  return h(
    'main',
    { class: 'page with-assistant gallery-page' },
    h(
      'div',
      {},
      ...head,
      view.types.length ? h('p', { class: 'lead' }, 'Karty gry w zaznaczonych zestawach. Dotknij karty, aby ją powiększyć.') : h('p', { class: 'muted' }, 'Gra nie ma jeszcze elementów.'),
      view.types.length ? filter : null,
      grid,
      dialog,
    ),
    assistantPanel({ view: 'game', game: gameId, refresh: ctx.rerender }),
  );
}
