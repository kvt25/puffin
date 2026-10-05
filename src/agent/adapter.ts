// Translate a draft bundle into Puffin's request shape.
// Placeholders ({{input.key}}, {{envVar}}) stay in the working copy.
// Secrets are substituted only on the in-memory run snapshot.

import { requestToCurl, CurlExport } from '../curl';
import { assertionsFromAgent } from '../assertions';
import {
  AuthConfig, BodyMode, HttpMethod, KV, TLCollection, TLEnvironment, TLFolder, TLRequest, isFolder, genId
} from '../models';
import { VarEngine } from '../vars';
import { DraftBundle, DraftCase, DraftCheck, DraftInput } from './schema';

export interface WorkingInput {
  key: string;
  label?: string;
  description?: string;
  required: boolean;
  secret: boolean;
  defaultValue?: string;
  /** Set only after the user types in the review panel. */
  value?: string;
  userEdited: boolean;
}

export interface AgentProposal {
  name: string;
  method: HttpMethod;
  url: string;
  headers: KV[];
  query: KV[];
  bodyMode: BodyMode;
  bodyText: string;
  authRef?: string;
  expectedStatus?: number[];
  checks: DraftCheck[];
  notes?: string;
}

export interface WorkingCase {
  caseKey: string;
  name: string;
  operation: 'add' | 'update';
  existingRequestId?: string;
  assignedRequestId: string;
  method: HttpMethod;
  url: string;
  headers: KV[];
  query: KV[];
  bodyMode: BodyMode;
  bodyText: string;
  authRef?: string;
  expectedStatus?: number[];
  checks: DraftCheck[];
  notes?: string;
  userEdited: boolean;
  agentDiffFields?: string[];
  agentProposal?: AgentProposal;
  baselineFingerprint?: string;
}

const DIFF_LABELS: (keyof AgentProposal)[] = [
  'name', 'method', 'url', 'headers', 'query', 'bodyMode', 'bodyText', 'authRef', 'expectedStatus', 'checks', 'notes'
];

export interface RequestCatalogItem {
  id: string;
  name: string;
  method: string;
  collectionId: string;
  collectionName: string;
  folderPath: string[];
  url: string;
  headerNames: string[];
}

export interface VariableCatalogItem {
  name: string;
  secret: boolean;
}

/** Request identity and variable names. No values, bodies, or history. */
export function catalogRequests(collections: TLCollection[]): RequestCatalogItem[] {
  const items: RequestCatalogItem[] = [];
  for (const col of collections) {
    walkCatalog(col.root, [], col, items);
  }
  return items;
}

export function catalogVariables(environments: TLEnvironment[]): VariableCatalogItem[] {
  const flags = new Map<string, boolean>();
  for (const env of environments) {
    for (const variable of env.variables || []) {
      if (!variable.key) continue;
      const secret = !!variable.isSecret || (env.secretVariables || []).some(entry => entry.key === variable.key);
      flags.set(variable.key, flags.get(variable.key) === true || secret);
    }
    for (const secret of env.secretVariables || []) {
      if (secret.key) flags.set(secret.key, true);
    }
  }
  return [...flags.entries()].map(([name, secret]) => ({ name, secret }));
}

function walkCatalog(folder: TLFolder, pathNames: string[], col: TLCollection, items: RequestCatalogItem[]): void {
  const next = folder.name === '__root__' ? pathNames : [...pathNames, folder.name];
  for (const child of folder.children) {
    if (isFolder(child)) walkCatalog(child, next, col, items);
    else items.push({
      id: child.id,
      name: child.name,
      method: child.method,
      collectionId: col.id,
      collectionName: col.name,
      folderPath: next,
      url: child.url || '',
      headerNames: (child.headers || []).map(header => header.key).filter(Boolean)
    });
  }
}

