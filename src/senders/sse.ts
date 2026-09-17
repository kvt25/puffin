// Thunder Pro — SSE sender (Pro, vscode-free). Uses native http/https streaming.
import * as http from 'http';
import * as https from 'https';
import { TLRequest } from '../models';
import { SendOptions, SendResult } from '../sender';
import { resolveHeaders, resolveBasicAuthHeader, resolveUrl } from './shared';

const MAX_CHARS = 2_000_000;

interface SseEvent { event: string; data: string; id?: string }

function parseSse(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  // SSE frames are separated by a blank line
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() || '';
  for (const frame of parts) {
    let event = 'message';
    const dataLines: string[] = [];
    let id: string | undefined;
    for (const line of frame.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const idx = line.indexOf(':');
      const field = (idx >= 0 ? line.slice(0, idx) : line).trim();
      const value = (idx >= 0 ? line.slice(idx + 1) : '').replace(/^ /, '');
      if (field === 'event') event = value || 'message';
      else if (field === 'data') dataLines.push(value);
      else if (field === 'id') id = value;
    }
    if (dataLines.length) events.push({ event, data: dataLines.join('\n'), id });
  }
  return { events, rest };
}

export async function sendSseRequest(req: TLRequest, opts: SendOptions): Promise<SendResult> {
  const t0 = Date.now();
  const timeline: { label: string; ms: number }[] = [];
  const sub = (label: string, t: number) => timeline.push({ label, ms: Date.now() - t });

  const engine = opts.varEngine;
  const vars = opts.vars;
  const url = resolveUrl(req, engine, vars);
  const headers = resolveHeaders(req, engine, vars);
  const authHeader = resolveBasicAuthHeader(req, engine, vars);
  if (authHeader && !headers['authorization']) headers['authorization'] = authHeader;
  headers['accept'] = 'text/event-stream';

  const cfg = req.sse || {};
  const wantTypes = new Set((cfg.eventTypes || []).map(t => engine.substitute(t, vars)));
  const readMs = Math.max(1000, Math.min(120000, cfg.readDurationMs ?? 10000));
  const maxEvents = Math.max(1, Math.min(2000, cfg.maxEvents ?? 200));
  if (cfg.lastEventId) headers['last-event-id'] = engine.substitute(cfg.lastEventId, vars);

  const result: SendResult = { request: { method: 'SSE', url, headers }, timeline };

  if (opts.signal?.aborted) return { ...result, error: 'Request aborted' };

  return new Promise<SendResult>(resolve => {
    let settled = false;
    const finish = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      try { clientReq.destroy(); } catch { /* ignore */ }
      resolve(r);
    };
    let clientReq: any;

    const tConn = Date.now();
    const killTimer = setTimeout(() => {
      sub('timeout', tConn);
      finish({ ...result, error: `Timeout after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs);
    killTimer.unref?.();

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      finish({ ...result, error: `Invalid SSE URL: ${url}` });
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const events: SseEvent[] = [];
    let raw = '';
    let stopTimer: any;

    clientReq = lib.request(
      parsed,
      { method: 'GET', headers },
      (res: any) => {
        sub(`connected ${res.statusCode}`, tConn);
        const status = res.statusCode || 0;
        const respHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers || {})) {
          respHeaders[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
        }
        if (status >= 400) {
          let body = '';
          res.on('data', (c: any) => { body += c.toString(); });
          res.on('end', () => finish({
            ...result,
            response: {
              status, statusText: res.statusMessage || '', headers: respHeaders,
              bodyText: body.slice(0, MAX_CHARS), isBinary: false,
              timeMs: Date.now() - t0, sizeBytes: Buffer.byteLength(body)
            }
          }));
          return;
        }
        let buf = '';
        stopTimer = setTimeout(() => {
          sub(`read-window ${readMs}ms`, tConn);
          finish(toResult(status, res.statusMessage || 'OK', respHeaders));
        }, readMs);
        stopTimer.unref?.();
        res.on('data', (chunk: any) => {
          buf += chunk.toString('utf8');
          raw += chunk.toString('utf8');
          const { events: fresh, rest } = parseSse(buf);
          buf = rest;
          for (const ev of fresh) {
            if (wantTypes.size && !wantTypes.has(ev.event)) continue;
            events.push(ev);
            if (events.length >= maxEvents) {
              sub(`max-events ${maxEvents}`, tConn);
              finish(toResult(status, res.statusMessage || 'OK', respHeaders));
              return;
            }
          }
        });
        res.on('end', () => {
          sub('stream-end', tConn);
          finish(toResult(status, res.statusMessage || 'OK', respHeaders));
        });
        res.on('error', (e: any) => finish({ ...result, error: `SSE stream error: ${e.message}` }));
      }
    );
    clientReq.on('error', (e: any) => finish({ ...result, error: `SSE request failed: ${e.message}` }));
    clientReq.on('timeout', () => finish({ ...result, error: `Timeout after ${opts.timeoutMs}ms` }));
    clientReq.setTimeout?.(opts.timeoutMs);
    clientReq.end();

    const toResult = (status: number, statusText: string, headers: Record<string, string>): SendResult => {
      const body = events.map(e => `[${e.event}] ${e.data}`).join('\n');
      const out = body.length > MAX_CHARS ? body.slice(0, MAX_CHARS) + '\n…[truncated]' : body;
      return {
        ...result,
        response: {
          status, statusText,
          headers: { ...headers, 'x-events-received': String(events.length) },
          bodyText: out || raw.slice(0, MAX_CHARS),
          isBinary: false, timeMs: Date.now() - t0, sizeBytes: Buffer.byteLength(out)
        }
      };
    };

    opts.signal?.addEventListener('abort', () => {
      clearTimeout(stopTimer);
      finish({ ...result, error: 'Request aborted' });
    }, { once: true });
  });
}
