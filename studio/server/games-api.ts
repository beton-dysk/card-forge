/**
 * Games API under /studio/api (session and the X-CF-Studio header are required by app.ts).
 * See docs/studio.md, "Games and card types".
 *
 * | Route | What it does |
 * |---|---|
 * | GET    /games | games with their types and card counts |
 * | POST   /games | {id?, game \| text} -> creates games/<id>/game.yaml, compiles the types |
 * | GET    /games/:game | the game, game.yaml text, problems, state of each type |
 * | PUT    /games/:game | {game \| text, renames?, confirmRemove?} -> validates, migrates cards, compiles |
 * | DELETE /games/:game | deletes the game, its derived templates and decks (undo brings them back) |
 * | POST   /games/:game/compile | {types?} -> rebuilds derived templates, creates missing decks |
 * | POST   /games/:game/starter | installs or completes the game's starter set (bomba, tor-lotu; the latter creates the game) |
 * | POST   /games/:game/publish | publishes every type's deck without the workshop (drafts); refused for private games, traced designs |
 * | GET    /games/:game/types/:type/cards | the type's cards with problems per card |
 * | POST   /games/:game/types/:type/cards | {id?, values, count?, after?, set?} -> adds a card (set: base, expansion:<id>, draft; default the type's) |
 * | PUT    /games/:game/types/:type/cards/:card | {values, id?, count?, set?} -> changes a card (null removes a value; set null: the type's set) |
 * | DELETE /games/:game/types/:type/cards/:card | deletes a card |
 * | POST   /games/:game/types/:type/cards/:card/duplicate | copies a card |
 * | GET    /games/:game/types/:type/export | where to see and export the type's cards |
 * | POST   /games/:game/types/:type/preview | {style?, bind?, values?} -> the type compiled in memory (nothing written): template, flattened card, bindings with boxes |
 * | GET    /games/:game/bundle?sets=base,expansion:x | the game bundle (`card-forge-game/1`; no `sets`: every set) |
 * | GET    /games/:game/schema?sets=… | the JSON Schema (draft 2020-12) of the game's bundle |
 * | POST   /games/import | {bundle, apply?, id?} -> checks a bundle and returns what it changes; `apply: true` writes it (one „Cofnij” undoes it) |
 * | GET    /designs | designs (templates that are not derived) with their slots, zones and vars |
 */
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Games } from './games.ts';
import { StudioError } from './paths.ts';

const noStore = { 'Cache-Control': 'no-store' };

async function body(c: Context): Promise<Record<string, unknown>> {
  const b = (await c.req.json().catch(() => null)) as unknown;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw new StudioError(400, 'Niepoprawne dane żądania.');
  return b as Record<string, unknown>;
}