export function walkRequests(col: TLCollection, fn: (req: TLRequest) => void): void {
  const stack: TLFolder[] = [col.root];
  while (stack.length) {
    const folder = stack.pop()!;
    for (const child of folder.children) {
      if (isFolder(child)) stack.push(child);
      else fn(child);
    }
  }
}

export function findLinkedRequest(col: TLCollection, bundleId: string, caseKey: string): TLRequest | undefined {
  let found: TLRequest | undefined;
  walkRequests(col, req => {
    if (!found && req.agent?.bundleId === bundleId && req.agent.caseKey === caseKey) found = req;
  });
  return found;
}

export function caseFromBundle(
  draftCase: DraftCase,
  assignedRequestId: string,
  existingRequestId: string | undefined,
  baselineFingerprint: string | undefined
): WorkingCase {
  const bodyMode = draftCase.body?.mode || 'none';
  const bodyText = bodyMode === 'form' || bodyMode === 'multipart'
    ? formatKv(draftCase.body?.form)
    : (draftCase.body?.text || '');
  const expected = normalizeStatus(draftCase.expected?.status);
  return {
    caseKey: draftCase.caseKey,
    name: draftCase.name,
    operation: existingRequestId ? 'update' : (draftCase.operation || 'add'),
    existingRequestId,
    assignedRequestId,
    method: draftCase.method,
    url: urlTemplate(draftCase),
    headers: cloneKv(draftCase.headers),
    query: cloneKv(draftCase.query),
    bodyMode,
    bodyText,
    authRef: draftCase.authRef && draftCase.authRef !== 'none' ? draftCase.authRef : undefined,
    expectedStatus: expected,
    checks: (draftCase.expected?.checks || []).map(c => ({ ...c })),
    notes: draftCase.notes,
    userEdited: false,
    baselineFingerprint
  };
}

export function inputsFromBundle(inputs: DraftInput[] | undefined): WorkingInput[] {
  return (inputs || []).map(input => ({
    key: input.key,
    label: input.label,
    description: input.description,
    required: input.required === true,
    secret: input.secret === true,
    defaultValue: input.default,
    userEdited: false
  }));
}

export function mergeInputs(prev: WorkingInput[] | undefined, incoming: WorkingInput[]): WorkingInput[] {
  const previous = new Map((prev || []).map(input => [input.key, input]));
  const merged = incoming.map(input => {
    const old = previous.get(input.key);
    if (old?.userEdited) {
      return { ...input, value: old.value, userEdited: true };
    }
    return input;
  });
  for (const old of prev || []) {
    if (old.userEdited && !merged.some(input => input.key === old.key)) merged.push(old);
  }
  return merged;
}

export function mergeCases(prev: WorkingCase[] | undefined, incoming: WorkingCase[]): { cases: WorkingCase[]; preserved: string[] } {
  const previous = new Map((prev || []).map(c => [c.caseKey, c]));
  const preserved: string[] = [];
  const cases = incoming.map(incomingCase => {
    const old = previous.get(incomingCase.caseKey);
    if (!old) return incomingCase;
    const assignedRequestId = old.assignedRequestId || incomingCase.assignedRequestId;
    if (!old.userEdited) {
      return { ...incomingCase, assignedRequestId };
    }
    const proposal = proposalOf(incomingCase);
    const agentDiffFields = diffFields(old, proposal);
    preserved.push(old.caseKey);
    return {
      ...old,
      assignedRequestId,
      operation: incomingCase.operation,
      existingRequestId: incomingCase.existingRequestId ?? old.existingRequestId,
      baselineFingerprint: incomingCase.baselineFingerprint,
      agentProposal: proposal,
      agentDiffFields
    };
  });
  return { cases, preserved };
}

