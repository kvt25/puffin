// Agent-facing HTTP results.
// Status, timing, selected headers, a capped JSON body, extracts, and assertions.
// Secret values are replaced with <SECRET>, the same placeholder copy-as-code uses.

import { materializeSecret, secretRefId } from '../authSecrets';
import { evaluateSavedAssertions } from '../assertions';
import { collectExtractWrites } from '../extract';
import { AuthConfig, TLEnvironment, TLRequest } from '../models';
import { SECRET_PLACEHOLDER, scrubSecretValues, secretKeysForEnv } from '../snippets';
import type { SendResult } from '../sender';
import { VarEngine } from '../vars';
import { AssertionResult, boundPreview } from './safety';

export const AGENT_BODY_CAP = 32 * 1024;

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[-_]?key|credential|cookie|session)/i;
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-amz-security-token)$/i;
const SENT_AUTH_HEADER = /^(authorization|proxy-authorization|x-amz-security-token)$/i;
const HOP_HEADER = /^(connection|keep-alive|transfer-encoding|trailer|upgrade)$/i;

export interface AgentBody {
  json?: unknown;
  text: string;
  truncated: boolean;
  bytes: number;
}

export interface AgentExtractValue {
  name: string;
  value: string;
  scope: string;
  source: string;
}

export interface AgentResponseShape {
  httpStatus?: number;
  httpStatusText?: string;
  durationMs?: number;
  timing: { durationMs: number };
  headers: Record<string, string>;
  body: AgentBody;
  extracts: AgentExtractValue[];
  assertions: AssertionResult[];
  preview?: string;
  error?: string;
  url?: string;
}

export function shapeAgentResponse(args: {
  sent: SendResult;
  assertions: AssertionResult[];
  extracts: AgentExtractValue[];
  secrets: string[];
  /** When set, include the short draft-run preview alongside the capped body. */
  preview?: boolean;
}): AgentResponseShape {
  const secrets = args.secrets.filter(value => typeof value === 'string' && value.length > 0);
  const response = args.sent.response;
  const durationMs = response?.timeMs ?? 0;
  const rawBody = response?.bodyText ?? '';
  const body = capBody(rawBody, secrets);
  const headers = selectHeaders(response?.headers || {}, secrets);
  const extracts = args.extracts.map(item => ({
    ...item,
    value: scrubSecretValues(item.value, secrets)
  }));
  const error = args.sent.error ? scrubSecretValues(args.sent.error, secrets) : undefined;
  const url = args.sent.request?.url ? scrubSecretValues(args.sent.request.url, secrets) : undefined;
  const shape: AgentResponseShape = {
    httpStatus: response?.status,
    httpStatusText: response?.statusText,
    durationMs,
    timing: { durationMs },
    headers,
    body,
    extracts,
    assertions: args.assertions,
    error,
    url
  };
  if (args.preview) shape.preview = boundPreview(rawBody, secrets);
  return shape;
}

export function assertionsForSend(sent: SendResult, req: TLRequest): AssertionResult[] {
  if (!sent.response || sent.error) return [];
  return evaluateSavedAssertions(sent.response.status, sent.response.bodyText, req.assertions);
}

export function extractsForSend(req: TLRequest, sent: SendResult): AgentExtractValue[] {
  if (!sent.response) return [];
  const rules = req.extracts;
  const writes = collectExtractWrites(rules, {
    headers: sent.response.headers,
    bodyText: sent.response.bodyText
  });
  return writes.map(write => {
    const rule = (rules || []).find(item => item.name === write.name && item.scope === write.scope);
    return {
      name: write.name,
      value: write.value,
      scope: write.scope,
      source: rule?.source || 'json'
    };
  });
}

export function envSecretValues(
  env: TLEnvironment | undefined,
  original: Map<string, string>,
  used: Map<string, string>
): string[] {
  const secrets: string[] = [];
  for (const key of secretKeysForEnv(env)) {
    const prior = original.get(key);
    const value = used.get(key);
    if (prior) secrets.push(prior);
    if (value && value !== prior) secrets.push(value);
  }
  return secrets;
}

export function literalAuthSecrets(auth: AuthConfig | undefined): string[] {
  const secrets: string[] = [];
  for (const value of authSecretRaws(auth)) {
    if (value && !value.includes('{{') && !secretRefId(value)) secrets.push(value);
  }
  return secrets;
}

