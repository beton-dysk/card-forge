import { describe, expect, it } from 'vitest';
import { CardForgeError, formatPath } from '../src/errors.ts';
import { Library } from '../src/library.ts';
import { loadTemplate } from '../src/loader.ts';
import { DeckSchema, TemplateSchema } from '../src/schema.ts';
import { parseYamlWith } from '../src/yaml.ts';

const FILE = 'templates/t/template.yaml';

function errorOf(yaml: string): CardForgeError {
  try {
    parseYamlWith(FILE, yaml, TemplateSchema);
  } catch (e) {
    if (e instanceof CardForgeError) return e;
    throw e;
  }
  throw new Error('expected a validation error');
}

const MINIMAL = `
fonts: [{ family: Oswald }]
styles:
  body: { font: Oswald, size: 8 }
layers:
  - { type: text, field: name, style: body, box: [5, 5, 50, 10] }
`;

describe('template schema', () => {
  it('applies defaults', () => {
    const t = parseYamlWith(FILE, MINIMAL, TemplateSchema);
    expect(t.size).toEqual({ width: 63, height: 88 });
    expect(t.bleed).toBe(3);
    expect(t.safe).toBe(3);
    expect(t.radius).toBe(3);
    expect(t.fonts[0]).toEqual({ family: 'Oswald', weight: 400, style: 'normal' });
    const layer = t.layers[0]!;
    expect(layer).toMatchObject({ type: 'text', valign: 'top', rotate: 0, opacity: 1, optional: false, fit: { mode: 'shrink' } });
  });

  it('reports the file, the field path and the message', () => {
    const err = errorOf(MINIMAL.replace('[5, 5, 50, 10]', '[5, 5, 50]'));
    expect(err.file).toBe(FILE);
    expect(err.problems).toEqual([{ path: 'layers[0].box', message: 'must be [x, y, width, height] in mm' }]);
    expect(err.message).toBe(`${FILE}: layers[0].box: must be [x, y, width, height] in mm`);
  });

  it('rejects unknown layer types with the list of valid ones', () => {
    const err = errorOf(MINIMAL.replace('type: text', 'type: txt'));
    expect(err.problems[0]!.path).toBe('layers[0].type');
    expect(err.problems[0]!.message).toMatch(/unknown layer type; expected one of image, text, richtext/);
  });

  it('rejects unknown keys (typos)', () => {
    const err = errorOf(MINIMAL.replace('style: body,', 'style: body, valing: top,'));
    expect(err.problems[0]!.path).toBe('layers[0]');
    expect(err.problems[0]!.message).toMatch(/valing/);
  });

  it('checks styles and fonts referenced by layers', () => {
    const err = errorOf(MINIMAL.replace('style: body,', 'style: missing,').replace('font: Oswald,', 'font: Lato,'));
    const byPath = Object.fromEntries(err.problems.map((p) => [p.path, p.message]));
    expect(byPath['styles.body.font']).toMatch(/font "Lato" is not declared/);
    expect(byPath['layers[0].style']).toMatch(/unknown style "missing" \(defined: body\)/);
  });

  it('requires font and size on styles used by layers', () => {
    const err = errorOf(MINIMAL.replace('{ font: Oswald, size: 8 }', '{ font: Oswald }'));
    expect(err.problems).toEqual([{ path: 'styles.body', message: 'style used by layers[0] needs both `font` and `size`' }]);
  });

  it('validates icon and badge layer choices', () => {
    const icon = errorOf(MINIMAL.replace('{ type: text, field: name, style: body,', '{ type: icon, field: kind, name: bolt,'));
    expect(icon.problems[0]).toEqual({ path: 'layers[0]', message: 'icon layer needs exactly one of `field` or `name`' });
    const badge = errorOf(MINIMAL.replace('{ type: text, field: name, style: body,', '{ type: badge, field: cost, style: body,'));
    expect(badge.problems[0]).toEqual({ path: 'layers[0]', message: 'badge layer needs exactly one of `icon` or `iconField`' });
  });

  it('rejects reserved and duplicate names', () => {
    const err = errorOf(`${MINIMAL}  - { id: a, type: text, field: id, style: body, box: [1, 1, 1, 1] }\n  - { id: a, type: image, src: x.svg, box: [1, 1, 1, 1] }\n`);
    const byPath = Object.fromEntries(err.problems.map((p) => [p.path, p.message]));
    expect(byPath['layers[1].field']).toMatch(/reserved/);
    expect(byPath['layers[2].id']).toMatch(/duplicate layer id "a"/);
  });

  it('reports YAML syntax errors with a line number', () => {
    const err = errorOf('layers:\n  - { type: text\n');
    expect(err.problems[0]!.path).toMatch(/^line \d+:\d+$/);
  });

  it('formats paths', () => {
    expect(formatPath(['layers', 3, 'box'])).toBe('layers[3].box');
    expect(formatPath(['styles', 'my style'])).toBe('styles["my style"]');
    expect(formatPath([])).toBe('');
  });
});

