/**
 * Deck sheet (`#/deck/<id>`): one table, a row per card and a column per field, edited in
 * place, with a live <cf-card> preview of the selected row. A finished cell edit saves
 * deck.yaml through the yaml Document API (deck-doc.ts), so comments survive. An invalid
 * deck (e.g. two equal ids) is not written until it is fixed.
 */
import { zodProblems } from '../../src/errors.ts';
import { checkCard, templateFields, type FieldKind } from '../../src/fields.ts';
import { loadStyleTemplates, withStyle, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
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

const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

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

export async function sheetView(file: string, doc: DeckDocument, deck: LoadedDeck, template: LoadedTemplate, lib: StudioLibrary, ctx: ViewContext): Promise<HTMLElement> {
  const id = deck.id;
  const templates = deck.styles.length ? await loadStyleTemplates(lib.library, deck) : new Map<string, LoadedTemplate>();
  let shown = deck;
  let current = template;
  let index = 0;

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
  const state = h('span', { class: 'muted sheet-state', textContent: 'Bez zmian.' });
  const deckErrors = h('div', { class: 'deck-errors' });
  ctx.setDirty(() => doc.toString() !== saved);

  const problems = (): string[] => {
    const parsed = DeckSchema.safeParse(doc.toJS());
    return parsed.success ? [] : zodProblems(parsed.error).map((p) => `${p.path}: ${p.message}`);
  };

  /** Writes the document; writes run one after another. Resolves false when nothing could be saved. */
  const save = (): Promise<boolean> =>
    (queue = queue.then(async () => {
      const text = doc.toString();
      if (text === saved) return true;
      if (problems().length) {
        state.textContent = 'Nie zapisano: popraw błędy.';
        return false;
      }
      try {
        await api.write(file, text);
        saved = text;
        state.textContent = 'Zapisano.';
        return true;
      } catch (err) {
        state.textContent = 'Nie zapisano.';
        ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
        return false;
      }
    }));

  /* ------------------------------------------------------------ preview */

  const preview = document.createElement('cf-card');
  preview.lang = deck.lang;
  preview.template = current;
  preview.resolveAsset = shown.resolveAsset;
  preview.mode = 'trim';
  const previewTitle = h('h2', {});
  const reportBox = h('div', { class: 'report' });

  const updatePreview = () => {
    const card = mergedCard(doc, index);
    preview.card = card;
    previewTitle.textContent = `Podgląd: ${cardIds(doc)[index]}`;
    reportBox.replaceChildren(h('span', { class: 'muted' }, 'Renderowanie…'));
    preview.ready.then((r) => {
      if (preview.card !== card) return;
      const check = checkCard(current.layers, card, { varsBy: current.def.varsBy, structured: current.def.structured });
      const notes = [
        ...check.missingFields.map((f) => `Brak wymaganego pola „${f}”.`),
        ...check.invalidFields.map((f) => `${f.field}: ${f.message}`),
        ...(r?.overflows ?? []).map((o) => `Tekst nie mieści się w „${o.layer}”.`),
        ...(r?.missingIcons ?? []).map((i) => `Brak ikony „${i}”.`),
        ...(r?.warnings ?? []),
      ];
      reportBox.replaceChildren(notes.length ? h('ul', { class: 'warn' }, ...notes.map((n) => h('li', {}, n))) : h('span', { class: 'ok' }, 'Karta renderuje się bez problemów.'));
    });
  };

  const styleButtons = deck.styles.map((style) => {
    const b = h('button', { type: 'button', textContent: style.label });
    b.setAttribute('aria-pressed', String(style.id === deck.style));
    b.addEventListener('click', () => {
      shown = withStyle(lib.library, deck, style.id);
      current = templates.get(style.id) ?? template;
      preview.template = current;
      preview.resolveAsset = shown.resolveAsset;
      for (const other of styleButtons) other.setAttribute('aria-pressed', String(other === b));
      renderRows();
      updatePreview();
    });
    return b;
  });

  /* ------------------------------------------------------------ table */

  const body = h('tbody', {});
  const filter = h('input', { type: 'search', placeholder: 'Filtruj karty…', ariaLabel: 'Filtruj karty' });
  const pictures = h('datalist', { id: 'sheet-pictures' });
  for (const p of lib.library.paths(`${deck.dir}/`)) if (PICTURE.test(p)) pictures.append(h('option', { value: p.slice(deck.dir.length + 1) }));
  const count = h('span', { class: 'muted' });

  const applyFilter = () => {
    const query = filter.value.trim();
    let visible = 0;
    [...body.rows].forEach((row, i) => {
      row.hidden = query !== '' && !cardMatches(mergedCard(doc, i), query);
      if (!row.hidden) visible++;
    });
    count.textContent = query ? `${visible} z ${cardsLabel(cardCount(doc))}` : cardsLabel(cardCount(doc));
  };
  filter.addEventListener('input', applyFilter);

  const select = (i: number) => {
    index = Math.max(0, Math.min(i, cardCount(doc) - 1));
    [...body.rows].forEach((row, n) => row.setAttribute('aria-selected', String(n === index)));
    updatePreview();
  };

  const changed = (row: number) => {
    // Ids are compared across rows, so every row is marked again.
    state.textContent = 'Niezapisane zmiany.';
    const list = problems();
    deckErrors.replaceChildren(...(list.length ? [h('pre', { class: 'error' }, list.join('\n'))] : []));
    for (let i = 0; i < cardCount(doc); i++) markRow(i);
    select(row);
  };

  /** Marks the cells of a row that the active template rejects. */
  const markRow = (i: number) => {
    const row = body.rows[i];
    if (!row) return;
    const card = mergedCard(doc, i);
    const check = checkCard(current.layers, card, { varsBy: current.def.varsBy, structured: current.def.structured });
    const errors = new Map<string, string>(check.invalidFields.map((f) => [f.field, f.message]));
    for (const f of check.missingFields) errors.set(f, 'Wymagane pole jest puste.');
    if (cardIds(doc).filter((x) => x === card.id).length > 1) errors.set('id', 'Ta karta ma takie samo id jak inna.');
    row.dataset.card = cardIds(doc)[i];
    for (const cell of row.cells) {
      const message = errors.get(cell.dataset.column ?? '');
      cell.classList.toggle('invalid', message !== undefined);
      cell.title = message ?? '';
    }
  };

  const cell = (i: number, column: string, raw: Record<string, unknown>): HTMLElement => {
    const value = raw[column];
    const fallback = defaults[column];
    const kinds = fields.get(column)?.kinds ?? new Set<FieldKind>();
    const label = `${column}, wiersz ${i + 1}`;
    const text = (v: unknown) => (v === undefined || v === null ? '' : Array.isArray(v) ? listToText(v) : String(v));
    const placeholder = text(fallback);
    const set = (v: unknown) => {
      setCardValue(doc, i, column, v);
      changed(i);
    };
    const td = h('td', {});
    td.dataset.column = column;

    // Amount maps, effect lists and other nested values have no one-line form.
    const structured = current.def.structured[column];
    if ((structured && structured.kind !== 'data') || isNested(value ?? fallback)) {
      td.append(h('a', { href: `#/deck/${encodeURIComponent(id)}/form`, class: 'muted' }, value === undefined ? '—' : JSON.stringify(value)));
      return td;
    }

    const options = kinds.has('preset') ? fields.get(column)!.varsBy : kinds.has('icon') && !kinds.has('list') ? [...icons].sort() : null;
    if (options) {
      const input = h('select', { ariaLabel: label });
      input.append(h('option', { value: '', textContent: placeholder ? `(domyślnie: ${placeholder})` : '(brak)' }));
      const known = value === undefined || options.includes(text(value)) ? options : [...options, text(value)];
      for (const o of known) input.append(h('option', { value: o, textContent: o }));
      input.value = text(value);
      input.addEventListener('change', () => {
        set(input.value || undefined);
        void save();
      });
      td.append(input);
      return td;
    }

    if (kinds.size === 1 && kinds.has('flag')) {
      const box = h('input', { type: 'checkbox', ariaLabel: label, checked: Boolean(value ?? fallback) });
      box.addEventListener('change', () => {
        set(box.checked ? true : fallback ? false : undefined);
        void save();
      });
      td.append(box);
      return td;
    }

    const list = kinds.has('list') || Array.isArray(value) || Array.isArray(fallback);
    const numeric = column === 'count' || kinds.has('value') || typeof value === 'number';
    const multiline = kinds.has('markup') || (typeof value === 'string' && value.includes('\n'));
    const input = multiline
      ? h('textarea', { value: text(value), rows: 2, placeholder, ariaLabel: label })
      : h('input', { type: 'text', value: text(value), placeholder: column === 'count' ? '1' : placeholder, ariaLabel: label, autocomplete: 'off', spellcheck: kinds.has('text') });
    let thumbnail: (() => void) | null = null;
    input.addEventListener('input', () => {
      let next = column === 'id' ? input.value.trim() || undefined : cellValue(input.value, { list, numeric });
      if (column === 'count' && typeof next === 'number') next = Math.max(0, Math.round(next));
      set(next);
      thumbnail?.();
    });
    input.addEventListener('change', () => void save());

    if (kinds.has('image')) {
      input.setAttribute('list', pictures.id);
      const img = h('img', { alt: '' });
      img.addEventListener('error', () => (img.hidden = true));
      thumbnail = () => {
        const path = input.value.trim() || placeholder;
        img.hidden = !path;
        if (path) img.src = shown.resolveAsset(path);
      };
      thumbnail();
      td.append(h('div', { class: 'image-cell' }, img, input));
    } else td.append(input);
    return td;
  };

  const renderRows = () => {
    body.replaceChildren(
      ...Array.from({ length: cardCount(doc) }, (_, i) => {
        const raw = cardRaw(doc, i);
        const actions = h(
          'td',
          { class: 'row-actions' },
          button('Duplikuj', () => {
            restructure(duplicateCard(doc, i));
          }),
          button('Usuń', () => {
            if (cardCount(doc) <= 1) return ctx.status('Talia musi mieć co najmniej jedną kartę.', 'error');
            if (!confirm(`Usunąć kartę „${cardIds(doc)[i]}”?`)) return;
            deleteCard(doc, i);
            restructure(Math.min(i, cardCount(doc) - 1));
          }),
        );
        const row = h('tr', {}, ...columns.map((c) => cell(i, c, raw)), actions);
        row.addEventListener('focusin', () => {
          if (index !== i) select(i);
        });
        row.addEventListener('click', () => {
          if (index !== i && row.isConnected) select(i);
        });
        return row;
      }),
    );
    for (let i = 0; i < cardCount(doc); i++) {
      markRow(i);
      body.rows[i]!.setAttribute('aria-selected', String(i === index));
    }
    applyFilter();
  };

  /** After rows were added or removed. */
  const restructure = (next: number) => {
    index = next;
    filter.value = '';
    renderRows();
    changed(next);
    void save();
  };

  const add = button('Dodaj kartę', () => {
    const wanted = templateFields(current.layers, current.def.varsBy);
    restructure(addCard(doc, sampleCard(wanted, [...current.icons.keys()].sort(), current.def.varsBy, uniqueCardId(doc, 'karta'))));
  });

  renderRows();
  updatePreview();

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
        state,
        button('Zapisz', () => save(), { class: 'primary' }),
        button('Publikuj', async () => {
          if (await save()) await publishDeck(id, ctx);
        }),
      ),
    ),
    deckErrors,
    h(
      'div',
      { class: 'sheet-editor' },
      h(
        'section',
        { class: 'sheet-main' },
        h('div', { class: 'controls' }, filter, add, count),
        h(
          'div',
          { class: 'sheet-scroll' },
          h('table', { class: 'sheet' }, h('thead', {}, h('tr', {}, ...columns.map((c) => h('th', { scope: 'col' }, c)), h('th', {}, ''))), body),
        ),
        pictures,
      ),
      h(
        'div',
        { class: 'sheet-side' },
        h(
          'section',
          { class: 'preview-pane' },
          previewTitle,
          styleButtons.length ? h('div', { class: 'toggle', role: 'group', ariaLabel: 'Styl' }, ...styleButtons) : null,
          h('div', { class: 'preview' }, preview),
          reportBox,
        ),
        assistantPanel({ view: 'deck', deck: id, card: cardIds(doc)[index], currentCard: () => cardIds(doc)[index], template: template.id, refresh: ctx.rerender }),
      ),
    ),
  );
}