/** Auth fields after {{variable}} substitution. `secret:<id>` stays for materializeAuthSecrets. */
export function authFieldSecrets(auth: AuthConfig | undefined, vars: Map<string, string>): string[] {
  const engine = new VarEngine(() => [], async () => undefined, () => null);
  const secrets: string[] = [];
  for (const raw of authSecretRaws(auth)) {
    if (!raw || secretRefId(raw)) continue;
    const value = engine.substitute(raw, vars);
    if (value && !value.includes('{{')) secrets.push(value);
  }
  return secrets;
}

/** Values behind `secret:<id>` on auth fields. Other fields are left to authFieldSecrets. */
export async function materializedAuthSecrets(
  auth: AuthConfig | undefined,
  secretGet?: (id: string) => Promise<string | undefined>
): Promise<string[]> {
  const secrets: string[] = [];
  for (const raw of authSecretRaws(auth)) {
    if (!secretRefId(raw)) continue;
    const value = await materializeSecret(raw, secretGet);
    if (value) secrets.push(value);
  }
  return secrets;
}

/**
 * Authorization material from the request that was just sent.
 * The access token, AWS signature, and session token are not on the saved auth config.
 */
export function outboundAuthSecrets(headers: Record<string, string> | undefined): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(headers || {})) {
    if (!value || !SENT_AUTH_HEADER.test(key)) continue;
    secrets.push(value);
    const bearer = /^Bearer\s+(\S+)/i.exec(value.trim());
    if (bearer) secrets.push(bearer[1]);
    const signature = /Signature=([0-9a-f]+)/i.exec(value);
    if (signature) secrets.push(signature[1]);
  }
  return secrets;
}

function authSecretRaws(auth: AuthConfig | undefined): (string | undefined)[] {
  return [
    auth?.bearer?.token,
    auth?.basic?.password,
    auth?.digest?.password,
    auth?.ntlm?.password,
    auth?.oauth2?.clientSecret,
    auth?.oauth2?.password,
    auth?.hawk?.authKey,
    auth?.awssigv4?.secretAccessKey,
    auth?.awssigv4?.sessionToken
  ];
}

export function headerSecretValues(req: TLRequest): string[] {
  const secrets: string[] = [];
  for (const header of req.headers || []) {
    const value = header.value ?? '';
    if (!value || value.includes('{{')) continue;
    if (SECRET_HEADER.test(header.key) || SECRET_KEY.test(header.key)) secrets.push(value);
  }
  return secrets;
}

export function selectHeaders(headers: Record<string, string>, secrets: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(headers || {}).slice(0, 40);
  for (const [key, value] of entries) {
    if (!key || HOP_HEADER.test(key)) continue;
    if (SECRET_HEADER.test(key) || SECRET_KEY.test(key)) {
      out[key] = SECRET_PLACEHOLDER;
      continue;
    }
    const scrubbed = scrubSecretValues(value ?? '', secrets);
    out[key] = scrubbed.length > 512 ? scrubbed.slice(0, 512) : scrubbed;
  }
  return out;
}

export function capBody(bodyText: string, secrets: string[]): AgentBody {
  const raw = bodyText ?? '';
  const bytes = Buffer.byteLength(raw, 'utf8');
  let text = raw;
  let json: unknown;
  const trimmed = text.trim();
  const looksJson = (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (looksJson) {
    try {
      json = scrubJsonSecrets(JSON.parse(text), secrets);
      text = JSON.stringify(json);
    } catch {
      json = undefined;
    }
  }
  text = scrubSecretValues(text, secrets);
  let truncated = false;
  if (Buffer.byteLength(text, 'utf8') > AGENT_BODY_CAP) {
    truncated = true;
    text = truncateUtf8(text, AGENT_BODY_CAP);
    json = undefined;
  }
  const body: AgentBody = { text, truncated, bytes };
  if (json !== undefined) body.json = json;
  return body;
}

function scrubJsonSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return scrubSecretValues(value, secrets);
  if (Array.isArray(value)) return value.map(item => scrubJsonSecrets(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = scrubSecretValues(key, secrets);
      out[safeKey] = SECRET_KEY.test(key) ? SECRET_PLACEHOLDER : scrubJsonSecrets(child, secrets);
    }
    return out;
  }
  return value;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}
