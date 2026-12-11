/**
 * Rendering helpers of the game workspace: card elements, designs (template + parsed YAML for
 * compileType) and the live preview of a card type that is not saved yet (compiled in the
 * browser with the server's own pure compiler, studio/server/game-compile.ts).
 */
import { parse, stringify } from 'yaml';
import { templateFields } from '../../src/fields.ts';
import { Library, type LibraryFile } from '../../src/library.ts';
import { loadDeck, loadTemplate, withStyle, type LoadedDeck, type LoadedTemplate } from '../../src/loader.ts';
import { type CardData } from '../../src/schema.ts';
import { typeAssetId, typeStyleAssetId, type Binding, type GameDef, type GameType } from '../../src/game-schema.ts';
import type { CfCardElement } from '../../src/element.ts';
import type { RenderMode } from '../../src/units.ts';
import { compileType, GENERATED_MARK, type DesignLike } from '../server/game-compile.ts';
import { sampleCard } from './deck-doc.ts';
import { h } from './dom.ts';
import type { StudioLibrary } from './library.ts';

export interface Design extends DesignLike {
  loaded: LoadedTemplate;
}

/** A design (template) with its parsed YAML, as compileType needs it. */
export async function loadDesign(lib: Library, id: string): Promise<Design> {
  const loaded = await loadTemplate(lib, id);
  const raw = parse(await lib.text(`templates/${id}/template.yaml`)) as Record<string, unknown>;
  return { id, raw, loaded };
}

/** Card data as <cf-card> wants it, from a card's values. */
export function cardData(values: Record<string, unknown>, id = 'karta'): CardData {
  const vars = values.vars && typeof values.vars === 'object' ? (values.vars as Record<string, string>) : {};
  const count = typeof values.count === 'number' ? values.count : 1;
  return { ...values, id: typeof values.id === 'string' ? values.id : id, count, vars } as CardData;
}

export function cardElement(template: LoadedTemplate, card: CardData, mode: RenderMode = 'trim', resolveAsset?: (path: string) => string): CfCardElement {
  const el = document.createElement('cf-card');
  el.lang = 'pl';
  el.mode = mode;
  el.template = template;
  el.card = card;
  if (resolveAsset) el.resolveAsset = resolveAsset;
  return el;
}

/** A design thumbnail: the design with a sample card (its own fields filled in). */
export function designCard(design: LoadedTemplate, mode: RenderMode = 'trim'): CfCardElement {
  const card = sampleCard(templateFields(design.layers, design.def.varsBy), [...design.icons.keys()].sort(), design.def.varsBy, 'wzor');
  return cardElement(design, cardData(card, 'wzor'), mode);
}

/** A placeholder box of card proportions while a card loads or when it cannot be shown. */
export function cardPlaceholder(text: string): HTMLElement {
  return h('div', { class: 'card-placeholder' }, text);
}

/**
 * The derived template of a card type built in the browser (not saved), with `bind` (default:
 * the bindings of its first style with a design): a copy of the
 * library with the compiled template.yaml and the design's icons in the type's directory,
 * exactly as the server writes them.
 */
export async function compileInBrowser(
  lib: Library,
  gameId: string,
  game: GameDef,
  type: GameType,
  design: Design,
  bind?: Record<string, Binding>,
): Promise<{ template: LoadedTemplate; warnings: string[]; dropped: string[] }> {
  const compiled = compileType(gameId, game, type, design, undefined, bind);
  const assetId = typeAssetId(gameId, type.id);
  const dir = `templates/${assetId}`;
  const files: LibraryFile[] = lib.paths().filter((p) => !p.startsWith(`${dir}/`)).map((p) => lib.file(p)!);
  const tmp = new Library(files, lib.fontFaces);
  const extra: LibraryFile[] = [{ path: `${dir}/template.yaml`, origin: 'private', text: `${GENERATED_MARK}\n${stringify(compiled.template)}` }];
  const from = `templates/${design.id}/icons/`;
  for (const p of lib.paths(from)) {
    const rel = p.slice(from.length);
    if (rel.includes('/')) continue;
    extra.push({ ...lib.file(p)!, path: `${dir}/icons/${rel}`, origin: 'private' });
  }
  tmp.add(extra);
  const template = await loadTemplate(tmp, assetId);
  return { template, warnings: compiled.warnings, dropped: compiled.dropped };
}

/**
 * The derived template of a saved type in a style and its deck in that style (art paths with
 * `{style}` resolve to the style's art). Template null: no look built in the style yet; deck
 * null: no cards yet. Without `style`, the deck's default style.
 */
export async function loadTypeAssets(lib: StudioLibrary, gameId: string, typeId: string, style?: string): Promise<{ template: LoadedTemplate | null; deck: LoadedDeck | null }> {
  const id = typeAssetId(gameId, typeId);
  let template: LoadedTemplate | null = null;
  let deck: LoadedDeck | null = null;
  try {
    if (lib.library.has(`decks/${id}/deck.yaml`)) {
      deck = await loadDeck(lib.library, id);
      if (style !== undefined && deck.styles.some((s) => s.id === style)) deck = withStyle(lib.library, deck, style);
    }
  } catch {
    deck = null;
  }
  const tid = style !== undefined ? typeStyleAssetId(gameId, typeId, style) : (deck?.template ?? null);
  try {
    if (tid && lib.library.has(`templates/${tid}/template.yaml`)) template = await loadTemplate(lib.library, tid);
  } catch {
    template = null;
  }
  return { template, deck };
}

/** The first card of a saved type in a style, rendered (or a placeholder saying why there is none). */
export async function typePreview(lib: StudioLibrary, gameId: string, typeId: string, style?: string): Promise<HTMLElement> {
  const { template, deck } = await loadTypeAssets(lib, gameId, typeId, style);
  if (!template) return cardPlaceholder('Brak wyglądu');
  if (!deck?.cards.length) return cardPlaceholder('Brak kart');
  return cardElement(template, deck.cards[0]!, 'trim', deck.resolveAsset);
}

/**
 * Icons of a game's elements in a style (the icons of their built templates, the first one
 * with a name wins): the icon pickers of the game page (dictionaries, effect texts).
 */
export async function gameIcons(lib: StudioLibrary, gameId: string, typeIds: readonly string[], style?: string): Promise<Map<string, { svg: string }>> {
  const out = new Map<string, { svg: string }>();
  const loaded = await Promise.all(typeIds.map((id) => loadTypeAssets(lib, gameId, id, style).catch(() => ({ template: null }))));
  for (const { template } of loaded) for (const [name, icon] of template?.icons ?? []) if (!out.has(name)) out.set(name, icon);
  return out;
}
