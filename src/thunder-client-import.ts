import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AuthConfig, EnvironmentKV, HTTP_METHODS, HttpMethod, KV, RequestBody,
  TLCollection, TLEnvironment, TLFolder, TLRequest, genId, now
} from './models';
import { ImportSummary } from './postman-import';

export interface ThunderClientImport {
  collections: TLCollection[];
  environments: TLEnvironment[];
  summary: ImportSummary;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function ts(v: unknown): number {
  if (typeof v === 'string' || typeof v === 'number') {
    const n = Date.parse(String(v));
    if (!Number.isNaN(n)) return n;
  }
  return now();
}

function methodOf(v: unknown): HttpMethod {
  const m = str(v, 'GET').toUpperCase();
  for (const known of HTTP_METHODS) {
    if (known === m) return known;
  }
  return 'GET';
}

function skipDefaultHeader(name: string, value: string): boolean {
  const n = name.toLowerCase();
  if (n === 'user-agent' && /thunder client/i.test(value)) return true;
  return false;
}

function mapHeaders(raw: unknown): KV[] {
  if (!Array.isArray(raw)) return [];
  const out: KV[] = [];
  for (const row of raw) {
    if (!isRecord(row)) continue;
    const key = str(row.name || row.key);
    const value = str(row.value);
    if (!key) continue;
    if (skipDefaultHeader(key, value)) continue;
    out.push({ key, value, enabled: row.isDisabled !== true });
  }
  return out;
}

function mapForm(raw: unknown): KV[] {
  if (!Array.isArray(raw)) return [];
  const out: KV[] = [];
  for (const row of raw) {
    if (!isRecord(row)) continue;
    const key = str(row.name || row.key);
    if (!key) continue;
    out.push({ key, value: str(row.value), enabled: row.isDisabled !== true });
  }
  return out;
}

function mapBody(raw: unknown): RequestBody | undefined {
  if (!isRecord(raw)) return undefined;
  const type = str(raw.type, 'none').toLowerCase();
  const form = mapForm(raw.form);
  let text = '';
  if (Array.isArray(raw.raw)) text = raw.raw.map(x => str(x)).join('\n');
  else text = str(raw.raw);

  if (type === 'formurlencoded' || type === 'form' || type === 'urlencoded') {
    return { mode: 'form', form };
  }
  if (type === 'json') return { mode: 'json', text };
  if (type === 'xml') return { mode: 'xml', text };
  if (type === 'graphql') return { mode: 'graphql', text };
  if (type === 'binary' || type === 'file') return { mode: 'binary', binaryPath: text };
  if (type === 'text' || type === 'raw') return { mode: 'text', text };
  if (text) return { mode: 'json', text };
  return undefined;
}

function mapAuth(raw: unknown): AuthConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const type = str(raw.type, 'none').toLowerCase();
  if (type === 'basic' && isRecord(raw.basic)) {
    return {
      type: 'basic',
      basic: { username: str(raw.basic.username), password: str(raw.basic.password) }
    };
  }
  if (type === 'bearer') {
    const token = typeof raw.bearer === 'string'
      ? raw.bearer
      : isRecord(raw.bearer) ? str(raw.bearer.token) : '';
    return { type: 'bearer', bearer: { token } };
  }
  if (type === 'oauth2' && isRecord(raw.oauth2)) {
    const grantRaw = str(raw.oauth2.grantType, 'client_credentials');
    const grantType = grantRaw === 'authorization_code' || grantRaw === 'password'
      ? grantRaw
      : 'client_credentials';
    return {
      type: 'oauth2',
      oauth2: {
        grantType,
        accessTokenUrl: str(raw.oauth2.tokenUrl || raw.oauth2.accessTokenUrl),
        authorizationUrl: str(raw.oauth2.authUrl || raw.oauth2.authorizationUrl) || undefined,
        clientId: str(raw.oauth2.clientId) || undefined,
        clientSecret: str(raw.oauth2.clientSecret) || undefined,
        scope: str(raw.oauth2.scope) || undefined,
        username: str(raw.oauth2.username) || undefined,
        password: str(raw.oauth2.password) || undefined
      }
    };
  }
  return undefined;
}

