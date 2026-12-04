/**
 * card-forge studio: the password-protected editor served by studio/server under /studio.
 * Hash routing like the gallery (src/gallery/main.ts):
 *
 * - `#/` (`#/games?design=<id>`: „Użyj w grze” of a new design): home: games and designs (home.ts),
 * - `#/game/<game>`: a game: variables, card types, export, publish (game-view.ts),
 * - `#/game/<game>/new-type`, `#/game/<game>/type/<type>`: the type wizard (type-wizard.ts),
 * - `#/game/<game>/type/<type>/cards`: the card editor of a type (cards-view.ts),
 * - `#/game/<game>/export`: PNG, TTS sheets and print/PDF of a game (export-view.ts),
 * - „Zaawansowane”: `#/decks` (studio decks and „Nowa talia z szablonu”), `#/deck/<id>` (deck
 *   editor, deck-editor.ts), `#/templates`, `#/template/<id>` (template editor).
 *
 * Without a session the login page is shown instead. UI strings are Polish (the users' language).
 */
import { defineCfCard } from '../../src/element.ts';
import { templateFields } from '../../src/fields.ts';
import { loadDeck, loadTemplate } from '../../src/loader.ts';
import { api, setUnauthorizedHandler, type SessionInfo } from './api.ts';
import { assistantPanel, setDirtyProbe } from './assistant.ts';
import { installAssistantPanel, money, setKnownTypes } from './assistant-panel.ts';
import { cardsView } from './cards-view.ts';
import { ID_RE, newDeckYaml, sampleCard } from './deck-doc.ts';
import { deckView } from './deck-editor.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { exportView } from './export-view.ts';
import { gameView } from './game-view.ts';
import { homeView } from './home.ts';
import { loadStudioLibrary } from './library.ts';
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

function header(): HTMLElement {
  const route = location.hash.replace(/^#\/?/, '');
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
      status(`Cofnięto ${what}: ${undone.path}.`, 'ok');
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
      nav('#/', 'Gry i wyglądy', route === '' || route.startsWith('game')),
      h('span', { class: 'nav-group' }, h('span', { class: 'muted small' }, 'Zaawansowane:'), nav('#/decks', 'Talie', route.startsWith('deck')), nav('#/templates', 'Szablony', route.startsWith('template'))),
    ),
    h('span', { class: 'grow' }),
    spend,
    undo,
    h('a', { href: '/', target: '_blank', rel: 'noopener' }, 'Galeria'),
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
      h('p', { class: 'lead' }, 'Prywatne talie z przestrzeni roboczej. Do galerii trafiają dopiero po kliknięciu „Publikuj”.'),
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

function routeView(route: string[], params: URLSearchParams): Promise<HTMLElement> {
  const [head, a, b, c, d] = route;
  const design = params.get('design') ?? undefined;
  if (head === 'game' && a) {
    if (b === 'new-type') return typeWizardView(a, null, ctx, design);
    if (b === 'export') return exportView(a, ctx);
    if (b === 'type' && c) return d === 'cards' ? cardsView(a, c, ctx) : typeWizardView(a, c, ctx);
    return gameView(a, ctx);
  }
  if (head === 'decks') return decksView();
  if (head === 'deck' && a) return deckView(a, ctx);
  if (head === 'templates') return templatesView(ctx);
  if (head === 'template' && a) return templateView(a, ctx);
  // `#/games` was the games list before the game workspace; „Użyj w grze” still links to it.
  return homeView(ctx, head === 'games' ? design : undefined);
}

let generation = 0;
let shownHash = location.hash;

async function render(): Promise<void> {
  const gen = ++generation;
  dirtyCheck = null;
  delete document.body.dataset.ready;
  // `#/games?design=x`, `#/game/<g>/new-type?design=x`: the query is not part of the route.
  const [path = '', query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const route = path.split('/').map(decodeURIComponent);
  const params = new URLSearchParams(query);
  refreshKnownTypes();
  let view: HTMLElement;
  try {
    view = await routeView(route, params);
  } catch (err) {
    console.error(err);
    view = h('main', { class: 'page' }, h('pre', { class: 'error' }, errorText(err)));
  }
  if (gen !== generation) return;
  app.replaceChildren(header(), statusBar, view);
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
