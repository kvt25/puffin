import { AuthConfig, TLRequest, TLFolder, TLCollection, TLEnvironment, KV } from './models';

// Postman Collection v2.1 export. Import from Postman is not a Puffin entry point.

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
  const variables = [
    ...(col.variables || []).map(v => ({ key: v.key, value: v.value, enabled: v.enabled !== false, type: 'default' })),
    ...linkedEnvs.flatMap(e => e.variables.map(v => ({
      key: v.key, value: v.value, enabled: v.enabled !== false, type: v.isSecret ? 'secret' : 'default'
    })))
  ];
  if (variables.length) doc.variable = variables;
  const auth = authToPostman(col.auth);
  if (auth) doc.auth = auth;
  if (col.headers?.length) doc.header = headersToPostman(col.headers);
  return JSON.stringify(doc, null, 2);
}

function folderToPostman(f: TLFolder): any[] {
  return f.children.map(ch => {
    if ((ch as TLFolder).children) {
      const folder = ch as TLFolder;
      const item: any = { name: folder.name, item: folderToPostman(folder) };
      const auth = authToPostman(folder.auth);
      if (auth) item.auth = auth;
      if (folder.headers?.length) item.header = headersToPostman(folder.headers);
      if (folder.variables?.length) {
        item.variable = folder.variables.map(v => ({ key: v.key, value: v.value, enabled: v.enabled !== false }));
      }
      return item;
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
      } else if (r.body.mode === 'multipart') {
        req.request.body = {
          mode: 'formdata',
          formdata: (r.body.multipart || []).map(part => part.filePath
            ? { key: part.key, type: 'file', src: part.filePath, disabled: part.enabled === false }
            : { key: part.key, type: 'text', value: part.value ?? '', disabled: part.enabled === false })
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
    const auth = authToPostman(r.auth);
    if (auth) req.request.auth = auth;
    return req;
  });
}

function headersToPostman(headers: KV[]): any[] {
  return headers.map(h => ({ key: h.key, value: h.value, disabled: h.enabled === false }));
}

function authToPostman(auth?: AuthConfig): any | undefined {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return undefined;
  if (auth.type === 'bearer') {
    return { type: 'bearer', bearer: [{ key: 'token', value: auth.bearer?.token || '', type: 'string' }] };
  }
  if (auth.type === 'basic') {
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: auth.basic?.username || '', type: 'string' },
        { key: 'password', value: auth.basic?.password || '', type: 'string' }
      ]
    };
  }
  if (auth.type === 'oauth2' && auth.oauth2) {
    const o = auth.oauth2;
    return {
      type: 'oauth2',
      oauth2: [
        { key: 'grant_type', value: o.grantType, type: 'string' },
        { key: 'accessTokenUrl', value: o.accessTokenUrl, type: 'string' },
        { key: 'refreshTokenUrl', value: o.refreshTokenUrl || '', type: 'string' },
        { key: 'authUrl', value: o.authorizationUrl || '', type: 'string' },
        { key: 'clientId', value: o.clientId || '', type: 'string' },
        { key: 'clientSecret', value: o.clientSecret || '', type: 'string' },
        { key: 'scope', value: o.scope || '', type: 'string' },
        { key: 'audience', value: o.audience || '', type: 'string' },
        { key: 'username', value: o.username || '', type: 'string' },
        { key: 'password', value: o.password || '', type: 'string' }
      ]
    };
  }
  if (auth.type === 'awssigv4' && auth.awssigv4) {
    const aws = auth.awssigv4;
    return {
      type: 'awsv4',
      awsv4: [
        { key: 'accessKey', value: aws.accessKeyId || '', type: 'string' },
        { key: 'secretKey', value: aws.secretAccessKey || '', type: 'string' },
        { key: 'sessionToken', value: aws.sessionToken || '', type: 'string' },
        { key: 'region', value: aws.region || '', type: 'string' },
        { key: 'service', value: aws.service || '', type: 'string' }
      ]
    };
  }
  return { type: auth.type };
}
