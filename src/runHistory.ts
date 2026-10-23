// Per-request run history for flaky and slow detection.
// Stored outside puffin-data.json. Entries keep timing and outcomes only.

import * as fs from 'fs';
import * as path from 'path';
import { ensureGitignoreEntries } from './storage';

export const RUN_HISTORY_FILENAME = 'run-history.json';
export const DEFAULT_RUN_HISTORY_LIMIT = 50;
export const MIN_RUN_HISTORY_LIMIT = 1;
export const MAX_RUN_HISTORY_LIMIT = 500;
export const MAX_TRACKED_REQUESTS = 2000;
export const FLAKY_WINDOW = 10;
export const FLAKY_MIN_FLIPS = 2;
export const SLOW_WINDOW = 10;
export const SLOW_MIN_SAMPLES = 5;
export const SLOW_RATIO = 2;
export const SLOW_ABSOLUTE_MS = 200;
export const MAX_ASSERTION_NAME = 120;
export const MAX_FAILED_ASSERTIONS = 32;
export const MAX_CONTRACT_KEY_DRIFT = 20;

export const RUN_HISTORY_ENTRY_KEYS = [
  'at', 'status', 'durationMs', 'pass', 'failedAssertions', 'contractDrift'
] as const;

export interface RunHistoryEntry {
  at: number;
  status: number;
  durationMs: number;
  pass: boolean;
  failedAssertions: string[];
  contractDrift: number;
}

export interface RunObservation {
  at?: number;
  status?: number;
  durationMs?: number;
  error?: string;
  tests?: { name?: unknown; pass?: unknown; error?: unknown }[];
  examples?: { status?: number; body?: string; createdAt?: number }[];
  /** Used only to count contract drift. Never written. */
  responseBody?: string;
}

export interface RunHealth {
  flaky: boolean;
  slow: boolean;
  flips: number;
  latestMs: number;
  baselineMs: number | null;
  samples: number;
}

export interface HealthReportRow extends RunHealth {
  requestId: string;
  name: string;
}

interface RunHistoryFile {
  version: 1;
  requests: Record<string, RunHistoryEntry[]>;
}

export function clampRunHistoryLimit(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_RUN_HISTORY_LIMIT;
  return Math.max(MIN_RUN_HISTORY_LIMIT, Math.min(MAX_RUN_HISTORY_LIMIT, Math.floor(n)));
}

export function isSafeRequestId(id: string): boolean {
  if (!id || id.length > 128) return false;
  if (id === '__proto__' || id === 'constructor' || id === 'prototype') return false;
  return /^[A-Za-z0-9._:-]+$/.test(id);
}

