/**
 * studio-snap / openDraftSnapper with a real render session (Chromium): a draft template in a
 * plain directory renders in debug mode, and a second snap sees the files as edited since
 * (the page reloads the served library). Run in the Playwright image:
 * `scripts/export-docker.sh test:e2e -- tests/e2e/studio-snap.spec.ts`.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openDraftSnapper } from '../../studio/agent/snap.ts';

const ROOT = resolve(import.meta.dirname, '../..');

test('renders a draft template in debug mode and sees later edits', async () => {
  test.setTimeout(180_000);
  const dir = mkdtempSync(join(tmpdir(), 'cf-snap-e2e-'));
  try {
    // A copy of the demo template under a new id, and a one-card sample deck.
    cpSync(join(ROOT, 'templates/demo-equipment'), join(dir, 'templates/draft-e2e'), { recursive: true });
    const yamlFile = join(dir, 'templates/draft-e2e/template.yaml');
    mkdirSync(join(dir, 'decks/draft-e2e-sample'), { recursive: true });
    writeFileSync(
      join(dir, 'decks/draft-e2e-sample/deck.yaml'),
      'template: draft-e2e\nlang: pl\ncards:\n  - { id: probka, name: Próbka, type: Test, kind: gear, text: "Krótki tekst." }\n',
    );
    const snapper = await openDraftSnapper(dir);
    try {
      const first = await snapper.snap({ deck: 'draft-e2e-sample', mode: 'debug', width: 300 });
      expect(first.cards).toEqual(['probka']);
      expect(first.fileName).toBe('probka-debug.png');
      expect(first.problems).toEqual([]);
      expect(first.png.subarray(1, 4).toString()).toBe('PNG');

      // Shrink the rules box until the text cannot fit: the next snap must report it.
      const yaml = readFileSync(yamlFile, 'utf8').replace('box: [7, 56.2, 49, 17.4]', 'box: [7, 56.2, 4, 1]').replace('fit: { mode: shrink, min: 5 }\n  - id: flavor', 'fit: { mode: none }\n  - id: flavor');
      writeFileSync(yamlFile, yaml);
      const second = await snapper.snap({ deck: 'draft-e2e-sample', mode: 'debug', width: 300 });
      expect(second.problems.join('\n')).toMatch(/rules/);
    } finally {
      await snapper.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
