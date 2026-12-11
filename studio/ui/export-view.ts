/**
 * Export of a game (`#/game/<game>/export`, the game's tab Eksport), every element at once, in
 * the style shown (the style switcher), without publishing (a private game exports too). The
 * set filter picks the sets exported: the base game at first, expansions and the workshop by
 * ticking them (a card's own `set`, else its element's):
 *
 * - PNG: each card rendered by the server's render session (`POST /studio/api/render/snap`);
 *   tap a card to open it, „Pobierz” saves it;
 * - TTS: Tabletop Simulator sheets (10 x 7 slots, the last one for the back) composed in the
 *   browser from those PNGs (src/export/layout.ts, ttsSheets);
 * - PDF: a print view with cards at their real size and crop marks at the trim on A4 or Letter
 *   (printPages), with the template's bleed unless „Spad” is unticked; „Drukuj / zapisz PDF”
 *   opens the browser's print dialog;
 * - Dane dla silnika: the game bundle and its JSON Schema of the ticked sets (game-import.ts),
 *   also while no element has a look or cards yet.
 */
import { duplexBackPages, expandCounts, PAPER, printPages, printSetup, ttsSheets, type Paper } from '../../src/export/layout.ts';
import { loadTemplate, resolveBack, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import { selectedCards, type GameSet } from '../../src/game-schema.ts';
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';
import { engineDataSection } from './game-import.ts';
import { cardElement, loadTypeAssets } from './game-render.ts';
import { shownStyle, styleSwitcher } from './game-style.ts';
import { loadStudioLibrary } from './library.ts';
import { setCounts } from './game-model.ts';
import { gameHead } from './nav.ts';
import { setFilter, shownSets } from './set-filter.ts';
import type { ViewContext } from './view.ts';

const SNAP_WIDTH = 600;

interface TypeAssets {
  id: string;
  name: string;
  set: GameSet;
  deck: LoadedDeck;
  template: LoadedTemplate;
}

/** PNGs rendered in this session (object URLs), by `<deck>/<style>/<card>`. */
const snaps = new Map<string, Promise<Blob>>();

function snap(deck: string, style: string | null, card: string): Promise<Blob> {
  const key = `${deck}/${style ?? ''}/${card}`;
  let p = snaps.get(key);
  if (!p) {
    p = api.snap({ deck, ...(style ? { style } : {}), card, mode: 'trim', width: SNAP_WIDTH });
    p.catch(() => snaps.delete(key));
    snaps.set(key, p);
  }
  return p;
}

const downloadLink = (blob: Blob, name: string, text: string) => h('a', { href: URL.createObjectURL(blob), download: name, class: 'button small' }, text);

export async function exportView(gameId: string, ctx: ViewContext): Promise<HTMLElement> {
  // Fresh PNGs for every visit: cards may have changed since.
  snaps.clear();
  const view = await api.game(gameId);
  const lib = await loadStudioLibrary();
  const style = shownStyle(gameId, view.game?.styles ?? {});
  const multi = Object.keys(view.game?.styles ?? {}).length > 1;
  const types: TypeAssets[] = [];
  const skipped: string[] = [];
  for (const t of view.types) {
    const { template, deck } = t.designs[style.id] ? await loadTypeAssets(lib, gameId, t.id, style.id) : { template: null, deck: null };
    // The deck must be open in the style (a style just added may not be in deck.yaml until the game compiles).
    if (template && deck?.cards.length && (deck.style === style.id || deck.style === null)) types.push({ id: t.id, name: t.name, set: t.set, deck, template });
    else skipped.push(`${t.name}: ${!t.designs[style.id] ? `brak wyglądu w stylu „${style.label}”` : template ? 'brak kart' : 'brak wyglądu'}`);
  }
  /** File names carry the style when the game has several. */
  const fileBase = (t: TypeAssets) => (multi && t.deck.style ? `${t.deck.id}-${t.deck.style}` : t.deck.id);
  const head = gameHead({ id: gameId, name: view.game?.name ?? gameId, private: view.game?.private }, 'export', styleSwitcher(gameId, view, ctx));
  /** Ticked sets (shared with the gallery). */
  let sets = shownSets(gameId);
  const engine = view.game ? engineDataSection(gameId, () => sets, view.game.private) : null;
  const cardsPerSet = Object.fromEntries(Object.entries(setCounts(view.types)).map(([set, n]) => [set, n.cards]));
  if (!types.length) {
    const onlyFilter = view.game ? setFilter(gameId, view.game.expansions, (next) => (sets = next), cardsPerSet) : null;
    return h(
      'main',
      { class: 'page export-page' },
      ...head,
      h('p', {}, 'Nie ma jeszcze kart do eksportu PNG, TTS i PDF.'),
      skipped.length ? h('ul', { class: 'muted' }, ...skipped.map((s) => h('li', {}, s))) : null,
      onlyFilter,
      engine,
    );
  }

  /** The cards of an element in the ticked sets. */
  const cardsOf = (t: TypeAssets) => selectedCards(view.game!, t, t.deck.cards, sets);
  const picked = new Set(types.map((t) => t.id));
  const pickers = h('div', { class: 'controls' });
  const renderPickers = () => {
    const shown = types.filter((t) => cardsOf(t).length);
    pickers.replaceChildren(
      ...(shown.length
        ? shown.map((t) => {
            const box = h('input', { type: 'checkbox', checked: picked.has(t.id) });
            box.dataset.element = t.id;
            box.addEventListener('change', () => (box.checked ? picked.add(t.id) : picked.delete(t.id)));
            return h('label', { class: 'check' }, box, ` ${t.name} (${cardsLabel(cardsOf(t).length)})`);
          })
        : [h('p', { class: 'muted' }, 'W zaznaczonych zestawach nie ma kart.')]),
    );
  };
  renderPickers();
  const filter = setFilter(
    gameId,
    view.game?.expansions,
    (next) => {
      sets = next;
      renderPickers();
    },
    cardsPerSet,
  );
  const chosen = () => types.filter((t) => picked.has(t.id) && cardsOf(t).length);
  const progress = h('p', { class: 'muted', role: 'status' });

  /* ------------------------------------------------------------ PNG */

  const pngBox = h('div', { class: 'png-grid' });
  const renderPng = async () => {
    pngBox.replaceChildren();
    const list = chosen().flatMap((t) => cardsOf(t).map((c) => ({ t, c })));
    let done = 0;
    let failed = 0;
    for (const { t, c } of list) {
      progress.textContent = `Renderowanie PNG: ${done}/${list.length}…`;
      try {
        const blob = await snap(t.deck.id, t.deck.style, c.id);
        const url = URL.createObjectURL(blob);
        const name = `${fileBase(t)}-${c.id}.png`;
        pngBox.append(
          h('figure', {}, h('a', { href: url, target: '_blank', rel: 'noopener', title: 'Otwórz PNG' }, h('img', { src: url, alt: `${t.name}: ${c.id}` })), h('figcaption', {}, `${c.id}${c.count !== 1 ? ` ×${c.count}` : ''} `, downloadLink(blob, name, 'Pobierz'))),
        );
      } catch (err) {
        failed++;
        pngBox.append(h('figure', { class: 'error' }, h('figcaption', {}, `${c.id}: ${errorText(err)}`)));
      }
      done++;
    }
    progress.textContent = `Gotowe: ${done - failed} PNG${failed ? `, błędy: ${failed}` : ''}. Na telefonie: dotknij karty i przytrzymaj obraz, aby go zapisać.`;
  };

  /* ------------------------------------------------------------ TTS */

  const ttsBox = h('div', { class: 'tts-list' });
  const renderTts = async () => {
    ttsBox.replaceChildren();
    for (const t of chosen()) {
      const physical = expandCounts(cardsOf(t));
      const sheets = ttsSheets(physical, { size: t.template.def.size, maxCardWidth: SNAP_WIDTH });
      for (const [n, sheet] of sheets.entries()) {
        progress.textContent = `Arkusz TTS ${t.name} ${n + 1}/${sheets.length}…`;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = sheet.columns * sheet.cardWidth;
          canvas.height = sheet.rows * sheet.cardHeight;
          const g = canvas.getContext('2d')!;
          for (const [i, id] of sheet.cards.entries()) {
            const bitmap = await createImageBitmap(await snap(t.deck.id, t.deck.style, id));
            g.drawImage(bitmap, (i % sheet.columns) * sheet.cardWidth, Math.floor(i / sheet.columns) * sheet.cardHeight, sheet.cardWidth, sheet.cardHeight);
            bitmap.close();
          }
          // The last slot is the hidden-card image (a plain back).
          const last = sheet.columns * sheet.rows - 1;
          g.fillStyle = '#3a3f47';
          g.fillRect((last % sheet.columns) * sheet.cardWidth, Math.floor(last / sheet.columns) * sheet.cardHeight, sheet.cardWidth, sheet.cardHeight);
          const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob failed'))), 'image/png'));
          const name = `${fileBase(t)}-tts${sheets.length > 1 ? `-${n + 1}` : ''}.png`;
          ttsBox.append(
            h(
              'figure',
              { class: 'tts-sheet' },
              h('img', { src: URL.createObjectURL(blob), alt: `Arkusz TTS ${t.name}` }),
              h('figcaption', {}, `${t.name}: ${sheet.cards.length} kart, ${sheet.columns}×${sheet.rows} (w TTS: Width ${sheet.columns}, Height ${sheet.rows}, Number ${sheet.cards.length}) `, downloadLink(blob, name, 'Pobierz arkusz')),
            ),
          );
        } catch (err) {
          ttsBox.append(h('p', { class: 'error' }, `${t.name}: ${errorText(err)}`));
        }
      }
    }
    progress.textContent = 'Arkusze TTS gotowe.';
  };

  /* ------------------------------------------------------------ PDF (print) */

  const paper = h('select', { ariaLabel: 'Papier' });
  for (const p of Object.keys(PAPER)) paper.append(h('option', { value: p, textContent: p }));
  const bleed = h('input', { type: 'checkbox', checked: true });
  const duplex = h('input', { type: 'checkbox', checked: types.some((t) => t.deck.cards.some((c) => t.deck.backOf(c))) });
  const printArea = h('div', { class: 'print-area' });
  const printRules = h('style', {});
  // Prepared pages no longer match the options: prepare them again before printing.
  const resetPrint = () => {
    printArea.replaceChildren();
    print.hidden = true;
  };
  let printRequest = 0;
  const invalidatePrint = () => {
    printRequest++;
    resetPrint();
  };
  paper.addEventListener('change', invalidatePrint);
  bleed.addEventListener('change', invalidatePrint);
  duplex.addEventListener('change', invalidatePrint);
  pickers.addEventListener('change', invalidatePrint);
  filter?.addEventListener('change', invalidatePrint);
  const renderPrint = async () => {
    invalidatePrint();
    const request = printRequest;
    const size = PAPER[paper.value as Paper];
    printRules.textContent = `@page { size: ${size.width}mm ${size.height}mm; margin: 0; }`;
    const checks: (() => Promise<unknown>)[] = [];
    const sheets: HTMLElement[] = [];
    try {
      for (const t of chosen()) {
        const { mode, layout } = printSetup(t.template.def, paper.value as Paper, bleed.checked);
        const cards = cardsOf(t);
        const byId = new Map(cards.map((c) => [c.id, c]));
        const fronts = printPages(expandCounts(cards), layout);
        const hasBacks = cards.some((card) => t.deck.backOf(card) !== undefined);
        const backPages = duplex.checked && hasBacks ? duplexBackPages(fronts, layout, (id) => id) : [];
        const pages = fronts.flatMap((page, i) => [{ page, back: false }, ...(backPages[i] ? [{ page: backPages[i]!, back: true }] : [])]);
        const templates = new Map<string, LoadedTemplate>();
        for (const { page, back } of pages) {
          const sheet = h('div', { class: 'print-page', style: `width:${layout.paper.width}mm;height:${layout.paper.height}mm` });
          for (const placed of page.cards) {
            const card = byId.get(placed.id)!;
            const spec = back ? t.deck.backOf(card) : undefined;
            if (back && spec === undefined) continue;
            const ref = spec === undefined ? null : resolveBack(lib.library, t.deck, spec);
            const cell = h('div', { class: 'print-cell', style: `left:${placed.x}mm;top:${placed.y}mm;width:${layout.cell.width}mm;height:${layout.cell.height}mm` });
            sheet.append(cell);
            if (ref?.kind === 'image') {
              const image = h('img', { src: ref.url, alt: '', style: 'display:block;width:100%;height:100%;object-fit:cover' });
              cell.append(image);
              checks.push(() => image.decode());
              continue;
            }
            let template = t.template;
            if (back) {
              if (ref?.kind !== 'template') throw new Error(`Nie znaleziono rewersu „${spec}”.`);
              template = templates.get(ref.id) ?? await loadTemplate(lib.library, ref.id);
              templates.set(ref.id, template);
              const front = t.template.def;
              if (template.def.size.width !== front.size.width || template.def.size.height !== front.size.height || (mode === 'bleed' && template.def.bleed !== front.bleed)) {
                throw new Error(`Awers i rewers „${t.name}” muszą mieć ten sam rozmiar i spad do druku dwustronnego.`);
              }
            }
            const el = cardElement(template, card, mode, t.deck.resolveAsset);
            el.back = back;
            el.classList.add('print-card');
            checks.push(async () => {
              const report = await el.ready;
              if (report?.overflows.length) throw new Error(`Tekst karty „${card.id}” nie mieści się (${back ? 'rewers' : 'awers'}).`);
              if (report?.missingIcons.length) throw new Error(`Karta „${card.id}”: brak ikon ${report.missingIcons.join(', ')}.`);
            });
            cell.append(el);
          }
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('viewBox', `0 0 ${layout.paper.width} ${layout.paper.height}`);
          svg.setAttribute('class', 'print-marks');
          for (const m of page.marks) {
            const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
            line.setAttribute('x1', String(m.x1));
            line.setAttribute('y1', String(m.y1));
            line.setAttribute('x2', String(m.x2));
            line.setAttribute('y2', String(m.y2));
            line.setAttribute('stroke', '#000');
            line.setAttribute('stroke-width', '0.15');
            svg.append(line);
          }
          sheet.append(svg);
          sheets.push(sheet);
        }
      }
      if (request !== printRequest) return;
      printArea.replaceChildren(...sheets);
      progress.textContent = 'Przygotowanie stron do druku…';
      await Promise.all(checks.map((check) => check()));
      if (request !== printRequest) return;
      progress.textContent = `Strony gotowe (${sheets.length}). Ustaw skalę 100%${duplex.checked ? ' i obracanie przy długiej krawędzi' : ''}.`;
      print.hidden = sheets.length === 0;
    } catch (err) {
      if (request !== printRequest) return;
      resetPrint();
      progress.textContent = errorText(err);
    }
  };
  const print = button('Drukuj / zapisz PDF', () => window.print(), { class: 'primary' });
  print.hidden = true;

  return h(
    'main',
    { class: 'page export-page' },
    printRules,
    ...head,
    h('p', { class: 'lead' }, `Eksport w stylu „${style.label}”${multi ? ' (inny styl: przełącznik wyżej)' : ''}. Działa bez publikowania, także dla prywatnej gry.`),
    filter,
    pickers,
    skipped.length ? h('p', { class: 'muted small' }, `Pominięte: ${skipped.join('; ')}.`) : null,
    progress,
    h('section', { class: 'export-section' }, h('h2', {}, 'PNG kart'), h('p', { class: 'muted small' }, `Każda karta osobno, ${SNAP_WIDTH} px szerokości, bez spadu.`), button('Renderuj PNG', renderPng, { class: 'primary' }), pngBox),
    h('section', { class: 'export-section' }, h('h2', {}, 'Tabletop Simulator'), h('p', { class: 'muted small' }, 'Arkusze do „Custom Deck”: karty według liczby kopii, ostatnie pole na rewers.'), button('Zrób arkusze TTS', renderTts), ttsBox),
    h('section', { class: 'export-section print-section' }, h('h2', {}, 'PDF do druku'), h('p', { class: 'muted small' }, 'Karty w prawdziwym rozmiarze z liniami cięcia. Spad: tło wychodzi poza linię cięcia (mniej kart na stronie).'), h('div', { class: 'controls' }, h('label', {}, 'Papier ', paper), h('label', { class: 'check' }, bleed, ' Spad'), h('label', { class: 'check' }, duplex, ' Dwustronnie'), button('Przygotuj strony', renderPrint), print), printArea),
    engine,
    assistantPanel({ view: 'export', game: gameId, refresh: ctx.rerender }),
  );
}
