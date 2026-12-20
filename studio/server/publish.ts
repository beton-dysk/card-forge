/**
 * Publish: copies a studio deck with its studio templates and the assets it uses into the
 * gallery's runtime published library (CF_PUBLISHED_DIR), following docs/authoring.md
 * ("Publishing a deck"):
 *
 * - `decks/<id>/deck.yaml` and the deck files its cards refer to (art, image backs),
 * - `templates/<tid>/` of every front, style and back template that lives in the workspace,
 *   without `reference.*`, the file named by `reference:`, and with the `reference:` key
 *   removed from template.yaml,
 * - the workspace templates those templates take assets from (`/templates/<x>/...`, e.g. the
 *   design of a card type), the same way,
 * - shared `icons/<name>.svg` from the workspace that the deck uses.
 *
 * collectDeck and writePublication let a game publish all its decks in one publication.
 *
 * A traced template (an image layer draws the reference picture, i.e. a third-party card) is
 * refused: it stays private. uploads/ is never read. Templates from the repository or the published library are not
 * copied (the gallery already has them). The deck is validated first (every style, backs):
 * a deck with problems is not published.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { CardForgeError } from '../../src/errors.ts';
import { checkCard } from '../../src/fields.ts';
import { joinPath, Library, type FontFaceSource, type LibraryFile } from '../../src/library.ts';
import { loadDeckWithTemplate, loadBackTemplates, loadTemplate, withStyle, type LoadedTemplate } from '../../src/loader.ts';
import { registryFaces } from '../../src/node/fonts.ts';
import { scanLibrary } from '../../src/node/library.ts';
import { StudioError } from './paths.ts';
import type { Workspace } from './workspace.ts';

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export interface PublishOptions {
  workspace: Workspace;
  /** The published library folder (written). */
  publishedDir: string;
  /** Repository root (committed library, font registry). */
  repoRoot: string;
  deck: string;
}

export interface PublishResult {
  deck: string;
  /** Templates copied from the workspace. */
  templates: string[];
  /** Published paths written, relative to the published folder. */
  files: string[];
}

/**
 * The merged library the gallery would see plus the workspace: committed files (public)
 * win, then the workspace, then what is already published. Only workspace files listed by
 * Workspace.list are used (no symlinks, no hidden files, never uploads/).
 */
export async function studioLibrary(workspace: Workspace, repoRoot: string, publishedDir: string | null): Promise<{ lib: Library; studio: Set<string> }> {
  const toFile = (path: string, file: string, origin: LibraryFile['origin']): LibraryFile => ({
    path,
    origin,
    url: `file://${file}`,
    text: /\.(ya?ml|svg|txt|md)$/i.test(path) ? () => readFile(file, 'utf8') : undefined,
  });
  let faces: FontFaceSource[] = [];
  try {
    faces = registryFaces(repoRoot).map((f) => ({ family: f.family, weight: f.weight, style: f.style, url: `file://${f.file}`, source: f.package }));
  } catch {
    // Without node_modules the font check is skipped (the browser still checks it).
  }
  const lib = new Library(
    scanLibrary(repoRoot, 'public').map((f) => toFile(f.path, f.file, 'public')),
    faces,
  );
  if (publishedDir) lib.add(scanLibrary(publishedDir, 'published').map((f) => toFile(f.path, f.file, 'published')));
  const studio = new Set<string>();
  for (const f of await workspace.list(['templates', 'decks', 'icons', 'games'])) {
    studio.add(f.path);
    lib.add([toFile(f.path, join(workspace.root, f.path), 'published')]);
  }
  return { lib, studio };
}

function problemsOf(err: unknown): string[] {
  if (err instanceof CardForgeError) return err.problems.map((p) => `${err.file}: ${p.path ? `${p.path}: ` : ''}${p.message}`);
  return [err instanceof Error ? err.message : String(err)];
}

