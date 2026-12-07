/**
 * The card form of the deck editor, generated from the template's fields
 * (templateFields, src/fields.ts): one control per field, chosen by how the template uses it.
 *
 * | kind            | control                                              |
 * |-----------------|------------------------------------------------------|
 * | preset (varsBy) | select of the preset values                          |
 * | markup          | textarea + icon picker (inserts `:icon:`)            |
 * | list            | one line, items separated by commas (`bolt, wire|2`) |
 * | image (art)     | path + select of the deck's pictures + upload        |
 * | icon            | select of the template's icons                       |
 * | text/value/path | text input (numbers stay numbers for values)         |
 * | flag only       | checkbox                                             |
 *
 * Every change calls `onChange(field, value)`; `undefined` removes the key from the card.
 */
import { templateFields, type FieldKind, type FieldUsage } from '../../src/fields.ts';
import type { LoadedTemplate } from '../../src/loader.ts';
import { RESERVED_CARD_KEYS } from '../../src/schema.ts';
import { listToText, textToList } from './deck-doc.ts';
import { h, type Child } from './dom.ts';

export interface CardFormOptions {
  template: LoadedTemplate;
  /** The card as written (without deck defaults). */
  card: Record<string, unknown>;
  /** Deck defaults (shown as placeholders). */
  defaults: Record<string, unknown>;
  /** Pictures in the deck folder, relative to it (e.g. art/smok.png). */
  pictures: string[];
  onChange: (field: string, value: unknown) => void;
  /** Uploads a picture into the deck folder; resolves with the path to store in the card. */
  upload: (file: File) => Promise<string>;
}

export interface CardForm {
  element: HTMLElement;
  /** Shows messages under fields (field name -> messages); `''` is for the whole card. */
  setErrors: (errors: Map<string, string[]>) => void;
}

const KIND_LABEL: Record<FieldKind, string> = {
  text: 'tekst',
  markup: 'tekst z ikonami',
  image: 'obraz',
  icon: 'ikona',
  value: 'wartość',
  list: 'lista',
  flag: 'przełącznik',
  path: 'część ścieżki obrazu',
  preset: 'wariant',
};

const isNumeric = (s: string) => /^-?\d+(\.\d+)?$/.test(s.trim());
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));

let uid = 0;

