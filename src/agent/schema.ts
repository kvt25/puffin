// Agent-facing draft bundle. Kept separate from puffin-data.json.
// The published contract is schemas/puffin-draft-bundle.v1.json.
// This validator enforces that contract; it does not accept `approved`.

import * as fs from 'fs';
import * as path from 'path';
import { BodyMode, HttpMethod } from '../models';

export const SCHEMA_VERSION = 'puffin.draftBundle.v1';
export const INTEGRATION_VERSION = '1';

const BUNDLE_KEYS = new Set(['schemaVersion', 'bundleId', 'targetCollection', 'baseRevision', 'inputs', 'cases', 'sideEffectNotes']);
const TARGET_KEYS = new Set(['id', 'name']);
const INPUT_KEYS = new Set(['key', 'label', 'description', 'required', 'default', 'secret']);
const CASE_KEYS = new Set([
  'caseKey', 'name', 'operation', 'existingRequestId', 'method', 'url', 'path', 'baseUrlInput',
  'headers', 'query', 'body', 'authRef', 'expected', 'notes'
]);
const KV_KEYS = new Set(['key', 'value', 'enabled']);
const BODY_KEYS = new Set(['mode', 'text', 'form']);
const EXPECTED_KEYS = new Set(['status', 'checks']);
const CHECK_KEYS = new Set(['pointer', 'op', 'type', 'value']);

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']);
const BODY_MODES = new Set(['none', 'json', 'text', 'xml', 'form', 'graphql', 'multipart']);
const CHECK_OPS = new Set(['exists', 'type', 'equals']);
const JSON_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'null']);
const INPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const CASE_KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
const AUTH_REF_RE = /^(?:none|request:[A-Za-z0-9_-]+|env-secret:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+)$/;

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface DraftInput {
  key: string;
  label?: string;
  description?: string;
  required?: boolean;
  default?: string;
  secret?: boolean;
}

export interface DraftKV {
  key: string;
  value?: string;
  enabled?: boolean;
}

export interface DraftCheck {
  pointer: string;
  op: 'exists' | 'type' | 'equals';
  type?: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';
  value?: unknown;
}

export interface DraftCase {
  caseKey: string;
  name: string;
  operation?: 'add' | 'update';
  existingRequestId?: string;
  method: HttpMethod;
  url?: string;
  path?: string;
  baseUrlInput?: string;
  headers?: DraftKV[];
  query?: DraftKV[];
  body?: { mode: BodyMode; text?: string; form?: DraftKV[] };
  authRef?: string;
  expected?: { status?: number | number[]; checks?: DraftCheck[] };
  notes?: string;
}

export interface DraftBundle {
  schemaVersion: typeof SCHEMA_VERSION;
  bundleId: string;
  targetCollection: { id?: string; name?: string };
  baseRevision?: string;
  inputs?: DraftInput[];
  cases: DraftCase[];
  sideEffectNotes?: string[];
}

export type ValidationResult =
  | { ok: true; bundle: DraftBundle }
  | { ok: false; errors: ValidationIssue[] };

let cachedSchema: unknown;

