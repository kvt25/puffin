import axios, { AxiosResponse, AxiosError } from 'axios';
import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const hawkLib = require('hawk');
import { TLRequest, AuthConfig, BodyMode, MultipartPart } from './models';
import { VarEngine } from './vars';
import { materializeSecret } from './authSecrets';
import { signAwsSigV4 } from './sigv4';

const MAX_BODY_CHARS = 2_000_000;

export interface SendResult {
  request: { method: string; url: string; headers: Record<string, string>; bodyText?: string };
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    bodyText: string;
    isBinary: false | string;
    timeMs: number;
    sizeBytes: number;
  };
  error?: string;
  timeline: { label: string; ms: number }[];
  tests?: { name: string; pass: boolean; error?: string }[];
  scriptLogs?: string[];
  /** Set after send when a collection has a linked OpenAPI spec. */
  contract?: import('./contract').ContractCheck;
}

export interface TlsSettings {
  strictSSL: boolean;
  insecureHosts: string[];
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  passphrase?: string;
}

export interface SendOptions {
  timeoutMs: number;
  followRedirects: boolean;
  rememberCookies: boolean;
  /** Skip HTTP(S)/SOCKS proxy env vars. Agent runs set this so local calls stay on-box. */
  ignoreProxy?: boolean;
  cookieJar: CookieJar;
  varEngine: VarEngine;
  vars: Map<string, string>;
  signal?: AbortSignal;
  /** Saved request id. OAuth2 tokens are cached under this id. */
  requestId?: string;
  /** SecretStorage (or a stand-in) for OAuth2 token cache and refresh tokens. */
  tokenStore?: KeyValueStore;
  /** Resolves `secret:<id>` auth fields. Environment `{{vars}}` use `vars` instead. */
  secretGet?: (id: string) => Promise<string | undefined>;
  tls?: TlsSettings;
}

export interface KeyValueStore {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
}

// ============================= cookies =============================
export class CookieJar {
  private jar = new Map<string, Map<string, string>>();
  constructor(private kv: KeyValueStore) {}

  async load(): Promise<void> {
    const raw = await this.kv.get('puffin.cookies');
    try {
      const obj = JSON.parse(raw || '{}');
      this.jar = new Map(Object.entries(obj).map(([k, v]) => [k, new Map(Object.entries(v as Record<string, string>))]));
    } catch {
      this.jar = new Map();
    }
  }

  async save(): Promise<void> {
    const obj: Record<string, Record<string, string>> = {};
    for (const [host, m] of this.jar) obj[host] = Object.fromEntries(m);
    await this.kv.store('puffin.cookies', JSON.stringify(obj));
  }

