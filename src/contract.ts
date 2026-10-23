// Puffin — compare a live HTTP response to an OpenAPI 3 operation. Pro.
// vscode-free: used by the extension, the collection runner, and `puffin run --contract`.
import * as fs from 'fs';
import * as path from 'path';
import { parseOpenApiDocument } from './openapi';

export type DriftKind = 'added' | 'removed' | 'type' | 'required' | 'status' | 'content-type';

export interface DriftFinding {
  kind: DriftKind;
  /** JSON path (`$`, `$.user.tags[0]`) for body findings. `status` and `content-type` for those checks. */
  path: string;
  expected: string;
  actual: string;
  message: string;
}

export interface ContractCheck {
  /** True when method + path template selected an operation. */
  matched: boolean;
  method?: string;
  path?: string;
  findings: DriftFinding[];
  /** Spec file could not be read or parsed. Not a schema drift. */
  error?: string;
}

export interface ContractInput {
  method: string;
  /** Request URL, possibly still containing `{{vars}}`. */
  urlTemplate: string;
  /** URL after variable substitution. */
  url?: string;
  status: number;
  headers?: Record<string, string>;
  bodyText?: string;
}

const MAX_DEPTH = 32;

export function driftLabel(kind: DriftKind): string {
  switch (kind) {
    case 'added': return 'field added';
    case 'removed': return 'field removed';
    case 'type': return 'type changed';
    case 'required': return 'required field missing';
    case 'status': return 'unexpected status code';
    case 'content-type': return 'content-type mismatch';
  }
}

