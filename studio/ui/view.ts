/** What the shell (main.ts) gives every view. */
export interface ViewContext {
  /** Registers an "unsaved changes" check; leaving the view asks first while it returns true. */
  setDirty: (check: (() => boolean) | null) => void;
  /** Renders the current route again (after a change made elsewhere). */
  rerender: () => void;
  /** Shows a message in the status bar. */
  status: (message: string, kind?: 'ok' | 'error' | 'info') => void;
}
