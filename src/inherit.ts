// Resolve auth, headers, and variables inherited from a collection and its folders.
// Nearest ancestor wins. The request wins over every ancestor.
// An auth type of `inherit` walks parents, then the environment passed to prepareRequest.
// `none` and every other type stay on the request.

import { AuthConfig, KV, TLCollection, TLFolder, TLRequest, isFolder } from './models';

export interface InheritedScope {
  auth?: AuthConfig;
  headers?: KV[];
  variables?: KV[];
}

export interface PreparedRequest {
  request: TLRequest;
  inheritedVars: KV[];
}

/** Ancestors of a request, nearest folder first and the collection last. */
export function ancestorScopes(col: TLCollection, requestId: string): InheritedScope[] {
  const path: TLFolder[] = [];
  const found = findPath(col.root, requestId, path);
  const scopes: InheritedScope[] = [];
  if (found) {
    for (let i = path.length - 1; i >= 0; i--) {
      const folder = path[i];
      scopes.push({ auth: folder.auth, headers: folder.headers, variables: folder.variables });
    }
  }
  scopes.push({ auth: col.auth, headers: col.headers, variables: col.variables });
  return scopes;
}

export function prepareRequest(
  col: TLCollection | undefined,
  req: TLRequest,
  environment?: { auth?: AuthConfig } | null
): PreparedRequest {
  const nearestFirst = col ? ancestorScopes(col, req.id) : [];
  if (environment?.auth) nearestFirst.push({ auth: environment.auth });
  if (!nearestFirst.length) return { request: req, inheritedVars: [] };
  const outerToInner = [...nearestFirst].reverse();
  const auth = resolveAuth(req.auth, nearestFirst.map(scope => scope.auth));
  const headers = mergeHeaders([...outerToInner.map(scope => scope.headers || []), req.headers || []]);
  const varMap = new Map<string, KV>();
  for (const scope of outerToInner) {
    for (const variable of scope.variables || []) {
      if (!variable.key) continue;
      if (variable.enabled === false) varMap.delete(variable.key);
      else varMap.set(variable.key, variable);
    }
  }
  return {
    request: { ...req, auth, headers },
    inheritedVars: [...varMap.values()]
  };
}

/** Environment and script writes win over inherited variables. Inherited nearest wins among parents. */
export function varsWithInheritance(session: Map<string, string>, inherited: KV[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const variable of inherited) {
    if (variable.enabled === false || !variable.key) continue;
    vars.set(variable.key, variable.value ?? '');
  }
  for (const [key, value] of session) vars.set(key, value);
  return vars;
}

export function resolveAuth(own: AuthConfig | undefined, ancestorsNearestFirst: (AuthConfig | undefined)[]): AuthConfig {
  if (!own || own.type !== 'inherit') return own || { type: 'none' };
  for (const auth of ancestorsNearestFirst) {
    if (!auth || !auth.type || auth.type === 'inherit') continue;
    return auth;
  }
  return { type: 'none' };
}

export function mergeHeaders(layersOuterToInner: KV[][]): KV[] {
  const map = new Map<string, KV>();
  for (const layer of layersOuterToInner) {
    for (const header of layer) {
      if (!header.key) continue;
      const key = header.key.toLowerCase();
      if (header.enabled === false) map.delete(key);
      else map.set(key, { key: header.key, value: header.value ?? '', enabled: true });
    }
  }
  return [...map.values()];
}

function findPath(folder: TLFolder, requestId: string, path: TLFolder[]): boolean {
  for (const child of folder.children) {
    if (isFolder(child)) {
      path.push(child);
      if (findPath(child, requestId, path)) return true;
      path.pop();
    } else if (child.id === requestId) {
      return true;
    }
  }
  return false;
}
