// Acceptance tests for the agent draft bridge. Node-only; no VS Code host.

import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  AgentBridge, AgentBridgeDeps
} from '../agent/bridge';
import { agentSendOptions } from '../agent/http';
import { isLocalHttpUrl, readJsonPointer } from '../agent/safety';
import { AGENT_BODY_CAP, capBody, shapeAgentResponse } from '../agent/agentResult';
import { isFreeLocalUrl, shouldConfirmRequest } from '../agent/runRequest';
import { RunHistoryStore } from '../runHistory';
import { loadDraftBundleSchema } from '../agent/schema';
import { reviewPanelHtml } from '../agent/reviewHtml';
import { TLRequest, genId, now } from '../models';
import { SendResult, sendRequest } from '../sender';
import { SingleFileAdapter } from '../storage';
import { Store } from '../store';
import { VarEngine } from '../vars';

type TestFn = (name: string, fn: () => Promise<void> | void) => Promise<void>;

const SECRET = 'SUPER_SECRET_TOKEN_VALUE';

export async function runAgentBridgeTests(test: TestFn): Promise<void> {
  console.log('\n== agent bridge ==');

  await test('published schema rejects deletes and agent approval', () => {
    const schema = loadDraftBundleSchema() as {
      $id: string;
      additionalProperties: boolean;
      properties: { schemaVersion: { const: string } };
      $defs: { case: { properties: { operation: { enum: string[] } } } };
    };
    assert.strictEqual(schema.$id, 'https://puffin.dev/schemas/draft-bundle/v1.json');
    assert.strictEqual(schema.additionalProperties, false);
    assert.strictEqual(schema.properties.schemaVersion.const, 'puffin.draftBundle.v1');
    assert.deepStrictEqual(schema.$defs.case.properties.operation.enum, ['add', 'update']);
    assert.strictEqual(JSON.stringify(schema).includes('"approved"'), false);
  });

  await test('local URL check allows loopback only', () => {
    assert.strictEqual(isLocalHttpUrl('http://127.0.0.1:9/a').ok, true);
    assert.strictEqual(isLocalHttpUrl('http://localhost/a').ok, true);
    assert.strictEqual(isLocalHttpUrl('http://[::1]/a').ok, true);
    assert.strictEqual(isLocalHttpUrl('https://api.localhost/a').ok, true);
    assert.strictEqual(isLocalHttpUrl('https://example.com/a').ok, false);
    assert.strictEqual(isLocalHttpUrl('http://192.168.1.5/a').ok, false);
    assert.strictEqual(isLocalHttpUrl('http://user:pass@127.0.0.1/a').ok, false);
  });

  await test('JSON pointer reads escaped keys', () => {
    const doc = { a: { 'b/c': [0, { ok: true }] } };
    assert.strictEqual(readJsonPointer(doc, '/a/b~1c/1/ok').value, true);
    assert.strictEqual(readJsonPointer(doc, '/missing').exists, false);
  });

  await test('agent HTTP options disable redirects, retries, proxy, and cookies', () => {
    const opts = agentSendOptions({
      timeoutMs: 1000,
      cookieJar: { headerFor: () => undefined, storeFromResponse: () => {} } as never,
      varEngine: new VarEngine(() => [], async () => undefined, () => null),
      vars: new Map()
    });
    assert.strictEqual(opts.followRedirects, false);
    assert.strictEqual(opts.rememberCookies, false);
    assert.strictEqual(opts.ignoreProxy, true);
  });

  await test('review panel binds Run to runEnabled and keeps Apply separate', () => {
    const html = reviewPanelHtml("'none'", 'nonce');
    assert.ok(html.includes('runBtn.disabled = !state.runEnabled'));
    assert.ok(html.includes('Apply'));
    assert.ok(html.includes('Run'));
    assert.ok(html.includes('Apply onto current revision'));
  });

  await test('staging does not write storage or send traffic', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const before = fs.readFileSync(h.file);
    const staged = h.bridge.stageDraft(sampleBundle(col.id, 'http://127.0.0.1:9/x'));
    assert.strictEqual(staged.ok, true);
    assert.ok(staged.draftId);
    assert.strictEqual(staged.revision, 1);
    assert.deepStrictEqual(fs.readFileSync(h.file), before);
    assert.strictEqual(h.sends, 0);
    assert.strictEqual(h.opened, 0);
    assert.strictEqual(JSON.stringify(staged).includes(SECRET), false);
  });

  await test('multipart file paths are rejected in drafts', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const fileBundle = sampleBundle(col.id, 'http://127.0.0.1:9/x');
    (fileBundle.cases as { body: unknown }[])[0].body = {
      mode: 'multipart',
      form: [{ key: 'file', value: '@/tmp/secret' }]
    };
    const rejected = h.bridge.stageDraft(fileBundle) as { ok: boolean; errors?: { message: string }[] };
    assert.strictEqual(rejected.ok, false);
    assert.ok(rejected.errors?.some(error => /file paths are not supported/i.test(error.message)));
    assert.strictEqual(h.bridge.latestDraftId(), undefined);
    assert.strictEqual(h.sends, 0);

    const textBundle = sampleBundle(col.id, 'http://127.0.0.1:9/x');
    (textBundle.cases as { body: unknown }[])[0].body = {
      mode: 'multipart',
      form: [{ key: 'note', value: 'hello' }]
    };
    const staged = h.bridge.stageDraft(textBundle) as { ok: boolean };
    assert.strictEqual(staged.ok, true);
    assert.strictEqual(h.sends, 0);
  });

  await test('escaped JSON secrets and encoded query secrets stay out of agent results', () => {
    const quoted = 'p"ass\\word';
    const spaced = 's3cret value';
    const body = capBody(JSON.stringify({ note: quoted, ok: true }), [quoted]);
    assert.strictEqual(JSON.stringify(body).includes(quoted), false);
    assert.strictEqual((body.json as { note?: string }).note, '<SECRET>');
    const url = new URL('http://127.0.0.1/echo');
    url.searchParams.append('q', spaced);
    url.searchParams.append('p', quoted);
    const shaped = shapeAgentResponse({
      sent: {
        request: { method: 'GET', url: url.toString(), headers: {} },
        response: {
          status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}',
          isBinary: false, timeMs: 1, sizeBytes: 2
        },
        timeline: []
      },
      assertions: [],
      extracts: [],
      secrets: [quoted, spaced]
    });
    assert.strictEqual(JSON.stringify(shaped.url).includes(spaced), false);
    assert.strictEqual(JSON.stringify(shaped.url).includes('s3cret+value'), false);
    assert.strictEqual(JSON.stringify(shaped.url).includes(quoted), false);
    assert.strictEqual(JSON.stringify(shaped.url).includes('p%40ss%22word'), false);
  });

  await test('review results scrub secret refs and cookie headers', async () => {
    const password = 'p"ass word';
    const cookie = 'session=cookie-secret-value';
    const h = await harness(async (req) => ({
      request: { method: req.method, url: req.url, headers: {} },
      response: {
        status: 200, statusText: 'OK', headers: {},
        bodyText: JSON.stringify({ note: password, cookie }),
        isBinary: false, timeMs: 1, sizeBytes: 2
      },
      timeline: []
    }));
    const col = await h.store.addCollection('Local');
    const saved = request('Login', 'http://127.0.0.1:9/login', {
      type: 'basic',
      basic: { username: 'ada', password: 'secret:sec-pw' }
    });
    await h.store.addChild(col.root.id, saved);
    h.secrets.set('sec-pw', password);
    const staged = h.bridge.stageDraft({
      schemaVersion: 'puffin.draftBundle.v1',
      bundleId: 'review-secrets',
      targetCollection: { id: col.id },
      cases: [{
        caseKey: 'create',
        name: 'Create',
        operation: 'update',
        existingRequestId: saved.id,
        method: 'GET',
        url: 'http://127.0.0.1:9/items',
        headers: [{ key: 'Cookie', value: cookie }],
        authRef: `request:${saved.id}`
      }]
    }) as { ok: boolean; draftId: string };
    assert.strictEqual(staged.ok, true, JSON.stringify(staged));
    await h.bridge.acknowledge(staged.draftId);
    const result = await h.bridge.run(staged.draftId);
    const shown = JSON.stringify(result);
    assert.strictEqual(shown.includes(password), false, shown);
    assert.strictEqual(shown.includes(cookie), false, shown);
    assert.strictEqual(h.sends, 1);
  });

  await test('approved:true is rejected and does not stage', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const raw = sampleBundle(col.id, 'http://127.0.0.1:9/x') as Record<string, unknown>;
    raw.approved = true;
    const staged = h.bridge.stageDraft(raw);
    assert.strictEqual(staged.ok, false);
    assert.strictEqual(h.bridge.latestDraftId(), undefined);
    const nested = sampleBundle(col.id, 'http://127.0.0.1:9/x') as { cases: Record<string, unknown>[] };
    nested.cases[0].approved = true;
    assert.strictEqual(h.bridge.stageDraft(nested).ok, false);
  });

  await test('required inputs disable Run until they are filled', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const staged = h.bridge.stageDraft({
      ...sampleBundle(col.id, 'http://127.0.0.1:9/items/{{input.itemId}}'),
      inputs: [{ key: 'itemId', required: true }]
    }) as { ok: boolean; draftId: string; unresolvedInputs: { key: string }[] };
    assert.deepStrictEqual(staged.unresolvedInputs.map(item => item.key), ['itemId']);
    await h.bridge.acknowledge(staged.draftId);
    const blocked = await h.bridge.panelState(staged.draftId);
    assert.strictEqual(blocked?.runEnabled, false);
    const denied = await h.bridge.run(staged.draftId);
    assert.strictEqual(denied.status, 'unresolved-inputs');
    assert.strictEqual(h.sends, 0);
    await h.bridge.updateInput(staged.draftId, 'itemId', '42');
    const open = await h.bridge.panelState(staged.draftId);
    assert.strictEqual(open?.runEnabled, true);
    assert.strictEqual(JSON.stringify(h.bridge.reviewStatus(String(staged && (staged as { reviewId?: string }).reviewId))).includes('42'), false);
  });

  await test('context and results never include secrets', async () => {
    const h = await harness();
    const env = await h.store.addEnvironment('local', [{ key: 'tenant', value: 'acme', enabled: true }]);
    h.store.setSecrets(env, [{ id: 'sec1', key: 'apiToken' }]);
    await h.store.updateEnvironment(env);
    h.secrets.set('sec1', SECRET);
    await h.store.saveActiveEnvironment(env.id);
    const col = await h.store.addCollection('Local');
    const login = request('Login', 'http://127.0.0.1:9/login', {
      type: 'bearer', bearer: { token: SECRET }
    });
    login.headers = [{ key: 'X-Trace', value: SECRET }];
    login.body = { mode: 'json', text: SECRET };
    await h.store.addChild(col.root.id, login);
    const ctx = await h.bridge.context();
    const ctxJson = JSON.stringify(ctx);
    assert.strictEqual(ctxJson.includes(SECRET), false);
    const listed = (ctx.requests as { headerNames: string[]; url: string }[]);
    assert.ok(listed.some(item => item.headerNames.includes('X-Trace') && item.url.includes('/login')));
    const names = ctx.variables as { name: string; secret: boolean }[];
    assert.ok(names.some(item => item.name === 'apiToken' && item.secret === true));
    assert.ok(names.some(item => item.name === 'tenant' && item.secret === false));
    const catalog = h.bridge.listRequests(col.id);
    assert.strictEqual(JSON.stringify(catalog).includes(SECRET), false);
    assert.strictEqual((ctx.tenant as { value: string }).value, 'acme');
    const refs = ctx.authRefs as { ref: string; secret?: boolean }[];
    assert.ok(refs.some(ref => ref.ref === `env-secret:${env.id}:sec1` && ref.secret === true));
    assert.ok(refs.some(ref => ref.ref.startsWith('request:')));
    assert.ok((ctx.collections as { revision: string }[])[0].revision);
  });

  await test('Apply preserves unrelated data and syncs memory with disk', async () => {
    const h = await harness();
    const keep = await h.store.addCollection('Keep');
    (keep as { customFlag?: number }).customFlag = 1;
    const target = await h.store.addCollection('Local');
    (target as { customFlag?: number }).customFlag = 2;
    const sibling = request('Sibling', 'http://127.0.0.1:9/keep');
    sibling.scripts = { test: [{ code: 'pm.test("x", function() {})' }] };
    (sibling as { extra?: string }).extra = 'stay';
    await h.store.addChild(target.root.id, sibling);
    const env = await h.store.addEnvironment('local');
    await h.store.pushHistory({
      id: 'hist1', requestName: 'old', method: 'GET', url: 'http://127.0.0.1/old',
      status: 200, statusText: 'OK', ok: true, timeMs: 1, sizeBytes: 1, at: 1
    });
    const beforeKeep = JSON.stringify(h.store.findCollection(keep.id));
    const staged = h.bridge.stageDraft(sampleBundle(target.id, 'http://127.0.0.1:9/new')) as { draftId: string };
    await h.bridge.acknowledge(staged.draftId);
    const applied = await h.bridge.apply(staged.draftId);
    assert.strictEqual(applied.ok, true, JSON.stringify(applied));
    assert.strictEqual(h.store.findCollection(keep.id) && JSON.stringify(h.store.findCollection(keep.id)), beforeKeep);
    assert.strictEqual((h.store.findCollection(target.id) as { customFlag?: number }).customFlag, 2);
    const kids = h.store.findCollection(target.id)!.root.children;
    assert.strictEqual(kids.length, 2);
    const savedSibling = kids.find(node => node.name === 'Sibling') as TLRequest & { extra?: string };
    assert.strictEqual(savedSibling.extra, 'stay');
    assert.ok(savedSibling.scripts?.test?.length);
    const created = kids.find(node => node.name === 'Create') as TLRequest;
    assert.strictEqual(created.scripts, undefined);
    assert.ok(Array.isArray(created.assertions));
    assert.strictEqual(h.store.history.length, 1);
    assert.strictEqual(h.store.environments[0].id, env.id);

    const reloaded = new Store(new SingleFileAdapter(() => h.file));
    await reloaded.load();
    assert.strictEqual(reloaded.collections.length, 2);
    assert.strictEqual((reloaded.findCollection(target.id) as { customFlag?: number }).customFlag, 2);
    assert.strictEqual(reloaded.findCollection(target.id)!.root.children.length, 2);
    assert.strictEqual(reloaded.history.length, 1);
    assert.strictEqual(reloaded.findCollection(keep.id)!.name, 'Keep');
  });

  await test('Apply detects conflicts and does not overwrite concurrent edits', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const existing = request('Item', 'http://127.0.0.1:9/original');
    await h.store.addChild(col.root.id, existing);
    const other = request('Other', 'http://127.0.0.1:9/other');
    await h.store.addChild(col.root.id, other);
    const revision = (await h.bridge.context()).collections as { id: string; revision: string }[];
    const base = revision.find(item => item.id === col.id)!.revision;
    const staged = h.bridge.stageDraft({
      ...sampleBundle(col.id, 'http://127.0.0.1:9/proposed'),
      baseRevision: base,
      cases: [{
        caseKey: 'update-item',
        name: 'Item',
        operation: 'update',
        existingRequestId: existing.id,
        method: 'GET',
        url: 'http://127.0.0.1:9/proposed'
      }]
    }) as { ok: boolean; draftId: string };
    assert.strictEqual(staged.ok, true, JSON.stringify(staged));
    existing.url = 'http://127.0.0.1:9/user-edit';
    await h.store.updateRequest(existing);
    const denied = await h.bridge.apply(staged.draftId);
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(denied.conflict, true);
    assert.strictEqual(h.store.findRequest(existing.id)!.req.url, 'http://127.0.0.1:9/user-edit');
    const blocked = await h.bridge.apply(staged.draftId, { rebase: true });
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(h.store.findRequest(existing.id)!.req.url, 'http://127.0.0.1:9/user-edit');
    const accepted = await h.bridge.apply(staged.draftId, { rebase: true, overwriteCaseKeys: ['update-item'] });
    assert.strictEqual(accepted.ok, true, JSON.stringify(accepted));
    assert.strictEqual(h.store.findRequest(existing.id)!.req.url, 'http://127.0.0.1:9/proposed');
    assert.strictEqual(h.store.findRequest(other.id)!.req.url, 'http://127.0.0.1:9/other');
  });

  await test('re-staging preserves user edits and does not duplicate requests', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const first = h.bridge.stageDraft(sampleBundle(col.id, 'http://127.0.0.1:9/a')) as { draftId: string; revision: number };
    await h.bridge.updateCase(first.draftId, 'create', { url: 'http://127.0.0.1:9/user' });
    const second = h.bridge.stageDraft(sampleBundle(col.id, 'http://127.0.0.1:9/agent')) as {
      draftId: string; revision: number; preservedUserEdits: string[];
    };
    assert.strictEqual(second.draftId, first.draftId);
    assert.strictEqual(second.revision, 2);
    assert.deepStrictEqual(second.preservedUserEdits, ['create']);
    const state = await h.bridge.panelState(first.draftId);
    const cases = state?.cases as { url: string; diffFields: string[] }[];
    assert.strictEqual(cases[0].url, 'http://127.0.0.1:9/user');
    assert.ok(cases[0].diffFields.includes('url'));
    await h.bridge.acknowledge(first.draftId);
    const applied = await h.bridge.apply(first.draftId);
    assert.strictEqual(applied.ok, true, JSON.stringify(applied));
    const saved = h.store.findCollection(col.id)!.root.children[0] as TLRequest;
    assert.strictEqual(h.store.findCollection(col.id)!.root.children.length, 1);
    assert.strictEqual(saved.url, 'http://127.0.0.1:9/user');
    await h.bridge.updateCase(first.draftId, 'create', { url: 'http://127.0.0.1:9/user-2' });
    await h.bridge.apply(first.draftId);
    const savedAgain = h.store.findCollection(col.id)!.root.children[0] as TLRequest;
    assert.strictEqual(h.store.findCollection(col.id)!.root.children.length, 1);
    assert.strictEqual(savedAgain.url, 'http://127.0.0.1:9/user-2');
  });

  await test('Run sends the edited snapshot once, without scripts, redirects, or retries', async () => {
    const hits: { url?: string; body: string; auth?: string }[] = [];
    let secretHits = 0;
    let failHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/secret') {
        secretHits += 1;
        res.writeHead(200);
        res.end('secret');
        return;
      }
      if (req.url === '/fail') {
        failHits += 1;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        hits.push({
          url: req.url,
          body: Buffer.concat(chunks).toString('utf8'),
          auth: req.headers.authorization
        });
        if (req.url === '/missing') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, id: 'abc' }));
          return;
        }
        res.writeHead(req.url === '/redirect' ? 302 : 200, {
          'content-type': 'application/json',
          Location: '/secret'
        });
        const echoed = req.headers.authorization?.replace(/^Bearer /, '') || '';
        res.end(JSON.stringify({ ok: true, id: 'abc', token: echoed, note: 'x'.repeat(2000) }));
      });
    });
    await listen(server);
    const port = (server.address() as { port: number }).port;
    try {
      const h = await harness(realSend);
      const env = await h.store.addEnvironment('local');
      h.store.setSecrets(env, [{ id: 'sec1', key: 'apiToken' }]);
      await h.store.updateEnvironment(env);
      h.secrets.set('sec1', SECRET);
      await h.store.saveActiveEnvironment(env.id);
      const col = await h.store.addCollection('Local');
      const login = request('Login', `http://127.0.0.1:${port}/login`, {
        type: 'bearer', bearer: { token: SECRET }
      });
      login.scripts = { preRequest: [{ code: 'pm.variables.set("nope", "1");' }] };
      await h.store.addChild(col.root.id, login);

      const staged = h.bridge.stageDraft({
        schemaVersion: 'puffin.draftBundle.v1',
        bundleId: 'run-1',
        targetCollection: { id: col.id },
        cases: [{
          caseKey: 'create',
          name: 'Create',
          operation: 'update',
          existingRequestId: login.id,
          method: 'POST',
          url: `http://127.0.0.1:${port}/items`,
          headers: [{ key: 'Authorization', value: `Bearer ${SECRET}` }, { key: 'X-Trace', value: 'yes' }],
          body: { mode: 'json', text: '{"n":1}' },
          authRef: `env-secret:${env.id}:sec1`,
          expected: { status: 200, checks: [{ pointer: '/id', op: 'equals', value: 'abc' }] }
        }]
      }) as { ok: boolean; draftId: string; reviewId: string };
      assert.strictEqual(staged.ok, true, JSON.stringify(staged));
      await h.bridge.updateCase(staged.draftId, 'create', { bodyText: '{"n":2}' });
      await h.bridge.acknowledge(staged.draftId);
      const preview = (await h.bridge.panelState(staged.draftId))?.curls as { command: string }[];
      assert.strictEqual(preview[0].command.includes(SECRET), false);
      assert.strictEqual(preview[0].command.includes('Bearer'), false);

      const result = await h.bridge.run(staged.draftId) as {
        ok: boolean; runId: string; status: string; cases: { httpStatus?: number; preview?: string; assertions: { pass: boolean }[] }[];
      };
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.status, 'passed');
      assert.strictEqual(hits.length, 1);
      assert.strictEqual(hits[0].body, '{"n":2}');
      assert.strictEqual(hits[0].url, '/items');
      assert.strictEqual(hits[0].auth, `Bearer ${SECRET}`);
      assert.ok(result.cases[0].assertions.every(item => item.pass));
      assert.strictEqual(result.cases[0].preview!.includes(SECRET), false);
      assert.ok((result.cases[0].preview || '').length <= 481);
      const stored = h.bridge.runResult(result.runId);
      assert.strictEqual(JSON.stringify(stored).includes(SECRET), false);
      assert.strictEqual(JSON.stringify(h.bridge.reviewStatus(staged.reviewId)).includes(SECRET), false);
      assert.strictEqual(h.lastReq?.scripts, undefined);
      const applied = await h.bridge.apply(staged.draftId);
      assert.strictEqual(applied.ok, true, JSON.stringify(applied));
      const saved = h.store.findRequest(login.id)!.req;
      assert.strictEqual(saved.scripts, undefined);
      assert.strictEqual(JSON.stringify(saved).includes(SECRET), false);
      assert.strictEqual(saved.auth?.bearer?.token, '{{apiToken}}');

      const denied = await h.bridge.run(staged.draftId, { approved: true });
      assert.strictEqual(denied.status, 'stale-approval');
      assert.strictEqual(hits.length, 1);

      h.secrets.set('sec1', SECRET + '-rotated');
      const stale = await h.bridge.run(staged.draftId);
      assert.strictEqual(stale.status, 'stale-approval');
      assert.strictEqual(hits.length, 1);

      await h.bridge.acknowledge(staged.draftId);
      await h.bridge.updateCase(staged.draftId, 'create', { url: `http://127.0.0.1:${port}/redirect`, bodyText: '' });
      const redirected = await h.bridge.run(staged.draftId) as { status: string; cases: { httpStatus?: number; status: string }[] };
      assert.strictEqual(secretHits, 0);
      assert.strictEqual(redirected.cases[0].httpStatus, 302);

      await h.bridge.updateCase(staged.draftId, 'create', { url: `http://127.0.0.1:${port}/fail` });
      const failed = await h.bridge.run(staged.draftId) as { status: string };
      assert.strictEqual(failHits, 1);
      assert.strictEqual(failed.status, 'assertion-failed');

      await h.bridge.updateCase(staged.draftId, 'create', {
        url: `http://127.0.0.1:${port}/missing`,
        expectedStatus: '404'
      });
      const missing = await h.bridge.run(staged.draftId) as { status: string; cases: { httpStatus?: number; status: string }[] };
      assert.strictEqual(missing.status, 'passed');
      assert.strictEqual(missing.cases[0].httpStatus, 404);
      assert.notStrictEqual(missing.cases[0].status, 'transport-error');
    } finally {
      server.close();
    }
  });

  await test('non-local URLs and transport errors are distinct and send nothing unsafe', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const staged = h.bridge.stageDraft(sampleBundle(col.id, 'https://example.com/v1/items')) as { draftId: string };
    await h.bridge.acknowledge(staged.draftId);
    const blocked = await h.bridge.run(staged.draftId);
    assert.strictEqual(blocked.status, 'blocked-url');
    assert.strictEqual(h.sends, 0);

    const closed = http.createServer((_req, res) => { res.end(); });
    await listen(closed);
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const live = await harness(realSend);
    const liveCol = await live.store.addCollection('Local');
    const again = live.bridge.stageDraft({
      ...sampleBundle(liveCol.id, `http://127.0.0.1:${port}/down`),
      bundleId: 'down'
    }) as { ok: boolean; draftId: string };
    assert.strictEqual(again.ok, true, JSON.stringify(again));
    await live.bridge.acknowledge(again.draftId);
    const transport = await live.bridge.run(again.draftId) as { status: string; cases: { status: string }[] };
    assert.strictEqual(transport.status, 'transport-error');
    assert.strictEqual(transport.cases[0].status, 'transport-error');
  });

  await test('stale environment blocks Run before any send', async () => {
    const h = await harness();
    const first = await h.store.addEnvironment('one', [{ key: 'host', value: '127.0.0.1', enabled: true }]);
    const second = await h.store.addEnvironment('two', [{ key: 'host', value: '127.0.0.1', enabled: true }]);
    await h.store.saveActiveEnvironment(first.id);
    const col = await h.store.addCollection('Local');
    const staged = h.bridge.stageDraft(sampleBundle(col.id, 'http://{{host}}:9/x')) as { draftId: string };
    await h.bridge.acknowledge(staged.draftId);
    await h.store.saveActiveEnvironment(second.id);
    const stale = await h.bridge.run(staged.draftId);
    assert.strictEqual(stale.status, 'stale-approval');
    assert.strictEqual(h.sends, 0);
  });

  await test('reviewDraft opens the panel only for the current revision', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const staged = h.bridge.stageDraft(sampleBundle(col.id, 'http://127.0.0.1:9/x')) as { draftId: string; revision: number; reviewId: string };
    const mismatch = await h.bridge.reviewDraft(staged.draftId, staged.revision + 1);
    assert.strictEqual(mismatch.ok, false);
    assert.strictEqual(h.opened, 0);
    const opened = await h.bridge.reviewDraft(staged.draftId, staged.revision);
    assert.strictEqual(opened.ok, true);
    assert.strictEqual(h.opened, 1);
    assert.strictEqual(h.bridge.reviewStatus(staged.reviewId).status, 'pending');
  });

  await test('capabilities describe the bundle contract', async () => {
    const h = await harness();
    const caps = h.bridge.capabilities();
    assert.strictEqual(caps.schemaVersion, 'puffin.draftBundle.v1');
    assert.strictEqual((caps.limits as { agentApproval: boolean }).agentApproval, false);
    assert.strictEqual((caps.limits as { redirects: boolean }).redirects, false);
    assert.ok((caps.checks as string[]).includes('equals'));
    assert.ok((caps.bodyTypes as string[]).includes('multipart'));
    assert.ok((caps.snippetLanguages as string[]).includes('python-requests'));
    const workflow = caps.workflow as string[];
    assert.ok(workflow.some(step => step.includes('puffin_draftFromChanges') && step.includes('puffin_listRequests')));
    assert.ok(workflow.some(step => step.includes('puffin_runRequest') && step.includes('not saved')));
    assert.ok(workflow.some(step => step.includes('client credentials') && step.includes('SigV4')));
    assert.ok(workflow.some(step => step.includes('<SECRET>') && step.includes('extracts')));
    assert.ok(workflow.some(step => step.includes('database')));
  });

  await test('request code redacts secrets even when includeSecrets is set', async () => {
    const h = await harness();
    const env = await h.store.addEnvironment('dev', [{ key: 'host', value: 'api.example.com', enabled: true }]);
    env.secretVariables = [{ id: 'sec1', key: 'apiToken' }];
    await h.store.updateEnvironment(env);
    h.secrets.set('sec1', SECRET);
    await h.store.saveActiveEnvironment(env.id);
    const col = await h.store.addCollection('Local');
    const saved = request('Create', 'https://{{host}}/v1/{{apiToken}}', { type: 'bearer', bearer: { token: '{{apiToken}}' } });
    saved.method = 'POST';
    saved.headers = [{ key: 'X-Token', value: '{{apiToken}}', enabled: true }];
    saved.body = { mode: 'json', text: '{"t":"{{apiToken}}"}' };
    await h.store.addChild(col.root.id, saved);
    const result = await h.bridge.requestCode({
      requestId: saved.id,
      language: 'node-axios',
      includeSecrets: true
    }) as { ok: boolean; code: string; secretsIncluded: boolean; warnings: string[] };
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.secretsIncluded, false);
    assert.strictEqual(JSON.stringify(result).includes(SECRET), false);
    assert.ok(result.code.includes('<SECRET:apiToken>'));
    assert.ok(result.code.includes('api.example.com'));
    const missing = await h.bridge.requestCode({ requestId: 'nope', language: 'curl' });
    assert.strictEqual(missing.ok, false);
  });

  await test('Apply saves draft checks as request assertions', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const bundle = sampleBundle(col.id, 'http://127.0.0.1:9/items');
    (bundle.cases as Record<string, unknown>[])[0].expected = {
      status: 201,
      checks: [{ pointer: '/id', op: 'exists' }]
    };
    const staged = h.bridge.stageDraft(bundle) as { draftId: string };
    await h.bridge.updateCase(staged.draftId, 'create', { checksText: 'exists /id\nequals /n 2' });
    await h.bridge.acknowledge(staged.draftId);
    const applied = await h.bridge.apply(staged.draftId);
    assert.strictEqual(applied.ok, true, JSON.stringify(applied));
    const saved = h.store.findCollection(col.id)!.root.children.find(node => node.name === 'Create') as TLRequest;
    assert.ok(saved.assertions?.some(row => row.status === 201));
    assert.ok(saved.assertions?.some(row => row.op === 'exists' && row.pointer === '/id'));
    assert.ok(saved.assertions?.some(row => row.op === 'equals' && row.pointer === '/n'));
  });

  await test('confirmation skips localhost by default and asks for every other host', () => {
    assert.strictEqual(isFreeLocalUrl('http://127.0.0.1:9/a'), true);
    assert.strictEqual(isFreeLocalUrl('http://localhost/a'), true);
    assert.strictEqual(isFreeLocalUrl('http://[::1]/a'), true);
    assert.strictEqual(isFreeLocalUrl('https://127.0.0.1/a'), true);
    assert.strictEqual(isFreeLocalUrl('http://127.0.0.2/a'), false);
    assert.strictEqual(isFreeLocalUrl('http://api.localhost/a'), false);
    assert.strictEqual(isFreeLocalUrl('https://example.com/a'), false);
    assert.strictEqual(isFreeLocalUrl('http://user:pass@127.0.0.1/a'), false);
    assert.strictEqual(shouldConfirmRequest('http://localhost:3000/users', true), false);
    assert.strictEqual(shouldConfirmRequest('http://127.0.0.1/users', true), false);
    assert.strictEqual(shouldConfirmRequest('http://[::1]/users', true), false);
    assert.strictEqual(shouldConfirmRequest('http://127.0.0.1/users', false), true);
    assert.strictEqual(shouldConfirmRequest('https://example.com/users', true), true);
  });

  await test('puffin_runRequest sends with unsaved overrides, masks, caps, and records history', async () => {
    const seen: { url?: string; tenant?: string; trace?: string; auth?: string }[] = [];
    const server = http.createServer((req, res) => {
      seen.push({
        url: req.url,
        tenant: req.headers['x-tenant'] as string | undefined,
        trace: req.headers['x-trace'] as string | undefined,
        auth: req.headers.authorization
      });
      const body = JSON.stringify({
        id: 'user-42',
        token: SECRET,
        note: `echo ${SECRET}`,
        pad: 'x'.repeat(40_000)
      });
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'req-9',
        'x-token': SECRET
      });
      res.end(body);
    });
    await listen(server);
    const port = (server.address() as { port: number }).port;
    try {
      const h = await harness(realSend, { history: true });
      const other = await h.store.addEnvironment('other', [{ key: 'base', value: 'http://127.0.0.1:1', enabled: true }]);
      const local = await h.store.addEnvironment('local', [
        { key: 'base', value: `http://127.0.0.1:${port}`, enabled: true },
        { key: 'tenant', value: 'stored-tenant', enabled: true }
      ]);
      h.store.setSecrets(local, [{ id: 'sec1', key: 'apiToken' }]);
      await h.store.updateEnvironment(local);
      h.secrets.set('sec1', SECRET);
      await h.store.saveActiveEnvironment(other.id);
      const col = await h.store.addCollection('Local');
      const saved = request('Get user', '{{base}}/users/{id}', { type: 'bearer', bearer: { token: '{{apiToken}}' } });
      saved.headers = [
        { key: 'X-Tenant', value: 'stored', enabled: true },
        { key: 'X-Trace', value: '{{trace}}', enabled: true }
      ];
      saved.assertions = [{ status: 200, enabled: true }];
      saved.extracts = [{ id: 'ex1', name: 'userId', path: '/id', scope: 'environment', source: 'json', enabled: true }];
      await h.store.addChild(col.root.id, saved);
      const beforeReq = JSON.stringify(h.store.findRequest(saved.id)!.req);
      const beforeEnv = JSON.stringify(h.store.findEnvironment(local.id));
      const beforeActive = h.store.activeEnvironmentId;

      const remotePrep = await h.bridge.prepareRunRequest(
        { requestId: saved.id, env: 'local', variables: { base: 'https://example.com' } },
        { autoAllowLocalhost: true }
      );
      assert.ok(remotePrep.confirmationMessages);
      assert.ok(remotePrep.confirmationMessages!.message.includes('example.com'));
      assert.strictEqual(h.sends, 0);

      const localPrep = await h.bridge.prepareRunRequest(
        { requestId: saved.id, env: 'local', pathParams: { id: '42' } },
        { autoAllowLocalhost: true }
      );
      assert.strictEqual(localPrep.confirmationMessages, undefined);
      assert.ok(localPrep.invocationMessage.includes('Get user'));
      const forced = await h.bridge.prepareRunRequest(
        { requestId: saved.id, env: 'local', pathParams: { id: '42' } },
        { autoAllowLocalhost: false }
      );
      assert.ok(forced.confirmationMessages);
      assert.strictEqual(h.sends, 0);

      const tokenCol = await h.store.addCollection('OAuth confirm');
      const externalToken = request('External token', 'http://127.0.0.1/api', {
        type: 'oauth2',
        oauth2: {
          grantType: 'client_credentials',
          accessTokenUrl: 'https://{{tokenHost}}/token',
          clientId: 'agent-app',
          clientSecret: 'secret:sec-client'
        }
      });
      await h.store.addChild(tokenCol.root.id, externalToken);
      const tokenPrep = await h.bridge.prepareRunRequest(
        { requestId: externalToken.id, variables: { tokenHost: 'auth.example' } },
        { autoAllowLocalhost: true }
      );
      assert.ok(tokenPrep.confirmationMessages, JSON.stringify(tokenPrep));
      assert.ok(tokenPrep.confirmationMessages!.message.includes('auth.example'));
      assert.strictEqual(h.sends, 0);

      const localToken = request('Local token', 'http://127.0.0.1/api', {
        type: 'oauth2',
        oauth2: {
          grantType: 'client_credentials',
          accessTokenUrl: 'http://127.0.0.1/token',
          clientId: 'agent-app',
          clientSecret: 'secret:sec-client'
        }
      });
      await h.store.addChild(tokenCol.root.id, localToken);
      const quietToken = await h.bridge.prepareRunRequest(
        { requestId: localToken.id },
        { autoAllowLocalhost: true }
      );
      assert.strictEqual(quietToken.confirmationMessages, undefined);

      const result = await h.bridge.runRequest({
        id: saved.id,
        env: 'local',
        pathParams: { id: '42' },
        variables: { trace: 't-1' },
        headers: { 'X-Tenant': 'acme' }
      }) as {
        ok: boolean;
        runId: string;
        status: string;
        httpStatus: number;
        timing: { durationMs: number };
        headers: Record<string, string>;
        body: { json?: unknown; text: string; truncated: boolean; bytes: number };
        extracts: { name: string; value: string }[];
        assertions: { name: string; pass: boolean }[];
        url: string;
      };
      assert.strictEqual(result.ok, true, JSON.stringify(result));
      assert.strictEqual(result.status, 'passed');
      assert.strictEqual(result.httpStatus, 200);
      assert.ok(result.timing.durationMs >= 0);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].url, '/users/42');
      assert.strictEqual(seen[0].tenant, 'acme');
      assert.strictEqual(seen[0].trace, 't-1');
      assert.strictEqual(seen[0].auth, `Bearer ${SECRET}`);
      assert.strictEqual(result.body.truncated, true);
      assert.ok(result.body.bytes > AGENT_BODY_CAP);
      assert.ok(Buffer.byteLength(result.body.text, 'utf8') <= AGENT_BODY_CAP);
      assert.strictEqual(result.body.json, undefined);
      assert.ok(result.body.text.includes('<SECRET>'));
      assert.strictEqual(JSON.stringify(result).includes(SECRET), false);
      assert.strictEqual(result.headers['x-request-id'], 'req-9');
      assert.strictEqual(result.headers['x-token'], '<SECRET>');
      assert.ok(String(result.headers['content-type']).includes('json'));
      assert.deepStrictEqual(result.extracts, [{ name: 'userId', value: 'user-42', scope: 'environment', source: 'json' }]);
      assert.ok(result.assertions.every(item => item.pass));
      assert.ok(result.url.includes('/users/42'));
      const again = h.bridge.runResult(result.runId);
      assert.strictEqual(again.status, 'passed');
      assert.strictEqual(JSON.stringify(again).includes(SECRET), false);
      assert.strictEqual(JSON.stringify(h.store.findRequest(saved.id)!.req), beforeReq);
      assert.strictEqual(JSON.stringify(h.store.findEnvironment(local.id)), beforeEnv);
      assert.strictEqual(h.store.activeEnvironmentId, beforeActive);
      assert.strictEqual(h.store.findEnvironment(local.id)!.variables.find(item => item.key === 'tenant')!.value, 'stored-tenant');
      assert.strictEqual(h.store.findEnvironment(local.id)!.variables.some(item => item.key === 'userId'), false);
      assert.ok(h.store.history.some(entry => entry.requestId === saved.id && entry.status === 200));
      assert.ok(h.runHistory && h.runHistory.entries(saved.id).length === 1);

      const childrenBefore = h.store.findCollection(col.id)!.root.children.length;
      const staged = h.bridge.stageDraft({
        schemaVersion: 'puffin.draftBundle.v1',
        bundleId: 'draft-run',
        targetCollection: { id: col.id },
        inputs: [{ key: 'itemId', required: true }],
        cases: [{
          caseKey: 'created',
          name: 'Created',
          method: 'GET',
          url: `http://127.0.0.1:${port}/items/{{input.itemId}}`
        }]
      }) as { ok: boolean; draftId: string; reviewId: string };
      assert.strictEqual(staged.ok, true, JSON.stringify(staged));
      const drafted = await h.bridge.runRequest({ draftId: staged.draftId, pathParams: { itemId: '7' } }) as { status: string; httpStatus: number };
      assert.strictEqual(drafted.status, 'passed', JSON.stringify(drafted));
      assert.strictEqual(drafted.httpStatus, 200);
      assert.ok(seen.some(hit => hit.url === '/items/7'));
      assert.strictEqual(h.store.findCollection(col.id)!.root.children.length, childrenBefore);
      const state = await h.bridge.panelState(staged.draftId);
      const inputs = state?.inputs as { key: string; value: string }[];
      assert.strictEqual(inputs.find(item => item.key === 'itemId')!.value, '');
      assert.strictEqual(h.bridge.reviewStatus(staged.reviewId).status, 'pending');
    } finally {
      server.close();
    }
  });

  await test('puffin_runRequest fetches client credentials, signs SigV4, and masks Authorization', async () => {
    const hits: { url?: string; authorization?: string; grant?: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const url = req.url || '';
        const body = Buffer.concat(chunks).toString('utf8');
        const grant = new URLSearchParams(body).get('grant_type') || '';
        const authorization = req.headers.authorization || '';
        hits.push({ url, authorization, grant });
        if (url.startsWith('/token')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'access-agent-1', expires_in: 3600, token_type: 'bearer' }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          authorization
        });
        res.end(JSON.stringify({ echo: authorization, note: 'ok' }));
      });
    });
    await listen(server);
    const port = (server.address() as { port: number }).port;
    const tokenStore = new Map<string, string>();
    try {
      let bridgeSecrets = new Map<string, string>();
      const h = await harness(async (req, ctx) => sendRequest(req, {
        ...agentSendOptions({
          timeoutMs: 2000,
          cookieJar: { headerFor: () => undefined, storeFromResponse: () => {} } as never,
          varEngine: new VarEngine(() => [], async () => undefined, () => null),
          vars: ctx.vars,
          signal: ctx.signal
        }),
        requestId: req.id,
        tokenStore: {
          get: async (key) => tokenStore.get(key),
          store: async (key, value) => { tokenStore.set(key, value); }
        },
        secretGet: async (id) => bridgeSecrets.get(id)
      }), { history: false });
      bridgeSecrets = h.secrets;
      const local = await h.store.addEnvironment('local', [
        { key: 'base', value: `http://127.0.0.1:${port}`, enabled: true },
        { key: 'accessKeyId', value: 'AKIDEXAMPLE', enabled: true }
      ]);
      h.store.setSecrets(local, [{ id: 'sec-aws', key: 'awsSecret' }]);
      local.auth = {
        type: 'awssigv4',
        awssigv4: {
          accessKeyId: '{{accessKeyId}}',
          secretAccessKey: '{{awsSecret}}',
          region: 'us-east-1',
          service: 'service'
        }
      };
      await h.store.updateEnvironment(local);
      h.secrets.set('sec-client', 'agent-client-secret');
      h.secrets.set('sec-aws', 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY');
      await h.store.saveActiveEnvironment(local.id);
      const col = await h.store.addCollection('Auth');
      const token = request('Token', '{{base}}/api', {
        type: 'oauth2',
        oauth2: {
          grantType: 'client_credentials',
          accessTokenUrl: `http://127.0.0.1:${port}/token`,
          clientId: 'agent-app',
          clientSecret: 'secret:sec-client',
          scope: 'read'
        }
      });
      const signed = request('Signed', '{{base}}/signed', { type: 'inherit' });
      await h.store.addChild(col.root.id, token);
      await h.store.addChild(col.root.id, signed);
      const before = JSON.stringify(h.store.findRequest(token.id)!.req);

      const oauth = await h.bridge.runRequest({ requestId: token.id, env: 'local' }) as {
        status: string;
        httpStatus: number;
        headers: Record<string, string>;
        body: { json?: { echo?: string } };
      };
      assert.strictEqual(oauth.status, 'passed', JSON.stringify(oauth));
      assert.strictEqual(oauth.httpStatus, 200);
      assert.strictEqual(hits.filter(hit => hit.grant === 'client_credentials').length, 1);
      assert.ok(hits.some(hit => hit.authorization === 'Bearer access-agent-1'));
      assert.strictEqual(oauth.headers.authorization, '<SECRET>');
      assert.strictEqual(oauth.body.json && oauth.body.json.echo, '<SECRET>');
      assert.strictEqual(JSON.stringify(oauth).includes('access-agent-1'), false);
      assert.strictEqual(JSON.stringify(oauth).includes('agent-client-secret'), false);

      const again = await h.bridge.runRequest({ requestId: token.id, env: 'local' }) as { status: string };
      assert.strictEqual(again.status, 'passed', JSON.stringify(again));
      assert.strictEqual(hits.filter(hit => hit.grant === 'client_credentials').length, 1);
      assert.strictEqual(JSON.stringify(h.store.findRequest(token.id)!.req), before);

      const sig = await h.bridge.runRequest({ requestId: signed.id, env: 'local' }) as {
        status: string;
        headers: Record<string, string>;
        body: { json?: { echo?: string } };
      };
      assert.strictEqual(sig.status, 'passed', JSON.stringify(sig));
      const signedHit = hits.find(hit => hit.url === '/signed');
      const signedAuthorization = signedHit?.authorization || '';
      assert.ok(signedAuthorization.startsWith('AWS4-HMAC-SHA256'), JSON.stringify(hits));
      assert.strictEqual(signedAuthorization.includes('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'), false);
      assert.strictEqual(sig.headers.authorization, '<SECRET>');
      assert.strictEqual(sig.body.json && sig.body.json.echo, '<SECRET>');
      assert.strictEqual(JSON.stringify(sig).includes('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'), false);
      assert.strictEqual(JSON.stringify(sig).includes('AWS4-HMAC-SHA256'), false);
    } finally {
      server.close();
    }
  });
}

