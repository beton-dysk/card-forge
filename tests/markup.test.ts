import { describe, expect, it } from 'vitest';
import { markupIcons, NBSP, parseFlow, parseMarkup, type FlowItem } from '../src/markup.ts';

const para = (src: string) => parseMarkup(src).paragraphs[0];

describe('parseMarkup tokens', () => {
  it('parses plain text', () => {
    expect(parseMarkup('Zadaj 2 obrażenia.')).toEqual({ paragraphs: [[{ type: 'text', value: 'Zadaj 2 obrażenia.' }]] });
  });

  it('parses bold, italic and keyword', () => {
    expect(para('a **b** *c* [[d]]')).toEqual([
      { type: 'text', value: 'a ' },
      { type: 'bold', children: [{ type: 'text', value: 'b' }] },
      { type: 'text', value: ' ' },
      { type: 'italic', children: [{ type: 'text', value: 'c' }] },
      { type: 'text', value: ' ' },
      { type: 'keyword', children: [{ type: 'text', value: 'd' }] },
    ]);
  });

  it('nests formatting', () => {
    expect(para('**bold *both* bold**')).toEqual([
      {
        type: 'bold',
        children: [
          { type: 'text', value: 'bold ' },
          { type: 'italic', children: [{ type: 'text', value: 'both' }] },
          { type: 'text', value: ' bold' },
        ],
      },
    ]);
    expect(para('***x***')).toEqual([{ type: 'bold', children: [{ type: 'italic', children: [{ type: 'text', value: 'x' }] }] }]);
    expect(para('*a **b** c*')).toEqual([
      {
        type: 'italic',
        children: [
          { type: 'text', value: 'a ' },
          { type: 'bold', children: [{ type: 'text', value: 'b' }] },
          { type: 'text', value: ' c' },
        ],
      },
    ]);
    expect(para('[[**Sieć**]]')).toEqual([{ type: 'keyword', children: [{ type: 'bold', children: [{ type: 'text', value: 'Sieć' }] }] }]);
  });

  it('parses icons and inline badges', () => {
    expect(para('Zyskaj :bolt: i :wire|2:.')).toEqual([
      { type: 'text', value: 'Zyskaj ' },
      { type: 'icon', name: 'bolt' },
      { type: 'text', value: ' i ' },
      { type: 'badge', name: 'wire', label: '2' },
      { type: 'text', value: '.' },
    ]);
    expect(para(':bolt::bolt:')).toEqual([
      { type: 'icon', name: 'bolt' },
      { type: 'icon', name: 'bolt' },
    ]);
    expect(para('Wydaj :bolt:: efekt')).toEqual([
      { type: 'text', value: 'Wydaj ' },
      { type: 'icon', name: 'bolt' },
      { type: 'text', value: ': efekt' },
    ]);
    expect(para(':shield|X+1:')).toEqual([{ type: 'badge', name: 'shield', label: 'X+1' }]);
    expect(para(':wire|a\\:b:')).toEqual([{ type: 'badge', name: 'wire', label: 'a:b' }]);
  });

  it('keeps colons that are not icons', () => {
    expect(para('Koszt: 3, godz. 12:30:00, :Bolt:, : x :')).toEqual([{ type: 'text', value: 'Koszt: 3, godz. 12:30:00, :Bolt:, : x :' }]);
  });

  it('splits paragraphs on blank lines and keeps single newlines as breaks', () => {
    const doc = parseMarkup('a\nb\n\n  \nc\r\n\r\nd');
    expect(doc.paragraphs).toEqual([
      [{ type: 'text', value: 'a' }, { type: 'break' }, { type: 'text', value: 'b' }],
      [{ type: 'text', value: 'c' }],
      [{ type: 'text', value: 'd' }],
    ]);
  });

  it('trims lines and ignores leading and trailing blank lines', () => {
    expect(parseMarkup('\n\n  a  \n  b\n\n').paragraphs).toEqual([[{ type: 'text', value: 'a' }, { type: 'break' }, { type: 'text', value: 'b' }]]);
    expect(parseMarkup('').paragraphs).toEqual([]);
  });

  it('turns ~ into a non-breaking space', () => {
    expect(para('2~obrażenia')).toEqual([{ type: 'text', value: `2${NBSP}obrażenia` }]);
  });

  it('handles backslash escapes', () => {
    expect(para('\\*a\\* \\*\\*b\\*\\* \\[[c]] \\:bolt: \\~ \\\\ end\\')).toEqual([
      { type: 'text', value: '*a* **b** [[c]] :bolt: ~ \\ end\\' },
    ]);
  });

  it('keeps unclosed or space-flanked markers literal', () => {
    expect(para('2 * 3 * 4')).toEqual([{ type: 'text', value: '2 * 3 * 4' }]);
    expect(para('**open')).toEqual([{ type: 'text', value: '**open' }]);
    expect(para('*open')).toEqual([{ type: 'text', value: '*open' }]);
    expect(para('[[open')).toEqual([{ type: 'text', value: '[[open' }]);
    expect(para('****')).toEqual([{ type: 'text', value: '****' }]);
    expect(para('a ** b ** c')).toEqual([{ type: 'text', value: 'a ** b ** c' }]);
    expect(para('[[]]')).toEqual([{ type: 'text', value: '[[]]' }]);
  });

  it('does not let markers cross paragraphs', () => {
    expect(parseMarkup('**a\n\nb**').paragraphs).toEqual([[{ type: 'text', value: '**a' }], [{ type: 'text', value: 'b**' }]]);
  });

  it('lists icons used', () => {
    expect(markupIcons('**:bolt:** :wire|2: [[:eye:]] \\:gear:').sort()).toEqual(['bolt', 'eye', 'wire']);
  });
});