describe('loadTemplate', () => {
  const lib = (files: Record<string, string>) => new Library(Object.entries(files).map(([path, text]) => ({ path, origin: 'public' as const, text })));

  it('fills layer ids and resolves icons (local wins over global)', async () => {
    const t = await loadTemplate(
      lib({
        [FILE]: `${MINIMAL}  - { type: icon, name: bolt, box: [1, 1, 5, 5] }\n`,
        'icons/bolt.svg': '<svg viewBox="0 0 1 1"><path fill="#f00" d="M0 0h1v1z"/></svg>',
        'icons/eye.svg': '<svg viewBox="0 0 1 1"><script>alert(1)</script><path onclick="x()" d="M0 0"/></svg>',
        'templates/t/icons/bolt.svg': '<svg viewBox="0 0 2 2"><path d="M0 0"/></svg>',
      }),
      't',
    );
    expect(t.layers.map((l) => l.id)).toEqual(['text-0', 'icon-1']);
    expect(t.icons.get('bolt')!.svg).toContain('0 0 2 2');
    expect(t.icons.get('bolt')!.origin).toBe('public');
    expect(t.icons.get('eye')!.svg).not.toMatch(/script|onclick/);
  });

  it('collects missing files and icons in one error', async () => {
    const err = await loadTemplate(
      lib({ [FILE]: `${MINIMAL}  - { type: image, src: frame.svg, box: [0, 0, 1, 1] }\n  - { type: icon, name: nope, box: [0, 0, 1, 1] }\nreference: ref.png\n` }),
      't',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardForgeError);
    const problems = (err as CardForgeError).problems;
    expect(problems).toEqual([
      { path: 'layers[1].src', message: 'image not found: templates/t/frame.svg' },
      { path: 'layers[2]', message: 'unknown icon "nope"' },
      { path: 'reference', message: 'reference picture not found: templates/t/ref.png' },
    ]);
  });

  it('names known templates when one is missing', async () => {
    await expect(loadTemplate(lib({ [FILE]: MINIMAL }), 'x')).rejects.toThrow(/template "x" not found \(known: t\)/);
  });
});

describe('deck schema: styles', () => {
  const DECK = 'decks/d/deck.yaml';
  const CARDS = 'cards:\n  - { id: a }\n';
  const problems = (yaml: string) => {
    try {
      parseYamlWith(DECK, yaml, DeckSchema);
    } catch (e) {
      if (e instanceof CardForgeError) return e.problems;
      throw e;
    }
    return [];
  };

  it('accepts styles with or without a top-level template', () => {
    const d = parseYamlWith(
      DECK,
      `styles:\n  basic: { template: x-basic, label: Podstawowy }\n  neotokyo: { template: x-neotokyo }\ndefaultStyle: neotokyo\n${CARDS}`,
      DeckSchema,
    );
    expect(Object.keys(d.styles!)).toEqual(['basic', 'neotokyo']);
    expect(d.styles!.basic).toEqual({ template: 'x-basic', label: 'Podstawowy' });
    expect(d.template).toBeUndefined();
    expect(problems(`template: t\nstyles:\n  basic: { label: B }\n  anime: { template: x-anime }\n${CARDS}`)).toEqual([]);
  });

  it('keeps decks without styles unchanged', () => {
    const d = parseYamlWith(DECK, `template: t\n${CARDS}`, DeckSchema);
    expect(d.template).toBe('t');
    expect(d.styles).toBeUndefined();
    expect(d.defaultStyle).toBeUndefined();
  });

  it('reports missing templates, bad style ids and an unknown defaultStyle', () => {
    expect(problems(CARDS)).toEqual([{ path: 'template', message: 'a deck needs `template` (or `styles`)' }]);
    expect(problems(`styles:\n  basic: { label: B }\n${CARDS}`)).toEqual([
      { path: 'styles.basic.template', message: 'needs a template (or a top-level `template` as the fallback)' },
    ]);
    expect(problems(`template: t\nstyles: {}\n${CARDS}`)).toEqual([{ path: 'styles', message: 'needs at least one style' }]);
    expect(problems(`styles:\n  a: { template: t }\ndefaultStyle: b\n${CARDS}`)).toEqual([
      { path: 'defaultStyle', message: 'unknown style "b" (styles: a)' },
    ]);
    expect(problems(`template: t\ndefaultStyle: a\n${CARDS}`)).toEqual([{ path: 'defaultStyle', message: 'needs `styles`' }]);
    expect(problems(`styles:\n  1st: { template: t }\n${CARDS}`).map((p) => p.path)).toEqual(['styles["1st"]']);
    expect(problems(`styles:\n  a: { template: t, colour: red }\n${CARDS}`).map((p) => p.path)).toEqual(['styles.a']);
  });
});
