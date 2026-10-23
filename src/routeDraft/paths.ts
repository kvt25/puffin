// Path template normalization and matching against saved requests.

import { HttpMethod } from '../models';

export function normalizeRoutePath(pathOrUrl: string): string {
  let s = pathOrUrl ?? '';
  const cut = s.search(/[?#]/);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/^https?:\/\/[^/]*/i, '');
  s = s.replace(/^\{\{[^{}]+\}\}/, '');
  s = s.replace(/^[^/?#\s]+:\d+(?=\/|$)/, '');
  s = s.replace(/\{\{[^{}]+\}\}/g, '{}');
  s = s.replace(/\{[^{}]*\}/g, '{}');
  s = s.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '{}');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (!s) return '/';
  if (!s.startsWith('/')) s = `/${s}`;
  return s;
}

/** `{name}` and `{name:regex}` and `:name` become Puffin `{{name}}`. Hosts are left alone. */
export function toPuffinPath(routePath: string): string {
  const braced = routePath.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?::[^{}]*)?\}/g, '{{$1}}');
  return braced.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{{$1}}');
}

export function matchSavedRequests(
  method: HttpMethod,
  routePath: string,
  requests: { id: string; method: string; url: string }[]
): string[] {
  const want = normalizeRoutePath(routePath);
  const ids: string[] = [];
  for (const req of requests) {
    if (req.method === method && normalizeRoutePath(req.url) === want) ids.push(req.id);
  }
  return ids;
}

export function joinPaths(prefix: string, child: string): string {
  if (!prefix) return child ? (child.startsWith('/') ? child : `/${child}`) : '/';
  if (!child || child === '/') {
    if (prefix.length > 1 && prefix.endsWith('/')) return prefix.slice(0, -1);
    return prefix.startsWith('/') ? prefix : `/${prefix}`;
  }
  const left = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const right = child.startsWith('/') ? child : `/${child}`;
  return `${left}${right}`.replace(/\/{2,}/g, '/') || '/';
}

export function braceParamNames(path: string): string[] {
  const names: string[] = [];
  const re = /\{([A-Za-z_][A-Za-z0-9_]*)(?::[^{}]*)?\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(path))) names.push(match[1]);
  return names;
}

export function colonParamNames(path: string): string[] {
  const names: string[] = [];
  const re = /:([A-Za-z_][A-Za-z0-9_]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(path))) names.push(match[1]);
  return names;
}

/** Read a `(...)`, `{...}`, or `[...]` span, respecting strings. `open` points at the opener. */
export function readBalanced(
  src: string,
  open: number,
  openCh = '(',
  closeCh = ')'
): { inner: string; end: number } | null {
  if (src[open] !== openCh) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return { inner: src.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Split on commas that are not inside strings, parens, braces, or brackets. */
export function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < input.length) { current += input[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') { depth++; current += ch; continue; }
    if (ch === ')' || ch === '}' || ch === ']') { depth--; current += ch; continue; }
    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}
