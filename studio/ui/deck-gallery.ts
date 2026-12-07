/**
 * Gallery of a plain deck (`#/deck/<id>/gallery`) or of a game element (element-view.ts), both
 * built on `galleryPage`: every card rendered in a grid, with a side panel of the pictures in
 * the folder's art/ (upload, „used” mark, filter of unused ones). Dragging a picture onto a
 * card, or tapping a picture and then a card, writes its path into the card's image field and
 * saves (a deck: deck.yaml, comments survive, deck-doc.ts; an element: the games API).
 */
import { templateFields } from '../../src/fields.ts';
import type { CardData } from '../../src/schema.ts';
import { loadStyleTemplates, withStyle, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { cardCount, cardIds, mergedCard, setCardValue, usedPictures, type DeckDocument } from './deck-doc.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { cardElement, cardPlaceholder } from './game-render.ts';
import type { StudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;
/** Drag data type of a picture of the panel (its path relative to the deck). */
const DRAG_TYPE = 'application/x-cf-art';

export interface GalleryModel {
  count(): number;
  id(i: number): string;
  card(i: number): CardData;
  /** Template and art of the cards; template null: the cards show as placeholders. */
  look: () => { template: LoadedTemplate | null; resolveAsset: (path: string) => string };
  /** The fields a picture can go to; `art` is preferred. */
  imageFields: () => { name: string; label: string }[];
  noField: string;
  /** Relative picture paths the cards use. */
  used: () => Set<string>;
  assign(i: number, field: string, path: string): void;
  dirty(): boolean;
  /** False when something could not be saved (the model reports why). */
  save(): Promise<boolean>;
}

export interface GalleryOptions {
  model: GalleryModel;
  /** The deck folder: pictures live in its art/. */
  dir: string;
  lib: StudioLibrary;
  ctx: ViewContext;
}

export interface Gallery {
  state: HTMLElement;
  grid: HTMLElement;
  panel: HTMLElement;
  save: () => Promise<void>;
  /** After the look or the cards changed. */
  refresh: () => void;
}

/** The shared gallery: a grid of rendered cards and the panel of the folder's pictures. */
export function galleryPage({ model, dir, lib, ctx }: GalleryOptions): Gallery {
  /** The picture picked by a tap, waiting for a card. */
  let picked: string | null = null;
  const state = h('span', { class: 'muted', role: 'status', textContent: 'Bez zmian.' });
  ctx.setDirty(() => model.dirty());

  const save = async (): Promise<void> => {
    const ok = await model.save();
    state.textContent = ok ? 'Zapisano.' : 'Nie zapisano.';
  };

  /* ------------------------------------------------------------ image field */

  const fieldSelect = h('select', { ariaLabel: 'Pole grafiki' });
  const fieldLabel = h('label', {}, 'Pole grafiki ', fieldSelect);
  const noField = h('p', { class: 'error', textContent: model.noField });

  const syncFields = () => {
    const fields = model.imageFields();
    const names = fields.map((f) => f.name);
    const wanted = names.includes(fieldSelect.value) ? fieldSelect.value : names.includes('art') ? 'art' : (names[0] ?? '');
    fieldSelect.replaceChildren(...fields.map((f) => h('option', { value: f.name, textContent: f.label })));
    fieldSelect.value = wanted;
    fieldLabel.hidden = names.length < 2;
    noField.hidden = names.length > 0;
  };

  /* ------------------------------------------------------------ cards */

  const grid = h('ul', { class: 'gallery-grid' });

  const cardButton = (i: number): HTMLButtonElement => {
    const cid = model.id(i);
    const { template, resolveAsset } = model.look();
    const b = h('button', { type: 'button', class: 'gallery-card art-target', title: `Karta ${cid}` }, template ? cardElement(template, model.card(i), 'trim', resolveAsset) : cardPlaceholder(cid));
    b.dataset.card = cid;
    b.addEventListener('click', () => {
      if (picked) assign(i, picked);
      else ctx.status('Najpierw wybierz obraz z panelu (albo przeciągnij go na kartę).', 'info');
    });
    b.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      b.classList.add('drop');
    });
    b.addEventListener('dragleave', () => b.classList.remove('drop'));
    b.addEventListener('drop', (e) => {
      b.classList.remove('drop');
      const path = e.dataTransfer?.getData(DRAG_TYPE);
      if (!path) return;
      e.preventDefault();
      assign(i, path);
    });
    return b;
  };

  const renderCards = () => {
    grid.replaceChildren(
      ...Array.from({ length: model.count() }, (_, i) => {
        const count = model.card(i).count;
        return h('li', {}, cardButton(i), h('span', { class: 'gallery-label' }, `${model.id(i)}${typeof count === 'number' && count !== 1 ? ` ×${count}` : ''}`));
      }),
    );
  };

  const assign = (i: number, path: string) => {
    const field = fieldSelect.value;
    if (!field) return ctx.status(model.noField, 'error');
    model.assign(i, field, path);
    grid.querySelectorAll('.art-target')[i]?.replaceWith(cardButton(i));
    pick(null);
    renderPictures();
    state.textContent = 'Zapisywanie…';
    void save();
  };

  /* ------------------------------------------------------------ pictures */

  const pictures = h('ul', { class: 'art-list' });
  const unused = h('input', { type: 'checkbox' });
  const count = h('p', { class: 'muted small' });
  const hint = h('p', { class: 'muted small', textContent: 'Przeciągnij obraz na kartę albo dotknij obrazu, a potem karty.' });

  const pick = (path: string | null) => {
    picked = path;
    for (const b of pictures.querySelectorAll<HTMLElement>('.art-item')) b.setAttribute('aria-pressed', String(b.dataset.path === path));
    grid.classList.toggle('picking', path !== null);
  };

  const renderPictures = () => {
    const prefix = `${dir}/`;
    const all = lib.library.paths(`${prefix}art/`).filter((p) => PICTURE.test(p)).sort();
    const used = model.used();
    const items = all.map((p) => ({ full: p, path: p.slice(prefix.length) })).filter((p) => !unused.checked || !used.has(p.path));
    count.textContent = all.length ? `${items.length} z ${all.length}, nieużywane: ${all.filter((p) => !used.has(p.slice(prefix.length))).length}` : '';
    pictures.replaceChildren(
      ...items.map(({ full, path }) => {
        const name = path.slice('art/'.length);
        const b = h(
          'button',
          { type: 'button', class: 'art-item', draggable: true, title: name },
          h('img', { src: lib.library.url(full), alt: '', loading: 'lazy', draggable: false }),
          h('span', { class: 'art-name' }, name),
          used.has(path) ? h('span', { class: 'badge' }, 'użyta') : null,
        );
        b.dataset.path = path;
        b.setAttribute('aria-pressed', String(path === picked));
        b.addEventListener('click', () => pick(picked === path ? null : path));
        b.addEventListener('dragstart', (e) => {
          e.dataTransfer?.setData(DRAG_TYPE, path);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
        });
        return h('li', {}, b);
      }),
    );
    if (!items.length) pictures.append(h('li', { class: 'muted' }, all.length ? 'Wszystkie obrazy są użyte.' : 'Brak obrazów. Dodaj pierwsze.'));
  };
  unused.addEventListener('change', () => {
    pick(null);
    renderPictures();
  });

  const upload = h('input', { type: 'file', multiple: true, accept: 'image/png,image/jpeg,image/webp,image/avif,image/gif,image/svg+xml' });
  upload.addEventListener('change', async () => {
    const chosen = [...(upload.files ?? [])];
    upload.disabled = true;
    let added = 0;
    const failed: string[] = [];
    for (const f of chosen) {
      try {
        lib.addStudioFile(await api.upload(`${dir}/art`, f));
        added++;
      } catch (err) {
        failed.push(`${f.name}: ${errorText(err)}`);
      }
    }
    upload.value = '';
    upload.disabled = false;
    renderPictures();
    if (failed.length) ctx.status(`Nie dodano:\n${failed.join('\n')}`, 'error');
    else if (added) ctx.status(`Dodano obrazy: ${added}.`, 'ok');
  });

  const refresh = () => {
    syncFields();
    renderCards();
    renderPictures();
  };
  refresh();

  return {
    state,
    grid,
    panel: h(
      'section',
      { class: 'art-panel', ariaLabel: 'Grafiki' },
      h('h2', {}, 'Grafiki'),
      noField,
      fieldLabel,
      hint,
      h('label', {}, 'Dodaj obrazy ', upload),
      h('label', {}, unused, ' Tylko nieużywane'),
      count,
      pictures,
    ),
    save,
    refresh,
  };
}

