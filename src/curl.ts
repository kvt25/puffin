// Parse a shell-style cURL command into a TLRequest-shaped object.
// Supports -X/--request, -H/--header, -d/--data/-d@file/--data-urlencode,
// --data-raw, -F/--form, -u/--user, -b/--cookie, -e/--referer, -A/--user-agent,
// --compressed, -k, -L and URL argument. Single/double quotes handled.

import * as fs from 'fs';
import { HttpMethod, KV, RequestBody, AuthConfig, BodyMode, TLRequest, MultipartPart } from './models';

export function parseCurl(cmd: string): {
  method: HttpMethod; url: string; headers: KV[]; body: RequestBody; auth: AuthConfig;
  insecure?: boolean;
} {
  const toks = tokenize(cmd);
  let method: HttpMethod | undefined;
  const headers: KV[] = [];
  const formParts: KV[] = [];
  const multipartParts: MultipartPart[] = [];
  const dataParts: string[] = [];
  let url = '';
  let user: string | undefined;
  let insecure = false;

  const isDataFlag = (f: string) =>
    f === '-d' || f === '--data' || f === '--data-raw' || f === '--data-ascii' ||
    f === '--data-binary' || f === '--data-urlencode';

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = () => toks[++i];
    if (!t || t === 'curl') continue;
    if (t === '-X' || t === '--request') { method = next() as HttpMethod; continue; }
    if (t === '-H' || t === 'header') { pushHeader(headers, next()); continue; }
    if (isDataFlag(t)) {
      let v = next();
      if (v === undefined) break;
      if ((t === '-d' || t === '--data') && v.startsWith('@')) {
        try {
          dataParts.push(fs.readFileSync(v.slice(1), 'utf8'));
        } catch {
          dataParts.push('');
        }
      } else {
        dataParts.push(v);
        // infer POST-like method when no explicit -X given
      }
      if (!method) method = 'POST';
      continue;
    }
    if (t === '-F' || t === '--form') {
      const v = next();
      if (v) {
        const eq = v.indexOf('=');
        if (eq > 0) {
          const k = v.slice(0, eq);
          let val = v.slice(eq + 1);
          if (val.startsWith('@')) multipartParts.push({ key: k, filePath: val.slice(1), enabled: true });
          else multipartParts.push({ key: k, value: val, enabled: true });
        }
      }
      if (!method) method = 'POST';
      continue;
    }
    if (t === '-u' || t === '--user') { user = next(); continue; }
    if (t === '-A' || t === '--user-agent') { headers.push({ key: 'User-Agent', value: next() || '', enabled: true }); continue; }
    if (t === '-e' || t === '--referer') { headers.push({ key: 'Referer', value: next() || '', enabled: true }); continue; }
    if (t === '-b' || t === '--cookie') { headers.push({ key: 'Cookie', value: next() || '', enabled: true }); continue; }
    if (t === '-L' || t === '--location') { continue; }
    if (t === '-k' || t === '--insecure') { insecure = true; continue; }
    if (t === '--compressed') { continue; }
    if (t.startsWith('http://') || t.startsWith('https://')) { url = t; continue; }
    // tolerate scheme-less URLs
    if (/^[\w.-]+(\/|$)/.test(t) && !url && !t.startsWith('-')) { url = 'https://' + t; continue; }
  }

  if (!url) throw new Error('No URL found in the cURL command');
  if (!method) method = dataParts.length || formParts.length || multipartParts.length ? 'POST' : 'GET';

  let body: RequestBody = { mode: 'none' };
  if (multipartParts.length) {
    body = { mode: 'multipart', multipart: multipartParts };
  } else if (formParts.length) {
    body = { mode: 'form', form: formParts };
  } else if (dataParts.length) {
    const text = dataParts.join('&');
    body = { mode: guessBodyMode(text), text };
  }

  const auth: AuthConfig = { type: 'none' };
  if (user !== undefined) {
    const idx = user.indexOf(':');
    const uname = idx >= 0 ? user.slice(0, idx) : user;
    const pass = idx >= 0 ? user.slice(idx + 1) : '';
    auth.type = 'basic'; auth.basic = { username: uname, password: pass };
  }
  return { method, url, headers, body, auth, ...(insecure ? { insecure: true } : {}) };
}

function pushHeader(list: KV[], raw?: string): void {
  if (!raw) return;
  const idx = raw.indexOf(':');
  if (idx > 0) list.push({ key: raw.slice(0, idx).trim(), value: raw.slice(idx + 1).trim(), enabled: true });
}

function guessBodyMode(text: string): 'json' | 'text' {
  const s = text.trim();
  if (!s) return 'text';
  return s.startsWith('{') || s.startsWith('[') ? 'json' : 'text';
}

/** Minimal shell tokenizer handling quotes and escapes. */
function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let hasCur = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        const n = cmd[i + 1];
        if (n === '"' || n === '\\' || n === '$' || n === '`') { cur += n; i++; }
        else cur += ch;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasCur = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasCur = true;
    } else if (/\s/.test(ch)) {
      if (hasCur) { out.push(cur); cur = ''; hasCur = false; }
    } else if (ch === '\\') {
      const n = cmd[i + 1];
      if (n !== undefined) { cur += n; i++; hasCur = true; }
    } else if (ch === '$') {
      // drop unquoted $VAR references (best effort)
      const m = /^(\$\{)?[A-Za-z_]\w*\}?/.exec(cmd.slice(i));
      if (m) { i += m[0].length - 1; hasCur = true; }
    } else {
      cur += ch;
      hasCur = true;
    }
  }
  if (hasCur) out.push(cur);
  return out;
}