export function loadOpenApiText(text: string): any {
  let doc: any;
  try {
    doc = parseOpenApiDocument(text);
  } catch (e: any) {
    throw new Error(`could not parse (${e.message || e})`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.openapi || !doc.paths) {
    throw new Error('not an OpenAPI 3 document (missing openapi/paths).');
  }
  return doc;
}

export async function loadOpenApiFile(filePath: string): Promise<any> {
  const text = await fs.promises.readFile(filePath, 'utf8');
  return loadOpenApiText(text);
}

/** Store a workspace-relative path when the file sits inside the workspace. */
export function specPathForStorage(filePath: string, workspaceRoot?: string): string {
  const abs = path.resolve(filePath);
  if (!workspaceRoot) return abs;
  const rel = path.relative(workspaceRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return abs;
  return rel.split(path.sep).join('/');
}

/** Resolve a stored spec path against the first root that contains it. */
export function resolveSpecPath(stored: string, roots: string[]): string {
  if (path.isAbsolute(stored)) return stored;
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.resolve(root, stored);
    if (fs.existsSync(candidate)) return candidate;
  }
  const first = roots.find(Boolean);
  return path.resolve(first || process.cwd(), stored);
}

export function contractAssertionRows(check: ContractCheck | undefined): { name: string; pass: boolean; error?: string }[] {
  if (!check?.matched || check.error) return [];
  if (!check.findings.length) return [{ name: 'contract', pass: true }];
  return check.findings.map(f => ({
    name: `contract ${f.path} ${driftLabel(f.kind)}`,
    pass: false,
    error: `expected ${f.expected}, actual ${f.actual}`
  }));
}

export function contractSummaryLines(items: { name: string; result: { contract?: ContractCheck } }[]): string[] {
  const lines: string[] = [];
  let any = false;
  for (const it of items) {
    const check = it.result.contract;
    if (!check) continue;
    any = true;
    if (check.error) {
      lines.push(`  ${it.name}: ${check.error}`);
      continue;
    }
    if (!check.matched) {
      lines.push(`  ${it.name}: no matching operation`);
      continue;
    }
    if (!check.findings.length) {
      lines.push(`  ${it.name}: matches spec`);
      continue;
    }
    for (const finding of check.findings) {
      lines.push(`  ${it.name} ${finding.path} ${driftLabel(finding.kind)}: expected ${finding.expected}, actual ${finding.actual}`);
    }
  }
  return any ? ['Contract:', ...lines] : [];
}

/**
 * Drift section markup for the response panel. Self-contained so the webview
 * can embed `renderDriftSection.toString()` without other helpers.
 */
export function renderDriftSection(check: { matched: boolean; findings: DriftFinding[]; error?: string } | null | undefined): string {
  const labels: Record<string, string> = {
    added: 'field added',
    removed: 'field removed',
    type: 'type changed',
    required: 'required field missing',
    status: 'unexpected status code',
    'content-type': 'content-type mismatch'
  };
  const esc = (value: unknown) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  if (!check) return '';
  if (check.error) {
    return '<div class="drift-title">Drift</div><div class="drift-row"><span class="drift-kind">' + esc(check.error) + '</span></div>';
  }
  if (!check.matched) {
    return '<div class="drift-title">Drift</div><div class="drift-row muted">no matching operation</div>';
  }
  if (!check.findings || !check.findings.length) return '<span class="drift-ok">matches spec</span>';
  const rows = check.findings.map(finding => {
    const label = labels[finding.kind] || finding.kind;
    return '<div class="drift-row"><span class="drift-path">' + esc(finding.path) + '</span> '
      + '<span class="drift-kind">' + esc(label) + '</span>'
      + '<div class="drift-exp">expected ' + esc(finding.expected) + ' · actual ' + esc(finding.actual) + '</div></div>';
  }).join('');
  return '<div class="drift-title">Drift</div>' + rows;
}

export function checkContract(doc: any, input: ContractInput): ContractCheck {
  const found = matchOperation(doc, input.method, input.urlTemplate, input.url);
  if (!found) return { matched: false, findings: [] };
  const findings: DriftFinding[] = [];
  const operation = derefNode(doc, found.operation) || {};
  const responses = operation.responses && typeof operation.responses === 'object' ? operation.responses : {};
  const statusKey = matchStatus(responses, input.status);
  if (!statusKey) {
    const expected = Object.keys(responses).filter(key => key !== 'default');
    findings.push(makeFinding(
      'status',
      'status',
      expected.length ? expected.join(' | ') : '(none)',
      String(input.status)
    ));
    return { matched: true, method: found.method, path: found.path, findings };
  }
  const response = derefNode(doc, responses[statusKey]) || {};
  const content = response.content && typeof response.content === 'object' ? response.content : undefined;
  if (content) {
    const actualHeader = headerValue(input.headers, 'content-type');
    const actualType = mediaType(actualHeader);
    const specTypes = Object.keys(content);
    const matchedType = actualType ? matchContentType(specTypes, actualType) : undefined;
    const body = input.bodyText || '';
    if (!matchedType) {
      if (!actualType && !body.trim()) {
        const schema = firstSchema(content);
        if (schema) findings.push(makeFinding('removed', '$', expectedType(derefNode(doc, schema) || schema), '(empty)'));
        else findings.push(makeFinding('content-type', 'content-type', specTypes.join(' | ') || '(none)', '(empty)'));
      } else {
        findings.push(makeFinding(
          'content-type',
          'content-type',
          specTypes.join(' | ') || '(none)',
          actualType || '(missing)'
        ));
      }
      return { matched: true, method: found.method, path: found.path, findings };
    }
    const media = content[matchedType] || {};
    const schema = media.schema ? derefNode(doc, media.schema) : undefined;
    if (schema && isJsonMedia(mediaType(matchedType))) {
      if (!body.trim()) {
        findings.push(makeFinding('removed', '$', expectedType(schema), '(empty)'));
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          findings.push(makeFinding('type', '$', 'json', 'invalid json'));
          return { matched: true, method: found.method, path: found.path, findings };
        }
        findings.push(...diffAgainstSchema(doc, schema, parsed, '$'));
      }
    }
  }
  return { matched: true, method: found.method, path: found.path, findings: dedupe(findings) };
}

/** Schema diff used by contract checks and tests. Path is a JSON path. */
export function diffAgainstSchema(doc: any, schema: any, value: unknown, pathName = '$'): DriftFinding[] {
  return dedupe(diffSchema(doc, schema, value, pathName, 0));
}