export async function deckGalleryView(file: string, doc: DeckDocument, deck: LoadedDeck, template: LoadedTemplate, lib: StudioLibrary, ctx: ViewContext): Promise<HTMLElement> {
  const id = deck.id;
  const templates = deck.styles.length ? await loadStyleTemplates(lib.library, deck) : new Map<string, LoadedTemplate>();
  let shown = deck;
  let current = template;

  let saved = doc.toString();
  let queue = Promise.resolve(true);

  /** Writes the document; writes run one after another. */
  const save = (): Promise<boolean> =>
    (queue = queue.then(async () => {
      const text = doc.toString();
      if (text === saved) return true;
      try {
        await api.write(file, text);
        saved = text;
        return true;
      } catch (err) {
        ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
        return false;
      }
    }));

  const gallery = galleryPage({
    dir: deck.dir,
    lib,
    ctx,
    model: {
      count: () => cardCount(doc),
      id: (i) => cardIds(doc)[i]!,
      card: (i) => mergedCard(doc, i),
      look: () => ({ template: current, resolveAsset: shown.resolveAsset }),
      imageFields: () =>
        [...templateFields(current.layers, current.def.varsBy)].filter(([, usage]) => usage.kinds.has('image')).map(([name]) => ({ name, label: name })),
      noField: 'Szablon tej talii nie ma pola z grafiką, więc nie można przypinać obrazów.',
      used: () => usedPictures(doc, deck.styles.map((s) => s.id)),
      assign: (i, field, path) => setCardValue(doc, i, field, path),
      dirty: () => doc.toString() !== saved,
      save,
    },
  });

  const styleButtons = deck.styles.map((style) => {
    const b = h('button', { type: 'button', textContent: style.label });
    b.setAttribute('aria-pressed', String(style.id === deck.style));
    b.addEventListener('click', () => {
      shown = withStyle(lib.library, deck, style.id);
      current = templates.get(style.id) ?? template;
      for (const other of styleButtons) other.setAttribute('aria-pressed', String(other === b));
      gallery.refresh();
    });
    return b;
  });

  const href = `#/deck/${encodeURIComponent(id)}`;
  return h(
    'main',
    { class: 'page' },
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, h('h1', {}, deck.def.name ?? id), h('p', { class: 'muted' }, `${id} · ${cardsLabel(cardCount(doc))}`)),
      h('div', { class: 'controls' }, h('a', { href }, 'Arkusz'), h('a', { href: `${href}/form` }, 'Formularz'), gallery.state, button('Zapisz', () => gallery.save(), { class: 'primary' })),
    ),
    h(
      'div',
      { class: 'art-editor' },
      h(
        'section',
        { class: 'art-cards' },
        styleButtons.length ? h('div', { class: 'toggle', role: 'group', ariaLabel: 'Styl' }, ...styleButtons) : null,
        gallery.grid,
      ),
      h('div', { class: 'art-side' }, gallery.panel, assistantPanel({ view: 'deck', deck: id, template: template.id, refresh: ctx.rerender })),
    ),
  );
}