async function harness(send?: AgentBridgeDeps['send'], opts?: { history?: boolean }): Promise<{
  store: Store;
  file: string;
  secrets: Map<string, string>;
  bridge: AgentBridge;
  sends: number;
  opened: number;
  lastReq?: TLRequest;
  runHistory?: RunHistoryStore;
}> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'puffin-agent-'));
  const file = path.join(dir, 'puffin-data.json');
  const store = new Store(new SingleFileAdapter(() => file));
  await store.load();
  const secrets = new Map<string, string>();
  const engine = new VarEngine(
    () => store.environments,
    async (id) => secrets.get(id),
    () => store.activeEnvironmentId
  );
  const runHistory = opts?.history
    ? new RunHistoryStore({ filePath: path.join(dir, 'run-history.json'), gitignore: false })
    : undefined;
  if (runHistory) await runHistory.load();
  const state = { sends: 0, opened: 0, lastReq: undefined as TLRequest | undefined };
  const bridge = new AgentBridge({
    store,
    secretGet: async (id) => secrets.get(id),
    activeEnvironmentId: () => store.activeEnvironmentId,
    selectedCollectionId: () => store.collections[0]?.id ?? null,
    resolveVars: (col) => engine.resolve(col?.envIds ?? null),
    openReview: () => { state.opened += 1; },
    recordHistory: runHistory ? async (req, result, col) => {
      await store.pushHistory({
        id: `hist_${req.id}_${store.history.length}`,
        requestId: req.id,
        requestName: req.name,
        collectionName: col?.name,
        method: req.method,
        url: result.request.url,
        status: result.response?.status ?? 0,
        statusText: result.error ? 'ERROR' : (result.response?.statusText || ''),
        ok: !!result.response && result.response.status < 400,
        timeMs: result.response?.timeMs ?? 0,
        sizeBytes: result.response?.sizeBytes ?? 0,
        at: Date.now()
      });
      await runHistory.record(req.id, {
        status: result.response?.status,
        durationMs: result.response?.timeMs ?? 0,
        error: result.error,
        tests: result.tests
      });
    } : undefined,
    send: async (req, ctx) => {
      state.sends += 1;
      state.lastReq = req;
      if (send) return send(req, ctx);
      const result: SendResult = {
        request: { method: req.method, url: req.url, headers: {} },
        response: {
          status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}',
          isBinary: false, timeMs: 1, sizeBytes: 2
        },
        timeline: []
      };
      return result;
    }
  });
  return {
    store,
    file,
    secrets,
    bridge,
    runHistory,
    get sends() { return state.sends; },
    get opened() { return state.opened; },
    get lastReq() { return state.lastReq; }
  };
}

function realSend(req: TLRequest, ctx: { vars: Map<string, string>; signal?: AbortSignal }): Promise<SendResult> {
  const engine = new VarEngine(() => [], async () => undefined, () => null);
  return sendRequest(req, agentSendOptions({
    timeoutMs: 2000,
    cookieJar: { headerFor: () => undefined, storeFromResponse: () => {} } as never,
    varEngine: engine,
    vars: ctx.vars,
    signal: ctx.signal
  }));
}

function sampleBundle(collectionId: string, url: string): Record<string, unknown> {
  return {
    schemaVersion: 'puffin.draftBundle.v1',
    bundleId: 'bundle-1',
    targetCollection: { id: collectionId },
    cases: [{
      caseKey: 'create',
      name: 'Create',
      method: 'POST',
      url,
      body: { mode: 'json', text: '{"n":1}' }
    }]
  };
}

function request(name: string, url: string, auth?: TLRequest['auth']): TLRequest {
  return {
    id: genId(),
    kind: 'request',
    name,
    method: 'GET',
    url,
    headers: [],
    auth,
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
