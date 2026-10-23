// Response snapshots. A request can pin one known-good response.
// Later sends and `puffin run --snapshot` compare status, selected headers,
// and JSON paths. Ignore globs skip volatile fields (`$.timestamp`, `$.data[*].id`).

import { readHeader } from './extract';
import { ResponseSnapshot } from './models';

export const SNAPSHOT_BODY_CAP = 64_000;
export const DEFAULT_SNAPSHOT_HEADERS = ['content-type'];

export interface SnapshotChange {
  kind: 'added' | 'removed' | 'changed';
  path: string;
  expected: string;
  actual: string;
}

export interface SnapshotDiff {
  match: boolean;
  changes: SnapshotChange[];
}

export interface SnapshotResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export function normalizeHeaderNames(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    const name = String(item ?? '').trim().toLowerCase();
    if (!name || out.indexOf(name) >= 0) continue;
    out.push(name);
  }
  return out;
}

/** One pattern per entry. Blank lines and `#` comments are dropped. Invalid globs are kept so the editor can show them. */
export function normalizeIgnoreList(input: unknown): string[] {
  const lines = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : [];
  const out: string[] = [];
  for (const item of lines) {
    const line = String(item ?? '').trim();
    if (!line || line.startsWith('#')) continue;
    if (out.indexOf(line) >= 0) continue;
    out.push(line);
  }
  return out;
}

export function sanitizeSnapshot(input: unknown): ResponseSnapshot | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const row = input as ResponseSnapshot;
  if (typeof row.status !== 'number' || !Number.isFinite(row.status)) return undefined;
  if (typeof row.body !== 'string') return undefined;
  const headers: Record<string, string> = {};
  if (row.headers && typeof row.headers === 'object') {
    for (const [key, value] of Object.entries(row.headers)) {
      const name = key.trim().toLowerCase();
      if (!name) continue;
      headers[name] = value == null ? '' : String(value);
    }
  }
  return {
    status: row.status,
    headers,
    body: row.body.slice(0, SNAPSHOT_BODY_CAP),
    pinnedAt: typeof row.pinnedAt === 'number' && Number.isFinite(row.pinnedAt) ? row.pinnedAt : 0
  };
}

/** Drop a corrupt snapshot. A missing field stays missing. */
export function sanitizeRequestSnapshot(req: { snapshot?: unknown; snapshotIgnore?: unknown; snapshotHeaders?: unknown }): void {
  if (!req || typeof req !== 'object') return;
  if (req.snapshot !== undefined) {
    const cleaned = sanitizeSnapshot(req.snapshot);
    if (!cleaned) delete req.snapshot;
    else req.snapshot = cleaned;
  }
  if (req.snapshotIgnore !== undefined) {
    if (!Array.isArray(req.snapshotIgnore)) delete req.snapshotIgnore;
    else {
      const ignore = normalizeIgnoreList(req.snapshotIgnore);
      if (!ignore.length) delete req.snapshotIgnore;
      else req.snapshotIgnore = ignore;
    }
  }
  if (req.snapshotHeaders !== undefined) {
    if (!Array.isArray(req.snapshotHeaders)) delete req.snapshotHeaders;
    else req.snapshotHeaders = normalizeHeaderNames(req.snapshotHeaders);
  }
}

export function headerNamesFor(req: { snapshotHeaders?: string[]; snapshot?: { headers?: Record<string, string> } } | undefined): string[] {
  if (req && Array.isArray(req.snapshotHeaders)) return normalizeHeaderNames(req.snapshotHeaders);
  const keys = req?.snapshot?.headers ? Object.keys(req.snapshot.headers) : [];
  if (keys.length) return normalizeHeaderNames(keys);
  return DEFAULT_SNAPSHOT_HEADERS.slice();
}

export function captureSnapshot(response: SnapshotResponse, headerNames: string[], pinnedAt = Date.now()): ResponseSnapshot {
  const names = normalizeHeaderNames(headerNames);
  const headers: Record<string, string> = {};
  for (const name of names) {
    const value = readHeader(response.headers, name);
    if (value !== undefined) headers[name] = value;
  }
  return {
    status: Number(response.status) || 0,
    headers,
    body: String(response.body ?? '').slice(0, SNAPSHOT_BODY_CAP),
    pinnedAt
  };
}

