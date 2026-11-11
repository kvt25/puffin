import {
  TLCollection, TLEnvironment, HistoryEntry, TLFolder, TLRequest,
  Node, isFolder, genId, SecretEntry, EnvironmentKV, AuthConfig, KV
} from './models';
import {
  PersistenceAdapter, PersistedData, PersistHint,
  SingleFileAdapter, normalizeData, EMPTY_DATA
} from './storage';
import { mergeVariableList } from './extract';
import {
  EnvironmentVariableDraft, ScriptWriteResult, alignEnvironmentVariableKeys,
  applyEnvironmentVariableDrafts, applyScriptEnvironmentWrites, propagateReplacedVariableKeys
} from './envVars';
import { PickedVarSaveResult, isPickedVarName, resolvePickedEnvironment } from './pickedVar';
import { AuthSecretVault, liftPersistedAuthSecrets } from './authSecrets';
export type StoreChangeListener = () => void;

/**
 * JSON-backed store.
 * Persistence is delegated to a PersistenceAdapter:
 * Free = SingleFileAdapter, Pro = DirectoryAdapter (Git-native).
 * Constructor accepts an adapter, an adapter factory, or a legacy
 * file-path resolver for backward compatibility.
 */
export class Store {
  private data: PersistedData = { ...EMPTY_DATA, collections: [], environments: [], history: [] };
  private listeners = new Set<StoreChangeListener>();
  private readonly adapterResolver: () => PersistenceAdapter;
  private authVault?: AuthSecretVault;

  /** Move literal auth secrets into SecretStorage before the data file is written. */
  setAuthVault(vault: AuthSecretVault | undefined): void {
    this.authVault = vault;
  }

  /** Lift any plaintext auth secrets already in memory and save when something changed. */
  async protectAuthSecrets(): Promise<void> {
    if (!this.authVault) return;
    const before = JSON.stringify(this.data);
    await liftPersistedAuthSecrets(this.data, this.authVault);
    if (JSON.stringify(this.data) !== before) await this.persist({ kind: 'bulk' });
  }

  constructor(adapterOrPathResolver: PersistenceAdapter | (() => string) | (() => PersistenceAdapter)) {
    if (typeof adapterOrPathResolver === 'function') {
      const fn = adapterOrPathResolver as () => unknown;
      this.adapterResolver = () => {
        const v = fn();
        if (typeof v === 'string') {
          return new SingleFileAdapter(fn as () => string);
        }
        return v as PersistenceAdapter;
      };
    } else {
      const adapter = adapterOrPathResolver;
      this.adapterResolver = () => adapter;
    }
  }

  readonly onDidChange = (listener: StoreChangeListener): { dispose(): void } => {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  };

  get filePath(): string {
    try {
      return this.adapterResolver().displayPath;
    } catch {
      return '';
    }
  }

  async load(): Promise<void> {
    try {
      this.data = normalizeData(await this.adapterResolver().load());
    } catch {
      this.data = { ...EMPTY_DATA, collections: [], environments: [], history: [] };
    }
    if (alignEnvironmentVariableKeys(this.data.environments)) {
      await this.persist({ kind: 'environment' });
    }
  }

  private async persist(hint?: PersistHint): Promise<void> {
    if (this.authVault) await liftPersistedAuthSecrets(this.data, this.authVault);
    await this.adapterResolver().persist(this.data, hint);
    for (const fn of this.listeners) fn();
  }

  // ----- collections -----
  get collections(): TLCollection[] { return this.data.collections; }

  async addCollection(name: string): Promise<TLCollection> {
    const c: TLCollection = {
      id: genId(), name,
      root: { id: genId(), kind: 'folder', name: '__root__', children: [] },
      envIds: [],
      createdAt: Date.now(), updatedAt: Date.now()
    };
    this.data.collections.push(c);
    await this.persist({ kind: 'collection', collectionId: c.id });
    return c;
  }

  findCollection(id: string): TLCollection | undefined {
    return this.data.collections.find(c => c.id === id);
  }

  /** Locate a node anywhere in the tree. Returns [collection, parent, index]. */
  locate(nodeId: string): { col: TLCollection; parent: TLFolder; index: number } | undefined {
    for (const col of this.data.collections) {
      const stack: TLFolder[] = [col.root];
      while (stack.length) {
        const f = stack.pop()!;
        const idx = f.children.findIndex(ch => ch.id === nodeId);
        if (idx >= 0) return { col, parent: f, index: idx };
        for (const ch of f.children) if (isFolder(ch)) stack.push(ch);
      }
    }
    return undefined;
  }

