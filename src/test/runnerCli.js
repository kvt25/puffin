// Collection runner and `puffin run` coverage. Uses a local echo server and a temp data file.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runRunnerCliTests(test) {
  console.log('\n== collection runner + CLI ==');

  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({
      url: req.url,
      authorization: req.headers.authorization || '',
      mark: req.headers['x-mark'] || ''
    });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      method: req.method,
      url: req.url,
      mark: req.headers['x-mark'] || ''
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-run-'));
  const dataFile = path.join(dir, 'puffin-data.json');
  const jsonReport = path.join(dir, 'report.json');
  const junitReport = path.join(dir, 'report.xml');

  const col = collection(base);
  fs.writeFileSync(dataFile, JSON.stringify({
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local',
      name: 'local',
      variables: [{ key: 'base', value: base, enabled: true }],
      secretVariables: [],
      createdAt: 1,
      updatedAt: 1
    }],
    collections: [col]
  }, null, 2));

  try {
    await test('runner walks depth-first, keeps script vars, and uses folder auth', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const report = await new CollectionRunner().run(
        col.name, col.root, baseOpts(),
        { env: undefined, vars: new Map([['base', base], ['mark', '']]) },
        async () => undefined,
        1, 0,
        { collection: col }
      );
      assert.deepStrictEqual(report.items.map(item => item.name), ['Set mark', 'Read mark', 'Expect 599', 'Authed']);
      assert.strictEqual(hits[1].mark, 'alpha');
      assert.strictEqual(hits[3].authorization, 'Bearer folder-tok');
      assert.strictEqual(report.errors, 0);
      assert.ok(report.failed >= 1);
      assert.ok(report.items[2].tests.some(row => !row.pass));
      assert.ok(report.items[3].tests.every(row => row.pass));
    });

    await test('runner folder scope skips requests outside that folder', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const folder = col.root.children.find(node => node.kind === 'folder');
      const report = await new CollectionRunner().run(
        `${col.name} / ${folder.name}`, folder, baseOpts(),
        { env: undefined, vars: new Map([['base', base]]) },
        async () => undefined,
        1, 0,
        { collection: col }
      );
      assert.deepStrictEqual(report.items.map(item => item.name), ['Authed']);
      assert.deepStrictEqual(hits.map(hit => hit.authorization), ['Bearer folder-tok']);
      assert.strictEqual(report.failed, 0);
      assert.strictEqual(report.errors, 0);
    });

    await test('puffin run refuses to start without a license', async () => {
      hits.length = 0;
      const result = await runCli(['run', '--collection', 'Demo', '--data-file', dataFile]);
      assert.strictEqual(result.code, 2, result.stderr + result.stdout);
      assert.match(result.stderr, /Pro feature/);
      assert.strictEqual(hits.length, 0);
    });

    await test('puffin run --folder uses the env and inherited auth, and skips the rest', async () => {
      hits.length = 0;
      const result = await runCli([
        'run', '--collection', 'Demo', '--folder', 'second', '--env', 'local',
        '--data-file', dataFile, '--license-key', 'PF-TEST-health',
        '--timeout', '5000', '--json', jsonReport
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Items: 1/);
      const report = JSON.parse(fs.readFileSync(jsonReport, 'utf8'));
      assert.strictEqual(report.collectionName, 'Demo / second');
      assert.deepStrictEqual(report.items.map(item => item.name), ['Authed']);
      assert.strictEqual(report.items[0].result.response.status, 200);
      assert.ok(report.items[0].result.request.url.startsWith(`${base}/echo`), report.items[0].result.request.url);
      assert.strictEqual(report.items[0].result.request.headers.authorization, 'Bearer folder-tok');
      assert.deepStrictEqual(hits.map(hit => hit.authorization), ['Bearer folder-tok']);
    });

    await test('puffin run exits 1 and writes JUnit when a saved assertion fails', async () => {
      hits.length = 0;
      const result = await runCli([
        'run', '--collection', 'Demo', '--env', 'local',
        '--data-file', dataFile, '--license-key', 'PF-TEST-health',
        '--timeout', '5000', '--junit', junitReport
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /Failed: /);
      const xml = fs.readFileSync(junitReport, 'utf8');
      assert.ok(xml.includes('<failure'));
      assert.ok(xml.includes('Expect 599'));
      assert.ok(hits.length > 1);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function collection(base) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    id: 'col-demo',
    name: 'Demo',
    auth: { type: 'bearer', bearer: { token: 'col-tok' } },
    envIds: [],
    root: {
      id: 'root',
      kind: 'folder',
      name: '__root__',
      children: [
        {
          id: 'set', kind: 'request', name: 'Set mark', method: 'GET', url: `${base}/echo`, headers: [],
          scripts: { preRequest: [{ code: "pm.environment.set('mark', 'alpha');" }] },
          ...stamp
        },
        {
          id: 'read', kind: 'request', name: 'Read mark', method: 'GET', url: `${base}/echo`,
          headers: [{ key: 'X-Mark', value: '{{mark}}', enabled: true }],
          assertions: [{ status: 200 }],
          ...stamp
        },
        {
          id: 'fail', kind: 'request', name: 'Expect 599', method: 'GET', url: `${base}/echo`, headers: [],
          assertions: [{ status: 599 }],
          ...stamp
        },
        {
          id: 'folder-second', kind: 'folder', name: 'second',
          auth: { type: 'bearer', bearer: { token: 'folder-tok' } },
          children: [
            {
              id: 'authed', kind: 'request', name: 'Authed', method: 'GET', url: '{{base}}/echo', headers: [],
              auth: { type: 'inherit' },
              assertions: [{ status: 200 }, { op: 'exists', pointer: '/method' }],
              ...stamp
            }
          ]
        }
      ]
    },
    ...stamp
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

function runCli(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../out/cli.js'), ...args], {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        PUFFIN_LICENSE: '',
        PUFFIN_WORKER_URL: '',
        PUFFIN_DATA: '',
        PUFFIN_DATA_DIR: '',
        PUFFIN_SECRETS_FILE: ''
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
