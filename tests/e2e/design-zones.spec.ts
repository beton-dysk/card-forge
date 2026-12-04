/**
 * A design made by the design pipeline's local stages (zones + template-build), rendered in
 * Chromium with openDraftSnapper: the zone cut from a red band shows the original red on the
 * card as read, and the sample card with other zone colours (card `vars`) shows it blue.
 * Run in the Playwright image: `scripts/export-docker.sh test:e2e -- tests/e2e/design-zones.spec.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { stringify } from 'yaml';
import { openDraftSnapper } from '../../studio/agent/snap.ts';
import { fakeCardRead, parseCardRead } from '../../studio/server/pipeline/stages/card-read.ts';
import { buildSampleDeck, buildTemplate, RECOLOUR_CARD } from '../../studio/server/pipeline/stages/template-build.ts';
import { buildZones } from '../../studio/server/pipeline/stages/zones.ts';

const svg = (band: string) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="630" height="880"><rect width="630" height="880" fill="#e8dcc0"/><rect y="350" width="630" height="180" fill="${band}"/></svg>`);

test('a generated design keeps its colour and recolours its zone', async () => {
  test.setTimeout(180_000);
  const dir = mkdtempSync(join(tmpdir(), 'cf-design-e2e-'));
  try {
    const tdir = join(dir, 'templates/projekt');
    mkdirSync(join(tdir, 'zones'), { recursive: true });
    mkdirSync(join(dir, 'decks/projekt-sample'), { recursive: true });
    // The photo has a red band; the redrawn frame has it in neutral grey.
    const photo = await sharp(svg('#c62828')).png().toBuffer();
    const frame = await sharp(svg('#d0d0d0')).png().toBuffer();
    const built = await buildZones(frame, photo, [{ name: 'accent', color: '#c62828', description: 'the band' }]);
    expect(built.zones.map((z) => z.source)).toEqual(['frame-grey']);
    writeFileSync(join(tdir, 'frame.png'), built.frame);
    writeFileSync(join(tdir, 'zones/accent.png'), built.masks.get('accent')!);

    const read = parseCardRead(fakeCardRead({ maxIcons: 0 }));
    const size = { width: 63, height: 88 };
    writeFileSync(join(tdir, 'template.yaml'), stringify(buildTemplate(read, { size, name: 'Projekt', frame: 'frame.png', icons: [], zones: built.zones })));
    writeFileSync(join(dir, 'decks/projekt-sample/deck.yaml'), stringify(buildSampleDeck(read, { template: 'projekt', deck: 'projekt-sample' }, 'Projekt', [], built.zones)));

    const snapper = await openDraftSnapper(dir);
    try {
      // A point in the band left of the art window: x 2 %, y 50 % of the card.
      const colourAt = async (card: string) => {
        const shot = await snapper.snap({ deck: 'projekt-sample', card, mode: 'trim', width: 315 });
        const { data, info } = await sharp(shot.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const i = (Math.round(info.height * 0.5) * info.width + Math.round(info.width * 0.02)) * 3;
        return [data[i]!, data[i + 1]!, data[i + 2]!] as const;
      };
      const [r1, g1, b1] = await colourAt('wzor');
      // multiply over the neutral frame (white at the zone's median): the original red.
      expect(Math.abs(r1 - 0xc6)).toBeLessThan(20);
      expect(g1).toBeLessThan(70);
      expect(b1).toBeLessThan(70);
      const [r2, , b2] = await colourAt(RECOLOUR_CARD);
      expect(b2).toBeGreaterThan(150);
      expect(r2).toBeLessThan(80);
      // Outside the zone the frame is unchanged parchment on both cards.
      const shot = await snapper.snap({ deck: 'projekt-sample', card: RECOLOUR_CARD, mode: 'trim', width: 315 });
      const { data, info } = await sharp(shot.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const i = (Math.round(info.height * 0.3) * info.width + Math.round(info.width * 0.02)) * 3;
      expect(Math.abs(data[i]! - 0xe8)).toBeLessThan(12);
    } finally {
      await snapper.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