/** Published JSON Schema. Packaged next to the extension (`schemas/` at the repo / vsix root). */
export function loadDraftBundleSchema(): unknown {
  if (!cachedSchema) {
    const file = path.join(__dirname, '..', '..', 'schemas', 'puffin-draft-bundle.v1.json');
    cachedSchema = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return cachedSchema;
}

export function validateDraftBundle(input: unknown): ValidationResult {
  const errors: ValidationIssue[] = [];
  if (!isObj(input)) {
    return { ok: false, errors: [{ path: '', message: 'Bundle must be a JSON object.' }] };
  }
  if (containsApproved(input)) {
    errors.push({ path: 'approved', message: 'Agent approval is not accepted. The user reviews the draft in Puffin.' });
  }
  unknownKeys(input, BUNDLE_KEYS, '', errors);
  if (input.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ path: 'schemaVersion', message: `schemaVersion must be ${SCHEMA_VERSION}.` });
  }
  stringField(input, 'bundleId', '', 1, 200, errors, true);
  const target = input.targetCollection;
  if (!isObj(target)) {
    errors.push({ path: 'targetCollection', message: 'targetCollection is required.' });
  } else {
    unknownKeys(target, TARGET_KEYS, 'targetCollection', errors);
    if (target.id !== undefined) stringField(target, 'id', 'targetCollection', 1, 80, errors, false);
    if (target.name !== undefined) stringField(target, 'name', 'targetCollection', 1, 200, errors, false);
    if (!nonEmpty(target.id) && !nonEmpty(target.name)) {
      errors.push({ path: 'targetCollection', message: 'Provide a collection id or name.' });
    }
  }
  if (input.baseRevision !== undefined) stringField(input, 'baseRevision', '', 1, 128, errors, false);
  if (input.inputs !== undefined) validateInputs(input.inputs, errors);
  if (!Array.isArray(input.cases) || input.cases.length < 1) {
    errors.push({ path: 'cases', message: 'At least one case is required.' });
  } else if (input.cases.length > 25) {
    errors.push({ path: 'cases', message: 'At most 25 cases are allowed.' });
  } else {
    const seen = new Set<string>();
    input.cases.forEach((c, i) => validateCase(c, i, seen, errors));
  }
  if (input.sideEffectNotes !== undefined) {
    if (!Array.isArray(input.sideEffectNotes) || input.sideEffectNotes.length > 20) {
      errors.push({ path: 'sideEffectNotes', message: 'sideEffectNotes must be an array of at most 20 strings.' });
    } else {
      input.sideEffectNotes.forEach((n, i) => {
        if (typeof n !== 'string' || n.length > 500) {
          errors.push({ path: `sideEffectNotes.${i}`, message: 'Note must be a string of at most 500 characters.' });
        }
      });
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, bundle: input as unknown as DraftBundle };
}

function validateInputs(inputs: unknown, errors: ValidationIssue[]): void {
  if (!Array.isArray(inputs) || inputs.length > 50) {
    errors.push({ path: 'inputs', message: 'inputs must be an array of at most 50 entries.' });
    return;
  }
  const seen = new Set<string>();
  inputs.forEach((raw, i) => {
    const p = `inputs.${i}`;
    if (!isObj(raw)) {
      errors.push({ path: p, message: 'Input must be an object.' });
      return;
    }
    unknownKeys(raw, INPUT_KEYS, p, errors);
    if (typeof raw.key !== 'string' || !INPUT_KEY_RE.test(raw.key)) {
      errors.push({ path: `${p}.key`, message: 'Input key must match ^[A-Za-z_][A-Za-z0-9_-]{0,63}$.' });
    } else if (seen.has(raw.key)) {
      errors.push({ path: `${p}.key`, message: `Duplicate input key ${raw.key}.` });
    } else {
      seen.add(raw.key);
    }
    if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 200)) {
      errors.push({ path: `${p}.label`, message: 'label must be a string of at most 200 characters.' });
    }
    if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 500)) {
      errors.push({ path: `${p}.description`, message: 'description must be a string of at most 500 characters.' });
    }
    if (raw.required !== undefined && typeof raw.required !== 'boolean') {
      errors.push({ path: `${p}.required`, message: 'required must be a boolean.' });
    }
    if (raw.secret !== undefined && typeof raw.secret !== 'boolean') {
      errors.push({ path: `${p}.secret`, message: 'secret must be a boolean.' });
    }
    if (raw.default !== undefined && (typeof raw.default !== 'string' || raw.default.length > 4000)) {
      errors.push({ path: `${p}.default`, message: 'default must be a string of at most 4000 characters.' });
    }
  });
}

