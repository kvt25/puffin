// Puffin — storage adapters (vscode-free).
// Free: single puffin-data.json. Pro: Git-native directory layout.

import * as fs from 'fs';
import * as path from 'path';
import { sanitizeRequestExtracts } from './extract';
import { sanitizeRequestSnapshot } from './snapshot';
import { TLCollection, TLEnvironment, HistoryEntry } from './models';

export interface PersistedData {
  version: 1 | 2;
  collections: TLCollection[];
  environments: TLEnvironment[];
  history: HistoryEntry[];
  activeEnvironmentId?: string | null;
}

export const EMPTY_DATA: PersistedData = { version: 1, collections: [], environments: [], history: [] };

/** Default single-file name when no custom path is set. Existing custom paths are left alone. */
export const DEFAULT_DATA_FILENAME = 'puffin-data.json';

export type PersistHint =
  | { kind: 'all' }
  | { kind: 'collection'; collectionId: string }
  | { kind: 'collection-removed'; collectionId: string }
  | { kind: 'collections-order' }
  | { kind: 'environment' }
  | { kind: 'history' }
  | { kind: 'activeEnv' }
  | { kind: 'bulk' };

export interface PersistenceAdapter {
  readonly displayPath: string;
  load(): Promise<PersistedData>;
  persist(data: PersistedData, hint?: PersistHint): Promise<void>;
}

export function normalizeData(parsed: any): PersistedData {
  const collections = Array.isArray(parsed?.collections) ? parsed.collections : [];
  for (const col of collections) sanitizeExtractTree(col?.root);
  return {
    version: parsed?.version === 2 ? 2 : 1,
    collections,
    environments: Array.isArray(parsed?.environments) ? parsed.environments : [],
    history: Array.isArray(parsed?.history) ? parsed.history : [],
    activeEnvironmentId: parsed?.activeEnvironmentId ?? null
  };
}

/** Keep saved extract rules. A missing field stays missing. A corrupt field is dropped. */
function sanitizeExtractTree(node: any): void {
  if (!node || typeof node !== 'object' || !Array.isArray(node.children)) return;
  for (const child of node.children) {
    if (!child || typeof child !== 'object') continue;
    if (child.kind === 'folder') {
      sanitizeExtractTree(child);
      continue;
    }
    sanitizeRequestSnapshot(child);
    if (child.extracts === undefined) continue;
    const cleaned = sanitizeRequestExtracts(child.extracts);
    if (cleaned === undefined) delete child.extracts;
    else child.extracts = cleaned;
  }
}

// ---------------- single file (Free) ----------------

export class SingleFileAdapter implements PersistenceAdapter {
  constructor(private readonly getPath: () => string) {}

  get displayPath(): string {
    try {
      return this.getPath();
    } catch {
      return '';
    }
  }

  async load(): Promise<PersistedData> {
    try {
      const raw = await fs.promises.readFile(this.getPath(), 'utf8');
      return normalizeData(JSON.parse(raw));
    } catch {
      return { ...EMPTY_DATA, collections: [], environments: [], history: [] };
    }
  }

  async persist(data: PersistedData): Promise<void> {
    const p = this.getPath();
    await fs.promises.mkdir(path.dirname(p), { recursive: true });
    await fs.promises.writeFile(p, JSON.stringify({ ...data, version: 1 }, null, 2), 'utf8');
  }
}

// ---------------- directory (Pro, Git-native) ----------------

export interface DirManifest {
  version: 2;
  collectionOrder: string[];
  activeEnvironmentId?: string | null;
}

export function manifestPath(dir: string): string { return path.join(dir, 'manifest.json'); }
export function environmentsPath(dir: string): string { return path.join(dir, 'environments.json'); }
export function historyPath(dir: string): string { return path.join(dir, 'history.json'); }

/** Append gitignore lines that are not already present. Best-effort. */
export async function ensureGitignoreEntries(dir: string, names: string[]): Promise<void> {
  const gi = path.join(dir, '.gitignore');
  try {
    const existing = await fs.promises.readFile(gi, 'utf8').catch(() => '');
    const have = new Set(existing.split('\n').map(line => line.trim()).filter(Boolean));
    const missing = names.filter(name => name && !have.has(name));
    if (!missing.length) return;
    const prefix = existing.length && !existing.endsWith('\n') ? '\n' : '';
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.appendFile(gi, `${prefix}${missing.join('\n')}\n`);
  } catch { /* best effort */ }
}
export function collectionsDir(dir: string): string { return path.join(dir, 'collections'); }
export function collectionPath(dir: string, id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9-_]/g, '_');
  return path.join(collectionsDir(dir), `${safe}.json`);
}

async function readJson(file: string): Promise<any | undefined> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

export class DirectoryAdapter implements PersistenceAdapter {
  constructor(private readonly getDir: () => string) {}

  get displayPath(): string {
    try {
      return this.getDir();
    } catch {
      return '';
    }
  }

