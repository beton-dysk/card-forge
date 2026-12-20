/**
 * The studio workspace (CF_STUDIO_DIR): a card library (templates/, decks/, icons/) plus
 * uploads/ (reference pictures, always private).
 *
 * Every write and delete first snapshots the previous state into
 * `.history/<stamp>/` (`change.json` plus the old content as `previous`), so the last
 * change can be undone (repeatedly, newest first). Writes are atomic (temporary file +
 * rename) and serialised.
 *
 * Changes made inside `group(fn)` (e.g. a game import) share a group id: one undo undoes
 * all of them.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  checkPath,
  LIBRARY_WORKSPACE_DIRS,
  resolvePath,
  sizeLimit,
  StudioError,
  WORKSPACE_DIRS,
  type CheckedPath,
} from './paths.ts';

export interface WorkspaceFile {
  /** Relative path, e.g. decks/my-deck/deck.yaml. */
  path: string;
  size: number;
  /** Modification time, seconds since the epoch (like `stat -c %Y`). */
  mtime: number;
}

/** The published-library index format (docker/published-index.sh). */
export interface LibraryIndex {
  generated: number;
  files: WorkspaceFile[];
}

export type ChangeAction = 'create' | 'update' | 'delete';

export interface HistoryEntry {
  /** Snapshot directory name under .history/ (sortable: newest last). */
  id: string;
  path: string;
  action: ChangeAction;
  /** ISO time of the change. */
  at: string;
  /** Changes of one operation (e.g. a game import) share a group: undo undoes them together. */
  group?: string;
}

/** An undone change; a group lists every path it restored (`paths`, newest first). */
export interface UndoneEntry extends HistoryEntry {
  paths: string[];
}

export interface WriteOptions {
  /** Snapshot the previous state into .history/ (default true). */
  history?: boolean;
  /** Size limit for a generated file, instead of the limit of its kind, bytes. */
  maxBytes?: number;
}

export interface WorkspaceLimits {
  maxTextBytes: number;
  maxUploadBytes: number;
  /** Snapshots kept in .history/ (oldest are pruned). */
  maxHistory?: number;
}

export const HISTORY_DIR = '.history';

