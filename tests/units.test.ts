import { describe, expect, it } from 'vitest';
import { templateCss } from '../src/css.ts';
import { countLines, fitSearch } from '../src/fit.ts';
import { monochromeSvg, prefixSvgIds, preserveAspectRatioFor, setSvgRootAttributes } from '../src/svg.ts';
import { mm, mmToPt, mmToPx, modeGeometry, pixelWidth, pt, ptToMm, pxToMm, PT_TO_MM } from '../src/units.ts';

describe('mm/pt math', () => {
  it('converts points and millimetres', () => {
    expect(PT_TO_MM).toBe(0.352778);
    expect(ptToMm(1)).toBe(0.352778);
    expect(ptToMm(72)).toBeCloseTo(25.4, 3);
    expect(ptToMm(8)).toBe(2.822224);
    expect(mmToPt(25.4)).toBeCloseTo(72, 3);
  });

  it('converts to pixels at a resolution', () => {
    expect(mmToPx(25.4, 300)).toBe(300);
    expect(pixelWidth({ width: 63, height: 88, bleed: 3 }, 'trim', 300)).toBe(744);
    expect(pixelWidth({ width: 63, height: 88, bleed: 3 }, 'bleed', 300)).toBe(815);
  });

  it('converts picture pixels to mm', () => {
    // A 63 mm wide card photographed 1260 px wide: 20 px per mm.
    expect(pxToMm(100, 1260, 63)).toBe(5);
    expect(pxToMm(333, 1000, 63)).toBe(20.979);
    expect(() => pxToMm(1, 0, 63)).toThrow(RangeError);
  });

  it('computes the rendered area per mode', () => {
    const geo = { width: 63, height: 88, bleed: 3 };
    expect(modeGeometry(geo, 'trim')).toEqual({ totalWidth: 63, totalHeight: 88, offset: 0 });
    expect(modeGeometry(geo, 'bleed')).toEqual({ totalWidth: 69, totalHeight: 94, offset: 3 });
    expect(modeGeometry(geo, 'debug')).toEqual({ totalWidth: 69, totalHeight: 94, offset: 3 });
  });

  it('emits lengths relative to --mm', () => {
    expect(mm(3)).toBe('calc(var(--mm) * 3)');
    expect(mm(-1.5)).toBe('calc(var(--mm) * -1.5)');
    expect(mm(0.1 + 0.2)).toBe('calc(var(--mm) * 0.3)');
    expect(mm(0)).toBe('0px');
    expect(pt(10)).toBe('calc(var(--mm) * 3.5278)');
  });

  it('writes template CSS in mm units', () => {
    const css = templateCss('demo', {
      vars: { accent: '#c00' },
      styles: {
        body: { font: 'Source Sans 3', weight: 400, size: 8, lineHeight: 1.2, align: 'left', letterSpacing: 0.02 },
        keyword: { font: 'Oswald', weight: 700, color: 'var(--accent)' },
      },
    });
    expect(css).toContain('[data-cf-template="demo"] { --accent: #c00; }');
    expect(css).toContain('.cf-s-body { font-family: "Source Sans 3", system-ui, sans-serif; font-weight: 400; letter-spacing: 0.02em; --cf-size: 2.822224; line-height: 1.2; text-align: left; }');
    expect(css).toContain('.cf-kw { font-family: "Oswald", system-ui, sans-serif; font-weight: 700; color: var(--accent); }');
  });
});

describe('fitSearch', () => {
  it('keeps scale 1 when the text fits', () => {
    expect(fitSearch(() => true, 0.5)).toEqual({ scale: 1, overflow: false });
  });

  it('finds the largest fitting scale within 8 steps', () => {
    let calls = 0;
    const r = fitSearch((s) => (calls++, s <= 0.73), 0.5);
    expect(r.overflow).toBe(false);
    expect(r.scale).toBeLessThanOrEqual(0.73);
    expect(r.scale).toBeGreaterThan(0.73 - 0.5 / 256 - 1e-4);
    expect(calls).toBe(10);
  });

  it('reports overflow at the minimum scale', () => {
    expect(fitSearch(() => false, 0.6)).toEqual({ scale: 0.6, overflow: true });
  });

  it('groups rects into lines', () => {
    const rect = (top: number, h = 10) => ({ top, bottom: top + h });
    expect(countLines([rect(0), rect(1, 8), rect(12), rect(24), rect(24.5)], 12)).toBe(3);
    expect(countLines([], 12)).toBe(0);
  });
});

describe('svg helpers', () => {
  it('paints icons with currentColor', () => {
    expect(monochromeSvg('<path fill="#123" stroke=\'red\' style="fill:#fff;stroke:none"/><g fill="none"/>')).toBe(
      '<path fill="currentColor" stroke="currentColor" style="fill:currentColor;stroke:none"/><g fill="none"/>',
    );
  });

  it('prefixes ids and their references', () => {
    const svg = '<svg><linearGradient id="g"/><rect fill="url(#g)"/><use href="#g"/><rect fill="url(#other)"/></svg>';
    expect(prefixSvgIds(svg, 'p-')).toBe('<svg><linearGradient id="p-g"/><rect fill="url(#p-g)"/><use href="#p-g"/><rect fill="url(#other)"/></svg>');
  });

  it('sets root attributes and aspect ratios', () => {
    expect(setSvgRootAttributes('<svg viewBox="0 0 1 1" width="10">', { width: '100%' })).toBe('<svg viewBox="0 0 1 1" width="100%">');
    expect(preserveAspectRatioFor('cover')).toBe('xMidYMid slice');
    expect(preserveAspectRatioFor('contain', [0, 1])).toBe('xMinYMax meet');
    expect(preserveAspectRatioFor('fill')).toBe('none');
  });
});
