/**
 * The card form of a card type: one control per field of the type (game.yaml), labelled with
 * the field's label. Used by the card editor and by the type wizard's sample values.
 *
 * | kind     | control                                                 |
 * |----------|---------------------------------------------------------|
 * | text     | input (a long text can wrap: textarea)                  |
 * | richtext | textarea + icon picker (inserts `:icon:`)               |
 * | number   | number input (range from the type)                      |
 * | value    | input; numbers stay numbers                             |
 * | icons    | icon names separated by commas + icon picker            |
 * | art      | path, the deck's pictures, upload                       |
 * | choice   | buttons with the values' colours (radio group)          |
 * | amounts  | number inputs per dictionary value, „+ dodaj”           |
 * | effects  | list editor: add by type, params, reorder, live text    |
 *
 * Every change calls `onChange(field, value)`; `undefined` means "no value".
 */
import type { LoadedTemplate } from '../../src/loader.ts';
import type { GameDef, GameType } from '../../src/game-schema.ts';
import { listToText, textToList } from './deck-doc.ts';
import { h } from './dom.ts';
import { iconPicker } from './field-form.ts';
import { kindLabel } from './game-model.ts';
import { amountsEditor, effectsEditor } from './structured-form.ts';

export interface TypeFormOptions {
  type: GameType;
  /** Dictionaries and effect types of the game (amounts and effects fields). */
  game: Pick<GameDef, 'variables' | 'effects'>;
  /** Values of each choice field: key -> label, colour. */
  choices: Record<string, { key: string; label: string; color?: string }[]>;
  values: Record<string, unknown>;
  /** The type's template (icons for the pickers); null while it is not built. */
  template: LoadedTemplate | null;
  /** Pictures in the type's deck folder, relative to it. */
  pictures?: string[];
  upload?: (file: File) => Promise<string>;
  onChange: (field: string, value: unknown) => void;
}

