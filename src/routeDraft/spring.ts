import { HttpMethod } from '../models';
import { braceParamNames, joinPaths, readBalanced, splitTopLevel } from './paths';
import { FieldType, RouteBody, RouteDef, RouteQueryParam } from './types';

const MAPPING_RE = /@(Get|Post|Put|Patch|Delete|Request)Mapping\b/g;
const NO_METHOD_NOTE = '@RequestMapping without method matches every method; staged as GET.';

const VERB: Record<string, HttpMethod> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE'
};

export function parseSpringRoutes(text: string, file: string): RouteDef[] {
  const src = stripJavaComments(text);
  const types = javaTypes(src);
  const prefix = classPrefix(src);
  const routes: RouteDef[] = [];
  let match: RegExpExecArray | null;
  MAPPING_RE.lastIndex = 0;
  while ((match = MAPPING_RE.exec(src))) {
    const kind = match[1];
    const args = optionalArgs(src, match.index + match[0].length);
    const after = src.slice(args.end);
    if (isClassDeclaration(after)) continue;
    const method = readJavaMethod(src, args.end);
    if (!method) continue;
    const paths = springPaths(args.args);
    const verbs = kind === 'Request' ? requestMethods(args.args) : [VERB[kind]];
    const missingMethod = kind === 'Request' && verbs.length === 0;
    const httpMethods: HttpMethod[] = missingMethod ? ['GET'] : verbs;
    const parsed = methodParams(method.params, types);
    const notes = [...parsed.notes];
    if (missingMethod) notes.push(NO_METHOD_NOTE);
    const pathList = paths.length ? paths : [''];
    for (const path of pathList) {
      for (const http of httpMethods) {
        const full = joinPaths(prefix, path);
        routes.push({
          framework: 'spring',
          file,
          method: http,
          path: full,
          handler: method.name,
          pathParams: braceParamNames(full),
          query: parsed.query.map(q => ({ ...q })),
          body: parsed.body,
          notes: [...notes]
        });
      }
    }
  }
  return routes;
}

function classPrefix(src: string): string {
  const re = /@RequestMapping\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src))) {
    const args = optionalArgs(src, match.index + match[0].length);
    if (!isClassDeclaration(src.slice(args.end))) continue;
    const paths = springPaths(args.args);
    return paths[0] || '';
  }
  return '';
}

function isClassDeclaration(after: string): boolean {
  return /^\s*(?:public|protected|private)?\s*(?:static\s+)?(?:final\s+)?class\b/.test(after);
}

function springPaths(args: string | null): string[] {
  if (!args) return [];
  const array = /\{\s*("[^"]*"\s*(?:,\s*"[^"]*"\s*)*)\}/.exec(args);
  if (array) {
    const paths = [...array[1].matchAll(/"([^"]*)"/g)].map(item => item[1]);
    if (paths.length) return paths;
  }
  const named = /\b(?:value|path)\s*=\s*"([^"]*)"/.exec(args);
  if (named) return [named[1]];
  const literal = /"([^"]*)"/.exec(args);
  return literal ? [literal[1]] : [];
}

function requestMethods(args: string | null): HttpMethod[] {
  if (!args) return [];
  const methods: HttpMethod[] = [];
  const re = /RequestMethod\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(args))) methods.push(match[1] as HttpMethod);
  return methods;
}

function methodParams(
  params: string,
  types: Map<string, { name: string; type: FieldType }[]>
): { query: RouteQueryParam[]; body: RouteBody; notes: string[] } {
  const query: RouteQueryParam[] = [];
  const notes: string[] = [];
  let body: RouteBody = { kind: 'none' };
  for (const param of splitTopLevel(params)) {
    const taken = takeAnnotations(param);
    const named = typeAndName(taken.rest);
    if (!named) continue;
    const requestParam = taken.anns.find(ann => ann.name === 'RequestParam');
    const requestBody = taken.anns.find(ann => ann.name === 'RequestBody');
    if (requestParam) {
      query.push(queryParam(requestParam.args, named.name));
      continue;
    }
    if (requestBody && body.kind === 'none') {
      const typeName = simpleName(named.typeName);
      const fields = types.get(typeName);
      if (fields) body = { kind: 'fields', typeName, fields: fields.map(field => ({ ...field })) };
      else {
        body = { kind: 'unknown', typeName };
        notes.push(`Body type ${typeName} was not found in this file; staged {}.`);
      }
    }
  }
  return { query, body, notes };
}

function queryParam(args: string | null, javaName: string): RouteQueryParam {
  let name = javaName;
  if (args) {
    const value = /\bvalue\s*=\s*"([^"]*)"/.exec(args);
    const named = /\bname\s*=\s*"([^"]*)"/.exec(args);
    const only = /^\s*"([^"]*)"\s*$/.exec(args);
    if (value) name = value[1];
    else if (named) name = named[1];
    else if (only) name = only[1];
  }
  const required = !args || (!/\brequired\s*=\s*false\b/.test(args) && !/\bdefaultValue\b/.test(args));
  return { name, required };
}

