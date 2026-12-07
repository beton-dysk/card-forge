/**
 * Edits of a deck.yaml through the yaml Document API, so comments, key order and flow/block
 * style of untouched parts survive a save. Pure functions (no DOM), unit-tested in
 * tests/studio-deck-doc.test.ts.
 */
import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';
import type { FieldUsage, VarsBy } from '../../src/fields.ts';
import type { CardData } from '../../src/schema.ts';

export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export type DeckDocument = Document.Parsed;

export function parseDeck(text: string): DeckDocument {
  return parseDocument(text, { uniqueKeys: true });
}

function cardsSeq(doc: Document): YAMLSeq {
  const seq = doc.get('cards', true);
  if (!isSeq(seq)) throw new Error('deck.yaml has no `cards` list');
  return seq;
}

function cardMap(doc: Document, index: number): YAMLMap {
  const card = cardsSeq(doc).items[index];
  if (!isMap(card)) throw new Error(`cards[${index}] is not a mapping`);
  return card;
}

export function cardCount(doc: Document): number {
  const seq = doc.get('cards', true);
  return isSeq(seq) ? seq.items.length : 0;
}

/** A card as written in the file (without deck defaults). */
export function cardRaw(doc: Document, index: number): Record<string, unknown> {
  return (cardMap(doc, index).toJSON() ?? {}) as Record<string, unknown>;
}

/** The card ids in file order. */
export function cardIds(doc: Document): string[] {
  return Array.from({ length: cardCount(doc) }, (_, i) => {
    const id = cardRaw(doc, i).id;
    return typeof id === 'string' ? id : `#${i + 1}`;
  });
}

/** A card with the deck `defaults` applied, as the loader does (src/loader.ts, loadDeck). */
export function mergedCard(doc: Document, index: number): CardData {
  const defaults = (doc.toJS() as { defaults?: Record<string, unknown> } | null)?.defaults ?? {};
  const { vars: defaultVars, ...rest } = defaults as { vars?: Record<string, string> };
  const raw = cardRaw(doc, index);
  return { ...rest, ...raw, vars: { ...(defaultVars ?? {}), ...((raw.vars as Record<string, string> | undefined) ?? {}) } };
}

/** Sets a card key; `undefined` deletes it. Existing scalars keep their comments. */
export function setCardValue(doc: Document, index: number, key: string, value: unknown): void {
  const card = cardMap(doc, index);
  if (value === undefined) {
    card.delete(key);
    return;
  }
  const node = card.get(key, true);
  if (isScalar(node) && (typeof value !== 'object' || value === null)) {
    node.value = value;
    return;
  }
  const next = doc.createNode(value);
  // A rewritten list keeps its flow style (`[a, b]`) and comments.
  if (isSeq(node) && isSeq(next)) {
    next.flow = node.flow;
    next.comment = node.comment;
    next.commentBefore = node.commentBefore;
  }
  card.set(key, next);
}

/** A card id not used yet: `base`, `base-2`, `base-3`, ... */
export function uniqueCardId(doc: Document, base: string): string {
  const ids = new Set(cardIds(doc));
  const stem = ID_RE.test(base) ? base : 'karta';
  if (!ids.has(stem)) return stem;
  for (let n = 2; ; n++) if (!ids.has(`${stem}-${n}`)) return `${stem}-${n}`;
}

/** Appends a card; returns its index. */
export function addCard(doc: Document, card: Record<string, unknown>): number {
  const seq = cardsSeq(doc);
  seq.items.push(doc.createNode(card));
  return seq.items.length - 1;
}

/** Inserts a copy of a card right after it, with a new id; returns the copy's index. */
export function duplicateCard(doc: Document, index: number): number {
  const seq = cardsSeq(doc);
  const copy = cardMap(doc, index).clone() as YAMLMap;
  const raw = cardRaw(doc, index);
  copy.set('id', uniqueCardId(doc, `${typeof raw.id === 'string' ? raw.id : 'karta'}-kopia`));
  seq.items.splice(index + 1, 0, copy);
  return index + 1;
}

export function deleteCard(doc: Document, index: number): void {
  const seq = cardsSeq(doc);
  if (seq.items.length <= 1) throw new Error('a deck needs at least one card');
  seq.items.splice(index, 1);
}

/** Moves a card from one position to another (comments travel with it); returns the new index. */
export function moveCard(doc: Document, from: number, to: number): number {
  const seq = cardsSeq(doc);
  const n = seq.items.length;
  if (from < 0 || from >= n) throw new Error(`no card at ${from}`);
  const target = Math.max(0, Math.min(to, n - 1));
  const [item] = seq.items.splice(from, 1);
  seq.items.splice(target, 0, item);
  return target;
}

