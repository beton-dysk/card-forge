/**
 * Data of an element (a card type; `#/game/<game>/element/<element>`, its tab Dane): the same
 * sheet (sheet-view.ts) and art gallery (`/gallery`, deck-gallery.ts) as a plain deck.
 *
 * - columns are the type's fields from game.yaml with their labels, then Id, Kopie and Zestaw,
 * - „koszt / ilości” and „lista efektów” cells open a popover with the editors of
 *   structured-form.ts; the preview follows every change,
 * - „Nowa karta” goes to the set picked next to it (the workshop, „Pracownia”, unless the user
 *   picks another); the Zestaw column moves a card between sets,
 * - „Wklej wiele kart z arkusza” adds many rows from a spreadsheet,
 * - the assistant panel works on this type's cards.
 *
 * Cards are saved through the games API (studio/server/games.ts), which checks values against
 * the type; reordering edits deck.yaml through the file API (comments survive).
 */
import { typeAssetId, typeStyleAssetId, type GameDef, type GameType } from '../../src/game-schema.ts';
import { loadBackTemplates, type LoadedTemplate } from '../../src/loader.ts';
import { checkTypeCard, sampleTypeCard } from '../server/game-compile.ts';
import { api, ApiError, type CardsView, type CardView } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { refreshAssistantContext } from './assistant-panel.ts';
import { cardIds, listToText, moveCard, parseDeck, textToList, usedPictures } from './deck-doc.ts';
import { galleryPage } from './deck-gallery.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import { cardData, loadTypeAssets } from './game-render.ts';
import { gameSets, parsePastedRows, setLabel } from './game-model.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary, type StudioLibrary } from './library.ts';
import { isTrackElement, trackPanel } from './track-link.ts';
import { breadcrumbs, elementHead } from './nav.ts';
import { elementHash, gameHash } from './routes.ts';
import { PICTURE, selectCell, sheetPage, textCell, type CellEdit, type SheetColumn, type SheetModel } from './sheet-view.ts';
import { amountsEditor, effectsEditor, effectsPreview, iconGlyph } from './structured-form.ts';
import { errorsByField } from './type-form.ts';
import type { ViewContext } from './view.ts';

/** The card selected last per type, so a re-render (e.g. after the assistant) keeps it. */
const selected = new Map<string, string>();

/** The set „Nowa karta” adds to, per game, kept while the studio is open (default: the workshop). */
const newCardSets = new Map<string, string>();

const copiesLabel = (n: number) => plural(n, 'kopia', 'kopie', 'kopii');

/** Technical columns; the colon keeps them apart from field ids. */
const ID = ':id';
const COUNT = ':count';
const SET = ':set';

interface Patch {
  values?: Record<string, unknown>;
  id?: string;
  count?: number | null;
  set?: string;
}

/** A card as edited: ahead of the server while `patch` waits to be saved. */
interface Row {
  /** The id the server knows. */
  saved: string;
  id: string;
  count: number;
  set: string;
  values: Record<string, unknown>;
  patch: Patch;
  /** The server's messages: of the saved card, or of a refused save. */
  problems: string[];
}

const toRow = (c: CardView): Row => ({ saved: c.id, id: c.id, count: c.count, set: c.set, values: { ...c.values }, patch: {}, problems: c.problems });
const pending = (r: Row) => Object.keys(r.patch).length > 0;
const details = (err: unknown) => (err instanceof ApiError ? err.details : []);
const message = (err: unknown) => [errorText(err), ...details(err)].join('\n');