export function acceptProposal(working: WorkingCase): WorkingCase {
  if (!working.agentProposal) return { ...working, userEdited: false, agentDiffFields: undefined };
  const proposal = working.agentProposal;
  return {
    ...working,
    name: proposal.name,
    method: proposal.method,
    url: proposal.url,
    headers: cloneKv(proposal.headers),
    query: cloneKv(proposal.query),
    bodyMode: proposal.bodyMode,
    bodyText: proposal.bodyText,
    authRef: proposal.authRef,
    expectedStatus: proposal.expectedStatus ? [...proposal.expectedStatus] : undefined,
    checks: proposal.checks.map(c => ({ ...c })),
    notes: proposal.notes,
    userEdited: false,
    agentProposal: undefined,
    agentDiffFields: undefined
  };
}

export interface ResolvedInput {
  key: string;
  label?: string;
  required: boolean;
  secret: boolean;
  resolved: boolean;
  reason?: string;
}

export function unresolvedInputs(inputs: WorkingInput[]): ResolvedInput[] {
  const out: ResolvedInput[] = [];
  for (const input of inputs) {
    if (!input.required) continue;
    const value = effectiveInput(input);
    if (value === undefined || value === '') {
      out.push({
        key: input.key,
        label: input.label,
        required: true,
        secret: input.secret,
        resolved: false,
        reason: 'required'
      });
    }
  }
  return out;
}

export function effectiveInput(input: WorkingInput): string | undefined {
  if (input.userEdited) return input.value ?? '';
  if (input.value !== undefined) return input.value;
  return input.defaultValue;
}

/** Substitute {{input.key}}. Secret values are left as placeholders unless includeSecrets. */
export function applyInputPlaceholders(text: string, inputs: WorkingInput[], includeSecrets: boolean): string {
  return text.replace(/\{\{\s*input\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g, (match, key: string) => {
    const input = inputs.find(item => item.key === key);
    if (!input) return match;
    if (input.secret && !includeSecrets) return match;
    const value = effectiveInput(input);
    if (value === undefined || value === '') return match;
    return value;
  });
}

export interface MaterializedRequest {
  request: TLRequest;
  expectedStatus?: number[];
  checks: DraftCheck[];
}

export function materializeCase(
  working: WorkingCase,
  inputs: WorkingInput[],
  bundleId: string,
  includeSecrets: boolean,
  auth: AuthConfig | undefined
): MaterializedRequest {
  const sub = (text: string) => applyInputPlaceholders(text, inputs, includeSecrets);
  const headers = working.headers
    .map(row => ({ ...row, key: sub(row.key), value: sub(row.value ?? '') }))
    .filter(row => !SENSITIVE_HEADER.test(row.key));
  const query = working.query.map(row => ({ ...row, key: sub(row.key), value: sub(row.value ?? '') }));
  const bodyText = sub(working.bodyText);
  const request: TLRequest = {
    id: working.existingRequestId || working.assignedRequestId,
    kind: 'request',
    name: sub(working.name),
    method: working.method,
    url: sub(working.url),
    headers,
    queryParams: query,
    body: working.bodyMode === 'none'
      ? { mode: 'none' }
      : working.bodyMode === 'form'
        ? { mode: 'form', form: parseKvText(bodyText) }
        : working.bodyMode === 'multipart'
          ? { mode: 'multipart', multipart: multipartFromText(bodyText) }
          : { mode: working.bodyMode, text: bodyText },
    auth: auth || { type: 'none' },
    assertions: assertionsFromAgent(working.expectedStatus, working.checks),
    agent: { bundleId, caseKey: working.caseKey },
    protocol: 'http',
    createdAt: 0,
    updatedAt: 0
  };
  return { request, expectedStatus: working.expectedStatus, checks: working.checks };
}

const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)$/i;

/**
 * cURL for the reviewed model. Credentials and secret inputs are omitted.
 * Non-secret environment variables are substituted so the command matches the payload.
 */
export function curlForCase(
  working: WorkingCase,
  inputs: WorkingInput[],
  bundleId: string,
  vars: Map<string, string>,
  secretVarKeys: Set<string>
): CurlExport {
  const materialized = materializeCase(working, inputs, bundleId, false, { type: 'none' });
  const req = materialized.request;
  req.auth = { type: 'none' };
  req.headers = (req.headers || []).filter(h => !SENSITIVE_HEADER.test(h.key));
  const engine = new VarEngine(() => [], async () => undefined, () => null);
  const exported = requestToCurl(req, text => engine.substitute(text, publicVars(vars, secretVarKeys)));
  if (working.authRef) {
    exported.warnings = [...exported.warnings, 'Credentials are omitted. Puffin applies authRef when you run the request.'];
  }
  return exported;
}

export function secretVarKeys(env: TLEnvironment | undefined): Set<string> {
  const keys = new Set<string>();
  if (!env) return keys;
  for (const variable of env.variables || []) {
    if (variable.isSecret && variable.key) keys.add(variable.key);
  }
  for (const secret of env.secretVariables || []) {
    if (secret.key) keys.add(secret.key);
  }
  return keys;
}

export function formatKv(rows: { key: string; value?: string; enabled?: boolean }[] | undefined): string {
  return (rows || []).filter(row => row.enabled !== false).map(row => `${row.key}: ${row.value ?? ''}`).join('\n');
}

function multipartFromText(text: string): { key: string; value?: string; filePath?: string; enabled?: boolean }[] {
  return parseKvText(text).map(row => {
    const value = row.value || '';
    if (value.startsWith('@')) return { key: row.key, filePath: value.slice(1), enabled: row.enabled };
    return { key: row.key, value, enabled: row.enabled };
  });
}

export function parseKvText(text: string): KV[] {
  const rows: KV[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) rows.push({ key: trimmed, value: '', enabled: true });
    else rows.push({ key: trimmed.slice(0, idx).trim(), value: trimmed.slice(idx + 1).trim(), enabled: true });
  }
  return rows;
}

