// Thunder Pro — sender shared helpers (vscode-free).
// Small VarEngine-based resolvers reused by WS/SSE/gRPC senders.
// (HTTP keeps its own inline resolution in sender.ts to avoid regressions.)

import { TLRequest } from '../models';
import { VarEngine } from '../vars';

export function resolveUrl(req: TLRequest, engine: VarEngine, vars: Map<string, string>): string {
  let raw = engine.substitute(req.url, vars).trim();
  try {
    const u = new URL(/^(\w+:)?\/\//.test(raw) ? raw : `http://${raw}`);
    for (const q of engine.substituteAll(req.queryParams, vars)) {
      if (q.enabled !== false && q.key) u.searchParams.append(q.key, q.value ?? '');
    }
    // Preserve original scheme when the user omitted it
    return u.toString();
  } catch {
    return raw;
  }
}

export function resolveHeaders(
  req: TLRequest,
  engine: VarEngine,
  vars: Map<string, string>,
  lowerKeys = true
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of engine.substituteAll(req.headers, vars)) {
    if (h.enabled !== false && h.key) out[lowerKeys ? h.key.toLowerCase() : h.key] = h.value ?? '';
  }
  return out;
}

export function resolveBasicAuthHeader(
  req: TLRequest,
  engine: VarEngine,
  vars: Map<string, string>
): string | undefined {
  const auth = req.auth;
  if (!auth || auth.type === 'none') return undefined;
  if (auth.type === 'basic' && auth.basic) {
    const u = engine.substitute(auth.basic.username, vars);
    const p = engine.substitute(auth.basic.password, vars);
    return `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
  }
  if (auth.type === 'bearer' && auth.bearer) {
    return `Bearer ${engine.substitute(auth.bearer.token, vars)}`;
  }
  return undefined;
}

export function timelineNow(t0: number): number {
  return Date.now() - t0;
}