export interface MatchedOperation {
  method: string;
  path: string;
  operation: any;
  pathItem: any;
}

/** Pick the operation whose method and path template best fit the request URL. */
export function matchOperation(doc: any, method: string, urlTemplate: string, resolvedUrl?: string): MatchedOperation | undefined {
  const verb = String(method || '').toLowerCase();
  if (!doc?.paths || typeof doc.paths !== 'object' || !verb) return undefined;
  const urls = [urlTemplate];
  if (resolvedUrl && resolvedUrl !== urlTemplate) urls.push(resolvedUrl);
  let best: { score: number; path: string; operation: any; pathItem: any } | undefined;
  for (const [specPath, rawItem] of Object.entries<any>(doc.paths)) {
    const pathItem = derefNode(doc, rawItem);
    if (!pathItem || typeof pathItem !== 'object') continue;
    const operation = pathItem[verb];
    if (!operation || typeof operation !== 'object') continue;
    const servers = serversFor(doc, pathItem, operation);
    for (const url of urls) {
      for (const candidate of candidatePaths(url, servers)) {
        const score = scorePath(specPath, candidate);
        if (score < 0) continue;
        if (!best || score > best.score) best = { score, path: specPath, operation, pathItem };
      }
    }
  }
  if (!best) return undefined;
  return { method: verb, path: best.path, operation: best.operation, pathItem: best.pathItem };
}

function makeFinding(kind: DriftKind, pathName: string, expected: string, actual: string): DriftFinding {
  return { kind, path: pathName, expected, actual, message: driftLabel(kind) };
}

function diffSchema(doc: any, schema: any, value: unknown, pathName: string, depth: number): DriftFinding[] {
  if (depth > MAX_DEPTH) return [];
  const resolved = derefNode(doc, schema);
  if (!resolved || typeof resolved !== 'object') return [];
  if (value === null && allowsNull(resolved)) return [];
  if (Array.isArray(resolved.allOf) && resolved.allOf.length) return diffAllOf(doc, resolved, value, pathName, depth);
  if (Array.isArray(resolved.oneOf) && resolved.oneOf.length) return diffOneOf(doc, resolved.oneOf, value, pathName, depth, true);
  if (Array.isArray(resolved.anyOf) && resolved.anyOf.length) return diffOneOf(doc, resolved.anyOf, value, pathName, depth, false);
  if (Array.isArray(resolved.enum) && !resolved.enum.some((item: unknown) => sameJson(item, value))) {
    const expected = `enum(${resolved.enum.map((item: unknown) => JSON.stringify(item)).join(' | ')})`;
    return [makeFinding('type', pathName, expected, preview(value))];
  }
  const types = typeList(resolved);
  if (types.length && !types.some(kind => typeMatches(kind, value))) {
    return [makeFinding('type', pathName, types.join(' | '), typeName(value))];
  }
  const expectsObject = types.includes('object') || !!resolved.properties
    || resolved.additionalProperties !== undefined || Array.isArray(resolved.required);
  const expectsArray = types.includes('array') || !!resolved.items;
  if (!types.length && expectsObject && !expectsArray && !isPlainObject(value)) {
    return [makeFinding('type', pathName, 'object', typeName(value))];
  }
  if (!types.length && expectsArray && !expectsObject && !Array.isArray(value)) {
    return [makeFinding('type', pathName, 'array', typeName(value))];
  }
  if (Array.isArray(value) && (expectsArray || (!types.length && !expectsObject))) {
    return diffArray(doc, resolved, value, pathName, depth);
  }
  if (isPlainObject(value) && (expectsObject || !types.length)) {
    return diffObject(doc, resolved, value, pathName, depth);
  }
  return [];
}

