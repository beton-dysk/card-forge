/**
 * Studio home (`#/`): „Gry” (each game with its types and cards and a preview card, plus
 * „Nowa gra”) and „Wygląd” (design thumbnails; „Nowy wygląd ze zdjęcia / z opisu” opens the
 * assistant ready for that request). The raw deck and template views stay under
 * „Zaawansowane”.
 */
import { api, ApiError, type DesignInfo, type GameSummary } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { presetAssistant } from './assistant-panel.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import { cardPlaceholder, designCard, loadDesign, typePreview } from './game-render.ts';
import { loadStudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

const enc = encodeURIComponent;

export const PHOTO_PROMPT = 'Zrób szablon (wygląd karty) ze zdjęcia karty w załączniku. Rozmiar karty: 63x88 mm.';
export const DESCRIPTION_PROMPT = 'Zaprojektuj ramkę karty: ';

/** `design`: a design chosen for a game („Użyj w grze” after the assistant made it). */
export async function homeView(ctx: ViewContext, design?: string): Promise<HTMLElement> {
  const [games, designs, lib] = await Promise.all([api.games(), api.designs().catch((): DesignInfo[] => []), loadStudioLibrary()]);

  /* ------------------------------------------------------------ games */

  const gameList = h('ul', { class: 'game-list' });
  for (const g of games) gameList.append(gameCard(g, lib));

  const name = h('input', { type: 'text', placeholder: 'np. Bomb Busters', autocomplete: 'off' });
  const priv = h('input', { type: 'checkbox' });
  const message = h('p', { class: 'error', hidden: true });
  const create = button('Utwórz grę', async () => {
    const text = name.value.trim();
    message.hidden = true;
    if (!text) {
      message.textContent = 'Podaj nazwę gry.';
      message.hidden = false;
      return;
    }
    try {
      const result = await api.createGame({ name: text, ...(priv.checked ? { private: true } : {}), variables: {}, types: [] });
      location.hash = `#/game/${enc(result.id)}`;
    } catch (err) {
      message.textContent = `${errorText(err)}${err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : ''}`;
      message.hidden = false;
    }
  }, { class: 'primary' });
  name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') create.click();
  });

  /* ------------------------------------------------------------ designs */

  const designList = h('ul', { class: 'design-list' });
  for (const d of designs) {
    const holder = h('div', { class: 'thumb-card' }, cardPlaceholder('…'));
    loadDesign(lib.library, d.id)
      .then((x) => holder.replaceChildren(designCard(x.loaded)))
      .catch(() => holder.replaceChildren(cardPlaceholder('błąd')));
    const label = h('span', { class: 'design-name' }, d.name ?? d.id);
    const meta = h('span', { class: 'muted small' }, `${plural(d.slots.length, 'miejsce', 'miejsca', 'miejsc')}${d.zones.length ? ` · ${plural(d.zones.length, 'strefa', 'strefy', 'stref')} koloru` : ''}`);
    const badges = [d.origin !== 'studio' ? h('span', { class: 'badge' }, d.origin === 'public' ? 'wbudowany' : 'opublikowany') : null, d.traced ? h('span', { class: 'badge', title: 'Odrysowany ze zdjęcia: zostaje prywatny' }, 'ze zdjęcia') : null];
    const item = d.origin === 'studio' ? h('a', { href: `#/template/${enc(d.id)}`, class: 'design-item' }, holder, label, meta, ...badges) : h('div', { class: 'design-item' }, holder, label, meta, ...badges);
    const li = h('li', {}, item);
    li.dataset.design = d.id;
    designList.append(li);
  }

  const banner = design
    ? h(
        'section',
        { class: 'design-banner' },
        h('p', {}, h('strong', {}, `Wybrany wygląd: ${design}. `), games.length ? 'Zrób z niego typ karty w grze:' : 'Utwórz grę (niżej), potem „Nowy typ karty” z tym wyglądem.'),
        games.length
          ? h('div', { class: 'row' }, ...games.map((g) => h('a', { class: 'button', href: `#/game/${enc(g.id)}/new-type?design=${enc(design)}` }, `${g.name}: nowy typ karty`)))
          : null,
      )
    : null;

  return h(
    'main',
    { class: 'page with-assistant home' },
    h(
      'div',
      {},
      h('h1', {}, 'Studio kart'),
      banner,
      h('p', { class: 'lead' }, 'Wygląd karty robisz raz (ze zdjęcia albo z opisu). Gra ma typy kart: każdy typ to wygląd ze stałymi polami. Karty tworzysz w formularzu z podglądem.'),
      h('section', { class: 'home-section' }, h('h2', {}, 'Gry'), games.length ? gameList : h('p', { class: 'muted' }, 'Brak gier. Utwórz pierwszą poniżej.'),
        h('form', { class: 'new-item', onsubmit: (e: Event) => e.preventDefault() }, h('h2', {}, 'Nowa gra'), h('label', {}, 'Nazwa ', name), h('label', { class: 'check' }, priv, ' Cudza gra (prywatna)'), create, message),
      ),
      h(
        'section',
        { class: 'home-section' },
        h('h2', {}, 'Wygląd kart'),
        h('p', { class: 'muted' }, 'Sam wygląd: ramka, miejsca na tekst, strefy koloru. Typ karty w grze przypisuje do nich pola.'),
        h(
          'div',
          { class: 'controls' },
          button('Nowy wygląd ze zdjęcia', () => presetAssistant(PHOTO_PROMPT, { attach: true }), { class: 'primary' }),
          button('Nowy wygląd z opisu', () => presetAssistant(DESCRIPTION_PROMPT)),
        ),
        designs.length ? designList : h('p', { class: 'muted' }, 'Brak wyglądów.'),
      ),
      h(
        'section',
        { class: 'home-section advanced' },
        h('h2', {}, 'Zaawansowane'),
        h('ul', { class: 'links' }, h('li', {}, h('a', { href: '#/decks' }, 'Talie'), h('span', { class: 'muted' }, ' – wszystkie talie studia jako pliki (także talie typów kart)')), h('li', {}, h('a', { href: '#/templates' }, 'Szablony'), h('span', { class: 'muted' }, ' – edytor template.yaml'))),
      ),
    ),
    assistantPanel({ view: 'home', refresh: ctx.rerender }),
  );
}

function gameCard(g: GameSummary, lib: Awaited<ReturnType<typeof loadStudioLibrary>>): HTMLElement {
  const cards = g.types.reduce((n, t) => n + t.cards, 0);
  const holder = h('div', { class: 'thumb-card' }, cardPlaceholder(g.types.length ? '…' : 'Brak typów'));
  const first = g.types.find((t) => t.cards > 0 && t.design) ?? g.types.find((t) => t.design);
  if (first) void typePreview(lib, g.id, first.id).then((el) => holder.replaceChildren(el));
  const li = h(
    'li',
    {},
    h(
      'a',
      { href: `#/game/${enc(g.id)}`, class: 'game-item' },
      holder,
      h('span', { class: 'deck-name' }, g.name, g.private ? h('span', { class: 'badge' }, 'prywatna') : null),
      h('span', { class: 'deck-meta' }, `${plural(g.types.length, 'typ kart', 'typy kart', 'typów kart')} · ${cardsLabel(cards)}`),
      g.problems.length ? h('span', { class: 'error small' }, 'błędy w game.yaml') : null,
    ),
  );
  li.dataset.game = g.id;
  return li;
}
