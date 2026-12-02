/**
 * Vite plugin providing `virtual:cf-library`: every library file (templates/, decks/, icons/,
 * fonts/) as raw text and/or asset URL, plus the font faces the templates need.
 *
 * The private library (CF_PRIVATE_DIR, default ./private) is included only by the dev
 * server. `vite build` never reads it, so third-party material cannot reach dist/.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';
import { parse } from 'yaml';
import { registryFaces, type FontFaceFile } from '../node/fonts.ts';
import { privateDir as defaultPrivateDir, scanLibrary, type ScannedFile } from '../node/library.ts';

const VIRTUAL_ID = 'virtual:cf-library';
const RESOLVED_ID = `\0${VIRTUAL_ID}`;
const ASSET_EXT = /\.(svg|png|jpe?g|webp|avif|gif|woff2?)$/i;

export interface CardForgePluginOptions {
  /** Private library directory (default: $CF_PRIVATE_DIR or ./private). Only used by the dev server. */
  privateDir?: string;
}

interface FontRequest {
  family: string;
  weight: number;
  style: string;
}

/** Fonts requested by registry-backed template fonts (no `src`). */
function fontRequests(files: ScannedFile[]): FontRequest[] {
  const out: FontRequest[] = [];
  for (const f of files) {
    if (!/^templates\/[^/]+\/template\.ya?ml$/.test(f.path)) continue;
    try {
      const data = parse(readFileSync(f.file, 'utf8')) as { fonts?: { family?: string; weight?: number; style?: string; src?: string }[] };
      for (const spec of data?.fonts ?? []) {
        if (spec?.family && !spec.src) out.push({ family: spec.family, weight: spec.weight ?? 400, style: spec.style ?? 'normal' });
      }
    } catch {
      // Invalid templates are reported by the loader at runtime.
    }
  }
  return out;
}

export function cardForge(options: CardForgePluginOptions = {}): Plugin {
  let root = process.cwd();
  let serve = false;
  let priv = '';
  let usedFaces: FontFaceFile[] = [];

  // Dev server: /@fs/<abs path> for files outside the web root; build: plain absolute paths.
  const fsSpecifier = (file: string) => (serve ? `/@fs${file}` : file);
  const specifier = (f: ScannedFile) => (f.origin === 'public' ? `/${f.path}` : fsSpecifier(f.file));

  const collect = (): ScannedFile[] => {
    const files = scanLibrary(root, 'public');
    if (serve && existsSync(priv)) files.push(...scanLibrary(priv, 'private'));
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

    const requests = fontRequests(files);
    usedFaces = registryFaces(root).filter((face) =>
      requests.some((r) => r.family === face.family && r.weight === face.weight && r.style === face.style),
    );
    const faces = usedFaces.map((face) => {
      const v = `f${n++}`;
      imports.push(`import ${v} from ${JSON.stringify(`${fsSpecifier(face.file)}?url`)};`);
      return `{ family: ${JSON.stringify(face.family)}, weight: ${face.weight}, style: ${JSON.stringify(face.style)}, subset: ${JSON.stringify(face.subset)}, unicodeRange: ${JSON.stringify(face.unicodeRange ?? '')}, url: ${v}, source: ${JSON.stringify(face.package)}, license: ${JSON.stringify(face.license)} }`;
    });

    return [
      ...imports,
      `export const files = [\n  ${entries.join(',\n  ')}\n];`,
      `export const fontFaces = [\n  ${faces.join(',\n  ')}\n];`,
      `export const includesPrivate = ${serve && files.some((f) => f.origin === 'private')};`,
    ].join('\n');
  };

  const isLibraryPath = (file: string) =>
    [root, priv].some((base) => base && ['templates', 'decks', 'icons', 'fonts'].some((d) => file.startsWith(resolve(base, d))));

  return {
    name: 'card-forge-library',
    config(_config, env) {
      serve = env.command === 'serve';
    },
    configResolved(config) {
      root = config.root;
      priv = options.privateDir ? resolve(root, options.privateDir) : defaultPrivateDir(root);
      if (serve) {
        config.server.fs.allow.push(priv);
      }
    },
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      return id === RESOLVED_ID ? generate() : undefined;
    },
    configureServer(server: ViteDevServer) {
      if (existsSync(priv)) server.watcher.add(priv);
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
      for (const face of usedFaces) {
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
