/**
 * The API of the embeddable bundle (docs/embed.md): load the card-forge library (the
 * bundled library plus the runtime published library of a card-forge site), list decks,
 * get a deck in a style, and create or render a card (front or back) with <cf-card>.
 *
 * Kept apart from the entry module (src/embed/index.ts) so it can be tested in Node with
 * fixture files and a fake fetch; only createCard() and render() need a DOM.
 */
import type { CfCardElement } from '../element.ts';
import { CardForgeError, type Problem } from '../errors.ts';
import { buildDeckIndex, mergeDeckIndexes, publishedDeckIndex, type DeckIndexEntry } from '../gallery/deck-index.ts';
import { Library, loadPublished, type FontFaceSource, type LibraryFile, type PublishedLoadResult } from '../library.ts';
import { loadDeck, loadTemplate, resolveBack, validateDeck, withStyle, type DeckStyle, type LoadedCard, type LoadedDeck, type LoadedTemplate } from '../loader.ts';
import type { RenderReport } from '../render.ts';
import type { RenderMode } from '../units.ts';
import { absoluteFaces, absoluteFiles, publishedRoot, siteRoot } from './urls.ts';

type FetchLike = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'text'>>;

export interface LoadLibraryOptions {
  /**
   * Root URL of the card-forge site whose published library is loaded, e.g.
   * `https://card-forge.osabosa.pl/`. Default: the site that served the bundle.
   */
  base?: string | URL;
  /** Load the runtime published library (`<base>published/`); default true. */
  published?: boolean;
  /** fetch() to use (default: the global one). */
  fetch?: FetchLike;
}

/** What the bundle was built with: the bundled library and the URL it was loaded from. */
export interface BundledLibrary {
  files: readonly LibraryFile[];
  fontFaces: readonly FontFaceSource[];
  /** URL of the bundle module (import.meta.url); bundled asset URLs resolve against its site. */
  moduleUrl: string;
}

/** A deck in one style, ready to render. */
export interface EmbedDeck {
  id: string;
  name: string;
  lang: string;
  origin: LoadedDeck['origin'];
  /** Active style id, or null for a deck without styles. */
  style: string | null;
  /** Every style of the deck (empty without styles). */
  styles: DeckStyle[];
  cards: LoadedCard[];
  /** Front template of the active style. */
  template: LoadedTemplate;
  deck: LoadedDeck;
  /** Validation problems of the cards against the template (empty when the deck is valid). */
  problems: Problem[];
  card(id: string): LoadedCard | undefined;
}

export interface CardOptions {
  /** Deck id. */
  deck: string;
  /** Card id within the deck. */
  card: string;
  /** Style id (default: the deck's default style). */
  style?: string;
  /** Render the card's back instead of its front. */
  back?: boolean;
  /** trim (default), bleed or debug. */
  mode?: RenderMode;
}

export interface EmbedCard {
  /** A <cf-card>, or an <img> / <div> for a back that is an image / not set. */
  element: HTMLElement;
  /** Resolves when the card is drawn: the render report of a <cf-card>, else null. */
  ready: Promise<RenderReport | null>;
}

export class CardForge {
  /** Root URL of the card-forge site (published library: `<root>published/`). */
  readonly root: string;
  readonly library: Library;
  /** Published files added to the library. */
  readonly published: PublishedLoadResult;
  readonly #decks = new Map<string, Promise<EmbedDeck>>();
  readonly #templates = new Map<string, Promise<LoadedTemplate>>();

  constructor(root: string, library: Library, published: PublishedLoadResult) {
    this.root = root;
    this.library = library;
    this.published = published;
  }

  /** Every deck (bundled and published; a bundled deck wins on a duplicate id), sorted by name. */
  async decks(): Promise<DeckIndexEntry[]> {
    const raw: Record<string, string> = {};
    for (const id of this.library.deckIds('public')) {
      const path = `decks/${id}/deck.yaml`;
      raw[path] = await this.library.text(path);
    }
    return mergeDeckIndexes(buildDeckIndex(raw), await publishedDeckIndex(this.library));
  }

