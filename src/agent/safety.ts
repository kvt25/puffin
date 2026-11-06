// Local-target checks, revision hashes, redaction, and JSON Pointer assertions.
// Hashes and secret values stay inside the extension; tool results use redactText.

import * as crypto from 'crypto';
import { TLCollection, TLRequest } from '../models';
import { DraftCheck } from './schema';

export const PREVIEW_MAX_CHARS = 480;

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[-_]?key|credential|cookie|session)/i;

export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(v => stableStringify(v)).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Content hash of a collection. Any edit changes it; history is not included. */
export function collectionRevision(col: TLCollection): string {
  return sha256(stableStringify(col)).slice(0, 32);
}

/** Content hash of one request. Timestamps are ignored so a no-op save does not look like an edit. */
export function requestFingerprint(req: TLRequest): string {
  const { createdAt, updatedAt, ...rest } = req;
  void createdAt;
  void updatedAt;
  return sha256(stableStringify(rest)).slice(0, 32);
}

export function isLocalHttpUrl(raw: string): { ok: true } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'URL is not absolute http(s).' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'Only http and https targets are allowed.' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URLs must not embed credentials.' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return { ok: true };
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m && m.slice(1).every(n => Number(n) <= 255)) return { ok: true };
  return { ok: false, reason: 'Run is limited to localhost and loopback addresses.' };
}

export function redactText(text: string, secrets: string[]): string {
  let out = text;
  const sorted = [...secrets].filter(s => typeof s === 'string' && s.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of sorted) out = out.split(secret).join('[redacted]');
  return out;
}

export function redactJson(value: unknown, secrets: string[] = []): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map(item => redactJson(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactText(key, secrets);
      out[safeKey] = SECRET_KEY.test(key) ? '[redacted]' : redactJson(child, secrets);
    }
    return out;
  }
  return value;
}

/** Redact, then bound. Redaction happens first so a secret is not split by the cutoff. */
export function boundPreview(body: string, secrets: string[]): string {
  let text = body ?? '';
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      text = JSON.stringify(redactJson(JSON.parse(text), secrets));
    } catch {
      /* keep raw text */
    }
  }
  text = redactText(text, secrets);
  if (text.length > PREVIEW_MAX_CHARS) text = text.slice(0, PREVIEW_MAX_CHARS) + '…';
  return text;
}

export interface AssertionResult {
  name: string;
  pass: boolean;
  error?: string;
}

export function evaluateAssertions(
  status: number | undefined,
  bodyText: string | undefined,
  expectedStatus: number[] | undefined,
  checks: DraftCheck[] | undefined
): AssertionResult[] {
  const results: AssertionResult[] = [];
  if (expectedStatus && expectedStatus.length && status !== undefined) {
    const pass = expectedStatus.includes(status);
    results.push({
      name: 'status',
      pass,
      error: pass ? undefined : `expected ${expectedStatus.join(' or ')}, got ${status}`
    });
  }
  for (const check of checks || []) {
    const name = `${check.op} ${check.pointer || '/'}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText || '');
    } catch {
      results.push({ name, pass: false, error: 'response is not JSON' });
      continue;
    }
    const found = readJsonPointer(parsed, check.pointer);
    if (check.op === 'exists') {
      results.push(found.exists
        ? { name, pass: true }
        : { name, pass: false, error: 'missing' });
    } else if (check.op === 'type') {
      if (!found.exists) results.push({ name, pass: false, error: 'missing' });
      else {
        const actual = jsonType(found.value);
        results.push(actual === check.type
          ? { name, pass: true }
          : { name, pass: false, error: `expected ${check.type}, got ${actual}` });
      }
    } else if (check.op === 'equals') {
      const pass = found.exists && stableStringify(found.value) === stableStringify(check.value);
      results.push(pass ? { name, pass: true } : { name, pass: false, error: 'not equal' });
    }
  }
  return results;
}

export function readJsonPointer(doc: unknown, pointer: string): { exists: boolean; value: unknown } {
  if (pointer === '') return { exists: true, value: doc };
  if (!pointer.startsWith('/')) return { exists: false, value: undefined };
  const parts = pointer.split('/').slice(1).map(unescapePointer);
  let cur: unknown = doc;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(part)) return { exists: false, value: undefined };
      const idx = Number(part);
      if (idx >= cur.length) return { exists: false, value: undefined };
      cur = cur[idx];
    } else if (cur && typeof cur === 'object') {
      const obj = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(obj, part)) return { exists: false, value: undefined };
      cur = obj[part];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: true, value: cur };
}

function unescapePointer(part: string): string {
  return part.replace(/~1/g, '/').replace(/~0/g, '~');
}

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
