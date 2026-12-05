/**
 * Deck editor (`#/deck/<id>`): card list, a form generated from the template's fields, live
 * errors (checkCard, DeckSchema) and a live <cf-card> preview. Saves deck.yaml through the
 * yaml Document API (comments survive) and publishes the deck.
 */
import { checkCard, templateFields } from '../../src/fields.ts';
import { loadDeck, loadTemplate, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import { DeckSchema } from '../../src/schema.ts';
import { zodProblems } from '../../src/errors.ts';
import type { RenderMode } from '../../src/units.ts';
import { api, ApiError } from './api.ts';
import { assistantPanel } from './assistant.ts';
import {
  addCard,
  cardCount,
  cardIds,
  cardRaw,
  deleteCard,
  duplicateCard,
  ID_RE,
  mergedCard,
  parseDeck,
  sampleCard,
  setCardValue,
  uniqueCardId,
  type DeckDocument,
} from './deck-doc.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { buildCardForm } from './field-form.ts';
import { loadStudioLibrary, type StudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

const MODES: { mode: RenderMode; label: string }[] = [
  { mode: 'trim', label: 'Przycięcie' },
  { mode: 'debug', label: 'Debug' },
];

export async function deckView(id: string, ctx: ViewContext): Promise<HTMLElement> {
  const lib = await loadStudioLibrary();
  const file = `decks/${id}/deck.yaml`;
  const source = lib.sourceOf('decks', id);
  if (source !== 'studio') {
    return h(
      'main',
      { class: 'page' },
      h('p', { class: 'error' }, source ? `Talia „${id}” nie należy do studia (${source === 'public' ? 'jest w repozytorium' : 'jest tylko opublikowana'}).` : `Nie ma talii „${id}”.`),
      h('p', {}, h('a', { href: '#/decks' }, '← Talie')),
    );
  }
  const text = await lib.library.text(file);
  const doc = parseDeck(text);
  let deck: LoadedDeck;
  let template: LoadedTemplate;
  try {
    if (doc.errors.length) throw new Error(doc.errors.map((e) => e.message.split('\n')[0]).join('\n'));
    deck = await loadDeck(lib.library, id);
    template = await loadTemplate(lib.library, deck.template);
  } catch (err) {
    return rawEditor(file, text, err, ctx);
  }
  return editor(id, file, doc, deck, template, lib, ctx);
}

/** Fallback when the file does not parse or its template does not load: edit the YAML directly. */
function rawEditor(file: string, text: string, err: unknown, ctx: ViewContext): HTMLElement {
  const area = h('textarea', { class: 'yaml-editor', value: text, spellcheck: false, rows: 24 });
  let saved = text;
  ctx.setDirty(() => area.value !== saved);
  const save = button('Zapisz', async () => {
    await api.write(file, area.value);
    saved = area.value;
    ctx.status('Zapisano.', 'ok');
    ctx.rerender();
  });
  return h(
    'main',
    { class: 'page' },
    h('h1', {}, file),
    h('pre', { class: 'error' }, errorText(err)),
    h('p', { class: 'muted' }, 'Popraw plik ręcznie albo szablon talii; po zapisaniu edytor wróci do formularza.'),
    area,
    h('div', { class: 'controls' }, save),
  );
}

function editor(id: string, file: string, doc: DeckDocument, deck: LoadedDeck, template: LoadedTemplate, lib: StudioLibrary, ctx: ViewContext): HTMLElement {
  let index = 0;
  let dirty = false;
  let mode: RenderMode = 'trim';
  ctx.setDirty(() => dirty);

  const defaults = ((doc.toJS() as { defaults?: Record<string, unknown> }).defaults ?? {}) as Record<string, unknown>;
  const pictures = () =>
    [...lib.library.paths(`${deck.dir}/`)].filter((p) => PICTURE.test(p)).map((p) => p.slice(deck.dir.length + 1));

  const preview = document.createElement('cf-card');
  preview.lang = deck.lang;
  preview.template = template;
  preview.resolveAsset = deck.resolveAsset;
  preview.mode = mode;

  const list = h('ol', { class: 'card-list' });
  const formBox = h('div', {});
  const deckErrors = h('div', { class: 'deck-errors' });
  const reportBox = h('div', { class: 'report' });
  const state = h('span', { class: 'muted', textContent: 'Bez zmian.' });
  let setErrors: (errors: Map<string, string[]>) => void = () => {};

  const save = button('Zapisz', () => saveDeck(), { class: 'primary' });
  save.disabled = true;
  const markDirty = () => {
    dirty = true;
    save.disabled = false;
    state.textContent = 'Niezapisane zmiany.';
  };

  async function saveDeck(): Promise<boolean> {
    try {
      await api.write(file, doc.toString());
      dirty = false;
      save.disabled = true;
      state.textContent = 'Zapisano.';
      ctx.status(`Zapisano ${file}.`, 'ok');
      return true;
    } catch (err) {
      ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
      return false;
    }
  }

  const publish = button('Publikuj', async () => {
    if (dirty && !(await saveDeck())) return;
    if (!confirm(`Opublikować talię „${id}”? Będzie publiczna w opublikowanej bibliotece (dla innych aplikacji, np. boardgame-studio), bez obrazów referencyjnych i uploads/.`)) return;
    try {
      const result = await api.publish(id);
      ctx.status(`Opublikowano talię ${result.deck} (${result.files.length} plików). Widoczna w opublikowanej bibliotece w ciągu 30 s.`, 'ok');
    } catch (err) {
      const details = err instanceof ApiError ? err.details : [];
      ctx.status(`Nie opublikowano: ${errorText(err)}${details.length ? `\n${details.join('\n')}` : ''}`, 'error');
    }
  });

  const renderList = () => {
    list.replaceChildren(
      ...cardIds(doc).map((cid, i) => {
        const b = h('button', { type: 'button', textContent: cid });
        if (i === index) b.setAttribute('aria-current', 'true');
        b.addEventListener('click', () => select(i));
        return h('li', {}, b);
      }),
    );
  };

  const select = (i: number) => {
    index = Math.max(0, Math.min(i, cardCount(doc) - 1));
    renderList();
    renderForm();
    update();
  };

  const renderForm = () => {
    const form = buildCardForm({
      template,
      card: cardRaw(doc, index),
      defaults,
      pictures: pictures(),
      onChange: (field, value) => {
        setCardValue(doc, index, field, value);
        if (field === 'id') renderList();
        markDirty();
        update();
      },
      upload: async (f) => {
        const path = await api.upload(`${deck.dir}/art`, f);
        lib.addStudioFile(path);
        return path.slice(deck.dir.length + 1);
      },
    });
    setErrors = form.setErrors;
    formBox.replaceChildren(form.element);
  };

  /** Re-renders the preview and the error messages after every change. */
  const update = () => {
    const card = mergedCard(doc, index);
    preview.card = card;
    const errors = new Map<string, string[]>();
    const add = (field: string, message: string) => errors.set(field, [...(errors.get(field) ?? []), message]);
    const check = checkCard(template.layers, card, { varsBy: template.def.varsBy, structured: template.def.structured });
    for (const f of check.missingFields) add(f, 'Wymagane pole jest puste.');
    for (const f of check.invalidFields) add(f.field, f.message);
    for (const name of check.iconsUsed) if (!template.icons.has(name)) add('', `Nieznana ikona „${name}”.`);
    const cid = card.id;
    if (typeof cid !== 'string' || !ID_RE.test(cid)) add('id', 'Id musi zaczynać się literą (litery, cyfry, _ lub -).');
    else if (cardIds(doc).filter((x) => x === cid).length > 1) add('id', 'Ta karta ma takie samo id jak inna.');
    setErrors(errors);

    // Whole-deck schema problems (e.g. other cards).
    const parsed = DeckSchema.safeParse(doc.toJS());
    const problems = parsed.success ? [] : zodProblems(parsed.error).map((p) => `${p.path}: ${p.message}`);
    deckErrors.replaceChildren(...(problems.length ? [h('pre', { class: 'error' }, problems.join('\n'))] : []));

    reportBox.replaceChildren(h('span', { class: 'muted' }, 'Renderowanie…'));
    const shown = card;
    preview.ready.then((r) => {
      if (preview.card !== shown) return;
      const notes = [
        ...(r?.overflows ?? []).map((o) => `Tekst nie mieści się w „${o.layer}”.`),
        ...(r?.missingIcons ?? []).map((i) => `Brak ikony „${i}”.`),
        ...(r?.warnings ?? []),
      ];
      reportBox.replaceChildren(notes.length ? h('ul', { class: 'warn' }, ...notes.map((n) => h('li', {}, n))) : h('span', { class: 'ok' }, 'Karta renderuje się bez problemów.'));
    });
  };

  const actions = h(
    'div',
    { class: 'list-actions' },
    button('Dodaj', () => {
      const fields = templateFields(template.layers, template.def.varsBy);
      const i = addCard(doc, sampleCard(fields, [...template.icons.keys()].sort(), template.def.varsBy, uniqueCardId(doc, 'karta')));
      markDirty();
      select(i);
    }),
    button('Duplikuj', () => {
      const i = duplicateCard(doc, index);
      markDirty();
      select(i);
    }),
    button('Usuń', () => {
      if (cardCount(doc) <= 1) {
        ctx.status('Talia musi mieć co najmniej jedną kartę.', 'error');
        return;
      }
      if (!confirm(`Usunąć kartę „${cardIds(doc)[index]}”?`)) return;
      deleteCard(doc, index);
      markDirty();
      select(Math.min(index, cardCount(doc) - 1));
    }),
  );

  // Preview controls: mode and reference opacity (debug, templates with a reference).
  const modeButtons = MODES.map((m) => {
    const b = h('button', { type: 'button', textContent: m.label });
    b.addEventListener('click', () => {
      mode = m.mode;
      preview.mode = mode;
      syncMode();
      update();
    });
    return { mode: m.mode, b };
  });
  const opacity = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(template.reference?.opacity ?? 0.5) });
  opacity.addEventListener('input', () => (preview.referenceOpacity = Number(opacity.value)));
  const opacityLabel = template.reference ? h('label', {}, 'Wzorzec ', opacity) : null;
  const syncMode = () => {
    for (const { mode: m, b } of modeButtons) b.setAttribute('aria-pressed', String(m === mode));
    if (opacityLabel) opacityLabel.hidden = mode !== 'debug';
    if (template.reference) preview.referenceOpacity = Number(opacity.value);
  };
  syncMode();

  renderList();
  renderForm();
  update();

  const title = deck.def.name ?? id;
  const templateLink =
    lib.sourceOf('templates', template.id) === 'studio' ? h('a', { href: `#/template/${encodeURIComponent(template.id)}` }, template.def.name ?? template.id) : template.def.name ?? template.id;
  return h(
    'main',
    { class: 'page editor' },
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, h('h1', {}, title), h('p', { class: 'muted' }, `${id} · szablon `, templateLink, ` · ${cardsLabel(cardCount(doc))}`)),
      h('div', { class: 'controls' }, state, save, publish),
    ),
    deckErrors,
    h(
      'div',
      { class: 'deck-editor' },
      h('nav', { class: 'cards-pane' }, h('h2', {}, 'Karty'), list, actions),
      h('section', { class: 'form-pane' }, formBox),
      h(
        'section',
        { class: 'preview-pane' },
        h('div', { class: 'controls' }, h('div', { class: 'toggle', role: 'group', ariaLabel: 'Tryb' }, ...modeButtons.map((m) => m.b)), opacityLabel),
        h('div', { class: 'preview' }, preview),
        reportBox,
      ),
      assistantPanel({ view: 'deck', deck: id, card: cardIds(doc)[index], currentCard: () => cardIds(doc)[index], template: template.id, refresh: ctx.rerender }),
    ),
  );
}
