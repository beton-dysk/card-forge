/**
 * Gallery: the static site served by nginx. Hash routing, no backend.
 *
 * - `#/`: committed decks (build-time index from decks/*\/deck.yaml) with card counts,
 * - `#/deck/<id>`: grid of cards in trim mode, card size slider, text filter,
 * - `#/deck/<id>/<card>`: one large card, mode toggle, reference opacity, render report,
 *   the card's YAML and prev/next navigation.
 *
 * A deck with styles gets a style switcher on both deck views; the style is kept in the
 * route (`#/deck/<id>?style=<style>`). `?deck=<id>&style=<style>` links are rewritten to it.
 *
 * The home page lists committed decks and the decks of the runtime published library
 * (`/published/`, fetched at startup; see src/browser-library.ts), the latter with a small
 * badge. On the dev server a deck from the private library still opens by URL
 * (`#/deck/<id>`), because the library there includes it, but it is never listed.
 * UI strings are Polish (the users' language).
 */
import { stringify } from 'yaml';
import {
  CardForgeError,
  defineCfCard,
  loadDeck,
  loadTemplate,
  validateDeck,
  type CfCardElement,
  type LoadedDeck,
  type LoadedTemplate,
  type Problem,
  type RenderMode,
  type RenderReport,
} from '../index.ts';
import { includesPrivate, library, publishedReady } from '../browser-library.ts';
import { textLines } from '../debug.ts';
import { buildDeckIndex, mergeDeckIndexes, publishedDeckIndex, type DeckIndexEntry } from './deck-index.ts';
import { parseLocation, routeHref, type Route } from './router.ts';
import { publishedGames, STUDIO_HOME, studioDeckHref } from './studio-link.ts';
import './gallery.css';

declare global {
  interface Window {
    cardForge: {
      /** Resolves with the render reports of the current view once its cards are ready. */
      ready: Promise<RenderReport[]>;
      textLines: typeof textLines;
      library: typeof library;
    };
  }
}

const publicDeckIndex = buildDeckIndex(
  import.meta.glob<string>('/decks/*/deck.yaml', { query: '?raw', import: 'default', eager: true }),
);

let deckIndexPromise: Promise<DeckIndexEntry[]> | null = null;

/** Committed and published decks (committed ones win on a duplicate id). */
function deckIndex(): Promise<DeckIndexEntry[]> {
  deckIndexPromise ??= publishedReady
    .then(() => publishedDeckIndex(library))
    .then(
      (published) => mergeDeckIndexes(publicDeckIndex, published),
      (err: unknown) => {
        console.warn('published decks unavailable', err);
        return publicDeckIndex;
      },
    );
  return deckIndexPromise;
}

const MODES: { mode: RenderMode; label: string }[] = [
  { mode: 'trim', label: 'Przycięcie' },
  { mode: 'bleed', label: 'Ze spadem' },
  { mode: 'debug', label: 'Debug' },
];

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(`cf-gallery:${key}`);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(`cf-gallery:${key}`, value);
    } catch {
      // Storage unavailable (private mode): settings just do not persist.
    }
  },
};

defineCfCard();
const app = document.querySelector<HTMLElement>('#app')!;

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { class?: string; style?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, style, ...rest } = props;
  if (cls) el.className = cls;
  if (style) el.setAttribute('style', style);
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

const link = (route: Route, ...children: Child[]) => h('a', { href: routeHref(route) }, ...children);

function errorText(err: unknown): string {
  return err instanceof CardForgeError ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = n === 1 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  return `${n} ${word}`;
}
const cardsLabel = (n: number) => plural(n, 'karta', 'karty', 'kart');
const copiesLabel = (n: number) => plural(n, 'egzemplarz', 'egzemplarze', 'egzemplarzy');

/* ------------------------------------------------------------- loading */

interface DeckBundle {
  deck: LoadedDeck;
  template: LoadedTemplate;
  problems: Problem[];
}

const bundles = new Map<string, Promise<DeckBundle>>();