  storeFromResponse(url: string, headers: Record<string, string>): void {
    let host: string;
    try { host = new URL(url).host; } catch { return; }
    const raw = headers['set-cookie'];
    if (!raw) return;
    for (const piece of raw.split(/,(?=\s*[\w.-]+=)/)) {
      const [pair] = piece.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) {
        if (!this.jar.has(host)) this.jar.set(host, new Map());
        this.jar.get(host)!.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  headerFor(url: string): string | undefined {
    let host: string;
    try { host = new URL(url).host; } catch { return undefined; }
    const m = this.jar.get(host);
    if (!m || !m.size) return undefined;
    return Array.from(m.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

// ============================= send =============================
export async function sendRequest(req: TLRequest, opts: SendOptions): Promise<SendResult> {
  const timeline: { label: string; ms: number }[] = [];
  const t0 = Date.now();
  const sub = (label: string, since: number) => timeline.push({ label, ms: Date.now() - since });
  const vars = opts.vars;

  // --- URL ---
  const urlRaw = opts.varEngine.substitute((req.url || '').trim(), vars);
  let urlObj: URL;
  try {
    urlObj = new URL(/^https?:\/\//i.test(urlRaw) ? urlRaw : 'https://' + urlRaw);
  } catch {
    return errorResult(req, `Invalid URL: "${urlRaw}"`, timeline);
  }
  for (const q of opts.varEngine.substituteAll(req.queryParams, vars)) {
    if (q.enabled !== false && q.key) urlObj.searchParams.append(q.key, q.value ?? '');
  }
  let finalUrl = urlObj.toString();

  // --- headers ---
  const headers: Record<string, string> = {};
  for (const h of opts.varEngine.substituteAll(req.headers, vars)) {
    if (h.enabled !== false && h.key) headers[h.key.toLowerCase()] = h.value ?? '';
  }

  // --- body ---
  let bodyText: string | undefined;
  let binaryBody: Buffer | undefined;
  const mode: BodyMode = req.body?.mode || 'none';
  if (mode === 'form') {
    const rows = opts.varEngine.substituteAll(req.body?.form, vars).filter(r => r.enabled !== false && r.key);
    bodyText = new URLSearchParams(rows.map((r): [string, string] => [r.key, r.value ?? ''])).toString();
    headers['content-type'] = headers['content-type'] || 'application/x-www-form-urlencoded';
  } else if (mode === 'multipart') {
    const built = await buildMultipartBody(req.body?.multipart, opts, headers);
    if ('error' in built) return errorResult(req, built.error, timeline);
    binaryBody = built.body;
    headers['content-type'] = built.contentType;
  } else if (mode === 'binary') {
    const p = opts.varEngine.substitute(req.body?.binaryPath || '', vars);
    if (!p) return errorResult(req, 'Binary body selected but no file path set', timeline);
    try {
      binaryBody = await fs.promises.readFile(p);
      const ext = p.split('.').pop()?.toLowerCase() || '';
      const mime: Record<string, string> = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', pdf: 'application/pdf',
        zip: 'application/zip', json: 'application/json', txt: 'text/plain', xml: 'application/xml',
        mp4: 'video/mp4', csv: 'text/csv'
      };
      headers['content-type'] = headers['content-type'] || mime[ext] || 'application/octet-stream';
    } catch (e: any) {
      return errorResult(req, `Cannot read binary file ${p}: ${e.message}`, timeline);
    }
  } else if (mode !== 'none') {
    bodyText = opts.varEngine.substitute(req.body?.text || '', vars);
    const defaults: Partial<Record<BodyMode, string>> = {
      json: 'application/json', xml: 'application/xml', text: 'text/plain', graphql: 'application/json'
    };
    const ct = defaults[mode];
    if (ct && !headers['content-type']) headers['content-type'] = ct;
  }

  // --- auth ---
  const tAuth = Date.now();
  const payload = binaryBody ?? Buffer.from(bodyText ?? '', 'utf8');
  const authResult = await applyAuth(req.auth || { type: 'none' }, finalUrl, req.method, headers, payload, opts, req.id);
  sub('auth', tAuth);
  if (authResult.error) return errorResult(req, `Auth error: ${authResult.error}`, timeline);
  if (authResult.url) finalUrl = authResult.url;

  // --- cookies ---
  if (opts.rememberCookies) {
    const ck = opts.cookieJar.headerFor(finalUrl);
    if (ck) headers['cookie'] = headers['cookie'] ? `${headers['cookie']}; ${ck}` : ck;
  }

  const result: SendResult = {
    request: {
      method: req.method,
      url: finalUrl,
      headers,
      bodyText: binaryBody !== undefined ? `<binary ${binaryBody.length} bytes>` : bodyText
    },
    timeline
  };

  // --- network ---
  const proxy = opts.ignoreProxy ? undefined :
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy;

  const config: any = {
    method: req.method.toLowerCase(),
    url: finalUrl,
    headers,
    timeout: opts.timeoutMs,
    maxRedirects: opts.followRedirects ? 10 : 0,
    beforeRedirect: dropCredentialsOnHostChange,
    validateStatus: () => true,
    maxBodyLength: Infinity,
    responseType: 'arraybuffer',
    transitional: { clarifyTimeoutError: true }
  };
  const transport = buildTransportAgent(finalUrl, opts.tls, req.insecure, proxy);
  if (transport) {
    config.httpAgent = transport;
    config.httpsAgent = transport;
  }
  if (opts.signal) config.signal = opts.signal;

  if (binaryBody !== undefined) config.data = binaryBody;
  else if (bodyText !== undefined) config.data = bodyText;

  const tSend = Date.now();
  try {
    const resp: AxiosResponse<ArrayBuffer> = await axios.request(config);
    sub('network', tSend);
    const respHeaders = flattenAxiosHeaders(resp.headers);
    if (opts.rememberCookies) opts.cookieJar.storeFromResponse(landedUrl(resp) || finalUrl, respHeaders);

    const buf = Buffer.from(resp.data as ArrayBuffer);
    const ct = (respHeaders['content-type'] || '').toLowerCase();
    const isBinary = /octet-stream|image\/|audio\/|video\/|font\/|pdf/.test(ct) ? ct : false;
    let bodyOut: string;
    if (isBinary) bodyOut = `<binary ${buf.length} bytes — ${ct}>`;
    else {
      bodyOut = buf.toString('utf8');
      if (bodyOut.length > MAX_BODY_CHARS) bodyOut = bodyOut.slice(0, MAX_BODY_CHARS) + '\n…[truncated]';
    }

    result.response = {
      status: resp.status,
      statusText: resp.statusText || http.STATUS_CODES[resp.status] || '',
      headers: respHeaders,
      bodyText: bodyOut,
      isBinary,
      timeMs: Date.now() - tSend,
      sizeBytes: buf.length
    };
  } catch (e) {
    sub('network-error', tSend);
    const axErr = e as AxiosError;
    if (axErr.response) {
      const respHeaders = flattenAxiosHeaders(axErr.response.headers);
      const buf = Buffer.from((axErr.response.data as ArrayBuffer) || new ArrayBuffer(0));
      result.response = {
        status: axErr.response.status,
        statusText: axErr.response.statusText || http.STATUS_CODES[axErr.response.status] || '',
        headers: respHeaders,
        bodyText: buf.toString('utf8').slice(0, MAX_BODY_CHARS),
        isBinary: false,
        timeMs: Date.now() - tSend,
        sizeBytes: buf.length
      };
    } else {
      result.error =
        axErr.code === 'ECONNABORTED' ? `Timeout after ${opts.timeoutMs}ms`
        : (axErr.code === 'ERR_CANCELED' || (e as any)?.name === 'CanceledError') ? 'Request aborted'
        : axErr.code ? `${axErr.code}: ${axErr.message}`
        : axErr.message || String(e);
    }
  }
  return result;
}

/** follow-redirects keeps Authorization and Cookie when the next host is a dotted suffix. */
function dropCredentialsOnHostChange(
  options: { hostname?: string; href?: string; headers?: Record<string, unknown> },
  _responseDetails?: unknown,
  requestDetails?: { url?: string }
): void {
  if (!hostChanged(requestDetails?.url, options)) return;
  const headers = options.headers;
  if (!headers) return;
  for (const name of Object.keys(headers)) {
    if (/^(authorization|proxy-authorization|cookie)$/i.test(name)) delete headers[name];
  }
}

function hostChanged(currentUrl: string | undefined, next: { hostname?: string; href?: string }): boolean {
  let current = '';
  try { current = new URL(currentUrl || '').hostname; } catch { return true; }
  let nextHost = (next.hostname || '').replace(/^\[|\]$/g, '');
  if (!nextHost && next.href) {
    try { nextHost = new URL(next.href).hostname; } catch { return true; }
  }
  if (!current || !nextHost) return true;
  return current.toLowerCase() !== nextHost.toLowerCase();
}

function landedUrl(resp: AxiosResponse): string | undefined {
  const request = resp.request as { res?: { responseUrl?: unknown } } | undefined;
  const value = request?.res?.responseUrl;
  return typeof value === 'string' && value ? value : undefined;
}

function agentFor(proxy: string, tls?: https.AgentOptions): any {
  if (/^socks/i.test(proxy)) return new SocksProxyAgent(proxy, tls as any);
  if (/^https:/i.test(proxy)) return new HttpsProxyAgent(proxy, tls as any);
  return new HttpProxyAgent(proxy, tls as any);
}

export function hostMatchesAllowlist(host: string, entry: string): boolean {
  const name = host.toLowerCase();
  const rule = entry.trim().toLowerCase();
  if (!rule) return false;
  if (rule.startsWith('*.')) return name === rule.slice(2) || name.endsWith(rule.slice(1));
  return name === rule;
}

/** True when this HTTPS call should verify the server certificate. */
export function shouldRejectUnauthorized(host: string, tls: TlsSettings | undefined, requestInsecure?: boolean): boolean {
  if (requestInsecure) return false;
  if (!tls) return true;
  if (!tls.strictSSL) return false;
  if ((tls.insecureHosts || []).some(entry => hostMatchesAllowlist(host, entry))) return false;
  return true;
}

export function buildTransportAgent(
  url: string,
  tls: TlsSettings | undefined,
  requestInsecure: boolean | undefined,
  proxy?: string
): https.Agent | undefined {
  let host = '';
  let protocol = '';
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    protocol = parsed.protocol;
  } catch {
    return proxy ? agentFor(proxy) : undefined;
  }
  const httpsCall = protocol === 'https:';
  const rejectUnauthorized = shouldRejectUnauthorized(host, tls, requestInsecure);
  const needsCustom = httpsCall && (
    !rejectUnauthorized || !!tls?.ca || !!tls?.cert || !!tls?.key || !!tls?.passphrase
  );
  if (!proxy && !needsCustom) return undefined;
  const options: https.AgentOptions = {};
  if (httpsCall) {
    options.rejectUnauthorized = rejectUnauthorized;
    if (tls?.ca) options.ca = tls.ca;
    if (tls?.cert) options.cert = tls.cert;
    if (tls?.key) options.key = tls.key;
    if (tls?.passphrase) options.passphrase = tls.passphrase;
  }
  if (proxy) return agentFor(proxy, options);
  return new https.Agent(options);
}

export function loadTlsSettings(input: {
  strictSSL: boolean;
  insecureHosts?: string[];
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  passphrase?: string;
}): TlsSettings {
  const read = (file?: string): Buffer | undefined => {
    const path = (file || '').trim();
    if (!path) return undefined;
    return fs.readFileSync(path);
  };
  return {
    strictSSL: input.strictSSL !== false,
    insecureHosts: (input.insecureHosts || []).map(host => String(host)).filter(Boolean),
    ca: read(input.caFile),
    cert: read(input.certFile),
    key: read(input.keyFile),
    passphrase: input.passphrase || undefined
  };
}

export async function buildMultipartBody(
  parts: MultipartPart[] | undefined,
  opts: SendOptions,
  _headers: Record<string, string>
): Promise<{ body: Buffer; contentType: string } | { error: string }> {
  const boundary = `puffin-${crypto.randomBytes(12).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const part of parts || []) {
    if (part.enabled === false || !part.key) continue;
    const name = opts.varEngine.substitute(part.key, opts.vars);
    const filePath = part.filePath ? opts.varEngine.substitute(part.filePath, opts.vars) : '';
    let data: Buffer;
    let filename = '';
    let contentType = part.contentType ? opts.varEngine.substitute(part.contentType, opts.vars) : '';
    if (filePath) {
      try {
        data = await fs.promises.readFile(filePath);
      } catch (e: any) {
        return { error: `Cannot read multipart file ${filePath}: ${e.message}` };
      }
      filename = filePath.split(/[\\/]/).pop() || 'file';
      if (!contentType) contentType = 'application/octet-stream';
    } else {
      data = Buffer.from(opts.varEngine.substitute(part.value || '', opts.vars), 'utf8');
    }
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeDisposition(name)}"`;
    if (filename) head += `; filename="${escapeDisposition(filename)}"`;
    head += '\r\n';
    if (contentType) head += `Content-Type: ${contentType}\r\n`;
    head += '\r\n';
    chunks.push(Buffer.from(head));
    chunks.push(data);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function escapeDisposition(value: string): string {
  return value.replace(/"/g, '');
}

// ============================= auth =============================
interface AuthApplyResult { error: string | null; url?: string }

async function applyAuth(
  auth: AuthConfig, url: string, method: string,
  headers: Record<string, string>, payload: Buffer,
  opts: SendOptions, requestId?: string
): Promise<AuthApplyResult> {
  const val = async (s: string | undefined) => opts.varEngine.substitute(await materializeSecret(s, opts.secretGet), opts.vars);
  switch (auth.type) {
    case 'none':
      return { error: null };

    case 'basic': {
      headers['authorization'] = 'Basic ' + Buffer.from(`${await val(auth.basic?.username)}:${await val(auth.basic?.password)}`).toString('base64');
      return { error: null };
    }

    case 'bearer': {
      const token = (await val(auth.bearer?.token)).replace(/[\r\n]+/g, '').trim();
      headers['authorization'] = `Bearer ${token}`;
      return { error: null };
    }

    case 'inherit':
      return { error: 'Auth is set to inherit, but no parent auth was resolved' };

    case 'oauth2':
      return { error: await applyOAuth2(auth, headers, opts, requestId, val) };

    case 'awssigv4':
      return applySigV4(auth, url, method, headers, payload, val);

    case 'digest': {
      try {
        const challenge = await fetchWwwAuthenticate(url);
        const c = parseChallengeParams(challenge, 'Digest');
        headers['authorization'] = digestHeader(c, method, new URL(url).pathname + new URL(url).search, await val(auth.digest?.username), await val(auth.digest?.password));
      } catch (e: any) { return { error: e.message }; }
      return { error: null };
    }

    case 'ntlm': {
      try {
        const cfg = auth.ntlm!;
        const domain = await val(cfg.domain);
        const workstation = (await val(cfg.workstation)).toUpperCase();
        const type1 = ntlmType1(domain, workstation);
        const www = await fetchWwwAuthenticate(url, { Authorization: type1 });
        const challengeBuf = parseNtlmChallenge(www);
        headers['authorization'] = ntlmType3(await val(cfg.username), await val(cfg.password), domain, workstation, challengeBuf);
      } catch (e: any) { return { error: e.message }; }
      return { error: null };
    }

    case 'hawk': {
      try {
        const cfg = auth.hawk!;
        const header = hawkLib.client.header(url, method, {
          credentials: {
            id: await val(cfg.authId),
            key: await val(cfg.authKey),
            algorithm: cfg.algorithm === 'sha1' ? 'sha1' : 'sha256'
          },
          ...(cfg.user ? { ext: `user=${await val(cfg.user)}` } : {})
        });
        if (header.field) headers['authorization'] = header.field;
        else return { error: String(header.err?.message || header.err || 'Hawk header generation failed') };
      } catch (e: any) { return { error: e.message }; }
      return { error: null };
    }

    default:
      return { error: `Unsupported auth type: ${(auth as any).type}` };
  }
}

async function applySigV4(
  auth: AuthConfig, url: string, method: string,
  headers: Record<string, string>, payload: Buffer,
  val: (s: string | undefined) => Promise<string>
): Promise<AuthApplyResult> {
  const cfg = auth.awssigv4;
  if (!cfg) return { error: 'AWS SigV4 config is missing' };
  const accessKeyId = await val(cfg.accessKeyId);
  const secretAccessKey = await val(cfg.secretAccessKey);
  const sessionToken = cfg.sessionToken ? await val(cfg.sessionToken) : '';
  const region = await val(cfg.region);
  const service = await val(cfg.service);
  if (!accessKeyId || !secretAccessKey || !region || !service) {
    return { error: 'AWS SigV4 requires an access key, secret, region, and service' };
  }
  try {
    const signed = signAwsSigV4({
      method, url, headers, body: payload,
      accessKeyId, secretAccessKey,
      sessionToken: sessionToken || undefined,
      region, service
    });
    Object.assign(headers, signed.headers);
    return { error: null, url: signed.url };
  } catch (e: any) {
    return { error: e.message || String(e) };
  }
}

async function fetchWwwAuthenticate(url: string, extraHeaders: Record<string, string> = {}): Promise<string> {
  const resp = await axios.request({
    method: 'GET', url, headers: extraHeaders, timeout: 10000,
    maxRedirects: 0, validateStatus: () => true, responseType: 'arraybuffer'
  });
  const h = flattenAxiosHeaders(resp.headers);
  return h['www-authenticate'] || '';
}

interface ChallengeParams { map: Record<string, string>; scheme: string; }

function parseChallengeParams(header: string, scheme: string): ChallengeParams {
  if (!header || !header.toLowerCase().startsWith(scheme.toLowerCase())) {
    throw new Error(`Expected ${scheme} WWW-Authenticate challenge, got: ${(header || '(none)').slice(0, 120)}`);
  }
  const map: Record<string, string> = {};
  const re = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header))) map[m[1].toLowerCase()] = m[2] ?? m[3];
  return { map, scheme };
}

function digestHeader(c: ChallengeParams, method: string, uri: string, username: string, password: string): string {
  const { map } = c;
  if (!map.nonce) throw new Error('Digest challenge missing nonce');
  const realm = map.realm || '';
  const algorithm = (map.algorithm || 'MD5').toUpperCase().replace(/-/g, '');
  const hash = (alg: string, s: string) => crypto.createHash(alg.toLowerCase()).update(s).digest('hex');

  let ha1: string;
  if (algorithm.endsWith('SESS')) {
    const base = hash(algorithm.startsWith('SHA') ? algorithm.replace('SESS', '') : 'md5', `${username}:${realm}:${password}`);
    const cnonce = crypto.randomBytes(8).toString('hex');
    ha1 = hash(algorithm.startsWith('SHA') ? algorithm.replace('SESS', '') : 'md5', `${base}:${map.nonce}:${cnonce}`);
  } else {
    ha1 = hash(algorithm.startsWith('SHA') ? algorithm : 'md5', `${username}:${realm}:${password}`);
  }
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const qop = (map.qop || 'auth').split(',')[0].trim().toLowerCase();
  const ha2 = hash(algorithm.startsWith('SHA') ? algorithm : 'md5', `${method}:${uri}`);
  const algName = map.algorithm || 'MD5';
  const response = qop
    ? hash(algorithm.startsWith('SHA') ? algorithm : 'md5', `${ha1}:${map.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : hash(algorithm.startsWith('SHA') ? algorithm : 'md5', `${ha1}:${map.nonce}:${ha2}`);
  const parts = [
    `username="${username}"`, `realm="${realm}"`, `nonce="${map.nonce}"`, `uri="${uri}"`,
    `algorithm=${algName}`, `response="${response}"`,
    ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
    ...(map.opaque ? [`opaque="${map.opaque}"`] : [])
  ];
  return `Digest ${parts.join(', ')}`;
}

// ---------- NTLM (NTLMv2 with NTLMSSP NEGOTIATE flags) ----------
function ntlmType1(domain: string, workstation: string): string {
  const d = utf16(domain);
  const w = utf16(workstation);
  const msg = Buffer.alloc(32 + d.length + w.length);
  msg.write('NTLMSSP\0', 0, 'binary');
  msg.writeUInt32LE(1, 8);                       // Type 1
  msg.writeUInt32LE(0x00000201, 12);             // NEGOTIATE_UNICODE | NEGOTIATE_NTLM | NEGOTIATE_ALWAYS_SIGN (wait: 0x201)
  msg.writeUInt16LE(d.length, 16);               // Domain length
  msg.writeUInt16LE(d.length, 18);               // Domain max
  msg.writeUInt32LE(32, 20);                     // Domain offset
  msg.writeUInt16LE(w.length, 24);               // Workstation length
  msg.writeUInt16LE(w.length, 26);
  msg.writeUInt32LE(32 + d.length, 28);
  d.copy(msg, 32);
  w.copy(msg, 32 + d.length);
  return 'NTLM ' + msg.toString('base64');
}

function parseNtlmChallenge(wwwAuthenticate: string): Buffer {
  const m = /NTLM\s+([A-Za-z0-9+/=]+)/.exec(wwwAuthenticate || '');
  if (!m) throw new Error('Server did not present an NTLM challenge (WWW-Authenticate: NTLM …)');
  return Buffer.from(m[1], 'base64');
}

function ntlmType3(user: string, password: string, domain: string, workstation: string, challenge: Buffer): string {
  const ntlmHash = md4(utf16(password));
  const identity = utf16(user.toUpperCase() + domain);
  const ntlmV2Hash = hmacMd5(ntlmHash, identity);

  // client blob (NTLMv2)
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64LE(BigInt(Date.now() + 11644473600000) * 10000n);
  const blob = Buffer.concat([
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ts,
    crypto.randomBytes(8),                      // client nonce
    Buffer.alloc(4)                             // unknown / Z(4)
  ]);
  // NOTE: server challenge must be included in the proof input
  const data = Buffer.concat([challenge, blob]);
  const ntProof = hmacMd5(ntlmV2Hash, data);
  const ntResp = Buffer.concat([ntProof, blob]);
  const lmResp = ntProof.subarray(0, 24);       // LMv2-style placeholder; most servers accept when NT present

  const d = utf16(domain.toUpperCase());
  const u = utf16(user);
  const w = utf16(workstation);
  const lmLenOffBase = 32 + 8 * 6;              // 6 len/max/off triplets before payloads start at 80
  const offLm = lmLenOffBase;
  const offNt = offLm + lmResp.length;
  const offDom = offNt + ntResp.length;
  const offUsr = offDom + d.length;
  const offWs = offUsr + u.length;

  const payload = Buffer.concat([lmResp, ntResp, d, u, w]);
  const total = offWs + w.length;
  const msg = Buffer.alloc(total);
  msg.write('NTLMSSP\0', 0, 'binary');
  msg.writeUInt32LE(3, 8);                      // Type 3
  // LM response
  msg.writeUInt16LE(lmResp.length, 12); msg.writeUInt16LE(lmResp.length, 14); msg.writeUInt32LE(offLm, 16);
  // NT response
  msg.writeUInt16LE(ntResp.length, 20); msg.writeUInt16LE(ntResp.length, 22); msg.writeUInt32LE(offNt, 24);
  // Domain
  msg.writeUInt16LE(d.length, 28); msg.writeUInt16LE(d.length, 30); msg.writeUInt32LE(offDom, 32);
  // User
  msg.writeUInt16LE(u.length, 36); msg.writeUInt16LE(u.length, 38); msg.writeUInt32LE(offUsr, 40);
  // Workstation
  msg.writeUInt16LE(w.length, 44); msg.writeUInt16LE(w.length, 46); msg.writeUInt32LE(offWs, 48);
  msg.writeUInt32LE(0x00000201, 60);            // flags mirror Type1
  msg.writeUInt32LE(0, 64);                     // Version (optional, zeros)
  payload.copy(msg, offLm);
  return 'NTLM ' + msg.toString('base64');
}

function utf16(s: string): Buffer { return Buffer.from(s, 'utf16le'); }
function hmacMd5(key: Buffer, data: Buffer): Buffer { return crypto.createHmac('md5', key).update(data).digest(); }

let md4Module: any = null;
try { md4Module = require('crypto-js/md4'); } catch { /* optional */ }
function md4(buf: Buffer): Buffer {
  // Node >= 17 dropped MD4 from OpenSSL default provider. Use legacy alias if available.
  try { return crypto.createHash('md4').update(buf).digest(); } catch { /* fallthrough */ }
  throw new Error(
    'NTLM requires MD4 which your Node/OpenSSL build does not expose. ' +
    'Enable legacy provider (NODE_OPTIONS=--openssl-legacy-provider) or use another auth type.'
  );
}

// ---------- OAuth2 ----------
export interface OAuth2Tokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  raw: any;
}

export function oauth2CacheKey(requestId: string): string {
  return `puffin.oauth2.${requestId}`;
}

export function serializeOAuth2Cache(tokens: OAuth2Tokens): string {
  return JSON.stringify({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt
  });
}

export function parseOAuth2Cache(raw: string | undefined): OAuth2Tokens | undefined {
  if (!raw) return undefined;
  try {
    const obj = JSON.parse(raw);
    if (!obj || !obj.accessToken) return undefined;
    return {
      accessToken: String(obj.accessToken),
      refreshToken: obj.refreshToken ? String(obj.refreshToken) : undefined,
      expiresAt: obj.expiresAt ? Number(obj.expiresAt) : undefined,
      raw: obj
    };
  } catch {
    return undefined;
  }
}

/** Refresh an access token this long before expires_at. */
export const OAUTH2_REFRESH_SKEW_MS = 60_000;

export function oauth2TokenFresh(tokens: OAuth2Tokens | undefined, now = Date.now(), skewMs = OAUTH2_REFRESH_SKEW_MS): boolean {
  if (!tokens?.accessToken) return false;
  if (!tokens.expiresAt) return true;
  return tokens.expiresAt > now + skewMs;
}

async function applyOAuth2(
  auth: AuthConfig,
  headers: Record<string, string>,
  opts: SendOptions,
  requestId: string | undefined,
  v: (s: string | undefined) => Promise<string>
): Promise<string | null> {
  const cfg = auth.oauth2;
  if (!cfg?.accessTokenUrl && !cfg?.refreshTokenUrl) return 'OAuth2 token URL is required';
  const id = opts.requestId || requestId;
  if (!id) return 'OAuth2 requires a saved request';
  const key = oauth2CacheKey(id);
  let tokens = parseOAuth2Cache(await opts.tokenStore?.get(key));
  if (!oauth2TokenFresh(tokens)) {
    try {
      const clientId = await v(cfg?.clientId);
      const clientSecret = (await v(cfg?.clientSecret)) || undefined;
      const scope = (await v(cfg?.scope)) || undefined;
      const audience = (await v(cfg?.audience)) || undefined;
      if (tokens?.refreshToken) {
        const refreshUrl = (await v(cfg?.refreshTokenUrl)) || (await v(cfg?.accessTokenUrl));
        if (!refreshUrl) return 'OAuth2 refresh URL is missing';
        const next = await oauth2Refresh(refreshUrl, tokens.refreshToken, clientId, clientSecret, opts.timeoutMs, scope);
        if (!next.refreshToken) next.refreshToken = tokens.refreshToken;
        tokens = next;
      } else if ((cfg?.grantType || 'client_credentials') === 'client_credentials') {
        tokens = await oauth2ClientCredentials(await v(cfg?.accessTokenUrl), clientId, clientSecret, scope, opts.timeoutMs, audience);
      } else if (cfg?.grantType === 'password') {
        tokens = await oauth2Password(await v(cfg?.accessTokenUrl), clientId, clientSecret, await v(cfg.username), await v(cfg.password), scope, opts.timeoutMs, audience);
      } else {
        return 'No OAuth2 token is cached. Authorization code with PKCE runs in the Puffin editor (Get New Access Token). puffin run cannot open a browser for that grant.';
      }
      if (opts.tokenStore) await opts.tokenStore.store(key, serializeOAuth2Cache(tokens));
    } catch (e: any) {
      return e.message || String(e);
    }
  }
  const access = (tokens?.accessToken || '').replace(/[\r\n]+/g, '').trim();
  if (!access) return 'OAuth2 token response had no access_token';
  headers['authorization'] = `Bearer ${access}`;
  return null;
}

export async function oauth2Refresh(
  refreshUrl: string, refreshToken: string, clientId: string | undefined,
  clientSecret: string | undefined, timeoutMs = 15000, scope?: string
): Promise<OAuth2Tokens> {
  const params = new URLSearchParams();
  params.set('grant_type', 'refresh_token');
  params.set('refresh_token', refreshToken);
  if (clientId) params.set('client_id', clientId);
  if (scope) params.set('scope', scope);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (clientId && clientSecret) headers['Authorization'] = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const resp = await axios.post(refreshUrl, params.toString(), { headers, timeout: timeoutMs, validateStatus: () => true });
  if (resp.status >= 400) {
    throw new Error(`Token endpoint returned ${resp.status}: ${String(typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)).slice(0, 300)}`);
  }
  return tokensFromBody(resp.data);
}

function tokensFromBody(data: any): OAuth2Tokens {
  const obj = typeof data === 'string' ? safeJson(data) : data;
  if (!obj || !obj.access_token) throw new Error('Token response missing access_token');
  return {
    accessToken: String(obj.access_token),
    refreshToken: obj.refresh_token ? String(obj.refresh_token) : undefined,
    expiresAt: obj.expires_in ? Date.now() + Number(obj.expires_in) * 1000 : undefined,
    raw: obj
  };
}

function safeJson(s: string): any {
  try { return JSON.parse(s); } catch { return undefined; }
}

export async function oauth2ClientCredentials(
  tokenUrl: string, clientId: string, clientSecret: string | undefined,
  scope: string | undefined, timeoutMs = 15000, audience?: string
): Promise<OAuth2Tokens> {
  const params = new URLSearchParams();
  params.set('grant_type', 'client_credentials');
  params.set('client_id', clientId);
  if (scope) params.set('scope', scope);
  if (audience) params.set('audience', audience);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (clientSecret) headers['Authorization'] = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const resp = await axios.post(tokenUrl, params.toString(), { headers, timeout: timeoutMs, validateStatus: () => true });
  if (resp.status >= 400) {
    throw new Error(`Token endpoint returned ${resp.status}: ${String(typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)).slice(0, 300)}`);
  }
  return tokensFromBody(resp.data);
}

export async function oauth2Password(
  tokenUrl: string, clientId: string | undefined, clientSecret: string | undefined,
  username: string, password: string, scope: string | undefined, timeoutMs = 15000, audience?: string
): Promise<OAuth2Tokens> {
  const params = new URLSearchParams();
  params.set('grant_type', 'password');
  params.set('username', username);
  params.set('password', password);
  if (clientId) params.set('client_id', clientId);
  if (scope) params.set('scope', scope);
  if (audience) params.set('audience', audience);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (clientId && clientSecret) headers['Authorization'] = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const resp = await axios.post(tokenUrl, params.toString(), { headers, timeout: timeoutMs, validateStatus: () => true });
  if (resp.status >= 400) {
    throw new Error(`Token endpoint returned ${resp.status}: ${String(typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)).slice(0, 300)}`);
  }
  return tokensFromBody(resp.data);
}

let pendingOAuthRedirect: ((url: URL) => void) | undefined;

/** Complete an authorization-code login that redirected to the VS Code URI handler. */
export function submitOAuth2Redirect(raw: string): boolean {
  if (!pendingOAuthRedirect) return false;
  try {
    pendingOAuthRedirect(new URL(raw));
    return true;
  } catch {
    return false;
  }
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function oauth2AuthorizationCode(
  cfg: {
    authorizationUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret?: string;
    scope?: string;
    audience?: string;
    callbackPort?: number;
    /** `vscode` waits on submitOAuth2Redirect. Default is a loopback HTTP server. */
    redirect?: 'loopback' | 'vscode';
    /** Required when redirect is `vscode`. Loopback builds this from callbackPort. */
    redirectUri?: string;
    openUrl?: (url: string) => void | Promise<void>;
    /** Rewrite the loopback redirect (VS Code asExternalUri) before it is sent to the provider. */
    externalizeRedirect?: (localUri: string) => Promise<string>;
  },
  timeoutMs = 120000
): Promise<OAuth2Tokens> {
  const state = crypto.randomBytes(12).toString('hex');
  const { verifier, challenge } = pkcePair();
  const useVscode = cfg.redirect === 'vscode';
  let port = cfg.callbackPort || 0;
  let redirectUri = cfg.redirectUri || '';
  const server = useVscode ? undefined : http.createServer();
  if (useVscode) {
    if (!redirectUri) throw new Error('VS Code redirect URI is required for the authorization code flow');
  } else if (server) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.callbackPort && cfg.callbackPort > 0 ? cfg.callbackPort : 0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : port;
    const local = `http://127.0.0.1:${port}/callback`;
    redirectUri = cfg.externalizeRedirect ? await cfg.externalizeRedirect(local) : local;
  }

