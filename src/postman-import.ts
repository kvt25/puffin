import { TLRequest, TLFolder, TLCollection, TLEnvironment } from './models';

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
