/**
 * Studio home (`#/`): „Gry” (each game with a preview card and its elements and cards, plus
 * „Nowa gra” and „Importuj grę”, a game bundle), then „Talie” (each opens as a sheet), „Wygląd kart”
 * (design thumbnails; „Nowy wygląd ze zdjęcia / z opisu” opens the assistant ready for that request, the design generator) and
 * „Zaawansowane” (the raw deck and template views). `#/designs` shows „Wygląd kart” alone.
 */
import { api, ApiError, type DesignInfo, type GameSummary } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { presetAssistant } from './assistant-panel.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import { loadDeck } from '../../src/loader.ts';
import { cardPlaceholder, designCard, loadDesign, typePreview } from './game-render.ts';
import { importGameSection } from './game-import.ts';
import { currentStyle } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { gameHash, newElementHash, type Generate } from './routes.ts';
import type { ViewContext } from './view.ts';

const enc = encodeURIComponent;

export const PHOTO_PROMPT = 'Zrób szablon (wygląd karty) ze zdjęcia karty w załączniku. Rozmiar karty: 63x88 mm.';
export const DESCRIPTION_PROMPT = 'Zaprojektuj ramkę karty: ';

/** The design generator's prompt for a description; with a game style, its name is in it. */
export const descriptionPrompt = (style?: string): string => (style ? `Zaprojektuj ramkę karty w stylu „${style}”: ` : DESCRIPTION_PROMPT);

type Lib = Awaited<ReturnType<typeof loadStudioLibrary>>;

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
      location.hash = gameHash(result.id);
    } catch (err) {
      message.textContent = `${errorText(err)}${err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : ''}`;
      message.hidden = false;
    }
  }, { class: 'primary' });
  name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') create.click();
  });

  const banner = design
    ? h(
        'section',
        { class: 'design-banner' },
        h('p', {}, h('strong', {}, `Wybrany wygląd: ${design}. `), games.length ? 'Zrób z niego element gry:' : 'Utwórz grę (niżej), potem „Nowy element” z tym wyglądem.'),
        games.length
          ? h('div', { class: 'row' }, ...games.map((g) => h('a', { class: 'button', href: newElementHash(g.id, design) }, `${g.name}: nowy element`)))
          : null,
      )
    : null;

  return h(
    'main',
    { class: 'page with-assistant home' },
    h(
      'div',
      {},
      h('h1', {}, 'Gry'),
      banner,
      h('p', { class: 'lead' }, 'Gra ma elementy: karty, żetony, planszę. Element to wygląd ze stałymi polami; jego karty tworzysz w formularzu z podglądem.'),
      h('section', { class: 'home-section' }, games.length ? gameList : h('p', { class: 'muted' }, 'Brak gier. Utwórz pierwszą poniżej.'),
        h('form', { class: 'new-item', onsubmit: (e: Event) => e.preventDefault() }, h('h2', {}, 'Nowa gra'), h('label', {}, 'Nazwa ', name), h('label', { class: 'check' }, priv, ' Cudza gra (prywatna)'), create, message),
        importGameSection(),
      ),
      await decksSection(lib),
      designsSection(designs, lib, 'h2'),
      h(
        'section',
        { class: 'home-section advanced' },
        h('h2', {}, 'Zaawansowane'),
        h('ul', { class: 'links' }, h('li', {}, h('a', { href: '#/templates' }, 'Szablony'), h('span', { class: 'muted' }, ' – edytor template.yaml'))),
      ),
    ),
    assistantPanel({ view: 'home', refresh: ctx.rerender }),
  );
}

/**
 * „Wygląd kart” alone (`#/designs`); `generate` opens the design generator (the assistant,
 * preset), `style` (a game style's name) goes into its prompt.
 */