export function newRequestId(): string {
  return genId();
}

function publicVars(vars: Map<string, string>, secretKeys: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of vars) {
    if (!secretKeys.has(key)) out.set(key, value);
  }
  return out;
}

function urlTemplate(draftCase: DraftCase): string {
  if (draftCase.url) return draftCase.url;
  const path = draftCase.path || '/';
  const suffix = path.startsWith('/') ? path : `/${path}`;
  if (draftCase.baseUrlInput) return `{{input.${draftCase.baseUrlInput}}}${suffix}`;
  return path;
}

function normalizeStatus(status: number | number[] | undefined): number[] | undefined {
  if (status === undefined) return undefined;
  return Array.isArray(status) ? [...status] : [status];
}

function cloneKv(rows: { key: string; value?: string; enabled?: boolean }[] | undefined): KV[] {
  return (rows || []).map(row => ({ key: row.key, value: row.value ?? '', enabled: row.enabled !== false }));
}

function proposalOf(working: WorkingCase): AgentProposal {
  return {
    name: working.name,
    method: working.method,
    url: working.url,
    headers: cloneKv(working.headers),
    query: cloneKv(working.query),
    bodyMode: working.bodyMode,
    bodyText: working.bodyText,
    authRef: working.authRef,
    expectedStatus: working.expectedStatus ? [...working.expectedStatus] : undefined,
    checks: working.checks.map(c => ({ ...c })),
    notes: working.notes
  };
}

function diffFields(current: WorkingCase, proposal: AgentProposal): string[] {
  const fields: string[] = [];
  const currentProposal = proposalOf(current);
  for (const key of DIFF_LABELS) {
    const left = key === 'headers' || key === 'query' || key === 'checks' || key === 'expectedStatus'
      ? JSON.stringify(currentProposal[key] ?? null)
      : String(currentProposal[key] ?? '');
    const right = key === 'headers' || key === 'query' || key === 'checks' || key === 'expectedStatus'
      ? JSON.stringify(proposal[key] ?? null)
      : String(proposal[key] ?? '');
    if (left !== right) fields.push(key === 'bodyText' || key === 'bodyMode' ? 'body' : key);
  }
  return [...new Set(fields)];
}