export async function elementView(gameId: string, typeId: string, ctx: ViewContext, gallery = false): Promise<HTMLElement> {
  const gameView = await api.game(gameId);
  const lib = await loadStudioLibrary();
  const game = gameView.game;
  const crumbs = (here: string) => breadcrumbs([{ label: 'Gry', href: '#/' }, { label: game?.name ?? gameId, href: gameHash(gameId) }, { label: here }]);
  if (!game) return h('main', { class: 'page' }, crumbs(typeId), h('h1', {}, 'Gra ma błędy'), h('pre', { class: 'error' }, gameView.problems.join('\n')));
  const type = game.types.find((t) => t.id === typeId);
  if (!type) return h('main', { class: 'page' }, crumbs(typeId), h('p', { class: 'error' }, `Gra nie ma elementu „${typeId}”.`));
  const status = gameView.types.find((t) => t.id === typeId);
  const hasLook = Object.keys(type.designs).length > 0;
  const built = Object.keys(type.designs).some((s) => lib.library.has(`templates/${typeStyleAssetId(gameId, typeId, s)}/template.yaml`));
  if (!hasLook || (status && status.problems.length && !built)) {
    return h(
      'main',
      { class: 'page' },
      ...elementHead({ id: gameId, name: game.name }, type, 'data', styleSwitcher(gameId, gameView, ctx)),
      h('p', {}, 'Ten element nie ma jeszcze gotowego wyglądu. Wybierz wygląd i przypisz pola do miejsc na karcie, potem dodawaj karty.'),
      status?.problems.length ? h('ul', { class: 'error' }, ...status.problems.map((p) => h('li', {}, p))) : null,
      h('p', {}, h('a', { class: 'button primary', href: elementHash(gameId, typeId, hasLook ? 'fields' : 'look') }, hasLook ? 'Popraw pola' : 'Wybierz wygląd')),
    );
  }
  const view = await api.cards(gameId, typeId);
  const element = await openElement(gameId, game, type, view, lib, ctx);
  const head = elementHead({ id: gameId, name: game.name }, type, 'data', styleSwitcher(gameId, gameView, ctx));
  return gallery ? element.gallery(head) : element.sheet(head);
}

