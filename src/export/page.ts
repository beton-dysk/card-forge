/**
 * Export page, driven by the export CLI through Playwright (window.cfExport). It renders
 * <cf-card> grids (single cards, TTS sheets, contact sheets) and print pages, waits for
 * every card's `ready` promise and returns the render reports.
 *
 * Served by the Vite dev server, so the private library (CF_PRIVATE_DIR) is available.
 */
import { library } from '../browser-library.ts';
import { textLines } from '../debug.ts';
import { defineCfCard, type CfCardElement } from '../element.ts';
import { joinPath } from '../library.ts';
import { loadDeck, loadTemplate, validateDeck, type LoadedCard, type LoadedDeck, type LoadedTemplate } from '../loader.ts';
import type { RenderMode } from '../units.ts';
import { BACK, type CellReport, type CfExportApi, type DeckInfo, type GridSpec, type PrintSpec } from './protocol.ts';

declare global {
  interface Window {
    cfExport: CfExportApi;
  }
}

defineCfCard();

const STYLE = /* css */ `
.cfx-grid { display: grid; width: max-content; }
.cfx-cell { position: relative; overflow: hidden; }
.cfx-cell > cf-card { width: 100%; }
.cfx-square .cf-card > .cf-canvas { border-radius: 0 !important; }
.cfx-label { font: 600 13px/1.3 ui-monospace, monospace; color: #1d2126; text-align: center; padding-top: 4px; }
.cfx-back-image { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
.cfx-back-plain {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  background: #2b2f36; color: #d9d4c7; font: 600 calc(var(--cw) * 0.09) / 1.1 system-ui, sans-serif;
  text-align: center; text-transform: uppercase; letter-spacing: 0.08em;
}
@page { margin: 0; }
.cfx-sheet { position: relative; overflow: hidden; break-after: page; }
.cfx-sheet:last-child { break-after: auto; }
.cfx-sheet > cf-card { position: absolute; }
.cfx-sheet > svg { position: absolute; inset: 0; }
`;

const style = document.createElement('style');
style.textContent = STYLE;
document.head.append(style);

const stage = document.querySelector<HTMLElement>('#stage')!;

interface Current {
  deck: LoadedDeck;
  template: LoadedTemplate;
  cards: Map<string, LoadedCard>;
  back: { kind: 'template'; template: LoadedTemplate } | { kind: 'image'; url: string } | null;
}

let current: Current | null = null;

function need(): Current {
  if (!current) throw new Error('cfExport.open(deck) first');
  return current;
}

async function open(deckId: string, style?: string): Promise<DeckInfo> {
  const deck = await loadDeck(library, deckId, { style });
  const template = await loadTemplate(library, deck.template);
  const problems = validateDeck(library, deck, template).map((p) => `${deck.dir}/deck.yaml: ${p.path}: ${p.message}`);
  let back: Current['back'] = null;
  const spec = deck.back;
  if (spec) {
    if (library.has(`templates/${spec}/template.yaml`)) back = { kind: 'template', template: await loadTemplate(library, spec) };
    else if (library.has(joinPath(deck.dir, spec))) back = { kind: 'image', url: deck.resolveAsset(spec) };
    else problems.push(`${deck.dir}/deck.yaml: back: "${spec}" is neither a template id nor an image in ${deck.dir}/`);
  }
  current = { deck, template, cards: new Map(deck.cards.map((c) => [c.id, c])), back };
  return {
    id: deck.id,
    name: deck.def.name ?? deck.id,
    template: template.id,
    style: deck.style,
    styles: deck.styles.map((s) => ({ id: s.id, label: s.label })),
    origin: deck.origin,
    lang: deck.lang,
    size: { ...template.def.size },
    bleed: template.def.bleed,
    cards: deck.cards.map((c) => ({ id: c.id, count: c.count })),
    back: back?.kind ?? null,
    problems,
  };
}

/** Creates the content of one cell (a <cf-card>, the back image or the placeholder back) and its readiness. */
function cellContent(cell: string, mode: RenderMode): { node: HTMLElement; ready: Promise<CellReport> } {
  const { deck, template, cards, back } = need();
  if (cell === BACK && back?.kind !== 'template') {
    if (back?.kind === 'image') {
      const img = document.createElement('img');
      img.className = 'cfx-back-image';
      img.src = back.url;
      img.alt = '';
      return {
        node: img,
        ready: img
          .decode()
          .then(() => ({ cell, report: null }))
          .catch(() => {
            throw new Error(`back image failed to load: ${back.url}`);
          }),
      };
    }
    const plain = document.createElement('div');
    plain.className = 'cfx-back-plain';
    plain.textContent = deck.def.name ?? deck.id;
    return { node: plain, ready: Promise.resolve({ cell, report: null }) };
  }
  const el = document.createElement('cf-card') as CfCardElement;
  el.mode = mode;
  el.lang = deck.lang;
  el.resolveAsset = deck.resolveAsset;
  if (cell === BACK && back?.kind === 'template') {
    el.template = back.template;
    el.card = { id: 'back', count: 1, vars: {} } as LoadedCard;
  } else {
    const card = cards.get(cell);
    if (!card) throw new Error(`deck ${deck.id} has no card "${cell}"`);
    el.template = template;
    el.card = card;
  }
  return { node: el, ready: el.ready.then((report) => ({ cell, report })) };
}