/** Loads a deck in a style (default style when not given) with its template and problems. */
function loadBundle(id: string, style: string | undefined): Promise<DeckBundle> {
  const key = `${id}\n${style ?? ''}`;
  let p = bundles.get(key);
  if (!p) {
    p = (async () => {
      const deck = await loadDeck(library, id, { style });
      const template = await loadTemplate(library, deck.template);
      return { deck, template, problems: validateDeck(library, deck, template) };
    })();
    p.catch(() => bundles.delete(key));
    bundles.set(key, p);
  }
  return p;
}

function makeCard(bundle: DeckBundle, index: number, mode: RenderMode): CfCardElement {
  const el = document.createElement('cf-card');
  el.mode = mode;
  el.lang = bundle.deck.lang;
  el.template = bundle.template;
  el.card = bundle.deck.cards[index]!;
  el.resolveAsset = bundle.deck.resolveAsset;
  return el;
}

function hasProblems(r: RenderReport | null): boolean {
  return !!r && (r.overflows.length > 0 || r.missingFields.length > 0 || r.missingIcons.length > 0 || r.warnings.length > 0);
}

/* ---------------------------------------------------------------- views */

function header(...crumbs: Child[]): HTMLElement {
  const trail: Child[] = [link({ view: 'home' }, 'card-forge')];
  for (const c of crumbs) if (c) trail.push(h('span', { class: 'sep' }, '/'), c);
  return h(
    'header',
    { class: 'top' },
    h('nav', { class: 'crumbs' }, ...trail),
    includesPrivate && h('span', { class: 'tag' }, 'biblioteka prywatna (tylko dev)'),
    h('span', { class: 'spacer' }),
    h('a', { href: STUDIO_HOME, class: 'studio-link', title: 'Edytor kart (wymaga hasła)' }, 'Studio'),
  );
}

/**
 * „Edytuj w studio” for a published deck (published decks come from the studio). A card
 * type's deck opens in its card editor. The link hides when the studio says the deck is no
 * longer in its workspace (404); without a session (401) it stays and leads to the login.
 */
function studioEditLink(deck: LoadedDeck): HTMLElement | null {
  if (deck.origin !== 'published') return null;
  const a = h('a', { class: 'studio-edit', href: studioDeckHref(deck.id) }, 'Edytuj w studio');
  void (async () => {
    const files: Record<string, string> = {};
    for (const path of library.paths('games/').filter((p) => p.endsWith('/game.yaml') && library.origin(p) === 'published')) {
      try {
        files[path] = await library.text(path);
      } catch {
        // Unreadable: the deck editor link stays.
      }
    }
    a.href = studioDeckHref(deck.id, publishedGames(files));
    try {
      const res = await fetch(`${STUDIO_HOME}files/decks/${encodeURIComponent(deck.id)}/deck.yaml`, { credentials: 'same-origin', cache: 'no-store' });
      if (res.status === 404) a.hidden = true;
    } catch {
      // Studio unreachable: keep the link.
    }
  })();
  return a;
}

async function homeView(gen: number): Promise<RenderReport[]> {
  const decks = await deckIndex();
  if (gen !== generation) return [];
  app.append(header());
  const intro = h('p', { class: 'lead' }, 'Talie kart wygenerowane z szablonów. Wybierz talię, aby obejrzeć karty.');
  const list = h('ul', { class: 'decks' });
  for (const d of decks) {
    list.append(
      h(
        'li',
        {},
        link(
          { view: 'deck', deck: d.id },
          h(
            'span',
            { class: 'deck-name' },
            d.name,
            d.origin === 'published' && h('span', { class: 'badge', title: 'Talia opublikowana na serwerze (spoza repozytorium)' }, 'opublikowana'),
          ),
          h(
            'span',
            { class: 'deck-meta' },
            d.error
              ? 'błąd w pliku talii'
              : `${cardsLabel(d.cards)}${d.copies !== d.cards ? ` · ${copiesLabel(d.copies)}` : ''} · ${
                  d.styles ? `style: ${d.styles.map((s) => s.label).join(', ')}` : `szablon ${d.template}`
                }`,
          ),
        ),
      ),
    );
  }
  app.append(h('main', { class: 'page' }, h('h1', {}, 'Talie'), intro, decks.length ? list : h('p', {}, 'Brak talii.')));
  return [];
}

