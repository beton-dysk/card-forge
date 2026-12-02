/**
 * Dev page: renders a deck (default: the public demo deck) at ~120, ~300 and ~600 px
 * wide, plus one card in debug mode. `?deck=<id>` opens another deck; on the dev server
 * that may be a deck from the private library, which the page never lists by itself.
 */
import { CardForgeError, defineCfCard, loadDeck, loadTemplate, validateDeck, type CfCardElement, type RenderReport } from './index.ts';
import { includesPrivate, library } from './browser-library.ts';
import { textLines } from './debug.ts';
import type { RenderMode } from './units.ts';

declare global {
  interface Window {
    cardForge: {
      /** Resolves with every card's render report once all cards are ready. */
      ready: Promise<{ reports: (RenderReport & { size: string })[] }>;
      textLines: typeof textLines;
      library: typeof library;
    };
  }
}

const SIZES = [
  { label: '120', width: 120 },
  { label: '300', width: 300 },
  { label: '600', width: 600 },
] as const;

defineCfCard();
const app = document.querySelector<HTMLElement>('#app')!;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: (Node | string)[]) {
  const el = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  el.append(...children);
  return el;
}

function showError(err: unknown): void {
  const text = err instanceof CardForgeError ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  app.append(h('pre', { class: 'error' }, text));
  console.error(err);
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const deckId = params.get('deck') ?? 'demo';
  const publicDecks = library.deckIds('public');

  const picker = h('select', { id: 'deck' });
  for (const id of new Set([...publicDecks, deckId])) picker.append(h('option', { value: id, selected: id === deckId }, id));
  picker.addEventListener('change', () => {
    params.set('deck', picker.value);
    location.search = params.toString();
  });
  app.append(
    h(
      'header',
      {},
      h('h1', {}, 'card-forge'),
      h('label', {}, 'Deck ', picker),
      includesPrivate ? h('span', { class: 'tag' }, 'private library loaded (dev only)') : '',
    ),
  );

  const deck = await loadDeck(library, deckId);
  const template = await loadTemplate(library, deck.def.template);
  const problems = validateDeck(library, deck, template);
  const summary = h('section', { class: 'summary' });
  app.append(summary);
  if (problems.length) {
    summary.append(h('pre', { class: 'error' }, problems.map((p) => `${deck.dir}/deck.yaml: ${p.path}: ${p.message}`).join('\n')));
  }

  const all: Promise<RenderReport & { size: string }>[] = [];
  const make = (cardIndex: number, mode: RenderMode, width: number, size: string) => {
    const el = document.createElement('cf-card') as CfCardElement;
    el.style.width = `${width}px`;
    el.dataset.size = size;
    el.mode = mode;
    el.lang = deck.lang;
    el.template = template;
    el.card = deck.cards[cardIndex]!;
    el.resolveAsset = deck.resolveAsset;
    all.push(el.ready.then((r) => ({ ...(r as RenderReport), size })));
    return el;
  };

  // Sizes: every card at ~120, ~300 and ~600 px.
  const sizes = h('section', { class: 'sizes' }, h('h2', {}, `${deck.def.name ?? deck.id} · ${template.def.name ?? template.id} · ${deck.cards.length} cards`));
  deck.cards.forEach((card, i) => {
    const row = h('div', { class: 'row' }, h('h3', {}, `${card.id}${card.count !== 1 ? ` ×${card.count}` : ''}`));
    for (const s of SIZES) row.append(h('figure', {}, make(i, 'trim', s.width, s.label), h('figcaption', {}, `${s.width} px`)));
    sizes.append(row);
  });

  // Debug: one card with guides, slot boxes and the reference overlay.
  const debugCard = make(0, 'debug', 520, 'debug');
  const opacity = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: '0' });
  debugCard.referenceOpacity = 0;
  opacity.addEventListener('input', () => (debugCard.referenceOpacity = Number(opacity.value)));
  const cardPick = h('select', {});
  deck.cards.forEach((c, i) => cardPick.append(h('option', { value: String(i) }, c.id)));
  cardPick.addEventListener('change', () => (debugCard.card = deck.cards[Number(cardPick.value)]!));
  const modePick = h('select', {});
  for (const m of ['debug', 'bleed', 'trim'] as const) modePick.append(h('option', { value: m }, m));
  modePick.addEventListener('change', () => (debugCard.mode = modePick.value as RenderMode));
  app.append(
    h(
      'section',
      { class: 'debug' },
      h('h2', {}, 'Debug'),
      h('div', { class: 'controls' }, h('label', {}, 'Card ', cardPick), h('label', {}, 'Mode ', modePick), h('label', {}, 'Reference ', opacity)),
      debugCard,
    ),
  );
  app.append(sizes);

  const ready = Promise.all(all).then((reports) => {
    const bad = reports.filter((r) => r.overflows.length || r.missingFields.length || r.missingIcons.length || r.warnings.length);
    summary.append(
      h(
        'p',
        { class: bad.length ? 'warn' : 'ok' },
        bad.length
          ? `${bad.length} of ${reports.length} renders have problems (see console).`
          : `${reports.length} renders, no overflow, no missing fields or icons.`,
      ),
    );
    for (const r of bad) console.warn('render report', r);
    document.body.dataset.ready = 'true';
    return { reports };
  });
  window.cardForge = { ready, textLines, library };
}

main().catch(showError);
