/**
 * Rich text markup: a small deterministic parser (not Markdown).
 *
 *   **bold**   *italic*   [[keyword]]   :icon:   :icon|label: (inline badge)
 *   blank line = paragraph, single newline = line break, ~ = non-breaking space,
 *   backslash escapes the next character (\* \[ \: \~ \\ ...).
 *
 * `*` and `**` open only before a non-space character and close only after one,
 * so "2 * 3 * 4" stays literal. Unclosed markers are kept as literal text.
 */

export type Inline =
  | { type: 'text'; value: string }
  | { type: 'bold'; children: Inline[] }
  | { type: 'italic'; children: Inline[] }
  | { type: 'keyword'; children: Inline[] }
  | { type: 'icon'; name: string }
  | { type: 'badge'; name: string; label: string }
  | { type: 'break' };

export interface MarkupDoc {
  paragraphs: Inline[][];
}

export const NBSP = ' ';

const ICON_RE = /:([a-z][a-z0-9_-]*)(?:\|((?:\\.|[^:\\\n])*))?:/y;
const WS = /\s/;

type Closer = '**' | '*' | ']]';

interface ParseResult {
  nodes: Inline[];
  pos: number;
  closed: boolean;
}

function unescape(s: string): string {
  return s.replace(/\\(.)/g, '$1');
}

function pushText(nodes: Inline[], value: string): void {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === 'text') last.value += value;
  else nodes.push({ type: 'text', value });
}

function isSpace(ch: string | undefined): boolean {
  return ch === undefined || WS.test(ch);
}

function parseInline(s: string, start: number, closer: Closer | null): ParseResult {
  const nodes: Inline[] = [];
  let i = start;
  while (i < s.length) {
    const ch = s[i]!;

    if (ch === '\\') {
      if (i + 1 < s.length) {
        pushText(nodes, s[i + 1]!);
        i += 2;
      } else {
        pushText(nodes, '\\');
        i += 1;
      }
      continue;
    }
    if (ch === '~') {
      pushText(nodes, NBSP);
      i += 1;
      continue;
    }
    if (ch === '\n') {
      nodes.push({ type: 'break' });
      i += 1;
      continue;
    }

    if (ch === ']' && s[i + 1] === ']' && closer === ']]') {
      return { nodes, pos: i + 2, closed: true };
    }

    if (ch === '*') {
      const double = s[i + 1] === '*';
      const prevIsSpace = isSpace(s[i - 1]) || i === start;
      if (double && closer === '**' && !prevIsSpace) return { nodes, pos: i + 2, closed: true };
      if (double) {
        // Try to open bold.
        if (!isSpace(s[i + 2])) {
          const inner = parseInline(s, i + 2, '**');
          if (inner.closed && inner.nodes.length > 0) {
            nodes.push({ type: 'bold', children: inner.nodes });
            i = inner.pos;
            continue;
          }
        }
        // Not bold: maybe a single-star closer followed by another star (e.g. "*a*" + "*").
        if (closer === '*' && !prevIsSpace) return { nodes, pos: i + 1, closed: true };
        pushText(nodes, '**');
        i += 2;
        continue;
      }
      if (closer === '*' && !prevIsSpace) return { nodes, pos: i + 1, closed: true };
      if (!isSpace(s[i + 1])) {
        const inner = parseInline(s, i + 1, '*');
        if (inner.closed && inner.nodes.length > 0) {
          nodes.push({ type: 'italic', children: inner.nodes });
          i = inner.pos;
          continue;
        }
      }
      pushText(nodes, '*');
      i += 1;
      continue;
    }

    if (ch === '[' && s[i + 1] === '[') {
      const inner = parseInline(s, i + 2, ']]');
      if (inner.closed && inner.nodes.length > 0) {
        nodes.push({ type: 'keyword', children: inner.nodes });
        i = inner.pos;
        continue;
      }
      pushText(nodes, '[[');
      i += 2;
      continue;
    }

    if (ch === ':') {
      ICON_RE.lastIndex = i;
      const m = ICON_RE.exec(s);
      if (m) {
        if (m[2] !== undefined) nodes.push({ type: 'badge', name: m[1]!, label: unescape(m[2]) });
        else nodes.push({ type: 'icon', name: m[1]! });
        i = ICON_RE.lastIndex;
        continue;
      }
    }

    pushText(nodes, ch);
    i += 1;
  }
  return { nodes, pos: i, closed: false };
}

/** Trims unescaped whitespace at both ends of a line. */
function trimLine(line: string): string {
  let out = line.replace(/^[ \t]+/, '');
  const trimmed = out.replace(/[ \t]+$/, '');
  if (trimmed !== out) {
    const backslashes = /\\*$/.exec(trimmed)![0].length;
    out = backslashes % 2 === 1 ? `${trimmed} ` : trimmed;
  }
  return out;
}