function applyPathParams(url: string, params: unknown): { url: string; query: KV[] } {
  const query: KV[] = [];
  let out = url;
  if (!Array.isArray(params)) return { url: out, query };
  for (const row of params) {
    if (!isRecord(row)) continue;
    const name = str(row.name);
    if (!name) continue;
    const value = str(row.value);
    const enabled = row.isDisabled !== true;
    if (row.isPath === true) {
      out = out.split('{' + name + '}').join(value);
    } else {
      query.push({ key: name, value, enabled });
    }
  }
  return { url: out, query };
}

function mapRequest(raw: Record<string, unknown>): TLRequest {
  const { url, query } = applyPathParams(str(raw.url), raw.params);
  const createdAt = ts(raw.created);
  const updatedAt = ts(raw.modified);
  return {
    id: genId(),
    name: str(raw.name, url || 'Request'),
    method: methodOf(raw.method),
    url,
    headers: mapHeaders(raw.headers),
    queryParams: query,
    body: mapBody(raw.body),
    auth: mapAuth(raw.auth),
    scripts: { preRequest: [], test: [] },
    createdAt, updatedAt
  };
}

function emptySummary(): ImportSummary {
  return { collections: 0, folders: 0, requests: 0, environments: 0, notes: [] };
}

function collectionShell(name: string): TLCollection {
  return {
    id: genId(),
    name,
    root: { id: genId(), kind: 'folder', name: '__root__', children: [] },
    envIds: [],
    createdAt: now(),
    updatedAt: now()
  };
}

/** Activity file is a request array. Collection export has folders + requests. */
export function importThunderClientJson(raw: unknown, fallbackName: string): ThunderClientImport {
  const summary = emptySummary();
  const collections: TLCollection[] = [];
  const environments: TLEnvironment[] = [];

  if (Array.isArray(raw)) {
    const reqs = raw.filter(isRecord);
    if (reqs.length && ('url' in reqs[0] || 'method' in reqs[0])) {
      const col = collectionShell(fallbackName);
      for (const r of reqs) {
        col.root.children.push(mapRequest(r));
        summary.requests++;
      }
      collections.push(col);
      summary.collections++;
      return { collections, environments, summary };
    }
    for (const item of reqs) {
      const one = importThunderClientJson(item, fallbackName);
      collections.push(...one.collections);
      environments.push(...one.environments);
      summary.collections += one.summary.collections;
      summary.folders += one.summary.folders;
      summary.requests += one.summary.requests;
      summary.environments += one.summary.environments;
      summary.notes.push(...one.summary.notes);
    }
    return { collections, environments, summary };
  }

  if (!isRecord(raw)) {
    summary.notes.push('Skipped unrecognized Thunder Client JSON.');
    return { collections, environments, summary };
  }

  if (Array.isArray(raw.values) || Array.isArray(raw.data) || Array.isArray(raw.variables)) {
    const rowsUnknown = raw.values ?? raw.data ?? raw.variables;
    const rows = Array.isArray(rowsUnknown) ? rowsUnknown : [];
    const vars: EnvironmentKV[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const key = str(row.name || row.key);
      if (!key) continue;
      vars.push({ key, value: str(row.value), enabled: row.isDisabled !== true && row.enabled !== false });
    }
    environments.push({
      id: genId(),
      name: str(raw.name, 'Imported environment'),
      variables: vars,
      secretVariables: [],
      createdAt: now(),
      updatedAt: now()
    });
    summary.environments++;
    return { collections, environments, summary };
  }

  const colName = str(raw.collectionName || raw.name, fallbackName);
  const col = collectionShell(colName);
  const folders = new Map<string, TLFolder>();
  const folderRows = Array.isArray(raw.folders) ? raw.folders : [];
  for (const f of folderRows) {
    if (!isRecord(f)) continue;
    const id = str(f._id || f.id);
    if (!id) continue;
    const folder: TLFolder = { id: genId(), kind: 'folder', name: str(f.name, 'Folder'), children: [] };
    folders.set(id, folder);
    summary.folders++;
  }
  for (const f of folderRows) {
    if (!isRecord(f)) continue;
    const id = str(f._id || f.id);
    const folder = folders.get(id);
    if (!folder) continue;
    const parentId = str(f.containerId || f.parentId);
    const parent = parentId ? folders.get(parentId) : undefined;
    if (parent) parent.children.push(folder);
    else col.root.children.push(folder);
  }

  const reqRows = Array.isArray(raw.requests) ? raw.requests : [];
  for (const r of reqRows) {
    if (!isRecord(r)) continue;
    const req = mapRequest(r);
    const parentId = str(r.containerId);
    const parent = parentId ? folders.get(parentId) : undefined;
    if (parent) parent.children.push(req);
    else col.root.children.push(req);
    summary.requests++;
  }

  if (summary.requests === 0 && summary.folders === 0) {
    summary.notes.push(`No requests in "${colName}".`);
    return { collections, environments, summary };
  }
  collections.push(col);
  summary.collections++;
  return { collections, environments, summary };
}

