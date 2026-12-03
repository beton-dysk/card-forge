/** Messages between the Node export CLI and the export page (src/export/page.ts). Types only. */
import type { Origin } from '../library.ts';
import type { RenderReport } from '../render.ts';
import type { RenderMode } from '../units.ts';
import type { Line, PlacedCard } from './layout.ts';

/** Cell id of the deck's back (card ids start with a letter, so this never collides). */
export const BACK = '@back';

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
  cards: { id: string; count: number }[];
  /** How the deck defines its back; `null` = no back (exports draw a plain placeholder where one is required). */
  back: 'template' | 'image' | null;
  /** validateDeck problems, formatted. */
  problems: string[];
}

export interface GridSpec {
  /** Card id, BACK, or null for an empty slot; row-major. */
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
  /** Null for the back when it is an image or the placeholder. */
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