export async function designsView(ctx: ViewContext, generate?: Generate, style?: string): Promise<HTMLElement> {
  const [designs, lib] = await Promise.all([api.designs().catch((): DesignInfo[] => []), loadStudioLibrary()]);
  // After the view is on the page: the assistant panel must exist to take the request.
  const photo = style ? `${PHOTO_PROMPT} Styl: „${style}”.` : PHOTO_PROMPT;
  if (generate) setTimeout(() => (generate === 'photo' ? presetAssistant(photo, { attach: true }) : presetAssistant(descriptionPrompt(style))), 0);
  return h('main', { class: 'page with-assistant home' }, h('div', {}, designsSection(designs, lib, 'h1')), assistantPanel({ view: 'home', refresh: ctx.rerender }));
}

/** The studio decks, each opening as a sheet. */
async function decksSection(lib: Lib): Promise<HTMLElement> {
  const ids = lib.library.deckIds().filter((d) => lib.sourceOf('decks', d) === 'studio');
  const items = await Promise.all(
    ids.map(async (id) => {
      const deck = await loadDeck(lib.library, id).catch(() => null);
      const meta = deck ? cardsLabel(deck.cards.length) : 'błąd w pliku talii';
      return h('li', {}, h('a', { href: `#/deck/${enc(id)}` }, h('span', { class: 'deck-name' }, deck?.def.name ?? id), h('span', { class: 'deck-meta' }, `${id} · ${meta}`)));
    }),
  );
  return h(
    'section',
    { class: 'home-section home-decks' },
    h('h2', {}, 'Talie'),
    h('p', { class: 'muted' }, 'Talia otwiera się jako arkusz: wiersz to karta, kolumna to pole.'),
    items.length ? h('ul', { class: 'decks' }, ...items) : h('p', { class: 'muted' }, 'Brak talii.'),
    h('p', {}, h('a', { href: '#/decks' }, 'Nowa talia z szablonu')),
  );
}

/** Design thumbnails with the generator buttons. */
function designsSection(designs: DesignInfo[], lib: Lib, heading: 'h1' | 'h2'): HTMLElement {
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

  return h(
    'section',
    { class: 'home-section' },
    h(heading, {}, 'Wygląd kart'),
    h('p', { class: 'muted' }, 'Sam wygląd: ramka, miejsca na tekst, strefy koloru. Element gry przypisuje do nich pola.'),
    h(
      'div',
      { class: 'controls' },
      button('Nowy wygląd ze zdjęcia', () => presetAssistant(PHOTO_PROMPT, { attach: true }), { class: 'primary' }),
      button('Nowy wygląd z opisu', () => presetAssistant(DESCRIPTION_PROMPT)),
    ),
    designs.length ? designList : h('p', { class: 'muted' }, 'Brak wyglądów.'),
  );
}

function gameCard(g: GameSummary, lib: Lib): HTMLElement {
  const cards = g.types.reduce((n, t) => n + t.cards, 0);
  const holder = h('div', { class: 'thumb-card' }, cardPlaceholder(g.types.length ? '…' : 'Brak elementów'));
  // The preview card in the game's shown style (else the first style the element has a look in).
  const style = currentStyle(g.id, g.styles);
  const hasLook = (t: GameSummary['types'][number]) => Object.keys(t.designs).length > 0;
  const first = g.types.find((t) => t.cards > 0 && t.designs[style]) ?? g.types.find((t) => t.cards > 0 && hasLook(t)) ?? g.types.find(hasLook);
  if (first) void typePreview(lib, g.id, first.id, first.designs[style] ? style : Object.keys(g.styles).find((s) => first.designs[s])).then((el) => holder.replaceChildren(el));
  const li = h(
    'li',
    {},
    h(
      'a',
      { href: gameHash(g.id), class: 'game-item' },
      holder,
      h('span', { class: 'deck-name' }, g.name, g.private ? h('span', { class: 'badge' }, 'prywatna') : null),
      h('span', { class: 'deck-meta' }, `${plural(g.types.length, 'element', 'elementy', 'elementów')} · ${cardsLabel(cards)}`),
      g.problems.length ? h('span', { class: 'error small' }, 'błędy w game.yaml') : null,
    ),
  );
  li.dataset.game = g.id;
  return li;
}
