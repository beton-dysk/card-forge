/** Inspection helpers for tests and the dev page (browser only). */

/**
 * The text of each rendered line of a text slot, in reading order. Inline icons appear as
 * `[name]`. Used to check that fitted text breaks identically at every render size.
 */
export function textLines(slot: Element): string[] {
  const inner = slot.querySelector('.cf-text-inner') ?? slot;
  const doc = slot.ownerDocument;
  const fontPx = parseFloat(getComputedStyle(inner).fontSize) || 10;
  const lines: { y: number; text: string }[] = [];
  const push = (rect: DOMRect | undefined, text: string) => {
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const y = rect.top + rect.height / 2;
    const last = lines[lines.length - 1];
    if (last && Math.abs(y - last.y) < fontPx * 0.6) last.text += text;
    else lines.push({ y, text });
  };
  const range = doc.createRange();
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const data = (child as Text).data;
        for (let i = 0; i < data.length; i++) {
          range.setStart(child, i);
          range.setEnd(child, i + 1);
          const rects = range.getClientRects();
          push(rects[rects.length - 1], data[i]!);
        }
      } else if (child instanceof HTMLElement && child.classList.contains('cf-icon')) {
        const label = child.querySelector('.cf-badge-label')?.textContent;
        push(child.getBoundingClientRect(), `[${child.dataset.icon ?? '?'}${label ? `|${label}` : ''}]`);
      } else if (child instanceof HTMLBRElement) {
        lines.push({ y: Number.NaN, text: '' });
      } else if (child instanceof HTMLElement) {
        walk(child);
      }
    }
  };
  walk(inner);
  return lines.map((l) => l.text.replace(/\s+/g, ' ').trim()).filter((t) => t !== '');
}