// ---------------- export: request -> cURL ----------------

const DEFAULT_CONTENT_TYPES: Partial<Record<BodyMode, string>> = {
  json: 'application/json', xml: 'application/xml', text: 'text/plain', graphql: 'application/json',
  form: 'application/x-www-form-urlencoded', binary: 'application/octet-stream'
};

/** POSIX shell quoting: bare when every char is safe, otherwise single-quoted. */
export function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface CurlExport {
  command: string;
  /** Parts of the request that could not be expressed in the command. */
  warnings: string[];
}

/**
 * Build a paste-safe cURL command mirroring what the sender would transmit.
 * `sub` resolves {{vars}}; the default keeps templates as written.
 */
export function requestToCurl(req: TLRequest, sub: (s: string) => string = s => s): CurlExport {
  const warnings: string[] = [];
  const enabled = (rows?: KV[]) => (rows || [])
    .filter(r => r.enabled !== false && r.key)
    .map(r => ({ key: sub(r.key), value: sub(r.value ?? '') }));

  let url = sub((req.url || '').trim());
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  try {
    const u = new URL(url);
    for (const q of enabled(req.queryParams)) u.searchParams.append(q.key, q.value);
    url = u.toString();
  } catch {
    if (enabled(req.queryParams).length) warnings.push('URL is invalid, so query params were not appended.');
  }

  const headers = new Map<string, { key: string; value: string }>();
  const setHeader = (key: string, value: string) => headers.set(key.toLowerCase(), { key, value });
  for (const h of enabled(req.headers)) setHeader(h.key, h.value);

  const mode: BodyMode = req.body?.mode || 'none';
  let data: string[] = [];
  if (mode === 'form') {
    const encoded = new URLSearchParams(enabled(req.body?.form).map((r): [string, string] => [r.key, r.value])).toString();
    if (encoded) data = ['--data-raw', shellQuote(encoded)];
  } else if (mode === 'multipart') {
    const flags: string[] = [];
    for (const part of req.body?.multipart || []) {
      if (part.enabled === false || !part.key) continue;
      const key = sub(part.key);
      if (part.filePath) flags.push('-F', shellQuote(`${key}=@${sub(part.filePath)}`));
      else flags.push('-F', shellQuote(`${key}=${sub(part.value || '')}`));
    }
    data = flags;
  } else if (mode === 'binary') {
    const p = sub(req.body?.binaryPath || '');
    if (p) data = ['--data-binary', shellQuote('@' + p)];
    else warnings.push('Binary body has no file selected.');
  } else if (mode !== 'none') {
    const text = sub(req.body?.text || '');
    if (text) data = ['--data-raw', shellQuote(text)];
  }
  const ct = DEFAULT_CONTENT_TYPES[mode];
  if (data.length && ct && !headers.has('content-type')) setHeader('Content-Type', ct);

  const authFlags: string[] = [];
  const auth = req.auth || { type: 'none' };
  const userPass = (u?: string, p?: string) => shellQuote(`${sub(u || '')}:${sub(p || '')}`);
  switch (auth.type) {
    case 'basic':
      headers.delete('authorization');
      authFlags.push('-u', userPass(auth.basic?.username, auth.basic?.password));
      break;
    case 'bearer':
      setHeader('Authorization', `Bearer ${sub(auth.bearer?.token || '').replace(/[\r\n]+/g, '').trim()}`);
      break;
    case 'digest':
      headers.delete('authorization');
      authFlags.push('--digest', '-u', userPass(auth.digest?.username, auth.digest?.password));
      break;
    case 'ntlm': {
      headers.delete('authorization');
      const n = auth.ntlm;
      const user = n?.domain ? `${n.domain}\\${n.username || ''}` : n?.username;
      authFlags.push('--ntlm', '-u', userPass(user, n?.password));
      break;
    }
    case 'oauth2':
    case 'hawk':
    case 'awssigv4':
      warnings.push(`${auth.type === 'oauth2' ? 'OAuth2' : auth.type === 'awssigv4' ? 'AWS SigV4' : 'Hawk'} auth is computed per request and is not included.`);
      break;
  }

  const method = (req.method || 'GET').toUpperCase();
  const first = ['curl'];
  if (req.insecure) first.push('-k');
  if (method === 'HEAD') first.push('--head');
  else if (!(method === 'GET' && !data.length) && !(method === 'POST' && data.length)) first.push('-X', shellQuote(method));
  first.push(shellQuote(url));

  const lines = [first.join(' ')];
  for (const { key, value } of headers.values()) {
    // curl drops "Key:" headers; "Key;" sends the header with an empty value.
    lines.push(`-H ${shellQuote(value ? `${key}: ${value}` : `${key};`)}`);
  }
  if (authFlags.length) lines.push(authFlags.join(' '));
  if (data.length) lines.push(data.join(' '));
  return { command: lines.join(' \\\n  '), warnings };
}