  const authzParams = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });
  if (cfg.scope) authzParams.set('scope', cfg.scope);
  if (cfg.audience) authzParams.set('audience', cfg.audience);

  let settled = false;
  let rejectWait: ((err: Error) => void) | undefined;
  const codePromise = new Promise<string>((resolve, reject) => {
    rejectWait = reject;
    const timer = setTimeout(() => finish(new Error('OAuth login timed out')), timeoutMs);
    const finish = (err?: Error, code?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingOAuthRedirect = undefined;
      if (server) server.close();
      if (err || !code) reject(err || new Error('No code in OAuth callback'));
      else resolve(code);
    };
    const onUrl = (u: URL) => {
      if (u.searchParams.get('state') !== state) return;
      const error = u.searchParams.get('error');
      if (error) {
        finish(new Error(`Provider returned: ${error} ${u.searchParams.get('error_description') || ''}`.trim()));
        return;
      }
      const code = u.searchParams.get('code');
      if (!code) finish(new Error('No code in OAuth callback'));
      else finish(undefined, code);
    };
    pendingOAuthRedirect = onUrl;
    if (server) {
      server.on('request', (req, res) => {
        const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (u.searchParams.get('state') !== state) {
          res.end('<h2>Puffin</h2><p>state mismatch — ignoring.</p>');
          return;
        }
        if (u.searchParams.get('error')) {
          res.end(`<h2>Puffin</h2><p>Authorization failed: ${escapeHtml(u.searchParams.get('error') || '')}</p>`);
        } else {
          res.end('<h2>Puffin</h2><p>Login complete. You can close this tab and return to VS Code.</p>');
        }
        onUrl(u);
      });
    }
  });

  const authorizeUrl = cfg.authorizationUrl + (cfg.authorizationUrl.includes('?') ? '&' : '?') + authzParams.toString();
  try {
    if (cfg.openUrl) await cfg.openUrl(authorizeUrl);
    else openBrowser(authorizeUrl);
  } catch (err) {
    if (!settled && rejectWait) rejectWait(err instanceof Error ? err : new Error(String(err)));
  }

  let code: string;
  try {
    code = await codePromise;
  } catch (err) {
    if (server) server.close();
    pendingOAuthRedirect = undefined;
    throw err;
  }

  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: cfg.clientId,
    code_verifier: verifier
  });
  if (cfg.audience) params.set('audience', cfg.audience);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (cfg.clientSecret) headers['Authorization'] = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
  const resp = await axios.post(cfg.tokenUrl, params.toString(), { headers, timeout: 15000, validateStatus: () => true });
  if (resp.status >= 400) {
    throw new Error(`Token endpoint returned ${resp.status}: ${String(typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data)).slice(0, 300)}`);
  }
  return tokensFromBody(resp.data);
}

function openBrowser(url: string): void {
  const open = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  require('child_process').exec(`${open} "${url.replace(/"/g, '\\"')}"`);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- misc ----------
export function flattenAxiosHeaders(h: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h || {})) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function errorResult(req: TLRequest, message: string, timeline: { label: string; ms: number }[]): SendResult {
  return {
    request: { method: req.method, url: req.url, headers: {} },
    error: message,
    timeline
  };
}
