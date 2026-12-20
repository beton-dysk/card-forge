/**
 * Game page, two of its tabs (the others: Galeria, game-gallery.ts; Eksport, export-view.ts):
 *
 * - Elementy (`#/game/<game>`): the game's elements (card types of game.yaml) with a preview
 *   card and kind each, grouped by set (docs/studio.md, "Sets"): „Gra podstawowa”, one
 *   section per „Dodatek: <nazwa>” and „Pracownia” (work in progress, never published), each
 *   with its counts; „Przenieś do gry” / „Przenieś do dodatku …” / „Do pracowni” move an
 *   element, „Nowy dodatek” adds an expansion; „Nowy element” (it starts in the workshop unless
 *   it is added from a set's section), „Opisz grę asystentowi” and „Publikuj”,
 * - Ustawienia (`#/game/<game>/settings`): name, private, description, „Słowniki” (the game's
 *   `variables`: values with a label, colour, icon and free attributes such as `kind: raw`),
 *   „Efekty” (effect types of „lista efektów” fields: parameters and a text template with
 *   `{param}` placeholders and an icon picker, previewed live), the raw game.yaml and „Usuń grę”.
 *
 * Saves game.yaml through the games API (comments of unchanged parts stay).
 */
import { parse } from 'yaml';
import { parseGame } from '../../src/game-schema.ts';
import { effectMarkup, graphicMarkup } from '../../src/structured.ts';
import { numberedSpec, variableIcons } from '../server/game-compile.ts';
import { api, ApiError, type GameView } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { presetAssistant } from './assistant-panel.ts';
import type { TypeStatus } from './api.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import {
  addEffectType,
  addExpansion,
  asciiId,
  attributesFromText,
  attributesToText,
  deleteExpansion,
  gameSets,
  moveActions,
  moveItem,
  newEffectParam,
  normalizeParam,
  PARAM_KIND_OPTIONS,
  paramNeedsVariable,
  rawGame,
  setCounts,
  setTypeSet,
  uniqueId,
  valueAttributes,
  valueColor,
  valueLabel,
  valuesFromList,
  type RawEffect,
  type RawEffectParam,
  type RawGame,
  type RawValue,
  type RawVariable,
  type SetInfo,
} from './game-model.ts';
import { cardPlaceholder, gameIcons, typePreview } from './game-render.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { gameHead } from './nav.ts';
import { elementHash, elementKindLabel, newElementHash } from './routes.ts';
import { iconGlyph, markupPreview, type IconSet } from './structured-form.ts';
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
  const view = await api.game(gameId);
  const lib = await loadStudioLibrary();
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
  // Icon pickers of the settings: the icons of the game's built elements in the style shown.
  const icons =
    tab === 'settings'
      ? await gameIcons(
          lib,
          gameId,
          view.types.map((t) => t.id),
          shownStyle(gameId, view.game.styles).id,
        )
      : new Map<string, { svg: string }>();
  return page(gameId, view, raw, lib, ctx, tab, icons);
}

/** Sample values of an effect parameter for the preview of an effect type's text. */
function sampleParam(p: RawEffectParam, keys: string[]): unknown {
  if (p.default !== undefined && p.default !== null && p.default !== '') return p.default;
  switch (p.kind) {
    case 'number':
      return 2;
    case 'text':
      return p.label;
    case 'flag':
      return true;
    case 'choice':
      return keys[0];
    case 'choices':
      return keys.slice(0, 2);
    case 'amounts':
      return Object.fromEntries(keys.slice(0, 2).map((k, i) => [k, i + 1]));
    case 'options':
      return keys.slice(0, 2).map((k) => ({ [k]: 1 }));
  }
}

