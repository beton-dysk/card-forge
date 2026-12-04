/** Calls to the studio server (studio/server/app.ts). Errors carry the server's Polish message. */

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
}

export interface Spend {
  enabled: boolean;
  spentUsd: number;
  limitUsd: number;
  note?: string;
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
  undo: async (): Promise<HistoryEntry> => ((await (await request('POST', '/api/undo')).json()) as { undone: HistoryEntry }).undone,
  publish: async (deck: string): Promise<{ deck: string; templates: string[]; files: string[] }> =>
    (await request('POST', '/api/publish', ...jsonBody({ deck }))).json(),
  spend: async (): Promise<Spend> => (await request('GET', '/api/spend')).json(),
};