export function folderHasSnapshot(folder: { children?: unknown[] } | undefined): boolean {
  const children = folder && Array.isArray(folder.children) ? folder.children : [];
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    const node = child as { kind?: string; children?: unknown[]; snapshot?: unknown };
    if (node.kind === 'folder') {
      if (folderHasSnapshot(node)) return true;
      continue;
    }
    if (node.snapshot && typeof node.snapshot === 'object') return true;
  }
  return false;
}

/**
 * Field-level compare. Self-contained so the response webview can embed
 * `diffSnapshot.toString()` without pulling in other modules.
 * `headerNames` selects which headers count. Pass `[]` to compare none.
 * Ignore entries are JSONPath globs: `$.timestamp`, `$.data[*].id`, `$.meta.*`.
 */
export function diffSnapshot(
  pinned: { status?: number; headers?: Record<string, string>; body?: string } | null | undefined,
  actual: { status?: number; headers?: Record<string, string>; body?: string } | null | undefined,
  ignore: string[] | undefined,
  headerNames: string[] | undefined
): SnapshotDiff {
  const changes: SnapshotChange[] = [];
  if (!pinned || !actual) return { match: true, changes };

  const cap = 64000;
  const pinnedBody = String(pinned.body == null ? '' : pinned.body).slice(0, cap);
  const actualBody = String(actual.body == null ? '' : actual.body).slice(0, cap);

  if (Number(pinned.status) !== Number(actual.status)) {
    changes.push({
      kind: 'changed',
      path: 'status',
      expected: String(pinned.status),
      actual: String(actual.status)
    });
  }

  const names = headerNamesToCompare(headerNames, pinned.headers);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const expected = headerValue(pinned.headers, name);
    const got = headerValue(actual.headers, name);
    const path = 'header:' + name;
    if (expected === undefined && got === undefined) continue;
    if (expected === undefined) {
      changes.push({ kind: 'added', path, expected: '(missing)', actual: clip(String(got)) });
    } else if (got === undefined) {
      changes.push({ kind: 'removed', path, expected: clip(String(expected)), actual: '(missing)' });
    } else if (String(expected).trim() !== String(got).trim()) {
      changes.push({ kind: 'changed', path, expected: clip(String(expected)), actual: clip(String(got)) });
    }
  }

  const patterns = compileIgnore(ignore);
  const expectedJson = parseBody(pinnedBody);
  const actualJson = parseBody(actualBody);
  if (expectedJson.empty && actualJson.empty) {
    /* no body */
  } else if (expectedJson.ok && actualJson.ok) {
    diffNode(expectedJson.value, actualJson.value, [], patterns, changes);
  } else if (!expectedJson.ok && !actualJson.ok) {
    if (pinnedBody !== actualBody) {
      changes.push({ kind: 'changed', path: '$', expected: clip(pinnedBody), actual: clip(actualBody) });
    }
  } else {
    changes.push({
      kind: 'changed',
      path: '$',
      expected: expectedJson.ok ? preview(expectedJson.value) : clip(pinnedBody || '(empty)'),
      actual: actualJson.ok ? preview(actualJson.value) : clip(actualBody || '(empty)')
    });
  }

  changes.sort((a, b) => {
    const ra = pathRank(a.path);
    const rb = pathRank(b.path);
    if (ra < rb) return -1;
    if (ra > rb) return 1;
    return 0;
  });
  return { match: changes.length === 0, changes };

  function headerNamesToCompare(selected: string[] | undefined, pinnedHeaders: Record<string, string> | undefined): string[] {
    if (Array.isArray(selected)) return uniqueNames(selected);
    const keys = pinnedHeaders && typeof pinnedHeaders === 'object' ? Object.keys(pinnedHeaders) : [];
    if (keys.length) return uniqueNames(keys);
    return ['content-type'];
  }

  function uniqueNames(list: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const name = String(list[i] == null ? '' : list[i]).trim().toLowerCase();
      if (!name || out.indexOf(name) >= 0) continue;
      out.push(name);
    }
    return out;
  }

  function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const want = name.toLowerCase();
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === want) {
        const value = headers[keys[i]];
        return value == null ? '' : String(value);
      }
    }
    return undefined;
  }

  function compileIgnore(list: string[] | undefined): string[][] {
    const out: string[][] = [];
    const items = Array.isArray(list) ? list : [];
    for (let i = 0; i < items.length; i++) {
      const segs = parsePattern(String(items[i] == null ? '' : items[i]));
      if (segs) out.push(segs);
    }
    return out;
  }

  function parsePattern(raw: string): string[] | null {
    let s = raw.trim();
    if (!s || s.charAt(0) === '#') return null;
    if (s === '$') return [];
    if (s.indexOf('$.') === 0) s = s.slice(2);
    else if (s.charAt(0) === '$') s = s.slice(1);
    else if (s.charAt(0) === '.') s = s.slice(1);
    const segs: string[] = [];
    let i = 0;
    while (i < s.length) {
      if (s.charAt(i) === '.') {
        i++;
        if (i >= s.length) return null;
      }
      if (s.charAt(i) === '[') {
        i++;
        if (s.charAt(i) === '*' && s.charAt(i + 1) === ']') {
          segs.push('*');
          i += 2;
          continue;
        }
        const quote = s.charAt(i);
        if (quote === '"' || quote === "'") {
          i++;
          let key = '';
          while (i < s.length && s.charAt(i) !== quote) {
            if (s.charAt(i) === '\\' && i + 1 < s.length) {
              key += s.charAt(i + 1);
              i += 2;
              continue;
            }
            key += s.charAt(i);
            i++;
          }
          if (s.charAt(i) !== quote) return null;
          i++;
          if (s.charAt(i) !== ']') return null;
          i++;
          segs.push(key);
          continue;
        }
        let num = '';
        while (i < s.length && s.charAt(i) >= '0' && s.charAt(i) <= '9') {
          num += s.charAt(i);
          i++;
        }
        if (!num || s.charAt(i) !== ']') return null;
        i++;
        segs.push(String(Number(num)));
        continue;
      }
      let ident = '';
      while (i < s.length && s.charAt(i) !== '.' && s.charAt(i) !== '[') {
        ident += s.charAt(i);
        i++;
      }
      if (!ident) return null;
      segs.push(ident);
    }
    return segs;
  }

  function ignored(segments: string[], pats: string[][]): boolean {
    for (let p = 0; p < pats.length; p++) {
      const pattern = pats[p];
      if (pattern.length > segments.length) continue;
      let ok = true;
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] !== '*' && pattern[i] !== segments[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  function parseBody(text: string): { ok: boolean; empty: boolean; value: unknown } {
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, empty: true, value: undefined };
    try {
      return { ok: true, empty: false, value: JSON.parse(text) };
    } catch {
      return { ok: false, empty: false, value: undefined };
    }
  }

  function isPlain(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function diffNode(expected: unknown, actual: unknown, segments: string[], pats: string[][], out: SnapshotChange[]): void {
    if (ignored(segments, pats)) return;
    const expMissing = expected === undefined;
    const actMissing = actual === undefined;
    if (expMissing && actMissing) return;

    const expArr = Array.isArray(expected);
    const actArr = Array.isArray(actual);
    if (expArr || actArr) {
      if ((expMissing || expArr) && (actMissing || actArr)) {
        const left = expArr ? expected as unknown[] : [];
        const right = actArr ? actual as unknown[] : [];
        const n = left.length > right.length ? left.length : right.length;
        for (let i = 0; i < n; i++) {
          diffNode(i < left.length ? left[i] : undefined, i < right.length ? right[i] : undefined, segments.concat(String(i)), pats, out);
        }
        return;
      }
      pushChange(out, 'changed', segments, expected, actual);
      return;
    }

    const expObj = isPlain(expected);
    const actObj = isPlain(actual);
    if (expObj || actObj) {
      if ((expMissing || expObj) && (actMissing || actObj)) {
        const left = expObj ? expected : {};
        const right = actObj ? actual : {};
        const keys = Object.keys(left).concat(Object.keys(right)).filter((key, index, all) => all.indexOf(key) === index).sort();
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const inLeft = Object.prototype.hasOwnProperty.call(left, key);
          const inRight = Object.prototype.hasOwnProperty.call(right, key);
          diffNode(inLeft ? left[key] : undefined, inRight ? right[key] : undefined, segments.concat(key), pats, out);
        }
        return;
      }
      pushChange(out, 'changed', segments, expected, actual);
      return;
    }

    if (expMissing) pushChange(out, 'added', segments, undefined, actual);
    else if (actMissing) pushChange(out, 'removed', segments, expected, undefined);
    else if (!leafEqual(expected, actual)) pushChange(out, 'changed', segments, expected, actual);
  }

  function leafEqual(left: unknown, right: unknown): boolean {
    if (typeof left === 'number' && typeof right === 'number') return Object.is(left, right);
    return left === right;
  }

  function pushChange(out: SnapshotChange[], kind: SnapshotChange['kind'], segments: string[], expected: unknown, actual: unknown): void {
    out.push({
      kind,
      path: formatPath(segments),
      expected: expected === undefined ? '(missing)' : preview(expected),
      actual: actual === undefined ? '(missing)' : preview(actual)
    });
  }

  function formatPath(segments: string[]): string {
    let out = '$';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (/^(?:0|[1-9]\d*)$/.test(seg)) out += '[' + seg + ']';
      else if (/^[A-Za-z_$][\w$]*$/.test(seg)) out += '.' + seg;
      else out += '[' + JSON.stringify(seg) + ']';
    }
    return out;
  }

  function preview(value: unknown): string {
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
    if (text == null) text = String(value);
    return clip(text);
  }

  function clip(text: string): string {
    return text.length > 180 ? text.slice(0, 177) + '...' : text;
  }

  function pathRank(path: string): string {
    if (path === 'status') return '0' + path;
    if (path.indexOf('header:') === 0) return '1' + path;
    return '2' + path;
  }
}