describe('parseFlow nowrap gluing', () => {
  const flow = (src: string) => parseFlow(src).paragraphs[0]!;
  const text = (t: string, marks: string[] = []) => ({ kind: 'text', text: t, marks });

  it('leaves text without icons alone', () => {
    expect(flow('zwykły tekst')).toEqual([text('zwykły tekst')]);
  });

  it('does not glue an icon separated by spaces', () => {
    expect(flow('zyskaj :bolt: teraz')).toEqual([text('zyskaj '), { kind: 'icon', name: 'bolt', marks: [] }, text(' teraz')]);
  });

  it('glues an icon to touching punctuation and words', () => {
    expect(flow('zyskaj :bolt:.')).toEqual([
      text('zyskaj '),
      { kind: 'nowrap', pieces: [{ kind: 'icon', name: 'bolt', marks: [] }, text('.')] },
    ]);
    expect(flow('przeciwnika:eye:, potem')).toEqual([
      { kind: 'nowrap', pieces: [text('przeciwnika'), { kind: 'icon', name: 'eye', marks: [] }, text(',')] },
      text(' potem'),
    ]);
    expect(flow('(:eye:/:bolt:)')).toEqual([
      {
        kind: 'nowrap',
        pieces: [text('('), { kind: 'icon', name: 'eye', marks: [] }, text('/'), { kind: 'icon', name: 'bolt', marks: [] }, text(')')],
      },
    ]);
  });

  it('glues adjacent icons and badges', () => {
    expect(flow('za 2:bolt::wire|1:')).toEqual([
      text('za '),
      {
        kind: 'nowrap',
        pieces: [text('2'), { kind: 'icon', name: 'bolt', marks: [] }, { kind: 'badge', name: 'wire', label: '1', marks: [] }],
      },
    ]);
  });

  it('glues across non-breaking spaces but not across normal spaces', () => {
    expect(flow('a 2~:bolt: b')).toEqual([
      text('a '),
      { kind: 'nowrap', pieces: [text(`2${NBSP}`), { kind: 'icon', name: 'bolt', marks: [] }] },
      text(' b'),
    ]);
  });

  it('glues across formatting and keeps marks', () => {
    const items = flow('**Atak**:bolt:!');
    expect(items).toEqual([
      {
        kind: 'nowrap',
        pieces: [text('Atak', ['bold']), { kind: 'icon', name: 'bolt', marks: [] }, text('!')],
      },
    ]);
    expect(flow('[[Sieć *x*]]')).toEqual([text('Sieć ', ['keyword']), text('x', ['italic', 'keyword'])]);
  });

  it('treats line breaks as separators', () => {
    const items: FlowItem[] = flow('a:bolt:\n:eye:b');
    expect(items).toEqual([
      { kind: 'nowrap', pieces: [text('a'), { kind: 'icon', name: 'bolt', marks: [] }] },
      { kind: 'break' },
      { kind: 'nowrap', pieces: [{ kind: 'icon', name: 'eye', marks: [] }, text('b')] },
    ]);
  });

  it('keeps a lone icon outside nowrap', () => {
    expect(flow(':bolt:')).toEqual([{ kind: 'icon', name: 'bolt', marks: [] }]);
  });
});
