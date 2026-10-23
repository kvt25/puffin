// Turns route changes into a puffin.draftBundle.v1 bundle and stages it.
// Shared by the `puffin.draftFromChanges` command and the `puffin_draftFromChanges` LM tool.

import { collectionRevision } from '../agent/safety';
import { DraftBundle, DraftCase, DraftCheck, DraftKV, SCHEMA_VERSION } from '../agent/schema';
import { HttpMethod, isFolder, KV, RequestAssertion, TLCollection, TLFolder, TLRequest } from '../models';
import { detectRouteChanges } from './changes';
import { parseUnifiedDiff } from './diff';
import { matchSavedRequests, toPuffinPath } from './paths';
import { FieldType, RouteChange, RouteDef, SkippedFile, SourceMap } from './types';

export const ROUTE_DRAFT_BUNDLE_ID = 'puffin-route-diff';

const MAX_CASES = 25;
const MAX_KEY = 72;
const NO_CHANGES = 'No route changes found.';
const DELETES_ONLY = 'No added or changed routes. Deleted routes are reported, not staged.';
const BASE_URL_INPUT = {
  key: 'baseUrl',
  label: 'Base URL',
  description: 'Origin of the changed service, e.g. http://localhost:8080.',
  required: true,
  secret: false
};

export interface DraftFromDiffInput {
  diff: string;
  collection: TLCollection;
  sources?: SourceMap;
  bridge?: { stageDraft(raw: unknown): Record<string, unknown> };
}

export interface StagedRouteCase {
  caseKey: string;
  operation: 'add' | 'update';
  method: HttpMethod;
  /** Puffin path template, e.g. /api/users/{{id}}. */
  path: string;
  existingRequestId?: string;
  file: string;
  change: 'added' | 'changed';
}

export interface DraftFromDiffResult {
  ok: boolean;
  message: string;
  staged: StagedRouteCase[];
  skipped: SkippedFile[];
  deleted: { file: string; method: HttpMethod; path: string }[];
  truncated: number;
  bundle?: DraftBundle;
  stage?: Record<string, unknown>;
}

interface BuiltCase {
  draftCase: DraftCase;
  staged: StagedRouteCase;
}

export function draftRequestsFromDiff(input: DraftFromDiffInput): DraftFromDiffResult {
  const detected = detectRouteChanges(parseUnifiedDiff(input.diff), input.sources);
  const deleted = detected.deleted.map(route => ({ file: route.file, method: route.method, path: route.path }));
  const requests = listRequests(input.collection);
  const usedKeys = new Set<string>();
  const cases: DraftCase[] = [];
  const staged: StagedRouteCase[] = [];
  let truncated = 0;
  for (const change of detected.changes) {
    const built = casesForChange(change, requests, usedKeys);
    const room = MAX_CASES - cases.length;
    if (room <= 0) {
      truncated += built.length;
      continue;
    }
    const take = built.slice(0, room);
    truncated += built.length - take.length;
    for (const item of take) {
      cases.push(item.draftCase);
      staged.push(item.staged);
    }
  }
  const base: DraftFromDiffResult = {
    ok: true,
    message: '',
    staged,
    skipped: detected.skipped,
    deleted,
    truncated
  };
  if (!detected.changes.length && !deleted.length) {
    base.message = NO_CHANGES;
    return base;
  }
  if (!staged.length) {
    base.message = deleted.length ? DELETES_ONLY : NO_CHANGES;
    return base;
  }
  const hasAdd = cases.some(item => item.operation === 'add');
  const bundle: DraftBundle = {
    schemaVersion: SCHEMA_VERSION,
    bundleId: ROUTE_DRAFT_BUNDLE_ID,
    targetCollection: { id: input.collection.id },
    baseRevision: collectionRevision(input.collection),
    cases
  };
  if (hasAdd) bundle.inputs = [{ ...BASE_URL_INPUT }];
  base.message = `Staged ${staged.length} route ${staged.length === 1 ? 'change' : 'changes'}.`;
  base.bundle = bundle;
  if (input.bridge) base.stage = input.bridge.stageDraft(bundle);
  return base;
}