export function snapshotAssertion(diff: SnapshotDiff): { name: string; pass: boolean; error?: string } {
  if (diff.match) return { name: 'snapshot', pass: true };
  const parts = diff.changes.slice(0, 12).map(change => {
    if (change.kind === 'added') return `${change.path} added: ${change.actual}`;
    if (change.kind === 'removed') return `${change.path} removed: expected ${change.expected}`;
    return `${change.path} changed: expected ${change.expected}, actual ${change.actual}`;
  });
  if (diff.changes.length > 12) parts.push(`+${diff.changes.length - 12} more`);
  return { name: 'snapshot', pass: false, error: parts.join('; ') };
}

export function snapshotSummaryLines(items: { name: string; iteration?: number; dataRow?: unknown; tests?: { name: string; pass: boolean; error?: string }[] }[]): string[] {
  let matched = 0;
  let drifted = 0;
  const rows: string[] = [];
  for (const item of items) {
    const test = (item.tests || []).find(entry => entry.name === 'snapshot');
    if (!test) continue;
    const label = item.dataRow || (item.iteration && item.iteration > 1)
      ? `${item.name} [iter ${item.iteration || 1}]`
      : item.name;
    if (test.pass) matched++;
    else {
      drifted++;
      rows.push(`  ${label}: ${test.error || 'drift'}`);
    }
  }
  if (!matched && !drifted) return [];
  return [`Snapshots: ${matched} matched, ${drifted} drifted`, ...rows];
}

