/**
 * Messages between the Node render session (src/export/session.ts) and the export page
 * (src/export/page.ts): types, plus small pure helpers both sides share.
 */
import type { Origin } from '../library.ts';
import type { RenderReport } from '../render.ts';
import type { RenderMode } from '../units.ts';
import type { Line, PlacedCard } from './layout.ts';

/** Cell id prefix of a back, `@back:<key>` (card ids start with a letter, so these never collide). */
export const BACK_PREFIX = '@back:';

/** Cell id of the back with this key (DeckBack.key). */
export const backCell = (key: string): string => BACK_PREFIX + key;

export const isBackCell = (cell: string): boolean => cell.startsWith(BACK_PREFIX);

/** One distinct back of a deck (in one style). */
export interface DeckBack {
  /** Unique key (see backKeys). */
  key: string;
  /** File name stem: `back` when the deck has a single back, else `back-<key>`. */
  name: string;
  /** `placeholder`: no back defined (exports draw a plain placeholder where one is required). */
  kind: 'template' | 'image' | 'placeholder';
  /** The back as written (`{style}` replaced); null for the placeholder. */
  spec: string | null;
}

export interface DeckInfo {
  id: string;
  name: string;
  /** Template id of the active style. */
  template: string;
  /** Active style id; null for a deck without styles. */
  style: string | null;
  /** The deck's styles in file order (empty without styles). */
  styles: { id: string; label: string }[];
  origin: Origin;
  lang: string;
  size: { width: number; height: number };
  bleed: number;
  /** The template prints at actual size with a calibration ruler (`print.ruler`). */
  ruler?: boolean;
  /** Cards with the key of their back (DeckBack.key); `size` for a card with its own (`heightField`). */
  cards: { id: string; count: number; back: string; size?: { width: number; height: number } }[];
  /** Distinct backs in order of first use; a back template showing card fields gives one per distinct value. */
  backs: DeckBack[];
  /** validateDeck problems, formatted. */
  problems: string[];
}

export interface GridSpec {
  /** Card id, a back cell (backCell), or null for an empty slot; row-major. */
  cells: (string | null)[];
  columns: number;
  /** Slot size in CSS px. */
  cellWidth: number;
  cellHeight: number;
  mode: RenderMode;
  /** Square corners in trim mode (sheets and print). */
  square?: boolean;
  /** Contact sheet extras: gap and padding in px, background colour, card id captions. */
  gap?: number;
  padding?: number;
  background?: string;
  labels?: boolean;
}

export interface CellReport {
  cell: string;
  /** Null for a back that is an image or the placeholder. */
  report: RenderReport | null;
}

export interface GridResult {
  /** Size of the rendered stage in CSS px (the screenshot clip). */
  width: number;
  height: number;
  reports: CellReport[];
}

export interface PrintSpec {
  paper: { width: number; height: number };
  /** Cell size on the page, mm. */
  cell: { width: number; height: number };
  mode: 'trim' | 'bleed';
  /** A card with `width` has its own size (actual-size pages); `ruler`: the calibration bar. */
  pages: { cards: (PlacedCard & { width?: number })[]; marks: Line[]; ruler?: { x: number; y: number } }[];
  markStroke: number;
}

/**
 * A card that is not in a deck on disk (openInline). It is rendered as the only card of a
 * virtual deck `inline-<n>`; see docs/design.md (§8, Rendering from Node).
 */
export interface InlineSpec {
  /** Template id in the library. With `templateYaml`, only its other files (images, icons) are used. */
  template: string;
  /** Replaces the template's template.yaml (relative paths still resolve in templates/<template>/). */
  templateYaml?: string;
  /** Card data as in deck.yaml `cards` (`id` defaults to `card`). */
  card: Record<string, unknown>;
  /** Deck whose files (art, back images) the card's relative paths resolve against. */
  deck?: string;
  /** Hyphenation language (default: the deck's, else pl). */
  lang?: string;
}

/** The library loaded from `?base=` (see pageLibraryBase). */
export interface LibraryBaseInfo {
  /** Absolute base URL, or null when the page was opened without `?base=`. */
  base: string | null;
  /** Files added from `<base>index.json` (0 when it is missing or empty). */
  files: number;
  warning?: string;
}

export interface CfExportApi {
  /** Opens a deck in a style (default: the deck's default style). */
  open(deckId: string, style?: string): Promise<DeckInfo>;
  /** Opens one card given in memory as a virtual deck; its cell id is the card id. */
  openInline(spec: InlineSpec): Promise<DeckInfo>;
  /** What `?base=` loaded. */
  libraryBase(): LibraryBaseInfo;
  grid(spec: GridSpec): Promise<GridResult>;
  print(spec: PrintSpec): Promise<CellReport[]>;
  /** Rendered lines of every text slot of every cell on the stage (tests). */
  slotLines(): Record<string, string[]>[];
}

/* ------------------------------------------------------------------ page URL */

/** Path of the export page, relative to the root of the server that serves the repository. */
export const EXPORT_PAGE = 'src/export/page.html';

/**
 * URL of the export page on `server` (e.g. `http://127.0.0.1:5173/`), with `?base=` when
 * an extra library is given. A relative `libraryBase` is resolved by the page against itself.
 */
export function exportPageUrl(server: string, libraryBase?: string): string {
  const url = new URL(EXPORT_PAGE, server.replace(/\/?$/, '/'));
  if (libraryBase !== undefined && libraryBase !== '') url.searchParams.set('base', libraryBase);
  return url.href;
}

/**
 * The library base of the export page: the `base` query parameter resolved against the page
 * URL, with a trailing slash (`<base>index.json` is the published index). Null without
 * `?base=`; throws for anything but an http(s) URL.
 */
export function pageLibraryBase(search: string, pageHref: string): string | null {
  const raw = new URLSearchParams(search).get('base');
  if (raw === null || raw === '') return null;
  let url: URL;
  try {
    url = new URL(raw, pageHref);
  } catch {
    throw new Error(`?base=${raw} is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`?base=${raw} must be an http(s) URL`);
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/?$/, '/');
}
