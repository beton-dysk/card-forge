/** Calls to the studio server (studio/server/app.ts). Errors carry the server's Polish message. */
import type { CardsView, CardView, DesignInfo, GameSummary, GameView, SaveResult } from '../server/games.ts';
import type { ImportSummary } from '../server/game-bundle.ts';
import type { JobInfo, Plan } from '../server/pipeline/assistant.ts';

export type { FileChange, JobEvent, JobInfo, JobResult, JobStatus, Plan, PlannedStage } from '../server/pipeline/assistant.ts';
export type { Confirmation, DesignSummary, QualityVerdict } from '../server/pipeline/types.ts';
export type { CardsView, CardView, DesignInfo, GameSummary, GameView, SaveResult, StyleStatus, TypeStatus } from '../server/games.ts';
export type { ImportSummary } from '../server/game-bundle.ts';

export const BASE = '/studio';

export class ApiError extends Error {
  readonly status: number;
  readonly details: string[];
  constructor(status: number, message: string, details: string[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Called when a request answers 401 (session expired): the UI shows the login page. */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function request(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    body,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-CF-Studio': '1', ...headers },
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let details: string[] = [];
    try {
      const data = (await res.json()) as { error?: string; details?: string[] };
      if (data.error) message = data.error;
      if (Array.isArray(data.details)) details = data.details;
    } catch {
      // Not JSON.
    }
    if (res.status === 401 && path !== '/api/login') onUnauthorized();
    throw new ApiError(res.status, message, details);
  }
  return res;
}

const jsonBody = (data: unknown) => [JSON.stringify(data), { 'Content-Type': 'application/json' }] as const;

/** Encodes a workspace path for a URL (each segment separately). */
export const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

export interface SessionInfo {
  authenticated: boolean;
  loginEnabled: boolean;
  message?: string;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  mtime: number;
}

export interface HistoryEntry {
  id: string;
  path: string;
  action: 'create' | 'update' | 'delete';
  at: string;
  /** Changes of one operation (e.g. a game import) share a group. */
  group?: string;
}

/** An undone change; `paths`: every file it restored (several for a group). */
export interface UndoneEntry extends HistoryEntry {
  paths: string[];
}

export interface Spend {
  enabled: boolean;
  spentUsd: number;
  limitUsd: number;
  /** Claude plan usage this month (USD equivalent; not part of the budget). Only when a claude-plan provider is in use. */
  planUsd?: number;
  month?: string;
  calls?: number;
  cachedCalls?: number;
  /** Pipeline config: where it came from, and why the override was not used. */
  config?: { source: 'default' | 'override'; error?: string };
  note?: string;
}

export interface PlanRequest {
  prompt: string;
  attachments: string[];
  context: { view?: string; deck?: string; card?: string; template?: string; game?: string; type?: string };
}

/** Body of a card change: `null` removes a value. */
export interface CardInput {
  values?: Record<string, unknown>;
  id?: string;
  count?: number | null;
  after?: string;
  /** The card's set (base, expansion:<id>, draft); `null`: its type's set. */
  set?: string | null;
}

/** Body of a game save (see docs/studio.md, "Changing fields"). */
export interface GameSaveInput {
  game: unknown;
  renames?: Record<string, Record<string, string>>;
  confirmRemove?: boolean;
}

export const api = {
  session: async (): Promise<SessionInfo> => (await request('GET', '/api/session')).json(),
  login: async (password: string): Promise<void> => {
    await request('POST', '/api/login', ...jsonBody({ password }));
  },
  logout: async (): Promise<void> => {
    await request('POST', '/api/logout');
  },
  files: async (dir?: string): Promise<WorkspaceFile[]> =>
    ((await (await request('GET', `/api/files${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`)).json()) as { files: WorkspaceFile[] }).files,
  readText: async (path: string): Promise<string> => (await request('GET', `/files/${encodePath(path)}`)).text(),
  write: async (path: string, data: string | Blob | ArrayBuffer): Promise<void> => {
    await request('PUT', `/api/files/${encodePath(path)}`, data, typeof data === 'string' ? { 'Content-Type': 'text/plain; charset=utf-8' } : {});
  },
  remove: async (path: string): Promise<void> => {
    await request('DELETE', `/api/files/${encodePath(path)}`);
  },
  upload: async (dir: string, file: File): Promise<string> => {
    const form = new FormData();
    form.set('dir', dir);
    form.set('file', file);
    return ((await (await request('POST', '/api/upload', form)).json()) as { path: string }).path;
  },
  history: async (): Promise<HistoryEntry[]> => ((await (await request('GET', '/api/history')).json()) as { changes: HistoryEntry[] }).changes,
  undo: async (): Promise<UndoneEntry> => ((await (await request('POST', '/api/undo')).json()) as { undone: UndoneEntry }).undone,
  publish: async (deck: string): Promise<{ deck: string; templates: string[]; files: string[] }> =>
    (await request('POST', '/api/publish', ...jsonBody({ deck }))).json(),
  games: async (): Promise<GameSummary[]> => ((await (await request('GET', '/api/games')).json()) as { games: GameSummary[] }).games,
  game: async (id: string): Promise<GameView> => (await request('GET', `/api/games/${encodeURIComponent(id)}`)).json(),
  createGame: async (game: unknown, id?: string): Promise<SaveResult> => (await request('POST', '/api/games', ...jsonBody({ game, ...(id ? { id } : {}) }))).json(),
  saveGame: async (id: string, body: GameSaveInput): Promise<SaveResult> => (await request('PUT', `/api/games/${encodeURIComponent(id)}`, ...jsonBody(body))).json(),
  installSampleMission: async (): Promise<void> => { await request('POST', '/api/games/bomba/sample-mission'); },
  /** Installs or completes a game's starter set (`tor-lotu` also creates the game). */
  installStarter: async (id: string): Promise<void> => { await request('POST', `/api/games/${encodeURIComponent(id)}/starter`); },
  deleteGame: async (id: string): Promise<{ removed: string[] }> => (await request('DELETE', `/api/games/${encodeURIComponent(id)}`)).json(),
  publishGame: async (id: string): Promise<{ game: string; decks: string[]; templates: string[]; files: string[]; drafts: { types: string[]; cards: number } }> =>
    (await request('POST', `/api/games/${encodeURIComponent(id)}/publish`)).json(),
  /** The game bundle (JSON text) of the given sets (none: every set). */
  gameBundle: async (id: string, sets?: string[]): Promise<string> => (await request('GET', `/api/games/${encodeURIComponent(id)}/bundle${setsQuery(sets)}`)).text(),
  /** The JSON Schema (text) of the game's bundle. */
  gameSchema: async (id: string, sets?: string[]): Promise<string> => (await request('GET', `/api/games/${encodeURIComponent(id)}/schema${setsQuery(sets)}`)).text(),
  /** Checks a game bundle and returns what it changes; `apply` writes it. */
  importGame: async (body: { bundle: unknown; apply?: boolean; id?: string }): Promise<{ summary: ImportSummary; applied: boolean; view?: GameView }> =>
    (await request('POST', '/api/games/import', ...jsonBody(body))).json(),
  designs: async (): Promise<DesignInfo[]> => ((await (await request('GET', '/api/designs')).json()) as { designs: DesignInfo[] }).designs,
  cards: async (game: string, type: string): Promise<CardsView> => (await request('GET', typePath(game, type, '/cards'))).json(),
  addCard: async (game: string, type: string, body: CardInput): Promise<{ card: CardView; view: CardsView }> =>
    (await request('POST', typePath(game, type, '/cards'), ...jsonBody(body))).json(),
  /** `derived`: values the server set itself (e.g. from a track's link). */
  updateCard: async (game: string, type: string, card: string, body: CardInput): Promise<{ card: CardView; view: CardsView; derived?: string[] }> =>
    (await request('PUT', typePath(game, type, `/cards/${encodeURIComponent(card)}`), ...jsonBody(body))).json(),
  deleteCard: async (game: string, type: string, card: string): Promise<CardsView> =>
    (await request('DELETE', typePath(game, type, `/cards/${encodeURIComponent(card)}`))).json(),
  duplicateCard: async (game: string, type: string, card: string): Promise<{ card: CardView; view: CardsView }> =>
    (await request('POST', typePath(game, type, `/cards/${encodeURIComponent(card)}/duplicate`))).json(),
  /** A card rendered to PNG by the server's render session. */
  snap: async (body: { deck: string; style?: string; card?: string; mode?: 'trim' | 'bleed' | 'debug'; width?: number }): Promise<Blob> =>
    (await request('POST', '/api/render/snap', ...jsonBody(body))).blob(),
  spend: async (): Promise<Spend> => (await request('GET', '/api/spend')).json(),
  plan: async (body: PlanRequest): Promise<Plan> => (await request('POST', '/api/assistant/plan', ...jsonBody(body))).json(),
  run: async (plan: string): Promise<JobInfo> => (await request('POST', '/api/assistant/run', ...jsonBody({ plan }))).json(),
  job: async (id: string): Promise<JobInfo> => (await request('GET', `/api/assistant/jobs/${encodeURIComponent(id)}`)).json(),
  /** „Dalej”: a job paused for confirmation goes on. */
  proceed: async (id: string): Promise<JobInfo> => (await request('POST', `/api/assistant/jobs/${encodeURIComponent(id)}/continue`)).json(),
  /** „Popraw”: the paused stage runs again with the correction. */
  correct: async (id: string, text: string): Promise<JobInfo> => (await request('POST', `/api/assistant/jobs/${encodeURIComponent(id)}/correct`, ...jsonBody({ text }))).json(),
  accept: async (id: string): Promise<{ files: string[] }> => (await request('POST', `/api/assistant/jobs/${encodeURIComponent(id)}/accept`)).json(),
  reject: async (id: string): Promise<void> => {
    await request('POST', `/api/assistant/jobs/${encodeURIComponent(id)}/reject`);
  },
};

const setsQuery = (sets?: string[]) => (sets?.length ? `?sets=${encodeURIComponent(sets.join(','))}` : '');

const typePath = (game: string, type: string, rest: string) => `/api/games/${encodeURIComponent(game)}/types/${encodeURIComponent(type)}${rest}`;

/** URLs the browser opens itself (EventSource, <img>). */
export const jobEventsUrl = (id: string) => `${BASE}/api/assistant/jobs/${encodeURIComponent(id)}/events`;
export const previewUrl = (id: string, n: number) => `${BASE}/api/assistant/jobs/${encodeURIComponent(id)}/previews/${n}.png`;
/** A picture among a finished job's changed files (path segments encoded, slashes kept). */
export const jobFileUrl = (id: string, path: string) => `${BASE}/api/assistant/jobs/${encodeURIComponent(id)}/files/${path.split('/').map(encodeURIComponent).join('/')}`;
