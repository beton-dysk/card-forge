/**
 * Stylesheets. Every length is calc(var(--mm) * n): `--mm` is derived from the card's
 * container width (100cqw / total width in mm), so a card scales as one picture.
 */
import type { TextStyle } from './schema.ts';
import { ptToMm, round } from './units.ts';

export const BASE_CSS = /* css */ `
.cf-card {
  position: relative;
  display: block;
  width: 100%;
  container-type: inline-size;
  aspect-ratio: var(--cf-total-w) / var(--cf-total-h);
  line-height: normal;
  text-align: left;
  color: #000;
}
.cf-canvas {
  --mm: calc(100cqw / var(--cf-total-w));
  position: absolute;
  inset: 0;
  overflow: hidden;
}
.cf-card[data-mode="trim"] > .cf-canvas { border-radius: calc(var(--mm) * var(--cf-radius)); }
.cf-trim {
  position: absolute;
  left: calc(var(--mm) * var(--cf-offset));
  top: calc(var(--mm) * var(--cf-offset));
  width: calc(var(--mm) * var(--cf-w));
  height: calc(var(--mm) * var(--cf-h));
}
.cf-layer, .cf-measure .cf-text { position: absolute; box-sizing: border-box; margin: 0; padding: 0; }
.cf-image > svg, .cf-image > img, .cf-art > img, .cf-icon-layer > svg {
  display: block; width: 100%; height: 100%;
}
.cf-art { overflow: hidden; }
/* Zones blend with their own image only. */
.cf-image.cf-has-zones { isolation: isolate; }
.cf-zone {
  position: absolute;
  inset: 0;
  pointer-events: none;
  mask-repeat: no-repeat;
  mask-position: center;
}
.cf-text {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  font-size: calc(var(--mm) * var(--cf-size, 3) * var(--fit, 1));
  text-rendering: geometricPrecision;
  font-kerning: normal;
  font-synthesis: none;
  overflow-wrap: normal;
  white-space: normal;
}
.cf-text[data-valign="middle"] { justify-content: center; }
.cf-text[data-valign="bottom"] { justify-content: flex-end; }
.cf-text-inner { flex: none; min-width: 0; hyphens: auto; -webkit-hyphens: auto; }
.cf-text[data-kind="text"] .cf-text-inner { white-space: pre-line; }
.cf-text-inner > p { margin: 0; }
.cf-text-inner > p + p { margin-top: var(--cf-para, 0.4em); }
.cf-text-inner > p.cf-bullet { padding-left: 0.75em; text-indent: -0.75em; }
.cf-text-inner > p.cf-bullet * { text-indent: 0; }
.cf-bullet-mark { display: inline-block; width: 0.75em; color: var(--bullet, currentColor); }
.cf-card[data-fitting] .cf-text, .cf-card[data-fitting] [data-cf-layout] { visibility: hidden; }
.cf-nowrap { white-space: nowrap; hyphens: none; -webkit-hyphens: none; }
.cf-b { font-weight: 700; }
.cf-i { font-style: italic; }
.cf-icon {
  position: relative;
  display: inline-block;
  width: calc(var(--icon-scale, 1) * 1em);
  height: calc(var(--icon-scale, 1) * 1em);
  vertical-align: calc(var(--icon-baseline, -0.14) * 1em);
  line-height: 1;
}
.cf-icon > svg { display: block; width: 100%; height: 100%; overflow: visible; }
.cf-icon-missing { outline: 0.08em dashed currentColor; outline-offset: -0.08em; }
.cf-icon > .cf-badge-label {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.62em;
  font-weight: 700;
  font-style: normal;
  color: var(--badge-text, #fff);
  white-space: nowrap;
}
/* effect graphics: icons are 1em of the largest size, fitting shrinks them */
.cf-effect .cf-icon { vertical-align: top; margin-block: calc((1.15em - var(--icon-scale, 1) * 1em) / 2); }
.cf-effects .cf-icon > .cf-badge-label { text-shadow: 0 0 0.15em rgba(0, 0, 0, 0.85), 0 0 0.1em rgba(0, 0, 0, 0.85); }
.cf-effect { display: inline-block; margin: 0 0.1em; }
.cf-effects .cf-effect-text { font-size: 0.35em; line-height: 1.2; }
.cf-badge > svg, .cf-row-item > svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.cf-badge-value {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
  white-space: nowrap;
  font-size: calc(var(--mm) * var(--cf-size, 3));
}
.cf-row { display: flex; align-items: center; }
.cf-row-item { position: relative; flex: none; }
.cf-row-plate { position: absolute; box-sizing: border-box; }

/* debug mode */
.cf-debug-layer { position: absolute; inset: 0; pointer-events: none; }
.cf-reference { position: absolute; opacity: var(--cf-ref-opacity, 0.5); }
.cf-reference > img { display: block; width: 100%; height: 100%; object-fit: fill; }
.cf-guide { position: absolute; box-sizing: border-box; }
.cf-guide-bleed { inset: 0; border: calc(var(--mm) * 0.2) dotted #888; }
.cf-guide-trim {
  border: calc(var(--mm) * 0.2) solid #e0218a;
  border-radius: calc(var(--mm) * var(--cf-radius));
}
.cf-guide-safe { border: calc(var(--mm) * 0.15) dashed #00a0e0; }
.cf-slot-box {
  position: absolute;
  box-sizing: border-box;
  outline: calc(var(--mm) * 0.12) dashed rgba(0, 120, 255, 0.85);
  outline-offset: calc(var(--mm) * -0.06);
}
.cf-slot-box > span {
  position: absolute;
  left: 0;
  top: 0;
  padding: 0 calc(var(--mm) * 0.4);
  font: 600 calc(var(--mm) * 1.5) / 1.2 ui-monospace, monospace;
  color: #fff;
  background: rgba(0, 120, 255, 0.85);
  white-space: nowrap;
}
.cf-slot-zones { outline-color: rgba(200, 0, 200, 0.85); }
.cf-slot-zones > span { background: rgba(200, 0, 200, 0.85); }
.cf-slot-box[data-moved] { outline-style: dotted; opacity: 0.6; }
.cf-slot-grown { outline-color: rgba(255, 130, 0, 0.95); }
.cf-slot-grown > span, .cf-slot-follow > span { top: auto; bottom: 0; }
.cf-slot-grown > span { background: rgba(255, 130, 0, 0.95); }
.cf-slot-follow { outline-color: rgba(130, 60, 220, 0.95); }
.cf-slot-follow > span { background: rgba(130, 60, 220, 0.95); }
.cf-slot-box[data-overflow] { outline-color: #e00; outline-style: solid; background: rgba(255, 0, 0, 0.12); }
.cf-slot-box[data-overflow] > span { background: #e00; }
.cf-card[data-mode="debug"] .cf-layer[data-overflow] { color: #e00 !important; }
`;

