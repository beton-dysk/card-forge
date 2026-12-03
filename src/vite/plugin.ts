/**
 * Vite plugin providing `virtual:cf-library`: every library file (templates/, decks/, icons/,
 * fonts/) as raw text and/or asset URL, plus every face of the font registry
 * (fonts/fonts.yaml), so templates of the runtime published library can use any registry
 * font, not only the ones the bundled templates declare.
 *
 * The private library (CF_PRIVATE_DIR, default ./private) and a local copy of the published
 * library (CF_PUBLISHED_DIR, optional) are included only by the dev server. `vite build`
 * never reads them, so third-party material cannot reach dist/; production loads the
 * published library at runtime from /published/ (see loadPublished in src/library.ts).
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';
import { registryFaces, type FontFaceFile } from '../node/fonts.ts';
import {
  privateDir as defaultPrivateDir,
  publishedDir as defaultPublishedDir,
  scanLibrary,
  type ScannedFile,
} from '../node/library.ts';

const VIRTUAL_ID = 'virtual:cf-library';
const RESOLVED_ID = `\0${VIRTUAL_ID}`;
const ASSET_EXT = /\.(svg|png|jpe?g|webp|avif|gif|woff2?)$/i;

export interface CardForgePluginOptions {
  /** Private library directory (default: $CF_PRIVATE_DIR or ./private). Only used by the dev server. */
  privateDir?: string;
  /** Local copy of the published library (default: $CF_PUBLISHED_DIR, unset = none). Only used by the dev server. */
  publishedDir?: string;
}

export function cardForge(options: CardForgePluginOptions = {}): Plugin {
  let root = process.cwd();
  let serve = false;
  let priv = '';
  let published = '';
  let faces: FontFaceFile[] = [];

  // Dev server: /@fs/<abs path> for files outside the web root; build: plain absolute paths.
  const fsSpecifier = (file: string) => (serve ? `/@fs${file}` : file);
  const specifier = (f: ScannedFile) => (f.origin === 'public' ? `/${f.path}` : fsSpecifier(f.file));

  const collect = (): ScannedFile[] => {
    const files = scanLibrary(root, 'public');
    if (serve && existsSync(priv)) files.push(...scanLibrary(priv, 'private'));
    if (serve && published && existsSync(published)) files.push(...scanLibrary(published, 'published'));
    return files;
  };

  const generate = (): string => {
    const files = collect();
    const imports: string[] = [];
    const entries: string[] = [];
    let n = 0;
    for (const f of files) {
      const parts = [`path: ${JSON.stringify(f.path)}`, `origin: ${JSON.stringify(f.origin)}`];
      if (f.text) {
        const v = `t${n++}`;
        imports.push(`import ${v} from ${JSON.stringify(`${specifier(f)}?raw`)};`);
        parts.push(`text: ${v}`);
      }
      if (ASSET_EXT.test(f.path)) {
        const v = `u${n++}`;
        imports.push(`import ${v} from ${JSON.stringify(`${specifier(f)}?url`)};`);
        parts.push(`url: ${v}`);
      }
      entries.push(`{ ${parts.join(', ')} }`);
    }

    // Every registry face: the FontFace API only downloads the faces a rendered template uses.
    faces = registryFaces(root);
    const faceEntries = faces.map((face) => {
      const v = `f${n++}`;
      imports.push(`import ${v} from ${JSON.stringify(`${fsSpecifier(face.file)}?url`)};`);
      return `{ family: ${JSON.stringify(face.family)}, weight: ${face.weight}, style: ${JSON.stringify(face.style)}, subset: ${JSON.stringify(face.subset)}, unicodeRange: ${JSON.stringify(face.unicodeRange ?? '')}, url: ${v}, source: ${JSON.stringify(face.package)}, license: ${JSON.stringify(face.license)} }`;
    });

    return [
      ...imports,
      `export const files = [\n  ${entries.join(',\n  ')}\n];`,
      `export const fontFaces = [\n  ${faceEntries.join(',\n  ')}\n];`,
      `export const includesPrivate = ${serve && files.some((f) => f.origin === 'private')};`,
    ].join('\n');
  };

  const isLibraryPath = (file: string) =>
    [root, priv, published].some((base) => base && ['templates', 'decks', 'icons', 'fonts'].some((d) => file.startsWith(resolve(base, d))));

  return {
    name: 'card-forge-library',
    config(_config, env) {
      serve = env.command === 'serve';
    },
    configResolved(config) {
      root = config.root;
      priv = options.privateDir ? resolve(root, options.privateDir) : defaultPrivateDir(root);
      published = options.publishedDir ? resolve(root, options.publishedDir) : (defaultPublishedDir(root) ?? '');
      if (serve) {
        config.server.fs.allow.push(priv);
        if (published) config.server.fs.allow.push(published);
      }
    },
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      return id === RESOLVED_ID ? generate() : undefined;
    },
    configureServer(server: ViteDevServer) {
      for (const dir of [priv, published]) if (dir && existsSync(dir)) server.watcher.add(dir);
      const refresh = (file: string) => {
        if (!isLibraryPath(file)) return;
        const mod = server.moduleGraph.getModuleById(RESOLVED_ID);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('add', refresh);
      server.watcher.on('unlink', refresh);
      server.watcher.on('change', (file) => {
        if (/template\.ya?ml$/.test(file)) refresh(file);
      });
    },
    generateBundle() {
      // Ship the OFL license of every bundled font package.
      const seen = new Set<string>();
      for (const face of faces) {
        if (seen.has(face.package)) continue;
        seen.add(face.package);
        this.emitFile({
          type: 'asset',
          fileName: `licenses/${basename(face.package)}-${face.license}.txt`,
          source: readFileSync(face.licenseFile, 'utf8'),
        });
      }
    },
  };
}
