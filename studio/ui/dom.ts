/** DOM helpers of the studio UI (same h() style as src/gallery/main.ts). */
import { CardForgeError } from '../../src/errors.ts';

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { class?: string; style?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, style, ...rest } = props;
  if (cls) el.className = cls;
  if (style) el.setAttribute('style', style);
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

/** A button; an async handler disables the button while it runs. */
export function button(label: string, onClick: () => unknown, props: { class?: string; title?: string } = {}): HTMLButtonElement {
  const b = h('button', { type: 'button', textContent: label, title: props.title ?? '' });
  if (props.class) b.className = props.class;
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

export function errorText(err: unknown): string {
  return err instanceof CardForgeError ? err.message : err instanceof Error ? err.message : String(err);
}

export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = n === 1 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  return `${n} ${word}`;
}

export const cardsLabel = (n: number) => plural(n, 'karta', 'karty', 'kart');

/** Calls `fn` once `ms` passed after the last call. */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
