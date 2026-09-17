import { TLRequest, TLFolder, TLCollection, TLEnvironment, KV, EnvironmentKV, genId, now, HttpMethod, AuthConfig, RequestBody } from './models';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PostmanCollection = require('postman-collection').Collection;

export interface ImportSummary {
  collections: number;
  folders: number;
  requests: number;
  environments: number;
  notes: string[];
}

/**
 * Import Postman Collection v2.0/v2.1 JSON (+ optional environment files).
 * Returns fully-formed TLCollection[] and TLEnvironment[] ready to insert into the store.
 */
export function importPostman(collectionJsons: string[], environmentJsons: string[]): {
  collections: TLCollection[]; environments: TLEnvironment[]; summary: ImportSummary;
} {
  const summary: ImportSummary = { collections: 0, folders: 0, requests: 0, environments: 0, notes: [] };
  const collections: TLCollection[] = [];
  const environments: TLEnvironment[] = [];

  for (const raw of collectionJsons) {
    try {
      const sdk = new PostmanCollection(JSON.parse(raw));
      const col: TLCollection = {
        id: genId(),
        name: String(sdk.name || 'Imported collection'),
        root: { id: genId(), kind: 'folder', name: '__root__', children: [] },
        envIds: [],
        createdAt: now(), updatedAt: now()
      };
      walkItems(sdk.items, col.root.children, summary);
      // collection-level variables -> linked environment
      const colVars = (sdk.variables && sdk.variables.count && sdk.variables.count())
        ? sdk.variables.all().map((v: any) => ({
            key: String(v.key ?? ''), value: String(v.value ?? ''),
            enabled: v.disabled !== true
          } as EnvironmentKV))
        : [];
      if (colVars.length) {
        const env: TLEnvironment = {
          id: genId(), name: `${col.name} · variables`,
          variables: colVars, secretVariables: [],
          createdAt: now(), updatedAt: now()
        };
        environments.push(env);
        col.envIds.push(env.id);
        summary.environments++;
      }
      // collection-level auth -> apply to every request without its own auth
      const colAuth = mapPostmanAuth(sdk.auth);
      if (colAuth && colAuth.type !== 'none') {
        eachRequest(col.root, r => { if (!r.auth || r.auth.type === 'none') r.auth = cloneJson(colAuth); });
        summary.notes.push(`Applied collection-level "${colAuth.type}" auth to requests without their own.`);
      }
      collections.push(col);
      summary.collections++;
    } catch (e: any) {
      summary.notes.push(`Collection failed to import: ${e.message}`);
    }
  }

  for (const raw of environmentJsons) {
    try {
      const parsed = JSON.parse(raw);
      // both v2.1 ({environment:{...}}) and flat formats accepted
      const envData = parsed.environment || parsed;
      const values: any[] = Array.isArray(envData.values) ? envData.values : [];
      const env: TLEnvironment = {
        id: genId(),
        name: String(envData.name || 'Imported environment'),
        variables: values.map(v => ({
          key: String(v.key ?? ''), value: String(v.value ?? ''),
          enabled: v.enabled !== false,
          isSecret: /^(secret|password|token|key)$/i.test(String(v.key))
        } as EnvironmentKV)),
        secretVariables: [],
        createdAt: now(), updatedAt: now()
      };
      environments.push(env);
      summary.environments++;
    } catch (e: any) {
      summary.notes.push(`Environment failed to import: ${e.message}`);
    }
  }

  return { collections, environments, summary };
}

function walkItems(items: any, out: Node2[], summary: ImportSummary): void {
  items.each((item: any) => {
    if (item.items) { // folder
      const f: TLFolder = { id: genId(), kind: 'folder', name: String(item.name || 'folder'), children: [] };
      walkItems(item.items, f.children, summary);
      out.push(f);
      summary.folders++;
    } else {
      const req = mapRequest(item);
      if (req) { out.push(req); summary.requests++; }
    }
  });
}

type Node2 = TLFolder | TLRequest;

