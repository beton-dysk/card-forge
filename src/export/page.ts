/**
 * Export page, driven by the export CLI through Playwright (window.cfExport). It renders
 * <cf-card> grids (single cards, TTS sheets, contact sheets) and print pages, waits for
 * every card's `ready` promise and returns the render reports.
 *
 * Served by the Vite dev server, so the private library (CF_PRIVATE_DIR) is available.
 * `?base=<url>` additionally loads a library in the published format (`<url>index.json`,
 * see loadPublished), e.g. a workspace a server exposes over HTTP.
 */
import { library } from '../browser-library.ts';
import { cardTemplate } from '../card-size.ts';
import { loadPublished, type LibraryFile } from '../library.ts';
import { textLines } from '../debug.ts';
import { defineCfCard, type CfCardElement } from '../element.ts';
import { templateFields } from '../fields.ts';
import {
  loadBackTemplates,
  loadDeck,
  loadTemplate,
  resolveBack,
  validateDeck,
  type LoadedCard,
  type LoadedDeck,
  type LoadedTemplate,
} from '../loader.ts';
import type { RenderMode } from '../units.ts';
import { backFileStem, backKeys, rulerShapes } from './layout.ts';
import {
  BACK_PREFIX,
  isBackCell,
  type CellReport,
  type CfExportApi,
  type DeckBack,
  type DeckInfo,
  type GridSpec,
  type InlineSpec,
  type LibraryBaseInfo,
  type PrintSpec,
  pageLibraryBase,
} from './protocol.ts';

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

/** How to draw one distinct back; a template back is rendered with the data of `card`. */
type BackEntry = { kind: 'template'; template: LoadedTemplate; card: LoadedCard } | { kind: 'image'; url: string } | { kind: 'placeholder' };

interface Current {
  deck: LoadedDeck;
  template: LoadedTemplate;
  cards: Map<string, LoadedCard>;
  /** Back key -> back. */
  backs: Map<string, BackEntry>;
}

let current: Current | null = null;

function need(): Current {
  if (!current) throw new Error('cfExport.open(deck) first');
  return current;
}

/** Copies every file under `from/` to `to/` (same text and URL), except `skip` (relative names). */
function copyDir(from: string, to: string, skip: readonly string[] = []): void {
  const files: LibraryFile[] = [];
  for (const path of library.paths(`${from}/`)) {
    const name = path.slice(from.length + 1);
    if (skip.includes(name)) continue;
    const f = library.file(path)!;
    files.push({ path: `${to}/${name}`, origin: f.origin, text: f.text, url: library.url(path) });
  }
  library.add(files);
}

let inlineCount = 0;

/**
 * A virtual deck `inline-<n>` with the one card of `spec`. Its files are copies of the deck's
 * (if any), so relative art paths resolve; with `templateYaml`, a virtual template
 * `inline-<n>` gets the template's other files and the given template.yaml.
 */
async function openInline(spec: InlineSpec): Promise<DeckInfo> {
  const id = `inline-${++inlineCount}`;
  if (!library.has(`templates/${spec.template}/template.yaml`)) {
    throw new Error(`template "${spec.template}" not found (known: ${library.templateIds().join(', ') || 'none'})`);
  }
  let template = spec.template;
  if (spec.templateYaml !== undefined) {
    template = id;
    copyDir(`templates/${spec.template}`, `templates/${id}`, ['template.yaml']);
    library.add([{ path: `templates/${id}/template.yaml`, origin: 'private', text: spec.templateYaml }]);
  }
  let lang = spec.lang;
  if (spec.deck !== undefined) {
    const source = await loadDeck(library, spec.deck);
    lang ??= source.lang;
    copyDir(source.dir, `decks/${id}`, ['deck.yaml']);
  }
  // JSON is YAML; the deck schema validates the card as usual.
  const deck = { template, ...(lang === undefined ? {} : { lang }), cards: [{ id: 'card', ...spec.card }] };
  library.add([{ path: `decks/${id}/deck.yaml`, origin: 'private', text: JSON.stringify(deck) }]);
  return open(id);
}