export interface TypeForm {
  element: HTMLElement;
  /** Messages under fields (field id -> messages); `''` is for the whole card. */
  setErrors: (errors: Map<string, string[]>) => void;
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const isNumeric = (s: string) => /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(s);
let uid = 0;

export function buildTypeForm(opts: TypeFormOptions): TypeForm {
  const { type, values } = opts;
  const errorSlots = new Map<string, HTMLElement>();
  const rows: HTMLElement[] = [];

  const row = (id: string, label: string, hint: string, control: HTMLElement, required: boolean, target: HTMLElement | null = control, help?: string) => {
    if (target) target.id ||= `cf-type-field-${++uid}`;
    const errors = h('div', { class: 'field-errors' });
    errors.setAttribute('aria-live', 'polite');
    errorSlots.set(id, errors);
    const head = target
      ? h('label', { htmlFor: target.id }, label, required && h('span', { class: 'req', title: 'wymagane' }, ' *'), h('span', { class: 'kind' }, hint))
      : h('span', { class: 'label' }, label, required && h('span', { class: 'req', title: 'wymagane' }, ' *'), h('span', { class: 'kind' }, hint));
    const wrap = h('div', { class: 'field' }, head, control, help ? h('div', { class: 'help muted small' }, help) : null, errors);
    wrap.dataset.field = id;
    rows.push(wrap);
  };

  for (const f of type.fields) {
    const value = values[f.id];
    const set = (v: unknown) => opts.onChange(f.id, v);
    const hint = kindLabel(f.kind);
    switch (f.kind) {
      case 'choice': {
        const options = opts.choices[f.id] ?? [];
        const group = h('div', { class: 'choice-group', role: 'radiogroup' });
        group.setAttribute('aria-label', f.label);
        const buttons: HTMLButtonElement[] = [];
        const sync = (current: unknown) => {
          for (const b of buttons) b.setAttribute('aria-checked', String(b.dataset.value === str(current)));
        };
        const entries = f.required ? options : [{ key: '', label: 'brak' }, ...options];
        for (const o of entries) {
          const b = h('button', { type: 'button', class: 'choice' }, o.color ? h('span', { class: 'swatch', style: `background:${o.color}` }) : null, o.label);
          b.setAttribute('role', 'radio');
          b.dataset.value = o.key;
          b.addEventListener('click', () => {
            sync(o.key);
            set(o.key || undefined);
          });
          buttons.push(b);
          group.append(b);
        }
        sync(value ?? '');
        row(f.id, f.label, hint, group, f.required, null, f.help);
        break;
      }
      case 'number': {
        const input = h('input', { type: 'number', inputMode: 'numeric', value: str(value), step: 'any' });
        if (f.range) {
          input.min = String(f.range[0]);
          input.max = String(f.range[1]);
        }
        input.addEventListener('input', () => {
          const v = input.value.trim();
          set(v === '' ? undefined : isNumeric(v) ? Number(v.replace(',', '.')) : v);
        });
        row(f.id, f.label, f.range ? `${hint} ${f.range[0]}–${f.range[1]}` : hint, input, f.required, input, f.help);
        break;
      }
      case 'richtext': {
        const area = h('textarea', { value: str(value), rows: 4, spellcheck: true });
        area.addEventListener('input', () => set(area.value === '' ? undefined : area.value));
        const picker = opts.template?.icons.size
          ? iconPicker(opts.template, (icon) => {
              const start = area.selectionStart ?? area.value.length;
              const end = area.selectionEnd ?? start;
              area.setRangeText(`:${icon}:`, start, end, 'end');
              area.focus();
              area.dispatchEvent(new Event('input'));
            })
          : null;
        row(f.id, f.label, `${hint} (**pogrubienie**, :ikona:)`, h('div', { class: 'markup' }, area, picker), f.required, area, f.help);
        break;
      }
      case 'icons': {
        const input = h('input', { type: 'text', value: listToText(value), spellcheck: false, autocapitalize: 'off' });
        input.addEventListener('input', () => {
          const items = textToList(input.value).map(String);
          set(items.length ? items : undefined);
        });
        const picker = opts.template?.icons.size
          ? iconPicker(opts.template, (icon) => {
              input.value = input.value.trim() ? `${input.value.replace(/[,\s]+$/, '')}, ${icon}` : icon;
              input.dispatchEvent(new Event('input'));
            })
          : null;
        row(f.id, f.label, `${hint} (oddzielaj przecinkami)`, h('div', { class: 'markup' }, input, picker), f.required, input, f.help);
        break;
      }
      case 'amounts': {
        const editor = amountsEditor({ variable: opts.game.variables[f.variable!], value, icons: opts.template?.icons, label: f.label, onChange: set });
        row(f.id, f.label, hint, editor, f.required, null, f.help);
        break;
      }
      case 'effects': {
        const editor = effectsEditor({ game: opts.game, value, icons: opts.template?.icons, label: f.label, onChange: set });
        row(f.id, f.label, hint, editor, f.required, null, f.help);
        break;
      }
      case 'art': {
        const input = h('input', { type: 'text', value: str(value), placeholder: 'art/obraz.png', spellcheck: false, autocapitalize: 'off' });
        input.addEventListener('input', () => set(input.value.trim() || undefined));
        const parts: HTMLElement[] = [];
        if (opts.pictures?.length) {
          const select = h('select', { title: 'Obrazy w folderze typu' });
          select.append(h('option', { value: '', textContent: 'wybierz obraz…' }));
          for (const p of opts.pictures) select.append(h('option', { value: p, textContent: p }));
          select.addEventListener('change', () => {
            if (!select.value) return;
            input.value = select.value;
            set(select.value);
            select.value = '';
          });
          parts.push(select);
        }
        if (opts.upload) {
          const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/avif,image/gif,image/svg+xml' });
          const status = h('span', { class: 'muted' });
          file.addEventListener('change', async () => {
            const picked = file.files?.[0];
            if (!picked) return;
            status.textContent = 'Wysyłanie…';
            try {
              const path = await opts.upload!(picked);
              input.value = path;
              set(path);
              status.textContent = 'Wysłano.';
            } catch (err) {
              status.textContent = err instanceof Error ? err.message : String(err);
            } finally {
              file.value = '';
            }
          });
          parts.push(h('label', { class: 'upload' }, 'Wgraj ', file), status);
        }
        row(f.id, f.label, hint, h('div', { class: 'art' }, input, h('div', { class: 'row' }, ...parts)), f.required, input, f.help);
        break;
      }
      default: {
        // text, value
        const long = typeof value === 'string' && (value.includes('\n') || value.length > 60);
        const input = long ? h('textarea', { value: str(value), rows: 3 }) : h('input', { type: 'text', value: str(value) });
        input.addEventListener('input', () => {
          const v = input.value;
          if (v === '') set(undefined);
          else if (f.kind === 'value' && isNumeric(v)) set(Number(v.replace(',', '.')));
          else set(v);
        });
        row(f.id, f.label, hint, input, f.required, input, f.help);
      }
    }
  }

  const general = h('div', { class: 'field-errors card-errors' });
  errorSlots.set('', general);
  return {
    element: h('div', { class: 'card-form' }, general, ...rows),
    setErrors(errors) {
      for (const [field, slot] of errorSlots) {
        const messages = errors.get(field) ?? [];
        slot.replaceChildren(...messages.map((m) => h('div', {}, m)));
        slot.closest('.field')?.classList.toggle('invalid', messages.length > 0);
      }
    },
  };
}

/** Problems of the server/compiler („Numer (numer): musi być …”) by field id. */
export function errorsByField(type: GameType, messages: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of messages) {
    const field = type.fields.find((f) => m.includes(`(${f.id})`));
    const key = field?.id ?? '';
    const text = field ? m.replace(`${field.label} (${field.id}): `, '') : m;
    out.set(key, [...(out.get(key) ?? []), text]);
  }
  return out;
}