function problemList(problems: Problem[], file: string): HTMLElement | null {
  if (!problems.length) return null;
  return h('pre', { class: 'error' }, problems.map((p) => `${file}: ${p.path}: ${p.message}`).join('\n'));
}

function cardText(card: Record<string, unknown>): string {
  return Object.values(card)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v === 'string' || typeof v === 'number')
    .join(' ')
    .toLocaleLowerCase('pl');
}

/** Segmented buttons that switch the deck's style (null for a deck without styles). */
function styleSwitcher(deck: LoadedDeck, to: (style: string) => Route): HTMLElement | null {
  if (!deck.styles.length) return null;
  const buttons = deck.styles.map((s) => {
    const b = h('button', { type: 'button', textContent: s.label, title: s.id });
    b.setAttribute('aria-pressed', String(s.id === deck.style));
    b.addEventListener('click', () => {
      if (s.id !== deck.style) location.hash = routeHref(to(s.id));
    });
    return b;
  });
  return h('div', { class: 'toggle', role: 'group', ariaLabel: 'Styl' }, ...buttons);
}

async function deckView(id: string, style: string | undefined, gen: number): Promise<RenderReport[]> {
  const bundle = await loadBundle(id, style);
  if (gen !== generation) return [];
  const { deck, template } = bundle;
  const title = deck.def.name ?? deck.id;
  app.append(header(h('span', {}, title)));

  const size = h('input', { type: 'range', min: '120', max: '480', step: '10', value: store.get('size') ?? '220' });
  const filter = h('input', { type: 'search', placeholder: 'Szukaj w kartach…', value: store.get(`filter:${id}`) ?? '' });
  const count = h('span', { class: 'count' });
  const grid = h('div', { class: 'grid' });

  const applySize = () => {
    grid.style.setProperty('--card-w', `${size.value}px`);
    store.set('size', size.value);
  };
  size.addEventListener('input', applySize);
  applySize();

  const items = deck.cards.map((card, i) => {
    const el = makeCard(bundle, i, 'trim');
    const fig = h(
      'figure',
      {},
      link({ view: 'card', deck: deck.id, card: card.id, style }, el),
      h('figcaption', {}, card.id, card.count !== 1 && h('span', { class: 'mult' }, ` ×${card.count}`)),
    );
    el.ready.then((r) => fig.classList.toggle('has-problems', hasProblems(r)));
    grid.append(fig);
    return { fig, text: `${card.id} ${cardText(card)}`.toLocaleLowerCase('pl'), ready: el.ready };
  });

  const applyFilter = () => {
    const q = filter.value.trim().toLocaleLowerCase('pl');
    let shown = 0;
    for (const it of items) {
      const match = !q || it.text.includes(q);
      it.fig.hidden = !match;
      if (match) shown++;
    }
    count.textContent = q ? `${shown} z ${deck.cards.length}` : cardsLabel(deck.cards.length);
    store.set(`filter:${id}`, filter.value);
  };
  filter.addEventListener('input', applyFilter);
  applyFilter();

  app.append(
    h(
      'main',
      { class: 'page' },
      h('h1', {}, title),
      h(
        'p',
        { class: 'lead' },
        `Szablon ${template.def.name ?? template.id} · ${cardsLabel(deck.cards.length)}`,
        deck.origin === 'published' && h('span', { class: 'badge' }, 'opublikowana'),
        studioEditLink(deck),
      ),
      problemList(bundle.problems, `${deck.dir}/deck.yaml`),
      h(
        'div',
        { class: 'controls' },
        styleSwitcher(deck, (s) => ({ view: 'deck', deck: deck.id, style: s })),
        h('label', { class: 'grow' }, filter),
        h('label', {}, 'Rozmiar ', size),
        count,
      ),
      grid,
    ),
  );
  const reports = await Promise.all(items.map((it) => it.ready));
  return reports.filter((r): r is RenderReport => r !== null);
}

