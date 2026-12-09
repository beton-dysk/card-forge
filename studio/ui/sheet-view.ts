/**
 * The sheet: one table, a row per card and a column per field, edited in place, with a live
 * <cf-card> preview of the selected row. `sheetPage` is the shared page; its data comes from a
 * `SheetModel`:
 *
 * - a plain deck (`#/deck/<id>`, `sheetView` here): a finished cell edit saves deck.yaml through
 *   the yaml Document API (deck-doc.ts), so comments survive. An invalid deck (e.g. two equal
 *   ids) is not written until it is fixed,
 * - a game element (element-view.ts): cards are saved through the games API.
 */
import { zodProblems } from '../../src/errors.ts';
import { checkCard, templateFields, type FieldKind } from '../../src/fields.ts';
import { loadStyleTemplates, withStyle, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import type { CardData } from '../../src/schema.ts';
import { DeckSchema } from '../../src/schema.ts';
import { api, ApiError } from './api.ts';
import { assistantPanel } from './assistant.ts';
import {
  addCard,
  cardCount,
  cardIds,
  cardMatches,
  cardRaw,
  cellValue,
  deleteCard,
  duplicateCard,
  isNested,
  listToText,
  mergedCard,
  sampleCard,
  setCardValue,
  sheetColumns,
  uniqueCardId,
  type DeckDocument,
} from './deck-doc.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import type { StudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

export const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

/** Asks and publishes a saved deck. */
export async function publishDeck(id: string, ctx: ViewContext): Promise<void> {
  if (!confirm(`Opublikować talię „${id}”? Będzie publiczna w opublikowanej bibliotece (dla innych aplikacji, np. boardgame-studio), bez obrazów referencyjnych i uploads/.`)) return;
  try {
    const result = await api.publish(id);
    ctx.status(`Opublikowano talię ${result.deck} (${result.files.length} plików). Widoczna w opublikowanej bibliotece w ciągu 30 s.`, 'ok');
  } catch (err) {
    const details = err instanceof ApiError ? err.details : [];
    ctx.status(`Nie opublikowano: ${errorText(err)}${details.length ? `\n${details.join('\n')}` : ''}`, 'error');
  }
}

/* ------------------------------------------------------------------ shared sheet */

export interface SheetColumn {
  key: string;
  label: string;
  required?: boolean;
}

/** What a cell control does with an edit: `changed` after each value, `save` when it is finished. */
export interface CellEdit {
  changed: () => void;
  save: () => void;
}

export interface SheetModel {
  columns: SheetColumn[];
  count(): number;
  id(i: number): string;
  /** The card as <cf-card> shows it. */
  card(i: number): CardData;
  cell(i: number, column: SheetColumn, edit: CellEdit): HTMLTableCellElement;
  /** Column -> message of the values the row has wrong. */
  errors(i: number): Map<string, string>;
  /** Messages under the preview, besides the render report. */
  notes(i: number): string[];
  /** Problems of the whole sheet. */
  problems(): string[];
  dirty(): boolean;
  /** Writes the pending changes; false when something could not be saved. */
  save(): Promise<boolean>;
  /** Row actions: each resolves with the row to select, or null when nothing changed. */
  add(after: number): Promise<number | null>;
  duplicate(i: number): Promise<number | null>;
  remove(i: number): Promise<number | null>;
  move?(i: number, delta: -1 | 1): Promise<number | null>;
}

export interface SheetPageOptions {
  model: SheetModel;
  ctx: ViewContext;
  lang: string;
  /** Template and art of the preview; template null: `missing` is shown instead. */
  look: () => { template: LoadedTemplate | null; resolveAsset: (path: string) => string };
  backLook?: (i: number) => LoadedTemplate | null;
  missing?: () => HTMLElement;
  addLabel: string;
  index?: number;
  onSelect?: (i: number) => void;
}

export interface SheetPage {
  /** „Bez zmian.”, „Zapisano.”, … */
  state: HTMLElement;
  errors: HTMLElement;
  filter: HTMLInputElement;
  add: HTMLButtonElement;
  count: HTMLElement;
  table: HTMLElement;
  preview: HTMLElement;
  save: () => Promise<boolean>;
  selected: () => number;
  /** After rows were added, removed or reloaded. */
  reload: (select: number) => void;
  /** After the look changed (another style). */
  refresh: () => void;
}

export function sheetPage(opts: SheetPageOptions): SheetPage {
  const { model, ctx } = opts;
  let index = Math.max(0, Math.min(opts.index ?? 0, model.count() - 1));
  const state = h('span', { class: 'muted sheet-state', role: 'status', textContent: 'Bez zmian.' });
  const sheetErrors = h('div', { class: 'deck-errors' });
  ctx.setDirty(() => model.dirty());

  /* preview */

  const card = document.createElement('cf-card');
  card.lang = opts.lang;
  card.mode = 'trim';
  const previewTitle = h('h2', {});
  const previewBox = h('div', { class: 'preview' });
  const reportBox = h('div', { class: 'report' });
  let showBack = false;
  const flip = button('Pokaż rewers', () => {
    showBack = !showBack;
    updatePreview();
  }, { class: 'small' });
  flip.hidden = true;

  const updatePreview = () => {
    const { template, resolveAsset } = opts.look();
    const back = model.count() ? opts.backLook?.(index) : null;
    flip.hidden = !back;
    flip.textContent = showBack && back ? 'Pokaż awers' : 'Pokaż rewers';
    if (!template || !model.count()) {
      previewTitle.textContent = 'Podgląd';
      previewBox.replaceChildren(...(!template && opts.missing ? [opts.missing()] : []));
      reportBox.replaceChildren();
      return;
    }
    card.template = showBack && back ? back : template;
    card.back = showBack && !!back;
    if (card.resolveAsset !== resolveAsset) card.resolveAsset = resolveAsset;
    const shown = model.card(index);
    card.card = shown;
    if (card.parentElement !== previewBox) previewBox.replaceChildren(card);
    previewTitle.textContent = `Podgląd: ${model.id(index)}`;
    reportBox.replaceChildren(h('span', { class: 'muted' }, 'Renderowanie…'));
    const row = index;
    card.ready.then((r) => {
      if (card.card !== shown) return;
      const notes = [
        ...model.notes(row),
        ...(r?.overflows ?? []).map((o) => `Tekst nie mieści się w „${o.layer}”.`),
        ...(r?.missingIcons ?? []).map((i) => `Brak ikony „${i}”.`),
        ...(r?.warnings ?? []),
      ];
      reportBox.replaceChildren(notes.length ? h('ul', { class: 'warn' }, ...notes.map((n) => h('li', {}, n))) : h('span', { class: 'ok' }, 'Karta renderuje się bez problemów.'));
    });
  };

  /* table */

  const body = h('tbody', {});
  const filter = h('input', { type: 'search', placeholder: 'Filtruj karty…', ariaLabel: 'Filtruj karty' });
  const count = h('span', { class: 'muted' });

  const applyFilter = () => {
    const query = filter.value.trim();
    let visible = 0;
    [...body.rows].forEach((row, i) => {
      row.hidden = query !== '' && !cardMatches(model.card(i), query);
      if (!row.hidden) visible++;
    });
    count.textContent = query ? `${visible} z ${cardsLabel(model.count())}` : cardsLabel(model.count());
  };
  filter.addEventListener('input', applyFilter);

  const select = (i: number) => {
    index = Math.max(0, Math.min(i, model.count() - 1));
    [...body.rows].forEach((row, n) => row.setAttribute('aria-selected', String(n === index)));
    opts.onSelect?.(index);
    updatePreview();
  };

  /** Marks the cells of a row that are rejected. */
  const markRow = (i: number) => {
    const row = body.rows[i];
    if (!row) return;
    const errors = model.errors(i);
    row.dataset.card = model.id(i);
    for (const cell of row.cells) {
      const message = errors.get(cell.dataset.column ?? '');
      cell.classList.toggle('invalid', message !== undefined);
      cell.title = message ?? '';
    }
  };

  // Ids are compared across rows, so every row is marked again.
  const mark = () => {
    const list = model.problems();
    sheetErrors.replaceChildren(...(list.length ? [h('pre', { class: 'error' }, list.join('\n'))] : []));
    for (let i = 0; i < model.count(); i++) markRow(i);
  };

  const save = async (): Promise<boolean> => {
    const pending = model.dirty();
    const ok = await model.save();
    if (!ok) state.textContent = model.problems().length ? 'Nie zapisano: popraw błędy.' : 'Nie zapisano.';
    else if (pending && !model.dirty()) state.textContent = 'Zapisano.';
    if (pending) {
      mark();
      updatePreview();
    }
    return ok;
  };

  const changed = (row: number) => {
    state.textContent = 'Niezapisane zmiany.';
    mark();
    select(row);
  };

  const act = async (action: () => Promise<number | null>) => {
    const next = await action();
    if (next === null) return;
    filter.value = '';
    reload(next);
    if (model.dirty()) {
      state.textContent = 'Niezapisane zmiany.';
      await save();
    } else state.textContent = 'Zapisano.';
  };

  const renderRows = () => {
    body.replaceChildren(
      ...Array.from({ length: model.count() }, (_, i) => {
        const edit: CellEdit = { changed: () => changed(i), save: () => void save() };
        const actions = h(
          'td',
          { class: 'row-actions' },
          button('Duplikuj', () => act(() => model.duplicate(i))),
          model.move ? button('↑', () => act(() => model.move!(i, -1)), { title: 'Przesuń wyżej' }) : null,
          model.move ? button('↓', () => act(() => model.move!(i, 1)), { title: 'Przesuń niżej' }) : null,
          button('Usuń', () => act(() => model.remove(i))),
        );
        const cells = model.columns.map((c) => {
          const td = model.cell(i, c, edit);
          td.dataset.column = c.key;
          return td;
        });
        const row = h('tr', {}, ...cells, actions);
        row.addEventListener('focusin', () => {
          if (index !== i) select(i);
        });
        row.addEventListener('click', () => {
          if (index !== i && row.isConnected) select(i);
        });
        return row;
      }),
    );
    for (let i = 0; i < model.count(); i++) body.rows[i]!.setAttribute('aria-selected', String(i === index));
    mark();
    applyFilter();
  };

  const reload = (next: number) => {
    index = Math.max(0, Math.min(next, model.count() - 1));
    renderRows();
    select(index);
  };

  const add = button(opts.addLabel, () => act(() => model.add(index)));

  reload(index);

  const head = model.columns.map((c) => h('th', { scope: 'col' }, c.label, c.required ? h('span', { class: 'req' }, ' *') : null));
  return {
    state,
    errors: sheetErrors,
    filter,
    add,
    count,
    table: h('div', { class: 'sheet-scroll' }, h('table', { class: 'sheet' }, h('thead', {}, h('tr', {}, ...head, h('th', {}, ''))), body)),
    preview: h('section', { class: 'preview-pane' }, previewTitle, flip, previewBox, reportBox),
    save,
    selected: () => index,
    reload,
    refresh: () => {
      renderRows();
      updatePreview();
    },
  };
}

/* ------------------------------------------------------------------ cell controls */

export interface SelectCellOptions {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  /** Text of the empty option; omitted: there is none. */
  empty?: string;
  set: (value: string | undefined) => void;
  edit: CellEdit;
}

export function selectCell(opts: SelectCellOptions): HTMLTableCellElement {
  const input = h('select', { ariaLabel: opts.label });
  if (opts.empty !== undefined) input.append(h('option', { value: '', textContent: opts.empty }));
  const known = opts.value === '' || opts.options.some((o) => o.value === opts.value);
  for (const o of known ? opts.options : [...opts.options, { value: opts.value, label: opts.value }]) input.append(h('option', { value: o.value, textContent: o.label }));
  input.value = opts.value;
  input.addEventListener('change', () => {
    opts.set(input.value || undefined);
    opts.edit.changed();
    opts.edit.save();
  });
  return h('td', {}, input);
}

export interface TextCellOptions {
  label: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  spellcheck?: boolean;
  set: (text: string) => void;
  edit: CellEdit;
  /** A picture path: the id of the datalist of pictures and how a path resolves. */
  picture?: { list: string; resolve: (path: string) => string };
}

export function textCell(opts: TextCellOptions): HTMLTableCellElement {
  const placeholder = opts.placeholder ?? '';
  const input = opts.multiline
    ? h('textarea', { value: opts.value, rows: 2, placeholder, ariaLabel: opts.label })
    : h('input', { type: 'text', value: opts.value, placeholder, ariaLabel: opts.label, autocomplete: 'off', spellcheck: opts.spellcheck ?? false });
  let thumbnail: (() => void) | null = null;
  input.addEventListener('input', () => {
    opts.set(input.value);
    opts.edit.changed();
    thumbnail?.();
  });
  input.addEventListener('change', () => opts.edit.save());
  if (!opts.picture) return h('td', {}, input);
  input.setAttribute('list', opts.picture.list);
  const img = h('img', { alt: '' });
  img.addEventListener('error', () => (img.hidden = true));
  thumbnail = () => {
    const path = input.value.trim() || placeholder;
    img.hidden = !path;
    if (path) img.src = opts.picture!.resolve(path);
  };
  thumbnail();
  return h('td', {}, h('div', { class: 'image-cell' }, img, input));
}

/* ------------------------------------------------------------------ plain deck */

export async function sheetView(file: string, doc: DeckDocument, deck: LoadedDeck, template: LoadedTemplate, lib: StudioLibrary, ctx: ViewContext): Promise<HTMLElement> {
  const id = deck.id;
  const templates = deck.styles.length ? await loadStyleTemplates(lib.library, deck) : new Map<string, LoadedTemplate>();
  let shown = deck;
  let current = template;

  // Fields of every style's template; the kinds decide the control of a column.
  const fields = new Map<string, { kinds: Set<FieldKind>; varsBy: string[] }>();
  const icons = new Set<string>();
  for (const t of [template, ...templates.values()]) {
    for (const [name, usage] of templateFields(t.layers, t.def.varsBy)) {
      const field = fields.get(name) ?? { kinds: new Set<FieldKind>(), varsBy: [] };
      for (const kind of usage.kinds) field.kinds.add(kind);
      field.varsBy = [...new Set([...field.varsBy, ...Object.keys(t.def.varsBy[name] ?? {})])];
      fields.set(name, field);
    }
    for (const icon of t.icons.keys()) icons.add(icon);
  }
  const columns = sheetColumns(doc, fields.keys());
  const defaults = ((doc.toJS() as { defaults?: Record<string, unknown> }).defaults ?? {}) as Record<string, unknown>;

  /* ------------------------------------------------------------ saving */

  let saved = doc.toString();
  let queue = Promise.resolve(true);

  const problems = (): string[] => {
    const parsed = DeckSchema.safeParse(doc.toJS());
    return parsed.success ? [] : zodProblems(parsed.error).map((p) => `${p.path}: ${p.message}`);
  };

  /** Writes the document; writes run one after another. Resolves false when nothing could be saved. */
  const save = (): Promise<boolean> =>
    (queue = queue.then(async () => {
      const text = doc.toString();
      if (text === saved) return true;
      if (problems().length) return false;
      try {
        await api.write(file, text);
        saved = text;
        return true;
      } catch (err) {
        ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
        return false;
      }
    }));

  /* ------------------------------------------------------------ model */

  const pictures = h('datalist', { id: 'sheet-pictures' });
  for (const p of lib.library.paths(`${deck.dir}/`)) if (PICTURE.test(p)) pictures.append(h('option', { value: p.slice(deck.dir.length + 1) }));
  const check = (card: CardData) => checkCard(current.layers, card, { varsBy: current.def.varsBy, structured: current.def.structured });

  const cell = (i: number, column: string, edit: CellEdit): HTMLTableCellElement => {
    const value = cardRaw(doc, i)[column];
    const fallback = defaults[column];
    const kinds = fields.get(column)?.kinds ?? new Set<FieldKind>();
    const label = `${column}, wiersz ${i + 1}`;
    const text = (v: unknown) => (v === undefined || v === null ? '' : Array.isArray(v) ? listToText(v) : String(v));
    const placeholder = text(fallback);
    const set = (v: unknown) => setCardValue(doc, i, column, v);

    // Amount maps, effect lists and other nested values have no one-line form.
    const structured = current.def.structured[column];
    if ((structured && structured.kind !== 'data' && structured.kind !== 'choice') || isNested(value ?? fallback)) {
      return h('td', {}, h('a', { href: `#/deck/${encodeURIComponent(id)}/form`, class: 'muted' }, value === undefined ? '—' : JSON.stringify(value)));
    }

    const options = kinds.has('preset') ? fields.get(column)!.varsBy : kinds.has('icon') && !kinds.has('list') ? [...icons].sort() : null;
    if (options) {
      return selectCell({ label, value: text(value), options: options.map((o) => ({ value: o, label: o })), empty: placeholder ? `(domyślnie: ${placeholder})` : '(brak)', set, edit });
    }

    if (kinds.size === 1 && kinds.has('flag')) {
      const box = h('input', { type: 'checkbox', ariaLabel: label, checked: Boolean(value ?? fallback) });
      box.addEventListener('change', () => {
        set(box.checked ? true : fallback ? false : undefined);
        edit.changed();
        edit.save();
      });
      return h('td', {}, box);
    }

    const list = kinds.has('list') || Array.isArray(value) || Array.isArray(fallback);
    const numeric = column === 'count' || kinds.has('value') || typeof value === 'number';
    return textCell({
      label,
      value: text(value),
      placeholder: column === 'count' ? '1' : placeholder,
      multiline: kinds.has('markup') || (typeof value === 'string' && value.includes('\n')),
      spellcheck: kinds.has('text'),
      set: (raw) => {
        let next = column === 'id' ? raw.trim() || undefined : cellValue(raw, { list, numeric });
        if (column === 'count' && typeof next === 'number') next = Math.max(0, Math.round(next));
        set(next);
      },
      edit,
      ...(kinds.has('image') ? { picture: { list: pictures.id, resolve: (path: string) => shown.resolveAsset(path) } } : {}),
    });
  };

  const model: SheetModel = {
    columns: columns.map((c) => ({ key: c, label: c })),
    count: () => cardCount(doc),
    id: (i) => cardIds(doc)[i]!,
    card: (i) => mergedCard(doc, i),
    cell: (i, column, edit) => cell(i, column.key, edit),
    errors: (i) => {
      const card = mergedCard(doc, i);
      const result = check(card);
      const errors = new Map<string, string>(result.invalidFields.map((f) => [f.field, f.message]));
      for (const f of result.missingFields) errors.set(f, 'Wymagane pole jest puste.');
      if (cardIds(doc).filter((x) => x === card.id).length > 1) errors.set('id', 'Ta karta ma takie samo id jak inna.');
      return errors;
    },
    notes: (i) => {
      const result = check(mergedCard(doc, i));
      return [...result.missingFields.map((f) => `Brak wymaganego pola „${f}”.`), ...result.invalidFields.map((f) => `${f.field}: ${f.message}`)];
    },
    problems,
    dirty: () => doc.toString() !== saved,
    save,
    add: async () => {
      const wanted = templateFields(current.layers, current.def.varsBy);
      return addCard(doc, sampleCard(wanted, [...current.icons.keys()].sort(), current.def.varsBy, uniqueCardId(doc, 'karta')));
    },
    duplicate: async (i) => duplicateCard(doc, i),
    remove: async (i) => {
      if (cardCount(doc) <= 1) {
        ctx.status('Talia musi mieć co najmniej jedną kartę.', 'error');
        return null;
      }
      if (!confirm(`Usunąć kartę „${cardIds(doc)[i]}”?`)) return null;
      deleteCard(doc, i);
      return Math.min(i, cardCount(doc) - 1);
    },
  };

  /* ------------------------------------------------------------ page */

  const sheet = sheetPage({ model, ctx, lang: deck.lang, look: () => ({ template: current, resolveAsset: shown.resolveAsset }), addLabel: 'Dodaj kartę' });

  const styleButtons = deck.styles.map((style) => {
    const b = h('button', { type: 'button', textContent: style.label });
    b.setAttribute('aria-pressed', String(style.id === deck.style));
    b.addEventListener('click', () => {
      shown = withStyle(lib.library, deck, style.id);
      current = templates.get(style.id) ?? template;
      for (const other of styleButtons) other.setAttribute('aria-pressed', String(other === b));
      sheet.refresh();
    });
    return b;
  });
  if (styleButtons.length) sheet.preview.querySelector('h2')!.after(h('div', { class: 'toggle', role: 'group', ariaLabel: 'Styl' }, ...styleButtons));

  return h(
    'main',
    { class: 'page' },
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, h('h1', {}, deck.def.name ?? id), h('p', { class: 'muted' }, `${id} · listy (np. koszt) wpisuj po przecinku: bolt, bolt, wire|2`)),
      h(
        'div',
        { class: 'controls' },
        h('a', { href: `#/deck/${encodeURIComponent(id)}/gallery` }, 'Galeria'),
        h('a', { href: `#/deck/${encodeURIComponent(id)}/form` }, 'Formularz'),
        sheet.state,
        button('Zapisz', () => sheet.save(), { class: 'primary' }),
        button('Publikuj', async () => {
          if (await sheet.save()) await publishDeck(id, ctx);
        }),
      ),
    ),
    sheet.errors,
    h(
      'div',
      { class: 'sheet-editor' },
      h('section', { class: 'sheet-main' }, h('div', { class: 'controls' }, sheet.filter, sheet.add, sheet.count), sheet.table, pictures),
      h(
        'div',
        { class: 'sheet-side' },
        sheet.preview,
        assistantPanel({ view: 'deck', deck: id, card: cardIds(doc)[0], currentCard: () => cardIds(doc)[sheet.selected()], template: template.id, refresh: ctx.rerender }),
      ),
    ),
  );
}
