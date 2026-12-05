/**
 * Card editor of an element (a card type; `#/game/<game>/element/<element>`, its tab Dane):
 *
 * - thumbnails of the cards (tap to select; add, duplicate, delete, move up/down); „Nowa karta”
 *   goes to the set picked next to it (the workshop, „Pracownia”, unless the user picks
 *   another), and the selected card moves between sets („Przenieś do gry”, „Przenieś do
 *   dodatku …”, „Do pracowni”; docs/studio.md, „Zestawy”),
 * - a form generated from the type's fields; every keystroke updates the live <cf-card>
 *   preview in the style shown (a longer name widens its plate), and the card saves itself
 *   shortly after (card data is shared by every style),
 * - „Tabela”: rows = cards, columns = fields, inline editing (amounts as „wood:2, ore:1”;
 *   effect lists read-only, edited in the form), pasting many rows from a spreadsheet,
 * - the assistant panel works on this type's cards („dodaj 3 karty wyposażenia”).
 *
 * Cards go through the games API (studio/server/games.ts), which checks values against the
 * type; reordering edits deck.yaml through the file API (comments survive).
 */
import { typeAssetId, typeStyleAssetId, type GameDef, type GameType } from '../../src/schema.ts';
import type { RenderMode } from '../../src/units.ts';
import { checkTypeCard, sampleTypeCard } from '../server/game-compile.ts';
import { api, ApiError, type CardsView, type CardView } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { refreshAssistantContext } from './assistant-panel.ts';
import { cardIds, moveCard, parseDeck } from './deck-doc.ts';
import { button, cardsLabel, errorText, h, plural } from './dom.ts';
import { cardData, cardElement, cardPlaceholder, loadTypeAssets } from './game-render.ts';
import { amountsToText, gameSets, kindLabel, moveActions, parsePastedRows, setLabel, textToAmounts } from './game-model.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { breadcrumbs, elementHead } from './nav.ts';
import { elementHash, gameHash } from './routes.ts';
import { effectsPreview } from './structured-form.ts';
import { buildTypeForm, errorsByField } from './type-form.ts';
import type { ViewContext } from './view.ts';
import type { CfCardElement } from '../../src/element.ts';

const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

/** Form or table, kept while the studio is open. */
let layout: 'form' | 'table' = 'form';
let previewMode: RenderMode = 'trim';
/** The card selected last per type, so a re-render (e.g. after the assistant) keeps it. */
const selected = new Map<string, string>();

const copiesLabel = (n: number) => plural(n, 'kopia', 'kopie', 'kopii');

/** The set „Nowa karta” adds to, per game, kept while the studio is open (default: the workshop). */
const newCardSets = new Map<string, string>();

export async function cardsView(gameId: string, typeId: string, ctx: ViewContext): Promise<HTMLElement> {
  const [gameView, lib] = await Promise.all([api.game(gameId), loadStudioLibrary()]);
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
  return editor(gameId, game, type, view, lib, ctx, styleSwitcher(gameId, gameView, ctx));
}

