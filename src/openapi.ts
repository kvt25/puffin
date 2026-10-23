// Puffin — OpenAPI 3 import/export (vscode-free). Pro.
import { TLCollection, TLEnvironment, TLFolder, TLRequest, KV, HttpMethod, genId, now } from './models';

export interface OpenApiSummary {
  collections: number;
  folders: number;
  requests: number;
  environments: number;
  notes: string[];
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'] as const;

/** Parse an OpenAPI document from JSON or YAML text. */
export function parseOpenApiDocument(text: string): any {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const YAML = require('yaml');
  return YAML.parse(trimmed);
}

/** Convert OpenAPI path templating {id} to Puffin {{id}}. */
function tlPath(p: string): string {
  return p.replace(/\{([^}]+)\}/g, '{{$1}}');
}

function exampleFromSchema(schema: any, depth = 0): any {
  if (!schema || depth > 3) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  const t = schema.type || (schema.properties ? 'object' : schema.items ? 'array' : undefined);
  if (t === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(schema.properties || {})) {
      const ex = exampleFromSchema(v, depth + 1);
      out[k] = ex === undefined ? '' : ex;
    }
    return out;
  }
  if (t === 'array') {
    const ex = exampleFromSchema(schema.items, depth + 1);
    return ex === undefined ? [] : [ex];
  }
  if (t === 'integer' || t === 'number') return 0;
  if (t === 'boolean') return true;
  return '';
}

export function importOpenApi(texts: string[]): {
  collections: TLCollection[]; environments: TLEnvironment[]; summary: OpenApiSummary;
} {
  const collections: TLCollection[] = [];
  const environments: TLEnvironment[] = [];
  const summary: OpenApiSummary = { collections: 0, folders: 0, requests: 0, environments: 0, notes: [] };

  for (const text of texts) {
    let doc: any;
    try {
      doc = parseOpenApiDocument(text);
    } catch (e: any) {
      summary.notes.push(`Skipped a file: could not parse (${e.message})`);
      continue;
    }
    if (!doc || typeof doc !== 'object' || !doc.openapi || !doc.paths) {
      summary.notes.push('Skipped a file: not an OpenAPI 3 document (missing openapi/paths).');
      continue;
    }
    const title: string = doc.info?.title || 'OpenAPI import';
    const baseUrl: string = (doc.servers?.[0]?.url || '').replace(/\/$/, '');

    const root: TLFolder = { id: genId(), kind: 'folder', name: '__root__', children: [] };
    const folders = new Map<string, TLFolder>();
    const folderFor = (name: string): TLFolder => {
      let f = folders.get(name);
      if (!f) {
        f = { id: genId(), kind: 'folder', name, children: [] };
        folders.set(name, f);
        root.children.push(f);
        summary.folders++;
      }
      return f;
    };

    // Security schemes -> auth hint note (applied per-request as bearer when obvious)
    const secSchemes: Record<string, any> = doc.components?.securitySchemes || {};
    const bearerScheme = Object.values(secSchemes).some(
      (s: any) => s?.type === 'http' && String(s?.scheme || '').toLowerCase() === 'bearer'
    );

    for (const [rawPath, pathItem] of Object.entries<any>(doc.paths)) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      const pathParams: any[] = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
      for (const m of HTTP_METHODS) {
        const op = pathItem[m];
        if (!op || typeof op !== 'object') continue;
        const method = m.toUpperCase() as HttpMethod;
        const folderName: string = (Array.isArray(op.tags) && op.tags[0]) || rawPath.split('/').filter(Boolean)[0] || 'default';
        const allParams = [...pathParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];

        const headers: KV[] = [];
        const queryParams: KV[] = [];
        for (const p of allParams) {
          if (!p || typeof p !== 'object') continue;
          const name = String(p.name || '');
          if (!name) continue;
          const val = p.example !== undefined ? String(p.example) : (p.schema ? String(exampleFromSchema(p.schema) ?? '') : '');
          if (p.in === 'query') queryParams.push({ key: name, value: val, enabled: p.required === true });
          else if (p.in === 'header') headers.push({ key: name, value: val, enabled: p.required === true });
        }

        let body: TLRequest['body'];
        const content = op.requestBody?.content;
        if (content && typeof content === 'object') {
          const jsonCt = Object.keys(content).find(ct => ct.includes('json'));
          const formCt = Object.keys(content).find(ct => ct.includes('x-www-form-urlencoded'));
          if (jsonCt) {
            const schema = content[jsonCt]?.schema;
            const ex = schema ? exampleFromSchema(schema) : content[jsonCt]?.example;
            body = { mode: 'json', text: ex !== undefined ? JSON.stringify(ex, null, 2) : '{}' };
            headers.push({ key: 'Content-Type', value: jsonCt, enabled: true });
          } else if (formCt) {
            const props = content[formCt]?.schema?.properties || {};
            body = {
              mode: 'form',
              form: Object.entries<any>(props).map(([k, v]) => ({ key: k, value: String(v?.example ?? v?.default ?? '') }))
            };
          } else {
            const firstCt = Object.keys(content)[0];
            const ex = content[firstCt]?.example;
            body = { mode: 'text', text: typeof ex === 'string' ? ex : ex !== undefined ? JSON.stringify(ex, null, 2) : '' };
          }
        }

        const req: TLRequest = {
          id: genId(),
          name: String(op.summary || op.operationId || `${method} ${rawPath}`),
          method,
          url: `${baseUrl}${tlPath(rawPath)}`,
          headers,
          queryParams: queryParams.length ? queryParams : undefined,
          body,
          auth: bearerScheme ? { type: 'bearer', bearer: { token: '{{bearerToken}}' } } : undefined,
          scripts: { preRequest: [], test: [] },
          createdAt: now(),
          updatedAt: now()
        };
        folderFor(folderName).children.push(req);
        summary.requests++;
      }
    }

    const col: TLCollection = { id: genId(), name: title, root, envIds: [], createdAt: now(), updatedAt: now() };
    if (baseUrl || bearerScheme) {
      const vars: KV[] = [];
      if (baseUrl) vars.push({ key: 'baseUrl', value: baseUrl });
      if (bearerScheme) vars.push({ key: 'bearerToken', value: '' });
      const env: TLEnvironment = { id: genId(), name: `${title} env`, variables: vars, secretVariables: [], createdAt: now(), updatedAt: now() };
      environments.push(env);
      col.envIds.push(env.id);
      summary.environments++;
    }
    collections.push(col);
    summary.collections++;
  }
  return { collections, environments, summary };
}

