/**
 * card-forge studio: the password-protected editor served by studio/server under /studio,
 * and the home page of card-forge (nginx redirects `/` here). Hash routes (routes.ts):
 *
 * - `#/`: home: „Gry” (home.ts), with „Wygląd kart” and „Zaawansowane” below,
 * - `#/designs`: „Wygląd kart” (designs; `?generate=photo|description` opens the generator),
 * - `#/game/<game>` with tabs Elementy (game-view.ts), Galeria (game-gallery.ts), Eksport
 *   (export-view.ts) and Ustawienia (game-view.ts),
 * - `#/game/<game>/new-element`: a new element (type-wizard.ts),
 * - `#/game/<game>/element/<element>` with tabs Dane (the sheet, or `/gallery`;
 *   element-view.ts), Pola and Wygląd (both type-wizard.ts),
 * - `#/decks` (studio decks and „Nowa talia z szablonu”), `#/deck/<id>` (the deck sheet,
 *   sheet-view.ts), `#/deck/<id>/form` (the card form, deck-editor.ts), `#/deck/<id>/gallery`
 *   (the card gallery with the art panel, deck-gallery.ts),
 * - „Zaawansowane”: `#/templates`, `#/template/<id>` (template editor).
 *
 * Hashes of the earlier studio (`#/games`, `.../new-type`, `.../type/<t>[/cards]`) are rewritten
 * to the current ones. Without a session the login page is shown instead. UI strings are
 * Polish (the users' language).
 */
import { defineCfCard } from '../../src/element.ts';
import { templateFields } from '../../src/fields.ts';
import { loadDeck, loadTemplate } from '../../src/loader.ts';
import { api, setUnauthorizedHandler, type SessionInfo } from './api.ts';
import { assistantPanel, setDirtyProbe } from './assistant.ts';
import { installAssistantPanel, money, setKnownTypes } from './assistant-panel.ts';
import { ID_RE, newDeckYaml, sampleCard } from './deck-doc.ts';
import { deckView } from './deck-editor.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { elementView } from './element-view.ts';
import { exportView } from './export-view.ts';
import { gameView } from './game-view.ts';
import { gameGalleryView } from './game-gallery.ts';
import { designsView, homeView } from './home.ts';
import { loadStudioLibrary } from './library.ts';
import { parseHash, type Route } from './routes.ts';
import { typeWizardView } from './type-wizard.ts';
import { templatesView, templateSelect, templateView } from './template-editor.ts';
import type { ViewContext } from './view.ts';
import './studio.css';

defineCfCard();
installAssistantPanel();
const app = document.querySelector<HTMLElement>('#app')!;

/* ---------------------------------------------------------------- shell */

const statusBar = h('div', { class: 'status', role: 'status' });
let statusTimer: ReturnType<typeof setTimeout> | undefined;

function status(message: string, kind: 'ok' | 'error' | 'info' = 'info'): void {
  statusBar.textContent = message;
  statusBar.dataset.kind = kind;
  statusBar.hidden = false;
  clearTimeout(statusTimer);
  if (kind !== 'error') statusTimer = setTimeout(() => (statusBar.hidden = true), 6000);
}

let dirtyCheck: (() => boolean) | null = null;
const isDirty = () => dirtyCheck?.() ?? false;
setDirtyProbe(isDirty);

const ctx: ViewContext = {
  setDirty: (check) => (dirtyCheck = check),
  isDirty,
  rerender: () => void render(),
  status,
};

const SPEND_TITLE = 'Wydatki na płatne API w tym miesiącu (limit miesięczny)';
const spend = h('span', { class: 'spend', title: SPEND_TITLE }, 'Wydatki AI: …');

async function refreshSpend(): Promise<void> {
  try {
    const s = await api.spend();
    const ratio = s.limitUsd > 0 ? Math.min(1, s.spentUsd / s.limitUsd) : 1;
    const meter = h('meter', { min: 0, max: 1, value: ratio, low: 0.6, high: 0.9, optimum: 0, ariaLabel: 'Budżet' });
    const parts: (Node | string)[] = [`Wydatki AI: ${money(s.spentUsd)} z ${money(s.limitUsd)} `, meter];
    if (s.enabled && s.planUsd !== undefined) parts.push(` · plan Claude: ${money(s.planUsd)}`);
    if (!s.enabled) parts.push(' (asystent nieaktywny)');
    spend.replaceChildren(...parts);
    spend.title = s.config?.error
      ? `Błędny pipeline.yaml (używam domyślnej konfiguracji): ${s.config.error}`
      : `${SPEND_TITLE}${s.planUsd !== undefined ? '; plan Claude liczony osobno' : ''}`;
    spend.classList.toggle('config-error', Boolean(s.config?.error));
    if (s.config?.error) spend.append(' · ⚠ pipeline.yaml');
  } catch {
    spend.textContent = 'Wydatki AI: —';
  }
}