export function countPassFlips(entries: { pass: boolean }[], window = FLAKY_WINDOW): number {
  const recent = entries.slice(-window);
  let flips = 0;
  for (let i = 1; i < recent.length; i++) {
    if (!!recent[i].pass !== !!recent[i - 1].pass) flips++;
  }
  return flips;
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Latest duration is slow when it is above twice the recent median and above 200ms. */
export function assessSlow(entries: { durationMs: number }[]): { slow: boolean; latestMs: number; baselineMs: number | null } {
  const recent = entries.slice(-SLOW_WINDOW);
  const latestMs = recent.length ? recent[recent.length - 1].durationMs : 0;
  if (recent.length < SLOW_MIN_SAMPLES) return { slow: false, latestMs, baselineMs: null };
  const baselineSamples = recent.slice(0, -1).map(entry => entry.durationMs).filter(n => Number.isFinite(n) && n >= 0);
  if (baselineSamples.length < SLOW_MIN_SAMPLES - 1) return { slow: false, latestMs, baselineMs: null };
  const baselineMs = median(baselineSamples);
  const slow = latestMs > baselineMs * SLOW_RATIO && latestMs > SLOW_ABSOLUTE_MS;
  return { slow, latestMs, baselineMs };
}

export function assessRunHealth(entries: { pass: boolean; durationMs: number }[]): RunHealth {
  const flips = countPassFlips(entries);
  const slow = assessSlow(entries);
  return {
    flaky: flips >= FLAKY_MIN_FLIPS,
    slow: slow.slow,
    flips,
    latestMs: slow.latestMs,
    baselineMs: slow.baselineMs,
    samples: Math.min(entries.length, Math.max(FLAKY_WINDOW, SLOW_WINDOW))
  };
}

export function countContractDrift(
  examples: { status?: number; body?: string; createdAt?: number }[] | undefined,
  actual: { status?: number; body?: string } | undefined
): number {
  const example = newestExample(examples);
  if (!example || !actual) return 0;
  if (typeof actual.status !== 'number' || !Number.isFinite(actual.status)) return 0;
  let drift = 0;
  if (typeof example.status === 'number' && Number.isFinite(example.status) && Math.trunc(example.status) !== Math.trunc(actual.status)) {
    drift += 1;
  }
  drift += missingKeyCount(example.body, actual.body);
  return Math.min(drift, 1 + MAX_CONTRACT_KEY_DRIFT);
}

export function buildRunHistoryEntry(observation: RunObservation, nowMs = Date.now()): RunHistoryEntry {
  const tests = Array.isArray(observation.tests) ? observation.tests : [];
  const failedAssertions: string[] = [];
  let anyFail = false;
  for (const test of tests) {
    if (!test || typeof test !== 'object') continue;
    if (test.pass !== false) continue;
    anyFail = true;
    const name = assertionName(test.name);
    if (name && !failedAssertions.includes(name)) failedAssertions.push(name);
    if (failedAssertions.length >= MAX_FAILED_ASSERTIONS) break;
  }
  const status = sanitizeStatus(observation.status);
  const hasTests = tests.length > 0;
  const pass = observation.error
    ? false
    : hasTests
      ? !anyFail
      : status >= 200 && status < 400;
  const contractDrift = observation.error
    ? 0
    : countContractDrift(observation.examples, { status: observation.status, body: observation.responseBody });
  const at = typeof observation.at === 'number' && Number.isFinite(observation.at) ? Math.trunc(observation.at) : nowMs;
  return {
    at,
    status,
    durationMs: sanitizeDuration(observation.durationMs),
    pass,
    failedAssertions,
    contractDrift
  };
}

export function formatHealthReport(rows: HealthReportRow[]): string {
  if (!rows.length) return 'Flaky / slow: none';
  const ordered = [...rows].sort((a, b) => {
    if (a.flaky !== b.flaky) return a.flaky ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const lines = ['Flaky / slow:'];
  for (const row of ordered) {
    const tags = [row.flaky ? 'FLAKY' : '', row.slow ? 'SLOW' : ''].filter(Boolean).join(' ');
    const detail: string[] = [];
    if (row.flaky) detail.push(`${row.flips} flips in last ${FLAKY_WINDOW}`);
    if (row.slow) detail.push(`${Math.round(row.latestMs)}ms > ${SLOW_RATIO}x baseline ${Math.round(row.baselineMs ?? 0)}ms`);
    lines.push(`  ${tags}  ${row.name}  ${detail.join('; ')}`);
  }
  return lines.join('\n');
}

export interface RunHistoryOptions {
  filePath?: string;
  limit?: number;
  maxTracked?: number;
  /** When the parent directory is a Puffin data dir, gitignore run-history.json. */
  gitignore?: boolean;
}

export class RunHistoryStore {
  private filePath: string | undefined;
  private limit: number;
  private maxTracked: number;
  private gitignore: boolean;
  private loaded = false;
  private requests: Record<string, RunHistoryEntry[]> = Object.create(null);

  constructor(opts: RunHistoryOptions = {}) {
    this.filePath = opts.filePath;
    this.limit = clampRunHistoryLimit(opts.limit ?? DEFAULT_RUN_HISTORY_LIMIT);
    this.maxTracked = opts.maxTracked && opts.maxTracked > 0 ? Math.floor(opts.maxTracked) : MAX_TRACKED_REQUESTS;
    this.gitignore = !!opts.gitignore;
  }

  get path(): string | undefined { return this.filePath; }
  get enabled(): boolean { return !!this.filePath; }

  configure(opts: RunHistoryOptions): void {
    if (opts.filePath !== undefined && opts.filePath !== this.filePath) {
      this.filePath = opts.filePath || undefined;
      this.loaded = false;
      this.requests = Object.create(null);
    }
    if (opts.limit !== undefined) this.limit = clampRunHistoryLimit(opts.limit);
    if (opts.maxTracked !== undefined && opts.maxTracked > 0) this.maxTracked = Math.floor(opts.maxTracked);
    if (opts.gitignore !== undefined) this.gitignore = opts.gitignore;
  }

  async load(): Promise<void> {
    this.requests = Object.create(null);
    this.loaded = true;
    if (!this.filePath) return;
    let parsed: any;
    try {
      parsed = JSON.parse(await fs.promises.readFile(this.filePath, 'utf8'));
    } catch {
      return;
    }
    const raw = parsed && typeof parsed === 'object' ? parsed.requests : undefined;
    const topKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
    let dirty = !raw || typeof raw !== 'object' || Array.isArray(raw) || parsed.version !== 1
      || topKeys.some(key => key !== 'version' && key !== 'requests');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, list] of Object.entries(raw)) {
        if (!isSafeRequestId(id) || !Array.isArray(list)) {
          dirty = true;
          continue;
        }
        const cleaned: RunHistoryEntry[] = [];
        for (const item of list) {
          const result = sanitizeStoredEntry(item);
          if (!result) {
            dirty = true;
            continue;
          }
          if (result.dropped) dirty = true;
          cleaned.push(result.entry);
        }
        cleaned.sort((a, b) => a.at - b.at);
        const trimmed = cleaned.slice(-this.limit);
        if (trimmed.length !== cleaned.length) dirty = true;
        if (trimmed.length) this.requests[id] = trimmed;
      }
    }
    const before = Object.keys(this.requests).length;
    this.evict();
    if (Object.keys(this.requests).length !== before) dirty = true;
    if (dirty) await this.flush();
  }

  async record(requestId: string, observation: RunObservation): Promise<void> {
    await this.recordAll([{ requestId, observation }]);
  }

  async recordAll(rows: { requestId: string; observation: RunObservation }[]): Promise<void> {
    if (!this.filePath) return;
    await this.ensureLoaded();
    let changed = false;
    for (const row of rows) {
      if (!isSafeRequestId(row.requestId)) continue;
      const entry = buildRunHistoryEntry(row.observation);
      const list = this.requests[row.requestId] ? this.requests[row.requestId].slice() : [];
      list.push(entry);
      this.requests[row.requestId] = list.slice(-this.limit);
      changed = true;
    }
    if (!changed) return;
    this.evict();
    await this.flush();
  }

  async clear(): Promise<void> {
    this.requests = Object.create(null);
    this.loaded = true;
    if (this.filePath) await this.flush();
  }

  entries(requestId: string): RunHistoryEntry[] {
    const list = this.requests[requestId] || [];
    return list.map(copyEntry);
  }

  healthFor(requestId: string): RunHealth {
    return assessRunHealth(this.requests[requestId] || []);
  }

  flagsFor(requestIds: string[]): Record<string, { flaky: boolean; slow: boolean }> {
    const out: Record<string, { flaky: boolean; slow: boolean }> = {};
    for (const id of requestIds) {
      const health = this.healthFor(id);
      if (health.flaky || health.slow) out[id] = { flaky: health.flaky, slow: health.slow };
    }
    return out;
  }

  /** Every request that currently has a Flaky or Slow badge. */
  flaggedIds(): Record<string, { flaky: boolean; slow: boolean }> {
    return this.flagsFor(Object.keys(this.requests));
  }

  reportFor(items: { requestId: string; name: string }[]): HealthReportRow[] {
    const names = new Map<string, string>();
    for (const item of items) {
      if (!isSafeRequestId(item.requestId)) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.requestId;
      names.set(item.requestId, name);
    }
    const rows: HealthReportRow[] = [];
    for (const [requestId, name] of names) {
      const health = this.healthFor(requestId);
      if (!health.flaky && !health.slow) continue;
      rows.push({ requestId, name, ...health });
    }
    return rows;
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  private evict(): void {
    const ids = Object.keys(this.requests);
    if (ids.length <= this.maxTracked) return;
    const ranked = ids.map(id => {
      const list = this.requests[id];
      const at = list.length ? list[list.length - 1].at : 0;
      return { id, at };
    }).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    const extra = ids.length - this.maxTracked;
    for (let i = 0; i < extra; i++) delete this.requests[ranked[i].id];
  }

  private async flush(): Promise<void> {
    if (!this.filePath) return;
    const file = this.filePath;
    const body: RunHistoryFile = { version: 1, requests: this.requests };
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
    await fs.promises.rename(tmp, file);
    await this.maybeGitignore();
  }

  private async maybeGitignore(): Promise<void> {
    if (!this.gitignore || !this.filePath) return;
    if (path.basename(this.filePath) !== RUN_HISTORY_FILENAME) return;
    const dir = path.dirname(this.filePath);
    const marked = await fileExists(path.join(dir, 'manifest.json')) || await fileExists(path.join(dir, 'collections'));
    if (!marked) return;
    await ensureGitignoreEntries(dir, [RUN_HISTORY_FILENAME]);
  }
}

function copyEntry(entry: RunHistoryEntry): RunHistoryEntry {
  return { ...entry, failedAssertions: [...entry.failedAssertions] };
}

function newestExample(
  examples: { status?: number; body?: string; createdAt?: number }[] | undefined
): { status?: number; body?: string; createdAt?: number } | undefined {
  if (!examples?.length) return undefined;
  let best = examples[0];
  let bestAt = typeof best?.createdAt === 'number' ? best.createdAt : Number.NEGATIVE_INFINITY;
  for (const example of examples.slice(1)) {
    const at = typeof example?.createdAt === 'number' ? example.createdAt : Number.NEGATIVE_INFINITY;
    if (at >= bestAt) {
      best = example;
      bestAt = at;
    }
  }
  return best;
}

function missingKeyCount(exampleBody: string | undefined, actualBody: string | undefined): number {
  const expected = jsonObjectKeys(exampleBody);
  const actual = jsonObjectKeys(actualBody);
  if (!expected || !actual) return 0;
  const have = new Set(actual);
  let missing = 0;
  for (const key of expected) {
    if (have.has(key)) continue;
    missing++;
    if (missing >= MAX_CONTRACT_KEY_DRIFT) break;
  }
  return missing;
}

function jsonObjectKeys(text: string | undefined): string[] | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return Object.keys(value);
  } catch {
    return undefined;
  }
}

