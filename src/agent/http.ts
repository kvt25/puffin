// Hardened HTTP options for an agent-reviewed run.
// The snapshot is sent once: no redirects, no retries, no proxy, no cookie jar.

import type { CookieJar, SendOptions } from '../sender';
import type { VarEngine } from '../vars';

export function agentSendOptions(opts: {
  timeoutMs: number;
  cookieJar: CookieJar;
  varEngine: VarEngine;
  vars: Map<string, string>;
  signal?: AbortSignal;
}): SendOptions {
  return {
    timeoutMs: opts.timeoutMs,
    followRedirects: false,
    rememberCookies: false,
    ignoreProxy: true,
    cookieJar: opts.cookieJar,
    varEngine: opts.varEngine,
    vars: opts.vars,
    signal: opts.signal
  };
}
