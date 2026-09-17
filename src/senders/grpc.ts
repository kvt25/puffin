// Thunder Pro — gRPC sender (Pro, vscode-free). Unary calls only in v1.
// Lazy-loads @grpc/grpc-js + @grpc/proto-loader so HTTP-only installs stay light.
import * as fs from 'fs';
import * as path from 'path';
import { TLRequest } from '../models';
import { SendOptions, SendResult } from '../sender';

const MAX_CHARS = 2_000_000;

export async function sendGrpcRequest(req: TLRequest, opts: SendOptions): Promise<SendResult> {
  const t0 = Date.now();
  const timeline: { label: string; ms: number }[] = [];
  const sub = (label: string, t: number) => timeline.push({ label, ms: Date.now() - t });

  const engine = opts.varEngine;
  const vars = opts.vars;
  const cfg = req.grpc;
  const target = engine.substitute(req.url, vars).trim().replace(/^https?:\/\//i, '');

  const result: SendResult = {
    request: {
      method: 'gRPC',
      url: target,
      headers: {},
      bodyText: cfg?.messageJson ? engine.substitute(cfg.messageJson, vars).slice(0, 4000) : undefined
    },
    timeline
  };

  if (!cfg?.protoPath || !cfg.service || !cfg.method) {
    return { ...result, error: 'gRPC requires proto file, service, and method.' };
  }
  if (opts.signal?.aborted) return { ...result, error: 'Request aborted' };

  let grpc: any;
  let protoLoader: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    grpc = require('@grpc/grpc-js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    protoLoader = require('@grpc/proto-loader');
  } catch {
    return { ...result, error: 'gRPC support requires "@grpc/grpc-js" and "@grpc/proto-loader". Run: yarn add @grpc/grpc-js @grpc/proto-loader' };
  }

  const protoPath = engine.substitute(cfg.protoPath, vars).trim();
  const resolvedProto = path.isAbsolute(protoPath)
    ? protoPath
    : path.join(vscodeWorkspaceRoot() || process.cwd(), protoPath);
  if (!fs.existsSync(resolvedProto)) {
    return { ...result, error: `Proto file not found: ${resolvedProto}` };
  }

  let message: any = {};
  const rawMessage = engine.substitute(cfg.messageJson || '{}', vars);
  try {
    message = rawMessage.trim() ? JSON.parse(rawMessage) : {};
  } catch (e: any) {
    return { ...result, error: `Invalid gRPC JSON message: ${e.message}` };
  }

  const tLoad = Date.now();
  let client: any;
  try {
    const def = protoLoader.loadSync(resolvedProto, {
      keepCase: false,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true
    });
    const pkg = grpc.loadPackageDefinition(def);
    const svcCtor = lookupService(pkg, cfg.service);
    if (!svcCtor) return { ...result, error: `Service not found in proto: ${cfg.service}` };
    const creds = cfg.tls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
    client = new svcCtor(target, creds);
    sub('proto-loaded', tLoad);
  } catch (e: any) {
    return { ...result, error: `gRPC setup failed: ${e.message}` };
  }

  const metadata = new grpc.Metadata();
  for (const kv of engine.substituteAll(cfg.metadata, vars)) {
    if (kv.enabled !== false && kv.key) metadata.add(kv.key.toLowerCase(), kv.value ?? '');
  }
  // Map basic/bearer auth to authorization metadata when present
  const auth = req.auth;
  if (auth?.type === 'basic' && auth.basic) {
    const u = engine.substitute(auth.basic.username, vars);
    const p = engine.substitute(auth.basic.password, vars);
    metadata.add('authorization', `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`);
  } else if (auth?.type === 'bearer' && auth.bearer) {
    metadata.add('authorization', `Bearer ${engine.substitute(auth.bearer.token, vars)}`);
  }

  const methodName = cfg.method;
  // proto-loader exposes both original and camelCase names; try both.
  const fn = client[methodName] || client[methodName[0].toLowerCase() + methodName.slice(1)];
  if (typeof fn !== 'function') {
    try { client.close(); } catch { /* ignore */ }
    return { ...result, error: `Method not found on ${cfg.service}: ${methodName} (unary only in v1)` };
  }

  const tCall = Date.now();
  return new Promise<SendResult>(resolve => {
    let settled = false;
    const finish = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      try { client.close(); } catch { /* ignore */ }
      resolve(r);
    };
    const killTimer = setTimeout(() => {
      sub('timeout', tCall);
      finish({ ...result, error: `Timeout after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs);
    killTimer.unref?.();

    const deadline = new Date(Date.now() + opts.timeoutMs);
    try {
      fn.call(client, message, metadata, { deadline }, (err: any, resp: any) => {
        sub('responded', tCall);
        if (err) {
          finish({ ...result, error: `gRPC error ${err.code ?? ''} ${err.details || err.message}`.trim() });
          return;
        }
        const bodyText = JSON.stringify(resp, null, 2).slice(0, MAX_CHARS);
        finish({
          ...result,
          response: {
            status: 200,
            statusText: 'OK',
            headers: { 'grpc-status': '0', 'content-type': 'application/json' },
            bodyText,
            isBinary: false,
            timeMs: Date.now() - t0,
            sizeBytes: Buffer.byteLength(bodyText)
          }
        });
      });
    } catch (e: any) {
      finish({ ...result, error: `gRPC call failed: ${e.message}` });
    }
    opts.signal?.addEventListener('abort', () => finish({ ...result, error: 'Request aborted' }), { once: true });
  });
}

function lookupService(pkg: any, dotted: string): any {
  const parts = dotted.split('.');
  let cur: any = pkg;
  for (const p of parts) {
    if (!cur) return undefined;
    cur = cur[p] ?? cur[p[0].toLowerCase() + p.slice(1)] ?? cur[p[0].toUpperCase() + p.slice(1)];
  }
  return cur;
}

function vscodeWorkspaceRoot(): string | undefined {
  // CLI has no vscode; extension passes absolute proto paths when possible.
  // Keep a best-effort env override for both.
  return process.env.THUNDER_PRO_WORKSPACE || undefined;
}