const formatSize = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${Math.ceil(n / 1024)} KB`);

let stampCounter = 0;

/** The group of the changes being made (set by Workspace.group). */
const currentGroup = new AsyncLocalStorage<string>();

/** Sortable snapshot id: UTC time with milliseconds plus a counter. */
function stamp(now: Date): string {
  stampCounter = (stampCounter + 1) % 1_000_000;
  return `${now.toISOString().replace(/[-:]/g, '').replace('.', '-')}-${String(stampCounter).padStart(6, '0')}`;
}

export class Workspace {
  readonly root: string;
  readonly limits: Required<WorkspaceLimits>;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly clock: () => Date;

  constructor(root: string, limits: WorkspaceLimits, clock: () => Date = () => new Date()) {
    this.root = root;
    this.limits = { maxHistory: 200, ...limits };
    this.clock = clock;
  }

  /** Creates the workspace directories (owned by the server's user, 1000:100 in the container). */
  async init(): Promise<void> {
    for (const dir of [...WORKSPACE_DIRS, HISTORY_DIR]) await mkdir(join(this.root, dir), { recursive: true });
  }

  /** Runs `fn` after every earlier mutation finished. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs `fn` with every snapshot it causes in one group, so one undo undoes all of them.
   * A nested call joins the outer group.
   */
  group<T>(fn: () => Promise<T>): Promise<T> {
    if (currentGroup.getStore() !== undefined) return fn();
    return currentGroup.run(randomUUID(), fn);
  }

  /** Regular files under the given top-level directories; hidden names and symlinks are skipped. */
  async list(dirs: readonly string[] = WORKSPACE_DIRS): Promise<WorkspaceFile[]> {
    const out: WorkspaceFile[] = [];
    const walk = async (rel: string): Promise<void> => {
      let names: string[];
      try {
        names = await readdir(join(this.root, rel));
      } catch {
        return;
      }
      for (const name of names.sort()) {
        if (name.startsWith('.') || /[\u0000-\u001f\u007f\\]/.test(name)) continue;
        const childRel = `${rel}/${name}`;
        const info = await lstat(join(this.root, childRel)).catch(() => null);
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) await walk(childRel);
        else if (info.isFile()) out.push({ path: childRel, size: info.size, mtime: Math.floor(info.mtimeMs / 1000) });
      }
    };
    for (const dir of dirs) {
      const info = await lstat(join(this.root, dir)).catch(() => null);
      if (info?.isDirectory()) await walk(dir);
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** index.json in the format of docker/published-index.sh (library directories only, never uploads/). */
  async index(): Promise<LibraryIndex> {
    return { generated: Math.floor(this.clock().getTime() / 1000), files: await this.list(LIBRARY_WORKSPACE_DIRS) };
  }

  async has(path: string): Promise<boolean> {
    try {
      await resolvePath(this.root, checkPath(path));
      return true;
    } catch (err) {
      if (err instanceof StudioError && err.status === 404) return false;
      throw err;
    }
  }

  async read(path: string): Promise<{ data: Buffer; checked: CheckedPath; mtime: number }> {
    const checked = checkPath(path);
    const { abs } = await resolvePath(this.root, checked);
    const [data, info] = await Promise.all([readFile(abs), lstat(abs)]);
    return { data, checked, mtime: Math.floor(info.mtimeMs / 1000) };
  }

  async readText(path: string): Promise<string> {
    return (await this.read(path)).data.toString('utf8');
  }

  /**
   * Writes a file (creating directories), after snapshotting the previous version. Generated
   * files (`history: false`, e.g. compiled card type templates) are not snapshotted: they are
   * rebuilt from their sources, and „Cofnij” should undo the user's own changes.
   */
  async write(path: string, data: Buffer | string, opts: WriteOptions = {}): Promise<{ path: string; action: ChangeAction }> {
    const checked = checkPath(path);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const limit = opts.maxBytes ?? sizeLimit(checked.kind, this.limits);
    if (bytes.length > limit) throw new StudioError(413, `Plik jest za duży (limit ${formatSize(limit)}).`);
    return this.serial(async () => {
      const { abs, exists } = await resolvePath(this.root, checked, { allowMissing: true });
      await mkdir(dirname(abs), { recursive: true });
      // Directories may have been created just now: check the whole path again.
      await resolvePath(this.root, checked, { allowMissing: true });
      const action: ChangeAction = exists ? 'update' : 'create';
      if (opts.history !== false) await this.snapshot(checked.path, action, exists ? abs : null);
      const tmp = join(dirname(abs), `.${checked.segments.at(-1)}.tmp-${process.pid}-${Date.now()}`);
      await writeFile(tmp, bytes);
      await rename(tmp, abs);
      return { path: checked.path, action };
    });
  }

  /** Deletes a file, after snapshotting it (`history: false`: generated files, no snapshot). */
  async remove(path: string, opts: WriteOptions = {}): Promise<{ path: string }> {
    const checked = checkPath(path);
    return this.serial(async () => {
      const { abs } = await resolvePath(this.root, checked);
      if (opts.history !== false) await this.snapshot(checked.path, 'delete', abs);
      await rm(abs);
      return { path: checked.path };
    });
  }

  private async snapshot(path: string, action: ChangeAction, previousFile: string | null): Promise<void> {
    const now = this.clock();
    const dir = join(this.root, HISTORY_DIR, stamp(now));
    await mkdir(dir, { recursive: true });
    if (previousFile) await writeFile(join(dir, 'previous'), await readFile(previousFile));
    const group = currentGroup.getStore();
    const entry: Omit<HistoryEntry, 'id'> = { path, action, at: now.toISOString(), ...(group !== undefined ? { group } : {}) };
    await writeFile(join(dir, 'change.json'), `${JSON.stringify(entry)}\n`);
    await this.prune();
  }

  private async snapshotIds(): Promise<string[]> {
    const names = await readdir(join(this.root, HISTORY_DIR)).catch(() => [] as string[]);
    return names.filter((n) => /^\d{8}T\d{6}-\d{3}Z-\d{6}$/.test(n)).sort();
  }

  private async prune(): Promise<void> {
    const ids = await this.snapshotIds();
    for (const id of ids.slice(0, Math.max(0, ids.length - this.limits.maxHistory))) {
      await rm(join(this.root, HISTORY_DIR, id), { recursive: true, force: true });
    }
  }

  /** Recorded changes, newest first. */
  async history(limit = 50): Promise<HistoryEntry[]> {
    const ids = (await this.snapshotIds()).reverse().slice(0, limit);
    const out: HistoryEntry[] = [];
    for (const id of ids) {
      const entry = await this.readEntry(id);
      if (entry) out.push(entry);
    }
    return out;
  }

  private async readEntry(id: string): Promise<HistoryEntry | null> {
    try {
      const raw = JSON.parse(await readFile(join(this.root, HISTORY_DIR, id, 'change.json'), 'utf8')) as Omit<HistoryEntry, 'id'> & { group?: unknown };
      if (typeof raw.path !== 'string' || !['create', 'update', 'delete'].includes(raw.action)) return null;
      return { id, path: raw.path, action: raw.action, at: String(raw.at), ...(typeof raw.group === 'string' ? { group: raw.group } : {}) };
    } catch {
      return null;
    }
  }

  /**
   * Undoes the newest change: restores the previous content (update, delete) or removes the
   * created file (create), then drops the snapshot. A change of a group undoes every newer
   * change of that group with it. Returns the undone change (the newest), or null.
   */
  undo(): Promise<UndoneEntry | null> {
    return this.serial(async () => {
      const ids = await this.snapshotIds();
      const first = ids.at(-1);
      if (!first) return null;
      const head = await this.undoOne(first);
      const paths = [head.path];
      if (head.group !== undefined) {
        for (const id of ids.slice(0, -1).reverse()) {
          const entry = await this.readEntry(id);
          if (entry?.group !== head.group) break;
          paths.push((await this.undoOne(id)).path);
        }
      }
      return { ...head, paths };
    });
  }

  private async undoOne(id: string): Promise<HistoryEntry> {
    const dir = join(this.root, HISTORY_DIR, id);
    const entry = await this.readEntry(id);
    if (!entry) {
      await rm(dir, { recursive: true, force: true });
      throw new StudioError(500, 'Uszkodzony wpis historii; usunięto go.');
    }
    const checked = checkPath(entry.path);
    const { abs, exists } = await resolvePath(this.root, checked, { allowMissing: true });
    if (entry.action === 'create') {
      if (exists) await rm(abs);
    } else {
      await mkdir(dirname(abs), { recursive: true });
      await resolvePath(this.root, checked, { allowMissing: true });
      const tmp = join(dirname(abs), `.${checked.segments.at(-1)}.undo-${process.pid}-${Date.now()}`);
      await writeFile(tmp, await readFile(join(dir, 'previous')));
      await rename(tmp, abs);
    }
    await rm(dir, { recursive: true, force: true });
    return entry;
  }
}
