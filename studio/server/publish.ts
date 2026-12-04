/**
 * Publish: copies a studio deck with its studio templates and the assets it uses into the
 * gallery's runtime published library (CF_PUBLISHED_DIR), following docs/authoring.md
 * ("Publishing a deck"):
 *
 * - `decks/<id>/deck.yaml` and the deck files its cards refer to (art, image backs),
 * - `templates/<tid>/` of every front, style and back template that lives in the workspace,
 *   without `reference.*`, the file named by `reference:`, and with the `reference:` key
 *   removed from template.yaml,
 * - shared `icons/<name>.svg` from the workspace that the deck uses.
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
  for (const f of await workspace.list(['templates', 'decks', 'icons'])) {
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

export async function publishDeck(opts: PublishOptions): Promise<PublishResult> {
  const { workspace, publishedDir, repoRoot, deck: id } = opts;
  if (!ID_RE.test(id)) throw new StudioError(400, 'Niepoprawny identyfikator talii.');
  const { lib, studio } = await studioLibrary(workspace, repoRoot, publishedDir);
  const deckFile = `decks/${id}/deck.yaml`;
  if (lib.origin(deckFile) === 'public') throw new StudioError(409, `Talia „${id}” jest w repozytorium; opublikuj talię o innym identyfikatorze.`);
  if (!studio.has(deckFile)) throw new StudioError(404, `Nie ma talii „${id}” w studiu.`);

  // Validate every style and every back, exactly like the exporter does.
  let loaded;
  try {
    loaded = await loadDeckWithTemplate(lib, id);
  } catch (err) {
    throw new StudioError(422, 'Talia ma błędy; popraw je przed publikacją.', problemsOf(err));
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

  const copies = new Map<string, () => Promise<Buffer | string>>();
  const fromStudio = (path: string) => () => readFile(join(workspace.root, path));
  copies.set(deckFile, fromStudio(deckFile));

  // Deck files the cards refer to (art, image backs), in every style.
  for (const v of variants) {
    for (const card of v.cards) {
      const values = [...Object.values(card), v.backOf(card)].filter((x): x is string => typeof x === 'string' && x !== '');
      for (const value of values) {
        const path = joinPath(v.dir, v.assetPath(value));
        if (path.startsWith(`decks/${id}/`) && studio.has(path)) copies.set(path, fromStudio(path));
      }
    }
  }

  // Workspace templates, without the reference picture.
  const copiedTemplates: string[] = [];
  const iconsUsed = new Set<string>();
  for (const [tid, t] of templates) {
    for (const v of variants) {
      for (const card of v.cards) checkCard(t.layers, card, { varsBy: t.def.varsBy }).iconsUsed.forEach((n) => iconsUsed.add(n));
    }
    const file = `templates/${tid}/template.yaml`;
    if (lib.origin(file) === 'public' || !studio.has(file)) continue;
    copiedTemplates.push(tid);
    const ref = t.def.reference === undefined ? null : joinPath(t.dir, typeof t.def.reference === 'string' ? t.def.reference : t.def.reference.src);
    // A traced template draws the reference picture (a third-party card) as its frame: it stays private.
    const traced = t.def.layers.some((l) => {
      if (l.type !== 'image') return false;
      const src = joinPath(t.dir, l.src);
      return src === ref || /^reference\./i.test(src.slice(src.lastIndexOf('/') + 1));
    });
    if (traced) {
      throw new StudioError(409, `Szablon „${tid}” jest odrysowany ze zdjęcia karty (tryb trace), więc zostaje prywatny. Do publikacji poproś asystenta o przerysowanie ramki (tryb rebuild).`);
    }
    for (const path of studio) {
      if (!path.startsWith(`templates/${tid}/`)) continue;
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (path === ref || /^reference\./i.test(name)) continue;
      copies.set(path, path === file ? async () => stripReference(await workspace.readText(file)) : fromStudio(path));
    }
  }

  // Shared icons that exist only in the workspace (committed icons are in the build).
  for (const name of iconsUsed) {
    const path = `icons/${name}.svg`;
    if (studio.has(path) && lib.origin(path) !== 'public') copies.set(path, fromStudio(path));
  }

  // Replace the published deck and templates as a whole, so removed files disappear too.
  const read = new Map<string, Buffer | string>();
  for (const [path, load] of copies) read.set(path, await load());
  await rm(join(publishedDir, 'decks', id), { recursive: true, force: true });
  for (const tid of copiedTemplates) await rm(join(publishedDir, 'templates', tid), { recursive: true, force: true });
  for (const [path, data] of read) await writeAtomic(join(publishedDir, path), data);

  return { deck: id, templates: copiedTemplates.sort(), files: [...read.keys()].sort() };
}