function validateCase(raw: unknown, index: number, seen: Set<string>, errors: ValidationIssue[]): void {
  const p = `cases.${index}`;
  if (!isObj(raw)) {
    errors.push({ path: p, message: 'Case must be an object.' });
    return;
  }
  unknownKeys(raw, CASE_KEYS, p, errors);
  if (raw.operation === 'delete') {
    errors.push({ path: `${p}.operation`, message: 'Deleting requests is not supported in this version.' });
  } else if (raw.operation !== undefined && raw.operation !== 'add' && raw.operation !== 'update') {
    errors.push({ path: `${p}.operation`, message: 'operation must be add or update.' });
  }
  if (typeof raw.caseKey !== 'string' || !CASE_KEY_RE.test(raw.caseKey)) {
    errors.push({ path: `${p}.caseKey`, message: 'caseKey must match ^[A-Za-z0-9_-]{1,80}$.' });
  } else if (seen.has(raw.caseKey)) {
    errors.push({ path: `${p}.caseKey`, message: `Duplicate caseKey ${raw.caseKey}.` });
  } else {
    seen.add(raw.caseKey);
  }
  if (typeof raw.name !== 'string' || raw.name.length < 1 || raw.name.length > 200) {
    errors.push({ path: `${p}.name`, message: 'name must be 1–200 characters.' });
  }
  if (typeof raw.method !== 'string' || !METHODS.has(raw.method)) {
    errors.push({ path: `${p}.method`, message: 'method is not a supported HTTP method.' });
  }
  if (raw.existingRequestId !== undefined) stringField(raw, 'existingRequestId', p, 1, 80, errors, false);
  if (raw.url !== undefined && (typeof raw.url !== 'string' || raw.url.length > 4000)) {
    errors.push({ path: `${p}.url`, message: 'url must be a string of at most 4000 characters.' });
  }
  if (raw.path !== undefined && (typeof raw.path !== 'string' || raw.path.length > 2000)) {
    errors.push({ path: `${p}.path`, message: 'path must be a string of at most 2000 characters.' });
  }
  if (raw.baseUrlInput !== undefined && (typeof raw.baseUrlInput !== 'string' || !INPUT_KEY_RE.test(raw.baseUrlInput))) {
    errors.push({ path: `${p}.baseUrlInput`, message: 'baseUrlInput must be an input key.' });
  }
  const hasUrl = typeof raw.url === 'string' && raw.url.length > 0;
  const hasPath = typeof raw.path === 'string' && raw.path.length > 0;
  if (!hasUrl && !(hasPath && typeof raw.baseUrlInput === 'string')) {
    errors.push({ path: `${p}.url`, message: 'Provide url, or path together with baseUrlInput.' });
  }
  if (raw.headers !== undefined) validateKvs(raw.headers, `${p}.headers`, errors);
  if (raw.query !== undefined) validateKvs(raw.query, `${p}.query`, errors);
  if (raw.body !== undefined) validateBody(raw.body, `${p}.body`, errors);
  if (raw.authRef !== undefined) {
    if (typeof raw.authRef !== 'string' || raw.authRef.length > 200 || !AUTH_REF_RE.test(raw.authRef)) {
      errors.push({ path: `${p}.authRef`, message: 'authRef must be none, request:<id>, or env-secret:<envId>:<secretId>.' });
    }
  }
  if (raw.notes !== undefined && (typeof raw.notes !== 'string' || raw.notes.length > 500)) {
    errors.push({ path: `${p}.notes`, message: 'notes must be a string of at most 500 characters.' });
  }
  if (raw.expected !== undefined) validateExpected(raw.expected, `${p}.expected`, errors);
}

function validateBody(raw: unknown, p: string, errors: ValidationIssue[]): void {
  if (!isObj(raw)) {
    errors.push({ path: p, message: 'body must be an object.' });
    return;
  }
  unknownKeys(raw, BODY_KEYS, p, errors);
  if (typeof raw.mode !== 'string' || !BODY_MODES.has(raw.mode)) {
    errors.push({ path: `${p}.mode`, message: 'body.mode must be none, json, text, xml, form, graphql, or multipart.' });
  }
  if (raw.mode === 'binary') {
    errors.push({ path: `${p}.mode`, message: 'binary bodies are not supported in draft bundles.' });
  }
  if (raw.text !== undefined && (typeof raw.text !== 'string' || raw.text.length > 100000)) {
    errors.push({ path: `${p}.text`, message: 'body.text must be a string of at most 100000 characters.' });
  }
  if (raw.form !== undefined) validateKvs(raw.form, `${p}.form`, errors);
  if (raw.mode === 'multipart' && Array.isArray(raw.form)) {
    raw.form.forEach((row, i) => {
      if (!isObj(row) || typeof row.value !== 'string') return;
      if (row.value.trim().startsWith('@')) {
        errors.push({
          path: `${p}.form.${i}.value`,
          message: 'File paths are not supported in draft bundles. Attach files in the Puffin editor.'
        });
      }
    });
  }
}

