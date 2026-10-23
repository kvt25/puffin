// No-code response extracts. A JSON path or header name is saved on the request
// and copied into an environment or collection variable after each send.

import { readJsonPointer } from './agent/safety';
import { ExtractScope, KV, ResponseExtract, genId } from './models';

export interface ExtractWrite {
  name: string;
  value: string;
  scope: ExtractScope;
}

const NAME_RE = /^[\w.$-]+$/;

export function normalizeExtracts(input: unknown): ResponseExtract[] {
  if (!Array.isArray(input)) return [];
  const out: ResponseExtract[] = [];
  for (const row of input) {
    if (!row || typeof row !== 'object') continue;
    const name = String((row as ResponseExtract).name || '').trim();
    const path = String((row as ResponseExtract).path || '').trim();
    const scope = (row as ResponseExtract).scope;
    const source = (row as ResponseExtract).source;
    if (!NAME_RE.test(name) || !path) continue;
    if (scope !== 'environment' && scope !== 'collection') continue;
    if (source !== 'json' && source !== 'header') continue;
    const id = typeof (row as ResponseExtract).id === 'string' && (row as ResponseExtract).id
      ? (row as ResponseExtract).id
      : genId();
    out.push({
      id,
      name,
      path,
      scope,
      source,
      enabled: (row as ResponseExtract).enabled !== false
    });
  }
  return out;
}

/** Drop a missing field. A non-array is removed so an old or corrupt file still loads. */
export function sanitizeRequestExtracts(input: unknown): ResponseExtract[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) return undefined;
  return normalizeExtracts(input);
}

export function readHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers || !name) return undefined;
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === want) return value == null ? '' : String(value);
  }
  return undefined;
}

/** Dot/bracket path (`data.items[0].id`, `$.token`, `['a.b']`) or a JSON Pointer (`/data/token`). */
export function readJsonPath(doc: unknown, path: string): { exists: boolean; value: unknown } {
  const raw = (path || '').trim();
  if (raw === '' || raw === '$') return { exists: true, value: doc };
  if (raw.startsWith('/')) return readJsonPointer(doc, raw);
  let expr = raw;
  if (expr.startsWith('$.')) expr = expr.slice(2);
  else if (expr.startsWith('$[')) expr = expr.slice(1);
  else if (expr.startsWith('$')) return { exists: false, value: undefined };
  const tokens = tokenizeJsonPath(expr);
  if (!tokens) return { exists: false, value: undefined };
  let cur: unknown = doc;
  for (const token of tokens) {
    if (typeof token === 'number') {
      if (!Array.isArray(cur) || token >= cur.length) return { exists: false, value: undefined };
      cur = cur[token];
      continue;
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return { exists: false, value: undefined };
    const obj = cur as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(obj, token)) return { exists: false, value: undefined };
    cur = obj[token];
  }
  return { exists: true, value: cur };
}

export function extractString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  try { return JSON.stringify(value); } catch { return undefined; }
}

export function collectExtractWrites(
  extracts: ResponseExtract[] | undefined,
  response: { headers?: Record<string, string>; bodyText?: string } | undefined
): ExtractWrite[] {
  if (!response) return [];
  const writes: ExtractWrite[] = [];
  const json: { state: 'unread' | 'ok' | 'bad'; parsed: unknown } = { state: 'unread', parsed: undefined };
  const readBody = (): boolean => {
    if (json.state === 'unread') {
      try {
        json.parsed = JSON.parse(response.bodyText || '');
        json.state = 'ok';
      } catch {
        json.state = 'bad';
      }
    }
    return json.state === 'ok';
  };
  for (const rule of extracts || []) {
    if (!rule || rule.enabled === false || !rule.name || !rule.path) continue;
    if (rule.source === 'header') {
      const value = readHeader(response.headers, rule.path);
      if (value === undefined) continue;
      writes.push({ name: rule.name, value, scope: rule.scope });
      continue;
    }
    if (rule.source !== 'json') continue;
    if (!readBody()) continue;
    const found = readJsonPath(json.parsed, rule.path);
    if (!found.exists) continue;
    const value = extractString(found.value);
    if (value === undefined) continue;
    writes.push({ name: rule.name, value, scope: rule.scope });
  }
  return writes;
}

export function mergeVariableList(list: KV[] | undefined, sets: Record<string, string>): KV[] {
  const next = (list || []).map(row => ({ ...row }));
  for (const [key, value] of Object.entries(sets || {})) {
    if (!key) continue;
    const row = next.find(item => item.key === key);
    if (row) {
      row.value = String(value);
      row.enabled = true;
    } else {
      next.push({ key, value: String(value), enabled: true });
    }
  }
  return next;
}

/**
 * Environment writes land on the run's session map (same map script writes use).
 * Collection writes update the collection variable list when one is in hand.
 * Without a collection object, collection writes fall through to the session
 * only when that name is not already an environment value.
 */
export function applyExtractWrites(
  session: Map<string, string>,
  collection: { variables?: KV[] } | undefined,
  writes: ExtractWrite[]
): { environment: Record<string, string>; collection: Record<string, string> } {
  const environment: Record<string, string> = {};
  const collectionVars: Record<string, string> = {};
  for (const write of writes) {
    if (!write.name) continue;
    if (write.scope === 'collection') collectionVars[write.name] = write.value;
    else environment[write.name] = write.value;
  }
  for (const [key, value] of Object.entries(environment)) session.set(key, value);
  if (Object.keys(collectionVars).length) {
    if (collection) collection.variables = mergeVariableList(collection.variables, collectionVars);
    else {
      for (const [key, value] of Object.entries(collectionVars)) {
        if (!session.has(key)) session.set(key, value);
      }
    }
  }
  return { environment, collection: collectionVars };
}

function tokenizeJsonPath(expr: string): Array<string | number> | undefined {
  const tokens: Array<string | number> = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (expr[i] === '.') {
      if (i === 0 || expr[i - 1] === '.') return undefined;
      i++;
      if (i >= n) return undefined;
    }
    if (expr[i] === '[') {
      i++;
      if (expr[i] === '"' || expr[i] === "'") {
        const quote = expr[i++];
        let key = '';
        while (i < n && expr[i] !== quote) {
          if (expr[i] === '\\' && i + 1 < n) {
            key += expr[i + 1];
            i += 2;
            continue;
          }
          key += expr[i++];
        }
        if (expr[i] !== quote) return undefined;
        i++;
        if (expr[i] !== ']') return undefined;
        i++;
        tokens.push(key);
        continue;
      }
      const start = i;
      while (i < n && expr[i] >= '0' && expr[i] <= '9') i++;
      if (start === i || expr[i] !== ']') return undefined;
      const num = Number(expr.slice(start, i));
      i++;
      if (!Number.isInteger(num)) return undefined;
      tokens.push(num);
      continue;
    }
    if (!/^[A-Za-z_]$/.test(expr[i])) return undefined;
    const start = i++;
    while (i < n && /^[A-Za-z0-9_]$/.test(expr[i])) i++;
    tokens.push(expr.slice(start, i));
  }
  return tokens.length ? tokens : undefined;
}
