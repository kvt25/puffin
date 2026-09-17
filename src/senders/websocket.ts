// Thunder Pro — WebSocket sender (Pro, vscode-free).
import { TLRequest } from '../models';
import { SendOptions, SendResult } from '../sender';
import { resolveHeaders, resolveBasicAuthHeader } from './shared';

const MAX_CHARS = 2_000_000;

export async function sendWebSocketRequest(req: TLRequest, opts: SendOptions): Promise<SendResult> {
  const t0 = Date.now();
  const timeline: { label: string; ms: number }[] = [];
  const sub = (label: string, t: number) => timeline.push({ label, ms: Date.now() - t });

  const engine = opts.varEngine;
  const vars = opts.vars;
  let url = engine.substitute(req.url, vars).trim();
  if (/^http(s)?:\/\//i.test(url)) url = url.replace(/^http/i, 'ws');
  if (!/^(ws|wss):\/\//i.test(url)) url = 'ws://' + url;

  const headers = resolveHeaders(req, engine, vars);
  const authHeader = resolveBasicAuthHeader(req, engine, vars);
  if (authHeader && !headers['authorization']) headers['authorization'] = authHeader;

  const cfg = req.ws || {};
  const messages = (cfg.messages || []).map(m => engine.substitute(m, vars));
  const closeAfterMs = Math.max(500, Math.min(120000, cfg.closeAfterMs ?? 5000));
  const maxMessages = Math.max(1, Math.min(1000, cfg.maxMessages ?? 100));
  const subprotocols = (cfg.subprotocols || []).map(s => engine.substitute(s, vars)).filter(Boolean);

  const result: SendResult = {
    request: { method: 'WS', url, headers, bodyText: messages.join('\n').slice(0, 4000) },
    timeline
  };

  // Lazy require so HTTP-only users never load `ws`.
  let WS: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    WS = require('ws');
  } catch {
    result.error = 'WebSocket support requires the "ws" package. Run: yarn add ws';
    return result;
  }

  if (opts.signal?.aborted) {
    result.error = 'Request aborted';
    return result;
  }

  const received: string[] = [];
  const tConn = Date.now();
  return new Promise<SendResult>(resolve => {
    let settled = false;
    const finish = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(r);
    };
    const killTimer = setTimeout(() => {
      sub('timeout-close', tConn);
      finish(withResponse());
    }, opts.timeoutMs);
    killTimer.unref?.();

    let socket: any;
    try {
      socket = new WS(url, subprotocols.length ? subprotocols : undefined, {
        headers,
        handshakeTimeout: Math.min(opts.timeoutMs, 15000)
      });
    } catch (e: any) {
      finish({ ...result, error: `WebSocket connect failed: ${e.message}` });
      return;
    }

    const withResponse = (): SendResult => {
      let bodyText = received.join('\n');
      if (bodyText.length > MAX_CHARS) bodyText = bodyText.slice(0, MAX_CHARS) + '\n…[truncated]';
      return {
        ...result,
        response: {
          status: 101,
          statusText: 'Switching Protocols',
          headers: { 'x-messages-received': String(received.length) },
          bodyText,
          isBinary: false,
          timeMs: Date.now() - t0,
          sizeBytes: Buffer.byteLength(bodyText)
        }
      };
    };

    const scheduleClose = () => {
      setTimeout(() => {
        sub('close', tConn);
        finish(withResponse());
      }, closeAfterMs).unref?.();
    };

    socket.on('open', () => {
      sub('connected', tConn);
      try {
        for (const m of messages) socket.send(m);
        if (messages.length) sub(`sent ${messages.length}`, tConn);
      } catch (e: any) {
        finish({ ...result, error: `WebSocket send failed: ${e.message}` });
        return;
      }
      scheduleClose();
    });
    socket.on('message', (data: any) => {
      received.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      if (received.length >= maxMessages) {
        sub(`max-messages ${maxMessages}`, tConn);
        finish(withResponse());
      }
    });
    socket.on('error', (e: any) => {
      // If we already got messages, return them with the error noted; else fail.
      if (!received.length) finish({ ...result, error: `WebSocket error: ${e.message || e}` });
    });
    socket.on('close', (code: number, reason: any) => {
      sub(`closed ${code}`, tConn);
      const r = withResponse();
      if (r.response) {
        r.response.headers['x-close-code'] = String(code);
        if (reason) r.response.headers['x-close-reason'] = String(reason).slice(0, 200);
      }
      finish(r);
    });
    opts.signal?.addEventListener('abort', () => finish({ ...result, error: 'Request aborted' }), { once: true });
  });
}
