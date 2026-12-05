/**
 * Editors of structured card values (docs/studio.md, „Słowniki, koszty i efekty”):
 *
 * - `amountsEditor`: a „koszt / ilości” field (`{coin: 1, wood: 2}`): one number input per
 *   dictionary value that has a count (zeros hidden), „+ dodaj” adds a value,
 * - `effectsEditor`: a „lista efektów” field (`[{type: produce, options: […]}, …]`): add an
 *   effect by its type, edit its parameters by kind, reorder, delete; the effect's text is
 *   rendered live under it,
 * - `markupPreview`: rich text markup (`:wood|2:`, `**bold**`) as HTML with the template's icons.
 *
 * The editors keep their own copy of the value and call `onChange` with the whole value
 * (`undefined`: empty), so a card stores exactly the shape deck.yaml has.
 */
import type { LoadedTemplate } from '../../src/loader.ts';
import type { GameDef, GameEffectParam, GameVariable } from '../../src/schema.ts';
import { effectMarkup, effectsMarkup } from '../../src/structured.ts';
import { effectTypesSpec, variableIcons } from '../server/game-compile.ts';
import { button, h } from './dom.ts';
import { cleanEffects, moveItem, newEffect } from './game-model.ts';

/** Icon name -> sanitised SVG (a template's icons, or the icons of a game's designs). */
export type IconSet = ReadonlyMap<string, { svg: string }> | null | undefined;

type Game = Pick<GameDef, 'variables' | 'effects'>;