/** A starting card for a template: placeholders for the fields a card must have. */
export function sampleCard(fields: ReadonlyMap<string, FieldUsage>, icons: readonly string[], varsBy: VarsBy = {}, id = 'karta-1'): Record<string, unknown> {
  const card: Record<string, unknown> = { id };
  for (const [name, usage] of fields) {
    if (usage.kinds.has('preset')) {
      const first = Object.keys(varsBy[name] ?? {})[0];
      if (first !== undefined && usage.kinds.size === 1) card[name] = first;
      continue;
    }
    if (!usage.required) continue;
    if (usage.kinds.has('icon')) card[name] = icons[0] ?? 'ikona';
    else if (usage.kinds.has('list')) card[name] = [];
    else if (usage.kinds.has('image')) continue;
    else if (usage.kinds.has('value')) card[name] = 1;
    else card[name] = name === 'name' ? 'Nowa karta' : `Tekst: ${name}`;
  }
  return card;
}

export interface NewDeck {
  id: string;
  name: string;
  template: string;
  card: Record<string, unknown>;
}

/** deck.yaml text for a new deck with one card. */
export function newDeckYaml(deck: NewDeck): string {
  const doc = new Document({ name: deck.name || deck.id, template: deck.template, lang: 'pl', cards: [deck.card] });
  doc.commentBefore = ' Talia utworzona w studiu card-forge (docs/studio.md).';
  return doc.toString();
}

/** A list field as one line of text: `bolt, wire|2`. */
export function listToText(value: unknown): string {
  if (!Array.isArray(value)) return value === undefined || value === null ? '' : String(value);
  return value
    .map((item) => {
      if (item && typeof item === 'object') {
        const o = item as { icon?: string; value?: string | number };
        return o.value === undefined ? (o.icon ?? '') : `${o.icon ?? ''}|${o.value}`;
      }
      return String(item);
    })
    .join(', ');
}

/** Parses `bolt, wire|2, 3` into list items (numbers stay numbers). */
export function textToList(text: string): (string | number)[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (/^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s));
}

/**
 * Columns of the deck sheet: `id`, `count`, the fields of the deck's templates (all styles), then
 * any other key the cards or the deck `defaults` use, so nothing in the file is hidden.
 */
export function sheetColumns(doc: Document, templateFieldNames: Iterable<string>): string[] {
  const columns = new Set<string>(['id', 'count', ...templateFieldNames]);
  const defaults = (doc.toJS() as { defaults?: Record<string, unknown> } | null)?.defaults ?? {};
  for (const key of Object.keys(defaults)) if (key !== 'vars') columns.add(key);
  for (let i = 0; i < cardCount(doc); i++) for (const key of Object.keys(cardRaw(doc, i))) if (key !== 'vars') columns.add(key);
  return [...columns];
}

/** True when a value has no one-line form: a mapping, or a list holding more than icons and amounts. */
export function isNested(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (!Array.isArray(value)) return true;
  return value.some((item) => item && typeof item === 'object' && (Array.isArray(item) || Object.keys(item).some((k) => k !== 'icon' && k !== 'value')));
}

/** The value a sheet cell's text stands for; `undefined` removes the key from the card. */
export function cellValue(text: string, column: { list?: boolean; numeric?: boolean }): unknown {
  if (column.list) {
    const items = textToList(text);
    return items.length ? items : undefined;
  }
  if (text.trim() === '') return undefined;
  return column.numeric && /^-?\d+(\.\d+)?$/.test(text.trim()) ? Number(text) : text;
}

/** True when every word of `query` occurs in some value of the card (case-insensitive). */
export function cardMatches(card: Record<string, unknown>, query: string): boolean {
  const text = Object.values(card)
    .map((v) => (Array.isArray(v) ? listToText(v) : v && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')))
    .join('\n')
    .toLocaleLowerCase('pl');
  return query.toLocaleLowerCase('pl').split(/\s+/).every((word) => text.includes(word));
}

/**
 * Every text value of the deck file (cards, defaults, backs), with `{style}` also replaced by
 * each style id: a picture of the deck folder is used when its relative path is in this set.
 */
export function usedPictures(doc: Pick<Document, 'toJS'>, styles: readonly string[] = []): Set<string> {
  const used = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      const path = value.trim().replace(/^\.\//, '');
      used.add(path);
      for (const style of styles) used.add(path.split('{style}').join(style));
    } else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(doc.toJS());
  return used;
}