function reportView(report: RenderReport | null, problems: Problem[], template: LoadedTemplate, file: string): HTMLElement {
  const rows: Child[] = [];
  const add = (label: string, values: string[]) => {
    if (values.length) rows.push(h('dt', {}, label), h('dd', {}, h('ul', {}, ...values.map((v) => h('li', {}, v)))));
  };
  if (report) {
    add(
      'Przepełnione pola',
      report.overflows.map((o) => (o.field ? `${o.layer} (${o.field})` : o.layer)),
    );
    add('Brakujące pola', report.missingFields);
    add('Nieznane pola', report.unknownFields);
    add('Brakujące ikony', report.missingIcons);
    add('Ostrzeżenia', report.warnings);
  }
  add('Ostrzeżenia szablonu', template.warnings);
  add(
    'Błędy walidacji',
    problems.map((p) => `${p.path}: ${p.message}`),
  );
  const ok = rows.length === 0;
  return h(
    'section',
    { class: 'report' },
    h('h2', {}, 'Raport renderowania'),
    !report
      ? h('p', { class: 'warn' }, 'Brak raportu (karta się nie wyrenderowała, szczegóły w konsoli).')
      : ok
        ? h('p', { class: 'ok' }, 'Bez przepełnień, brakujących pól, ikon i ostrzeżeń.')
        : h('dl', { class: 'warn', title: file }, ...rows),
  );
}

async function cardView(deckId: string, cardId: string, style: string | undefined, gen: number): Promise<RenderReport[]> {
  const bundle = await loadBundle(deckId, style);
  if (gen !== generation) return [];
  const { deck, template } = bundle;
  const index = deck.cards.findIndex((c) => c.id === cardId);
  const deckTitle = deck.def.name ?? deck.id;
  const crumbs = [link({ view: 'deck', deck: deck.id, style }, deckTitle), h('span', {}, cardId)];
  if (index < 0) {
    app.append(header(...crumbs), h('main', { class: 'page' }, h('p', { class: 'error' }, `Nie ma karty „${cardId}” w talii ${deckTitle}.`)));
    return [];
  }
  const card = deck.cards[index]!;
  const raw = deck.def.cards[index]!;
  const file = `${deck.dir}/deck.yaml`;
  // Paths look like `cards[3].name (id)`, with a `[<style>] ` prefix for a deck with styles.
  const cardProblems = bundle.problems.filter((p) => p.path.replace(/^\[[^\]]*\] /, '').startsWith(`cards[${index}]`));

  let mode = (store.get('mode') as RenderMode | null) ?? 'trim';
  if (!MODES.some((m) => m.mode === mode)) mode = 'trim';
  const el = makeCard(bundle, index, mode);
  const reportBox = h('div', {});

  // Mode toggle.
  const modeButtons = MODES.map((m) => {
    const b = h('button', { type: 'button', textContent: m.label });
    b.addEventListener('click', () => {
      mode = m.mode;
      store.set('mode', mode);
      el.mode = mode;
      sync();
    });
    return { mode: m.mode, b };
  });

  // Reference overlay opacity (debug mode only; templates with a reference).
  const ref = template.reference;
  const opacity = h('input', {
    type: 'range',
    min: '0',
    max: '1',
    step: '0.05',
    value: store.get(`ref:${template.id}`) ?? String(ref?.opacity ?? 0.5),
  });
  const opacityLabel = ref ? h('label', {}, 'Wzorzec ', opacity) : null;
  if (ref) {
    el.referenceOpacity = Number(opacity.value);
    opacity.addEventListener('input', () => {
      el.referenceOpacity = Number(opacity.value);
      store.set(`ref:${template.id}`, opacity.value);
    });
  }

  const sync = () => {
    for (const { mode: m, b } of modeButtons) b.setAttribute('aria-pressed', String(m === mode));
    if (opacityLabel) opacityLabel.hidden = mode !== 'debug';
    reportBox.replaceChildren(h('p', { class: 'muted' }, 'Renderowanie…'));
    el.ready.then((r) => reportBox.replaceChildren(reportView(r, cardProblems, template, file)));
  };

  const prev = index > 0 ? deck.cards[index - 1]! : null;
  const next = index < deck.cards.length - 1 ? deck.cards[index + 1]! : null;
  const nav = h(
    'nav',
    { class: 'pager' },
    prev ? link({ view: 'card', deck: deck.id, card: prev.id, style }, `← ${prev.id}`) : h('span', {}),
    h('span', { class: 'muted' }, `${index + 1} / ${deck.cards.length}`),
    next ? link({ view: 'card', deck: deck.id, card: next.id, style }, `${next.id} →`) : h('span', {}),
  );
  keyHandler = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.altKey || e.ctrlKey || e.metaKey) return;
    const to = e.key === 'ArrowLeft' ? prev : e.key === 'ArrowRight' ? next : null;
    if (to) location.hash = routeHref({ view: 'card', deck: deck.id, card: to.id, style });
  };

  app.append(
    header(...crumbs),
    h(
      'main',
      { class: 'page card-page' },
      h(
        'div',
        { class: 'stage' },
        h(
          'div',
          { class: 'controls' },
          styleSwitcher(deck, (s) => ({ view: 'card', deck: deck.id, card: card.id, style: s })),
          h('div', { class: 'toggle', role: 'group', ariaLabel: 'Tryb' }, ...modeButtons.map((m) => m.b)),
          opacityLabel,
        ),
        h('div', { class: 'big' }, el),
        nav,
      ),
      h(
        'aside',
        { class: 'side' },
        h('h1', {}, typeof card.name === 'string' ? card.name : card.id),
        h(
          'p',
          { class: 'muted' },
          `${card.id}${card.count !== 1 ? ` · ×${card.count}` : ''} · szablon ${template.def.name ?? template.id}${
            deck.style === null ? '' : ` · styl ${deck.styles.find((s) => s.id === deck.style)?.label ?? deck.style}`
          }`,
        ),
        reportBox,
        h('section', {}, h('h2', {}, 'YAML karty'), h('pre', { class: 'yaml' }, stringify(raw).trimEnd())),
      ),
    ),
  );
  sync();
  const report = await el.ready;
  return report ? [report] : [];
}