window.addEventListener('cf-spend-changed', () => void refreshSpend());

function header(route: Route): HTMLElement {
  const nav = (href: string, label: string, active: boolean) => {
    const a = h('a', { href }, label);
    if (active) a.setAttribute('aria-current', 'page');
    return a;
  };
  const undo = button('Cofnij ostatnią zmianę', async () => {
    if (isDirty() && !confirm('Masz niezapisane zmiany, które cofnięcie odrzuci. Kontynuować?')) return;
    try {
      const undone = await api.undo();
      const what = { create: 'utworzenie', update: 'zmianę', delete: 'usunięcie' }[undone.action];
      const more = new Set(undone.paths).size;
      status(more > 1 ? `Cofnięto ostatnią operację (${more} plików, np. ${undone.path}).` : `Cofnięto ${what}: ${undone.path}.`, 'ok');
      dirtyCheck = null;
      await render();
    } catch (err) {
      status(errorText(err), 'error');
    }
  });
  const logout = button('Wyloguj', async () => {
    if (isDirty() && !confirm('Masz niezapisane zmiany. Wylogować mimo to?')) return;
    dirtyCheck = null;
    await api.logout().catch(() => undefined);
    location.assign('/studio/login');
  });
  return h(
    'header',
    { class: 'top' },
    h(
      'nav',
      { class: 'crumbs' },
      h('strong', {}, 'card-forge studio'),
      nav('#/', 'Gry', ['home', 'game', 'new-element', 'element'].includes(route.view)),
      nav('#/designs', 'Wygląd kart', route.view === 'designs'),
      nav('#/decks', 'Talie', route.view === 'decks' || route.view === 'deck'),
      h('span', { class: 'nav-group' }, h('span', { class: 'muted small' }, 'Zaawansowane:'), nav('#/templates', 'Szablony', route.view === 'templates' || route.view === 'template')),
    ),
    h('span', { class: 'grow' }),
    spend,
    undo,
    logout,
  );
}

/* ---------------------------------------------------------------- login */

function loginView(session: SessionInfo): HTMLElement {
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true, name: 'password' });
  const message = h('p', { class: 'error', hidden: true });
  const submit = h('button', { type: 'submit', class: 'primary', textContent: 'Zaloguj' });
  const form = h('form', { class: 'login' }, h('h1', {}, 'card-forge studio'), h('label', {}, 'Hasło ', password), submit, message);
  if (!session.loginEnabled) {
    password.disabled = true;
    submit.disabled = true;
    message.textContent = session.message ?? 'Logowanie jest wyłączone.';
    message.hidden = false;
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try {
      await api.login(password.value);
      location.assign('/studio/');
    } catch (err) {
      message.textContent = errorText(err);
      message.hidden = false;
      password.select();
    } finally {
      submit.disabled = false;
    }
  });
  queueMicrotask(() => password.focus());
  return h('main', { class: 'page login-page' }, form);
}

/* ---------------------------------------------------------------- decks */

async function decksView(): Promise<HTMLElement> {
  const lib = await loadStudioLibrary();
  const ids = lib.library.deckIds().filter((d) => lib.sourceOf('decks', d) === 'studio');
  const list = h('ul', { class: 'decks' });
  for (const id of ids) {
    let meta: string;
    let name = id;
    try {
      const deck = await loadDeck(lib.library, id);
      name = deck.def.name ?? id;
      meta = `${cardsLabel(deck.cards.length)} · szablon ${deck.template}`;
    } catch {
      meta = 'błąd w pliku talii';
    }
    list.append(
      h(
        'li',
        {},
        h(
          'a',
          { href: `#/deck/${encodeURIComponent(id)}` },
          h('span', { class: 'deck-name' }, name, lib.published.has(`decks/${id}/deck.yaml`) && h('span', { class: 'badge' }, 'opublikowana')),
          h('span', { class: 'deck-meta' }, `${id} · ${meta}`),
        ),
      ),
    );
  }

  const template = templateSelect(lib, 'demo-equipment');
  const idInput = h('input', { type: 'text', name: 'deck-id', placeholder: 'np. moja-talia', autocomplete: 'off', spellcheck: false });
  const nameInput = h('input', { type: 'text', name: 'deck-name', placeholder: 'Nazwa talii' });
  const message = h('p', { class: 'error', hidden: true });
  const fail = (text: string) => {
    message.textContent = text;
    message.hidden = false;
  };
  const create = button(
    'Utwórz talię',
    async () => {
      const id = idInput.value.trim();
      if (!ID_RE.test(id)) return fail('Id talii musi zaczynać się literą (litery, cyfry, _ lub -).');
      if (lib.library.deckIds().includes(id)) return fail('Talia o tym id już istnieje (w studiu, repozytorium albo opublikowana).');
      try {
        const t = await loadTemplate(lib.library, template.value);
        const card = sampleCard(templateFields(t.layers, t.def.varsBy), [...t.icons.keys()].sort(), t.def.varsBy);
        await api.write(`decks/${id}/deck.yaml`, newDeckYaml({ id, name: nameInput.value.trim(), template: t.id, card }));
        location.hash = `#/deck/${encodeURIComponent(id)}`;
      } catch (err) {
        fail(errorText(err));
      }
    },
    { class: 'primary' },
  );

  return h(
    'main',
    { class: 'page with-assistant' },
    h(
      'div',
      {},
      h('h1', {}, 'Talie studia'),
      h('p', { class: 'lead' }, 'Prywatne talie z przestrzeni roboczej. Publiczne (dla innych aplikacji, np. boardgame-studio) stają się dopiero po kliknięciu „Publikuj”.'),
      ids.length ? list : h('p', {}, 'Brak talii w studiu.'),
      h(
        'form',
        { class: 'new-item', onsubmit: (e: Event) => e.preventDefault() },
        h('h2', {}, 'Nowa talia z szablonu'),
        h('label', {}, 'Szablon ', template),
        h('label', {}, 'Id ', idInput),
        h('label', {}, 'Nazwa ', nameInput),
        create,
        message,
      ),
    ),
    assistantPanel({ view: 'decks', refresh: ctx.rerender }),
  );
}

