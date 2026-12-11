/**
 * Styles of a game in the UI (docs/studio.md, "Game styles"): the style shown, remembered per
 * game in localStorage; the style switcher of the game and element pages („Nowy styl”, „Zmień
 * nazwę”, „Usuń styl”); and what an element without a design in the shown style displays.
 *
 * The game Galeria, card previews, the element's Wygląd tab and Eksport use the shown style.
 * Creating, renaming and deleting a style saves game.yaml through the games API.
 */
import { parse } from 'yaml';
import { api, ApiError } from './api.ts';
import { button, errorText, h } from './dom.ts';
import { addStyle, deleteStyle, pickStyle, rawGame, renameStyle, styleList } from './game-model.ts';
import { elementHash, routeHash } from './routes.ts';
import type { ViewContext } from './view.ts';

const KEY = (game: string) => `cf-studio:style:${game}`;

function remembered(gameId: string): string | null {
  try {
    return localStorage.getItem(KEY(gameId));
  } catch {
    return null;
  }
}

/** Remembers the style shown for a game. */
export function rememberStyle(gameId: string, style: string): void {
  try {
    localStorage.setItem(KEY(gameId), style);
  } catch {
    // Private mode: the style is not remembered.
  }
}

/** The style shown for a game: `styles` are id -> label (GameDef.styles or GameSummary.styles). */
export function currentStyle(gameId: string, styles: Record<string, unknown>): string {
  return pickStyle(Object.keys(styles), remembered(gameId));
}

/** The shown style with its label. */
export function shownStyle(gameId: string, styles: Record<string, { label: string }>): { id: string; label: string } {
  const id = currentStyle(gameId, styles);
  return { id, label: styles[id]?.label ?? id };
}

/**
 * What an element without a design in the shown style displays: the message and buttons to
 * pick a design (the element's tab Wygląd) or to open the design generator with the style's
 * name in the prompt. `pick: false` on the tab Wygląd itself.
 */
export function missingDesign(gameId: string, typeId: string, style: { label: string }, opts: { pick?: boolean } = {}): HTMLElement {
  const box = h(
    'div',
    { class: 'missing-style' },
    h('p', {}, `Brak wyglądu w stylu „${style.label}”.`),
    h(
      'div',
      { class: 'row' },
      opts.pick === false ? null : h('a', { class: 'button small', href: elementHash(gameId, typeId, 'look') }, 'Wybierz wygląd'),
      h('a', { class: 'button small', href: routeHash({ view: 'designs', generate: 'description', style: style.label }) }, 'Generator wyglądu'),
    ),
  );
  box.dataset.style = style.label;
  return box;
}

/**
 * The style switcher of a game: a select of the game's styles (switching re-renders the page in
 * that style) and „Nowy styl” (a name, optionally the designs of another style to start from),
 * „Zmień nazwę”, „Usuń styl” (refused for the last style).
 */