function diffAllOf(doc: any, schema: any, value: unknown, pathName: string, depth: number): DriftFinding[] {
  const parts = [without(schema, 'allOf'), ...(schema.allOf as any[])];
  const declared = new Set<string>();
  for (const part of parts) {
    for (const key of declaredProperties(doc, part)) declared.add(key);
  }
  const findings: DriftFinding[] = [];
  for (const part of parts) {
    if (!hasConstraints(part)) continue;
    for (const finding of diffSchema(doc, part, value, pathName, depth + 1)) {
      if (finding.kind === 'added') {
        const key = directChildKey(pathName, finding.path);
        if (key && declared.has(key)) continue;
      }
      findings.push(finding);
    }
  }
  return findings;
}

function diffOneOf(doc: any, branches: any[], value: unknown, pathName: string, depth: number, exclusive: boolean): DriftFinding[] {
  const results = branches.map(branch => diffSchema(doc, branch, value, pathName, depth + 1));
  const clean = results.filter(list => list.length === 0);
  if (exclusive) {
    if (clean.length === 1) return [];
    if (clean.length > 1) {
      return [makeFinding('type', pathName, 'exactly one oneOf schema', `matches ${clean.length}`)];
    }
  } else if (clean.length >= 1) {
    return [];
  }
  const label = exclusive ? 'oneOf' : 'anyOf';
  const best = results.reduce((left, right) => left.length <= right.length ? left : right);
  return [
    makeFinding('type', pathName, `${label} (${branches.length} schemas)`, typeName(value)),
    ...best
  ];
}

function diffArray(doc: any, schema: any, value: unknown[], pathName: string, depth: number): DriftFinding[] {
  if (!schema.items || typeof schema.items !== 'object' || Array.isArray(schema.items)) return [];
  const findings: DriftFinding[] = [];
  for (let i = 0; i < value.length; i++) {
    findings.push(...diffSchema(doc, schema.items, value[i], `${pathName}[${i}]`, depth + 1));
  }
  return findings;
}

function diffObject(doc: any, schema: any, value: Record<string, unknown>, pathName: string, depth: number): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required.map((key: unknown) => String(key)) : []);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      findings.push(makeFinding('required', childPath(pathName, key), 'present', '(missing)'));
    }
  }
  for (const [key, propSchema] of Object.entries<any>(properties)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    findings.push(...diffSchema(doc, propSchema, value[key], childPath(pathName, key), depth + 1));
  }
  const extra = schema.additionalProperties;
  for (const key of Object.keys(value)) {
    if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
    if (extra === false) {
      findings.push(makeFinding('added', childPath(pathName, key), '(not in spec)', typeName(value[key])));
    } else if (extra && typeof extra === 'object') {
      findings.push(...diffSchema(doc, extra, value[key], childPath(pathName, key), depth + 1));
    }
  }
  return findings;
}

function declaredProperties(doc: any, schema: any, seen: string[] = []): string[] {
  const ref = schema && typeof schema === 'object' && typeof schema.$ref === 'string' ? schema.$ref : '';
  if (ref && seen.includes(ref)) return [];
  const nextSeen = ref ? [...seen, ref] : seen;
  const resolved = derefNode(doc, schema, seen);
  if (!resolved || typeof resolved !== 'object') return [];
  const keys = Object.keys(resolved.properties || {});
  const more = Array.isArray(resolved.allOf)
    ? resolved.allOf.flatMap((part: any) => declaredProperties(doc, part, nextSeen))
    : [];
  return [...keys, ...more];
}

function hasConstraints(schema: any): boolean {
  if (!schema || typeof schema !== 'object') return false;
  return ['type', 'properties', 'required', 'items', 'additionalProperties', 'oneOf', 'anyOf', 'allOf', 'enum', 'nullable', '$ref']
    .some(key => schema[key] !== undefined);
}

function without(schema: any, key: string): any {
  const copy = { ...schema };
  delete copy[key];
  return copy;
}

function allowsNull(schema: any): boolean {
  return schema.nullable === true || typeList(schema).includes('null');
}

function typeList(schema: any): string[] {
  if (Array.isArray(schema.type)) return schema.type.map((item: unknown) => String(item));
  if (typeof schema.type === 'string') return [schema.type];
  return [];
}

