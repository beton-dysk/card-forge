/** Messages between the Node export CLI and the export page (src/export/page.ts). Types only. */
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
  /** Cards with the key of their back (DeckBack.key). */
  cards: { id: string; count: number; back: string }[];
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
  pages: { cards: PlacedCard[]; marks: Line[] }[];
  markStroke: number;
}

export interface CfExportApi {
  /** Opens a deck in a style (default: the deck's default style). */
  open(deckId: string, style?: string): Promise<DeckInfo>;
  grid(spec: GridSpec): Promise<GridResult>;
  print(spec: PrintSpec): Promise<CellReport[]>;
  /** Rendered lines of every text slot of every cell on the stage (tests). */
  slotLines(): Record<string, string[]>[];
}