export function thunderClientStorageDirs(): string[] {
  const home = os.homedir();
  const appData = process.env.APPDATA;
  const candidates = [
    path.join(home, 'Library/Application Support/Code/User/globalStorage/rangav.vscode-thunder-client'),
    path.join(home, 'Library/Application Support/Code - Insiders/User/globalStorage/rangav.vscode-thunder-client'),
    path.join(home, 'Library/Application Support/Cursor/User/globalStorage/rangav.vscode-thunder-client'),
    path.join(home, 'Library/Application Support/VSCodium/User/globalStorage/rangav.vscode-thunder-client'),
    path.join(home, '.config/Code/User/globalStorage/rangav.vscode-thunder-client')
  ];
  if (appData) {
    candidates.push(path.join(appData, 'Code/User/globalStorage/rangav.vscode-thunder-client'));
  }
  return candidates.filter(dir => {
    try { return fs.statSync(dir).isDirectory(); }
    catch { return false; }
  });
}

function readJsonFile(file: string): unknown | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function importThunderClientFromDisk(): ThunderClientImport {
  const summary = emptySummary();
  const collections: TLCollection[] = [];
  const environments: TLEnvironment[] = [];
  const dirs = thunderClientStorageDirs();
  if (!dirs.length) {
    summary.notes.push('Thunder Client storage folder not found.');
    return { collections, environments, summary };
  }

  const merge = (part: ThunderClientImport) => {
    collections.push(...part.collections);
    environments.push(...part.environments);
    summary.collections += part.summary.collections;
    summary.folders += part.summary.folders;
    summary.requests += part.summary.requests;
    summary.environments += part.summary.environments;
    summary.notes.push(...part.summary.notes);
  };

  for (const dir of dirs) {
    const activity = readJsonFile(path.join(dir, 'thunderActivity.json'));
    if (activity !== undefined) merge(importThunderClientJson(activity, 'Thunder Client'));

    const colFile = readJsonFile(path.join(dir, 'thunderCollection.json'));
    if (colFile !== undefined) merge(importThunderClientJson(colFile, 'Thunder Client Collection'));

    const envFile = readJsonFile(path.join(dir, 'thunderEnvironment.json'));
    if (envFile !== undefined) merge(importThunderClientJson(envFile, 'Thunder Client Env'));

    const colDir = path.join(dir, 'collections');
    try {
      for (const name of fs.readdirSync(colDir)) {
        if (!name.endsWith('.json')) continue;
        const parsed = readJsonFile(path.join(colDir, name));
        if (parsed !== undefined) merge(importThunderClientJson(parsed, name.replace(/\.json$/, '')));
      }
    } catch {
      /* no collections dir */
    }
  }

  if (!summary.requests && !summary.environments) {
    summary.notes.push('No Thunder Client requests or environments found.');
  }
  return { collections, environments, summary };
}