  /** A deck in a style (default: its default style). Throws CardForgeError for an unknown deck or style. */
  deck(id: string, style?: string): Promise<EmbedDeck> {
    const key = `${id}\n${style ?? ''}`;
    let p = this.#decks.get(key);
    if (!p) {
      p = this.#loadDeck(id, style);
      p.catch(() => this.#decks.delete(key));
      this.#decks.set(key, p);
    }
    return p;
  }

  async #loadDeck(id: string, style: string | undefined): Promise<EmbedDeck> {
    const deck = style === undefined ? await loadDeck(this.library, id) : withStyle(this.library, (await this.deck(id)).deck, style);
    const template = await this.template(deck.template);
    const byId = new Map(deck.cards.map((c) => [c.id, c]));
    return {
      id: deck.id,
      name: deck.def.name ?? deck.id,
      lang: deck.lang,
      origin: deck.origin,
      style: deck.style,
      styles: deck.styles,
      cards: deck.cards,
      template,
      deck,
      problems: validateDeck(this.library, deck, template),
      card: (cardId) => byId.get(cardId),
    };
  }

  /** A template by id (loaded once). */
  template(id: string): Promise<LoadedTemplate> {
    let p = this.#templates.get(id);
    if (!p) {
      p = loadTemplate(this.library, id);
      p.catch(() => this.#templates.delete(id));
      this.#templates.set(id, p);
    }
    return p;
  }

  /**
   * Creates the element of one card: a <cf-card> for a front or a template back, an <img>
   * for an image back, a plain <div> with the deck name for a card without a back. The
   * element fills the width of its container; its height follows the card's aspect ratio.
   */
  async createCard(opts: CardOptions): Promise<EmbedCard> {
    const d = await this.deck(opts.deck, opts.style);
    const card = d.card(opts.card);
    if (!card) {
      throw new CardForgeError(`${d.deck.dir}/deck.yaml`, [
        { path: 'cards', message: `unknown card "${opts.card}" (cards: ${d.cards.map((c) => c.id).join(', ') || 'none'})` },
      ]);
    }
    const { width, height } = d.template.def.size;
    const cfCard = (template: LoadedTemplate, back: boolean): EmbedCard => {
      const el = document.createElement('cf-card') as CfCardElement;
      el.mode = opts.mode ?? 'trim';
      el.lang = d.lang;
      el.resolveAsset = d.deck.resolveAsset;
      el.back = back;
      el.template = template;
      el.card = card;
      return { element: el, ready: el.ready };
    };
    if (!opts.back) return cfCard(d.template, false);

    const spec = d.deck.backOf(card);
    const ref = spec === undefined ? null : resolveBack(this.library, d.deck, spec);
    if (ref?.kind === 'template') return cfCard(await this.template(ref.id), true);
    const sized = (el: HTMLElement) => {
      el.className = 'cf-embed-back';
      Object.assign(el.style, { display: 'block', width: '100%', aspectRatio: `${width} / ${height}`, boxSizing: 'border-box' });
      return el;
    };
    if (ref?.kind === 'image') {
      const img = sized(document.createElement('img')) as HTMLImageElement;
      img.style.objectFit = 'cover';
      img.alt = '';
      img.src = ref.url;
      return { element: img, ready: img.decode().then(() => null, () => null) };
    }
    const plain = sized(document.createElement('div'));
    Object.assign(plain.style, { display: 'grid', placeItems: 'center', border: '1px solid currentColor', textAlign: 'center' });
    plain.textContent = d.name;
    return { element: plain, ready: Promise.resolve(null) };
  }

  /** Replaces the children of `container` with the card and resolves when it is drawn. */
  async render(container: Element, opts: CardOptions): Promise<EmbedCard & { report: RenderReport | null }> {
    const card = await this.createCard(opts);
    container.replaceChildren(card.element);
    return { ...card, report: await card.ready };
  }
}

/**
 * Builds the library: the bundled files (asset URLs made absolute against the site that
 * served the bundle) plus the published library of `base`. A missing published library is
 * not an error (see loadPublished); `published.warning` says why a broken index was ignored.
 */
export async function createCardForge(bundled: BundledLibrary, opts: LoadLibraryOptions = {}): Promise<CardForge> {
  const assetRoot = siteRoot(bundled.moduleUrl);
  const root = siteRoot(bundled.moduleUrl, opts.base);
  const library = new Library(absoluteFiles(bundled.files, assetRoot), absoluteFaces(bundled.fontFaces, assetRoot));
  let published: PublishedLoadResult = { files: 0 };
  if (opts.published !== false) {
    const fetchFn: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
    published = await loadPublished(library, publishedRoot(root), fetchFn);
  }
  return new CardForge(root, library, published);
}