  findRequest(id: string): { req: TLRequest; col: TLCollection; parent: TLFolder } | undefined {
    const loc = this.locate(id);
    if (!loc) return undefined;
    const n = loc.parent.children[loc.index];
    if (isFolder(n)) return undefined;
    return { req: n, col: loc.col, parent: loc.parent };
  }

  /** Collection root, collection id, or nested folder. */
  findFolder(id: string): { col: TLCollection; folder: TLFolder } | undefined {
    for (const col of this.data.collections) {
      if (col.id === id || col.root.id === id) return { col, folder: col.root };
      const stack: TLFolder[] = [col.root];
      while (stack.length) {
        const f = stack.pop()!;
        for (const ch of f.children) {
          if (isFolder(ch)) {
            if (ch.id === id) return { col, folder: ch };
            stack.push(ch);
          }
        }
      }
    }
    return undefined;
  }

  async renameCollection(col: TLCollection, name: string): Promise<void> {
    col.name = name; col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: col.id });
  }

  /** Link or clear the OpenAPI document used for contract checks. */
  async setOpenApiLink(collectionId: string, specPath: string | undefined): Promise<void> {
    const col = this.findCollection(collectionId);
    if (!col) return;
    if (specPath) col.openapi = { path: specPath };
    else delete col.openapi;
    col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: col.id });
  }

  async deleteCollection(id: string): Promise<void> {
    this.data.collections = this.data.collections.filter(c => c.id !== id);
    await this.persist({ kind: 'collection-removed', collectionId: id });
  }

  /** Place collection `id` immediately before `beforeId`, or at the end when `beforeId` is null. */
  async reorderCollection(id: string, beforeId: string | null): Promise<boolean> {
    if (!moveBefore(this.data.collections, id, beforeId)) return false;
    await this.persist({ kind: 'collections-order' });
    return true;
  }

  async duplicateCollection(id: string): Promise<TLCollection | undefined> {
    const src = this.findCollection(id);
    if (!src) return undefined;
    const copy: TLCollection = JSON.parse(JSON.stringify(src));
    copy.id = genId();
    copy.name = `${src.name} copy`;
    copy.createdAt = copy.updatedAt = Date.now();
    reids(copy.root);
    this.data.collections.push(copy);
    await this.persist({ kind: 'collection', collectionId: copy.id });
    return copy;
  }

  async addChild(parentId: string, node: Node): Promise<void> {
    const found = this.findFolder(parentId);
    if (!found) throw new Error('parent not found');
    found.folder.children.push(node);
    found.col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: found.col.id });
  }

  /**
   * Insert or replace the given requests in one persist.
   * No deletes. Fails without writing when `expectedRevision` is stale or a target id is missing.
   */
  async applyAgentRequests(
    collectionId: string,
    expectedRevision: string,
    writes: { existingId?: string; request: TLRequest }[],
    revisionOf: (col: TLCollection) => string
  ): Promise<
    | { ok: true; revision: string }
    | { ok: false; reason: 'missing-collection' | 'conflict' | 'missing-request'; currentRevision?: string; requestId?: string }
  > {
    const col = this.findCollection(collectionId);
    if (!col) return { ok: false, reason: 'missing-collection' };
    const currentRevision = revisionOf(col);
    if (currentRevision !== expectedRevision) {
      return { ok: false, reason: 'conflict', currentRevision };
    }

    const updates: { parent: TLFolder; index: number; request: TLRequest }[] = [];
    const appends: TLRequest[] = [];
    for (const write of writes) {
      if (write.existingId) {
        const loc = this.locate(write.existingId);
        const node = loc ? loc.parent.children[loc.index] : undefined;
        if (!loc || loc.col.id !== col.id || !node || isFolder(node)) {
          return { ok: false, reason: 'missing-request', requestId: write.existingId, currentRevision };
        }
        updates.push({ parent: loc.parent, index: loc.index, request: write.request });
      } else {
        appends.push(write.request);
      }
    }

    const t = Date.now();
    for (const update of updates) {
      const prev = update.parent.children[update.index] as TLRequest;
      const next: TLRequest = {
        ...prev,
        ...update.request,
        id: prev.id,
        createdAt: prev.createdAt,
        updatedAt: t,
        kind: 'request',
        protocol: 'http'
      };
      // Agent runs and applies do not inherit scripts or non-HTTP config.
      delete next.scripts;
      delete next.ws;
      delete next.sse;
      delete next.grpc;
      update.parent.children[update.index] = next;
    }
    for (const req of appends) {
      const created: TLRequest = {
        ...req,
        createdAt: t,
        updatedAt: t,
        kind: 'request',
        protocol: 'http'
      };
      delete created.scripts;
      delete created.ws;
      delete created.sse;
      delete created.grpc;
      col.root.children.push(created);
    }
    col.updatedAt = t;
    await this.persist({ kind: 'collection', collectionId: col.id });
    return { ok: true, revision: revisionOf(col) };
  }

  async updateRequest(req: TLRequest): Promise<void> {
    const loc = this.locate(req.id);
    if (!loc) return;
    if (isFolder(loc.parent.children[loc.index])) return;
    req.updatedAt = Date.now();
    loc.parent.children[loc.index] = req;
    loc.col.updatedAt = Date.now();
    await this.persist();
  }

  async renameNode(id: string, name: string): Promise<void> {
    const loc = this.locate(id);
    if (!loc) return;
    const n = loc.parent.children[loc.index];
    n.name = name;
    if (!isFolder(n)) n.updatedAt = Date.now();
    else loc.col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: loc.col.id });
  }

  async duplicateNode(id: string): Promise<void> {
    const loc = this.locate(id);
    if (!loc) return;
    const copy: Node = JSON.parse(JSON.stringify(loc.parent.children[loc.index]));
    assignIds(copy);
    copy.name = `${copy.name} copy`;
    loc.parent.children.splice(loc.index + 1, 0, copy);
    loc.col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: loc.col.id });
  }

  async deleteNode(id: string): Promise<void> {
    const loc = this.locate(id);
    if (!loc) return;
    loc.parent.children.splice(loc.index, 1);
    loc.col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: loc.col.id });
  }

  async moveNode(id: string, destColId: string, destParentId: string | null, atIndex?: number): Promise<boolean> {
    const loc = this.locate(id);
    const destCol = this.findCollection(destColId);
    if (!loc || !destCol) return false;

    let destFolder: TLFolder;
    if (destParentId) {
      const found = this.findFolder(destParentId);
      if (!found || found.col.id !== destColId) return false;
      destFolder = found.folder;
    } else {
      destFolder = destCol.root;
    }

    const node = loc.parent.children[loc.index];
    if (isFolder(node) && (node.id === destFolder.id || containsFolder(node, destFolder))) {
      return false;
    }

    const srcColId = loc.col.id;
    loc.parent.children.splice(loc.index, 1);
    let idx = atIndex;
    if (idx === undefined || idx > destFolder.children.length) {
      destFolder.children.push(node);
    } else {
      if (loc.parent === destFolder && loc.index < idx) idx -= 1;
      destFolder.children.splice(Math.max(0, idx), 0, node);
    }
    loc.col.updatedAt = destCol.updatedAt = Date.now();
    if (srcColId === destCol.id) {
      await this.persist({ kind: 'collection', collectionId: destCol.id });
    } else {
      // Cross-collection move touches two files; bulk keeps both in sync.
      await this.persist({ kind: 'bulk' });
    }
    return true;
  }

  // ----- environments -----
  get environments(): TLEnvironment[] { return this.data.environments; }

  async addEnvironment(name: string, variables: EnvironmentKV[] = []): Promise<TLEnvironment> {
    const e: TLEnvironment = { id: genId(), name, variables, secretVariables: [], createdAt: Date.now(), updatedAt: Date.now() };
    this.data.environments.push(e);
    alignEnvironmentVariableKeys(this.data.environments);
    await this.persist({ kind: 'environment' });
    return e;
  }

  findEnvironment(id: string | null | undefined): TLEnvironment | undefined {
    return this.data.environments.find(e => e.id === id);
  }

  async updateEnvironment(env: TLEnvironment): Promise<void> {
    const current = this.findEnvironment(env.id);
    if (!current) return;
    if (current !== env) {
      propagateReplacedVariableKeys(this.data.environments, current, env);
      current.name = env.name;
      current.variables = env.variables;
      current.secretVariables = env.secretVariables ?? [];
    }
    alignEnvironmentVariableKeys(this.data.environments);
    current.updatedAt = Date.now();
    await this.persist({ kind: 'environment' });
  }

  /**
   * Save the variable editor for one environment.
   * The name is shared; the value stays on this environment.
   * `loadedKeys` is what that editor was showing — keys added elsewhere since
   * then are kept. Omit it when `drafts` is the full list.
   */
  /** Collection-scoped extract writes. Existing keys are updated; new keys are appended. */
  async applyCollectionVarWrites(collectionId: string, setVars: Record<string, string>): Promise<void> {
    const col = this.findCollection(collectionId);
    if (!col) return;
    const keys = Object.keys(setVars || {}).filter(key => key);
    if (!keys.length) return;
    col.variables = mergeVariableList(col.variables, setVars);
    col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: col.id });
  }

  async applyScriptWrites(
    envId: string,
    setVars: Record<string, string>,
    unsetVars: string[]
  ): Promise<ScriptWriteResult> {
    const result = applyScriptEnvironmentWrites(this.data.environments, envId, setVars, unsetVars);
    const changed = result.secretWrites.length || result.secretDeletes.length
      || Object.keys(setVars || {}).length || (unsetVars || []).length;
    if (changed) await this.persist({ kind: 'environment' });
    return result;
  }

  /**
   * Save the value chosen in the response viewer.
   * Environment scope writes the active environment (creating and activating
   * one when none is active). Collection scope writes that collection only.
   * Secret-looking names follow the same Secret Storage path as script writes.
   */
  async savePickedVariable(input: {
    name: string;
    value: string;
    scope: 'environment' | 'collection';
    collectionId?: string;
  }): Promise<PickedVarSaveResult> {
    const scope = input.scope === 'collection' ? 'collection' : 'environment';
    const empty: PickedVarSaveResult = {
      scope,
      createdEnvironment: false,
      activatedEnvironment: false,
      secretWrites: []
    };
    const name = (input.name || '').trim();
    if (!isPickedVarName(name)) return empty;
    const value = String(input.value ?? '');
    if (scope === 'collection') {
      const col = input.collectionId ? this.findCollection(input.collectionId) : undefined;
      if (!col) return empty;
      await this.applyCollectionVarWrites(col.id, { [name]: value });
      return { ...empty, collectionId: col.id };
    }
    const choice = resolvePickedEnvironment(this.environments, this.activeEnvironmentId);
    let envId = choice.envId;
    let created = false;
    if (choice.createName) {
      const env = await this.addEnvironment(choice.createName);
      envId = env.id;
      created = true;
    }
    if (!envId) return empty;
    let activated = false;
    if (choice.activate) {
      await this.saveActiveEnvironment(envId);
      activated = true;
    }
    const written = await this.applyScriptWrites(envId, { [name]: value }, []);
    return {
      scope: 'environment',
      envId,
      createdEnvironment: created,
      activatedEnvironment: activated,
      secretWrites: written.secretWrites
    };
  }

  /** Collection id edits the collection. Any other id edits that folder. */
  async updateInheritedSettings(
    id: string,
    patch: { auth?: AuthConfig | null; headers?: KV[]; variables?: KV[] }
  ): Promise<void> {
    const col = this.findCollection(id);
    if (col) {
      if (patch.auth !== undefined) col.auth = patch.auth || undefined;
      if (patch.headers) col.headers = patch.headers;
      if (patch.variables) col.variables = patch.variables;
      col.updatedAt = Date.now();
      await this.persist({ kind: 'collection', collectionId: col.id });
      return;
    }
    const found = this.findFolder(id);
    if (!found) return;
    if (patch.auth !== undefined) found.folder.auth = patch.auth || undefined;
    if (patch.headers) found.folder.headers = patch.headers;
    if (patch.variables) found.folder.variables = patch.variables;
    found.col.updatedAt = Date.now();
    await this.persist({ kind: 'collection', collectionId: found.col.id });
  }

  async saveEnvironmentVariables(
    envId: string,
    drafts: EnvironmentVariableDraft[],
    secretVariables: SecretEntry[] = [],
    loadedKeys?: string[],
    auth?: AuthConfig | null
  ): Promise<void> {
    const env = this.findEnvironment(envId);
    if (!env) return;
    applyEnvironmentVariableDrafts(this.data.environments, envId, drafts, secretVariables, loadedKeys);
    if (auth !== undefined) env.auth = auth && auth.type !== 'none' ? auth : undefined;
    env.updatedAt = Date.now();
    await this.persist({ kind: 'environment' });
  }

  async deleteEnvironment(id: string): Promise<void> {
    this.data.environments = this.data.environments.filter(e => e.id !== id);
    for (const c of this.data.collections) c.envIds = c.envIds.filter(x => x !== id);
    if (this.data.activeEnvironmentId === id) this.data.activeEnvironmentId = null;
    await this.persist({ kind: 'bulk' });
  }

  async duplicateEnvironment(id: string): Promise<TLEnvironment | undefined> {
    const src = this.findEnvironment(id);
    if (!src) return undefined;
    const copy: TLEnvironment = JSON.parse(JSON.stringify(src));
    copy.id = genId(); copy.name = `${src.name} copy`;
    copy.createdAt = copy.updatedAt = Date.now();
    this.data.environments.push(copy);
    alignEnvironmentVariableKeys(this.data.environments);
    await this.persist({ kind: 'environment' });
    return copy;
  }

  async linkEnvironment(collectionId: string, envId: string): Promise<void> {
    const c = this.findCollection(collectionId);
    if (c && !c.envIds.includes(envId)) {
      c.envIds.push(envId); c.updatedAt = Date.now();
      await this.persist({ kind: 'collection', collectionId: c.id });
    }
  }

  get activeEnvironmentId(): string | null { return this.data.activeEnvironmentId ?? null; }
  setActiveEnvironment(id: string | null): void { this.data.activeEnvironmentId = id; }
  async saveActiveEnvironment(id: string | null): Promise<void> {
    this.setActiveEnvironment(id);
    await this.persist({ kind: 'activeEnv' });
  }

  // ----- secrets -----
  setSecrets(env: TLEnvironment, entries: SecretEntry[]): void {
    env.secretVariables = entries;
  }

  // ----- bulk import -----
  async insertImported(cols: TLCollection[], envs: TLEnvironment[]): Promise<void> {
    this.data.collections.push(...cols);
    this.data.environments.push(...envs);
    alignEnvironmentVariableKeys(this.data.environments);
    await this.persist({ kind: 'bulk' });
  }

  // ----- history -----
  get history(): HistoryEntry[] { return this.data.history; }

  async pushHistory(entry: HistoryEntry): Promise<void> {
    this.data.history.unshift(entry);
    if (this.data.history.length > 500) this.data.history.length = 500;
    await this.persist({ kind: 'history' });
  }

  async clearHistory(): Promise<void> {
    this.data.history = [];
    await this.persist({ kind: 'history' });
  }

  async deleteHistoryEntry(id: string): Promise<void> {
    this.data.history = this.data.history.filter(h => h.id !== id);
    await this.persist({ kind: 'history' });
  }
}