function validateExpected(raw: unknown, p: string, errors: ValidationIssue[]): void {
  if (!isObj(raw)) {
    errors.push({ path: p, message: 'expected must be an object.' });
    return;
  }
  unknownKeys(raw, EXPECTED_KEYS, p, errors);
  if (raw.status !== undefined && !validStatus(raw.status)) {
    errors.push({ path: `${p}.status`, message: 'status must be an integer 100–599 or an array of them.' });
  }
  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks) || raw.checks.length > 30) {
      errors.push({ path: `${p}.checks`, message: 'checks must be an array of at most 30 entries.' });
      return;
    }
    raw.checks.forEach((c, i) => validateCheck(c, `${p}.checks.${i}`, errors));
  }
}

function validateCheck(raw: unknown, p: string, errors: ValidationIssue[]): void {
  if (!isObj(raw)) {
    errors.push({ path: p, message: 'check must be an object.' });
    return;
  }
  unknownKeys(raw, CHECK_KEYS, p, errors);
  if (typeof raw.pointer !== 'string' || raw.pointer.length > 500 || (raw.pointer !== '' && !raw.pointer.startsWith('/'))) {
    errors.push({ path: `${p}.pointer`, message: 'pointer must be empty or a JSON Pointer starting with /.' });
  }
  if (typeof raw.op !== 'string' || !CHECK_OPS.has(raw.op)) {
    errors.push({ path: `${p}.op`, message: 'op must be exists, type, or equals.' });
    return;
  }
  if (raw.op === 'type' && (typeof raw.type !== 'string' || !JSON_TYPES.has(raw.type))) {
    errors.push({ path: `${p}.type`, message: 'type checks require type string|number|boolean|object|array|null.' });
  }
  if (raw.op === 'equals' && !Object.prototype.hasOwnProperty.call(raw, 'value')) {
    errors.push({ path: `${p}.value`, message: 'equals checks require value.' });
  }
}

function validateKvs(raw: unknown, p: string, errors: ValidationIssue[]): void {
  if (!Array.isArray(raw) || raw.length > 40) {
    errors.push({ path: p, message: 'Must be an array of at most 40 key/value rows.' });
    return;
  }
  raw.forEach((row, i) => {
    const rp = `${p}.${i}`;
    if (!isObj(row)) {
      errors.push({ path: rp, message: 'Row must be an object.' });
      return;
    }
    unknownKeys(row, KV_KEYS, rp, errors);
    if (typeof row.key !== 'string' || row.key.length < 1 || row.key.length > 200) {
      errors.push({ path: `${rp}.key`, message: 'key must be 1–200 characters.' });
    }
    if (row.value !== undefined && (typeof row.value !== 'string' || row.value.length > 8000)) {
      errors.push({ path: `${rp}.value`, message: 'value must be a string of at most 8000 characters.' });
    }
    if (row.enabled !== undefined && typeof row.enabled !== 'boolean') {
      errors.push({ path: `${rp}.enabled`, message: 'enabled must be a boolean.' });
    }
  });
}

function validStatus(status: unknown): boolean {
  if (typeof status === 'number') return validStatusCode(status);
  if (!Array.isArray(status) || status.length < 1 || status.length > 10) return false;
  return status.every(validStatusCode);
}

function validStatusCode(n: unknown): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;
}

function stringField(
  obj: Record<string, unknown>, key: string, prefix: string,
  min: number, max: number, errors: ValidationIssue[], required: boolean
): void {
  const pathName = prefix ? `${prefix}.${key}` : key;
  const v = obj[key];
  if (v === undefined) {
    if (required) errors.push({ path: pathName, message: `${key} is required.` });
    return;
  }
  if (typeof v !== 'string' || v.length < min || v.length > max) {
    errors.push({ path: pathName, message: `${key} must be a string of ${min}–${max} characters.` });
  }
}

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, prefix: string, errors: ValidationIssue[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const pathName = prefix ? `${prefix}.${key}` : key;
      errors.push({ path: pathName, message: `Unknown property "${key}".` });
    }
  }
}

export function containsApproved(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsApproved);
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key.toLowerCase() === 'approved') return true;
    if (containsApproved(child)) return true;
  }
  return false;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}
