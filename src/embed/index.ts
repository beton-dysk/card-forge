/**
 * Embeddable bundle, built to `/embed/card-forge.js` (`vite build --mode embed`) for apps on
 * other origins. Importing it registers <cf-card>; loadLibrary() loads the bundled library
 * and the published library of a card-forge site. See docs/embed.md.
 *
 *   import { loadLibrary } from 'https://card-forge.osabosa.pl/embed/card-forge.js';
 *   const cf = await loadLibrary();
 *   await cf.render(document.querySelector('#card'), { deck: 'demo', card: 'kabel', style: 'noc' });
 */
import { files, fontFaces } from 'virtual:cf-library';
import { defineCfCard } from '../element.ts';
import { createCardForge, type CardForge, type LoadLibraryOptions } from './api.ts';

defineCfCard();

/** Loads the card-forge library (bundled + published). Call once per page; the result caches decks and templates. */
export function loadLibrary(opts: LoadLibraryOptions = {}): Promise<CardForge> {
  return createCardForge({ files, fontFaces, moduleUrl: import.meta.url }, opts);
}

export { CardForge, type CardOptions, type EmbedCard, type EmbedDeck, type LoadLibraryOptions } from './api.ts';
export type { DeckIndexEntry } from '../gallery/deck-index.ts';
export { CfCardElement, defineCfCard } from '../element.ts';
export { CardForgeError, type Problem } from '../errors.ts';
export { renderCard, type RenderOptions, type RenderReport, type RenderedCard } from '../render.ts';
export type { DeckStyle, LoadedCard, LoadedDeck, LoadedTemplate } from '../loader.ts';
export type { RenderMode } from '../units.ts';
