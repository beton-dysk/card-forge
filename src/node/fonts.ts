/** Resolves fonts/fonts.yaml (OFL @fontsource packages) to woff2 files on disk. Node only. */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { FontRegistrySchema, type FontRegistry } from '../schema.ts';
import { parseYamlWith } from '../yaml.ts';

export interface FontFaceFile {
  family: string;
  weight: number;
  style: 'normal' | 'italic';
  subset: string;
  unicodeRange?: string;
  /** Absolute path of the woff2 file. */
  file: string;
  package: string;
  license: string;
  /** Absolute path of the package's license text. */
  licenseFile: string;
}

export const FONT_REGISTRY_PATH = 'fonts/fonts.yaml';

export function readFontRegistry(root: string): FontRegistry {
  const path = join(root, FONT_REGISTRY_PATH);
  if (!existsSync(path)) return { families: [] };
  return parseYamlWith(FONT_REGISTRY_PATH, readFileSync(path, 'utf8'), FontRegistrySchema);
}

interface FontsourceMetadata {
  id: string;
  family: string;
  weights: number[];
  styles: string[];
  subsets: string[];
  license?: { type?: string };
}

/** Every face (weight x style x subset) of the registered families. */
export function registryFaces(root: string, registry: FontRegistry = readFontRegistry(root)): FontFaceFile[] {
  const require = createRequire(join(root, 'package.json'));
  const faces: FontFaceFile[] = [];
  for (const entry of registry.families) {
    let pkgDir: string;
    try {
      pkgDir = dirname(require.resolve(`${entry.package}/package.json`));
    } catch {
      throw new Error(`${FONT_REGISTRY_PATH}: ${entry.family}: package ${entry.package} is not installed (npm install ${entry.package})`);
    }
    const meta = JSON.parse(readFileSync(join(pkgDir, 'metadata.json'), 'utf8')) as FontsourceMetadata;
    const ranges = JSON.parse(readFileSync(join(pkgDir, 'unicode.json'), 'utf8')) as Record<string, string>;
    const license = meta.license?.type ?? 'unknown';
    if (!/^OFL/i.test(license)) throw new Error(`${FONT_REGISTRY_PATH}: ${entry.family}: license ${license} is not OFL`);
    if (meta.family !== entry.family) {
      throw new Error(`${FONT_REGISTRY_PATH}: ${entry.package} provides "${meta.family}", not "${entry.family}"`);
    }
    for (const subset of entry.subsets) {
      if (!meta.subsets.includes(subset)) throw new Error(`${FONT_REGISTRY_PATH}: ${entry.family} has no subset ${subset}`);
      for (const weight of meta.weights) {
        for (const style of meta.styles) {
          const file = join(pkgDir, 'files', `${meta.id}-${subset}-${weight}-${style}.woff2`);
          if (!existsSync(file)) continue;
          faces.push({
            family: entry.family,
            weight,
            style: style === 'italic' ? 'italic' : 'normal',
            subset,
            unicodeRange: ranges[subset],
            file,
            package: entry.package,
            license,
            licenseFile: join(pkgDir, 'LICENSE'),
          });
        }
      }
    }
  }
  return faces;
}