  async load(): Promise<PersistedData> {
    const dir = this.getDir();
    const manifest = (await readJson(manifestPath(dir))) as DirManifest | undefined;
    const order = Array.isArray(manifest?.collectionOrder) ? manifest.collectionOrder : [];

    let collections: TLCollection[] = [];
    try {
      const files = await fs.promises.readdir(collectionsDir(dir));
      const byId = new Map<string, TLCollection>();
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const col = (await readJson(path.join(collectionsDir(dir), f))) as TLCollection | undefined;
        if (col && typeof col.id === 'string') byId.set(col.id, col);
      }
      // Preserve manifest order, append unknown files at end
      collections = order.map(id => byId.get(id)).filter((c): c is TLCollection => !!c);
      for (const [id, col] of byId) {
        if (!order.includes(id)) collections.push(col);
      }
      // No manifest yet (fresh dir): fall back to sorted filenames
      if (!manifest && collections.length === 0 && byId.size > 0) {
        collections = [...byId.values()];
      }
    } catch {
      collections = [];
    }

    const envs = (await readJson(environmentsPath(dir))) as TLEnvironment[] | undefined;
    const history = (await readJson(historyPath(dir))) as HistoryEntry[] | undefined;
    return {
      version: 2,
      collections,
      environments: Array.isArray(envs) ? envs : [],
      history: Array.isArray(history) ? history : [],
      activeEnvironmentId: manifest?.activeEnvironmentId ?? null
    };
  }

  async persist(data: PersistedData, hint?: PersistHint): Promise<void> {
    const dir = this.getDir();
    const h = hint || { kind: 'all' as const };

    const writeManifest = async () => {
      const manifest: DirManifest = {
        version: 2,
        collectionOrder: data.collections.map(c => c.id),
        activeEnvironmentId: data.activeEnvironmentId ?? null
      };
      await writeJson(manifestPath(dir), manifest);
    };

    switch (h.kind) {
      case 'collection': {
        const col = data.collections.find(c => c.id === h.collectionId);
        if (col) await writeJson(collectionPath(dir, col.id), col);
        await writeManifest();
        return;
      }
      case 'collection-removed': {
        try {
          await fs.promises.unlink(collectionPath(dir, h.collectionId));
        } catch { /* already gone */ }
        await writeManifest();
        return;
      }
      case 'collections-order':
      case 'activeEnv':
        await writeManifest();
        return;
      case 'environment':
        await writeJson(environmentsPath(dir), data.environments);
        await writeManifest(); // activeEnv may be referenced here
        return;
      case 'history':
        await writeJson(historyPath(dir), data.history);
        return;
      case 'bulk':
      case 'all':
      default: {
        // Write everything (bulk import, migration, fallback)
        await writeJson(environmentsPath(dir), data.environments);
        await writeJson(historyPath(dir), data.history);
        for (const col of data.collections) {
          await writeJson(collectionPath(dir, col.id), col);
        }
        // Prune stale collection files no longer in data
        try {
          const files = await fs.promises.readdir(collectionsDir(dir));
          const live = new Set(data.collections.map(c => `${c.id.replace(/[^a-zA-Z0-9-_]/g, '_')}.json`));
          for (const f of files) {
            if (f.endsWith('.json') && !live.has(f)) {
              await fs.promises.unlink(path.join(collectionsDir(dir), f)).catch(() => undefined);
            }
          }
        } catch { /* dir may not exist yet */ }
        await writeManifest();
        return;
      }
    }
  }
}

// ---------------- mode detection + migration ----------------

export type StorageModeSetting = 'auto' | 'single' | 'multi';
export type ResolvedMode = 'single' | 'directory';

/** Decide single-file vs directory from the custom path + explicit setting. */
export function detectStorageMode(
  customPath: string,
  modeSetting: StorageModeSetting = 'auto'
): ResolvedMode {
  if (modeSetting === 'single') return 'single';
  if (modeSetting === 'multi') return 'directory';
  const p = customPath.trim();
  if (!p) return 'single';
  // Existing directory on disk wins
  try {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return 'directory';
  } catch { /* ignore */ }
  if (p.endsWith('.json')) return 'single';
  // Trailing slash or no extension -> directory
  if (p.endsWith('/') || p.endsWith('\\') || !path.extname(p)) return 'directory';
  return 'single';
}

/** Split a v1 single file into a v2 directory. Returns counts. */
export async function migrateSingleToDirectory(
  singleFilePath: string,
  dirPath: string,
  opts: { backup?: boolean } = {}
): Promise<{ collections: number; environments: number; history: number }> {
  const raw = await fs.promises.readFile(singleFilePath, 'utf8');
  const data = normalizeData(JSON.parse(raw));
  const adapter = new DirectoryAdapter(() => dirPath);
  await adapter.persist({ ...data, version: 2 }, { kind: 'all' });
  if (opts.backup !== false) {
    await fs.promises.copyFile(singleFilePath, `${singleFilePath}.bak`).catch(() => undefined);
  }
  await ensureGitignoreEntries(dirPath, ['history.json', 'run-history.json']);
  return { collections: data.collections.length, environments: data.environments.length, history: data.history.length };
}

/** Merge a v2 directory back into a single DataFile (downgrade/export). */
export async function mergeDirectoryToData(dirPath: string): Promise<PersistedData> {
  const adapter = new DirectoryAdapter(() => dirPath);
  const data = await adapter.load();
  return { ...data, version: 1 };
}