function mapRequest(item: any): TLRequest | undefined {
  let method: string = 'GET';
  let urlStr = '';
  const headers: KV[] = [];
  let queryParams: KV[] | undefined;
  let body: RequestBody | undefined;
  let auth: AuthConfig = { type: 'none' };

  if (item.request) {
    const r = item.request;
    method = String(r.method || (r.method === undefined && typeof r === 'object' && r.url ? 'GET' : 'GET')).toUpperCase();
    try { urlStr = r.url && r.url.toString ? r.url.toString() : String(r.url || ''); } catch { urlStr = String(r.url || ''); }

    if (r.header && r.header.count) {
      r.header.all().forEach((h: any) => {
        headers.push({ key: String(h.key ?? ''), value: String(h.value ?? ''), enabled: h.disabled !== true });
      });
    }
    if (r.url && r.url.query && r.url.query.count) {
      queryParams = r.url.query.all().map((q: any) => ({
        key: String(q.key ?? ''), value: String(q.value ?? ''), enabled: q.disabled !== true
      }));
    }
    if (typeof r.url === 'object' && !(r.url.query)) {
      const q = (r.url && (r.url as any).query) || [];
      if (Array.isArray(q) && q.length) {
        queryParams = q.map((qq: any) => ({ key: String(qq.key ?? ''), value: String(qq.value ?? ''), enabled: qq.disabled !== true }));
      }
    }

    const b = r.body;
    if (b) {
      const mode = String(b.mode || '').toLowerCase();
      if (mode === 'raw') {
        const lang = (b.options && b.options.raw && b.options.raw.language) || '';
        body = { mode: lang === 'json' ? 'json' : lang === 'xml' ? 'xml' : 'text', text: String(b.raw || '') };
      } else if (mode === 'urlencoded') {
        const rows: KV[] = [];
        (b.urlencoded && b.urlencoded.all ? b.urlencoded.all() : []).forEach((row: any) =>
          rows.push({ key: String(row.key ?? ''), value: String(row.value ?? ''), enabled: row.disabled !== true }));
        body = { mode: 'form', form: rows };
      } else if (mode === 'graphql') {
        body = { mode: 'graphql', text: b.graphql ? JSON.stringify(b.graphql, null, 2) : '' };
      } else if (mode === 'file') {
        const src = b.file && b.file.src ? String(b.file.src) : '';
        body = { mode: 'binary', binaryPath: src };
      }
    }

    if (r.auth) auth = mapPostmanAuth(r.auth) || auth;
  } else {
    return undefined;
  }

  const scripts: { preRequest?: any[]; test?: any[] } = {};
  if (item.events && item.events.count) {
    item.events.all().forEach((ev: any) => {
      const exec = ev.script && ev.script.exec ? ev.script.exec : null;
      if (!exec) return;
      const code = Array.isArray(exec) ? exec.join('\n') : String(exec);
      const listen = String(ev.listen || '');
      if (listen === 'prerequest') {
        scripts.preRequest = [...(scripts.preRequest || []), { code }];
      } else if (listen === 'test') {
        scripts.test = [...(scripts.test || []), { code }];
      }
    });
  }

  return {
    id: genId(), name: String(item.name || 'request'), method: normalizeMethod(method),
    url: urlStr, headers,
    ...(queryParams && queryParams.length ? { queryParams } : {}),
    ...(body ? { body } : {}),
    ...(auth.type !== 'none' ? { auth } : {}),
    ...(scripts.preRequest || scripts.test ? { scripts } : {}),
    createdAt: now(), updatedAt: now()
  };
}

function normalizeMethod(m: string): HttpMethod {
  const known: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'];
  const up = m.toUpperCase();
  return known.includes(up as HttpMethod) ? up as HttpMethod : 'GET';
}

function mapPostmanAuth(a: any): AuthConfig | undefined {
  if (!a || !a.type) return undefined;
  const t = String(a.type);
  const get = (kind: string, key: string): string => {
    try {
      const v = a[kind] && a[kind].get ? a[kind].get(key) : undefined;
      return v === undefined || v === null ? '' : String(v.value !== undefined ? v.value : v);
    } catch { return ''; }
  };
  switch (t) {
    case 'basic':
      return { type: 'basic', basic: { username: get('basic', 'username'), password: get('basic', 'password') } };
    case 'bearer':
      return { type: 'bearer', bearer: { token: get('bearer', 'token') } };
    case 'digest': {
      const username = get('digest', 'username');
      const password = get('digest', 'password');
      if (!username) return undefined;
      return { type: 'digest', digest: { username, password } };
    }
    case 'ntlm': {
      const username = get('ntlm', 'username');
      const password = get('ntlm', 'password');
      if (!username) return undefined;
      return { type: 'ntlm', ntlm: { username, password, domain: get('ntlm', 'domain') } };
    }
    case 'hawk':
      return {
        type: 'hawk',
        hawk: {
          authId: get('hawk', 'authId'), authKey: get('hawk', 'authKey'),
          algorithm: (String(get('hawk', 'algorithm')).includes('sha1') ? 'sha1' : 'sha256') as 'sha256' | 'sha1',
          user: get('hawk', 'user')
        }
      };
    case 'oauth2': {
      const grantRaw = get('oauth2', 'grant_type') || 'client_credentials';
      const grantType =
        grantRaw.includes('authorization_code') ? 'authorization_code' :
        grantRaw.includes('password') ? 'password' : 'client_credentials';
      return {
        type: 'oauth2',
        oauth2: {
          grantType: grantType as any,
          accessTokenUrl: get('oauth2', 'accessTokenUrl') || get('oauth2', 'access_token_url'),
          authorizationUrl: get('oauth2', 'authUrl') || get('oauth2', 'authorization_url'),
          clientId: get('oauth2', 'clientId') || get('oauth2', 'client_id'),
          clientSecret: get('oauth2', 'clientSecret') || get('oauth2', 'client_secret'),
          scope: get('oauth2', 'scope'),
          username: get('oauth2', 'username'),
          password: get('oauth2', 'password')
        }
      };
    }
    default:
      return undefined; // apikey/aws etc. left unmapped intentionally
  }
}