export function styleSwitcher(gameId: string, view: { game: { styles: Record<string, { label: string }> } | null; text: string }, ctx: ViewContext): HTMLElement | null {
  if (!view.game) return null;
  const styles = Object.entries(view.game.styles).map(([id, s]) => ({ id, label: s.label }));
  const defaultStyle = styles[0]?.id;
  const current = currentStyle(gameId, view.game.styles);
  const busy = () => {
    if (!ctx.isDirty()) return false;
    ctx.status('Najpierw zapisz albo odrzuć zmiany na tej stronie.', 'error');
    return true;
  };
  /** game.yaml as saved (not the page's unsaved edits), in the current format. */
  const fresh = () => rawGame(parse(view.text));
  const save = async (change: (raw: ReturnType<typeof rawGame>) => string | void, done: string): Promise<boolean> => {
    try {
      const raw = fresh();
      const show = change(raw);
      await api.saveGame(gameId, { game: raw });
      if (show) rememberStyle(gameId, show);
      ctx.status(done, 'ok');
      ctx.setDirty(null);
      ctx.rerender();
      return true;
    } catch (err) {
      const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
      ctx.status(`${errorText(err)}${details}`, 'error');
      return false;
    }
  };

  const select = h('select', { ariaLabel: 'Styl gry' });
  for (const s of styles) select.append(h('option', { value: s.id, textContent: `${s.label}${s.id === defaultStyle ? ' (domyślny)' : ''}` }));
  select.value = current;
  select.addEventListener('change', () => {
    if (ctx.isDirty() && !confirm('Masz niezapisane zmiany. Przełączyć styl mimo to?')) {
      select.value = current;
      return;
    }
    rememberStyle(gameId, select.value);
    ctx.setDirty(null);
    ctx.rerender();
  });

  /* ------------------------------------------------------------ new style */

  const name = h('input', { type: 'text', placeholder: 'np. Anime', autocomplete: 'off', ariaLabel: 'Nazwa stylu' });
  const copy = h('select', { ariaLabel: 'Wygląd na start' });
  copy.append(h('option', { value: '', textContent: 'dziedzicz wygląd domyślny' }));
  for (const s of styles) copy.append(h('option', { value: s.id, textContent: `skopiuj wygląd ze stylu „${s.label}”` }));
  const message = h('p', { class: 'error small', hidden: true });
  const dialog = h('dialog', { class: 'style-dialog', ariaLabel: 'Nowy styl' });
  const create = button('Utwórz styl', async () => {
    message.hidden = true;
    const label = name.value.trim();
    if (!label) {
      message.textContent = 'Podaj nazwę stylu.';
      message.hidden = false;
      return;
    }
    if (await save((raw) => addStyle(raw, label, copy.value || null), `Dodano styl „${label}”.`)) dialog.close();
  }, { class: 'primary' });
  name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') create.click();
  });
  dialog.append(
    h('h2', {}, 'Nowy styl'),
    h('p', { class: 'muted small' }, 'Dane kart są wspólne. Element bez własnego wyglądu w tym stylu dziedziczy wygląd domyślny gry.'),
    h('label', {}, 'Nazwa ', name),
    h('label', {}, 'Na start ', copy),
    message,
    h('div', { class: 'controls' }, create, button('Anuluj', () => dialog.close())),
  );
  const newStyle = button('Nowy styl', () => {
    if (busy()) return;
    name.value = '';
    copy.value = '';
    message.hidden = true;
    dialog.showModal();
    name.focus();
  }, { class: 'small' });

  /* ------------------------------------------------------------ rename, delete */

  const label = styles.find((s) => s.id === current)?.label ?? current;
  const rename = button('Zmień nazwę', () => {
    if (busy()) return;
    const next = prompt(`Nowa nazwa stylu „${label}”:`, label)?.trim();
    if (!next || next === label) return;
    void save((raw) => renameStyle(raw, current, next), `Styl nazywa się teraz „${next}”.`);
  }, { class: 'small' });
  const remove = button('Usuń styl', () => {
    if (busy()) return;
    if (styleList(fresh()).length <= 1) {
      ctx.status('Gra musi mieć co najmniej jeden styl; tego nie można usunąć.', 'error');
      return;
    }
    if (!confirm(`Usunąć styl „${label}”? Elementy tracą w nim wygląd; karty (dane) zostają.`)) return;
    void save((raw) => {
      deleteStyle(raw, current);
      return styleList(raw)[0]!.id;
    }, `Usunięto styl „${label}”.`);
  }, { class: 'small', title: styles.length <= 1 ? 'Gra musi mieć co najmniej jeden styl' : '' });
  remove.disabled = current === defaultStyle;

  const makeDefault = current !== defaultStyle ? button('Ustaw jako domyślny', () => {
    if (busy()) return;
    if (!confirm(`Ustawić „${label}” jako styl domyślny? Elementy bez własnego wyglądu będą go dziedziczyć.`)) return;
    void save((raw) => {
      const entries = Object.entries(raw.styles ?? {});
      raw.styles = Object.fromEntries([...entries.filter(([id]) => id === current), ...entries.filter(([id]) => id !== current)]);
      return current;
    }, `Styl „${label}” jest domyślny.`);
  }, { class: 'small' }) : null;
  const box = h('div', { class: 'style-switcher' }, h('label', {}, 'Styl ', select), newStyle, rename, makeDefault, remove, dialog);
  box.dataset.style = current;
  return box;
}