async function open(deckId: string, style?: string): Promise<DeckInfo> {
  const deck = await loadDeck(library, deckId, { style });
  const template = await loadTemplate(library, deck.template);
  const backTemplates = await loadBackTemplates(library, deck);
  const problems = validateDeck(library, deck, template, backTemplates).map((p) => `${deck.dir}/deck.yaml: ${p.path}: ${p.message}`);

  // Each card's back; a back template's signature includes the card values it uses.
  const uses = deck.cards.map((card): { spec: string | null; signature: string; entry: BackEntry } => {
    const spec = deck.backOf(card) ?? null;
    const ref = spec === null ? null : resolveBack(library, deck, spec);
    // An unknown back is reported by validateDeck; it is drawn as the placeholder.
    if (!ref) return { spec: null, signature: 'placeholder', entry: { kind: 'placeholder' } };
    if (ref.kind === 'image') return { spec, signature: `image:${ref.url}`, entry: { kind: 'image', url: ref.url } };
    const t = backTemplates.get(ref.id)!;
    const values = [...templateFields(t.layers, t.def.varsBy).keys()].sort().map((f) => [f, card[f] ?? null]);
    return { spec, signature: `template:${ref.id}:${JSON.stringify(values)}`, entry: { kind: 'template', template: t, card } };
  });
  const keys = backKeys(uses);
  const distinct = new Set(keys).size;
  const backs = new Map<string, BackEntry>();
  const infoBacks: DeckBack[] = [];
  uses.forEach((u, i) => {
    const key = keys[i]!;
    if (backs.has(key)) return;
    backs.set(key, u.entry);
    infoBacks.push({ key, name: backFileStem(key, distinct), kind: u.entry.kind, spec: u.spec });
  });

  current = { deck, template, cards: new Map(deck.cards.map((c) => [c.id, c])), backs };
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
    ...(template.def.print?.ruler ? { ruler: true } : {}),
    cards: deck.cards.map((c, i) => {
      const size = cardTemplate(template, c).def.size;
      return { id: c.id, count: c.count, back: keys[i]!, ...(size.height === template.def.size.height ? {} : { size: { ...size } }) };
    }),
    backs: infoBacks,
    problems,
  };
}

/** Creates the content of one cell (a <cf-card>, a back image or the placeholder back) and its readiness. */
function cellContent(cell: string, mode: RenderMode): { node: HTMLElement; ready: Promise<CellReport> } {
  const { deck, template, cards, backs } = need();
  const back = isBackCell(cell) ? backs.get(cell.slice(BACK_PREFIX.length)) : undefined;
  if (isBackCell(cell) && !back) throw new Error(`deck ${deck.id} has no back "${cell.slice(BACK_PREFIX.length)}"`);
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
  if (back?.kind === 'placeholder') {
    const plain = document.createElement('div');
    plain.className = 'cfx-back-plain';
    plain.textContent = deck.def.name ?? deck.id;
    return { node: plain, ready: Promise.resolve({ cell, report: null }) };
  }
  const el = document.createElement('cf-card') as CfCardElement;
  el.mode = mode;
  el.lang = deck.lang;
  el.resolveAsset = deck.resolveAsset;
  if (back?.kind === 'template') {
    el.template = back.template;
    el.card = back.card;
    el.back = true;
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
      label.textContent = cell === null ? '' : isBackCell(cell) ? backName(cell) : cell;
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
      el.style.width = `${placed.width ?? spec.cell.width}mm`;
      sheet.append(el);
      pending.push(ready);
    }
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', `${width}mm`);
    svg.setAttribute('height', `${height}mm`);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const ruler = page.ruler ? rulerShapes(page.ruler) : null;
    if (ruler) {
      const text = document.createElementNS(svgNs, 'text');
      text.setAttribute('x', String(ruler.label.x));
      text.setAttribute('y', String(ruler.label.y));
      text.setAttribute('font-size', String(ruler.label.size));
      text.setAttribute('font-family', 'sans-serif');
      text.setAttribute('text-anchor', 'middle');
      text.textContent = ruler.label.text;
      svg.append(text);
    }
    for (const m of [...page.marks, ...(ruler?.lines ?? [])]) {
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

/** File stem of a back cell (`back`, `back-<key>`). */
function backName(cell: string): string {
  return need().backs.size === 1 ? 'back' : `back-${cell.slice(BACK_PREFIX.length)}`;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

let base: LibraryBaseInfo = { base: null, files: 0 };

async function start(): Promise<void> {
  const url = pageLibraryBase(location.search, location.href);
  if (url !== null) base = { base: url, ...(await loadPublished(library, url)) };
}

window.cfExport = { open, openInline, libraryBase: () => base, grid, print, slotLines };
start().then(
  () => (document.body.dataset.cfExport = 'ready'),
  (err: unknown) => {
    document.body.dataset.cfExportError = err instanceof Error ? err.message : String(err);
    document.body.dataset.cfExport = 'error';
  },
);