/**
 * Diff-view markup. Self-contained so the response webview can embed
 * `renderSnapshotDiff.toString()`.
 */
export function renderSnapshotDiff(
  diff: { match: boolean; changes: { kind: string; path: string; expected: string; actual: string }[] } | null | undefined,
  meta: { pinned: boolean } | null | undefined
): string {
  const esc = (value: unknown) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  if (!meta || !meta.pinned) {
    return '<div class="snap-empty">No snapshot pinned. Send a request, then Pin snapshot.</div>';
  }
  if (!diff) {
    return '<div class="snap-empty">Send a request to compare with the pinned snapshot.</div>';
  }
  if (diff.match || !diff.changes || !diff.changes.length) {
    return '<div class="snap-ok">Matches snapshot</div>';
  }
  return diff.changes.map(change => {
    const kind = change.kind === 'added' || change.kind === 'removed' || change.kind === 'changed' ? change.kind : 'changed';
    const detail = kind === 'added'
      ? esc(change.actual)
      : kind === 'removed'
        ? 'expected ' + esc(change.expected)
        : 'expected ' + esc(change.expected) + ' · actual ' + esc(change.actual);
    return '<div class="snap-row"><span class="snap-path">' + esc(change.path) + '</span> '
      + '<span class="snap-kind snap-kind-' + kind + '">' + kind + '</span>'
      + '<div class="snap-exp">' + detail + '</div></div>';
  }).join('');
}