function assertionName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const trimmed = name.replace(/[\r\n\t]+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ASSERTION_NAME);
}

function sanitizeStatus(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(999, Math.trunc(n));
}

function sanitizeDuration(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 86_400_000);
}

function sanitizeStoredEntry(raw: unknown): { entry: RunHistoryEntry; dropped: boolean } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const dropped = Object.keys(record).some(key => !RUN_HISTORY_ENTRY_KEYS.includes(key as typeof RUN_HISTORY_ENTRY_KEYS[number]));
  const names: string[] = [];
  const rawNames = record.failedAssertions;
  let namesDropped = false;
  if (Array.isArray(rawNames)) {
    for (const name of rawNames) {
      const cleaned = assertionName(name);
      if (cleaned !== name) namesDropped = true;
      if (!cleaned) continue;
      if (!names.includes(cleaned)) names.push(cleaned);
      if (names.length >= MAX_FAILED_ASSERTIONS) break;
    }
    if (rawNames.length !== names.length) namesDropped = true;
  } else if (rawNames !== undefined) {
    namesDropped = true;
  }
  const entry: RunHistoryEntry = {
    at: typeof record.at === 'number' && Number.isFinite(record.at) ? Math.trunc(record.at) : 0,
    status: sanitizeStatus(record.status),
    durationMs: sanitizeDuration(record.durationMs),
    pass: record.pass === true,
    failedAssertions: names,
    contractDrift: sanitizeDrift(record.contractDrift)
  };
  const coerced = entry.at !== record.at
    || entry.status !== record.status
    || entry.durationMs !== record.durationMs
    || entry.pass !== record.pass
    || entry.contractDrift !== record.contractDrift;
  return { entry, dropped: dropped || namesDropped || coerced };
}

function sanitizeDrift(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1 + MAX_CONTRACT_KEY_DRIFT, Math.trunc(n));
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file);
    return true;
  } catch {
    return false;
  }
}