/** Removes `reference:` from template.yaml text, keeping comments and formatting. */
export function stripReference(text: string): string {
  const doc = parseDocument(text);
  doc.delete('reference');
  return doc.toString();
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.publish-${process.pid}-${Date.now()}`);
  await writeFile(tmp, data);
  await rename(tmp, file);
}

/** What one publication writes: files (published path -> loader) and the directories it replaces as a whole. */
export interface Publication {
  copies: Map<string, () => Promise<Buffer | string>>;
  /** Published directories removed before writing (decks/<id>, templates/<id>), so removed files disappear too. */
  replace: Set<string>;
  /** Workspace templates copied. */
  templates: Set<string>;
}

export const emptyPublication = (): Publication => ({ copies: new Map(), replace: new Set(), templates: new Set() });

/** The paths of a template that point into another template's directory (`/templates/<x>/...`). */
function linkedTemplates(t: LoadedTemplate): Set<string> {
  const paths: string[] = [];
  for (const l of t.def.layers) {
    if (l.type !== 'image') continue;
    paths.push(l.src, ...l.zones.map((z) => z.mask));
  }
  for (const f of t.def.fonts) if (f.src) paths.push(f.src);
  const out = new Set<string>();
  for (const p of paths) {
    const m = /^templates\/([^/]+)\//.exec(joinPath(t.dir, p));
    if (m && m[1] !== t.id) out.add(m[1]!);
  }
  return out;
}

/**
 * Adds a workspace template's files (without the reference picture) to a publication.
 * Refuses a traced template (it draws the reference picture, a third-party card).
 */
function collectTemplateDir(
  pub: Publication,
  ctx: { workspace: Workspace; studio: Set<string> },
  tid: string,
  def: { reference?: LoadedTemplate['def']['reference']; layers: LoadedTemplate['def']['layers'] },
  dir = `templates/${tid}`,
): void {
  const file = `${dir}/template.yaml`;
  const ref = def.reference === undefined ? null : joinPath(dir, typeof def.reference === 'string' ? def.reference : def.reference.src);
  const traced = def.layers.some((l) => {
    if (l.type !== 'image') return false;
    const src = joinPath(dir, l.src);
    return src === ref || /^reference\./i.test(src.slice(src.lastIndexOf('/') + 1));
  });
  if (traced) {
    throw new StudioError(409, `Szablon „${tid}” jest odrysowany ze zdjęcia karty (tryb trace), więc zostaje prywatny. Do publikacji poproś asystenta o przerysowanie ramki (tryb rebuild).`);
  }
  pub.templates.add(tid);
  pub.replace.add(dir);
  for (const path of ctx.studio) {
    if (!path.startsWith(`${dir}/`)) continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (path === ref || /^reference\./i.test(name)) continue;
    pub.copies.set(path, path === file ? async () => stripReference(await ctx.workspace.readText(file)) : () => readFile(join(ctx.workspace.root, path)));
  }
}

/**
 * Collects a studio deck for publishing (validated like the exporter, in every style and with
 * backs): the deck, the deck files its cards use, its workspace templates (and the templates
 * their assets live in, e.g. the design of a card type), and shared workspace icons.
 *
 * `deckText`: deck.yaml to publish instead of the workspace file (e.g. without the workshop's
 * cards); it is what gets validated and written, and only its cards' files are copied.
 */
export async function collectDeck(
  pub: Publication,
  ctx: { workspace: Workspace; lib: Library; studio: Set<string> },
  id: string,
  opts: { deckText?: string } = {},
): Promise<void> {
  const { workspace, studio } = ctx;
  let lib = ctx.lib;
  if (!ID_RE.test(id)) throw new StudioError(400, 'Niepoprawny identyfikator talii.');
  const deckFile = `decks/${id}/deck.yaml`;
  if (lib.origin(deckFile) === 'public') throw new StudioError(409, `Talia „${id}” jest w repozytorium; opublikuj talię o innym identyfikatorze.`);
  if (!studio.has(deckFile)) throw new StudioError(404, `Nie ma talii „${id}” w studiu.`);
  if (opts.deckText !== undefined) {
    // The same library with the given deck.yaml (private origin wins over the workspace copy).
    lib = new Library(lib.paths().map((p) => lib.file(p)!), lib.fontFaces);
    lib.add([{ path: deckFile, origin: 'private', text: opts.deckText }]);
  }

  // Validate every style and every back, exactly like the exporter does.
  let loaded;
  try {
    loaded = await loadDeckWithTemplate(lib, id);
  } catch (err) {
    throw new StudioError(422, `Talia „${id}” ma błędy; popraw je przed publikacją.`, problemsOf(err));
  }
  const { deck } = loaded;
  const variants = deck.styles.length ? deck.styles.map((s) => withStyle(lib, deck, s.id)) : [deck];
  const templates = new Map<string, LoadedTemplate>();
  try {
    for (const v of variants) if (!templates.has(v.template)) templates.set(v.template, await loadTemplate(lib, v.template));
    for (const [tid, t] of await loadBackTemplates(lib, deck)) templates.set(tid, t);
  } catch (err) {
    throw new StudioError(422, 'Szablon talii ma błędy.', problemsOf(err));
  }

  const fromStudio = (path: string) => () => readFile(join(workspace.root, path));
  const deckText = opts.deckText;
  pub.copies.set(deckFile, deckText === undefined ? fromStudio(deckFile) : async () => deckText);
  pub.replace.add(`decks/${id}`);

  // Deck files the cards refer to (art, image backs), in every style.
  for (const v of variants) {
    for (const card of v.cards) {
      const values = [...Object.values(card), v.backOf(card)].filter((x): x is string => typeof x === 'string' && x !== '');
      for (const value of values) {
        const path = joinPath(v.dir, v.assetPath(value));
        if (!path.startsWith(`decks/${id}/`) || !studio.has(path)) continue;
        // Captured track generator graphics are third-party art: they never leave the studio.
        if (/\.svg$/i.test(path) && (await readFile(join(workspace.root, path), 'utf8')).includes('class="track-img"')) {
          throw new StudioError(409, `Talia „${id}” ma grafiki z generatora torów (cudze materiały), więc zostaje w studiu.`);
        }
        pub.copies.set(path, fromStudio(path));
      }
    }
  }

  // Workspace templates, without the reference picture; then the templates they take assets from.
  const iconsUsed = new Set<string>();
  const linked = new Set<string>();
  for (const [tid, t] of templates) {
    for (const v of variants) {
      for (const card of v.cards) checkCard(t.layers, card, { varsBy: t.def.varsBy, structured: t.def.structured }).iconsUsed.forEach((n) => iconsUsed.add(n));
    }
    const file = `templates/${tid}/template.yaml`;
    if (lib.origin(file) === 'public' || !studio.has(file)) continue;
    collectTemplateDir(pub, ctx, tid, t.def);
    linkedTemplates(t).forEach((x) => linked.add(x));
  }
  for (const tid of linked) {
    const file = `templates/${tid}/template.yaml`;
    if (pub.templates.has(tid) || lib.origin(file) === 'public' || !studio.has(file)) continue;
    let t: LoadedTemplate;
    try {
      t = await loadTemplate(lib, tid);
    } catch (err) {
      throw new StudioError(422, `Wygląd „${tid}” ma błędy.`, problemsOf(err));
    }
    collectTemplateDir(pub, ctx, tid, t.def);
  }

  // Shared icons that exist only in the workspace (committed icons are in the build).
  for (const name of iconsUsed) {
    const path = `icons/${name}.svg`;
    if (studio.has(path) && lib.origin(path) !== 'public') pub.copies.set(path, fromStudio(path));
  }
}

/** Reads everything first, then replaces the published directories and writes the files. */
export async function writePublication(publishedDir: string, pub: Publication): Promise<string[]> {
  const read = new Map<string, Buffer | string>();
  for (const [path, load] of pub.copies) read.set(path, await load());
  for (const dir of pub.replace) await rm(join(publishedDir, dir), { recursive: true, force: true });
  for (const [path, data] of read) await writeAtomic(join(publishedDir, path), data);
  return [...read.keys()].sort();
}

export async function publishDeck(opts: PublishOptions): Promise<PublishResult> {
  const { workspace, publishedDir, repoRoot, deck: id } = opts;
  if (!ID_RE.test(id)) throw new StudioError(400, 'Niepoprawny identyfikator talii.');
  const { lib, studio } = await studioLibrary(workspace, repoRoot, publishedDir);
  const pub = emptyPublication();
  await collectDeck(pub, { workspace, lib, studio }, id);
  const files = await writePublication(publishedDir, pub);
  return { deck: id, templates: [...pub.templates].sort(), files };
}
