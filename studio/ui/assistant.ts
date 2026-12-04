/**
 * Assistant panel slot: every studio view puts one `<aside class="assistant">` next to its
 * content with the view's context in data attributes. The AI pipeline's panel
 * (assistant-panel.ts) registers a renderer with setAssistantRenderer and fills the slot;
 * without one it shows a placeholder.
 */
import { h } from './dom.ts';

export interface AssistantContext {
  view: 'home' | 'decks' | 'deck' | 'templates' | 'template' | 'games' | 'game' | 'type' | 'cards' | 'export';
  deck?: string;
  card?: string;
  template?: string;
  /** A game and one of its card types (the router then works on the type's cards). */
  game?: string;
  type?: string;
  /** The card selected right now (the deck editor's selection changes without a re-render). */
  currentCard?: () => string | undefined;
  /** Called by the assistant after it changed workspace files, so the view reloads them. */
  refresh: () => void;
}

export type AssistantRenderer = (slot: HTMLElement, ctx: AssistantContext) => void;

let renderer: AssistantRenderer | null = null;
let dirtyProbe: () => boolean = () => false;

/** The shell tells the assistant whether the view has unsaved changes (accepting a result reloads the view). */
export function setDirtyProbe(fn: () => boolean): void {
  dirtyProbe = fn;
}

export const viewIsDirty = (): boolean => dirtyProbe();

export function setAssistantRenderer(fn: AssistantRenderer | null): void {
  renderer = fn;
}

export function assistantPanel(ctx: AssistantContext): HTMLElement {
  const slot = h('aside', { class: 'assistant', ariaLabel: 'Asystent' });
  slot.dataset.slot = 'assistant';
  slot.dataset.view = ctx.view;
  for (const key of ['deck', 'card', 'template', 'game', 'type'] as const) if (ctx[key]) slot.dataset[key] = ctx[key];
  if (renderer) renderer(slot, ctx);
  else slot.append(h('h2', {}, 'Asystent'), h('p', { class: 'muted' }, 'Asystent AI pojawi się tutaj w kolejnej wersji studia.'));
  return slot;
}
