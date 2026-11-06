// One-shot send for puffin_runRequest and `puffin send`.
// Overrides (env, variables, path params, headers) are applied to a copy and are not saved.
// Localhost, 127.0.0.1, and ::1 can skip the editor confirmation. Every other host confirms.

import { prepareRequest, varsWithInheritance } from '../inherit';
import { AuthConfig, KV, TLCollection, TLEnvironment, TLRequest } from '../models';
import { VarEngine } from '../vars';

export interface RunRequestInput {
  id?: string;
  requestId?: string;
  draftId?: string;
  env?: string;
  variables?: Record<string, string>;
  pathParams?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface RunOverrides {
  variables?: Record<string, string>;
  pathParams?: Record<string, string>;
  headers?: Record<string, string>;
}

/** Free CLI send and the default confirmation skip. Exact hosts only. */
export function isFreeLocalUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return isFreeLocalHost(url.hostname);
}

export function isFreeLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/** True when VS Code should show the Allow prompt before invoke. */
export function shouldConfirmRequest(url: string, autoAllowLocalhost: boolean): boolean {
  if (autoAllowLocalhost && isFreeLocalUrl(url)) return false;
  return true;
}

/**
 * Hosts this send can contact: the request URL, plus OAuth token and refresh
 * URLs after the same variable substitution the token POST uses.
 * Confirmation is skipped only when every one of them is free-local.
 */
export function confirmationTargets(request: TLRequest, vars: Map<string, string>): string[] {
  const urls = [previewResolvedUrl(request.url || '', vars)];
  for (const raw of oauthTokenUrls(request.auth)) {
    const resolved = previewResolvedUrl(raw, vars);
    if (!urls.includes(resolved)) urls.push(resolved);
  }
  return urls;
}

export function shouldConfirmTargets(urls: string[], autoAllowLocalhost: boolean): boolean {
  return urls.some(url => shouldConfirmRequest(url, autoAllowLocalhost));
}

function oauthTokenUrls(auth: AuthConfig | undefined): string[] {
  if (!auth || auth.type !== 'oauth2' || !auth.oauth2) return [];
  const urls: string[] = [];
  for (const raw of [auth.oauth2.accessTokenUrl, auth.oauth2.refreshTokenUrl]) {
    const trimmed = (raw || '').trim();
    if (trimmed) urls.push(trimmed);
  }
  return urls;
}

export function normalizeRunInput(raw: unknown): RunRequestInput {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  return {
    id: text(obj.id) || undefined,
    requestId: text(obj.requestId) || undefined,
    draftId: text(obj.draftId) || undefined,
    env: text(obj.env) || undefined,
    variables: stringMap(obj.variables),
    pathParams: stringMap(obj.pathParams),
    headers: stringMap(obj.headers)
  };
}

export function applyRunOverrides(
  req: TLRequest,
  vars: Map<string, string>,
  overrides: RunOverrides
): { request: TLRequest; vars: Map<string, string> } {
  const nextVars = new Map(vars);
  const request = cloneRequest(req);
  for (const [key, value] of Object.entries(overrides.variables || {})) {
    if (key) nextVars.set(key, value);
  }
  let url = request.url || '';
  for (const [key, value] of Object.entries(overrides.pathParams || {})) {
    if (!key) continue;
    nextVars.set(key, value);
    url = applyPathParam(url, key, value);
  }
  request.url = url;
  if (overrides.headers && Object.keys(overrides.headers).length) {
    request.headers = applyHeaderOverrides(request.headers || [], overrides.headers);
  }
  return { request, vars: nextVars };
}

/**
 * Resolve the environment for this send only.
 * A named env is not written back as the active environment.
 * The returned map is a copy.
 */
export async function resolveRunEnvironment(
  col: TLCollection | undefined,
  envName: string | undefined,
  deps: {
    environments: TLEnvironment[];
    secretGet: (id: string) => Promise<string | undefined>;
    resolveVars: (col: TLCollection | undefined) => Promise<{ env: TLEnvironment | undefined; vars: Map<string, string> }>;
  }
): Promise<{ env?: TLEnvironment; vars: Map<string, string> } | { error: string }> {
  if (!envName) {
    const resolved = await deps.resolveVars(col);
    return { env: resolved.env, vars: new Map(resolved.vars) };
  }
  const env = deps.environments.find(item => item.id === envName || item.name === envName);
  if (!env) return { error: `Environment not found: ${envName}` };
  const vars = new Map<string, string>();
  for (const variable of env.variables || []) {
    if (variable.enabled !== false && variable.key) vars.set(variable.key, variable.value ?? '');
  }
  for (const secret of env.secretVariables || []) {
    if (!secret.key) continue;
    try {
      const value = await deps.secretGet(secret.id);
      vars.set(secret.key, value ?? '');
    } catch {
      vars.set(secret.key, '');
    }
  }
  return { env, vars };
}

/** Inheritance, then overrides, on copies. The saved request is not modified. */
export function prepareSendable(
  col: TLCollection | undefined,
  req: TLRequest,
  vars: Map<string, string>,
  overrides: RunOverrides,
  environment?: TLEnvironment | null
): { request: TLRequest; vars: Map<string, string> } {
  const prepared = prepareRequest(col, cloneRequest(req), environment);
  const inherited = varsWithInheritance(vars, prepared.inheritedVars);
  return applyRunOverrides(prepared.request, inherited, overrides);
}

export function previewResolvedUrl(url: string, vars: Map<string, string>): string {
  const engine = new VarEngine(() => [], async () => undefined, () => null);
  const substituted = engine.substitute((url || '').trim(), vars);
  return /^https?:\/\//i.test(substituted) ? substituted : `https://${substituted}`;
}

function applyPathParam(url: string, key: string, value: string): string {
  if (!/^[\w.$-]+$/.test(key)) return url;
  const enc = encodeURIComponent(value);
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // {key} but not the inner braces of {{key}}, which the variable engine owns.
  let out = url.replace(new RegExp(`(?<!\\{)\\{${escaped}\\}(?!\\})`, 'g'), enc);
  out = out.replace(new RegExp(`(^|[/?#&]):${escaped}(?=[/?#&]|$)`, 'g'), `$1${enc}`);
  return out;
}

function applyHeaderOverrides(headers: KV[], overrides: Record<string, string>): KV[] {
  const next = headers.map(header => ({ ...header }));
  for (const [key, value] of Object.entries(overrides)) {
    if (!key) continue;
    const index = next.findIndex(header => header.key.toLowerCase() === key.toLowerCase());
    if (index >= 0) next[index] = { ...next[index], key, value, enabled: true };
    else next.push({ key, value, enabled: true });
  }
  return next;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (!key || child == null) continue;
    if (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean') out[key] = String(child);
  }
  return Object.keys(out).length ? out : undefined;
}

function cloneRequest(req: TLRequest): TLRequest {
  return JSON.parse(JSON.stringify(req)) as TLRequest;
}
