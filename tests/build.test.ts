/**
 * Build check: a production build must never contain the private library or a local copy
 * of the published library, even when CF_PRIVATE_DIR / CF_PUBLISHED_DIR point at one, and
 * must contain the embeddable module, the committed demo deck and every face of the font
 * registry.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { registryFaces } from '../src/node/fonts.ts';

const ROOT = join(import.meta.dirname, '..');
const MARKER = 'CF_PRIVATE_MARKER_7f3a9c';

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe('production build', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cf-build-'));
  const priv = join(tmp, 'private');
  const published = join(tmp, 'published');
  const outDir = join(tmp, 'dist');
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('excludes the private and published libraries from dist', async () => {
    const write = (path: string, text: string, base = priv) => {
      mkdirSync(join(base, path, '..'), { recursive: true });
      writeFileSync(join(base, path), text);
    };
    write('decks/secret-pub/deck.yaml', `name: ${MARKER}\ntemplate: demo-equipment\ncards:\n  - { id: a, name: ${MARKER}, text: x }\n`, published);
    write('decks/secret-deck/deck.yaml', `name: ${MARKER}\ntemplate: demo-equipment\ncards:\n  - { id: a, name: ${MARKER}, text: x }\n`);
    write('decks/secret-deck/art/secret-art.svg', `<svg xmlns="http://www.w3.org/2000/svg"><title>${MARKER}</title></svg>`);
    write('icons/secret-icon.svg', `<svg xmlns="http://www.w3.org/2000/svg"><title>${MARKER}</title></svg>`);
    write('templates/secret-template/template.yaml', `name: ${MARKER}\nlayers: []\n`);

    const saved = process.env.CF_PRIVATE_DIR;
    const savedPublished = process.env.CF_PUBLISHED_DIR;
    process.env.CF_PRIVATE_DIR = priv;
    process.env.CF_PUBLISHED_DIR = published;
    try {
      await build({
        root: ROOT,
        configFile: join(ROOT, 'vite.config.ts'),
        logLevel: 'silent',
        build: { outDir, emptyOutDir: true },
      });
    } finally {
      if (saved === undefined) delete process.env.CF_PRIVATE_DIR;
      else process.env.CF_PRIVATE_DIR = saved;
      if (savedPublished === undefined) delete process.env.CF_PUBLISHED_DIR;
      else process.env.CF_PUBLISHED_DIR = savedPublished;
    }

    const files = walk(outDir);
    const names = files.map((f) => relative(outDir, f));
    // The default build is the embeddable module (there is no gallery page any more).
    expect(names.map((n) => n.split(sep).join('/'))).toContain('embed/card-forge.js');
    expect(names).not.toContain('index.html');
    expect(names.filter((n) => /secret/.test(n))).toEqual([]);
    // Every registry face ships (published templates may use faces no committed template declares).
    for (const face of registryFaces(ROOT)) {
      const stem = basename(face.file, '.woff2');
      expect(names.some((n) => basename(n).startsWith(`${stem}-`) && n.endsWith('.woff2')), stem).toBe(true);
    }

    let demoFound = false;
    for (const f of files) {
      const text = readFileSync(f, 'latin1');
      expect(text.includes(MARKER), `${relative(outDir, f)} contains private content`).toBe(false);
      expect(text.includes('secret-deck'), `${relative(outDir, f)} references a private deck`).toBe(false);
      if (text.includes('Kabel zasilający') || text.includes('Kabel zasilaj')) demoFound = true;
    }
    expect(demoFound).toBe(true);
  }, 120_000);
});
