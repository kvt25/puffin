import { HttpMethod } from '../models';
import { colonParamNames, joinPaths, readBalanced, splitTopLevel } from './paths';
import { RouteBody, RouteDef, RouteQueryParam } from './types';

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);

export function parseExpressRoutes(text: string, file: string): RouteDef[] {
  const receivers = findReceivers(text);
  if (!receivers.size) return [];
  const mounts = findMounts(text, receivers);
  const routes: RouteDef[] = [];
  const callRe = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(text))) {
    const paren = match.index + match[0].length - 1;
    const call = readBalanced(text, paren);
    if (!call) continue;
    callRe.lastIndex = call.end;
    const receiver = match[1];
    const verb = match[2];
    const kind = receivers.get(receiver);
    if (!kind || !VERBS.has(verb)) continue;
    const args = splitTopLevel(call.inner);
    const path = stringLiteral(args[0] || '');
    if (path === null) continue;
    const handlerArgs = args.slice(1);
    const inline = handlerArgs.some(isInlineHandler);
    const handlerText = handlerArgs.filter(isInlineHandler).join('\n');
    const query = inline ? readQuery(handlerText) : [];
    const fields = inline ? readFields(handlerText) : [];
    const body = expressBody(verb, inline, fields);
    const prefixes = mounts.get(receiver) || [];
    const unmounted = kind === 'router' && prefixes.length === 0;
    const paths = kind === 'app' || unmounted ? [path] : prefixes.map(prefix => joinPaths(prefix, path));
    const notes = unmounted
      ? [`Router "${receiver}" is not mounted in this file; path is relative to its mount point.`]
      : [];
    for (const full of paths) {
      routes.push({
        framework: 'express',
        file,
        method: verb.toUpperCase() as HttpMethod,
        path: full,
        pathParams: colonParamNames(full),
        query: query.map(q => ({ ...q })),
        body,
        notes: [...notes]
      });
    }
  }
  return routes;
}

function findReceivers(text: string): Map<string, 'app' | 'router'> {
  const receivers = new Map<string, 'app' | 'router'>();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(express\s*\(\s*\)|express\.Router\s*\(\s*\)|Router\s*\(\s*\))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    receivers.set(match[1], /^express\s*\(/.test(match[2]) ? 'app' : 'router');
  }
  return receivers;
}

function findMounts(text: string, receivers: Map<string, 'app' | 'router'>): Map<string, string[]> {
  const mounts = new Map<string, string[]>();
  const re = /\.use\s*\(\s*(['"])([^'"]*)\1\s*,\s*([A-Za-z_$][\w$]*)\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const router = match[3];
    if (receivers.get(router) !== 'router') continue;
    const list = mounts.get(router) || [];
    list.push(match[2]);
    mounts.set(router, list);
  }
  return mounts;
}

function expressBody(
  verb: string,
  inline: boolean,
  fields: { name: string; type: 'string' }[]
): RouteBody {
  if (fields.length) return { kind: 'fields', fields: fields.map(field => ({ ...field })) };
  const writesBody = verb === 'post' || verb === 'put' || verb === 'patch';
  if (!inline) return writesBody ? { kind: 'unknown' } : { kind: 'none' };
  return writesBody ? { kind: 'unknown' } : { kind: 'none' };
}

function isInlineHandler(code: string): boolean {
  const trimmed = code.trim();
  return /^(?:async\s+)?function\b/.test(trimmed)
    || /^(?:async\s+)?\([^)]*\)\s*=>/.test(trimmed)
    || /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(trimmed);
}

function readFields(handler: string): { name: string; type: 'string' }[] {
  return readMembers(handler, 'body');
}

function readQuery(handler: string): RouteQueryParam[] {
  return readMembers(handler, 'query').map(field => ({ name: field.name, required: false }));
}

function readMembers(handler: string, object: 'body' | 'query'): { name: string; type: 'string' }[] {
  const fields: { name: string; type: 'string' }[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (!name || seen.has(name) || !/^[A-Za-z_$][\w$]*$/.test(name)) return;
    seen.add(name);
    fields.push({ name, type: 'string' });
  };
  const re = new RegExp(
    `(?:(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*req\\.${object}\\b)|req\\.${object}\\.([A-Za-z_$][\\w$]*)`,
    'g'
  );
  let match: RegExpExecArray | null;
  while ((match = re.exec(handler))) {
    if (match[1] !== undefined) {
      for (const part of match[1].split(',')) add(part.split(':')[0].trim());
    } else if (match[2]) add(match[2]);
  }
  return fields;
}

function stringLiteral(arg: string): string | null {
  const match = /^(['"])([\s\S]*)\1$/.exec(arg.trim());
  return match ? match[2] : null;
}
