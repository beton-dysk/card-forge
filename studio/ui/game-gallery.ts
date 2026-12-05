/**
 * Galeria of a game (`#/game/<game>/gallery`): every card of every element rendered in a grid,
 * grouped by element, in the style shown (the switcher re-renders it in another style). Tap a card to enlarge it (a dialog with the previous/next card; arrow
 * keys work too). Read only: the cards are edited in the element's tab Dane.
 */
import type { LoadedDeck, LoadedTemplate } from '../../src/loader.ts';
import type { CardData } from '../../src/schema.ts';
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { button, cardsLabel, h } from './dom.ts';
import { cardElement, loadTypeAssets } from './game-render.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { gameHead } from './nav.ts';
import { elementHash, elementKindLabel } from './routes.ts';
import type { ViewContext } from './view.ts';

interface Shown {
  element: string;
  template: LoadedTemplate;
  deck: LoadedDeck;
  card: CardData;
}

export async function gameGalleryView(gameId: string, ctx: ViewContext): Promise<HTMLElement> {
  const [view, lib] = await Promise.all([api.game(gameId), loadStudioLibrary()]);
  const head = gameHead({ id: gameId, name: view.game?.name ?? gameId, private: view.game?.private }, 'gallery', styleSwitcher(gameId, view, ctx));
  const style = shownStyle(gameId, view.game?.styles ?? {});
  const all: Shown[] = [];
  const sections: HTMLElement[] = [];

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

  for (const t of view.types) {
    const title = h('h2', {}, h('a', { href: elementHash(gameId, t.id) }, t.name), h('span', { class: 'badge kind' }, elementKindLabel(t.kind)));
    const section = h('section', { class: 'gallery-element' }, title);
    section.dataset.element = t.id;
    if (!t.designs[style.id]) {
      section.append(missingDesign(gameId, t.id, style));
      sections.push(section);
      continue;
    }
    const { template, deck } = await loadTypeAssets(lib, gameId, t.id, style.id);
    if (!template || !deck?.cards.length) {
      section.append(h('p', { class: 'muted' }, template ? 'Brak kart.' : 'Element nie ma jeszcze zbudowanego wyglądu w tym stylu.'));
      sections.push(section);
      continue;
    }
    section.append(h('p', { class: 'muted small' }, cardsLabel(deck.cards.length)));
    const grid = h('ul', { class: 'gallery-grid' });
    for (const card of deck.cards) {
      const index = all.push({ element: t.name, template, deck, card }) - 1;
      const b = h('button', { type: 'button', class: 'gallery-card', title: `Powiększ: ${card.id}` }, cardElement(template, card, 'trim', deck.resolveAsset));
      b.dataset.card = card.id;
      b.addEventListener('click', () => show(index));
      grid.append(h('li', {}, b, h('span', { class: 'gallery-label' }, `${card.id}${card.count !== 1 ? ` ×${card.count}` : ''}`)));
    }
    section.append(grid);
    sections.push(section);
  }

  return h(
    'main',
    { class: 'page with-assistant gallery-page' },
    h(
      'div',
      {},
      ...head,
      view.types.length ? h('p', { class: 'lead' }, 'Wszystkie karty gry. Dotknij karty, aby ją powiększyć.') : h('p', { class: 'muted' }, 'Gra nie ma jeszcze elementów.'),
      ...sections,
      dialog,
    ),
    assistantPanel({ view: 'game', game: gameId, refresh: ctx.rerender }),
  );
}
