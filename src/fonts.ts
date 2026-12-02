/** Registers template fonts with the FontFace API and waits until they are loaded. */
import type { FontFaceSource } from './library.ts';

const loading = new Map<string, Promise<void>>();

function key(f: FontFaceSource): string {
  return `${f.family}|${f.weight}|${f.style}|${f.url}`;
}

/** Loads the faces (once per page); resolves with warnings for faces that failed. */
export async function ensureFonts(faces: readonly FontFaceSource[], doc: Document = document): Promise<string[]> {
  const warnings: string[] = [];
  await Promise.all(
    faces.map((f) => {
      let p = loading.get(key(f));
      if (!p) {
        const face = new FontFace(f.family, `url("${f.url}") format("woff2")`, {
          weight: String(f.weight),
          style: f.style,
          unicodeRange: f.unicodeRange || undefined,
          display: 'block',
        });
        doc.fonts.add(face);
        p = face.load().then(() => undefined);
        loading.set(key(f), p);
      }
      return p.catch((err: unknown) => {
        loading.delete(key(f));
        warnings.push(`font ${f.family} ${f.weight} ${f.style} (${f.subset ?? f.source}) failed to load: ${String(err)}`);
      });
    }),
  );
  await doc.fonts.ready;
  return warnings;
}
