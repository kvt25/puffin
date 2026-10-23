// `puffin send` license gate. Localhost is free. Every other host, and `puffin run`, stay Pro.

import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../cli';
import { TLRequest, genId, now } from '../models';
import { SingleFileAdapter } from '../storage';
import { Store } from '../store';

type TestFn = (name: string, fn: () => Promise<void> | void) => Promise<void>;

const SECRET = 'SUPER_SECRET_TOKEN_VALUE';

export async function runCliSendTests(test: TestFn): Promise<void> {
  console.log('\n== cli send ==');

  await test('puffin send is free for localhost and rejected for any other host without a license', async () => {
    await withoutLicense(async () => {
      const seen: string[] = [];
      const server = http.createServer((req, res) => {
        seen.push(req.url || '');
        res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'cli-1' });
        res.end(JSON.stringify({ id: 'row-9', token: SECRET }));
      });
      await listen(server);
      const port = (server.address() as { port: number }).port;
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'puffin-cli-send-'));
      const file = path.join(dir, 'puffin-data.json');
      const history = path.join(dir, 'run-history.json');
      try {
        const store = new Store(new SingleFileAdapter(() => file));
        await store.load();
        const other = await store.addEnvironment('other', [{ key: 'base', value: 'http://127.0.0.1:1', enabled: true }]);
        const local = await store.addEnvironment('local', [
          { key: 'base', value: `http://127.0.0.1:${port}`, enabled: true },
          { key: 'tenant', value: 'stored-tenant', enabled: true }
        ]);
        store.setSecrets(local, [{ id: 'sec1', key: 'apiToken' }]);
        await store.updateEnvironment(local);
        await store.saveActiveEnvironment(other.id);
        const col = await store.addCollection('Local');
        const ping = request('Ping', '{{base}}/ping/{{id}}');
        ping.headers = [{ key: 'X-Tenant', value: '{{tenant}}', enabled: true }];
        ping.auth = { type: 'bearer', bearer: { token: '{{apiToken}}' } };
        ping.assertions = [{ status: 200, enabled: true }];
        ping.extracts = [{ id: 'ex1', name: 'rowId', path: '/id', scope: 'environment', source: 'json', enabled: true }];
        await store.addChild(col.root.id, ping);
        const remote = request('Remote', 'https://example.com/v1/items');
        await store.addChild(col.root.id, remote);
        const beforePing = JSON.stringify(store.findRequest(ping.id)!.req);
        const beforeEnv = JSON.stringify(store.findEnvironment(local.id));
        const beforeActive = store.activeEnvironmentId;
        process.env.PUFFIN_SECRETS_FILE = path.join(dir, 'secrets.json');
        await fs.promises.writeFile(process.env.PUFFIN_SECRETS_FILE, JSON.stringify({ sec1: SECRET }), 'utf8');

        const sent = await capture(() => runCli([
          'send', 'Ping',
          '--data-file', file,
          '--env', 'local',
          '--var', 'id=9',
          '--var', 'tenant=acme',
          '--json',
          '--run-history', history
        ]));
        assert.strictEqual(sent.code, 0, sent.err || sent.out);
        const payload = JSON.parse(sent.out) as {
          status: string;
          httpStatus: number;
          url: string;
          headers: Record<string, string>;
          body: { json?: { id?: string; token?: string }; truncated: boolean };
          extracts: { name: string; value: string }[];
          timing: { durationMs: number };
        };
        assert.strictEqual(payload.status, 'passed');
        assert.strictEqual(payload.httpStatus, 200);
        assert.ok(payload.url.includes('/ping/9'));
        assert.strictEqual(payload.body.json && payload.body.json.id, 'row-9');
        assert.strictEqual(payload.body.json && payload.body.json.token, '<SECRET>');
        assert.strictEqual(payload.body.truncated, false);
        assert.strictEqual(payload.headers['x-request-id'], 'cli-1');
        assert.deepStrictEqual(payload.extracts.map(item => ({ name: item.name, value: item.value })), [{ name: 'rowId', value: 'row-9' }]);
        assert.ok(payload.timing.durationMs >= 0);
        assert.strictEqual(sent.out.includes(SECRET), false);
        assert.deepStrictEqual(seen, ['/ping/9']);
        const reloaded = new Store(new SingleFileAdapter(() => file));
        await reloaded.load();
        const savedPing = reloaded.findRequest(ping.id)!.req;
        assert.strictEqual(savedPing.url, '{{base}}/ping/{{id}}');
        assert.strictEqual(savedPing.headers.find(header => header.key === 'X-Tenant')!.value, '{{tenant}}');
        assert.strictEqual(JSON.stringify(savedPing), beforePing);
        const savedEnv = reloaded.findEnvironment(local.id)!;
        assert.strictEqual(savedEnv.variables.find(item => item.key === 'tenant')!.value, 'stored-tenant');
        assert.strictEqual(savedEnv.variables.some(item => item.key === 'rowId'), false);
        assert.strictEqual(JSON.stringify(savedEnv), beforeEnv);
        assert.strictEqual(reloaded.activeEnvironmentId, beforeActive);
        assert.ok(reloaded.history.some(entry => entry.requestId === ping.id && entry.status === 200));
        assert.strictEqual(JSON.stringify(reloaded.history).includes(SECRET), false);
        const recorded = JSON.parse(await fs.promises.readFile(history, 'utf8')) as { requests: Record<string, unknown[]> };
        assert.ok(recorded.requests[ping.id] && recorded.requests[ping.id].length === 1);

        const blocked = await capture(() => runCli(['send', 'Remote', '--data-file', file, '--json']));
        assert.notStrictEqual(blocked.code, 0);
        assert.ok(blocked.err.includes('Pro feature'), blocked.err);
        assert.ok(blocked.err.includes('localhost'), blocked.err);
        assert.strictEqual(blocked.out.includes('"status"'), false);
        assert.deepStrictEqual(seen, ['/ping/9']);

        const run = await capture(() => runCli(['run', '--collection', 'Local', '--data-file', file]));
        assert.notStrictEqual(run.code, 0);
        assert.ok(run.err.includes('Pro feature'), run.err);
        assert.deepStrictEqual(seen, ['/ping/9']);
      } finally {
        server.close();
      }
    });
  });

  await test('puffin send fetches client credentials and signs SigV4 on localhost without a license', async () => {
    await withoutLicense(async () => {
      const hits: { url?: string; authorization?: string; grant?: string }[] = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const url = req.url || '';
          const grant = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('grant_type') || '';
          const authorization = req.headers.authorization || '';
          hits.push({ url, authorization, grant });
          if (url.startsWith('/token')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'access-cli-1', expires_in: 3600, token_type: 'bearer' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', authorization });
          res.end(JSON.stringify({ echo: authorization }));
        });
      });
      await listen(server);
      const port = (server.address() as { port: number }).port;
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'puffin-cli-auth-'));
      const file = path.join(dir, 'puffin-data.json');
      try {
        const store = new Store(new SingleFileAdapter(() => file));
        await store.load();
        const local = await store.addEnvironment('local', [
          { key: 'base', value: `http://127.0.0.1:${port}`, enabled: true },
          { key: 'accessKeyId', value: 'AKIDEXAMPLE', enabled: true }
        ]);
        store.setSecrets(local, [{ id: 'sec-aws', key: 'awsSecret' }]);
        local.auth = {
          type: 'awssigv4',
          awssigv4: {
            accessKeyId: '{{accessKeyId}}',
            secretAccessKey: '{{awsSecret}}',
            region: 'us-east-1',
            service: 'service'
          }
        };
        await store.updateEnvironment(local);
        await store.saveActiveEnvironment(local.id);
        const col = await store.addCollection('Auth');
        const token = request('Token', '{{base}}/api');
        token.auth = {
          type: 'oauth2',
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: `http://127.0.0.1:${port}/token`,
            clientId: 'cli-app',
            clientSecret: 'secret:sec-client',
            scope: 'read'
          }
        };
        const signed = request('Signed', '{{base}}/signed');
        signed.auth = { type: 'inherit' };
        await store.addChild(col.root.id, token);
        await store.addChild(col.root.id, signed);
        process.env.PUFFIN_SECRETS_FILE = path.join(dir, 'secrets.json');
        await fs.promises.writeFile(process.env.PUFFIN_SECRETS_FILE, JSON.stringify({
          'sec-client': 'cli-client-secret',
          'sec-aws': 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
        }), 'utf8');

        const oauth = await capture(() => runCli(['send', 'Token', '--data-file', file, '--env', 'local', '--json']));
        assert.strictEqual(oauth.code, 0, oauth.err || oauth.out);
        const oauthJson = JSON.parse(oauth.out) as {
          status: string;
          httpStatus: number;
          headers: Record<string, string>;
          body: { json?: { echo?: string } };
        };
        assert.strictEqual(oauthJson.status, 'passed');
        assert.strictEqual(oauthJson.httpStatus, 200);
        assert.strictEqual(hits.filter(hit => hit.grant === 'client_credentials').length, 1);
        assert.ok(hits.some(hit => hit.authorization === 'Bearer access-cli-1'));
        assert.strictEqual(oauthJson.headers.authorization, '<SECRET>');
        assert.strictEqual(oauthJson.body.json && oauthJson.body.json.echo, '<SECRET>');
        assert.strictEqual(oauth.out.includes('access-cli-1'), false);
        assert.strictEqual(oauth.out.includes('cli-client-secret'), false);

        const cached = await capture(() => runCli(['send', 'Token', '--data-file', file, '--env', 'local', '--json']));
        assert.strictEqual(cached.code, 0, cached.err || cached.out);
        assert.strictEqual(hits.filter(hit => hit.grant === 'client_credentials').length, 1);
        assert.strictEqual(cached.out.includes('access-cli-1'), false);

        const sig = await capture(() => runCli(['send', 'Signed', '--data-file', file, '--env', 'local', '--json']));
        assert.strictEqual(sig.code, 0, sig.err || sig.out);
        const sigJson = JSON.parse(sig.out) as { status: string; headers: Record<string, string>; body: { json?: { echo?: string } } };
        const signedHit = hits.find(hit => hit.url === '/signed');
        const signedAuthorization = signedHit?.authorization || '';
        assert.ok(signedAuthorization.startsWith('AWS4-HMAC-SHA256'), JSON.stringify(hits));
        assert.strictEqual(signedAuthorization.includes('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'), false);
        assert.strictEqual(sigJson.status, 'passed');
        assert.strictEqual(sigJson.headers.authorization, '<SECRET>');
        assert.strictEqual(sigJson.body.json && sigJson.body.json.echo, '<SECRET>');
        assert.strictEqual(sig.out.includes('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'), false);
        assert.strictEqual(sig.out.includes('AWS4-HMAC-SHA256'), false);
      } finally {
        server.close();
      }
    });
  });
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    const code = await fn();
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

async function withoutLicense<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ['PUFFIN_LICENSE', 'PUFFIN_WORKER_URL', 'PUFFIN_DATA', 'PUFFIN_DATA_DIR', 'PUFFIN_SECRETS_FILE'];
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function request(name: string, url: string): TLRequest {
  return {
    id: genId(),
    kind: 'request',
    name,
    method: 'GET',
    url,
    headers: [],
    createdAt: now(),
    updatedAt: now()
  };
}

function listen(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
}