async function editor(
  gameId: string,
  game: GameDef,
  type: GameType,
  initial: CardsView,
  lib: Awaited<ReturnType<typeof loadStudioLibrary>>,
  ctx: ViewContext,
  switcher: HTMLElement | null,
): Promise<HTMLElement> {
  const assetId = typeAssetId(gameId, type.id);
  const deckDir = `decks/${assetId}`;
  const key = `${gameId}/${type.id}`;
  // The preview shows the style picked in the switcher; the cards are the same in every style.
  const style = shownStyle(gameId, game.styles);
  const inStyle = type.designs[style.id] !== undefined;
  let { template, deck } = await loadTypeAssets(lib, gameId, type.id, style.id);
  let cards: CardView[] = initial.cards;
  let choices = initial.choices;
  let index = Math.max(0, cards.findIndex((c) => c.id === selected.get(key)));
  /** Values of the selected card as edited (ahead of the server while a save is pending). */
  let local: Record<string, unknown> = { ...(cards[index]?.values ?? {}) };
  let patch: Record<string, unknown> = {};
  let saving: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const resolveAsset = () => deck?.resolveAsset;
  const pictures = () => lib.library.paths(`${deckDir}/`).filter((p) => PICTURE.test(p)).map((p) => p.slice(deckDir.length + 1));

  const saveState = h('span', { class: 'muted save-state', role: 'status' });
  const deckProblems = h('div', {});
  const count = h('span', { class: 'muted' });
  const thumbs = h('ol', { class: 'thumbs', ariaLabel: 'Karty' });
  const formBox = h('div', { class: 'form-box' });
  const report = h('div', { class: 'report' });
  const main = h('div', { class: 'cards-main' });
  const preview = template ? cardElement(template, cardData(local), previewMode, resolveAsset()) : null;
  let thumbEls: CfCardElement[] = [];
  let setErrors: (errors: Map<string, string[]>) => void = () => {};

  ctx.setDirty(() => Object.keys(patch).length > 0 || saving !== null);

  const current = () => cards[index];

  const refreshCounts = () => {
    const copies = cards.reduce((n, c) => n + c.count, 0);
    count.textContent = `${cardsLabel(cards.length)}${copies !== cards.length ? ` · ${copiesLabel(copies)}` : ''}`;
  };

  const showDeckProblems = (problems: string[]) =>
    deckProblems.replaceChildren(...(problems.length ? [h('details', { class: 'warn small' }, h('summary', {}, `Problemy talii (${problems.length})`), h('ul', {}, ...problems.map((p) => h('li', {}, p))))] : []));

  /* ------------------------------------------------------------ saving */

  const apply = (view: CardsView, select?: string) => {
    cards = view.cards;
    choices = view.choices;
    if (select !== undefined) index = Math.max(0, cards.findIndex((c) => c.id === select));
    index = Math.min(index, Math.max(0, cards.length - 1));
    selected.set(key, cards[index]?.id ?? '');
    showDeckProblems(view.deckProblems);
    refreshCounts();
  };

  /** Sends the pending changes of the selected card. */
  const save = async (): Promise<void> => {
    clearTimeout(timer);
    if (saving) await saving;
    const card = current();
    if (!card || !Object.keys(patch).length) return;
    const body = patch;
    patch = {};
    saveState.textContent = 'Zapisywanie…';
    saving = (async () => {
      try {
        const { card: saved, view } = await api.updateCard(gameId, type.id, card.id, { values: body });
        apply(view, saved.id);
        saveState.textContent = 'Zapisano.';
        showCardProblems(saved);
      } catch (err) {
        saveState.textContent = 'Nie zapisano.';
        const details = err instanceof ApiError ? err.details : [];
        setErrors(errorsByField(type, details.length ? details : [errorText(err)]));
        // Keep the values so the next change sends them again.
        patch = { ...body, ...patch };
      }
    })();
    try {
      await saving;
    } finally {
      saving = null;
    }
  };

  const scheduleSave = () => {
    saveState.textContent = 'Niezapisane…';
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 600);
  };

  /** Missing values and problems: live from the type, then the server's answer. */
  const showCardProblems = (card?: CardView) => {
    const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(local).filter(([k]) => k !== 'id' && k !== 'count')));
    const errors = errorsByField(type, [...check.problems, ...(card?.problems ?? [])]);
    for (const m of check.missing) {
      const f = type.fields.find((x) => m.includes(`(${x.id})`));
      if (f && !errors.has(f.id)) errors.set(f.id, ['Wymagane pole jest puste.']);
    }
    setErrors(errors);
  };

  const showPreview = () => {
    if (!preview) return;
    const shown = cardData(local, current()?.id);
    if (deck && preview.resolveAsset !== deck.resolveAsset) preview.resolveAsset = deck.resolveAsset;
    preview.card = shown;
    const thumb = thumbEls[index];
    if (thumb) thumb.card = shown;
    report.replaceChildren(h('span', { class: 'muted' }, 'Renderowanie…'));
    preview.ready.then((r) => {
      if (preview.card !== shown) return;
      const notes = [
        ...(r?.overflows ?? []).map((o) => `Tekst nie mieści się w „${o.layer}”.`),
        ...(r?.missingIcons ?? []).map((i) => `Brak ikony „${i}”.`),
        ...(r?.warnings ?? []),
      ];
      report.replaceChildren(notes.length ? h('ul', { class: 'warn' }, ...notes.map((n) => h('li', {}, n))) : h('span', { class: 'ok' }, 'Karta renderuje się bez problemów.'));
    });
  };

  /* ------------------------------------------------------------ list */

  const select = async (i: number) => {
    await save();
    index = Math.max(0, Math.min(i, cards.length - 1));
    selected.set(key, cards[index]?.id ?? '');
    local = { ...(cards[index]?.values ?? {}) };
    renderAll();
  };

  const renderThumbs = () => {
    thumbEls = [];
    thumbs.replaceChildren(
      ...cards.map((c, i) => {
        const el = template ? cardElement(template, cardData(i === index ? local : c.values, c.id), 'trim', resolveAsset()) : null;
        if (el) thumbEls.push(el);
        const b = h(
          'button',
          { type: 'button', class: 'thumb', title: c.id },
          el ?? cardPlaceholder(c.id),
          h('span', { class: 'thumb-label' }, c.id, c.count !== 1 ? ` ×${c.count}` : '', c.missing.length || c.problems.length ? ' ⚠' : ''),
          // A card outside its element's set says where it is.
          c.set !== type.set ? h('span', { class: 'badge set-tag' }, setLabel(sets, c.set)) : null,
        );
        b.dataset.set = c.set;
        if (i === index) b.setAttribute('aria-current', 'true');
        b.addEventListener('click', () => void select(i));
        return h('li', {}, b);
      }),
    );
  };

  const reloadAfter = async (action: () => Promise<{ view: CardsView; select?: string }>, message?: string) => {
    await save();
    try {
      const hadDeck = deck !== null;
      const { view, select: id } = await action();
      apply(view, id);
      local = { ...(current()?.values ?? {}) };
      if (!hadDeck && cards.length) {
        // The first card created the deck: load it (art paths resolve against it).
        ({ template, deck } = await loadTypeAssets(await loadStudioLibrary(), gameId, type.id, style.id));
      }
      if (message) ctx.status(message, 'ok');
      renderAll();
    } catch (err) {
      const details = err instanceof ApiError && err.details.length ? `\n${err.details.join('\n')}` : '';
      ctx.status(`${errorText(err)}${details}`, 'error');
    }
  };

  /* ------------------------------------------------------------ sets */

  const sets = gameSets(game.expansions);
  const newSet = h('select', { ariaLabel: 'Nowa karta w zestawie', title: 'Zestaw nowej karty' });
  for (const s of sets) newSet.append(h('option', { value: s.id, textContent: s.label }));
  newSet.value = sets.some((s) => s.id === newCardSets.get(gameId)) ? newCardSets.get(gameId)! : 'draft';
  newSet.addEventListener('change', () => newCardSets.set(gameId, newSet.value));

  const addCard = () =>
    reloadAfter(async () => {
      const { id: _id, ...values } = sampleTypeCard(game, type, 'nowa');
      const { card, view } = await api.addCard(gameId, type.id, { values, set: newSet.value, ...(current() ? { after: current()!.id } : {}) });
      return { view, select: card.id };
    }, `Dodano kartę (${setLabel(sets, newSet.value)}).`);

  const moveToSet = (c: CardView, set: string) =>
    reloadAfter(async () => {
      const { card, view } = await api.updateCard(gameId, type.id, c.id, { set });
      return { view, select: card.id };
    }, `Karta ${c.id} jest teraz w: ${setLabel(sets, set)}.`);

  const duplicate = () => {
    const c = current();
    if (!c) return;
    return reloadAfter(async () => {
      const { card, view } = await api.duplicateCard(gameId, type.id, c.id);
      return { view, select: card.id };
    }, 'Skopiowano kartę.');
  };

  const remove = () => {
    const c = current();
    if (!c || !confirm(`Usunąć kartę „${c.id}”?`)) return;
    patch = {};
    return reloadAfter(async () => ({ view: await api.deleteCard(gameId, type.id, c.id) }), `Usunięto kartę ${c.id}.`);
  };

  const move = (delta: -1 | 1) => {
    const c = current();
    if (!c) return;
    const to = index + delta;
    if (to < 0 || to >= cards.length) return;
    return reloadAfter(async () => {
      const file = `${deckDir}/deck.yaml`;
      const doc = parseDeck(await api.readText(file));
      const from = cardIds(doc).indexOf(c.id);
      if (from < 0) throw new Error(`Nie ma karty „${c.id}” w ${file}.`);
      moveCard(doc, from, from + delta);
      await api.write(file, doc.toString());
      return { view: await api.cards(gameId, type.id), select: c.id };
    });
  };

  /* ------------------------------------------------------------ form */

  const renderForm = () => {
    const c = current();
    if (!c) {
      formBox.replaceChildren(h('p', {}, 'Ten typ nie ma jeszcze kart.'), button('Dodaj pierwszą kartę', addCard, { class: 'primary' }));
      return;
    }
    const form = buildTypeForm({
      type,
      game,
      choices,
      values: local,
      template,
      pictures: pictures(),
      upload: async (f) => {
        const path = await api.upload(`${deckDir}/art`, f);
        lib.addStudioFile(path);
        return path.slice(deckDir.length + 1);
      },
      onChange: (field, value) => {
        if (value === undefined) delete local[field];
        else local[field] = value;
        patch[field] = value === undefined ? null : value;
        showPreview();
        showCardProblems();
        scheduleSave();
      },
    });
    setErrors = form.setErrors;
    const copies = h('input', { type: 'number', inputMode: 'numeric', min: '0', step: '1', value: String(c.count) });
    copies.addEventListener('change', () => {
      const n = Math.max(0, Math.round(Number(copies.value) || 0));
      void reloadAfter(async () => {
        const { card, view } = await api.updateCard(gameId, type.id, c.id, { count: n === 1 ? null : n });
        return { view, select: card.id };
      });
    });
    const idInput = h('input', { type: 'text', value: c.id, spellcheck: false, autocapitalize: 'off' });
    const rename = button('Zmień id', () => {
      const id = idInput.value.trim();
      if (!id || id === c.id) return;
      return reloadAfter(async () => {
        const { card, view } = await api.updateCard(gameId, type.id, c.id, { id });
        return { view, select: card.id };
      }, `Karta ma teraz id ${id}.`);
    }, { class: 'small' });
    const setRow = h(
      'div',
      { class: 'field card-set' },
      h('span', { class: 'label' }, 'Zestaw: ', h('strong', {}, setLabel(sets, c.set)), c.set === type.set ? h('span', { class: 'muted small' }, ' (jak element)') : null),
      h(
        'div',
        { class: 'row move-actions' },
        ...moveActions(c.set, sets).map((a) => {
          const b = button(a.label, () => moveToSet(c, a.set), { class: 'small move' });
          b.dataset.set = a.set;
          return b;
        }),
      ),
    );
    formBox.replaceChildren(
      form.element,
      h('div', { class: 'field copies' }, h('label', { htmlFor: (copies.id = 'cf-copies') }, 'Liczba kopii', h('span', { class: 'kind' }, 'ile takich kart jest w grze')), copies),
      setRow,
      h('details', { class: 'more' }, h('summary', {}, 'Id karty'), h('div', { class: 'row' }, idInput, rename), h('p', { class: 'muted small' }, 'Id nazywa plik PNG i kartę w talii; studio nadaje je samo.')),
    );
    showCardProblems(c);
  };

  /* ------------------------------------------------------------ table */

  const renderTable = () => {
    const table = h('table', { class: 'cards-table' });
    table.append(
      h(
        'thead',
        {},
        h('tr', {}, h('th', {}, 'Id'), h('th', {}, 'Kopie'), ...type.fields.map((f) => h('th', { title: kindLabel(f.kind) }, f.label, f.required ? h('span', { class: 'req' }, ' *') : null))),
      ),
    );
    const body = h('tbody', {});
    const cellSave = (card: CardView, values: Record<string, unknown>) =>
      reloadAfter(async () => {
        const { card: saved, view } = await api.updateCard(gameId, type.id, card.id, values);
        return { view, select: saved.id };
      });
    cards.forEach((c, i) => {
      const row = h('tr', {});
      if (i === index) row.setAttribute('aria-current', 'true');
      const open = h('button', { type: 'button', class: 'link', textContent: c.id, title: 'Edytuj w formularzu' });
      open.addEventListener('click', () => {
        layout = 'form';
        void select(i);
      });
      const copies = h('input', { type: 'number', min: '0', step: '1', value: String(c.count), ariaLabel: `${c.id}: kopie` });
      copies.addEventListener('change', () => {
        const n = Math.max(0, Math.round(Number(copies.value) || 0));
        void cellSave(c, { count: n === 1 ? null : n });
      });
      row.append(h('td', {}, open), h('td', {}, copies));
      for (const f of type.fields) {
        const v = c.values[f.id];
        const label = `${c.id}: ${f.label}`;
        let control: HTMLElement;
        if (f.kind === 'choice') {
          const sel = h('select', { ariaLabel: label });
          if (!f.required || v === undefined) sel.append(h('option', { value: '', textContent: '—' }));
          for (const o of choices[f.id] ?? []) sel.append(h('option', { value: o.key, textContent: o.label }));
          sel.value = v === undefined ? '' : String(v);
          sel.addEventListener('change', () => void cellSave(c, { values: { [f.id]: sel.value || null } }));
          control = sel;
        } else if (f.kind === 'effects') {
          const edit = h('button', { type: 'button', class: 'link small', textContent: 'Edytuj w formularzu', title: 'Listę efektów edytuje formularz karty' });
          edit.addEventListener('click', () => {
            layout = 'form';
            void select(i);
          });
          control = h('div', { class: 'effects-cell' }, effectsPreview(game, v, template?.icons), edit);
        } else if (f.kind === 'amounts') {
          const input = h('input', { type: 'text', value: amountsToText(v), placeholder: 'np. drewno:2, ruda:1', spellcheck: false, ariaLabel: label });
          input.addEventListener('change', () => {
            const r = textToAmounts(input.value);
            if (!r.value) {
              ctx.status(`${label}: ${r.problems.join('; ')}`, 'error');
              return;
            }
            void cellSave(c, { values: { [f.id]: Object.keys(r.value).length ? r.value : null } });
          });
          control = input;
        } else {
          const text = Array.isArray(v) ? v.join(', ') : v === undefined ? '' : String(v);
          const input = f.kind === 'richtext' ? h('textarea', { rows: 2, value: text, ariaLabel: label }) : h('input', { type: f.kind === 'number' ? 'number' : 'text', value: text, ariaLabel: label });
          input.addEventListener('change', () => {
            const raw = input.value;
            const value = raw.trim() === '' ? null : f.kind === 'icons' ? raw.split(/[,\s]+/).filter(Boolean) : raw;
            void cellSave(c, { values: { [f.id]: value } });
          });
          control = input;
        }
        const td = h('td', {}, control);
        if ([...c.missing, ...c.problems].some((m) => m.includes(`(${f.id})`))) td.classList.add('invalid');
        row.append(td);
      }
      body.append(row);
    });
    table.append(body);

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
      let view: CardsView | undefined;
      for (const [i, values] of parsed.rows.entries()) {
        try {
          const n = parsed.counts[i];
          ({ view } = await api.addCard(gameId, type.id, { values, set: newSet.value, ...(n !== undefined && n !== 1 ? { count: n } : {}) }));
          added++;
        } catch (err) {
          problems.push(`Wiersz ${i + 1}: ${errorText(err)}${err instanceof ApiError && err.details.length ? ` (${err.details.join('; ')})` : ''}`);
        }
      }
      if (view) {
        const hadDeck = deck !== null;
        apply(view);
        if (!hadDeck) ({ template, deck } = await loadTypeAssets(await loadStudioLibrary(), gameId, type.id, style.id));
        renderAll();
      }
      if (!problems.length) paste.value = '';
      pasteReport.replaceChildren(h('p', { class: added ? 'ok' : 'muted' }, `Dodano ${cardsLabel(added)}.`), ...(problems.length ? [h('ul', { class: 'warn' }, ...problems.map((p) => h('li', {}, p)))] : []));
    });
    return h(
      'div',
      { class: 'table-pane' },
      h('div', { class: 'table-scroll' }, table),
      h('details', { class: 'paste', open: cards.length === 0 }, h('summary', {}, 'Wklej wiele kart z arkusza'), paste, h('p', { class: 'muted small' }, 'Karty trafią do zestawu wybranego przy „Nowa karta”.'), addRows, pasteReport),
    );
  };

  /* ------------------------------------------------------------ layout */

  const layoutToggle = h('div', { class: 'toggle', role: 'group', ariaLabel: 'Widok' });
  for (const [mode, label] of [
    ['form', 'Formularz'],
    ['table', 'Tabela'],
  ] as const) {
    const b = h('button', { type: 'button', textContent: label });
    b.dataset.layout = mode;
    b.addEventListener('click', async () => {
      await save();
      layout = mode;
      renderAll();
    });
    layoutToggle.append(b);
  }

  const modeToggle = h('div', { class: 'toggle', role: 'group', ariaLabel: 'Tryb podglądu' });
  for (const [mode, label] of [
    ['trim', 'Karta'],
    ['debug', 'Debug'],
  ] as const) {
    const b = h('button', { type: 'button', textContent: label });
    b.setAttribute('aria-pressed', String(previewMode === mode));
    b.addEventListener('click', () => {
      previewMode = mode;
      if (preview) preview.mode = mode;
      for (const o of modeToggle.querySelectorAll('button')) o.setAttribute('aria-pressed', String(o === b));
    });
    modeToggle.append(b);
  }

  const listActions = h(
    'div',
    { class: 'list-actions' },
    button('Nowa karta', addCard, { class: 'primary' }),
    h('label', { class: 'new-card-set small' }, 'w: ', newSet),
    button('Duplikuj', duplicate),
    button('↑', () => move(-1), { title: 'Przesuń wyżej' }),
    button('↓', () => move(1), { title: 'Przesuń niżej' }),
    button('Usuń', remove),
  );

  const renderAll = () => {
    refreshAssistantContext();
    for (const b of layoutToggle.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.layout === layout));
    renderThumbs();
    if (layout === 'table') {
      main.dataset.layout = 'table';
      main.replaceChildren(renderTable());
      return;
    }
    main.dataset.layout = 'form';
    renderForm();
    main.replaceChildren(
      h('section', { class: 'form-pane' }, formBox, h('p', {}, saveState)),
      h('section', { class: 'preview-pane' }, h('div', { class: 'controls' }, modeToggle), h('div', { class: 'preview' }, preview ?? (inStyle ? cardPlaceholder('Brak wyglądu') : missingDesign(gameId, type.id, style))), report),
    );
    showPreview();
  };

  apply(initial, selected.get(key));
  local = { ...(current()?.values ?? {}) };
  renderAll();

  const [crumbNav, title, tabNav] = elementHead({ id: gameId, name: game.name }, type, 'data', switcher);
  return h(
    'main',
    { class: 'page cards-page' },
    crumbNav,
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, title, h('p', { class: 'muted' }, count, ' · ', h('a', { href: gameHash(gameId, 'export') }, 'Eksport gry'))),
      h('div', { class: 'controls' }, layoutToggle),
    ),
    tabNav,
    deckProblems,
    h(
      'div',
      { class: 'cards-editor' },
      h('nav', { class: 'cards-pane' }, listActions, thumbs),
      main,
      assistantPanel({
        view: 'cards',
        game: gameId,
        type: type.id,
        deck: assetId,
        template: initial.templates[style.id] ?? initial.template,
        card: current()?.id,
        currentCard: () => current()?.id,
        refresh: ctx.rerender,
      }),
    ),
  );
}
