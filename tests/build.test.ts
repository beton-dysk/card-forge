/**
 * Build check: a production build must never contain the private library, even when
 * CF_PRIVATE_DIR points at one, and must contain the committed demo deck.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'vite';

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
  const outDir = join(tmp, 'dist');
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('excludes the private library from dist', async () => {
    const write = (path: string, text: string) => {
      mkdirSync(join(priv, path, '..'), { recursive: true });
      writeFileSync(join(priv, path), text);
    };
    write('decks/secret-deck/deck.yaml', `name: ${MARKER}\ntemplate: demo-equipment\ncards:\n  - { id: a, name: ${MARKER}, text: x }\n`);
    write('decks/secret-deck/art/secret-art.svg', `<svg xmlns="http://www.w3.org/2000/svg"><title>${MARKER}</title></svg>`);
    write('icons/secret-icon.svg', `<svg xmlns="http://www.w3.org/2000/svg"><title>${MARKER}</title></svg>`);
    write('templates/secret-template/template.yaml', `name: ${MARKER}\nlayers: []\n`);

    const saved = process.env.CF_PRIVATE_DIR;
    process.env.CF_PRIVATE_DIR = priv;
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
    }

    const files = walk(outDir);
    const names = files.map((f) => relative(outDir, f));
    expect(names).toContain('index.html');
    expect(names.filter((n) => /secret/.test(n))).toEqual([]);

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
