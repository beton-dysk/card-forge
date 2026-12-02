/** String-level SVG helpers (work in the browser and in Node). */

/** Removes scripts, event handlers and external references from SVG markup. */
export function sanitizeSvg(svg: string): string {
  return svg
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/\s(?:xlink:)?href\s*=\s*("|')\s*javascript:[^"']*\1/gi, '')
    .trim();
}

/** Paints every filled or stroked shape with currentColor (monochrome icons). */
export function monochromeSvg(svg: string): string {
  return svg
    .replace(/\s(fill|stroke)\s*=\s*("|')(?!none\2)(?!currentColor\2)[^"']*\2/gi, ' $1="currentColor"')
    .replace(/(fill|stroke)\s*:\s*(?!none\b)(?!currentColor\b)[^;"']+/gi, '$1:currentColor');
}

/** Prefixes ids (and url(#..)/href="#.." references) so several copies of an SVG can share a page. */
export function prefixSvgIds(svg: string, prefix: string): string {
  const ids = new Set<string>();
  for (const m of svg.matchAll(/\sid\s*=\s*("|')([^"']+)\1/g)) ids.add(m[2]!);
  if (!ids.size) return svg;
  return svg
    .replace(/\sid\s*=\s*("|')([^"']+)\1/g, (_, q: string, id: string) => ` id=${q}${prefix}${id}${q}`)
    .replace(/url\(\s*(["']?)#([^"')\s]+)\1\s*\)/g, (all, q: string, id: string) => (ids.has(id) ? `url(${q}#${prefix}${id}${q})` : all))
    .replace(/(\s(?:xlink:)?href\s*=\s*)("|')#([^"']+)\2/g, (all, attr: string, q: string, id: string) =>
      ids.has(id) ? `${attr}${q}#${prefix}${id}${q}` : all,
    );
}

/** Sets attributes on the root <svg> element (replacing existing ones). */
export function setSvgRootAttributes(svg: string, attrs: Record<string, string>): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_, rest: string) => {
    let out = rest;
    for (const [name, value] of Object.entries(attrs)) {
      const re = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*')`, 'i');
      out = out.replace(re, '');
      out += ` ${name}="${value}"`;
    }
    return `<svg${out}>`;
  });
}

export function preserveAspectRatioFor(fit: 'cover' | 'contain' | 'fill', focus: [number, number] = [0.5, 0.5]): string {
  if (fit === 'fill') return 'none';
  const ax = focus[0] < 1 / 3 ? 'xMin' : focus[0] > 2 / 3 ? 'xMax' : 'xMid';
  const ay = focus[1] < 1 / 3 ? 'YMin' : focus[1] > 2 / 3 ? 'YMax' : 'YMid';
  return `${ax}${ay} ${fit === 'cover' ? 'slice' : 'meet'}`;
}