// ---------------- export ----------------

function oasPath(url: string): { path: string; server: string } {
  const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  try {
    const u = new URL(withScheme);
    let pathname = u.pathname || '/';
    try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
    const p = pathname.replace(/\{\{([^}]+)\}\}/g, '{$1}');
    return { path: p, server: `${u.protocol}//${u.host}` };
  } catch {
    return { path: url.replace(/\{\{([^}]+)\}\}/g, '{$1}'), server: '' };
  }
}

/** Export one collection to an OpenAPI 3.0 document (JSON string). HTTP requests only. */
export function exportToOpenApi(col: TLCollection): string {
  const paths: Record<string, any> = {};
  const servers = new Set<string>();

  const visit = (folder: TLFolder) => {
    for (const ch of folder.children) {
      if ((ch as TLFolder).kind === 'folder' && Array.isArray((ch as TLFolder).children)) {
        visit(ch as TLFolder);
        continue;
      }
      const req = ch as TLRequest;
      if ((req.protocol || 'http') !== 'http') continue;
      const { path: p, server } = oasPath(req.url.split('?')[0]);
      if (server) servers.add(server);
      const item = (paths[p] = paths[p] || {});
      const op: any = { summary: req.name, responses: { default: { description: 'Response' } } };

      const params: any[] = [];
      for (const q of req.queryParams || []) {
        if (!q.key) continue;
        params.push({ name: q.key, in: 'query', required: false, schema: { type: 'string' }, example: q.value });
      }
      for (const h of req.headers || []) {
        if (!h.key || /^(content-type|authorization|cookie)$/i.test(h.key)) continue;
        params.push({ name: h.key, in: 'header', required: false, schema: { type: 'string' }, example: h.value });
      }
      // Path params from {var} segments
      for (const m of p.matchAll(/\{([^}]+)\}/g)) {
        params.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
      }
      if (params.length) op.parameters = params;

      const mode = req.body?.mode || 'none';
      if (mode === 'json') {
        let example: any;
        try { example = req.body?.text ? JSON.parse(req.body.text) : undefined; } catch { example = req.body?.text; }
        op.requestBody = { content: { 'application/json': { example, schema: { type: 'object' } } } };
      } else if (mode === 'form') {
        const props: Record<string, any> = {};
        for (const f of req.body?.form || []) {
          if (f.key) props[f.key] = { type: 'string', example: f.value };
        }
        op.requestBody = { content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: props } } } };
      } else if (mode === 'multipart') {
        const props: Record<string, any> = {};
        for (const part of req.body?.multipart || []) {
          if (!part.key) continue;
          props[part.key] = part.filePath
            ? { type: 'string', format: 'binary' }
            : { type: 'string', example: part.value };
        }
        op.requestBody = { content: { 'multipart/form-data': { schema: { type: 'object', properties: props } } } };
      } else if (mode === 'text' || mode === 'xml') {
        op.requestBody = { content: { [mode === 'xml' ? 'application/xml' : 'text/plain']: { example: req.body?.text || '' } } };
      }
      if (req.examples?.length) {
        for (const example of req.examples) {
          const code = String(example.status || 'default');
          let value: unknown = example.body;
          try { value = JSON.parse(example.body); } catch { /* keep text */ }
          op.responses[code] = {
            description: example.name || 'Example',
            content: { 'application/json': { example: value } }
          };
        }
      }
      item[req.method.toLowerCase()] = op;
    }
  };
  visit(col.root);

  const doc = {
    openapi: '3.0.3',
    info: { title: col.name, version: '1.0.0', description: col.description || `Exported from Puffin` },
    servers: [...servers].map(url => ({ url })),
    paths
  };
  return JSON.stringify(doc, null, 2);
}