async function grid(spec: GridSpec): Promise<{ width: number; height: number; reports: CellReport[] }> {
  stage.replaceChildren();
  const root = document.createElement('div');
  root.className = `cfx-grid${spec.square ? ' cfx-square' : ''}`;
  Object.assign(root.style, {
    gridTemplateColumns: `repeat(${spec.columns}, ${spec.cellWidth}px)`,
    gap: `${spec.gap ?? 0}px`,
    padding: `${spec.padding ?? 0}px`,
    background: spec.background ?? 'transparent',
  });
  const pending: Promise<CellReport>[] = [];
  for (const cell of spec.cells) {
    const wrap = document.createElement('div');
    const box = document.createElement('div');
    box.className = 'cfx-cell';
    box.style.width = `${spec.cellWidth}px`;
    box.style.height = `${spec.cellHeight}px`;
    box.style.setProperty('--cw', `${spec.cellWidth}px`);
    if (cell !== null) {
      const { node, ready } = cellContent(cell, spec.mode);
      box.append(node);
      pending.push(ready);
    }
    wrap.append(box);
    if (spec.labels) {
      const label = document.createElement('div');
      label.className = 'cfx-label';
      label.textContent = cell === BACK ? 'back' : (cell ?? '');
      wrap.append(label);
    }
    root.append(wrap);
  }
  stage.append(root);
  const reports = await Promise.all(pending);
  await document.fonts.ready;
  await nextFrame();
  const rect = root.getBoundingClientRect();
  return { width: Math.ceil(rect.width), height: Math.ceil(rect.height), reports };
}

async function print(spec: PrintSpec): Promise<CellReport[]> {
  stage.replaceChildren();
  const { width, height } = spec.paper;
  const pageRule = document.createElement('style');
  pageRule.textContent = `@page { size: ${width}mm ${height}mm; margin: 0; }`;
  stage.append(pageRule);
  const pending: Promise<CellReport>[] = [];
  for (const page of spec.pages) {
    const sheet = document.createElement('section');
    sheet.className = `cfx-sheet${spec.mode === 'trim' ? ' cfx-square' : ''}`;
    sheet.style.width = `${width}mm`;
    sheet.style.height = `${height}mm`;
    for (const placed of page.cards) {
      const { node, ready } = cellContent(placed.id, spec.mode);
      let el = node;
      if (node.tagName !== 'CF-CARD') {
        // Back image or placeholder: give it a positioned box of the cell size.
        el = document.createElement('div');
        el.style.position = 'absolute';
        el.style.height = `${spec.cell.height}mm`;
        el.style.setProperty('--cw', `${spec.cell.width}mm`);
        el.append(node);
      }
      el.style.left = `${placed.x}mm`;
      el.style.top = `${placed.y}mm`;
      el.style.width = `${spec.cell.width}mm`;
      sheet.append(el);
      pending.push(ready);
    }
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', `${width}mm`);
    svg.setAttribute('height', `${height}mm`);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    for (const m of page.marks) {
      const line = document.createElementNS(svgNs, 'line');
      line.setAttribute('x1', String(m.x1));
      line.setAttribute('y1', String(m.y1));
      line.setAttribute('x2', String(m.x2));
      line.setAttribute('y2', String(m.y2));
      line.setAttribute('stroke', '#000');
      line.setAttribute('stroke-width', String(spec.markStroke));
      svg.append(line);
    }
    sheet.append(svg);
    stage.append(sheet);
  }
  const reports = await Promise.all(pending);
  await document.fonts.ready;
  await nextFrame();
  return reports;
}

function slotLines(): Record<string, string[]>[] {
  return [...stage.querySelectorAll('.cf-card')].map((card) => {
    const out: Record<string, string[]> = {};
    for (const slot of card.querySelectorAll<HTMLElement>('.cf-text[data-layer]')) out[slot.dataset.layer!] = textLines(slot);
    return out;
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

window.cfExport = { open, grid, print, slotLines };
document.body.dataset.cfExport = 'ready';