function casesForChange(change: RouteChange, requests: TLRequest[], usedKeys: Set<string>): BuiltCase[] {
  const route = change.route;
  const matchRoute = change.previous ?? route;
  const ids = matchSavedRequests(matchRoute.method, matchRoute.path, requests);
  const saved = ids.map(id => requests.find(req => req.id === id)).filter((req): req is TLRequest => !!req);
  const puffinPath = toPuffinPath(route.path);
  const base = caseKeyBase(route.method, puffinPath);
  const keys = allocateCaseKeys(base, Math.max(1, saved.length), usedKeys);
  if (!saved.length) return [buildCase(change, route, puffinPath, keys[0])];
  return saved.map((req, index) => buildCase(change, route, puffinPath, keys[index], req));
}

function buildCase(
  change: RouteChange,
  route: RouteDef,
  puffinPath: string,
  caseKey: string,
  saved?: TLRequest
): BuiltCase {
  const notes = routeNotes(route, change.kind);
  const query = queryRows(route, saved);
  const body = bodyOf(route, saved);
  const draftCase: DraftCase = {
    caseKey,
    name: saved ? saved.name : `${route.method} ${puffinPath}`,
    operation: saved ? 'update' : 'add',
    method: route.method,
    notes
  };
  if (saved) {
    draftCase.existingRequestId = saved.id;
    draftCase.url = rewriteSavedUrl(saved.url, puffinPath);
    const headers = copyHeaders(saved.headers);
    if (headers) draftCase.headers = headers;
    const authRef = authReference(saved);
    if (authRef) draftCase.authRef = authRef;
    const expected = expectedOf(saved);
    if (expected) draftCase.expected = expected;
  } else {
    draftCase.path = puffinPath;
    draftCase.baseUrlInput = 'baseUrl';
  }
  if (query) draftCase.query = query;
  if (body) draftCase.body = body;
  const staged: StagedRouteCase = {
    caseKey,
    operation: draftCase.operation === 'update' ? 'update' : 'add',
    method: route.method,
    path: puffinPath,
    file: route.file,
    change: change.kind
  };
  if (saved) staged.existingRequestId = saved.id;
  return { draftCase, staged };
}

function queryRows(route: RouteDef, saved?: TLRequest): DraftKV[] | undefined {
  const savedRows = saved?.queryParams || [];
  const routeNames = new Set(route.query.map(query => query.name));
  const rows: DraftKV[] = [];
  for (const query of route.query) {
    const found = savedRows.find(row => row.key === query.name);
    rows.push({ key: query.name, value: found?.value ?? '', enabled: query.required });
  }
  for (const row of savedRows) {
    if (!row.key || routeNames.has(row.key)) continue;
    rows.push({ key: row.key, value: row.value ?? '', enabled: row.enabled !== false });
  }
  return rows.length ? rows : undefined;
}

function bodyOf(route: RouteDef, saved?: TLRequest): { mode: 'json'; text: string } | undefined {
  if (route.body.kind === 'none') return undefined;
  if (route.body.kind === 'unknown') return { mode: 'json', text: '{}' };
  const obj: Record<string, unknown> = {};
  for (const field of route.body.fields) obj[field.name] = skeletonValue(field.type);
  if (saved?.body?.mode === 'json' && saved.body.text) {
    try {
      const parsed = JSON.parse(saved.body.text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const field of route.body.fields) {
          if (Object.prototype.hasOwnProperty.call(record, field.name)) obj[field.name] = record[field.name];
        }
      }
    } catch { /* keep the skeleton */ }
  }
  return { mode: 'json', text: JSON.stringify(obj, null, 2) };
}

function routeNotes(route: RouteDef, kind: 'added' | 'changed'): string {
  const lines = [`Source: ${route.file} (${route.framework}, ${kind})`];
  if (route.body.kind === 'fields') {
    const example: Record<string, unknown> = {};
    for (const field of route.body.fields) example[field.name] = exampleValue(field.type);
    lines.push(`Suggested example: ${JSON.stringify(example)}`);
  }
  for (const note of route.notes) lines.push(note);
  return lines.join('\n');
}

function skeletonValue(type: FieldType): unknown {
  if (type === 'number') return 0;
  if (type === 'boolean') return true;
  if (type === 'array') return [];
  if (type === 'object') return {};
  return '';
}

function exampleValue(type: FieldType): unknown {
  if (type === 'string') return 'example';
  return skeletonValue(type);
}