const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** An icon as a small glyph (the icon's name in colons when the set does not have it). */
export function iconGlyph(name: string, icons: IconSet): HTMLElement {
  const svg = icons?.get(name)?.svg;
  if (!svg) return h('code', { class: 'glyph missing', title: `brak ikony „${name}”` }, `:${name}:`);
  const glyph = h('span', { class: 'glyph', title: name });
  // Sanitised by the loader (sanitizeSvg).
  glyph.innerHTML = svg;
  return glyph;
}

const INLINE_RE = /:([a-z][a-z0-9_-]*)(?:\|([^:\n]*))?:|\*\*([^*]+)\*\*|\*([^*]+)\*/g;

/** Rich text markup as HTML: paragraphs, icons (`:wood:`, `:wood|2:`), bold and italic. */
export function markupPreview(markup: string, icons: IconSet): HTMLElement {
  const box = h('div', { class: 'markup-preview' });
  for (const para of markup.split(/\n\s*\n/)) {
    if (!para.trim()) continue;
    const p = h('p', {});
    let at = 0;
    for (const m of para.matchAll(INLINE_RE)) {
      if (m.index > at) p.append(para.slice(at, m.index));
      if (m[1] !== undefined) {
        const glyph = iconGlyph(m[1], icons);
        p.append(m[2] ? h('span', { class: 'icon-badge' }, glyph, h('span', { class: 'count' }, m[2])) : glyph);
      } else if (m[3] !== undefined) p.append(h('strong', {}, m[3]));
      else p.append(h('em', {}, m[4]!));
      at = m.index + m[0].length;
    }
    if (at < para.length) p.append(para.slice(at));
    box.append(p);
  }
  if (!box.childElementCount) box.append(h('span', { class: 'muted' }, '(pusty tekst)'));
  return box;
}

/** An effect list as HTML (the table view): one paragraph per effect. */
export function effectsPreview(game: Game, value: unknown, icons: IconSet): HTMLElement {
  const r = effectsMarkup({ kind: 'effects', types: effectTypesSpec(game) }, value);
  const box = markupPreview(r.text, icons);
  if (r.unknown.length) box.append(h('p', { class: 'warn small' }, `Nieznane efekty: ${r.unknown.join(', ')}`));
  return box;
}

/* ------------------------------------------------------------------ amounts */

export interface AmountsEditorOptions {
  variable: GameVariable | undefined;
  value: unknown;
  icons: IconSet;
  /** Accessible name of the editor (the field or parameter label). */
  label: string;
  onChange: (value: Record<string, number> | undefined) => void;
}

/** Number inputs per dictionary value with a count; zeros are hidden, „+ dodaj” adds a value. */
export function amountsEditor(opts: AmountsEditorOptions): HTMLElement {
  const values = opts.variable?.values ?? {};
  const keys = Object.keys(values);
  const iconOf = variableIcons(opts.variable);
  const map: Record<string, number> = {};
  if (isMap(opts.value)) for (const [k, n] of Object.entries(opts.value)) if (typeof n === 'number' && n > 0) map[k] = n;

  const box = h('div', { class: 'amounts-editor', role: 'group', ariaLabel: opts.label });
  const ordered = () => [...keys.filter((k) => map[k] !== undefined), ...Object.keys(map).filter((k) => !keys.includes(k))];
  const emit = () => {
    const out = Object.fromEntries(ordered().filter((k) => (map[k] ?? 0) > 0).map((k) => [k, map[k]!]));
    opts.onChange(Object.keys(out).length ? out : undefined);
  };

  const render = (focus?: string) => {
    const list = h('ul', { class: 'amounts' });
    for (const key of ordered()) {
      const known = keys.includes(key);
      const name = values[key]?.label ?? key;
      const input = h('input', { type: 'number', inputMode: 'numeric', min: '0', max: '999', step: '1', value: String(map[key] ?? 0), ariaLabel: `${opts.label}: ${name}` });
      input.addEventListener('input', () => {
        const n = Number(input.value);
        if (input.value.trim() === '' || !Number.isInteger(n) || n < 0) return;
        map[key] = n;
        emit();
      });
      // A zero disappears once the user leaves the input.
      input.addEventListener('change', () => {
        if (!((map[key] ?? 0) > 0)) {
          delete map[key];
          emit();
          render();
        }
      });
      const remove = button('×', () => {
        delete map[key];
        emit();
        render();
      }, { class: 'small', title: `Usuń: ${name}` });
      const li = h('li', { class: known ? '' : 'invalid' }, iconGlyph(iconOf[key] ?? key, opts.icons), h('span', { class: 'amount-label' }, name), input, remove);
      if (!known) li.title = 'Słownik nie ma tej wartości';
      li.dataset.value = key;
      list.append(li);
      if (key === focus) queueMicrotask(() => input.select());
    }
    const free = keys.filter((k) => map[k] === undefined);
    const pick = h('select', { ariaLabel: `${opts.label}: wartość do dodania` });
    for (const k of free) pick.append(h('option', { value: k, textContent: values[k]?.label ?? k }));
    const add = button('+ dodaj', () => {
      if (!pick.value) return;
      map[pick.value] = 1;
      emit();
      render(pick.value);
    }, { class: 'small' });
    const adder = free.length ? h('div', { class: 'row amounts-add' }, pick, add) : null;
    box.replaceChildren(
      ...(keys.length ? [] : [h('p', { class: 'warn small' }, 'Słownik tego pola nie ma wartości (Ustawienia gry → Słowniki).')]),
      ...(list.childElementCount ? [list] : [h('span', { class: 'muted small' }, 'brak (0)')]),
      ...(adder ? [adder] : []),
    );
  };
  render();
  return box;
}

/* ------------------------------------------------------------------ effects */

export interface EffectsEditorOptions {
  game: Game;
  value: unknown;
  icons: IconSet;
  label: string;
  onChange: (value: Record<string, unknown>[] | undefined) => void;
}

/** The list editor of an effects field: add by type, parameters by kind, reorder, delete, live text. */
export function effectsEditor(opts: EffectsEditorOptions): HTMLElement {
  const { game } = opts;
  const spec = effectTypesSpec(game);
  const list: Record<string, unknown>[] = Array.isArray(opts.value) ? opts.value.filter(isMap).map((x) => structuredClone(x)) : [];
  const box = h('div', { class: 'effects-editor', role: 'group', ariaLabel: opts.label });
  const previews: (() => void)[] = [];

  const emit = () => {
    const clean = cleanEffects(list);
    opts.onChange(clean.length ? clean : undefined);
    for (const p of previews) p();
  };

  const paramControl = (item: Record<string, unknown>, p: GameEffectParam, label: string): HTMLElement => {
    const variable = p.variable === undefined ? undefined : game.variables[p.variable];
    const vkeys = Object.keys(variable?.values ?? {});
    const vlabel = (k: string) => variable?.values[k]?.label ?? k;
    const icons = variableIcons(variable);
    const placeholder = p.default === undefined || p.default === null ? '' : `domyślnie: ${String(p.default)}`;
    const setParam = (v: unknown) => {
      if (v === undefined) delete item[p.id];
      else item[p.id] = v;
      emit();
    };
    switch (p.kind) {
      case 'number': {
        const input = h('input', { type: 'number', step: 'any', value: item[p.id] === undefined ? '' : String(item[p.id]), placeholder, ariaLabel: label });
        input.addEventListener('input', () => {
          const v = input.value.trim();
          setParam(v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
        });
        return input;
      }
      case 'text': {
        const input = h('input', { type: 'text', value: item[p.id] === undefined ? '' : String(item[p.id]), placeholder, ariaLabel: label });
        input.addEventListener('input', () => setParam(input.value === '' ? undefined : input.value));
        return input;
      }
      case 'flag': {
        const check = h('input', { type: 'checkbox', checked: item[p.id] === true, ariaLabel: label });
        check.addEventListener('change', () => setParam(check.checked ? true : undefined));
        return check;
      }
      case 'choice': {
        const select = h('select', { ariaLabel: label });
        select.append(h('option', { value: '', textContent: placeholder ? `(${placeholder})` : '—' }));
        for (const k of vkeys) select.append(h('option', { value: k, textContent: vlabel(k) }));
        const current = typeof item[p.id] === 'string' ? (item[p.id] as string) : '';
        if (current && !vkeys.includes(current)) select.append(h('option', { value: current, textContent: `${current} (nie ma w słowniku)` }));
        select.value = current;
        select.addEventListener('change', () => setParam(select.value || undefined));
        return select;
      }
      case 'choices': {
        const picked = new Set((Array.isArray(item[p.id]) ? (item[p.id] as unknown[]) : item[p.id] === undefined ? [] : [item[p.id]]).map(String));
        const group = h('div', { class: 'choices', role: 'group', ariaLabel: label });
        for (const k of vkeys) {
          const check = h('input', { type: 'checkbox', checked: picked.has(k) });
          check.addEventListener('change', () => {
            if (check.checked) picked.add(k);
            else picked.delete(k);
            const ordered = vkeys.filter((x) => picked.has(x));
            setParam(ordered.length ? ordered : undefined);
          });
          group.append(h('label', { class: 'check' }, check, iconGlyph(icons[k] ?? k, opts.icons), ` ${vlabel(k)}`));
        }
        return group;
      }
      case 'amounts':
        return amountsEditor({ variable, value: item[p.id], icons: opts.icons, label, onChange: setParam });
      case 'options': {
        const options: Record<string, number>[] = (Array.isArray(item[p.id]) ? (item[p.id] as unknown[]) : []).filter(isMap).map((o) => ({ ...(o as Record<string, number>) }));
        const wrap = h('div', { class: 'options-editor', role: 'group', ariaLabel: label });
        const write = () => setParam(options.length ? options.map((o) => ({ ...o })) : undefined);
        const render = () => {
          wrap.replaceChildren(
            ...options.flatMap((o, i) => [
              ...(i > 0 ? [h('div', { class: 'muted small or' }, 'albo')] : []),
              h(
                'div',
                { class: 'option' },
                amountsEditor({
                  variable,
                  value: o,
                  icons: opts.icons,
                  label: `${label}, wariant ${i + 1}`,
                  onChange: (v) => {
                    options[i] = v ?? {};
                    write();
                  },
                }),
                button('× wariant', () => {
                  options.splice(i, 1);
                  write();
                  render();
                }, { class: 'small', title: `Usuń wariant ${i + 1}` }),
              ),
            ]),
            button('+ wariant', () => {
              options.push({});
              render();
            }, { class: 'small' }),
          );
        };
        render();
        return wrap;
      }
    }
  };

  const render = () => {
    previews.length = 0;
    const items = list.map((item, i) => {
      const type = typeof item.type === 'string' ? item.type : '';
      const def = game.effects[type];
      const head = h(
        'div',
        { class: 'effect-head' },
        h('strong', {}, `${i + 1}. ${def?.label ?? `${type || '?'} (nieznany efekt)`}`),
        button('↑', () => {
          moveItem(list, i, i - 1);
          emit();
          render();
        }, { class: 'small', title: 'Przesuń wyżej' }),
        button('↓', () => {
          moveItem(list, i, i + 1);
          emit();
          render();
        }, { class: 'small', title: 'Przesuń niżej' }),
        button('Usuń', () => {
          list.splice(i, 1);
          emit();
          render();
        }, { class: 'small', title: 'Usuń efekt' }),
      );
      const params = (def?.params ?? []).map((p) => {
        const label = `${def!.label}: ${p.label}`;
        const control = paramControl(item, p, label);
        const row = h('div', { class: 'effect-param' }, h('span', { class: 'label' }, p.label), control);
        row.dataset.param = p.id;
        return row;
      });
      const text = h('div', { class: 'effect-text' });
      const preview = () => {
        const t = spec[type];
        text.replaceChildren(t ? markupPreview(effectMarkup(t, cleanEffects([item])[0]!), opts.icons) : h('span', { class: 'warn small' }, 'Gra nie ma takiego efektu.'));
      };
      preview();
      previews.push(preview);
      const li = h('li', { class: 'effect' }, head, ...params, text);
      li.dataset.effect = type;
      return li;
    });
    const types = Object.entries(game.effects);
    const pick = h('select', { ariaLabel: `${opts.label}: rodzaj nowego efektu` });
    for (const [id, e] of types) pick.append(h('option', { value: id, textContent: e.label }));
    const add = button('+ dodaj efekt', () => {
      if (!pick.value) return;
      list.push(newEffect(pick.value, game.effects[pick.value]));
      emit();
      render();
    }, { class: 'small' });
    box.replaceChildren(
      items.length ? h('ol', { class: 'effects' }, ...items) : h('p', { class: 'muted small' }, 'Brak efektów.'),
      types.length ? h('div', { class: 'row effects-add' }, pick, add) : h('p', { class: 'warn small' }, 'Gra nie ma jeszcze rodzajów efektów (Ustawienia gry → Efekty).'),
    );
  };
  render();
  return box;
}