function page(
  gameId: string,
  view: GameView,
  raw: RawGame,
  lib: Awaited<ReturnType<typeof loadStudioLibrary>>,
  ctx: ViewContext,
  tab: GameViewTab,
  icons: IconSet,
): HTMLElement {
  const game = view.game!;
  raw.variables ??= {};
  let saved = JSON.stringify(raw);
  const dirty = () => JSON.stringify(raw) !== saved;
  ctx.setDirty(dirty);
  const variables = raw.variables as Record<string, RawVariable>;
  const used = (vid: string) =>
    (raw.types ?? []).some((t) => t.fields.some((f) => f.variable === vid) || Object.values(t.colorBy ?? {}).includes(vid)) ||
    Object.values(raw.effects ?? {}).some((e) => (e.params ?? []).some((p) => p.variable === vid));
  const iconNames = [...(icons?.keys() ?? [])].sort();
  const iconList = h('datalist', { id: `cf-game-icons-${gameId}` }, ...iconNames.map((n) => h('option', { value: n })));

  const saveState = h('span', { class: 'muted' });
  const saveButton = button('Zapisz grę', () => save(), { class: 'primary' });
  /** Problems of the dictionaries and effects as the server will report them (Polish). */
  const liveProblems = h('div', { class: 'live-problems' });
  const touched = () => {
    saveButton.disabled = !dirty();
    saveState.textContent = dirty() ? 'Niezapisane zmiany.' : '';
    const r = parseGame(raw);
    const mine = r.ok ? [] : r.problems.filter((p) => p.startsWith('variables.') || p.startsWith('effects.'));
    liveProblems.replaceChildren(...(mine.length ? [h('ul', { class: 'error small' }, ...mine.map((p) => h('li', {}, p)))] : []));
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
  let effectsReady = false;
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
          const icon = h('input', { type: 'text', value: typeof obj.icon === 'string' ? obj.icon : '', placeholder: `ikona: ${key}`, size: 10, spellcheck: false, autocapitalize: 'off', ariaLabel: `Ikona: ${valueLabel(key, v)}` });
          icon.setAttribute('list', iconList.id);
          const glyph = h('span', { class: 'value-icon' }, iconGlyph(icon.value.trim() || key, icons));
          const attrs = h('input', { type: 'text', value: attributesToText(v), placeholder: 'atrybuty, np. kind: raw', spellcheck: false, ariaLabel: `Atrybuty: ${valueLabel(key, v)}` });
          let attributes = Object.fromEntries(valueAttributes(v));
          const write = () => {
            const next: Exclude<RawValue, string> = {};
            if (vlabel.value.trim()) next.label = vlabel.value;
            if (hex.value.trim()) next.color = hex.value.trim();
            if (icon.value.trim()) next.icon = icon.value.trim();
            Object.assign(next, attributes);
            variable.values[key] = next;
            touched();
          };
          icon.addEventListener('input', () => {
            glyph.replaceChildren(iconGlyph(icon.value.trim() || key, icons));
            write();
          });
          attrs.addEventListener('change', () => {
            const r = attributesFromText(attrs.value);
            if (r.problems.length) ctx.status(r.problems.join('\n'), 'error');
            attributes = r.value;
            write();
          });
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
              ctx.status('Słownik potrzebuje co najmniej jednej wartości.', 'error');
              return;
            }
            delete variable.values[key];
            renderVariables();
            touched();
          }, { class: 'small', title: `Usuń wartość ${key}` });
          const li = h('li', {}, color, vlabel, hex, glyph, icon, attrs, h('code', { class: 'muted small' }, key), remove);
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
        const removeVar = button('Usuń słownik', () => {
          if (!confirm(`Usunąć słownik „${variable.label ?? vid}”?`)) return;
          delete variables[vid];
          renderVariables();
          touched();
        }, { class: 'small', title: used(vid) ? 'Słownik jest używany przez element albo efekt gry' : '' });
        removeVar.disabled = used(vid);
        const box = h(
          'section',
          { class: 'variable' },
          h('div', { class: 'row' }, h('label', {}, 'Słownik ', label), h('code', { class: 'muted' }, vid), removeVar),
          values,
          h('div', { class: 'row' }, newValue, addValue),
        );
        box.dataset.variable = vid;
        return box;
      }),
    );
    if (!Object.keys(variables).length) {
      varsBox.append(h('p', { class: 'muted' }, 'Gra nie ma jeszcze słowników. Słownik to np. kolor (niebieski, żółty, czerwony: karta wybiera jeden, a jego kolor barwi strefę karty) albo surowce (drewno, kamień: koszt karty liczy ich ilości).'));
    }
    // Effect parameters pick dictionaries: their selects follow (once the section exists).
    if (effectsReady) renderEffects();
  };
  renderVariables();
  const newVar = h('input', { type: 'text', placeholder: 'np. Surowce', ariaLabel: 'Nowy słownik' });
  const newValues = h('input', { type: 'text', placeholder: 'np. Drewno, Kamień, Ruda', ariaLabel: 'Wartości nowego słownika' });
  const addVar = button('Dodaj słownik', () => {
    const text = newVar.value.trim();
    const values = valuesFromList(newValues.value);
    if (!text || !Object.keys(values).length) {
      ctx.status('Podaj nazwę słownika i jego wartości oddzielone przecinkami.', 'error');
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

  /* ------------------------------------------------------------ effects */

  const effectsBox = h('div', { class: 'effect-types' });
  /** Rendered after the dictionaries (a parameter picks one of them). */
  function renderEffects(): void {
    const effects = raw.effects ?? {};
    effectsBox.replaceChildren(
      ...Object.entries(effects).map(([eid, effect]) => effectEditor(eid, effect)),
      ...(Object.keys(effects).length ? [] : [h('p', { class: 'muted' }, 'Gra nie ma jeszcze efektów. Efekt to np. „Produkcja” z parametrem „warianty ilości” i tekstem „Produkuje {options}”; karta z polem „lista efektów” wybiera efekty i ich wartości.')]),
    );
  }

  const effectEditor = (eid: string, effect: RawEffect): HTMLElement => {
    const params = effect.params ?? [];
    const changed = (structural = false) => {
      if (!params.length) delete effect.params;
      else effect.params = params;
      touched();
      if (structural) renderEffects();
      else preview();
    };
    const label = h('input', { type: 'text', value: effect.label ?? '', placeholder: eid, ariaLabel: `Nazwa efektu ${eid}` });
    label.addEventListener('input', () => {
      effect.label = label.value;
      changed();
    });

    const paramRow = (p: RawEffectParam, i: number): HTMLElement => {
      const plabel = h('input', { type: 'text', value: p.label, ariaLabel: `${eid}: nazwa parametru ${p.id}` });
      plabel.addEventListener('input', () => {
        p.label = plabel.value;
        changed();
      });
      const kind = h('select', { ariaLabel: `${eid}: rodzaj parametru ${p.id}` });
      for (const k of PARAM_KIND_OPTIONS) kind.append(h('option', { value: k.kind, textContent: k.label }));
      kind.value = p.kind;
      kind.addEventListener('change', () => {
        params[i] = normalizeParam({ ...p, kind: kind.value as RawEffectParam['kind'] }, variables, true);
        changed(true);
      });
      const parts: HTMLElement[] = [plabel, h('code', { class: 'muted small', title: 'w tekście jako' }, `{${p.id}}`), kind];
      if (paramNeedsVariable(p.kind)) {
        const variable = h('select', { ariaLabel: `${eid}: słownik parametru ${p.id}` });
        for (const [vid, v] of Object.entries(variables)) variable.append(h('option', { value: vid, textContent: v.label ?? vid }));
        if (!Object.keys(variables).length) variable.append(h('option', { value: '', textContent: '(gra nie ma słowników)' }));
        variable.value = p.variable ?? '';
        variable.addEventListener('change', () => {
          params[i] = normalizeParam({ ...p, variable: variable.value || undefined }, variables, true);
          changed(true);
        });
        parts.push(variable);
      }
      if (p.kind === 'number' || p.kind === 'text') {
        const def = h('input', { type: p.kind === 'number' ? 'number' : 'text', value: p.default === undefined ? '' : String(p.default), placeholder: 'domyślnie', size: 6, ariaLabel: `${eid}: wartość domyślna ${p.id}` });
        def.addEventListener('input', () => {
          const v = def.value.trim();
          if (v === '') delete p.default;
          else p.default = p.kind === 'number' && Number.isFinite(Number(v)) ? Number(v) : def.value;
          changed();
        });
        parts.push(def);
      } else if (p.default !== undefined) {
        parts.push(h('span', { class: 'muted small', title: 'Zmień w game.yaml' }, `domyślnie: ${JSON.stringify(p.default)}`));
      }
      const up = button('↑', () => {
        moveItem(params, i, i - 1);
        changed(true);
      }, { class: 'small', title: 'Przesuń wyżej' });
      const remove = button('×', () => {
        params.splice(i, 1);
        changed(true);
      }, { class: 'small', title: `Usuń parametr ${p.id}` });
      const li = h('li', { class: 'row effect-param' }, ...parts, up, remove);
      li.dataset.param = p.id;
      return li;
    };

    const newLabel = h('input', { type: 'text', placeholder: 'np. Surowce', ariaLabel: `${eid}: nowy parametr` });
    const newKind = h('select', { ariaLabel: `${eid}: rodzaj nowego parametru` });
    for (const k of PARAM_KIND_OPTIONS) newKind.append(h('option', { value: k.kind, textContent: k.label }));
    const addParam = button('Dodaj parametr', () => {
      if (!newLabel.value.trim()) return ctx.status('Podaj nazwę parametru.', 'error');
      params.push(newEffectParam({ ...effect, params }, newLabel.value, newKind.value as RawEffectParam['kind'], variables));
      changed(true);
    }, { class: 'small' });

    const text = h('textarea', { rows: 2, value: effect.text ?? '', placeholder: [effect.label, ...params.map((p) => `{${p.id}}`)].join(' '), ariaLabel: `${eid}: tekst efektu` });
    text.addEventListener('input', () => {
      if (text.value.trim()) effect.text = text.value;
      else delete effect.text;
      changed();
    });
    const insert = (snippet: string) => {
      const start = text.selectionStart ?? text.value.length;
      text.setRangeText(snippet, start, text.selectionEnd ?? start, 'end');
      text.focus();
      text.dispatchEvent(new Event('input'));
    };
    const graphic = h('input', { type: 'text', value: effect.graphic ?? '', placeholder: 'np. :shield*{sila}:', spellcheck: false, autocapitalize: 'off', ariaLabel: `${eid}: grafika efektu` });
    graphic.addEventListener('input', () => {
      if (graphic.value.trim()) effect.graphic = graphic.value;
      else delete effect.graphic;
      changed();
    });
    const placeholders = h('div', { class: 'row placeholders' }, ...params.map((p) => button(`{${p.id}}`, () => insert(`{${p.id}}`), { class: 'small', title: `Wstaw: ${p.label}` })));
    const picker = h('div', { class: 'icon-picker', role: 'group', ariaLabel: `${eid}: wstaw ikonę` });
    for (const name of iconNames) {
      const b = h('button', { type: 'button', class: 'icon-btn', title: `:${name}:` }, iconGlyph(name, icons), h('span', {}, name));
      b.addEventListener('click', () => insert(`:${name}:`));
      picker.append(b);
    }

    const previewBox = h('div', { class: 'effect-text' });
    function preview(): void {
      const spec = {
        label: effect.label,
        text: effect.text ?? [effect.label, ...params.map((p) => `{${p.id}}`)].join(' '),
        graphic: effect.graphic,
        params: Object.fromEntries(
          params.map((p) => {
            const variable = (p.variable === undefined ? undefined : variables[p.variable]) as Parameters<typeof variableIcons>[0];
            return [p.id, { kind: p.kind, label: p.label, icons: variableIcons(variable), ...numberedSpec(variable), ...(p.default !== undefined && p.default !== null ? { default: p.default } : {}) }];
          }),
        ),
      };
      const sample = Object.fromEntries(params.map((p) => [p.id, sampleParam(p, Object.keys(p.variable === undefined ? {} : (variables[p.variable]?.values ?? {})))]));
      previewBox.replaceChildren(
        h('span', { class: 'muted small' }, 'Przykład: '),
        markupPreview(effectMarkup(spec, sample), icons),
        ...(effect.graphic ? [h('span', { class: 'muted small' }, 'Grafika: '), markupPreview(graphicMarkup(spec, sample), icons)] : []),
      );
    }
    preview();

    const removeEffect = button('Usuń efekt', () => {
      if (!confirm(`Usunąć efekt „${effect.label || eid}”? Karty, które go używają, pokażą błąd.`)) return;
      const { [eid]: _gone, ...rest } = raw.effects ?? {};
      if (Object.keys(rest).length) raw.effects = rest;
      else delete raw.effects;
      touched();
      renderEffects();
    }, { class: 'small' });

    const box = h(
      'section',
      { class: 'effect-type' },
      h('div', { class: 'row' }, h('label', {}, 'Efekt ', label), h('code', { class: 'muted' }, eid), removeEffect),
      h('h4', {}, 'Parametry'),
      params.length ? h('ol', { class: 'params' }, ...params.map(paramRow)) : h('p', { class: 'muted small' }, 'Bez parametrów.'),
      h('div', { class: 'row new-param' }, newLabel, newKind, addParam),
      h('h4', {}, 'Tekst na karcie'),
      h('p', { class: 'muted small' }, '{parametr} wstawia wartość parametru (słowniki jako ikony, warianty ilości rozdzielone „ / ”); :ikona: wstawia ikonę, **pogrubienie**. Pusty tekst: nazwa efektu i wszystkie parametry.'),
      text,
      placeholders,
      iconNames.length ? picker : null,
      h('h4', {}, 'Grafika na karcie'),
      h('p', { class: 'muted small' }, 'Dla miejsc na obrazek: {parametr} rysuje ikony, :ikona|{liczba}: ikonę z liczbą, :ikona*{liczba}: powtórzoną ikonę, <- -> strzałki, [parametr=wartość …] fragment warunkowy. Pusta grafika: tekst efektu.'),
      graphic,
      previewBox,
    );
    box.dataset.effect = eid;
    return box;
  };

  const newEffect = h('input', { type: 'text', placeholder: 'np. Produkcja', ariaLabel: 'Nowy efekt' });
  const addEffect = button('Dodaj efekt', () => {
    try {
      addEffectType(raw, newEffect.value);
      newEffect.value = '';
      touched();
      renderEffects();
    } catch (err) {
      ctx.status(errorText(err), 'error');
    }
  });
  newEffect.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addEffect.click();
  });
  effectsReady = true;
  renderEffects();

  /* ------------------------------------------------------------ elements */

  const style = shownStyle(gameId, game.styles);
  const sets = gameSets(game.expansions);
  const counts = setCounts(view.types);
  const elementsLabel = (n: number) => plural(n, 'element', 'elementy', 'elementów');

  /** Saves game.yaml as saved (not this page's unsaved edits) after `change`, then re-renders. */
  const saveFresh = async (change: (fresh: RawGame) => void, done: string): Promise<void> => {
    if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
    try {
      const fresh = rawGame(parse(view.text));
      change(fresh);
      await api.saveGame(gameId, { game: fresh });
      ctx.status(done, 'ok');
      ctx.setDirty(null);
      ctx.rerender();
    } catch (err) {
      const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
      ctx.status(`${errorText(err)}${details}`, 'error');
    }
  };

  const moveElement = (status: TypeStatus, to: SetInfo) =>
    saveFresh((fresh) => {
      const type = (fresh.types ?? []).find((t) => t.id === status.id);
      if (!type) throw new Error(`Gra nie ma elementu „${status.id}”.`);
      setTypeSet(type, to.id);
    }, `Element „${status.name}” jest teraz w: ${to.label}.`);

  const moveButtons = (status: TypeStatus) =>
    moveActions(status.set, sets).map((a) => {
      const b = button(a.label, () => void moveElement(status, sets.find((s) => s.id === a.set)!), { class: 'small move' });
      b.dataset.set = a.set;
      return b;
    });

  const typeItem = (status: TypeStatus): HTMLElement => {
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
    // Cards of this element that sit in other sets (their own `set`).
    const elsewhere = Object.entries(status.counts)
      .filter(([set]) => set !== status.set)
      .map(([set, n]) => `${sets.find((s) => s.id === set)?.label ?? set}: ${cardsLabel(n)}`);
    const li = h(
      'li',
      { class: 'type-card' },
      design ? h('a', { href: elementHash(gameId, status.id, 'data'), class: 'type-thumb' }, holder) : h('div', { class: 'type-thumb' }, holder),
      h(
        'div',
        { class: 'type-info' },
        h('strong', { class: 'type-name' }, status.name, h('span', { class: 'badge kind' }, elementKindLabel(status.kind))),
        h('span', { class: 'muted small' }, `${cardsLabel(status.cards)} · ${design ? `wygląd ${design}` : hasLook ? `bez wyglądu w stylu „${style.label}”` : 'bez wyglądu'}`),
        elsewhere.length ? h('span', { class: 'muted small set-elsewhere' }, `W innych zestawach: ${elsewhere.join('; ')}`) : null,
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
        h('div', { class: 'row move-actions' }, ...moveButtons(status)),
      ),
    );
    li.dataset.type = status.id;
    return li;
  };

  /** An element of another set with cards in this one (e.g. new expansion cards of a base element). */
  const guestItem = (status: TypeStatus, set: SetInfo): HTMLElement => {
    const home = sets.find((s) => s.id === status.set)?.label ?? status.set;
    const li = h(
      'li',
      { class: 'type-card guest' },
      h(
        'div',
        { class: 'type-info' },
        h('strong', { class: 'type-name' }, h('a', { href: elementHash(gameId, status.id) }, status.name), h('span', { class: 'badge kind' }, elementKindLabel(status.kind))),
        h('span', { class: 'muted small' }, `${cardsLabel(status.counts[set.id] ?? 0)} w tym zestawie · element: ${home}`),
      ),
    );
    li.dataset.type = status.id;
    li.dataset.guest = 'true';
    return li;
  };

  const expansionVariants = (set: SetInfo) => {
    const id = set.id.slice('expansion:'.length);
    const variants = game.expansions[id]?.variants ?? [];
    const candidates = view.types.filter((type) => type.counts.base && type.counts[set.id]);
    const editor = h('div', {});
    const panel = h('details', {}, h('summary', {}, `Warianty podstawki (${variants.length})`),
      h('ul', {}, ...variants.map((variant) => h('li', {}, `${variant.element}: ${variant.base} → ${variant.card} `,
        button('Usuń zastąpienie', () => void saveFresh((fresh) => {
          const expansion = fresh.expansions?.[id];
          if (expansion) expansion.variants = expansion.variants?.filter((entry) =>
            entry.element !== variant.element || entry.base !== variant.base);
        }, 'Usunięto zastąpienie.'), { class: 'small' }),
      ))),
      editor,
    );
    if (!candidates.length) {
      editor.append(h('p', { class: 'muted small' }, 'Dodaj kartę do podstawki i kartę-wariant do tego dodatku w obrębie tego samego elementu.'));
      return panel;
    }
    const element = h('select', { ariaLabel: 'Element wariantu' }, ...candidates.map((type) => h('option', { value: type.id, textContent: type.name })));
    const base = h('select', { ariaLabel: 'Karta podstawowa' });
    const card = h('select', { ariaLabel: 'Karta wariantu' });
    const status = h('p', { class: 'muted small', role: 'status' });
    const save = button('Zastąp kartę', () => {
      const variant = { element: element.value, base: base.value, card: card.value };
      void saveFresh((fresh) => {
        const expansion = fresh.expansions?.[id];
        if (!expansion) throw new Error('Dodatek już nie istnieje.');
        expansion.variants = [...(expansion.variants ?? []).filter((entry) =>
          entry.element !== variant.element || (entry.base !== variant.base && entry.card !== variant.card)), variant];
      }, 'Dodano zastąpienie.');
    });
    const load = async () => {
      const selected = element.value;
      save.disabled = true;
      try {
        const { cards } = await api.cards(gameId, selected);
        if (element.value !== selected) return;
        const options = (from: string) => cards.filter((entry) => entry.set === from).map((entry) => h('option', { value: entry.id, textContent: entry.id }));
        base.replaceChildren(...options('base'));
        card.replaceChildren(...options(set.id));
        save.disabled = !base.value || !card.value;
        status.textContent = '';
      } catch (err) {
        if (selected === element.value) status.textContent = errorText(err);
      }
    };
    save.disabled = true;
    element.addEventListener('change', () => void load());
    panel.addEventListener('toggle', () => { if (panel.open) void load(); });
    editor.append(h('p', { class: 'muted small' }, 'Gdy zaznaczysz dodatek, wariant zastąpi kartę z podstawki. Jeśli dwa dodatki zastępują tę samą kartę, wygrywa ostatni na liście dodatków.'),
      h('div', { class: 'row' }, h('label', {}, 'Element ', element), h('label', {}, 'Zamiast ', base), h('label', {}, 'Pokaż ', card), save), status);
    return panel;
  };

  const setSection = (set: SetInfo): HTMLElement => {
    const own = view.types.filter((t) => t.set === set.id);
    const guests = view.types.filter((t) => t.set !== set.id && (t.counts[set.id] ?? 0) > 0);
    const n = counts[set.id] ?? { elements: 0, cards: 0 };
    const expansion = set.id.startsWith('expansion:');
    const empty = !own.length && !guests.length;
    let removeExpansion: HTMLButtonElement | null = null;
    if (expansion) {
      removeExpansion = button('Usuń dodatek', () => {
        if (!confirm(`Usunąć pusty dodatek „${set.name}”?`)) return;
        void saveFresh((fresh) => deleteExpansion(fresh, set.id), `Usunięto dodatek „${set.name}”.`);
      }, { class: 'small', title: empty ? '' : 'Dodatek ma elementy albo karty; przenieś je najpierw' });
      removeExpansion.disabled = !empty;
    }
    const hint =
      set.id === 'draft'
        ? 'Pracownia jest pusta. Tu trafiają nowe elementy i karty, dopóki ich nie przeniesiesz do gry albo dodatku.'
        : expansion
          ? 'Dodatek nie ma jeszcze elementów ani kart. Przenieś tu element albo kartę, albo dodaj nowy element.'
          : 'Gra podstawowa nie ma jeszcze elementów. Element to np. karty Kabel, żetony albo plansza: jeden wygląd i stały zestaw pól.';
    const section = h(
      'section',
      { class: `set-section${set.id === 'draft' ? ' workshop' : ''}` },
      h('h2', {}, set.label, h('span', { class: 'muted small set-counts' }, ` · ${elementsLabel(n.elements)} · ${cardsLabel(n.cards)}`)),
      set.id === 'draft' ? h('p', { class: 'muted small' }, 'Pracownia: elementy i karty w przygotowaniu. Galeria i Eksport pokazują je tylko po zaznaczeniu; Publikuj nigdy ich nie obejmuje.') : null,
      empty ? h('p', { class: 'muted' }, hint) : h('ul', { class: 'type-list' }, ...own.map(typeItem), ...guests.map((t) => guestItem(t, set))),
      h('div', { class: 'row' }, h('a', { class: 'button small', href: newElementHash(gameId, undefined, set.id) }, 'Nowy element tutaj'), removeExpansion),
      expansion ? expansionVariants(set) : null,
    );
    section.dataset.set = set.id;
    return section;
  };

  const newExpansion = button('Nowy dodatek', () => {
    const name = prompt('Nazwa dodatku:')?.trim();
    if (!name) return;
    void saveFresh((fresh) => void addExpansion(fresh, name), `Dodano dodatek „${name}”.`);
  });

  /* ------------------------------------------------------------ actions */

  const publish = button('Publikuj', async () => {
    if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
    if (game.private) {
      ctx.status(`Gra „${game.name}” jest prywatna (cudza gra), więc nie jest publikowana. Eksport PNG/TTS/PDF działa bez publikowania.`, 'error');
      return;
    }
    if (!confirm(`Opublikować grę „${game.name}”? Karty gry podstawowej i dodatków, we wszystkich stylach, będą publiczne (dla innych aplikacji, np. boardgame-studio). Pracownia nie jest publikowana.`)) return;
    try {
      const r = await api.publishGame(gameId);
      const skipped = r.drafts.types.length || r.drafts.cards ? ` Pracownia pominięta (${elementsLabel(r.drafts.types.length)}; ${cardsLabel(r.drafts.cards)} innych elementów).` : '';
      ctx.status(`Opublikowano: ${r.decks.join(', ')} (${r.files.length} plików). Widoczne w opublikowanej bibliotece w ciągu 30 s.${skipped}`, 'ok');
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
          h('h2', {}, 'Słowniki'),
          h(
            'p',
            { class: 'muted small' },
            'Słownik to lista wartości gry (np. kolory, surowce). Pole „wybór ze słownika” wybiera jedną wartość, a jej kolor barwi strefę wyglądu (zakładka „Wygląd” elementu); pole „koszt / ilości” liczy wartości (np. drewno: 2) i pokazuje ich ikony. Atrybuty (np. kind: raw) to dodatkowe dane wartości albo zmienne CSS wyglądu.',
          ),
          varsBox,
          h('div', { class: 'row new-variable' }, newVar, newValues, addVar),
          h('h2', {}, 'Efekty'),
          h('p', { class: 'muted small' }, 'Rodzaje efektów dla pól „lista efektów”: parametry i tekst, który karta pokazuje (jeden akapit na efekt).'),
          effectsBox,
          h('div', { class: 'row new-effect' }, newEffect, addEffect),
          liveProblems,
          iconList,
          h('div', { class: 'controls sticky-save' }, saveButton, saveState),
          h('details', { class: 'advanced' }, h('summary', {}, 'Zaawansowane'), h('p', { class: 'muted small' }, `Plik: games/${gameId}/game.yaml`), h('pre', { class: 'yaml' }, view.text), deleteGame),
        ]
      : [
          h('p', { class: 'lead' }, `${elementsLabel(view.types.length)} · ${cardsLabel(totalCards)}`),
          view.problems.length ? h('ul', { class: 'error' }, ...view.problems.map((p) => h('li', {}, p))) : null,
          h(
            'div',
            { class: 'controls game-actions' },
             h('a', { class: 'button primary', href: newElementHash(gameId) }, 'Nowy element'),
             gameId === 'tor-lotu' && view.starterUpdate
               ? button('Pobierz brakujące grafiki torów', async () => {
                   if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
                   ctx.status('Pobieranie grafik torów z generatora…', 'ok');
                   try {
                     await api.installStarter(gameId);
                     ctx.status('Grafiki torów są aktualne.', 'ok');
                     ctx.rerender();
                   } catch (err) {
                     const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
                     ctx.status(`${errorText(err)}${details}`, 'error');
                   }
                 })
               : null,
             gameId === 'bomba' && view.starterUpdate
               ? button('Zaktualizuj zestaw Bomby', async () => {
                   if (dirty()) return ctx.status('Najpierw zapisz zmiany gry.', 'error');
                   try {
                     await api.installSampleMission();
                     ctx.status('Uzupełniono zestaw. Wybierz „Publikuj”, żeby udostępnić karty w Kablach.', 'ok');
                     ctx.rerender();
                   } catch (err) {
                     const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
                     ctx.status(`${errorText(err)}${details}`, 'error');
                   }
                 })
               : null,
            newExpansion,
            publish,
            button('Opisz grę asystentowi', () => presetAssistant(`Gra ${game.name} ma `)),
          ),
          ...sets.map(setSection),
        ];
  return h(
    'main',
    { class: `page with-assistant game-page game-${tab}` },
    h('div', {}, ...head, ...content),
    assistantPanel({ view: 'game', game: gameId, refresh: ctx.rerender }),
  );
}
