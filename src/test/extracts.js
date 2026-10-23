// Response extracts: JSON paths, persistence in puffin-data.json, and runner/CLI chaining.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runExtractTests(test) {
  console.log('\n== response extracts ==');

  const { collectExtractWrites, readJsonPath, normalizeExtracts } = require('../../out/extract');
  const { applyScriptEnvironmentWrites } = require('../../out/envVars');
  const { normalizeData } = require('../../out/storage');

  const body = JSON.stringify({
    token: 'tok-123',
    user: { id: 7, 'a.b': 'dot' },
    items: [{ id: 'a' }, { id: 'b' }],
    flag: true,
    nested: { arr: [null] }
  });
  const headers = { 'content-type': 'application/json', 'x-request-id': 'req-9' };

  await test('JSON paths and headers extract the saved value', () => {
    const rules = [
      { id: '1', name: 'token', scope: 'environment', source: 'json', path: 'token' },
      { id: '2', name: 'userId', scope: 'environment', source: 'json', path: 'user.id' },
      { id: '3', name: 'first', scope: 'collection', source: 'json', path: 'items[0].id' },
      { id: '4', name: 'dotted', scope: 'environment', source: 'json', path: 'user["a.b"]' },
      { id: '5', name: 'fromPointer', scope: 'environment', source: 'json', path: '/items/1/id' },
      { id: '6', name: 'fromDollar', scope: 'environment', source: 'json', path: '$.flag' },
      { id: '7', name: 'requestId', scope: 'environment', source: 'header', path: 'X-Request-Id' },
      { id: '8', name: 'skipped', scope: 'environment', source: 'json', path: 'missing', enabled: true },
      { id: '9', name: 'off', scope: 'environment', source: 'json', path: 'token', enabled: false }
    ];
    const writes = collectExtractWrites(rules, { headers, bodyText: body });
    const byName = Object.fromEntries(writes.map(row => [row.name, row]));
    assert.strictEqual(byName.token.value, 'tok-123');
    assert.strictEqual(byName.token.scope, 'environment');
    assert.strictEqual(byName.userId.value, '7');
    assert.strictEqual(byName.first.value, 'a');
    assert.strictEqual(byName.first.scope, 'collection');
    assert.strictEqual(byName.dotted.value, 'dot');
    assert.strictEqual(byName.fromPointer.value, 'b');
    assert.strictEqual(byName.fromDollar.value, 'true');
    assert.strictEqual(byName.requestId.value, 'req-9');
    assert.strictEqual(byName.skipped, undefined);
    assert.strictEqual(byName.off, undefined);
    assert.deepStrictEqual(readJsonPath({ n: null }, 'n'), { exists: true, value: null });
    assert.strictEqual(collectExtractWrites(
      [{ id: 'n', name: 'nil', scope: 'environment', source: 'json', path: 'n' }],
      { headers: {}, bodyText: '{"n":null}' }
    )[0].value, 'null');
    assert.deepStrictEqual(collectExtractWrites(
      [{ id: 'j', name: 'token', scope: 'environment', source: 'json', path: 'token' }],
      { headers: {}, bodyText: 'not-json' }
    ), []);
  });

  await test('normalize keeps valid rules and drops corrupt ones', () => {
    const rows = normalizeExtracts([
      { name: 'token', scope: 'environment', source: 'json', path: 'token' },
      { name: 'bad name', scope: 'environment', source: 'json', path: 'x' },
      { name: 'nope', scope: 'global', source: 'json', path: 'x' },
      { name: 'h', scope: 'collection', source: 'header', path: 'ETag' },
      null
    ]);
    assert.strictEqual(rows.length, 2);
    assert.ok(rows[0].id);
    assert.strictEqual(rows[1].name, 'h');
    assert.strictEqual(rows[1].scope, 'collection');
  });

  await test('old puffin-data.json loads, and extract rules round-trip', async () => {
    const legacy = normalizeData({
      version: 1,
      activeEnvironmentId: null,
      history: [],
      environments: [],
      collections: [{
        id: 'c', name: 'C', envIds: [], createdAt: 1, updatedAt: 1,
        root: {
          id: 'root', kind: 'folder', name: '__root__', children: [
            { id: 'old', name: 'Old', method: 'GET', url: 'http://x', headers: [], createdAt: 1, updatedAt: 1 },
            { id: 'bad', name: 'Bad', method: 'GET', url: 'http://x', headers: [], extracts: 'nope', createdAt: 1, updatedAt: 1 },
            {
              id: 'ok', name: 'Ok', method: 'GET', url: 'http://x', headers: [], createdAt: 1, updatedAt: 1,
              extracts: [
                { id: 'e1', name: 'token', scope: 'environment', source: 'json', path: 'token' },
                { name: '', scope: 'environment', source: 'json', path: 'x' }
              ]
            }
          ]
        }
      }]
    });
    const kids = legacy.collections[0].root.children;
    assert.strictEqual(kids[0].extracts, undefined);
    assert.strictEqual(kids[1].extracts, undefined);
    assert.strictEqual(kids[2].extracts.length, 1);
    assert.strictEqual(kids[2].extracts[0].path, 'token');

    const fsp = fs.promises;
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'puffin-extract-'));
    const file = path.join(dir, 'puffin-data.json');
    const { Store } = require('../../out/store');
    const { SingleFileAdapter } = require('../../out/storage');
    const store = new Store(new SingleFileAdapter(() => file));
    await store.load();
    const col = await store.addCollection('Chain');
    const env = await store.addEnvironment('local', [{ key: 'base', value: 'http://local', enabled: true }]);
    await store.addEnvironment('staging', []);
    await store.addChild(col.root.id, {
      id: 'login', kind: 'request', name: 'Login', method: 'GET', url: 'http://local/login', headers: [],
      extracts: [{ id: 'e1', name: 'userId', scope: 'environment', source: 'json', path: 'user.id', enabled: true }],
      createdAt: 1, updatedAt: 1
    });
    const written = applyScriptEnvironmentWrites(store.environments, env.id, { userId: '7' }, []);
    assert.strictEqual(written.secretWrites.length, 0);
    await store.applyScriptWrites(env.id, { userId: '7' }, []);
    await store.applyCollectionVarWrites(col.id, { ticket: 'tok-123' });

    const again = new Store(new SingleFileAdapter(() => file));
    await again.load();
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
    const login = saved.collections[0].root.children.find(node => node.id === 'login');
    assert.strictEqual(login.extracts[0].path, 'user.id');
    assert.strictEqual(login.extracts[0].scope, 'environment');
    const local = again.environments.find(item => item.name === 'local');
    const staging = again.environments.find(item => item.name === 'staging');
    assert.strictEqual(local.variables.find(row => row.key === 'userId').value, '7');
    assert.strictEqual(staging.variables.find(row => row.key === 'userId').value, '');
    assert.strictEqual(again.collections[0].variables.find(row => row.key === 'ticket').value, 'tok-123');
    const tokenWrite = applyScriptEnvironmentWrites(again.environments, local.id, { token: 'tok-123' }, []);
    assert.strictEqual(tokenWrite.secretWrites[0].value, 'tok-123');
    assert.ok(again.environments.every(item => item.variables.some(row => row.key === 'token')));
    assert.strictEqual(local.variables.find(row => row.key === 'token').value, '');
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/login') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('X-Request-Id', 'req-9');
      res.end(JSON.stringify({ token: 'tok-123', user: { id: 7 } }));
      return;
    }
    if (req.url === '/me') {
      hits.push({
        authorization: req.headers.authorization || '',
        user: req.headers['x-user'] || '',
        ticket: req.headers['x-ticket'] || ''
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('no');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-chain-'));
  const dataFile = path.join(dir, 'puffin-data.json');
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, '{}');

  try {
    await test('runner chains an environment extract into the next request and a folder collection extract', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const { Store } = require('../../out/store');
      const { SingleFileAdapter } = require('../../out/storage');
      const { VarEngine } = require('../../out/vars');
      fs.writeFileSync(dataFile, JSON.stringify(chainData(base), null, 2));
      const store = new Store(new SingleFileAdapter(() => dataFile));
      await store.load();
      const col = store.collections[0];
      const folder = col.root.children.find(node => node.kind === 'folder');
      const secrets = {};
      const engine = new VarEngine(() => store.environments, async id => secrets[id], () => 'env-local');
      const resolved = await engine.resolve(null);
      const persisted = [];
      const report = await new CollectionRunner().run(
        'Chain / auth', folder, baseOpts(), resolved, async () => undefined, 1, 0,
        {
          collection: col,
          onScriptVars: async (envId, setVars) => {
            persisted.push({ envId, setVars: { ...setVars } });
            const written = await store.applyScriptWrites(envId, setVars, []);
            for (const item of written.secretWrites) secrets[item.id] = item.value;
          },
          onCollectionVars: async (setVars) => {
            await store.applyCollectionVarWrites(col.id, setVars);
          }
        }
      );
      assert.strictEqual(report.errors, 0, JSON.stringify(report.items.map(item => item.result.error || item.tests)));
      assert.strictEqual(report.failed, 0);
      assert.deepStrictEqual(hits, [
        { authorization: 'Bearer tok-123', user: '7', ticket: '' },
        { authorization: '', user: '', ticket: 'tok-123' }
      ]);
      assert.strictEqual(persisted[0].setVars.token, 'tok-123');
      assert.strictEqual(persisted[0].setVars.userId, '7');
      const reloaded = new Store(new SingleFileAdapter(() => dataFile));
      await reloaded.load();
      const local = reloaded.environments.find(item => item.id === 'env-local');
      const staging = reloaded.environments.find(item => item.id === 'env-staging');
      assert.strictEqual(local.variables.find(row => row.key === 'userId').value, '7');
      assert.strictEqual(staging.variables.find(row => row.key === 'userId').value, '');
      assert.ok(local.variables.some(row => row.key === 'token' && row.isSecret));
      assert.ok(staging.variables.some(row => row.key === 'token'));
      const savedCol = reloaded.collections[0];
      assert.strictEqual(savedCol.variables.find(row => row.key === 'ticket').value, 'tok-123');
      const login = folder.children[0];
      assert.strictEqual(login.extracts.length, 3);
      const fresh = new VarEngine(() => reloaded.environments, async id => secrets[id], () => 'env-local');
      const again = await fresh.resolve(null);
      assert.strictEqual(again.vars.get('userId'), '7');
      assert.strictEqual(again.vars.get('token'), 'tok-123');
    });

    await test('puffin run refreshes the extracted token for the next request', async () => {
      hits.length = 0;
      fs.writeFileSync(dataFile, JSON.stringify(chainData(base), null, 2));
      fs.writeFileSync(secretsFile, '{}');
      const result = await runCli([
        'run', '--collection', 'Chain', '--folder', 'auth', '--env', 'local',
        '--data-file', dataFile, '--license-key', 'PF-TEST-health', '--timeout', '5000'
      ], { PUFFIN_SECRETS_FILE: secretsFile });
      const transcript = [
        '$ puffin run --collection Chain --folder auth --env local --data-file puffin-data.json',
        result.stdout.trim(),
        result.stderr.trim()
      ].filter(Boolean).join('\n');
      try {
        fs.mkdirSync('/opt/cursor/artifacts', { recursive: true });
        fs.writeFileSync('/opt/cursor/artifacts/cli-chain.txt', transcript + '\n');
      } catch { /* artifact dir is optional outside the cloud VM */ }
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Items: 4/);
      assert.match(result.stdout, /Failed: 0/);
      assert.strictEqual(hits[0].authorization, 'Bearer tok-123');
      assert.strictEqual(hits[0].user, '7');
      assert.strictEqual(hits[1].ticket, 'tok-123');
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const local = saved.environments.find(item => item.id === 'env-local');
      const staging = saved.environments.find(item => item.id === 'env-staging');
      assert.strictEqual(local.variables.find(row => row.key === 'userId').value, '7');
      assert.strictEqual(staging.variables.find(row => row.key === 'userId').value, '');
      assert.ok(saved.collections[0].root.children.find(node => node.name === 'auth'));
      const login = saved.collections[0].root.children.find(node => node.kind === 'folder').children[0];
      assert.ok(login.extracts.some(row => row.name === 'token' && row.path === 'token'));
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function chainData(base) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [
      {
        id: 'env-local', name: 'local',
        variables: [{ key: 'base', value: base, enabled: true }],
        secretVariables: [], ...stamp
      },
      {
        id: 'env-staging', name: 'staging',
        variables: [{ key: 'base', value: 'http://staging.example', enabled: true }],
        secretVariables: [], ...stamp
      }
    ],
    collections: [{
      id: 'col-chain',
      name: 'Chain',
      envIds: [],
      root: {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'auth', kind: 'folder', name: 'auth', children: [
              {
                id: 'login', kind: 'request', name: 'Login', method: 'POST', url: `${base}/login`,
                headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
                extracts: [
                  { id: 'ex-token', name: 'token', scope: 'environment', source: 'json', path: 'token', enabled: true },
                  { id: 'ex-user', name: 'userId', scope: 'environment', source: 'json', path: 'user.id', enabled: true },
                  { id: 'ex-ticket', name: 'ticket', scope: 'collection', source: 'header', path: 'X-Request-Id', enabled: false }
                ],
                ...stamp
              },
              {
                id: 'me', kind: 'request', name: 'Me', method: 'GET', url: `${base}/me`,
                headers: [
                  { key: 'Authorization', value: 'Bearer {{token}}', enabled: true },
                  { key: 'X-User', value: '{{userId}}', enabled: true }
                ],
                assertions: [{ status: 200 }],
                ...stamp
              },
              {
                id: 'ticket', kind: 'request', name: 'Ticket', method: 'GET', url: `${base}/login`,
                headers: [],
                extracts: [
                  { id: 'ex-col', name: 'ticket', scope: 'collection', source: 'json', path: 'token', enabled: true }
                ],
                ...stamp
              },
              {
                id: 'use-ticket', kind: 'request', name: 'Use ticket', method: 'GET', url: `${base}/me`,
                headers: [{ key: 'X-Ticket', value: '{{ticket}}', enabled: true }],
                ...stamp
              }
            ]
          }
        ]
      },
      ...stamp
    }]
  };
}

function baseOpts() {
  const { CookieJar } = require('../../out/sender');
  const { VarEngine } = require('../../out/vars');
  return {
    timeoutMs: 5000,
    followRedirects: true,
    rememberCookies: false,
    cookieJar: new CookieJar({ get: async () => undefined, store: async () => {} }),
    varEngine: new VarEngine(() => [], async () => undefined, () => null)
  };
}

function runCli(args, extraEnv) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../out/cli.js'), ...args], {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        PUFFIN_LICENSE: '',
        PUFFIN_WORKER_URL: '',
        PUFFIN_DATA: '',
        PUFFIN_DATA_DIR: '',
        PUFFIN_SECRETS_FILE: '',
        ...(extraEnv || {})
      }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
