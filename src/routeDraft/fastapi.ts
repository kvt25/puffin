import { HttpMethod } from '../models';
import { braceParamNames, joinPaths, readBalanced, splitTopLevel } from './paths';
import { FieldType, RouteBody, RouteDef, RouteQueryParam } from './types';

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const PRIMITIVES = new Set(['str', 'int', 'float', 'bool']);

export function parseFastApiRoutes(text: string, file: string): RouteDef[] {
  const receivers = findReceivers(text);
  if (!receivers.size) return [];
  const models = pydanticModels(text);
  const routes: RouteDef[] = [];
  const decoRe = /@([A-Za-z_]\w*)\s*\.\s*(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = decoRe.exec(text))) {
    const paren = match.index + match[0].length - 1;
    const call = readBalanced(text, paren);
    if (!call) continue;
    decoRe.lastIndex = call.end;
    const receiver = match[1];
    const verb = match[2];
    if (!receivers.has(receiver) || !VERBS.has(verb)) continue;
    const path = firstString(call.inner);
    if (path === null) continue;
    const tail = text.slice(call.end);
    const defMatch = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(tail);
    if (!defMatch) continue;
    const defParen = call.end + (defMatch.index ?? 0) + defMatch[0].length - 1;
    const params = readBalanced(text, defParen);
    const full = joinPaths(receivers.get(receiver) || '', path);
    const pathParams = braceParamNames(full);
    const parsed = functionParams(params?.inner || '', new Set(pathParams), models);
    routes.push({
      framework: 'fastapi',
      file,
      method: verb.toUpperCase() as HttpMethod,
      path: full,
      handler: defMatch[1],
      pathParams,
      query: parsed.query,
      body: parsed.body,
      notes: parsed.notes
    });
  }
  return routes;
}

function findReceivers(text: string): Map<string, string> {
  const receivers = new Map<string, string>();
  const appRe = /([A-Za-z_]\w*)\s*=\s*FastAPI\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = appRe.exec(text))) receivers.set(match[1], '');
  const routerRe = /([A-Za-z_]\w*)\s*=\s*APIRouter\s*\(/g;
  while ((match = routerRe.exec(text))) {
    const paren = match.index + match[0].length - 1;
    const args = readBalanced(text, paren);
    const prefix = args ? /prefix\s*=\s*(['"])([^'"]*)\1/.exec(args.inner) : null;
    receivers.set(match[1], prefix ? prefix[2] : '');
  }
  return receivers;
}

function functionParams(
  params: string,
  pathParams: Set<string>,
  models: Map<string, { name: string; type: FieldType }[]>
): { query: RouteQueryParam[]; body: RouteBody; notes: string[] } {
  const query: RouteQueryParam[] = [];
  const notes: string[] = [];
  let body: RouteBody = { kind: 'none' };
  for (const raw of splitTopLevel(params)) {
    const param = parseParam(raw);
    if (!param || pathParams.has(param.name) || isDepends(param.ann, param.def)) continue;
    if (param.ann && isPrimitive(param.ann)) {
      query.push({ name: param.name, required: isRequired(param.def) });
      continue;
    }
    if (param.ann && body.kind === 'none') body = resolveBody(param.ann, models, notes);
  }
  return { query, body, notes };
}

function resolveBody(
  annotation: string,
  models: Map<string, { name: string; type: FieldType }[]>,
  notes: string[]
): RouteBody {
  const typeName = baseName(unwrapOptional(annotation));
  const fields = models.get(typeName);
  if (!fields) {
    notes.push(`Body type ${typeName} was not found in this file; staged {}.`);
    return { kind: 'unknown', typeName };
  }
  return { kind: 'fields', typeName, fields: fields.map(field => ({ ...field })) };
}

function pydanticModels(text: string): Map<string, { name: string; type: FieldType }[]> {
  const models = new Map<string, { name: string; type: FieldType }[]>();
  const re = /^class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (!/\bBaseModel\b/.test(match[2])) continue;
    const fields: { name: string; type: FieldType }[] = [];
    const lines = text.slice(match.index + match[0].length).split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      if (!/^\s+/.test(line)) break;
      const field = /^\s+([A-Za-z_]\w*)\s*:\s*([^=#]+?)(?:\s*=\s*[^#]*)?(?:\s*#.*)?$/.exec(line);
      if (!field) continue;
      fields.push({ name: field[1], type: mapPyType(field[2].trim()) });
    }
    models.set(match[1], fields);
  }
  return models;
}

function mapPyType(annotation: string): FieldType {
  const base = baseName(unwrapOptional(annotation));
  if (base === 'str') return 'string';
  if (base === 'int' || base === 'float') return 'number';
  if (base === 'bool') return 'boolean';
  if (base === 'list' || base === 'List') return 'array';
  if (base === 'dict' || base === 'Dict') return 'object';
  return 'object';
}

function parseParam(param: string): { name: string; ann: string | null; def: string | null } | null {
  const nameMatch = /^(\*?\*?)([A-Za-z_]\w*)/.exec(param.trim());
  if (!nameMatch || nameMatch[1]) return null;
  let i = nameMatch[0].length;
  const s = param.trim();
  let ann: string | null = null;
  let def: string | null = null;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (s[i] === ':') {
    i++;
    while (i < s.length && /\s/.test(s[i])) i++;
    const start = i;
    let depth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '[' || ch === '(' || ch === '{') depth++;
      else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '=' && depth === 0) break;
      i++;
    }
    ann = s.slice(start, i).trim() || null;
  }
  while (i < s.length && /\s/.test(s[i])) i++;
  if (s[i] === '=') def = s.slice(i + 1).trim();
  return { name: nameMatch[2], ann, def };
}

function isPrimitive(annotation: string): boolean {
  return PRIMITIVES.has(baseName(unwrapOptional(annotation)));
}

function isDepends(ann: string | null, def: string | null): boolean {
  return /\bDepends\s*\(/.test(ann || '') || /\bDepends\s*\(/.test(def || '');
}

function isRequired(def: string | null): boolean {
  if (def === null) return true;
  return /^Query\s*\(\s*\.\.\.\s*\)$/.test(def.trim());
}

function unwrapOptional(annotation: string): string {
  const match = annotation.trim().match(/^Optional\s*\[\s*([\s\S]+)\s*\]$/);
  return match ? match[1].trim() : annotation.trim();
}

function baseName(annotation: string): string {
  return annotation.trim().split('[')[0].trim();
}

function firstString(args: string): string | null {
  const match = /(['"])([^'"]*)\1/.exec(args);
  return match ? match[2] : null;
}