export function parseMarkup(source: string): MarkupDoc {
  const text = source.replace(/\r\n?/g, '\n');
  const paragraphs: Inline[][] = [];
  for (const block of text.split(/\n[ \t]*\n(?:[ \t]*\n)*/)) {
    const lines = block.split('\n').map(trimLine);
    while (lines.length && lines[0] === '') lines.shift();
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) continue;
    paragraphs.push(parseInline(lines.join('\n'), 0, null).nodes);
  }
  return { paragraphs };
}

/* ------------------------------------------------------------------ flow with glued runs */

export type Mark = 'bold' | 'italic' | 'keyword';
const MARK_ORDER: readonly Mark[] = ['bold', 'italic', 'keyword'];

export type Piece =
  | { kind: 'text'; text: string; marks: Mark[] }
  | { kind: 'icon'; name: string; marks: Mark[] }
  | { kind: 'badge'; name: string; label: string; marks: Mark[] };

export type FlowItem = Piece | { kind: 'break' } | { kind: 'nowrap'; pieces: Piece[] };

export interface Flow {
  paragraphs: FlowItem[][];
}

/** Break opportunities: ordinary whitespace, but not the non-breaking spaces (U+00A0, U+2007, U+202F). */
const BREAKABLE_WS = /([ \t\f\v  -  -  　]+)/;

function sameMarks(a: Mark[], b: Mark[]): boolean {
  return a.length === b.length && a.every((m, i) => m === b[i]);
}

function flatten(nodes: Inline[], marks: Mark[], out: (Piece | { kind: 'break' })[]): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out.push({ kind: 'text', text: node.value, marks });
        break;
      case 'icon':
        out.push({ kind: 'icon', name: node.name, marks });
        break;
      case 'badge':
        out.push({ kind: 'badge', name: node.name, label: node.label, marks });
        break;
      case 'break':
        out.push({ kind: 'break' });
        break;
      default: {
        const mark: Mark = node.type;
        const next = marks.includes(mark) ? marks : MARK_ORDER.filter((m) => m === mark || marks.includes(m));
        flatten(node.children, next, out);
      }
    }
  }
}

function mergeText<T extends Piece | FlowItem>(items: T[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.kind === 'text' && item.kind === 'text' && sameMarks(last.marks, item.marks)) {
      out[out.length - 1] = { ...last, text: last.text + item.text } as T;
    } else out.push(item);
  }
  return out;
}

/**
 * Flattens formatting into marked pieces and glues every inline icon or badge to the
 * text it touches (no breakable whitespace in between) in a `nowrap` run, so a line
 * break can never separate an icon from its word or punctuation.
 */
export function toFlow(doc: MarkupDoc): Flow {
  return {
    paragraphs: doc.paragraphs.map((para) => {
      const flat: (Piece | { kind: 'break' })[] = [];
      flatten(para, [], flat);

      // Atoms: non-whitespace pieces, whitespace pieces (word separators) and breaks.
      type Atom = { piece: Piece; sep: boolean } | { piece: { kind: 'break' }; sep: true };
      const atoms: Atom[] = [];
      for (const item of flat) {
        if (item.kind !== 'text') {
          atoms.push(item.kind === 'break' ? { piece: item, sep: true } : { piece: item, sep: false });
          continue;
        }
        // split() with a capture group puts the separators at odd indices.
        item.text.split(BREAKABLE_WS).forEach((part, idx) => {
          if (part) atoms.push({ piece: { kind: 'text', text: part, marks: item.marks }, sep: idx % 2 === 1 });
        });
      }

      const items: FlowItem[] = [];
      let word: Piece[] = [];
      const flush = () => {
        if (!word.length) return;
        const hasIcon = word.some((p) => p.kind !== 'text');
        if (hasIcon && word.length > 1) items.push({ kind: 'nowrap', pieces: mergeText(word) });
        else items.push(...word);
        word = [];
      };
      for (const atom of atoms) {
        if (atom.sep) {
          flush();
          items.push(atom.piece);
        } else word.push(atom.piece as Piece);
      }
      flush();
      return mergeText(items);
    }),
  };
}

/** Parses markup and glues inline icons to their neighbours. */
export function parseFlow(source: string): Flow {
  return toFlow(parseMarkup(source));
}

/** Names of all icons (and badge icons) used in a piece of markup. */
export function markupIcons(source: string): string[] {
  const names = new Set<string>();
  const walk = (nodes: Inline[]) => {
    for (const n of nodes) {
      if (n.type === 'icon' || n.type === 'badge') names.add(n.name);
      else if ('children' in n) walk(n.children);
    }
  };
  parseMarkup(source).paragraphs.forEach(walk);
  return [...names];
}