/** Strips characters that could escape a CSS declaration. */
export function cssValue(value: string): string {
  return value.replace(/[;{}<>]/g, '').trim();
}

export function fontStack(family: string): string {
  return `"${family.replace(/["\\]/g, '')}", system-ui, sans-serif`;
}

/** CSS declarations of a text style (without the font size). */
export function styleDeclarations(style: TextStyle, opts: { inline?: boolean } = {}): string[] {
  const d: string[] = [];
  if (style.font) d.push(`font-family: ${fontStack(style.font)}`);
  if (style.weight !== undefined) d.push(`font-weight: ${style.weight}`);
  if (style.italic !== undefined) d.push(`font-style: ${style.italic ? 'italic' : 'normal'}`);
  if (style.color !== undefined) d.push(`color: ${cssValue(style.color)}`);
  if (style.letterSpacing !== undefined) d.push(`letter-spacing: ${round(style.letterSpacing)}em`);
  if (style.transform !== undefined) d.push(`text-transform: ${style.transform}`);
  if (!opts.inline) {
    if (style.size !== undefined) d.push(`--cf-size: ${ptToMm(style.size)}`);
    d.push(`line-height: ${style.lineHeight ?? 1.2}`);
    if (style.align !== undefined) d.push(`text-align: ${style.align}`);
    if (style.paragraphSpacing !== undefined) d.push(`--cf-para: ${round(style.paragraphSpacing)}em`);
  } else if (style.size !== undefined) {
    d.push(`font-size: calc(var(--mm) * ${ptToMm(style.size)} * var(--fit, 1))`);
  }
  return d;
}

export function templateSelector(id: string): string {
  return `[data-cf-template=${JSON.stringify(id)}]`;
}

/** Template-scoped CSS: var defaults, one class per text style (.cf-s-<name>) and the keyword style. */
export function templateCss(id: string, def: { styles: Record<string, TextStyle>; vars: Record<string, string> }): string {
  const sel = templateSelector(id);
  const rules: string[] = [];
  const vars = Object.entries(def.vars).map(([k, v]) => `--${k}: ${cssValue(v)}`);
  if (vars.length) rules.push(`${sel} { ${vars.join('; ')}; }`);
  for (const [name, style] of Object.entries(def.styles)) {
    if (name === 'keyword') {
      rules.push(`${sel} .cf-kw { ${styleDeclarations(style, { inline: true }).join('; ')}; }`);
      continue;
    }
    rules.push(`${sel} .cf-s-${name} { ${styleDeclarations(style).join('; ')}; }`);
  }
  return rules.join('\n');
}

const injected = new Map<string, HTMLStyleElement>();

/** Adds (or replaces) a <style> element in the document head. */
export function injectStyle(key: string, css: string, doc: Document = document): void {
  let el = injected.get(key);
  if (!el || !el.isConnected) {
    el = doc.createElement('style');
    el.dataset.cfStyle = key;
    doc.head.append(el);
    injected.set(key, el);
  }
  if (el.textContent !== css) el.textContent = css;
}
