/** <cf-card>: a custom element wrapping renderCard(). */
import type { LoadedTemplate } from './loader.ts';
import { renderCard, type RenderReport, type RenderedCard } from './render.ts';
import type { CardData } from './schema.ts';
import type { RenderMode } from './units.ts';

const MODES: readonly RenderMode[] = ['trim', 'bleed', 'debug'];

export class CfCardElement extends HTMLElement {
  static readonly observedAttributes = ['mode', 'reference-opacity', 'lang'];

  #template: LoadedTemplate | null = null;
  #card: CardData | null = null;
  #mode: RenderMode = 'trim';
  #referenceOpacity: number | undefined;
  #resolveAsset: ((path: string) => string) | undefined;
  #back = false;
  #rendered: RenderedCard | null = null;
  #scheduled = false;
  #pending: { promise: Promise<RenderReport | null>; resolve: (r: RenderReport | null) => void } | null = null;

  get template(): LoadedTemplate | null {
    return this.#template;
  }
  set template(value: LoadedTemplate | null) {
    this.#template = value;
    this.#schedule();
  }

  get card(): CardData | null {
    return this.#card;
  }
  set card(value: CardData | null) {
    this.#card = value;
    this.#schedule();
  }

  get mode(): RenderMode {
    return this.#mode;
  }
  set mode(value: RenderMode) {
    const mode = MODES.includes(value) ? value : 'trim';
    if (mode === this.#mode) return;
    this.#mode = mode;
    if (this.getAttribute('mode') !== mode) this.setAttribute('mode', mode);
    this.#schedule();
  }

  /** Opacity of the reference picture in debug mode (0..1). Changing it does not re-render. */
  get referenceOpacity(): number | undefined {
    return this.#referenceOpacity;
  }
  set referenceOpacity(value: number | undefined) {
    this.#referenceOpacity = value === undefined || Number.isNaN(value) ? undefined : Math.min(1, Math.max(0, value));
    const root = this.#rendered?.element;
    if (root) {
      if (this.#referenceOpacity === undefined) root.style.removeProperty('--cf-ref-opacity');
      else root.style.setProperty('--cf-ref-opacity', String(this.#referenceOpacity));
    }
  }

  /** Resolves art paths from the card data (e.g. LoadedDeck.resolveAsset). */
  get resolveAsset(): ((path: string) => string) | undefined {
    return this.#resolveAsset;
  }
  set resolveAsset(fn: ((path: string) => string) | undefined) {
    this.#resolveAsset = fn;
    this.#schedule();
  }

  /** Render the template as the back of the card (see RenderOptions.back). */
  get back(): boolean {
    return this.#back;
  }
  set back(value: boolean) {
    if (value === this.#back) return;
    this.#back = value;
    this.#schedule();
  }

  /** Resolves with the render report once the current render is ready (null without template or card). */
  get ready(): Promise<RenderReport | null> {
    if (this.#pending) return this.#pending.promise;
    return this.#rendered ? this.#rendered.ready : Promise.resolve(null);
  }

  /** The current rendered card root (.cf-card). */
  get cardElement(): HTMLElement | null {
    return this.#rendered?.element ?? null;
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === 'mode') this.mode = (value ?? 'trim') as RenderMode;
    else if (name === 'reference-opacity') this.referenceOpacity = value === null ? undefined : Number(value);
    else if (name === 'lang') this.#schedule();
  }

  connectedCallback(): void {
    if (!this.style.display) this.style.display = 'block';
    if (!this.#rendered) this.#schedule();
  }

  #schedule(): void {
    if (!this.#pending) {
      let resolve!: (r: RenderReport | null) => void;
      const promise = new Promise<RenderReport | null>((r) => (resolve = r));
      this.#pending = { promise, resolve };
    }
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#render();
    });
  }

  #render(): void {
    const pending = this.#pending;
    this.#pending = null;
    if (!this.#template || !this.#card) {
      this.#rendered = null;
      this.replaceChildren();
      pending?.resolve(null);
      return;
    }
    const rendered = renderCard(this.#template, this.#card, {
      mode: this.#mode,
      lang: this.lang || undefined,
      resolveAsset: this.#resolveAsset,
      referenceOpacity: this.#referenceOpacity,
      back: this.#back,
    });
    this.#rendered = rendered;
    this.replaceChildren(rendered.element);
    rendered.ready.then(
      (report) => {
        pending?.resolve(report);
        if (this.#rendered === rendered) this.dispatchEvent(new CustomEvent('cf-ready', { detail: report }));
      },
      (err: unknown) => {
        console.error(err);
        pending?.resolve(null);
      },
    );
  }
}

/** Registers <cf-card> (idempotent). */
export function defineCfCard(name = 'cf-card'): void {
  if (!customElements.get(name)) customElements.define(name, CfCardElement);
}

declare global {
  interface HTMLElementTagNameMap {
    'cf-card': CfCardElement;
  }
}