async function openElement(gameId: string, game: GameDef, type: GameType, initial: CardsView, lib: StudioLibrary, ctx: ViewContext) {
  const assetId = typeAssetId(gameId, type.id);
  const deckDir = `decks/${assetId}`;
  const key = `${gameId}/${type.id}`;
  // The preview shows the style picked in the switcher; the cards are the same in every style.
  const style = shownStyle(gameId, game.styles);
  let { template, deck } = await loadTypeAssets(lib, gameId, type.id, style.id);
  const inStyle = template !== null;
  let backs: Map<string, LoadedTemplate> = deck ? await loadBackTemplates(lib.library, deck).catch(() => new Map()) : new Map();
  const backOf = (i: number) => {
    const saved = deck?.cards.find((entry) => entry.id === rows[i]?.saved);
    const back = saved ? deck?.backOf(saved) : deck?.back;
    return back ? backs.get(back) ?? null : null;
  };
  const choices = initial.choices;
  let rows = initial.cards.map(toRow);
  let queue = Promise.resolve(true);
  let writing = 0;
  let redraw = false;

  const sets = gameSets(game.expansions);
  const href = elementHash(gameId, type.id);
  const look = () => ({ template, resolveAsset: deck?.resolveAsset ?? ((path: string) => lib.library.url(`${deckDir}/${path}`)) });
  const card = (i: number) => cardData({ ...rows[i]!.values, id: rows[i]!.id, count: rows[i]!.count }, rows[i]!.id);

  const deckProblems = h('div', {});
  const showDeckProblems = (problems: string[]) =>
    deckProblems.replaceChildren(...(problems.length ? [h('details', { class: 'warn small' }, h('summary', {}, `Problemy talii (${problems.length})`), h('ul', {}, ...problems.map((p) => h('li', {}, p))))] : []));
  showDeckProblems(initial.deckProblems);

  const total = h('span', { class: 'muted' });
  const showTotal = () => {
    const copies = rows.reduce((n, r) => n + r.count, 0);
    total.textContent = `${cardsLabel(rows.length)}${copies !== rows.length ? ` · ${copiesLabel(copies)}` : ''}`;
  };
  showTotal();

  /* ------------------------------------------------------------ saving */

  /** Sends one row's changes; on refusal they stay, to be sent with the next change. */
  const saveRow = async (row: Row): Promise<boolean> => {
    const patch = row.patch;
    row.patch = {};
    try {
      const { card: saved, view, derived } = await api.updateCard(gameId, type.id, row.saved, patch);
      row.saved = saved.id;
      row.problems = saved.problems;
      // The server may set values itself (a track's picture, code and height from its link):
      // show them, keeping what was typed since this save began.
      if (derived?.some((key) => !Object.hasOwn(row.patch.values ?? {}, key) && saved.values[key] !== row.values[key])) {
        const typed = Object.fromEntries(Object.keys(row.patch.values ?? {}).map((key) => [key, row.values[key]]));
        row.values = { ...saved.values, ...typed };
        redraw = true;
      }
      showDeckProblems(view.deckProblems);
      if (selected.get(key) === patch.id) selected.set(key, saved.id);
      return true;
    } catch (err) {
      row.patch = { ...patch, ...row.patch, ...(patch.values || row.patch.values ? { values: { ...patch.values, ...row.patch.values } } : {}) };
      row.problems = details(err).length ? details(err) : [errorText(err)];
      ctx.status(`Nie zapisano karty ${row.id}: ${message(err)}`, 'error');
      return false;
    }
  };

  /** Writes run one after another. */
  const save = (): Promise<boolean> => {
    writing++;
    return (queue = queue.then(async () => {
      let ok = true;
      for (const row of rows) if (pending(row)) ok = (await saveRow(row)) && ok;
      showTotal();
      writing--;
      if (redraw && !writing) {
        redraw = false;
        ctx.rerender();
      }
      return ok;
    }));
  };
  const dirty = () => writing > 0 || rows.some(pending);

  const setValue = (row: Row, field: string, value: unknown) => {
    if (value === undefined) delete row.values[field];
    else row.values[field] = value;
    row.patch.values = { ...row.patch.values, [field]: value === undefined ? null : value };
  };

  /** Saves, runs a change of the card list and reloads the rows; the index of the card to select. */
  const restructure = async (action: () => Promise<{ view: CardsView; select?: string | undefined }>, done?: string): Promise<number | null> => {
    if (!(await save())) return null;
    try {
      const hadDeck = deck !== null;
      const { view, select } = await action();
      // Edits typed while the server was answering carry over to the reloaded rows.
      const edited = rows.filter(pending);
      rows = view.cards.map(toRow);
      for (const old of edited) {
        const row = rows.find((r) => r.saved === old.saved);
        if (!row) continue;
        row.patch = old.patch;
        row.id = old.patch.id ?? row.id;
        row.set = old.patch.set ?? row.set;
        if (old.patch.count !== undefined) row.count = old.patch.count ?? 1;
        for (const [k, v] of Object.entries(old.patch.values ?? {})) {
          if (v === null) delete row.values[k];
          else row.values[k] = v;
        }
      }
      showDeckProblems(view.deckProblems);
      showTotal();
      // The first card created the deck: load it (art paths resolve against it).
      if (!hadDeck && rows.length) {
        const latest = await loadStudioLibrary();
        ({ template, deck } = await loadTypeAssets(latest, gameId, type.id, style.id));
        if (deck) backs = await loadBackTemplates(latest.library, deck).catch(() => new Map());
      }
      if (done) ctx.status(done, 'ok');
      return Math.max(0, rows.findIndex((r) => r.id === select));
    } catch (err) {
      ctx.status(message(err), 'error');
      return null;
    }
  };

  /* ------------------------------------------------------------ sheet */

  const sheet = (head: HTMLElement[]): HTMLElement => {
    const pictures = h('datalist', { id: 'sheet-pictures' });
    for (const p of lib.library.paths(`${deckDir}/`)) if (PICTURE.test(p)) pictures.append(h('option', { value: p.slice(deckDir.length + 1) }));

    const newSet = h('select', { ariaLabel: 'Nowa karta w zestawie', title: 'Zestaw nowej karty' });
    for (const s of sets) newSet.append(h('option', { value: s.id, textContent: s.label }));
    newSet.value = sets.some((s) => s.id === newCardSets.get(gameId)) ? newCardSets.get(gameId)! : 'draft';
    newSet.addEventListener('change', () => newCardSets.set(gameId, newSet.value));

    /** A cell of a structured field: its value as text, edited in a popover. */
    const popoverCell = (row: Row, field: GameType['fields'][number], label: string, edit: CellEdit): HTMLTableCellElement => {
      const open = h('button', { type: 'button', class: 'cell-open', ariaLabel: label });
      const show = () => {
        const value = row.values[field.id];
        if (value === undefined) return open.replaceChildren(h('span', { class: 'muted' }, '—'));
        if (field.kind === 'effects') return open.replaceChildren(effectsPreview(game, value, template?.icons));
        const variable = game.variables[field.variable!];
        open.replaceChildren(
          ...Object.entries(value as Record<string, number>).map(([k, n]) =>
            h('span', { class: 'icon-badge' }, iconGlyph(variable?.values[k]?.icon ?? k, template?.icons), `${variable?.values[k]?.label ?? k}: ${n}`),
          ),
        );
      };
      const box = h('div', { class: 'cell-popover', popover: 'auto', role: 'dialog', ariaLabel: label });
      const onChange = (value: unknown) => {
        setValue(row, field.id, value);
        show();
        edit.changed();
      };
      box.addEventListener('toggle', (e) => {
        if ((e as ToggleEvent).newState === 'closed') {
          box.replaceChildren();
          edit.save();
        }
      });
      open.addEventListener('click', () => {
        const value = row.values[field.id];
        box.replaceChildren(
          h('strong', {}, field.label),
          field.kind === 'effects'
            ? effectsEditor({ game, value, icons: template?.icons, label: field.label, onChange })
            : amountsEditor({ variable: game.variables[field.variable!], value, icons: template?.icons, label: field.label, onChange }),
          button('Gotowe', () => box.hidePopover(), { class: 'primary small' }),
        );
        box.showPopover();
        // Next to the cell, kept inside the window.
        const at = open.getBoundingClientRect();
        box.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - box.offsetWidth - 8))}px`;
        box.style.top = `${Math.max(8, Math.min(at.bottom + 4, window.innerHeight - box.offsetHeight - 8))}px`;
      });
      show();
      return h('td', {}, open, box);
    };

    const cell = (i: number, column: SheetColumn, edit: CellEdit): HTMLTableCellElement => {
      const row = rows[i]!;
      const label = `${column.label}, wiersz ${i + 1}`;
      if (column.key === ID) {
        return textCell({
          label,
          value: row.id,
          edit,
          set: (text) => {
            row.id = text.trim() || row.saved;
            if (row.id === row.saved) delete row.patch.id;
            else row.patch.id = row.id;
          },
        });
      }
      if (column.key === COUNT) {
        return textCell({
          label,
          value: row.count === 1 ? '' : String(row.count),
          placeholder: '1',
          edit,
          set: (text) => {
            // A typo must not turn into zero copies: only whole numbers (or empty, one copy) count.
            if (!/^\s*\d*\s*$/.test(text)) return;
            const n = text.trim() === '' ? 1 : Number(text);
            row.count = n;
            row.patch.count = n === 1 ? null : n;
          },
        });
      }
      if (column.key === SET) {
        return selectCell({
          label,
          value: row.set,
          options: sets.map((s) => ({ value: s.id, label: s.label })),
          edit,
          set: (set) => {
            row.set = set!;
            row.patch.set = set!;
          },
        });
      }
      const field = type.fields.find((f) => f.id === column.key)!;
      const value = row.values[field.id];
      const set = (v: unknown) => setValue(row, field.id, v);
      if (field.kind === 'choice') {
        return selectCell({
          label,
          value: value === undefined ? '' : String(value),
          options: (choices[field.id] ?? []).map((o) => ({ value: o.key, label: o.label })),
          ...(!field.required || value === undefined ? { empty: '—' } : {}),
          set,
          edit,
        });
      }
      if (field.kind === 'amounts' || field.kind === 'effects') return popoverCell(row, field, label, edit);
      const text = Array.isArray(value) ? listToText(value) : value === undefined || value === null ? '' : String(value);
      const rendered = textCell({
        label,
        value: text,
        multiline: field.kind === 'richtext' || text.includes('\n'),
        spellcheck: field.kind === 'text' || field.kind === 'richtext',
        edit,
        set: (raw) => {
          if (field.kind === 'icons') {
            const items = textToList(raw).map(String);
            set(items.length ? items : undefined);
          } else if (raw.trim() === '') set(undefined);
          else if ((field.kind === 'number' || field.kind === 'value') && /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(raw)) set(Number(raw.replace(',', '.')));
          else set(field.kind === 'art' ? raw.trim() : raw);
        },
        ...(field.kind === 'art' ? { picture: { list: pictures.id, resolve: (path: string) => look().resolveAsset(path) } } : {}),
      });
      if (field.kind === 'richtext' && (backOf(i)?.icons.has('cable') || template?.icons.has('cable'))) {
        const area = rendered.querySelector('textarea')!;
        const picker = h('select', { ariaLabel: `Wstaw oznaczenie kabla: ${label}` },
          h('option', { value: '', textContent: 'Wstaw kabel…' }),
          ...Array.from({ length: 12 }, (_, n) => h('option', { value: String(n + 1), textContent: String(n + 1) })),
        );
        picker.addEventListener('change', () => {
          if (!picker.value) return;
          area.setRangeText(`:cable|${picker.value}:`, area.selectionStart, area.selectionEnd, 'end');
          picker.value = '';
          area.focus();
          area.dispatchEvent(new Event('input'));
          edit.save();
        });
        rendered.append(picker);
      }
      return rendered;
    };

    /** Missing and wrong values by field id: live from the type, then the server's answer. */
    const fieldErrors = (row: Row): Map<string, string[]> => {
      const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(row.values).filter(([k]) => k !== 'id' && k !== 'count')));
      const errors = errorsByField(type, [...new Set([...check.problems, ...row.problems])]);
      for (const m of check.missing) {
        const f = type.fields.find((x) => m.includes(`(${x.id})`));
        if (f && !errors.has(f.id)) errors.set(f.id, ['Wymagane pole jest puste.']);
      }
      return errors;
    };

    const model: SheetModel = {
      columns: [
        ...type.fields.map((f) => ({ key: f.id, label: f.label, required: f.required })),
        { key: ID, label: 'Id' },
        { key: COUNT, label: 'Kopie' },
        { key: SET, label: 'Zestaw' },
      ],
      count: () => rows.length,
      id: (i) => rows[i]!.id,
      card,
      cell,
      errors: (i) => {
        const errors = new Map([...fieldErrors(rows[i]!)].map(([k, v]) => [k, v.join('\n')]));
        if (rows.filter((r) => r.id === rows[i]!.id).length > 1) errors.set(ID, 'Ta karta ma takie samo id jak inna.');
        return errors;
      },
      notes: (i) => [...fieldErrors(rows[i]!)].flatMap(([id, list]) => list.map((m) => (id ? `${type.fields.find((f) => f.id === id)!.label}: ${m}` : m))),
      problems: () => [],
      dirty,
      save,
      add: (after) =>
        restructure(async () => {
          const { id: _id, ...values } = sampleTypeCard(game, type, 'nowa');
          const { card, view } = await api.addCard(gameId, type.id, { values, set: newSet.value, ...(rows[after] ? { after: rows[after].saved } : {}) });
          return { view, select: card.id };
        }, `Dodano kartę (${setLabel(sets, newSet.value)}).`),
      duplicate: (i) =>
        restructure(async () => {
          const { card, view } = await api.duplicateCard(gameId, type.id, rows[i]!.saved);
          return { view, select: card.id };
        }, 'Skopiowano kartę.'),
      remove: async (i) => {
        const id = rows[i]!.saved;
        if (!confirm(`Usunąć kartę „${id}”?`)) return null;
        const next = rows[i + 1]?.saved ?? rows[i - 1]?.saved;
        // Unsaved (maybe refused) changes of a deleted card must not block deleting it.
        const row = rows[i]!;
        const patch = row.patch;
        row.patch = {};
        const result = await restructure(async () => ({ view: await api.deleteCard(gameId, type.id, id), select: next }), `Usunięto kartę ${id}.`);
        // The card stayed: so do its unsaved changes.
        if (result === null) row.patch = patch;
        return result;
      },
      move: async (i, delta) => {
        if (i + delta < 0 || i + delta >= rows.length) return null;
        const id = rows[i]!.saved;
        return restructure(async () => {
          const file = `${deckDir}/deck.yaml`;
          const doc = parseDeck(await api.readText(file));
          const from = cardIds(doc).indexOf(rows.find((r) => r.saved === id)!.saved);
          if (from < 0) throw new Error(`Nie ma karty „${id}” w ${file}.`);
          moveCard(doc, from, from + delta);
          await api.write(file, doc.toString());
          return { view: await api.cards(gameId, type.id), select: id };
        });
      },
    };

    const tracks = isTrackElement(gameId, type.id) ? trackPanel({ save, reload: ctx.rerender, status: ctx.status }) : null;
    const showTrack = (i: number) =>
      tracks?.show(rows[i] ? () => ({ type: type.id, id: rows[i]!.saved, values: rows[i]!.values }) : undefined);

    const page = sheetPage({
      model,
      ctx,
      lang: 'pl',
      look,
      backLook: backOf,
      ...(inStyle ? {} : { missing: () => missingDesign(gameId, type.id, style) }),
      addLabel: 'Nowa karta',
      index: rows.findIndex((r) => r.id === selected.get(key)),
      onSelect: (i) => {
        showTrack(i);
        const id = rows[i]?.id ?? '';
        if (selected.get(key) === id) return;
        selected.set(key, id);
        refreshAssistantContext();
      },
    });

    showTrack(page.selected());

    /* many cards at once */
    const paste = h('textarea', {
      rows: 4,
      placeholder: `Wklej wiersze z arkusza (kolumny oddzielone tabulatorem albo średnikiem). Kolumny: ${type.fields.map((f) => f.label).join(', ')}; pierwszy wiersz może je nazwać, także „Kopie”.`,
      ariaLabel: 'Wklej wiersze',
    });
    const pasteReport = h('div', { class: 'small' });
    const addRows = button('Dodaj wiersze jako karty', async () => {
      const parsed = parsePastedRows(
        paste.value,
        type.fields.map((f) => ({ id: f.id, label: f.label, kind: f.kind })),
        Object.fromEntries(Object.entries(choices).map(([k, list]) => [k, list.map((o) => ({ key: o.key, label: o.label }))])),
      );
      const problems = [...parsed.problems];
      let added = 0;
      const next = await restructure(async () => {
        let view: CardsView | undefined;
        for (const [i, values] of parsed.rows.entries()) {
          try {
            const n = parsed.counts[i];
            ({ view } = await api.addCard(gameId, type.id, { values, set: newSet.value, ...(n !== undefined && n !== 1 ? { count: n } : {}) }));
            added++;
          } catch (err) {
            problems.push(`Wiersz ${i + 1}: ${errorText(err)}${details(err).length ? ` (${details(err).join('; ')})` : ''}`);
          }
        }
        return { view: view ?? (await api.cards(gameId, type.id)), select: rows[page.selected()]?.id };
      });
      if (next === null) return;
      page.reload(next);
      if (!problems.length) paste.value = '';
      pasteReport.replaceChildren(h('p', { class: added ? 'ok' : 'muted' }, `Dodano ${cardsLabel(added)}.`), ...(problems.length ? [h('ul', { class: 'warn' }, ...problems.map((p) => h('li', {}, p)))] : []));
    });

    const [crumbNav, title, tabNav] = head;
    return h(
      'main',
      { class: 'page' },
      crumbNav,
      h(
        'div',
        { class: 'editor-head' },
        h('div', {}, title, h('p', { class: 'muted' }, total, ' · ', h('a', { href: gameHash(gameId, 'export') }, 'Eksport gry'))),
        h('div', { class: 'controls' }, h('a', { href: `${href}/gallery` }, 'Galeria'), page.state, button('Zapisz', () => page.save(), { class: 'primary' })),
      ),
      tabNav,
      deckProblems,
      page.errors,
      tracks?.board ?? null,
      h(
        'div',
        { class: 'sheet-editor' },
        h(
          'section',
          { class: 'sheet-main' },
          h('div', { class: 'controls' }, page.filter, page.add, h('label', { class: 'new-card-set small' }, 'w: ', newSet), page.count),
          page.table,
          h('details', { class: 'paste', open: rows.length === 0 }, h('summary', {}, 'Wklej wiele kart z arkusza'), paste, h('p', { class: 'muted small' }, 'Karty trafią do zestawu wybranego przy „Nowa karta”.'), addRows, pasteReport),
          pictures,
        ),
        h(
          'div',
          { class: 'sheet-side' },
          tracks?.card ?? null,
          page.preview,
          assistantPanel({
            view: 'cards',
            game: gameId,
            type: type.id,
            deck: assetId,
            template: initial.templates[style.id] ?? initial.template,
            card: rows[page.selected()]?.id,
            currentCard: () => rows[page.selected()]?.id,
            refresh: ctx.rerender,
          }),
        ),
      ),
    );
  };

  /* ------------------------------------------------------------ gallery */

  const gallery = (head: HTMLElement[]): HTMLElement => {
    const art = galleryPage({
      dir: deckDir,
      lib,
      ctx,
      model: {
        count: () => rows.length,
        id: (i) => rows[i]!.id,
        card,
        look,
        imageFields: () => type.fields.filter((f) => f.kind === 'art').map((f) => ({ name: f.id, label: f.label })),
        noField: 'Ten element nie ma pola z grafiką. Dodaj je w zakładce „Pola”.',
        used: () => usedPictures({ toJS: () => [deck?.def, rows.map((r) => r.values)] }, Object.keys(game.styles)),
        assign: (i, field, path) => setValue(rows[i]!, field, path),
        dirty,
        save,
      },
    });
    const [crumbNav, title, tabNav] = head;
    return h(
      'main',
      { class: 'page' },
      crumbNav,
      h(
        'div',
        { class: 'editor-head' },
        h('div', {}, title, h('p', { class: 'muted' }, total)),
        h('div', { class: 'controls' }, h('a', { href }, 'Arkusz'), art.state, button('Zapisz', () => art.save(), { class: 'primary' })),
      ),
      tabNav,
      deckProblems,
      h(
        'div',
        { class: 'art-editor' },
        h('section', { class: 'art-cards' }, inStyle ? null : missingDesign(gameId, type.id, style), rows.length ? art.grid : h('p', {}, 'Ten element nie ma jeszcze kart. Dodaj je w arkuszu.')),
        h('div', { class: 'art-side' }, art.panel, assistantPanel({ view: 'cards', game: gameId, type: type.id, deck: assetId, template: initial.templates[style.id] ?? initial.template, refresh: ctx.rerender })),
      ),
    );
  };

  return { sheet, gallery };
}