function typeMatches(kind: string, value: unknown): boolean {
  if (kind === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (kind === 'number') return typeof value === 'number' && !Number.isNaN(value);
  if (kind === 'string') return typeof value === 'string';
  if (kind === 'boolean') return typeof value === 'boolean';
  if (kind === 'array') return Array.isArray(value);
  if (kind === 'object') return isPlainObject(value);
  if (kind === 'null') return value === null;
  return true;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function expectedType(schema: any): string {
  if (!schema || typeof schema !== 'object') return 'json';
  const types = typeList(schema);
  if (schema.nullable && types.length) return `${types.join(' | ')} or null`;
  if (types.length) return types.join(' | ');
  if (schema.properties || schema.additionalProperties !== undefined) return 'object';
  if (schema.items) return 'array';
  if (schema.oneOf || schema.anyOf) return 'json';
  return 'json';
}

function preview(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    try {
      const text = JSON.stringify(value);
      return text.length > 80 ? `${text.slice(0, 77)}...` : text;
    } catch {
      return typeName(value);
    }
  }
  return typeName(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function childPath(parent: string, key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

function directChildKey(parent: string, findingPath: string): string | undefined {
  if (!findingPath.startsWith(parent)) return undefined;
  const rest = findingPath.slice(parent.length);
  if (rest.startsWith('.')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(rest.slice(1));
    return match ? match[1] : undefined;
  }
  if (rest.startsWith('[')) {
    try {
      const parsed = JSON.parse(rest.slice(1, -1));
      return typeof parsed === 'string' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function dedupe(findings: DriftFinding[]): DriftFinding[] {
  const seen = new Set<string>();
  const out: DriftFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.kind}\0${finding.path}\0${finding.expected}\0${finding.actual}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}

function derefNode(doc: any, node: any, seen: string[] = []): any {
  if (!node || typeof node !== 'object') return node;
  const ref = typeof node.$ref === 'string' ? node.$ref : '';
  if (!ref) return node;
  if (seen.includes(ref)) return {};
  const target = pointer(doc, ref);
  if (!target || typeof target !== 'object') return {};
  return derefNode(doc, target, [...seen, ref]);
}

function pointer(doc: any, ref: string): any {
  if (!ref.startsWith('#/')) return undefined;
  let current = doc;
  for (const part of ref.slice(2).split('/')) {
    if (!current || typeof current !== 'object') return undefined;
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    current = current[key];
  }
  return current;
}

function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return '';
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === want) return String(value ?? '');
  }
  return '';
}

function mediaType(value: string): string {
  return value.split(';')[0].trim().toLowerCase();
}

function isJsonMedia(value: string): boolean {
  return value === 'application/json' || value.endsWith('+json') || value.endsWith('/json');
}

function matchContentType(specTypes: string[], actual: string): string | undefined {
  const want = mediaType(actual);
  let wildcard: string | undefined;
  let star: string | undefined;
  for (const raw of specTypes) {
    const spec = mediaType(raw);
    if (spec === want) return raw;
    if (spec === '*/*') star = star || raw;
    else if (spec.endsWith('/*') && want.startsWith(spec.slice(0, -1))) wildcard = wildcard || raw;
  }
  return wildcard || star;
}

function firstSchema(content: Record<string, any>): any {
  for (const media of Object.values(content)) {
    if (media?.schema) return media.schema;
  }
  return undefined;
}

function matchStatus(responses: Record<string, any>, status: number): string | undefined {
  const code = String(status);
  if (Object.prototype.hasOwnProperty.call(responses, code)) return code;
  const range = `${code[0]}XX`;
  const keys = Object.keys(responses);
  const ranged = keys.find(key => key.toUpperCase() === range);
  if (ranged) return ranged;
  if (Object.prototype.hasOwnProperty.call(responses, 'default')) return 'default';
  return undefined;
}

interface ServerBits {
  host?: string;
  path: string;
}

function serversFor(doc: any, pathItem: any, operation: any): ServerBits[] {
  const list = operation?.servers || pathItem?.servers || doc?.servers || [];
  if (!Array.isArray(list)) return [];
  return list.map((entry: any) => compileServer(String(entry?.url || ''))).filter((item: ServerBits | undefined): item is ServerBits => !!item);
}

function compileServer(serverUrl: string): ServerBits | undefined {
  const trimmed = serverUrl.trim();
  if (!trimmed) return undefined;
  const absolute = /^(https?:)\/\/([^/]+)([^?#]*)/i.exec(trimmed);
  if (absolute) return { host: absolute[2], path: absolute[3] || '' };
  return { path: trimmed.startsWith('/') ? trimmed : `/${trimmed}` };
}

function candidatePaths(rawUrl: string, servers: ServerBits[]): string[] {
  const noQuery = String(rawUrl || '').split('?')[0].trim();
  const templated = noQuery.replace(/\{\{([^}]+)\}\}/g, '{$1}');
  const out: string[] = [];
  const originVar = /^\{[^}/]+\}(\/.*)?$/.exec(templated);
  if (originVar) out.push(normalizePath(originVar[1] || '/'));
  let pathname = '';
  let host = '';
  if (/^https?:\/\//i.test(templated)) {
    try {
      const url = new URL(templated);
      pathname = safeDecode(url.pathname || '/');
      host = url.host;
    } catch { /* keep empty */ }
  } else if (templated.startsWith('/')) {
    pathname = safeDecode(templated);
  } else if (!originVar) {
    const slash = templated.indexOf('/');
    pathname = safeDecode(slash >= 0 ? templated.slice(slash) : `/${templated}`);
  }
  if (pathname) {
    const normal = normalizePath(pathname);
    out.push(normal);
    for (const server of servers) {
      if (server.host && host && !hostMatches(host, server.host)) continue;
      if (server.host && !host) continue;
      const rest = prefixRemainder(normal, server.path);
      if (rest) out.push(rest);
    }
  }
  return [...new Set(out)];
}

function hostMatches(requestHost: string, serverHost: string): boolean {
  const pattern = serverHost.split(/(\{[^}]+\})/).map(part => {
    if (/^\{[^}]+\}$/.test(part)) return '[^/]+';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${pattern}$`, 'i').test(requestHost);
}

function prefixRemainder(pathname: string, serverPath: string): string | undefined {
  const pathSegs = segments(pathname);
  const serverSegs = segments(serverPath);
  if (!serverSegs.length) return pathname;
  if (pathSegs.length < serverSegs.length) return undefined;
  for (let i = 0; i < serverSegs.length; i++) {
    if (isParam(serverSegs[i])) continue;
    if (serverSegs[i] !== pathSegs[i]) return undefined;
  }
  const rest = pathSegs.slice(serverSegs.length);
  return rest.length ? `/${rest.join('/')}` : '/';
}

function scorePath(specPath: string, candidate: string): number {
  const left = segments(specPath);
  const right = segments(candidate);
  if (left.length !== right.length) return -1;
  let literals = 0;
  let sameParam = 0;
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) {
      literals++;
      continue;
    }
    const leftParam = isParam(left[i]);
    const rightParam = isParam(right[i]);
    if (leftParam && rightParam) {
      if (paramName(left[i]) !== paramName(right[i])) return -1;
      sameParam++;
      continue;
    }
    if (leftParam && !rightParam) continue;
    return -1;
  }
  return literals * 100 + sameParam * 10 + left.length;
}

function segments(value: string): string[] {
  const normal = normalizePath(value);
  if (normal === '/') return [];
  return normal.split('/').filter(Boolean);
}

function isParam(segment: string): boolean {
  return /^\{[^{}]+\}$/.test(segment);
}

function paramName(segment: string): string {
  return segment.slice(1, -1);
}

function normalizePath(value: string): string {
  let out = value.trim();
  if (!out.startsWith('/')) out = `/${out}`;
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}