function eachRequest(f: TLFolder, fn: (r: TLRequest) => void): void {
  for (const ch of f.children) {
    if ((ch as TLFolder).children) eachRequest(ch as TLFolder, fn);
    else fn(ch as TLRequest);
  }
}

function cloneJson<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }

// =================== EXPORT ===================
export function exportToPostmanV21(col: TLCollection, allEnvironments: TLEnvironment[]): string {
  const items = folderToPostman(col.root);
  const doc: any = {
    info: {
      _postman_id: col.id,
      name: col.name,
      description: col.description || '',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    item: items
  };
  const linkedEnvs = allEnvironments.filter(e => col.envIds.includes(e.id));
  if (linkedEnvs.length) {
    doc.variable = linkedEnvs.flatMap(e => e.variables.map(v => ({
      key: v.key, value: v.value, enabled: v.enabled !== false, type: v.isSecret ? 'secret' : 'default'
    })));
  }
  return JSON.stringify(doc, null, 2);
}

function folderToPostman(f: TLFolder): any[] {
  return f.children.map(ch => {
    if ((ch as TLFolder).children) {
      return { name: ch.name, item: folderToPostman(ch as TLFolder) };
    }
    const r = ch as TLRequest;
    const url: any = { raw: r.url };
    try {
      const u = new URL(r.url);
      url.protocol = u.protocol.replace(':', '');
      url.host = u.hostname.split('.');
      url.path = u.pathname.split('/').filter(Boolean);
      if (u.search) url.query = Array.from(u.searchParams.entries()).map(([k, v]) => ({ key: k, value: v }));
    } catch { /* keep raw only */ }

    const req: any = {
      name: r.name,
      request: {
        method: r.method,
        header: r.headers.map(h => ({ key: h.key, value: h.value, disabled: h.enabled === false })),
        url
      }
    };
    if (r.body) {
      if (r.body.mode === 'form') {
        req.request.body = {
          mode: 'urlencoded',
          urlencoded: (r.body.form || []).map(kv => ({ key: kv.key, value: kv.value, disabled: kv.enabled === false }))
        };
      } else if (r.body.mode === 'binary') {
        req.request.body = { mode: 'file', file: { src: r.body.binaryPath || '' } };
      } else if (r.body.mode === 'graphql') {
        try { req.request.body = { mode: 'graphql', graphql: JSON.parse(r.body.text || '{}') }; }
        catch { req.request.body = { mode: 'raw', raw: r.body.text || '', options: { raw: { language: 'json' } } }; }
      } else if (r.body.mode !== 'none') {
        const lang = r.body.mode === 'json' ? 'json' : r.body.mode === 'xml' ? 'xml' : 'text';
        req.request.body = { mode: 'raw', raw: r.body.text || '', options: { raw: { language: lang } } };
      }
    }
    if (r.scripts?.preRequest?.length || r.scripts?.test?.length) {
      req.event = [];
      if (r.scripts.preRequest?.length) req.event.push({ listen: 'prerequest', script: { type: 'text/javascript', exec: r.scripts.preRequest.map(s => s.code.split('\n')).flat() } });
      if (r.scripts.test?.length) req.event.push({ listen: 'test', script: { type: 'text/javascript', exec: r.scripts.test.map(s => s.code.split('\n')).flat() } });
    }
    return req;
  });
}