function reids(f: TLFolder): void {
  f.id = genId();
  for (const ch of f.children) {
    if (isFolder(ch)) reids(ch); else ch.id = genId();
  }
}

function assignIds(n: Node): void {
  if (isFolder(n)) reids(n); else n.id = genId();
}

/** Move `id` so it sits immediately before `beforeId` (or at the end if `beforeId` is null). */
export function moveBefore<T extends { id: string }>(items: T[], id: string, beforeId: string | null): boolean {
  const from = items.findIndex(x => x.id === id);
  if (from < 0) return false;
  const currentNext = from + 1 < items.length ? items[from + 1].id : null;
  if (beforeId === id || currentNext === beforeId) return false;
  if (beforeId !== null && !items.some(x => x.id === beforeId)) return false;
  const [item] = items.splice(from, 1);
  if (beforeId === null) {
    items.push(item);
  } else {
    const to = items.findIndex(x => x.id === beforeId);
    if (to < 0) {
      items.splice(from, 0, item);
      return false;
    }
    items.splice(to, 0, item);
  }
  return true;
}

function containsFolder(folder: TLFolder, maybeInside: TLFolder): boolean {
  if (folder.id === maybeInside.id) return true;
  for (const ch of folder.children) {
    if (isFolder(ch) && containsFolder(ch, maybeInside)) return true;
  }
  return false;
}
