/**
 * Game page, two of its tabs (the others: Galeria, game-gallery.ts; Eksport, export-view.ts):
 *
 * - Elementy (`#/game/<game>`): the game's elements (card types of game.yaml) with a preview
 *   card and kind each, „Nowy element”, „Opisz grę asystentowi” and „Publikuj”,
 * - Ustawienia (`#/game/<game>/settings`): name, private, description, the game's variables
 *   (values with colour pickers), the raw game.yaml and „Usuń grę”.
 *
 * Saves game.yaml through the games API (comments of unchanged parts stay).
 */
import { parse } from 'yaml';
import { api, ApiError, type GameView } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { presetAssistant } from './assistant-panel.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import { asciiId, rawGame, uniqueId, valueColor, valueLabel, valuesFromList, type RawGame, type RawValue, type RawVariable } from './game-model.ts';
import { cardPlaceholder, typePreview } from './game-render.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { gameHead } from './nav.ts';
import { elementHash, elementKindLabel, newElementHash } from './routes.ts';
import type { ViewContext } from './view.ts';

const HEX6 = /^#[0-9a-f]{6}$/i;

/** `#abc` -> `#aabbcc` (the colour input only takes six digits). */
function hex6(color: string | undefined): string {
  if (!color) return '#888888';
  if (HEX6.test(color)) return color.toLowerCase();
  const m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(color);
  return m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`.toLowerCase() : '#888888';
}

/** A value as an object (the shorthand `"#c62828"` becomes `{color}`). */
function valueObject(v: RawValue): Exclude<RawValue, string> {
  return typeof v === 'string' ? { color: v } : { ...v };
}

export type GameViewTab = 'elements' | 'settings';

export async function gameView(gameId: string, ctx: ViewContext, tab: GameViewTab = 'elements'): Promise<HTMLElement> {
  const [view, lib] = await Promise.all([api.game(gameId), loadStudioLibrary()]);
  const raw = view.game ? rawGame(parse(view.text)) : ((parse(view.text) ?? {}) as RawGame);
  if (!view.game) {
    return h(
      'main',
      { class: 'page' },
      ...gameHead({ id: gameId, name: typeof raw.name === 'string' ? raw.name : gameId }, tab),
      h('p', { class: 'error' }, 'Plik gry ma błędy:'),
      h('pre', { class: 'error' }, view.problems.join('\n')),
      h('details', { open: true }, h('summary', {}, `games/${gameId}/game.yaml`), h('pre', { class: 'yaml' }, view.text)),
    );
  }
  return page(gameId, view, raw, lib, ctx, tab);
}

function page(gameId: string, view: GameView, raw: RawGame, lib: Awaited<ReturnType<typeof loadStudioLibrary>>, ctx: ViewContext, tab: GameViewTab): HTMLElement {
  const game = view.game!;
  raw.variables ??= {};
  let saved = JSON.stringify(raw);
  const dirty = () => JSON.stringify(raw) !== saved;
  ctx.setDirty(dirty);
  const variables = raw.variables as Record<string, RawVariable>;
  const used = (vid: string) => (raw.types ?? []).some((t) => t.fields.some((f) => f.variable === vid) || Object.values(t.colorBy ?? {}).includes(vid));

  const saveState = h('span', { class: 'muted' });
  const saveButton = button('Zapisz grę', () => save(), { class: 'primary' });
  const touched = () => {
    saveButton.disabled = !dirty();
    saveState.textContent = dirty() ? 'Niezapisane zmiany.' : '';
  };

  async function save(): Promise<void> {
    try {
      const result = await api.saveGame(gameId, { game: raw });
      saved = JSON.stringify(raw);
      touched();
      const broken = result.view.types.filter((t) => t.problems.length);
      ctx.status(broken.length ? `Zapisano grę; elementy z problemami: ${broken.map((t) => t.name).join(', ')}.` : 'Zapisano grę.', broken.length ? 'info' : 'ok');
      ctx.setDirty(null);
      ctx.rerender();
    } catch (err) {
      const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
      ctx.status(`Nie zapisano: ${errorText(err)}${details}`, 'error');
    }
  }

  /* ------------------------------------------------------------ game */

  const name = h('input', { type: 'text', value: raw.name ?? '', autocomplete: 'off' });
  name.addEventListener('input', () => {
    raw.name = name.value;
    touched();
  });
  const priv = h('input', { type: 'checkbox', checked: raw.private === true });
  priv.addEventListener('change', () => {
    if (priv.checked) raw.private = true;
    else delete raw.private;
    touched();
  });
  const description = h('textarea', { rows: 2, value: typeof raw.description === 'string' ? raw.description : '', placeholder: 'Krótki opis gry (opcjonalnie)' });
  description.addEventListener('input', () => {
    if (description.value.trim()) raw.description = description.value;
    else delete raw.description;
    touched();
  });

  /* ------------------------------------------------------------ variables */

  const varsBox = h('div', { class: 'variables' });
  const renderVariables = () => {
    varsBox.replaceChildren(
      ...Object.entries(variables).map(([vid, variable]) => {
        const label = h('input', { type: 'text', value: variable.label ?? '', placeholder: vid, ariaLabel: `Nazwa zmiennej ${vid}` });
        label.addEventListener('input', () => {
          if (label.value.trim()) variable.label = label.value;
          else delete variable.label;
          touched();
        });
        const values = h('ul', { class: 'values' });
        for (const [key, v] of Object.entries(variable.values)) {
          const obj = valueObject(v);
          const color = h('input', { type: 'color', value: hex6(valueColor(v)), ariaLabel: `Kolor: ${valueLabel(key, v)}` });
          const hex = h('input', { type: 'text', value: valueColor(v) ?? '', placeholder: '#rrggbb', size: 8, spellcheck: false, ariaLabel: `Kod koloru: ${valueLabel(key, v)}` });
          const vlabel = h('input', { type: 'text', value: obj.label ?? '', placeholder: key, ariaLabel: `Nazwa wartości ${key}` });
          const write = () => {
            const next = { ...obj };
            if (vlabel.value.trim()) next.label = vlabel.value;
            else delete next.label;
            if (hex.value.trim()) next.color = hex.value.trim();
            else delete next.color;
            variable.values[key] = next;
            Object.assign(obj, next);
            touched();
          };
          color.addEventListener('input', () => {
            hex.value = color.value;
            write();
          });
          hex.addEventListener('input', () => {
            if (HEX6.test(hex.value.trim())) color.value = hex.value.trim().toLowerCase();
            write();
          });
          vlabel.addEventListener('input', write);
          const remove = button('×', () => {
            if (Object.keys(variable.values).length <= 1) {
              ctx.status('Zmienna potrzebuje co najmniej jednej wartości.', 'error');
              return;
            }
            delete variable.values[key];
            renderVariables();
            touched();
          }, { class: 'small', title: `Usuń wartość ${key}` });
          const li = h('li', {}, color, vlabel, hex, h('code', { class: 'muted small' }, key), remove);
          li.dataset.value = key;
          values.append(li);
        }
        const newValue = h('input', { type: 'text', placeholder: 'np. Zielony', ariaLabel: `Nowa wartość: ${variable.label ?? vid}` });
        const addValue = button('Dodaj wartość', () => {
          const text = newValue.value.trim();
          if (!text) return;
          const key = uniqueId(asciiId(text, 'wartosc').replace(/^[^a-z0-9]+/, ''), Object.keys(variable.values));
          variable.values[key] = { label: text, color: '#888888' };
          renderVariables();
          touched();
        }, { class: 'small' });
        newValue.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') addValue.click();
        });
        const removeVar = button('Usuń zmienną', () => {
          if (!confirm(`Usunąć zmienną „${variable.label ?? vid}”?`)) return;
          delete variables[vid];
          renderVariables();
          touched();
        }, { class: 'small', title: used(vid) ? 'Zmienna jest używana przez element gry' : '' });
        removeVar.disabled = used(vid);
        const box = h(
          'section',
          { class: 'variable' },
          h('div', { class: 'row' }, h('label', {}, 'Zmienna ', label), h('code', { class: 'muted' }, vid), removeVar),
          values,
          h('div', { class: 'row' }, newValue, addValue),
        );
        box.dataset.variable = vid;
        return box;
      }),
    );
    if (!Object.keys(variables).length) varsBox.append(h('p', { class: 'muted' }, 'Gra nie ma jeszcze zmiennych. Zmienna to np. kolor z wartościami niebieski, żółty, czerwony; karta wybiera jedną, a jej kolor barwi strefę karty.'));
  };
  renderVariables();
  const newVar = h('input', { type: 'text', placeholder: 'np. Kolor', ariaLabel: 'Nowa zmienna' });
  const newValues = h('input', { type: 'text', placeholder: 'np. Niebieski, Żółty, Czerwony', ariaLabel: 'Wartości nowej zmiennej' });
  const addVar = button('Dodaj zmienną', () => {
    const text = newVar.value.trim();
    const values = valuesFromList(newValues.value);
    if (!text || !Object.keys(values).length) {
      ctx.status('Podaj nazwę zmiennej i jej wartości oddzielone przecinkami.', 'error');
      return;
    }
    const id = uniqueId(asciiId(text, 'zmienna'), Object.keys(variables));
    variables[id] = { label: text, values };
    newVar.value = '';
    newValues.value = '';
    renderVariables();
    touched();
  });
  newValues.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addVar.click();
  });

  /* ------------------------------------------------------------ elements */

  const style = shownStyle(gameId, game.styles);
  const typeList = h('ul', { class: 'type-list' });
  for (const status of view.types) {
    const design = status.designs[style.id] ?? null;
    const hasLook = Object.keys(status.designs).length > 0;
    const holder = h('div', { class: 'thumb-card' }, design ? cardPlaceholder('…') : missingDesign(gameId, status.id, style));
    if (design) void typePreview(lib, gameId, status.id, style.id).then((el) => holder.replaceChildren(el));
    const remove = button('Usuń element', async () => {
      if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
      if (!confirm(`Usunąć element „${status.name}”? Jego karty zostają w decks/${status.deck}/ (Zaawansowane → Talie).`)) return;
      try {
        const result = await api.saveGame(gameId, { game: { ...raw, types: (raw.types ?? []).filter((t) => t.id !== status.id) } });
        ctx.status(`Usunięto element ${status.name}.${result.orphanDecks.length ? ` Karty zostały w: ${result.orphanDecks.join(', ')}.` : ''}`, 'ok');
        ctx.setDirty(null);
        ctx.rerender();
      } catch (err) {
        ctx.status(`Nie usunięto: ${errorText(err)}`, 'error');
      }
    }, { class: 'small' });
    const li = h(
      'li',
      { class: 'type-card' },
      design ? h('a', { href: elementHash(gameId, status.id, 'data'), class: 'type-thumb' }, holder) : h('div', { class: 'type-thumb' }, holder),
      h(
        'div',
        { class: 'type-info' },
        h('strong', { class: 'type-name' }, status.name, h('span', { class: 'badge kind' }, elementKindLabel(status.kind))),
        h('span', { class: 'muted small' }, `${cardsLabel(status.cards)} · ${design ? `wygląd ${design}` : hasLook ? `bez wyglądu w stylu „${style.label}”` : 'bez wyglądu'}`),
        status.problems.length ? h('ul', { class: 'error small' }, ...status.problems.map((p) => h('li', {}, p))) : null,
        status.warnings.length ? h('ul', { class: 'warn small' }, ...status.warnings.map((p) => h('li', {}, p))) : null,
        h(
          'div',
          { class: 'row' },
          hasLook ? h('a', { class: 'button primary', href: elementHash(gameId, status.id) }, 'Dane') : null,
          hasLook ? h('a', { class: 'button', href: elementHash(gameId, status.id, 'fields') }, 'Pola') : null,
          h('a', { class: 'button', href: elementHash(gameId, status.id, 'look') }, design ? 'Wygląd' : 'Wybierz wygląd'),
          remove,
        ),
      ),
    );
    li.dataset.type = status.id;
    typeList.append(li);
  }

  /* ------------------------------------------------------------ actions */

  const publish = button('Publikuj', async () => {
    if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
    if (game.private) {
      ctx.status(`Gra „${game.name}” jest prywatna (cudza gra), więc nie jest publikowana. Eksport PNG/TTS/PDF działa bez publikowania.`, 'error');
      return;
    }
    if (!confirm(`Opublikować grę „${game.name}”? Karty wszystkich elementów, we wszystkich stylach, będą publiczne (dla innych aplikacji, np. boardgame-studio).`)) return;
    try {
      const r = await api.publishGame(gameId);
      ctx.status(`Opublikowano: ${r.decks.join(', ')} (${r.files.length} plików). Widoczne w opublikowanej bibliotece w ciągu 30 s.`, 'ok');
    } catch (err) {
      const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
      ctx.status(`Nie opublikowano: ${errorText(err)}${details}`, 'error');
    }
  });
  const deleteGame = button('Usuń grę', async () => {
    if (!confirm(`Usunąć grę „${game.name}” razem z kartami wszystkich elementów? „Cofnij ostatnią zmianę” przywraca pliki jeden po drugim.`)) return;
    try {
      await api.deleteGame(gameId);
      ctx.setDirty(null);
      location.hash = '#/';
    } catch (err) {
      ctx.status(errorText(err), 'error');
    }
  }, { class: 'small danger' });

  const totalCards = view.types.reduce((n, t) => n + t.cards, 0);
  touched();
  const head = gameHead({ id: gameId, name: game.name, private: game.private }, tab, styleSwitcher(gameId, view, ctx));
  const content =
    tab === 'settings'
      ? [
          h('h2', {}, 'Gra'),
          h('div', { class: 'game-form' }, h('label', {}, 'Nazwa ', name), h('label', { class: 'check' }, priv, ' Cudza gra (prywatna: nigdy nie jest publikowana)'), h('label', {}, 'Opis ', description)),
          h('h2', {}, 'Zmienne gry'),
          h('p', { class: 'muted small' }, 'Wartości zmiennych wybiera się na kartach; kolor wartości barwi strefę wyglądu (ustawiasz to w zakładce „Wygląd” elementu).'),
          varsBox,
          h('div', { class: 'row new-variable' }, newVar, newValues, addVar),
          h('div', { class: 'controls sticky-save' }, saveButton, saveState),
          h('details', { class: 'advanced' }, h('summary', {}, 'Zaawansowane'), h('p', { class: 'muted small' }, `Plik: games/${gameId}/game.yaml`), h('pre', { class: 'yaml' }, view.text), deleteGame),
        ]
      : [
          h('p', { class: 'lead' }, `${plural(view.types.length, 'element', 'elementy', 'elementów')} · ${cardsLabel(totalCards)}`),
          view.problems.length ? h('ul', { class: 'error' }, ...view.problems.map((p) => h('li', {}, p))) : null,
          h('div', { class: 'controls game-actions' }, publish, button('Opisz grę asystentowi', () => presetAssistant(`Gra ${game.name} ma `))),
          h('h2', {}, 'Elementy'),
          view.types.length ? typeList : h('p', { class: 'muted' }, 'Gra nie ma jeszcze elementów. Element to np. karty Kabel, żetony albo plansza: jeden wygląd i stały zestaw pól.'),
          h('p', {}, h('a', { class: 'button primary', href: newElementHash(gameId) }, 'Nowy element')),
        ];
  return h(
    'main',
    { class: `page with-assistant game-page game-${tab}` },
    h('div', {}, ...head, ...content),
    assistantPanel({ view: 'game', game: gameId, refresh: ctx.rerender }),
  );
}