/** Tells the assistant which decks belong to card types (so „Otwórz” opens the card editor). */
function refreshKnownTypes(): void {
  api
    .games()
    .then((games) => setKnownTypes(Object.fromEntries(games.map((g) => [g.id, g.types.map((t) => t.id)]))))
    .catch(() => undefined);
}

/* ---------------------------------------------------------------- router */

function routeView(route: Route): Promise<HTMLElement> {
  switch (route.view) {
    case 'home':
      return homeView(ctx, route.design);
    case 'designs':
      return designsView(ctx, route.generate, route.style);
    case 'game':
      if (route.tab === 'gallery') return gameGalleryView(route.game, ctx);
      if (route.tab === 'export') return exportView(route.game, ctx);
      return gameView(route.game, ctx, route.tab);
    case 'new-element':
      return typeWizardView(route.game, null, ctx, { design: route.design, set: route.set });
    case 'element':
      return route.tab === 'data' ? elementView(route.game, route.element, ctx, route.gallery) : typeWizardView(route.game, route.element, ctx, { part: route.tab });
    case 'decks':
      return decksView();
    case 'deck':
      return deckView(route.deck, ctx, route.form ? 'form' : route.gallery ? 'gallery' : 'sheet');
    case 'templates':
      return templatesView(ctx);
    case 'template':
      return templateView(route.template, ctx);
  }
}

let generation = 0;
let shownHash = location.hash;

async function render(): Promise<void> {
  const gen = ++generation;
  dirtyCheck = null;
  delete document.body.dataset.ready;
  const { route, redirect } = parseHash(location.hash);
  // An old hash (bookmark, earlier link): show the current one without a new history entry.
  if (redirect && redirect !== location.hash) {
    history.replaceState(null, '', redirect);
    shownHash = location.hash;
  }
  refreshKnownTypes();
  let view: HTMLElement;
  try {
    view = await routeView(route);
  } catch (err) {
    console.error(err);
    view = h('main', { class: 'page' }, h('pre', { class: 'error' }, errorText(err)));
  }
  if (gen !== generation) return;
  app.replaceChildren(header(route), statusBar, view);
  const h1 = view.querySelector('h1')?.textContent;
  document.title = h1 ? `${h1} · studio` : 'Studio · card-forge';
  document.body.dataset.ready = 'true';
  void refreshSpend();
}

window.addEventListener('hashchange', () => {
  if (location.hash === shownHash) return;
  if (isDirty() && !confirm('Masz niezapisane zmiany. Porzucić je?')) {
    history.replaceState(null, '', shownHash || '#/');
    return;
  }
  shownHash = location.hash;
  void render();
});

window.addEventListener('beforeunload', (e) => {
  if (isDirty()) e.preventDefault();
});

async function boot(): Promise<void> {
  setUnauthorizedHandler(() => {
    dirtyCheck = null;
    location.assign('/studio/login');
  });
  const session = await api.session().catch((): SessionInfo => ({ authenticated: false, loginEnabled: false, message: 'Serwer studia nie odpowiada.' }));
  statusBar.hidden = true;
  if (!session.authenticated) {
    if (location.pathname !== '/studio/login') history.replaceState(null, '', '/studio/login');
    app.replaceChildren(loginView(session));
    document.body.dataset.ready = 'true';
    return;
  }
  if (location.pathname !== '/studio/') history.replaceState(null, '', `/studio/${location.hash || '#/'}`);
  shownHash = location.hash;
  await render();
}

void boot();