function copyHeaders(rows: KV[] | undefined): DraftKV[] | undefined {
  const out: DraftKV[] = [];
  for (const row of rows || []) {
    if (!row.key) continue;
    out.push({ key: row.key, value: row.value ?? '', enabled: row.enabled !== false });
  }
  return out.length ? out : undefined;
}

function authReference(req: TLRequest): string | undefined {
  const type = req.auth?.type;
  if (!type || type === 'none' || type === 'inherit') return undefined;
  return `request:${req.id}`;
}

function expectedOf(req: TLRequest): DraftCase['expected'] | undefined {
  const statuses: number[] = [];
  const checks: DraftCheck[] = [];
  for (const assertion of req.assertions || []) {
    if (assertion.enabled === false) continue;
    if (assertion.pointer && assertion.op) {
      const check = checkOf(assertion);
      if (check) checks.push(check);
      continue;
    }
    if (typeof assertion.status === 'number') statuses.push(assertion.status);
  }
  if (!statuses.length && !checks.length) return undefined;
  const expected: NonNullable<DraftCase['expected']> = {};
  if (statuses.length) expected.status = statuses;
  if (checks.length) expected.checks = checks;
  return expected;
}

function checkOf(assertion: RequestAssertion): DraftCheck | undefined {
  if (!assertion.pointer || (assertion.op !== 'exists' && assertion.op !== 'type' && assertion.op !== 'equals')) return undefined;
  const check: DraftCheck = { pointer: assertion.pointer, op: assertion.op };
  if (assertion.type) check.type = assertion.type;
  if (assertion.value !== undefined) check.value = assertion.value;
  return check;
}

function rewriteSavedUrl(savedUrl: string, puffinPath: string): string {
  let base = savedUrl;
  let hash = '';
  const hashAt = base.indexOf('#');
  if (hashAt >= 0) {
    hash = base.slice(hashAt);
    base = base.slice(0, hashAt);
  }
  let query = '';
  const queryAt = base.indexOf('?');
  if (queryAt >= 0) {
    query = base.slice(queryAt);
    base = base.slice(0, queryAt);
  }
  let prefix = '';
  const origin = /^https?:\/\/[^/]*/i.exec(base);
  if (origin) prefix = origin[0];
  else {
    const variable = /^\{\{[^{}]+\}\}/.exec(base);
    if (variable) prefix = variable[0];
  }
  const path = puffinPath.startsWith('/') ? puffinPath : `/${puffinPath}`;
  return `${prefix}${path}${query}${hash}`;
}

function caseKeyBase(method: string, puffinPath: string): string {
  const raw = `${method.toLowerCase()}-${slugPath(puffinPath)}`;
  return raw.length <= MAX_KEY ? raw : raw.slice(0, MAX_KEY);
}

function slugPath(puffinPath: string): string {
  if (puffinPath === '/' || puffinPath === '') return 'root';
  let slug = puffinPath.startsWith('/') ? puffinPath.slice(1) : puffinPath;
  slug = slug.replace(/\{\{([^{}]+)\}\}/g, '$1');
  slug = slug.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'root';
}

function allocateCaseKeys(base: string, count: number, used: Set<string>): string[] {
  const keys: string[] = [];
  if (count <= 1) {
    if (!used.has(base)) {
      used.add(base);
      return [base];
    }
    let n = 2;
    let key = withSuffix(base, `-${n}`);
    while (used.has(key)) key = withSuffix(base, `-${++n}`);
    used.add(key);
    return [key];
  }
  let n = 1;
  while (keys.length < count) {
    const key = withSuffix(base, `-${n++}`);
    if (used.has(key)) continue;
    used.add(key);
    keys.push(key);
  }
  return keys;
}

function withSuffix(base: string, suffix: string): string {
  const room = MAX_KEY - suffix.length;
  if (room <= 0) return suffix.slice(0, MAX_KEY);
  return base.slice(0, room) + suffix;
}

function listRequests(col: TLCollection): TLRequest[] {
  const out: TLRequest[] = [];
  const walk = (folder: TLFolder): void => {
    for (const child of folder.children) {
      if (isFolder(child)) walk(child);
      else out.push(child);
    }
  };
  walk(col.root);
  return out;
}