export function buildCardForm(opts: CardFormOptions): CardForm {
  const { template, card } = opts;
  const fields = templateFields(template.layers, template.def.varsBy);
  const errorSlots = new Map<string, HTMLElement>();
  const rows: Child[] = [];

  /** One labelled field; `target` is the element the label points at (default: `control`). */
  const row = (field: string, label: string, hint: string, control: HTMLElement, required = false, target: HTMLElement = control) => {
    target.id ||= `cf-field-${++uid}`;
    const errors = h('div', { class: 'field-errors' });
    errors.setAttribute('aria-live', 'polite');
    errorSlots.set(field, errors);
    const wrap = h(
      'div',
      { class: 'field' },
      h('label', { htmlFor: target.id }, label, required && h('span', { class: 'req', title: 'wymagane' }, ' *'), h('span', { class: 'kind' }, hint)),
      control,
      errors,
    );
    wrap.dataset.field = field;
    rows.push(wrap);
  };

  // Card id and count.
  const idInput = h('input', { type: 'text', value: str(card.id), autocomplete: 'off', spellcheck: false });
  idInput.addEventListener('input', () => opts.onChange('id', idInput.value.trim() || undefined));
  row('id', 'id', 'identyfikator karty', idInput, true);
  const count = h('input', { type: 'number', min: '0', step: '1', value: card.count === undefined ? '' : str(card.count), placeholder: '1' });
  count.addEventListener('input', () => opts.onChange('count', count.value === '' ? undefined : Math.max(0, Math.round(Number(count.value)))));
  row('count', 'count', 'liczba egzemplarzy', count);

  for (const [name, usage] of fields) fieldRow(name, usage);

  // Keys the template does not use.
  const unknown = Object.keys(card).filter((k) => !(RESERVED_CARD_KEYS as readonly string[]).includes(k) && !fields.has(k));
  if (unknown.length) {
    const list = h('ul', { class: 'unknown' });
    for (const key of unknown) {
      const remove = h('button', { type: 'button', textContent: 'Usuń', class: 'small' });
      const item = h('li', {}, h('code', {}, key), `: ${JSON.stringify(card[key])} `, remove);
      remove.addEventListener('click', () => {
        opts.onChange(key, undefined);
        item.remove();
      });
      list.append(item);
    }
    rows.push(h('div', { class: 'field' }, h('label', {}, 'Pola, których szablon nie używa'), list));
  }

  const general = h('div', { class: 'field-errors card-errors' });
  errorSlots.set('', general);

  function fieldRow(name: string, usage: FieldUsage): void {
    const kinds = usage.kinds;
    const value = card[name];
    const fallback = opts.defaults[name];
    const placeholder = fallback === undefined ? '' : `domyślnie: ${Array.isArray(fallback) ? listToText(fallback) : str(fallback)}`;
    const hint = [...kinds].map((k) => KIND_LABEL[k]).join(', ');
    const set = (v: unknown) => opts.onChange(name, v);

    // Amount maps and effect lists (template `structured`) are edited in the game's card editor.
    const structured = template.def.structured[name];
    if (structured && structured.kind !== 'data' && structured.kind !== 'choice') {
      const from = structured.kind === 'count' || structured.kind === 'amounts' ? structured.from : undefined;
      if (from !== undefined) {
        row(name, name, `wyliczane z pola „${from}”`, h('code', { class: 'structured-value' }, '—'), false);
        return;
      }
      const shown = h('code', { class: 'structured-value' }, value === undefined ? '—' : JSON.stringify(value));
      row(name, name, `${structured.kind === 'amounts' ? 'koszt / ilości' : 'lista efektów'} (edytuj w edytorze kart elementu gry)`, shown, usage.required);
      return;
    }

    if (kinds.has('preset')) {
      const select = h('select', {});
      select.append(h('option', { value: '', textContent: fallback === undefined ? '(brak)' : `(domyślnie: ${str(fallback)})` }));
      for (const key of Object.keys(template.def.varsBy[name] ?? {})) select.append(h('option', { value: key, textContent: key }));
      if (value !== undefined && ![...select.options].some((o) => o.value === str(value))) {
        select.append(h('option', { value: str(value), textContent: `${str(value)} (brak wariantu)` }));
      }
      select.value = str(value);
      select.addEventListener('change', () => set(select.value || undefined));
      row(name, name, hint, select, usage.required);
      return;
    }

    if (kinds.has('markup')) {
      const area = h('textarea', { value: str(value), rows: 4, placeholder, spellcheck: true });
      area.addEventListener('input', () => set(area.value === '' ? undefined : area.value));
      const picker = iconPicker(template, (icon) => {
        const start = area.selectionStart ?? area.value.length;
        const end = area.selectionEnd ?? start;
        const insert = `:${icon}:`;
        area.setRangeText(insert, start, end, 'end');
        area.focus();
        area.dispatchEvent(new Event('input'));
      });
      row(name, name, hint, h('div', { class: 'markup' }, area, picker), usage.required, area);
      return;
    }

    if (kinds.has('list')) {
      const input = h('input', { type: 'text', value: listToText(value), placeholder: placeholder || 'np. bolt, wire|2', spellcheck: false });
      input.addEventListener('input', () => {
        const items = textToList(input.value);
        set(items.length ? items : undefined);
      });
      row(name, name, `${hint} (oddzielaj przecinkami)`, input, usage.required);
      return;
    }

    if (kinds.has('image')) {
      const input = h('input', { type: 'text', value: str(value), placeholder: placeholder || 'art/obraz.png', spellcheck: false });
      input.addEventListener('input', () => set(input.value.trim() || undefined));
      const select = h('select', { title: 'Obrazy w folderze talii' });
      select.append(h('option', { value: '', textContent: 'wybierz obraz…' }));
      for (const p of opts.pictures) select.append(h('option', { value: p, textContent: p }));
      select.addEventListener('change', () => {
        if (!select.value) return;
        input.value = select.value;
        set(select.value);
        select.value = '';
      });
      const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/avif,image/gif,image/svg+xml' });
      const status = h('span', { class: 'muted' });
      file.addEventListener('change', async () => {
        const f = file.files?.[0];
        if (!f) return;
        status.textContent = 'Wysyłanie…';
        try {
          const path = await opts.upload(f);
          input.value = path;
          set(path);
          status.textContent = 'Wysłano.';
        } catch (err) {
          status.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          file.value = '';
        }
      });
      const box = h('div', { class: 'art' }, input, h('div', { class: 'row' }, select, h('label', { class: 'upload' }, 'Wgraj ', file), status));
      row(name, name, hint, box, usage.required, input);
      return;
    }

    if (kinds.has('icon')) {
      const select = h('select', {});
      select.append(h('option', { value: '', textContent: fallback === undefined ? '(brak)' : `(domyślnie: ${str(fallback)})` }));
      for (const icon of [...template.icons.keys()].sort()) select.append(h('option', { value: icon, textContent: icon }));
      if (value !== undefined && !template.icons.has(str(value))) select.append(h('option', { value: str(value), textContent: `${str(value)} (nieznana)` }));
      select.value = str(value);
      select.addEventListener('change', () => set(select.value || undefined));
      row(name, name, hint, select, usage.required);
      return;
    }

    if (kinds.has('text') || kinds.has('value') || kinds.has('path')) {
      const multiline = typeof value === 'string' && value.includes('\n');
      const input = multiline ? h('textarea', { value: str(value), rows: 3, placeholder }) : h('input', { type: 'text', value: str(value), placeholder });
      input.addEventListener('input', () => {
        const v = input.value;
        if (v === '') set(undefined);
        else if ((kinds.has('value') || typeof value === 'number') && isNumeric(v)) set(Number(v));
        else set(v);
      });
      row(name, name, hint, input, usage.required);
      return;
    }

    // A flag only (`when:` without any other use).
    const box = h('input', { type: 'checkbox', checked: value !== undefined && value !== null && value !== false && value !== '' });
    box.addEventListener('change', () => set(box.checked ? true : undefined));
    row(name, name, hint, box);
  }

  const element = h('div', { class: 'card-form' }, general, ...rows);
  return {
    element,
    setErrors(errors) {
      for (const [field, slot] of errorSlots) {
        const messages = errors.get(field) ?? [];
        slot.replaceChildren(...messages.map((m) => h('div', {}, m)));
        slot.closest('.field')?.classList.toggle('invalid', messages.length > 0);
      }
    },
  };
}

/** Buttons with the template's icons; clicking one calls `insert(name)`. */
export function iconPicker(template: LoadedTemplate, insert: (name: string) => void): HTMLElement {
  const box = h('div', { class: 'icon-picker', role: 'group', ariaLabel: 'Wstaw ikonę' });
  for (const [name, icon] of [...template.icons].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const b = h('button', { type: 'button', title: `:${name}:`, class: 'icon-btn' });
    const glyph = h('span', { class: 'glyph' });
    // Sanitised by the loader (sanitizeSvg).
    glyph.innerHTML = icon.svg;
    b.append(glyph, h('span', {}, name));
    b.addEventListener('click', () => insert(name));
    box.append(b);
  }
  return box;
}
