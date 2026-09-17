// Parse a shell-style cURL command into a TLRequest-shaped object.
// Supports -X/--request, -H/--header, -d/--data/-d@file/--data-urlencode,
// --data-raw, -F/--form, -u/--user, -b/--cookie, -e/--referer, -A/--user-agent,
// --compressed, -k, -L and URL argument. Single/double quotes handled.

import * as fs from 'fs';
import { HttpMethod, KV, RequestBody, AuthConfig } from './models';

export function parseCurl(cmd: string): {
  method: HttpMethod; url: string; headers: KV[]; body: RequestBody; auth: AuthConfig;
} {
  const toks = tokenize(cmd);
  let method: HttpMethod | undefined;
  const headers: KV[] = [];
  const formParts: KV[] = [];
  const dataParts: string[] = [];
  let url = '';
  let user: string | undefined;
  let authTypeSet = false;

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
          let fileRef = false;
          if (val.startsWith('@')) { fileRef = true; val = val.slice(1); }
          formParts.push({ key: k, value: val, enabled: true });
        }
      }
      if (!method) method = 'POST';
      continue;
    }
    if (t === '-u' || t === '--user') { user = next(); authTypeSet = true; continue; }
    if (t === '-A' || t === '--user-agent') { headers.push({ key: 'User-Agent', value: next() || '', enabled: true }); continue; }
    if (t === '-e' || t === '--referer') { headers.push({ key: 'Referer', value: next() || '', enabled: true }); continue; }
    if (t === '-b' || t === '--cookie') { headers.push({ key: 'Cookie', value: next() || '', enabled: true }); continue; }
    if (t === '-L' || t === '--location') { continue; }
    if (t === '-k' || t === '--insecure') { continue; }
    if (t === '--compressed') { continue; }
    if (t.startsWith('http://') || t.startsWith('https://')) { url = t; continue; }
    // tolerate scheme-less URLs
    if (/^[\w.-]+(\/|$)/.test(t) && !url && !t.startsWith('-')) { url = 'https://' + t; continue; }
  }

  if (!url) throw new Error('No URL found in the cURL command');
  if (!method) method = dataParts.length || formParts.length ? 'POST' : 'GET';

  let body: RequestBody = { mode: 'none' };
  if (formParts.length) {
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
  return { method, url, headers, body, auth };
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