/* --------------------------------------------------------------- router */

let keyHandler: ((e: KeyboardEvent) => void) | null = null;
document.addEventListener('keydown', (e) => keyHandler?.(e));

let generation = 0;

async function render(): Promise<RenderReport[]> {
  const gen = ++generation;
  const { route, fromQuery } = parseLocation(location.search, location.hash);
  if (fromQuery) {
    // `?deck=<id>&style=<style>` link: switch to the hash route, which the views keep up to date.
    history.replaceState(null, '', `${location.pathname}${routeHref(route)}`);
  }
  keyHandler = null;
  delete document.body.dataset.ready;
  app.replaceChildren();
  document.title = 'card-forge';
  try {
    // The published library must be merged before a deck loads (its decks open by URL too).
    await publishedReady;
    if (gen !== generation) return [];
    const reports =
      route.view === 'home'
        ? await homeView(gen)
        : route.view === 'deck'
          ? await deckView(route.deck, route.style, gen)
          : await cardView(route.deck, route.card, route.style, gen);
    if (gen === generation) {
      const h1 = app.querySelector('h1')?.textContent;
      if (h1 && route.view !== 'home') document.title = `${h1} · card-forge`;
      document.body.dataset.ready = 'true';
      for (const r of reports.filter(hasProblems)) console.warn('render report', r);
    }
    return reports;
  } catch (err) {
    if (gen === generation) {
      app.replaceChildren(header(), h('main', { class: 'page' }, h('pre', { class: 'error' }, errorText(err))));
    }
    console.error(err);
    return [];
  }
}

function navigate(): void {
  const ready = render();
  window.cardForge = { ready, textLines, library };
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', navigate);
navigate();
