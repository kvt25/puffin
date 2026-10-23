// .http / .rest text. {{vars}} are kept as written.
// A request starts at a `###` title or at the first method line.

import { BodyMode, HttpMethod, HTTP_METHODS, KV, RequestBody, TLFolder, TLRequest, isFolder } from './models';

export interface HttpBlock {
  name: string;
  method: HttpMethod;
  url: string;
  headers: KV[];
  body: RequestBody;
  startLine: number;
  endLine: number;
}

const METHOD_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE)\s+(\S+)\s*$/i;

export function parseHttp(text: string): HttpBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: HttpBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    while (i < lines.length && lines[i].trim() === '') i++;
    if (i >= lines.length) break;
    let name = '';
    const start = i;
    if (lines[i].startsWith('###')) {
      name = lines[i].replace(/^###\s*/, '').trim();
      i++;
      while (i < lines.length && (lines[i].trim() === '' || (lines[i].startsWith('#') && !lines[i].startsWith('###')))) i++;
    }
    if (i >= lines.length) break;
    if (lines[i].startsWith('###')) continue;
    const methodLine = METHOD_RE.exec(lines[i].trim());
    if (!methodLine) { i++; continue; }
    const method = methodLine[1].toUpperCase() as HttpMethod;
    const url = methodLine[2];
    i++;
    const headers: KV[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !lines[i].startsWith('###')) {
      const line = lines[i];
      if (line.startsWith('#')) { i++; continue; }
      const colon = line.indexOf(':');
      if (colon > 0) headers.push({ key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim(), enabled: true });
      i++;
    }
    const bodyLines: string[] = [];
    if (i < lines.length && lines[i].trim() === '') {
      i++;
      while (i < lines.length && !lines[i].startsWith('###')) {
        bodyLines.push(lines[i]);
        i++;
      }
      while (bodyLines.length && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();
    }
    const bodyText = bodyLines.join('\n');
    blocks.push({
      name: name || `${method} ${url}`,
      method: HTTP_METHODS.includes(method) ? method : 'GET',
      url,
      headers,
      body: bodyFrom(headers, bodyText),
      startLine: start,
      endLine: Math.max(start, i - 1)
    });
  }
  return blocks;
}

export function folderToHttp(folder: TLFolder): string {
  const chunks: string[] = [];
  walk(folder, [], chunks);
  return chunks.join('\n');
}

function walk(folder: TLFolder, pathNames: string[], chunks: string[]): void {
  for (const child of folder.children) {
    if (isFolder(child)) {
      const next = child.name === '__root__' ? pathNames : [...pathNames, child.name];
      walk(child, next, chunks);
      continue;
    }
    chunks.push(requestToHttp(child, pathNames));
  }
}

export function requestToHttp(req: TLRequest, folderPath: string[] = []): string {
  const title = [...folderPath, req.name].filter(Boolean).join(' / ');
  const lines = [`### ${title}`, `${req.method} ${req.url || ''}`];
  const headers = new Map<string, { key: string; value: string }>();
  for (const header of req.headers || []) {
    if (header.enabled === false || !header.key) continue;
    headers.set(header.key.toLowerCase(), { key: header.key, value: header.value ?? '' });
  }
  const auth = req.auth;
  if (auth?.type === 'bearer' && !headers.has('authorization')) {
    headers.set('authorization', { key: 'Authorization', value: `Bearer ${auth.bearer?.token || ''}` });
  } else if (auth?.type === 'basic' && !headers.has('authorization')) {
    const token = Buffer.from(`${auth.basic?.username || ''}:${auth.basic?.password || ''}`).toString('base64');
    headers.set('authorization', { key: 'Authorization', value: `Basic ${token}` });
  } else if (auth?.type === 'inherit') {
    lines.push('# @auth inherit');
  } else if (auth?.type === 'oauth2') {
    lines.push('# @auth oauth2');
  } else if (auth?.type === 'awssigv4') {
    lines.push('# @auth awssigv4');
  }
  for (const header of headers.values()) lines.push(`${header.key}: ${header.value}`);
  const mode = req.body?.mode || 'none';
  if (mode === 'form') {
    const encoded = (req.body?.form || []).filter(row => row.enabled !== false && row.key)
      .map(row => `${encodeURIComponent(row.key)}=${encodeURIComponent(row.value ?? '')}`).join('&');
    if (!headers.has('content-type')) lines.push('Content-Type: application/x-www-form-urlencoded');
    lines.push('', encoded);
  } else if (mode === 'multipart') {
    lines.push('# multipart');
    for (const part of req.body?.multipart || []) {
      if (part.enabled === false || !part.key) continue;
      lines.push(part.filePath ? `# file ${part.key}=@${part.filePath}` : `# field ${part.key}=${part.value ?? ''}`);
    }
  } else if (mode !== 'none' && mode !== 'binary') {
    lines.push('', req.body?.text || '');
  } else if (mode === 'binary' && req.body?.binaryPath) {
    lines.push(`# @file ${req.body.binaryPath}`);
  }
  lines.push('');
  return lines.join('\n');
}

function bodyFrom(headers: KV[], text: string): RequestBody {
  if (!text) return { mode: 'none' };
  const contentType = (headers.find(header => header.key.toLowerCase() === 'content-type')?.value || '').toLowerCase();
  let mode: BodyMode = 'text';
  if (contentType.includes('application/json') || looksJson(text)) mode = 'json';
  else if (contentType.includes('xml')) mode = 'xml';
  else if (contentType.includes('application/x-www-form-urlencoded')) {
    const form: KV[] = [];
    for (const piece of text.split('&')) {
      if (!piece) continue;
      const eq = piece.indexOf('=');
      const key = decodeURIComponent(eq >= 0 ? piece.slice(0, eq) : piece);
      const value = decodeURIComponent(eq >= 0 ? piece.slice(eq + 1) : '');
      if (key) form.push({ key, value, enabled: true });
    }
    return { mode: 'form', form };
  }
  return { mode, text };
}

function looksJson(text: string): boolean {
  const trimmed = text.trim();
  return (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'));
}
