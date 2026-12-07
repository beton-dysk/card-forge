/**
 * Deck gallery (`#/deck/<id>/gallery`): every card rendered in a grid, with a side panel of the
 * pictures in the deck's art/ folder (upload, „used” mark, filter of unused ones). Dragging a
 * picture onto a card, or tapping a picture and then a card, writes its path into the card's
 * image field and saves deck.yaml (comments survive, deck-doc.ts).
 */
import { templateFields } from '../../src/fields.ts';
import { loadStyleTemplates, withStyle, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { cardCount, cardIds, mergedCard, setCardValue, usedPictures, type DeckDocument } from './deck-doc.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { cardElement } from './game-render.ts';
import type { StudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

const PICTURE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;
/** Drag data type of a picture of the panel (its path relative to the deck). */
const DRAG_TYPE = 'application/x-cf-art';

export async function deckGalleryView(file: string, doc: DeckDocument, deck: LoadedDeck, template: LoadedTemplate, lib: StudioLibrary, ctx: ViewContext): Promise<HTMLElement> {
  const id = deck.id;
  const templates = deck.styles.length ? await loadStyleTemplates(lib.library, deck) : new Map<string, LoadedTemplate>();
  let shown = deck;
  let current = template;
  /** The picture picked by a tap, waiting for a card. */
  let picked: string | null = null;

  /* ------------------------------------------------------------ saving */

  let saved = doc.toString();
  let queue = Promise.resolve();
  const state = h('span', { class: 'muted', textContent: 'Bez zmian.' });
  ctx.setDirty(() => doc.toString() !== saved);

  /** Writes the document; writes run one after another. */
  const save = (): Promise<void> =>
    (queue = queue.then(async () => {
      const text = doc.toString();
      if (text === saved) {
        state.textContent = 'Zapisano.';
        return;
      }
      try {
        await api.write(file, text);
        saved = text;
        state.textContent = 'Zapisano.';
      } catch (err) {
        state.textContent = 'Nie zapisano.';
        ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
      }
    }));

  /* ------------------------------------------------------------ image field */

  const fieldSelect = h('select', { ariaLabel: 'Pole grafiki' });
  const fieldLabel = h('label', {}, 'Pole grafiki ', fieldSelect);
  const noField = h('p', { class: 'error', textContent: 'Szablon tej talii nie ma pola z grafiką, więc nie można przypinać obrazów.' });

  /** The image fields of the shown template; `art` is preferred. */
  const syncFields = () => {
    const names = [...templateFields(current.layers, current.def.varsBy)].filter(([, usage]) => usage.kinds.has('image')).map(([name]) => name);
    const wanted = names.includes(fieldSelect.value) ? fieldSelect.value : names.includes('art') ? 'art' : (names[0] ?? '');
    fieldSelect.replaceChildren(...names.map((n) => h('option', { value: n, textContent: n })));
    fieldSelect.value = wanted;
    fieldLabel.hidden = names.length < 2;
    noField.hidden = names.length > 0;
  };

  /* ------------------------------------------------------------ cards */

  const grid = h('ul', { class: 'gallery-grid' });

  const cardButton = (i: number): HTMLButtonElement => {
    const card = mergedCard(doc, i);
    const cid = cardIds(doc)[i]!;
    const b = h('button', { type: 'button', class: 'gallery-card art-target', title: `Karta ${cid}` }, cardElement(current, card, 'trim', shown.resolveAsset));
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
      ...Array.from({ length: cardCount(doc) }, (_, i) => {
        const count = mergedCard(doc, i).count;
        return h('li', {}, cardButton(i), h('span', { class: 'gallery-label' }, `${cardIds(doc)[i]}${typeof count === 'number' && count !== 1 ? ` ×${count}` : ''}`));
      }),
    );
  };

  const assign = (i: number, path: string) => {
    const field = fieldSelect.value;
    if (!field) return ctx.status('Szablon tej talii nie ma pola z grafiką.', 'error');
    setCardValue(doc, i, field, path);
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
    const prefix = `${deck.dir}/`;
    const all = lib.library.paths(`${prefix}art/`).filter((p) => PICTURE.test(p)).sort();
    const used = usedPictures(doc, deck.styles.map((s) => s.id));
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
        lib.addStudioFile(await api.upload(`${deck.dir}/art`, f));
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

  /* ------------------------------------------------------------ page */

  const styleButtons = deck.styles.map((style) => {
    const b = h('button', { type: 'button', textContent: style.label });
    b.setAttribute('aria-pressed', String(style.id === deck.style));
    b.addEventListener('click', () => {
      shown = withStyle(lib.library, deck, style.id);
      current = templates.get(style.id) ?? template;
      for (const other of styleButtons) other.setAttribute('aria-pressed', String(other === b));
      syncFields();
      renderCards();
    });
    return b;
  });

  syncFields();
  renderCards();
  renderPictures();

  const href = `#/deck/${encodeURIComponent(id)}`;
  return h(
    'main',
    { class: 'page' },
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, h('h1', {}, deck.def.name ?? id), h('p', { class: 'muted' }, `${id} · ${cardsLabel(cardCount(doc))}`)),
      h('div', { class: 'controls' }, h('a', { href }, 'Arkusz'), h('a', { href: `${href}/form` }, 'Formularz'), state, button('Zapisz', () => save(), { class: 'primary' })),
    ),
    h(
      'div',
      { class: 'art-editor' },
      h(
        'section',
        { class: 'art-cards' },
        styleButtons.length ? h('div', { class: 'toggle', role: 'group', ariaLabel: 'Styl' }, ...styleButtons) : null,
        grid,
      ),
      h(
        'div',
        { class: 'art-side' },
        h(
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
        assistantPanel({ view: 'deck', deck: id, template: template.id, refresh: ctx.rerender }),
      ),
    ),
  );
}