function javaTypes(src: string): Map<string, { name: string; type: FieldType }[]> {
  const types = new Map<string, { name: string; type: FieldType }[]>();
  const recordRe = /\brecord\s+([A-Za-z_]\w*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = recordRe.exec(src))) {
    const paren = match.index + match[0].length - 1;
    const body = readBalanced(src, paren);
    if (!body) continue;
    types.set(match[1], splitTopLevel(body.inner).map(componentFields).filter(isField));
  }
  const classRe = /\bclass\s+([A-Za-z_]\w*)\b[^{]*\{/g;
  while ((match = classRe.exec(src))) {
    const brace = match.index + match[0].length - 1;
    const body = readBalanced(src, brace, '{', '}');
    if (!body || types.has(match[1])) continue;
    types.set(match[1], classFields(body.inner));
  }
  return types;
}

function componentFields(fragment: string): { name: string; type: FieldType } | null {
  const named = typeAndName(takeAnnotations(fragment).rest);
  if (!named) return null;
  return { name: named.name, type: mapJavaType(named.typeName) };
}

function isField(value: { name: string; type: FieldType } | null): value is { name: string; type: FieldType } {
  return !!value;
}

function classFields(body: string): { name: string; type: FieldType }[] {
  const fields: { name: string; type: FieldType }[] = [];
  let depth = 0;
  let stmt = '';
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (depth === 0) stmt += ch;
      if (ch === '\\') {
        i++;
        if (depth === 0 && i < body.length) stmt += body[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') { quote = ch; if (depth === 0) stmt += ch; continue; }
    if (ch === '{') { depth++; stmt = ''; continue; }
    if (ch === '}') { depth = Math.max(0, depth - 1); stmt = ''; continue; }
    if (depth > 0) continue;
    if (ch === ';') {
      const field = parseJavaField(stmt);
      if (field) fields.push(field);
      stmt = '';
      continue;
    }
    stmt += ch;
  }
  return fields;
}

function parseJavaField(stmt: string): { name: string; type: FieldType } | null {
  let s = stmt.trim();
  if (!s || s.includes('(') || /\bstatic\b/.test(s)) return null;
  s = takeAnnotations(s).rest;
  s = s.replace(/\b(public|protected|private|final|transient|volatile)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const eq = s.indexOf('=');
  if (eq >= 0) s = s.slice(0, eq).trim();
  const named = typeAndName(s);
  if (!named) return null;
  if (/^(class|record|interface|enum|package|import)$/.test(named.typeName)) return null;
  return { name: named.name, type: mapJavaType(named.typeName) };
}

function mapJavaType(typeName: string): FieldType {
  const raw = typeName.trim();
  const simple = simpleName(raw);
  if (simple === 'String') return 'string';
  if (simple === 'int' || simple === 'Integer' || simple === 'long' || simple === 'Long') return 'number';
  if (simple === 'boolean' || simple === 'Boolean') return 'boolean';
  if (
    simple === 'List' || simple === 'Set' || simple === 'Collection' ||
    raw.includes('List<') || raw.includes('Set<') || raw.includes('Collection<')
  ) return 'array';
  return 'string';
}

function simpleName(typeName: string): string {
  const noGen = typeName.replace(/<[\s\S]*>/g, '').trim();
  const parts = noGen.split('.');
  return (parts[parts.length - 1] || noGen).trim();
}

function typeAndName(rest: string): { typeName: string; name: string } | null {
  const match = rest.trim().match(/^(.+?)\s+([A-Za-z_]\w*)$/);
  if (!match) return null;
  return { typeName: match[1].trim(), name: match[2] };
}

function takeAnnotations(input: string): { anns: { name: string; args: string | null }[]; rest: string } {
  let s = input.trim();
  const anns: { name: string; args: string | null }[] = [];
  while (s.startsWith('@')) {
    const nameMatch = /^@([A-Za-z_]\w*)/.exec(s);
    if (!nameMatch) break;
    s = s.slice(nameMatch[0].length).trimStart();
    let args: string | null = null;
    if (s.startsWith('(')) {
      const balanced = readBalanced(s, 0);
      if (!balanced) break;
      args = balanced.inner;
      s = s.slice(balanced.end).trimStart();
    }
    anns.push({ name: nameMatch[1], args });
  }
  return { anns, rest: s.trim() };
}

function optionalArgs(src: string, pos: number): { args: string | null; end: number } {
  let i = pos;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (src[i] !== '(') return { args: null, end: pos };
  const balanced = readBalanced(src, i);
  if (!balanced) return { args: null, end: pos };
  return { args: balanced.inner, end: balanced.end };
}

function readJavaMethod(src: string, pos: number): { name: string; params: string } | null {
  const rest = src.slice(pos);
  const match = /^\s*(?:(?:public|protected|private|static|final)\s+)*([A-Za-z_][\w.]*(?:\s*<[^;{()]*>)?(?:\s*\[\s*\])*)\s+([A-Za-z_]\w*)\s*\(/.exec(rest);
  if (!match) return null;
  const paren = pos + match.index + match[0].length - 1;
  const balanced = readBalanced(src, paren);
  if (!balanced) return null;
  return { name: match[2], params: balanced.inner };
}

function stripJavaComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('//', i)) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (src[i] === '"') {
      out += src[i++];
      while (i < src.length) {
        out += src[i];
        if (src[i] === '\\') {
          i++;
          if (i < src.length) out += src[i];
          i++;
          continue;
        }
        if (src[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    out += src[i++];
  }
  return out;
}
