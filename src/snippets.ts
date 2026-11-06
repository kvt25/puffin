// Code snippets for a request that is already resolved.
// Resolution (inheritance, {{variables}}, secret redaction) happens first.
// Generators are pure: same SnippetRequest always yields the same source.

import { requestToCurl } from './curl';
import { prepareRequest, varsWithInheritance } from './inherit';
import {
  AuthConfig, BodyMode, HttpMethod, KV, RequestBody, TLCollection, TLEnvironment, TLRequest
} from './models';
import { VarEngine } from './vars';

export const SECRET_PLACEHOLDER = '<SECRET>';

export const SNIPPET_LANGUAGES = [
  { id: 'curl', label: 'cURL', vscodeLanguage: 'shellscript' },
  { id: 'java-httpclient', label: 'Java HttpClient', vscodeLanguage: 'java' },
  { id: 'java-okhttp', label: 'Java OkHttp', vscodeLanguage: 'java' },
  { id: 'python-requests', label: 'Python requests', vscodeLanguage: 'python' },
  { id: 'javascript-fetch', label: 'JavaScript fetch', vscodeLanguage: 'javascript' },
  { id: 'node-axios', label: 'Node axios', vscodeLanguage: 'javascript' },
  { id: 'go-net-http', label: 'Go net/http', vscodeLanguage: 'go' }
] as const;

export type SnippetLanguage = typeof SNIPPET_LANGUAGES[number]['id'];

export interface SnippetField {
  key: string;
  value: string;
}

export interface SnippetPart {
  key: string;
  value?: string;
  filePath?: string;
  contentType?: string;
}

export type SnippetBody =
  | { mode: 'none' }
  | { mode: 'json' | 'text' | 'xml' | 'graphql'; text: string }
  | { mode: 'form'; fields: SnippetField[] }
  | { mode: 'multipart'; parts: SnippetPart[] }
  | { mode: 'binary'; path: string };

export type SnippetAuth =
  | { type: 'none' }
  | { type: 'basic'; username: string; password: string }
  | { type: 'bearer'; token: string }
  | { type: 'digest'; username: string; password: string }
  | { type: 'ntlm'; username: string; password: string; domain?: string };

/** Fully resolved HTTP request. Strings are already substituted and redacted. */
export interface SnippetRequest {
  method: string;
  url: string;
  query: SnippetField[];
  headers: SnippetField[];
  body: SnippetBody;
  auth: SnippetAuth;
  insecure?: boolean;
}

export interface SnippetResult {
  language: SnippetLanguage;
  label: string;
  code: string;
  warnings: string[];
}

export interface SnippetResolveOptions {
  /** Leave {{variables}} as written. Secret literals in Authorization are still redacted. */
  keepPlaceholders?: boolean;
  /** Emit SecretStorage values, Authorization tokens, and OAuth2 access tokens. */
  includeSecrets?: boolean;
}

export interface SnippetResolveContext {
  vars: Map<string, string>;
  /** Environment keys backed by SecretStorage (and legacy isSecret rows). */
  secretKeys: Set<string>;
  /** Cached OAuth2 access token for this request, when one exists. */
  oauthAccessToken?: string;
  /** Environment whose auth is the outermost inherit parent. */
  environment?: { auth?: AuthConfig };
  /** Defaults to VarEngine substitution, including $dynamic variables. */
  substitute?: (input: string, vars: Map<string, string>) => string;
}

const templateEngine = new VarEngine(() => [], async () => undefined, () => null);

const CONTENT_TYPES: Partial<Record<BodyMode, string>> = {
  json: 'application/json',
  xml: 'application/xml',
  text: 'text/plain',
  graphql: 'application/json',
  form: 'application/x-www-form-urlencoded',
  binary: 'application/octet-stream'
};

export function isSnippetLanguage(value: unknown): value is SnippetLanguage {
  return typeof value === 'string' && SNIPPET_LANGUAGES.some(item => item.id === value);
}

export function snippetLabel(language: SnippetLanguage): string {
  return SNIPPET_LANGUAGES.find(item => item.id === language)?.label || language;
}

export function snippetVscodeLanguage(language: SnippetLanguage): string {
  return SNIPPET_LANGUAGES.find(item => item.id === language)?.vscodeLanguage || 'plaintext';
}