export function gameRoutes(api: Hono, games: Games): void {
  const tooLarge = (c: Context) => c.json({ error: 'Za duże żądanie.' }, 413);
  const gameBody = bodyLimit({ maxSize: 512 * 1024, onError: tooLarge });
  const cardBody = bodyLimit({ maxSize: 128 * 1024, onError: tooLarge });
  const json = (c: Context, data: unknown, status: 200 | 201 = 200) => c.json(data, status, noStore);

  api.get('/designs', async (c) => json(c, { designs: await games.designs() }));

  api.get('/games', async (c) => json(c, { games: await games.list() }));

  api.post('/games', gameBody, async (c) => {
    const b = await body(c);
    const id = b.id === undefined || b.id === null || b.id === '' ? undefined : String(b.id);
    return json(c, await games.create({ id, game: b.game, text: typeof b.text === 'string' ? b.text : undefined }), 201);
  });

  api.get('/games/:game', async (c) => json(c, await games.get(c.req.param('game'))));

  api.put('/games/:game', gameBody, async (c) => {
    const b = await body(c);
    const renames = b.renames === undefined ? undefined : renamesOf(b.renames);
    return json(c, await games.update(c.req.param('game'), { game: b.game, text: typeof b.text === 'string' ? b.text : undefined, renames, confirmRemove: b.confirmRemove === true }));
  });

  api.delete('/games/:game', async (c) => json(c, await games.remove(c.req.param('game'))));

  api.post('/games/:game/compile', cardBody, async (c) => {
    const b = await body(c).catch(() => ({}) as Record<string, unknown>);
    const only = Array.isArray(b.types) ? b.types.filter((t): t is string => typeof t === 'string') : undefined;
    return json(c, { types: await games.compile(c.req.param('game'), only) });
  });

  api.post('/games/:game/publish', async (c) => json(c, await games.publish(c.req.param('game'))));
  api.post('/games/bomba/sample-mission', async (c) => json(c, await games.installStarter('bomba')));
  api.post('/games/:game/starter', async (c) => json(c, await games.installStarter(c.req.param('game'))));

  api.get('/games/:game/types/:type/cards', async (c) => json(c, await games.cards(c.req.param('game'), c.req.param('type'))));

  api.post('/games/:game/types/:type/cards', cardBody, async (c) => {
    const b = await body(c);
    return json(c, await games.addCard(c.req.param('game'), c.req.param('type'), { id: b.id, values: b.values, count: b.count, after: b.after, set: b.set }), 201);
  });

  api.put('/games/:game/types/:type/cards/:card', cardBody, async (c) => {
    const b = await body(c);
    return json(c, await games.updateCard(c.req.param('game'), c.req.param('type'), c.req.param('card'), { id: b.id, values: b.values, count: b.count, set: b.set }));
  });

  api.delete('/games/:game/types/:type/cards/:card', async (c) => json(c, await games.deleteCard(c.req.param('game'), c.req.param('type'), c.req.param('card'))));

  api.post('/games/:game/types/:type/cards/:card/duplicate', async (c) =>
    json(c, await games.duplicateCard(c.req.param('game'), c.req.param('type'), c.req.param('card')), 201),
  );

  const bundleBody = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: tooLarge });
  const file = (c: Context, text: string, name: string) =>
    c.body(text, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, ...noStore });

  // Game bundles (docs/studio.md, "Game bundle").
  api.post('/games/import', bundleBody, async (c) => {
    const b = await body(c);
    if (b.bundle === undefined) throw new StudioError(400, 'Podaj pakiet gry (bundle).');
    const id = typeof b.id === 'string' && b.id !== '' ? b.id : undefined;
    return json(c, await games.importBundle(b.bundle, { apply: b.apply === true, id }));
  });

  api.get('/games/:game/bundle', async (c) => {
    const game = c.req.param('game');
    return file(c, (await games.bundle(game, c.req.query('sets'))).text, `${game}.bundle.json`);
  });

  api.get('/games/:game/schema', async (c) => {
    const game = c.req.param('game');
    return file(c, await games.schema(game, c.req.query('sets')), `${game}.schema.json`);
  });

  api.post('/games/:game/types/:type/preview', cardBody, async (c) => {
    const b = await body(c);
    return json(c, await games.preview(c.req.param('game'), c.req.param('type'), { style: b.style, bind: b.bind, values: b.values }));
  });

  api.get('/games/:game/types/:type/export', async (c) => json(c, await games.exportLinks(c.req.param('game'), c.req.param('type'))));
}

function renamesOf(v: unknown): Record<string, Record<string, string>> {
  const bad = () => new StudioError(400, 'renames: podaj {typ: {stare pole: nowe pole}}.');
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw bad();
  const out: Record<string, Record<string, string>> = {};
  for (const [type, map] of Object.entries(v)) {
    if (map === null || typeof map !== 'object' || Array.isArray(map)) throw bad();
    out[type] = {};
    for (const [from, to] of Object.entries(map)) {
      if (typeof to !== 'string') throw bad();
      out[type][from] = to;
    }
  }
  return out;
}