/** Keys whose values live in SecretStorage or are flagged secret on the environment. */
export function secretKeysForEnv(env: TLEnvironment | undefined): Set<string> {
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

export function resolveSnippetRequest(
  req: TLRequest,
  collection: TLCollection | undefined,
  ctx: SnippetResolveContext,
  options: SnippetResolveOptions = {}
): { request: SnippetRequest; warnings: string[] } {
  const warnings: string[] = [];
  const prepared = prepareRequest(collection, req, ctx.environment);
  const vars = varsWithInheritance(ctx.vars, prepared.inheritedVars);
  const source = prepared.request;
  const keepPlaceholders = !!options.keepPlaceholders;
  const includeSecrets = !!options.includeSecrets;
  const substitute = ctx.substitute || ((input, map) => templateEngine.substitute(input, map));
  const sub = (input: string | undefined): string => applyTemplate(input || '', vars, ctx.secretKeys, keepPlaceholders, includeSecrets, substitute);

  const headers = (source.headers || [])
    .filter(row => row.enabled !== false)
    .map(row => ({ key: sub(row.key), value: sub(row.value ?? '') }))
    .filter(row => row.key);
  const query = (source.queryParams || [])
    .filter(row => row.enabled !== false)
    .map(row => ({ key: sub(row.key), value: sub(row.value ?? '') }))
    .filter(row => row.key);

  let auth = mapAuth(source.auth, sub, warnings);
  if (source.auth?.type === 'awssigv4') {
    if (!headers.some(header => header.key.toLowerCase() === 'authorization')) {
      headers.push({ key: 'Authorization', value: `AWS4-HMAC-SHA256 ${SECRET_PLACEHOLDER}` });
    }
    auth = { type: 'none' };
  }
  if (source.auth?.type === 'oauth2') {
    if (!ctx.oauthAccessToken) {
      warnings.push('OAuth2 access token is not cached; the snippet has no Authorization header.');
      auth = { type: 'none' };
    } else {
      auth = { type: 'bearer', token: includeSecrets ? ctx.oauthAccessToken : SECRET_PLACEHOLDER };
    }
  }

  const request: SnippetRequest = {
    method: (source.method || 'GET').toUpperCase(),
    url: sub(source.url),
    query,
    headers,
    body: mapBody(source.body, sub),
    auth,
    ...(source.insecure ? { insecure: true } : {})
  };
  if (!includeSecrets) redactRequest(request);
  return { request, warnings };
}

export function generateSnippet(language: SnippetLanguage, request: SnippetRequest): SnippetResult {
  const generated = GENERATORS[language](request);
  return {
    language,
    label: snippetLabel(language),
    code: generated.code,
    warnings: generated.warnings
  };
}

export function snippetForRequest(
  req: TLRequest,
  collection: TLCollection | undefined,
  ctx: SnippetResolveContext,
  language: SnippetLanguage,
  options: SnippetResolveOptions = {}
): SnippetResult {
  const resolved = resolveSnippetRequest(req, collection, ctx, options);
  const generated = generateSnippet(language, resolved.request);
  return { ...generated, warnings: [...resolved.warnings, ...generated.warnings] };
}

/**
 * Last-line defense for callers that must not return secret material.
 * Replaces exact secret values of length 4 or more. Shorter values are still
 * removed from Authorization fields by the resolver.
 */
export function scrubSecretValues(text: string, secrets: string[]): string {
  const values = secretMatchForms(secrets);
  let out = text;
  for (const value of values) {
    if (out.includes(value)) out = out.split(value).join(SECRET_PLACEHOLDER);
  }
  return out;
}

/** Raw secrets plus the query encodings a URL can show instead of the raw value. */
function secretMatchForms(secrets: string[]): string[] {
  const forms = new Set<string>();
  for (const value of secrets) {
    if (!value || value.length < 4) continue;
    forms.add(value);
    addEncodedForm(forms, value, encodeURIComponent(value));
    const query = new URLSearchParams([['q', value]]).toString();
    if (query.startsWith('q=')) addEncodedForm(forms, value, query.slice(2));
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

function addEncodedForm(forms: Set<string>, raw: string, encoded: string): void {
  if (!encoded || encoded === raw || encoded.length < 4) return;
  forms.add(encoded);
  if (!encoded.includes('%')) return;
  forms.add(encoded.replace(/%[0-9A-Fa-f]{2}/g, match => match.toUpperCase()));
  forms.add(encoded.replace(/%[0-9A-Fa-f]{2}/g, match => match.toLowerCase()));
}

export interface GeneratedCode {
  lang: SnippetLanguage;
  label: string;
  code: string;
}

/** Adapter for the older generate-code call, which passes an already built URL and body. */
export function generateCode(
  req: TLRequest,
  url: string,
  headers: Record<string, string>,
  bodyText: string | undefined
): GeneratedCode[] {
  const request = snippetFromParts(req, url, headers, bodyText);
  return SNIPPET_LANGUAGES.map(lang => {
    const result = generateSnippet(lang.id, request);
    return { lang: lang.id, label: lang.label, code: result.code };
  });
}

function snippetFromParts(
  req: TLRequest,
  url: string,
  headers: Record<string, string>,
  bodyText: string | undefined
): SnippetRequest {
  const mode = req.body?.mode || 'none';
  let body: SnippetBody = { mode: 'none' };
  if (mode === 'multipart') {
    body = {
      mode: 'multipart',
      parts: (req.body?.multipart || [])
        .filter(part => part.enabled !== false && part.key)
        .map(part => ({
          key: part.key,
          value: part.value,
          filePath: part.filePath,
          contentType: part.contentType
        }))
    };
  } else if (mode === 'form') {
    body = {
      mode: 'form',
      fields: (req.body?.form || [])
        .filter(row => row.enabled !== false && row.key)
        .map(row => ({ key: row.key, value: row.value ?? '' }))
    };
  } else if (mode === 'binary') {
    body = { mode: 'binary', path: req.body?.binaryPath || '' };
  } else if (bodyText !== undefined && mode !== 'none') {
    body = { mode: mode as 'json', text: bodyText };
  } else if (bodyText !== undefined) {
    const trimmed = bodyText.trim();
    body = { mode: trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'text', text: bodyText };
  }
  const warnings: string[] = [];
  return {
    method: req.method || 'GET',
    url,
    query: (req.queryParams || [])
      .filter(row => row.enabled !== false && row.key)
      .map(row => ({ key: row.key, value: row.value ?? '' })),
    headers: Object.entries(headers || {})
      .filter(([key]) => key)
      .map(([key, value]) => ({ key, value: value ?? '' })),
    body,
    auth: mapAuth(req.auth, value => value || '', warnings),
    ...(req.insecure ? { insecure: true } : {})
  };
}

function applyTemplate(
  input: string,
  vars: Map<string, string>,
  secretKeys: Set<string>,
  keepPlaceholders: boolean,
  includeSecrets: boolean,
  substitute: (input: string, vars: Map<string, string>) => string
): string {
  if (keepPlaceholders) return input;
  const safe = new Map(vars);
  if (!includeSecrets) {
    for (const key of secretKeys) {
      if (safe.has(key)) safe.set(key, secretPlaceholder(key));
    }
  }
  return substitute(input, safe);
}

function secretPlaceholder(name: string): string {
  return /^[\w.$-]+$/.test(name) ? `<SECRET:${name}>` : SECRET_PLACEHOLDER;
}

function mapBody(body: RequestBody | undefined, sub: (value: string | undefined) => string): SnippetBody {
  const mode = body?.mode || 'none';
  if (mode === 'form') {
    return {
      mode: 'form',
      fields: (body?.form || [])
        .filter(row => row.enabled !== false)
        .map(row => ({ key: sub(row.key), value: sub(row.value ?? '') }))
        .filter(row => row.key)
    };
  }
  if (mode === 'multipart') {
    return {
      mode: 'multipart',
      parts: (body?.multipart || [])
        .filter(part => part.enabled !== false)
        .map(part => ({
          key: sub(part.key),
          value: part.value !== undefined ? sub(part.value) : undefined,
          filePath: part.filePath ? sub(part.filePath) : undefined,
          contentType: part.contentType ? sub(part.contentType) : undefined
        }))
        .filter(part => part.key)
    };
  }
  if (mode === 'binary') return { mode: 'binary', path: sub(body?.binaryPath || '') };
  if (mode === 'none') return { mode: 'none' };
  return { mode, text: sub(body?.text || '') };
}

function mapAuth(
  auth: AuthConfig | undefined,
  sub: (value: string | undefined) => string,
  warnings: string[]
): SnippetAuth {
  switch (auth?.type) {
    case 'basic':
      return { type: 'basic', username: sub(auth.basic?.username), password: sub(auth.basic?.password) };
    case 'bearer':
      return { type: 'bearer', token: sub(auth.bearer?.token).replace(/[\r\n]+/g, '').trim() };
    case 'digest':
      return { type: 'digest', username: sub(auth.digest?.username), password: sub(auth.digest?.password) };
    case 'ntlm':
      return {
        type: 'ntlm',
        username: sub(auth.ntlm?.username),
        password: sub(auth.ntlm?.password),
        domain: auth.ntlm?.domain ? sub(auth.ntlm.domain) : undefined
      };
    case 'hawk':
      warnings.push('Hawk auth is computed per request and is not included.');
      return { type: 'none' };
    case 'inherit':
      warnings.push('Auth is set to inherit, but no parent auth was resolved.');
      return { type: 'none' };
    case 'oauth2':
      return { type: 'none' };
    case 'awssigv4':
      warnings.push('AWS SigV4 is signed per request. The Authorization value is <SECRET>.');
      return { type: 'none' };
    default:
      return { type: 'none' };
  }
}

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === SECRET_PLACEHOLDER) return true;
  if (/^<SECRET:[\w.$-]+>$/.test(trimmed)) return true;
  if (/^\{\{\s*[\w.$-]+\s*\}\}$/.test(trimmed)) return true;
  return false;
}

function redactCredential(value: string): string {
  if (isPlaceholder(value)) return value;
  return SECRET_PLACEHOLDER;
}

function redactAuthorization(value: string): string {
  const trimmed = value.trim();
  if (/^AWS4-HMAC-SHA256\b/i.test(trimmed)) return `AWS4-HMAC-SHA256 ${SECRET_PLACEHOLDER}`;
  const match = /^(Bearer|Basic|Digest|NTLM|Negotiate)\s+(\S(?:.*\S)?)$/i.exec(trimmed);
  if (match) {
    const credential = match[2];
    if (isPlaceholder(credential)) return `${match[1]} ${credential}`;
    return `${match[1]} ${SECRET_PLACEHOLDER}`;
  }
  if (!trimmed || isPlaceholder(trimmed)) return value;
  return SECRET_PLACEHOLDER;
}

function redactRequest(request: SnippetRequest): void {
  request.headers = request.headers.map(header => {
    if (/^(authorization|proxy-authorization)$/i.test(header.key)) {
      return { key: header.key, value: redactAuthorization(header.value) };
    }
    return header;
  });
  if (request.auth.type === 'bearer') {
    request.auth = { type: 'bearer', token: redactCredential(request.auth.token) };
  } else if (request.auth.type === 'basic' || request.auth.type === 'digest' || request.auth.type === 'ntlm') {
    request.auth = { ...request.auth, password: redactCredential(request.auth.password) };
  }
}

export function buildSnippetUrl(url: string, query: SnippetField[]): { url: string; warning?: string } {
  let raw = (url || '').trim();
  if (!raw) return { url: '', warning: 'Request URL is empty.' };
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  try {
    const parsed = new URL(raw);
    for (const item of query) {
      if (item.key) parsed.searchParams.append(item.key, item.value);
    }
    return { url: parsed.toString() };
  } catch {
    return {
      url: raw,
      warning: query.length ? 'URL is invalid, so query params were not appended.' : 'URL is invalid.'
    };
  }
}

function quoteJs(value: string): string {
  return JSON.stringify(value);
}

const GENERATORS: Record<SnippetLanguage, (request: SnippetRequest) => { code: string; warnings: string[] }> = {
  curl: generateCurl,
  'java-httpclient': generateJavaHttpClient,
  'java-okhttp': generateJavaOkHttp,
  'python-requests': generatePython,
  'javascript-fetch': generateFetch,
  'node-axios': generateAxios,
  'go-net-http': generateGo
};

function transportWarnings(request: SnippetRequest): string[] {
  const warnings: string[] = [];
  if (request.insecure) {
    warnings.push('This request skips TLS verification in Puffin. This snippet still verifies certificates.');
  }
  if (request.auth.type === 'digest') {
    warnings.push('Digest auth is a challenge handshake and is not included.');
  }
  if (request.auth.type === 'ntlm') {
    warnings.push('NTLM auth is a challenge handshake and is not included.');
  }
  return warnings;
}

function visibleHeaders(request: SnippetRequest, dropContentType: boolean): SnippetField[] {
  const headers = request.headers.filter(header => {
    if (!header.key) return false;
    if (dropContentType && header.key.toLowerCase() === 'content-type') return false;
    if (request.auth.type === 'basic' || request.auth.type === 'bearer') {
      if (header.key.toLowerCase() === 'authorization') return false;
    }
    return true;
  });
  if (!dropContentType) {
    const contentType = CONTENT_TYPES[request.body.mode];
    const hasType = headers.some(header => header.key.toLowerCase() === 'content-type');
    if (contentType && !hasType && request.body.mode !== 'none') {
      headers.push({ key: 'Content-Type', value: contentType });
    }
  }
  if (request.auth.type === 'bearer') {
    headers.push({ key: 'Authorization', value: `Bearer ${request.auth.token}` });
  }
  return headers;
}

function fileName(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || 'file';
}

function dispositionToken(value: string): string {
  return value.replace(/[\r\n"]/g, '');
}

function generateCurl(request: SnippetRequest): { code: string; warnings: string[] } {
  const exported = requestToCurl(toTlRequest(request), value => value);
  return { code: exported.command, warnings: exported.warnings };
}

function toTlRequest(request: SnippetRequest): TLRequest {
  let body: RequestBody = { mode: 'none' };
  if (request.body.mode === 'form') {
    body = { mode: 'form', form: request.body.fields.map(field => ({ ...field, enabled: true })) };
  } else if (request.body.mode === 'multipart') {
    body = {
      mode: 'multipart',
      multipart: request.body.parts.map(part => ({
        key: part.key,
        value: part.value,
        filePath: part.filePath,
        contentType: part.contentType,
        enabled: true
      }))
    };
  } else if (request.body.mode === 'binary') {
    body = { mode: 'binary', binaryPath: request.body.path };
  } else if (request.body.mode !== 'none') {
    body = { mode: request.body.mode, text: request.body.text };
  }
  const auth: AuthConfig = { type: 'none' };
  if (request.auth.type === 'basic') {
    auth.type = 'basic';
    auth.basic = { username: request.auth.username, password: request.auth.password };
  } else if (request.auth.type === 'bearer') {
    auth.type = 'bearer';
    auth.bearer = { token: request.auth.token };
  } else if (request.auth.type === 'digest') {
    auth.type = 'digest';
    auth.digest = { username: request.auth.username, password: request.auth.password };
  } else if (request.auth.type === 'ntlm') {
    auth.type = 'ntlm';
    auth.ntlm = { username: request.auth.username, password: request.auth.password, domain: request.auth.domain };
  }
  return {
    id: 'snippet',
    name: 'snippet',
    method: request.method as HttpMethod,
    url: request.url,
    headers: request.headers.map(header => ({ ...header, enabled: true })),
    queryParams: request.query.map(item => ({ ...item, enabled: true })),
    body,
    auth,
    ...(request.insecure ? { insecure: true } : {}),
    createdAt: 0,
    updatedAt: 0
  };
}

function generatePython(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const dropType = request.body.mode === 'multipart';
  if (dropType && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, dropType);
  const lines = ['import requests', ''];
  lines.push(`url = ${quoteJs(built.url)}`);
  if (headers.length) {
    lines.push('headers = {');
    for (const header of headers) lines.push(`    ${quoteJs(header.key)}: ${quoteJs(header.value)},`);
    lines.push('}');
  }
  if (request.auth.type === 'basic') {
    lines.push(`auth = (${quoteJs(request.auth.username)}, ${quoteJs(request.auth.password)})`);
  }
  const call = ['response = requests.request(', `    ${quoteJs(request.method)},`, '    url,'];
  if (headers.length) call.push('    headers=headers,');
  if (request.auth.type === 'basic') call.push('    auth=auth,');
  appendPythonBody(call, request, warnings);
  call.push(')');
  lines.push(call.join('\n'));
  lines.push('print(response.status_code)');
  lines.push('print(response.text)');
  return { code: lines.join('\n'), warnings };
}

function appendPythonBody(call: string[], request: SnippetRequest, warnings: string[]): void {
  const body = request.body;
  if (body.mode === 'none') return;
  if (body.mode === 'form') {
    call.push('    data={');
    for (const field of body.fields) call.push(`        ${quoteJs(field.key)}: ${quoteJs(field.value)},`);
    call.push('    },');
    return;
  }
  if (body.mode === 'multipart') {
    const text = body.parts.filter(part => !part.filePath);
    const files = body.parts.filter(part => part.filePath);
    if (text.length) {
      call.push('    data={');
      for (const part of text) call.push(`        ${quoteJs(part.key)}: ${quoteJs(part.value || '')},`);
      call.push('    },');
    }
    if (files.length) {
      call.push('    files={');
      for (const part of files) {
        const name = fileName(part.filePath || '');
        const type = part.contentType ? `, ${quoteJs(part.contentType)}` : '';
        call.push(`        ${quoteJs(part.key)}: (${quoteJs(name)}, open(${quoteJs(part.filePath || '')}, "rb")${type}),`);
      }
      call.push('    },');
    }
    return;
  }
  if (body.mode === 'binary') {
    if (!body.path) warnings.push('Binary body has no file selected.');
    else call.push(`    data=open(${quoteJs(body.path)}, "rb").read(),`);
    return;
  }
  call.push(`    data=${quoteJs(body.text)},`);
}

function generateFetch(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const multipart = request.body.mode === 'multipart';
  const binary = request.body.mode === 'binary';
  if (multipart && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, multipart);
  const needsFs = binary || (multipart && request.body.mode === 'multipart' && request.body.parts.some(part => part.filePath));
  const lines: string[] = [];
  if (needsFs) lines.push('const fs = require("fs");', '');
  if (request.auth.type === 'basic') {
    lines.push('function basicAuth(username, password) {');
    lines.push('  const bytes = new TextEncoder().encode(username + ":" + password);');
    lines.push('  let binary = "";');
    lines.push('  for (const byte of bytes) binary += String.fromCharCode(byte);');
    lines.push('  return "Basic " + btoa(binary);');
    lines.push('}');
    lines.push('');
  }
  lines.push('async function main() {');
  if (multipart && request.body.mode === 'multipart') {
    lines.push('  const form = new FormData();');
    for (const part of request.body.parts) {
      if (part.filePath) {
        const type = part.contentType ? `, { type: ${quoteJs(part.contentType)} }` : '';
        lines.push(`  form.append(${quoteJs(part.key)}, new Blob([fs.readFileSync(${quoteJs(part.filePath)})]${type}), ${quoteJs(fileName(part.filePath))});`);
      } else {
        lines.push(`  form.append(${quoteJs(part.key)}, ${quoteJs(part.value || '')});`);
      }
    }
  }
  if (binary && request.body.mode === 'binary') {
    if (!request.body.path) warnings.push('Binary body has no file selected.');
    else lines.push(`  const body = fs.readFileSync(${quoteJs(request.body.path)});`);
  }
  lines.push(`  const response = await fetch(${quoteJs(built.url)}, {`);
  lines.push(`    method: ${quoteJs(request.method)},`);
  if (headers.length || request.auth.type === 'basic') {
    lines.push('    headers: {');
    for (const header of headers) lines.push(`      ${quoteJs(header.key)}: ${quoteJs(header.value)},`);
    if (request.auth.type === 'basic') {
      lines.push(`      "Authorization": basicAuth(${quoteJs(request.auth.username)}, ${quoteJs(request.auth.password)}),`);
    }
    lines.push('    },');
  }
  if (request.body.mode === 'multipart') lines.push('    body: form,');
  else if (request.body.mode === 'binary' && request.body.path) lines.push('    body,');
  else if (request.body.mode === 'form') lines.push(`    body: ${quoteJs(formEncoded(request.body.fields))},`);
  else if (request.body.mode !== 'none' && request.body.mode !== 'binary') lines.push(`    body: ${quoteJs(request.body.text)},`);
  lines.push('  });');
  lines.push('  console.log(response.status);');
  lines.push('  console.log(await response.text());');
  lines.push('}');
  lines.push('');
  lines.push('main().catch((error) => {');
  lines.push('  console.error(error);');
  lines.push('  process.exitCode = 1;');
  lines.push('});');
  return { code: lines.join('\n'), warnings };
}

function formEncoded(fields: SnippetField[]): string {
  const params = new URLSearchParams();
  for (const field of fields) params.append(field.key, field.value);
  return params.toString();
}

function generateAxios(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const multipart = request.body.mode === 'multipart';
  if (multipart && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, multipart);
  const lines = ['const axios = require("axios");'];
  if (multipart) {
    lines.push('const FormData = require("form-data");');
    lines.push('const fs = require("fs");');
  } else if (request.body.mode === 'binary') {
    lines.push('const fs = require("fs");');
  }
  lines.push('');
  if (multipart && request.body.mode === 'multipart') {
    lines.push('const form = new FormData();');
    for (const part of request.body.parts) {
      if (part.filePath) {
        const options = part.contentType
          ? `, { filename: ${quoteJs(fileName(part.filePath))}, contentType: ${quoteJs(part.contentType)} }`
          : '';
        lines.push(`form.append(${quoteJs(part.key)}, fs.createReadStream(${quoteJs(part.filePath)})${options});`);
      } else {
        lines.push(`form.append(${quoteJs(part.key)}, ${quoteJs(part.value || '')});`);
      }
    }
    lines.push('');
  }
  lines.push('axios({');
  lines.push(`  method: ${quoteJs(request.method.toLowerCase())},`);
  lines.push(`  url: ${quoteJs(built.url)},`);
  if (multipart) {
    const extra = headers.filter(header => header.key.toLowerCase() !== 'content-type');
    if (extra.length) {
      lines.push('  headers: {');
      lines.push('    ...form.getHeaders(),');
      for (const header of extra) lines.push(`    ${quoteJs(header.key)}: ${quoteJs(header.value)},`);
      lines.push('  },');
    } else {
      lines.push('  headers: form.getHeaders(),');
    }
    lines.push('  data: form,');
  } else {
    if (headers.length) {
      lines.push('  headers: {');
      for (const header of headers) lines.push(`    ${quoteJs(header.key)}: ${quoteJs(header.value)},`);
      lines.push('  },');
    }
    if (request.auth.type === 'basic') {
      lines.push('  auth: {');
      lines.push(`    username: ${quoteJs(request.auth.username)},`);
      lines.push(`    password: ${quoteJs(request.auth.password)},`);
      lines.push('  },');
    }
    appendAxiosData(lines, request, warnings);
  }
  lines.push('}).then((response) => {');
  lines.push('  console.log(response.status);');
  lines.push('  console.log(typeof response.data === "string" ? response.data : JSON.stringify(response.data));');
  lines.push('}).catch((error) => {');
  lines.push('  console.error(error.response ? error.response.status : error.message);');
  lines.push('  process.exitCode = 1;');
  lines.push('});');
  return { code: lines.join('\n'), warnings };
}

function appendAxiosData(lines: string[], request: SnippetRequest, warnings: string[]): void {
  const body = request.body;
  if (body.mode === 'none') return;
  if (body.mode === 'form') {
    lines.push(`  data: ${quoteJs(formEncoded(body.fields))},`);
    return;
  }
  if (body.mode === 'binary') {
    if (!body.path) warnings.push('Binary body has no file selected.');
    else lines.push(`  data: fs.readFileSync(${quoteJs(body.path)}),`);
    return;
  }
  if (body.mode === 'multipart') return;
  lines.push(`  data: ${quoteJs(body.text)},`);
}

function generateJavaHttpClient(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const multipart = request.body.mode === 'multipart';
  if (multipart && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, multipart);
  const imports = new Set([
    'java.net.URI',
    'java.net.http.HttpClient',
    'java.net.http.HttpRequest',
    'java.net.http.HttpResponse'
  ]);
  if (request.auth.type === 'basic') {
    imports.add('java.nio.charset.StandardCharsets');
    imports.add('java.util.Base64');
  }
  if (multipart || request.body.mode === 'binary') {
    imports.add('java.nio.charset.StandardCharsets');
    imports.add('java.nio.file.Files');
    imports.add('java.nio.file.Path');
  }
  const lines: string[] = [];
  for (const item of [...imports].sort()) lines.push(`import ${item};`);
  lines.push('');
  lines.push('public class Main {');
  if (multipart && request.body.mode === 'multipart') {
    lines.push('  static byte[] multipartBody() throws Exception {');
    lines.push('    String boundary = "----PuffinBoundary7k3Qa1";');
    lines.push('    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();');
    for (const part of request.body.parts) {
      const name = dispositionToken(part.key);
      if (part.filePath) {
        const filename = dispositionToken(fileName(part.filePath));
        const type = part.contentType || 'application/octet-stream';
        lines.push(`    out.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${javaEscape(name)}\\"; filename=\\"${javaEscape(filename)}\\"\\r\\nContent-Type: ${javaEscape(type)}\\r\\n\\r\\n").getBytes(StandardCharsets.UTF_8));`);
        lines.push(`    out.write(Files.readAllBytes(Path.of(${quoteJs(part.filePath)})));`);
        lines.push('    out.write("\\r\\n".getBytes(StandardCharsets.UTF_8));');
      } else {
        lines.push(`    out.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${javaEscape(name)}\\"\\r\\n\\r\\n" + ${quoteJs(part.value || '')} + "\\r\\n").getBytes(StandardCharsets.UTF_8));`);
      }
    }
    lines.push('    out.write(("--" + boundary + "--\\r\\n").getBytes(StandardCharsets.UTF_8));');
    lines.push('    return out.toByteArray();');
    lines.push('  }');
    lines.push('');
  }
  lines.push('  public static void main(String[] args) throws Exception {');
  if (request.auth.type === 'basic') {
    lines.push(`    String username = ${quoteJs(request.auth.username)};`);
    lines.push(`    String password = ${quoteJs(request.auth.password)};`);
  }
  if (request.body.mode !== 'none' && request.body.mode !== 'multipart' && request.body.mode !== 'binary' && request.body.mode !== 'form') {
    lines.push(`    String body = ${quoteJs(request.body.text)};`);
  } else if (request.body.mode === 'form') {
    lines.push(`    String body = ${quoteJs(formEncoded(request.body.fields))};`);
  } else if (request.body.mode === 'binary') {
    if (!request.body.path) {
      warnings.push('Binary body has no file selected.');
      lines.push('    byte[] body = new byte[0];');
    } else {
      lines.push(`    byte[] body = Files.readAllBytes(Path.of(${quoteJs(request.body.path)}));`);
    }
  } else if (multipart) {
    lines.push('    byte[] body = multipartBody();');
  }
  lines.push(`    HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(${quoteJs(built.url)}));`);
  for (const header of headers) {
    if (multipart && header.key.toLowerCase() === 'content-type') continue;
    lines.push(`    builder.header(${quoteJs(header.key)}, ${quoteJs(header.value)});`);
  }
  if (multipart) {
    lines.push('    builder.header("Content-Type", "multipart/form-data; boundary=----PuffinBoundary7k3Qa1");');
  }
  if (request.auth.type === 'basic') {
    lines.push('    builder.header("Authorization", "Basic " + Base64.getEncoder().encodeToString((username + ":" + password).getBytes(StandardCharsets.UTF_8)));');
  }
  lines.push('    ' + javaSend(request) + ';');
  lines.push('    HttpClient client = HttpClient.newHttpClient();');
  lines.push('    HttpResponse<String> response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());');
  lines.push('    System.out.println(response.statusCode());');
  lines.push('    System.out.println(response.body());');
  lines.push('  }');
  lines.push('}');
  return { code: lines.join('\n'), warnings };
}

function javaEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function javaSend(request: SnippetRequest): string {
  const method = request.method.toUpperCase();
  const hasBody = request.body.mode !== 'none';
  const bytes = request.body.mode === 'multipart' || request.body.mode === 'binary';
  const publisher = !hasBody
    ? 'HttpRequest.BodyPublishers.noBody()'
    : bytes
      ? 'HttpRequest.BodyPublishers.ofByteArray(body)'
      : 'HttpRequest.BodyPublishers.ofString(body)';
  if (!hasBody && method === 'GET') return 'builder.GET()';
  if (!hasBody && method === 'DELETE') return 'builder.DELETE()';
  if (hasBody && method === 'POST') return `builder.POST(${publisher})`;
  if (hasBody && method === 'PUT') return `builder.PUT(${publisher})`;
  return `builder.method(${quoteJs(method)}, ${publisher})`;
}

function generateJavaOkHttp(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const multipart = request.body.mode === 'multipart';
  if (multipart && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, multipart);
  const imports = new Set(['okhttp3.OkHttpClient', 'okhttp3.Request', 'okhttp3.Response', 'okhttp3.ResponseBody']);
  const methodNeedsBody = request.body.mode !== 'none' || ['POST', 'PUT', 'PATCH'].includes(request.method.toUpperCase());
  if (methodNeedsBody) imports.add('okhttp3.RequestBody');
  if (request.body.mode !== 'none' && request.body.mode !== 'multipart') imports.add('okhttp3.MediaType');
  if (multipart) {
    imports.add('okhttp3.MultipartBody');
    imports.add('okhttp3.RequestBody');
    imports.add('okhttp3.MediaType');
    if (request.body.mode === 'multipart' && request.body.parts.some(part => part.filePath)) imports.add('java.io.File');
  }
  if (request.body.mode === 'binary') imports.add('java.io.File');
  if (request.auth.type === 'basic') {
    imports.add('okhttp3.Credentials');
    imports.add('java.nio.charset.StandardCharsets');
  }
  const lines = ['// Requires OkHttp 4.x (com.squareup.okhttp3:okhttp)'];
  const javaImports = [...imports].filter(item => item.startsWith('java.')).sort();
  const otherImports = [...imports].filter(item => !item.startsWith('java.')).sort();
  for (const item of javaImports) lines.push(`import ${item};`);
  if (javaImports.length && otherImports.length) lines.push('');
  for (const item of otherImports) lines.push(`import ${item};`);
  lines.push('');
  lines.push('public class Main {');
  lines.push('  public static void main(String[] args) throws Exception {');
  lines.push('    OkHttpClient client = new OkHttpClient();');
  if (request.auth.type === 'basic') {
    lines.push(`    String username = ${quoteJs(request.auth.username)};`);
    lines.push(`    String password = ${quoteJs(request.auth.password)};`);
  }
  appendOkHttpBody(lines, request, warnings);
  lines.push('    Request request = new Request.Builder()');
  lines.push(`        .url(${quoteJs(built.url)})`);
  for (const header of headers) {
    lines.push(`        .header(${quoteJs(header.key)}, ${quoteJs(header.value)})`);
  }
  if (request.auth.type === 'basic') {
    lines.push('        .header("Authorization", Credentials.basic(username, password, StandardCharsets.UTF_8))');
  }
  lines.push(`        .${okhttpMethod(request)}`);
  lines.push('        .build();');
  lines.push('    try (Response response = client.newCall(request).execute()) {');
  lines.push('      System.out.println(response.code());');
  lines.push('      ResponseBody responseBody = response.body();');
  lines.push('      System.out.println(responseBody == null ? "" : responseBody.string());');
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  return { code: lines.join('\n'), warnings };
}

function appendOkHttpBody(lines: string[], request: SnippetRequest, warnings: string[]): void {
  const body = request.body;
  if (body.mode === 'none') return;
  if (body.mode === 'multipart') {
    lines.push('    RequestBody body = new MultipartBody.Builder()');
    lines.push('        .setType(MultipartBody.FORM)');
    for (const part of body.parts) {
      if (part.filePath) {
        const type = part.contentType || 'application/octet-stream';
        lines.push(`        .addFormDataPart(${quoteJs(part.key)}, ${quoteJs(fileName(part.filePath))},`);
        lines.push(`            RequestBody.create(new File(${quoteJs(part.filePath)}), MediaType.parse(${quoteJs(type)})))`);
      } else {
        lines.push(`        .addFormDataPart(${quoteJs(part.key)}, ${quoteJs(part.value || '')})`);
      }
    }
    lines.push('        .build();');
    return;
  }
  if (body.mode === 'binary') {
    if (!body.path) {
      warnings.push('Binary body has no file selected.');
      lines.push('    RequestBody body = RequestBody.create(new byte[0], null);');
    } else {
      lines.push(`    RequestBody body = RequestBody.create(new File(${quoteJs(body.path)}), MediaType.parse("application/octet-stream"));`);
    }
    return;
  }
  const text = body.mode === 'form' ? formEncoded(body.fields) : body.text;
  const type = CONTENT_TYPES[body.mode] || 'text/plain';
  lines.push(`    RequestBody body = RequestBody.create(${quoteJs(text)}, MediaType.parse(${quoteJs(type)}));`);
}

function okhttpMethod(request: SnippetRequest): string {
  const method = request.method.toUpperCase();
  const hasBody = request.body.mode !== 'none';
  if (!hasBody && method === 'GET') return 'get()';
  if (!hasBody && method === 'DELETE') return 'delete()';
  if (!hasBody && method === 'HEAD') return 'head()';
  if (!hasBody && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    return `method(${quoteJs(method)}, RequestBody.create(new byte[0], null))`;
  }
  if (hasBody && method === 'POST') return 'post(body)';
  if (hasBody && method === 'PUT') return 'put(body)';
  if (hasBody && method === 'PATCH') return 'patch(body)';
  if (!hasBody) return `method(${quoteJs(method)}, null)`;
  return `method(${quoteJs(method)}, body)`;
}

function generateGo(request: SnippetRequest): { code: string; warnings: string[] } {
  const warnings = transportWarnings(request);
  const built = buildSnippetUrl(request.url, request.query);
  if (built.warning) warnings.push(built.warning);
  const multipart = request.body.mode === 'multipart';
  if (multipart && request.headers.some(header => header.key.toLowerCase() === 'content-type')) {
    warnings.push('Content-Type was omitted so the client can set the multipart boundary.');
  }
  const headers = visibleHeaders(request, multipart);
  const imports = new Set<string>(['fmt', 'io', 'net/http']);
  if (request.body.mode === 'json' || request.body.mode === 'text' || request.body.mode === 'xml' || request.body.mode === 'graphql' || request.body.mode === 'form') {
    imports.add('strings');
  }
  if (multipart) {
    imports.add('bytes');
    imports.add('mime/multipart');
    if (request.body.mode === 'multipart' && request.body.parts.some(part => part.filePath)) {
      imports.add('net/textproto');
      imports.add('os');
    }
  }
  if (request.body.mode === 'binary') {
    imports.add('bytes');
    imports.add('os');
  }
  const lines = ['package main', '', 'import ('];
  for (const item of [...imports].sort()) lines.push(`\t${quoteJs(item)}`);
  lines.push(')', '', 'func main() {');
  if (multipart && request.body.mode === 'multipart') {
    lines.push('\tvar buf bytes.Buffer');
    lines.push('\twriter := multipart.NewWriter(&buf)');
    for (const part of request.body.parts) {
      if (part.filePath) {
        const disposition = `form-data; name="${dispositionToken(part.key)}"; filename="${dispositionToken(fileName(part.filePath))}"`;
        const mediaType = part.contentType || 'application/octet-stream';
        lines.push('\t{');
        lines.push('\t\theader := textproto.MIMEHeader{}');
        lines.push(`\t\theader.Set("Content-Disposition", ${quoteJs(disposition)})`);
        lines.push(`\t\theader.Set("Content-Type", ${quoteJs(mediaType)})`);
        lines.push('\t\tpart, err := writer.CreatePart(header)');
        lines.push('\t\tif err != nil {');
        lines.push('\t\t\tpanic(err)');
        lines.push('\t\t}');
        lines.push(`\t\tfile, err := os.Open(${quoteJs(part.filePath)})`);
        lines.push('\t\tif err != nil {');
        lines.push('\t\t\tpanic(err)');
        lines.push('\t\t}');
        lines.push('\t\tdefer file.Close()');
        lines.push('\t\tif _, err = io.Copy(part, file); err != nil {');
        lines.push('\t\t\tpanic(err)');
        lines.push('\t\t}');
        lines.push('\t}');
      } else {
        lines.push(`\tif err := writer.WriteField(${quoteJs(part.key)}, ${quoteJs(part.value || '')}); err != nil {`);
        lines.push('\t\tpanic(err)');
        lines.push('\t}');
      }
    }
    lines.push('\tif err := writer.Close(); err != nil {');
    lines.push('\t\tpanic(err)');
    lines.push('\t}');
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, &buf)`);
  } else if (request.body.mode === 'binary') {
    if (!request.body.path) warnings.push('Binary body has no file selected.');
    lines.push(request.body.path
      ? `\tbody, err := os.ReadFile(${quoteJs(request.body.path)})`
      : '\tvar body []byte');
    if (request.body.path) {
      lines.push('\tif err != nil {');
      lines.push('\t\tpanic(err)');
      lines.push('\t}');
    }
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, bytes.NewReader(body))`);
  } else if (request.body.mode === 'none') {
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, nil)`);
  } else if (request.body.mode === 'form') {
    lines.push(`\tbody := strings.NewReader(${quoteJs(formEncoded(request.body.fields))})`);
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, body)`);
  } else if (request.body.mode === 'json' || request.body.mode === 'text' || request.body.mode === 'xml' || request.body.mode === 'graphql') {
    lines.push(`\tbody := strings.NewReader(${quoteJs(request.body.text)})`);
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, body)`);
  } else {
    lines.push(`\treq, err := http.NewRequest(${quoteJs(request.method)}, ${quoteJs(built.url)}, nil)`);
  }
  lines.push('\tif err != nil {');
  lines.push('\t\tpanic(err)');
  lines.push('\t}');
  for (const header of headers) {
    lines.push(`\treq.Header.Set(${quoteJs(header.key)}, ${quoteJs(header.value)})`);
  }
  if (multipart) lines.push('\treq.Header.Set("Content-Type", writer.FormDataContentType())');
  if (request.auth.type === 'basic') {
    lines.push(`\treq.SetBasicAuth(${quoteJs(request.auth.username)}, ${quoteJs(request.auth.password)})`);
  }
  lines.push('\tresp, err := http.DefaultClient.Do(req)');
  lines.push('\tif err != nil {');
  lines.push('\t\tpanic(err)');
  lines.push('\t}');
  lines.push('\tdefer resp.Body.Close()');
  lines.push('\tb, err := io.ReadAll(resp.Body)');
  lines.push('\tif err != nil {');
  lines.push('\t\tpanic(err)');
  lines.push('\t}');
  lines.push('\tfmt.Println(resp.Status)');
  lines.push('\tfmt.Println(string(b))');
  lines.push('}');
  return { code: lines.join('\n'), warnings };
}
