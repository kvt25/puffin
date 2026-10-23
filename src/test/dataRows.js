// Data-driven runs: CSV/JSON rows, variable precedence, iteration isolation, JUnit.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runDataRowTests(test) {
  console.log('\n== data-driven runs ==');

  await test('CSV keeps quoted commas, escaped quotes, empty cells, and a BOM', () => {
    const { parseCsvRows } = require('../../out/dataFile');
    const csv = '\uFEFFname,city,note\r\n"Ada, Lovelace","",""\r\nGrace,,\r\n"quote ""x""",,\r\n\r\n';
    assert.deepStrictEqual(parseCsvRows(csv), [
      { name: 'Ada, Lovelace', city: '', note: '' },
      { name: 'Grace', city: '', note: '' },
      { name: 'quote "x"', city: '', note: '' }
    ]);
    assert.throws(() => parseCsvRows('name,,note\n'), /empty column/);
  });

  await test('JSON arrays become string cells and reject non-objects', () => {
    const { parseJsonRows } = require('../../out/dataFile');
    assert.deepStrictEqual(parseJsonRows('\uFEFF[{"id":1,"name":"a","ok":true,"extra":null,"meta":{"n":1}},{"id":2}]'), [
      { id: '1', name: 'a', ok: 'true', extra: '', meta: '{"n":1}' },
      { id: '2' }
    ]);
    assert.throws(() => parseJsonRows('[1,{"a":1}]'), /must be an object/);
    assert.deepStrictEqual(parseJsonRows('{"a":null}'), [{ a: '' }]);
  });

  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push({
      path: url.pathname,
      user: url.searchParams.has('user') ? url.searchParams.get('user') : undefined,
      tier: url.searchParams.has('tier') ? url.searchParams.get('tier') : undefined,
      color: req.headers['x-color'] || '',
      mark: req.headers['x-mark'] || '',
      n: req.headers['x-n'] || '',
      authorization: req.headers.authorization || '',
      ticket: req.headers['x-ticket'] || '',
      mode: req.headers['x-mode'] || '',
      name: req.headers['x-name'] || ''
    });
    if (url.pathname.startsWith('/status/')) {
      const code = Number(url.pathname.split('/')[2]) || 500;
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: code === 200 }));
      return;
    }
    if (url.pathname === '/token') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ token: `t-${req.headers['x-user'] || ''}` }));
      return;
    }
    if (url.pathname === '/item') {
      res.setHeader('Content-Type', 'application/json');
      const name = req.headers['x-name'] || '';
      const body = req.headers['x-mode'] === 'bad' ? { name, extra: true } : { name };
      res.end(JSON.stringify(body));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-data-rows-'));

  try {
    await test('a data row outranks env and collection vars, and the next row does not keep it', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const { Store } = require('../../out/store');
      const { SingleFileAdapter } = require('../../out/storage');
      const { VarEngine } = require('../../out/vars');
      const dataFile = path.join(dir, 'precedence.json');
      fs.writeFileSync(dataFile, JSON.stringify(precedenceData(base), null, 2));
      const store = new Store(new SingleFileAdapter(() => dataFile));
      await store.load();
      const col = store.collections[0];
      const engine = new VarEngine(() => store.environments, async () => undefined, () => 'env-local');
      const resolved = await engine.resolve(null);
      const report = await new CollectionRunner().run(
        'Rows', col.root, baseOpts(), resolved, async () => undefined, 1, 0,
        {
          collection: col,
          dataRows: [
            { user: 'ada', setmark: 'yes', color: 'red', tier: 'row-tier', who: 'ada' },
            { setmark: 'no' },
            { user: '', tier: '', setmark: 'no' }
          ],
          onScriptVars: async (envId, setVars, unsetVars) => {
            await store.applyScriptWrites(envId, setVars, unsetVars);
          }
        }
      );
      assert.strictEqual(report.errors, 0, JSON.stringify(report.items.map(item => item.result.error)));
      assert.strictEqual(report.items.length, 3);
      assert.deepStrictEqual(hits.map(hit => hit.user), ['ada', 'from-env', '']);
      assert.deepStrictEqual(hits.map(hit => hit.tier), ['row-tier', 'env-tier', '']);
      assert.deepStrictEqual(hits.map(hit => hit.color), ['red', 'from-collection', 'from-collection']);
      assert.deepStrictEqual(hits.map(hit => hit.mark), ['red', 'env-mark', 'env-mark']);
      assert.deepStrictEqual(hits.map(hit => hit.n), ['1', '1', '1']);
      assert.strictEqual(resolved.vars.get('user'), 'from-env');
      assert.strictEqual(resolved.vars.get('tier'), 'env-tier');
      assert.strictEqual(resolved.vars.has('who'), false);
      assert.strictEqual(resolved.vars.has('color'), false);
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const env = saved.environments[0];
      assert.strictEqual(env.variables.find(row => row.key === 'user').value, 'from-env');
      assert.strictEqual(env.variables.find(row => row.key === 'tier').value, 'env-tier');
      assert.strictEqual(env.variables.find(row => row.key === 'who'), undefined);
      assert.strictEqual(env.variables.find(row => row.key === 'color'), undefined);
      assert.strictEqual(env.variables.find(row => row.key === 'setmark'), undefined);
      assert.strictEqual(saved.collections[0].variables.find(row => row.key === 'color').value, 'from-collection');
    });

    await test('extracts chain inside one iteration and reset before the next row', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const col = chainCollection(base);
      const report = await new CollectionRunner().run(
        'Chain', col.root, baseOpts(),
        { env: { id: 'env-local', name: 'local', variables: [{ key: 'user', value: 'from-env', enabled: true }] }, vars: new Map([['user', 'from-env'], ['base', base]]) },
        async () => undefined, 1, 0,
        {
          collection: col,
          dataRows: [{ user: 'ada' }, { user: 'bea' }]
        }
      );
      assert.strictEqual(report.errors, 0, JSON.stringify(report.items.map(item => item.result.error || item.tests)));
      assert.strictEqual(report.failed, 0, JSON.stringify(report.items.map(item => item.tests)));
      const { iterationSummaryLines } = require('../../out/runnerReportCli');
      const lines = iterationSummaryLines(report);
      assert.strictEqual(lines[0], 'Iterations: 2  Passed: 2  Failed: 0');
      assert.match(lines[1], /^  iter 1  pass  200 200 200 /);
      assert.match(lines[2], /^  iter 2  pass  200 200 200 /);
      const me = hits.filter(hit => hit.path === '/me');
      assert.deepStrictEqual(me.map(hit => ({ ticket: hit.ticket, authorization: hit.authorization, user: hit.user })), [
        { ticket: 'orig', authorization: '', user: undefined },
        { ticket: '', authorization: 'Bearer t-ada', user: undefined },
        { ticket: 'orig', authorization: '', user: undefined },
        { ticket: '', authorization: 'Bearer t-bea', user: undefined }
      ]);
    });

    await test('re-run failed sends only the failing data rows', async () => {
      hits.length = 0;
      const { CollectionRunner, failedRerunPlan } = require('../../out/runner');
      const root = statusCollection(base).root;
      const runner = new CollectionRunner();
      const report = await runner.run(
        'Status', root, baseOpts(),
        { env: undefined, vars: new Map([['code', '999']]) },
        async () => undefined, 1, 0,
        { dataRows: [{ code: '200' }, { code: '500' }] }
      );
      assert.strictEqual(report.failed, 1);
      assert.strictEqual(report.items[0].tests[0].pass, true);
      assert.strictEqual(report.items[1].tests[0].pass, false);
      const plan = failedRerunPlan(report);
      assert.deepStrictEqual(plan.requestIds, ['status']);
      assert.strictEqual(plan.items.length, 1);
      assert.strictEqual(plan.items[0].dataRow.code, '500');
      hits.length = 0;
      const again = await runner.run('Status', root, baseOpts(), { env: undefined, vars: new Map([['code', '999']]) }, async () => undefined, 1, 0, {
        onlyItems: plan.items
      });
      assert.deepStrictEqual(hits.map(hit => hit.path), ['/status/500']);
      assert.strictEqual(again.failed, 1);
      assert.strictEqual(again.items[0].iteration, 1);
      assert.strictEqual(again.items[0].dataRow.code, '500');
    });

    await test('iterations without a data file still share script variables', async () => {
      hits.length = 0;
      const { CollectionRunner } = require('../../out/runner');
      const root = {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'count', kind: 'request', name: 'Count', method: 'GET',
            url: `${base}/echo`,
            headers: [{ key: 'X-N', value: '{{n}}', enabled: true }],
            scripts: { preRequest: [{ code: "var n = (+pm.environment.get('n') || 0) + 1; pm.environment.set('n', '' + n);" }] },
            ...stamp()
          }
        ]
      };
      const report = await new CollectionRunner().run(
        'Count', root, baseOpts(),
        { env: undefined, vars: new Map() },
        async () => undefined, 2, 0,
        { iterationCount: 2 }
      );
      assert.strictEqual(report.errors, 0, JSON.stringify(report.items.map(item => item.result.error)));
      assert.strictEqual(report.items.length, 2);
      assert.deepStrictEqual(hits.map(hit => hit.n), ['1', '2']);
    });

    await test('puffin run --data prints each iteration and writes one JUnit case per iteration', async () => {
      hits.length = 0;
      const dataFile = path.join(dir, 'puffin-data.json');
      const rows = path.join(dir, 'rows.csv');
      const junit = path.join(dir, 'report.xml');
      const json = path.join(dir, 'report.json');
      fs.writeFileSync(rows, 'code,who\n200,ada\n500,bea\n');
      fs.writeFileSync(dataFile, JSON.stringify(cliData(base, '999'), null, 2));
      const result = await runCli([
        'run', '--collection', 'Rows', '--folder', 'scoped', '--env', 'local',
        '--data', rows, '--data-file', dataFile, '--license-key', 'PF-TEST-health',
        '--timeout', '5000', '--junit', junit, '--json', json
      ]);
      const transcript = [
        `$ puffin run --collection Rows --folder scoped --env local --data rows.csv --junit report.xml`,
        result.stdout.trim(),
        result.stderr.trim()
      ].filter(Boolean).join('\n');
      const xml = fs.readFileSync(junit, 'utf8');
      writeArtifact('data-run.txt', transcript + '\n\n--- junit ---\n' + xml + '\n');
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /Iterations: 2  Passed: 1  Failed: 1/);
      assert.match(result.stdout, /iter 1  pass  200/);
      assert.match(result.stdout, /iter 2  fail  500/);
      assert.match(result.stdout, /status: expected 200, got 500/);
      assert.strictEqual(xml.match(/<testcase /g).length, 2);
      assert.ok(xml.includes('Status [iter 1]'), xml);
      assert.ok(xml.includes('Status [iter 2]'), xml);
      assert.ok(xml.includes('<failure'), xml);
      assert.deepStrictEqual(hits.map(hit => hit.path), ['/status/200', '/status/500']);
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const env = saved.environments[0];
      assert.strictEqual(env.variables.find(row => row.key === 'code').value, '999');
      assert.strictEqual(env.variables.find(row => row.key === 'host').value, 'env-host');
      assert.strictEqual(env.variables.find(row => row.key === 'who'), undefined);
      const report = JSON.parse(fs.readFileSync(json, 'utf8'));
      const { renderRunnerReportHtml } = require('../../out/runnerReportHtml');
      const html = renderRunnerReportHtml(report);
      writeArtifact('iteration-report.html', html);
      assert.ok(html.includes('id="iterations"'), html);
      assert.ok(html.includes('data-detail="iter-1"'));
      assert.ok(html.includes('data-detail="iter-2"'));
      assert.ok(html.includes('>pass<'));
      assert.ok(html.includes('>fail<'));
      assert.ok(html.includes('status: expected 200, got 500'));
      assert.ok(html.includes('[response]'));
      assert.strictEqual((html.match(/\/status\/500/g) || []).length > 0, true);
    });

    await test('puffin run --data accepts a JSON array', async () => {
      hits.length = 0;
      const dataFile = path.join(dir, 'puffin-data.json');
      const rows = path.join(dir, 'rows.json');
      fs.writeFileSync(rows, JSON.stringify([{ code: '200', who: 'ada' }, { code: '201', who: 'bea' }]));
      fs.writeFileSync(dataFile, JSON.stringify(cliData(base, '999'), null, 2));
      const result = await runCli([
        'run', '--collection', 'Rows', '--folder', 'scoped', '--env', 'local',
        '--data', rows, '--data-file', dataFile, '--license-key', 'PF-TEST-health',
        '--timeout', '5000'
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /iter 1  pass  200/);
      assert.match(result.stdout, /iter 2  fail  201/);
      assert.deepStrictEqual(hits.map(hit => hit.path), ['/status/200', '/status/201']);
    });

    await test('puffin run --data --folder does not run requests outside the folder', async () => {
      hits.length = 0;
      const dataFile = path.join(dir, 'puffin-data.json');
      const rows = path.join(dir, 'one.csv');
      fs.writeFileSync(rows, 'code\n200\n');
      fs.writeFileSync(dataFile, JSON.stringify(cliData(base, '200'), null, 2));
      const result = await runCli([
        'run', '--collection', 'Rows', '--folder', 'scoped', '--env', 'local',
        '--data', rows, '--data-file', dataFile, '--license-key', 'PF-TEST-health',
        '--timeout', '5000'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.deepStrictEqual(hits.map(hit => hit.path), ['/status/200']);
    });

    await test('puffin run --data --contract fails the iteration that drifts', async () => {
      hits.length = 0;
      const dataFile = path.join(dir, 'puffin-data.json');
      const rows = path.join(dir, 'drift.csv');
      const spec = path.join(dir, 'openapi.json');
      const junit = path.join(dir, 'drift.xml');
      fs.writeFileSync(rows, 'mode,name\nok,Ada\nbad,Bea\n');
      fs.writeFileSync(spec, JSON.stringify(itemSpec()));
      fs.writeFileSync(dataFile, JSON.stringify(driftData(base), null, 2));
      const result = await runCli([
        'run', '--collection', 'Drift', '--env', 'local',
        '--data', rows, '--contract', spec, '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--junit', junit
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /iter 1  pass/);
      assert.match(result.stdout, /iter 2  fail/);
      assert.match(result.stdout, /\$\.extra/);
      assert.match(result.stdout, /field added/);
      const xml = fs.readFileSync(junit, 'utf8');
      assert.ok(xml.includes('Item [iter 1]'), xml);
      assert.ok(xml.includes('Item [iter 2]'), xml);
      assert.ok(xml.includes('$.extra'), xml);
      assert.strictEqual(xml.match(/<testcase /g).length, 2);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function writeArtifact(name, text) {
  try {
    fs.mkdirSync('/opt/cursor/artifacts', { recursive: true });
    fs.writeFileSync(path.join('/opt/cursor/artifacts', name), text);
  } catch { /* artifact dir is optional outside the cloud VM */ }
}

function stamp() {
  return { createdAt: 1, updatedAt: 1 };
}

function precedenceData(base) {
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local', name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'user', value: 'from-env', enabled: true },
        { key: 'tier', value: 'env-tier', enabled: true },
        { key: 'mark', value: 'env-mark', enabled: true }
      ],
      secretVariables: [],
      ...stamp()
    }],
    collections: [{
      id: 'col-rows', name: 'Rows', envIds: [],
      variables: [
        { key: 'user', value: 'from-collection', enabled: true },
        { key: 'tier', value: 'from-collection', enabled: true },
        { key: 'color', value: 'from-collection', enabled: true }
      ],
      root: {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'echo', kind: 'request', name: 'Echo', method: 'GET',
            url: '{{base}}/echo?user={{user}}&tier={{tier}}&n={{n}}',
            headers: [
              { key: 'X-Color', value: '{{color}}', enabled: true },
              { key: 'X-Mark', value: '{{mark}}', enabled: true },
              { key: 'X-N', value: '{{n}}', enabled: true }
            ],
            scripts: {
              preRequest: [{
                code: [
                  "if (pm.environment.get('setmark') === 'yes') pm.environment.set('mark', pm.environment.get('color'));",
                  "var n = (+pm.environment.get('n') || 0) + 1; pm.environment.set('n', '' + n);"
                ].join('\n')
              }]
            },
            assertions: [{ status: 200 }],
            ...stamp()
          }
        ]
      },
      ...stamp()
    }]
  };
}

function chainCollection(base) {
  return {
    id: 'col-chain', name: 'Chain', envIds: [],
    variables: [{ key: 'ticket', value: 'orig', enabled: true }],
    root: {
      id: 'root', kind: 'folder', name: '__root__', children: [
        {
          id: 'probe', kind: 'request', name: 'Probe', method: 'GET', url: `${base}/me`,
          headers: [{ key: 'X-Ticket', value: '{{ticket}}', enabled: true }],
          ...stamp()
        },
        {
          id: 'login', kind: 'request', name: 'Login', method: 'GET', url: `${base}/token`,
          headers: [{ key: 'X-User', value: '{{user}}', enabled: true }],
          extracts: [
            { id: 'ex-token', name: 'token', scope: 'environment', source: 'json', path: 'token', enabled: true },
            { id: 'ex-ticket', name: 'ticket', scope: 'collection', source: 'json', path: 'token', enabled: true }
          ],
          ...stamp()
        },
        {
          id: 'me', kind: 'request', name: 'Me', method: 'GET', url: `${base}/me`,
          headers: [{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }],
          assertions: [{ status: 200 }],
          ...stamp()
        }
      ]
    },
    ...stamp()
  };
}

function statusCollection(base) {
  return {
    id: 'col-status', name: 'Status', envIds: [],
    root: {
      id: 'root', kind: 'folder', name: '__root__', children: [
        {
          id: 'status', kind: 'request', name: 'Status', method: 'GET',
          url: `${base}/status/{{code}}`, headers: [],
          assertions: [{ status: 200 }],
          ...stamp()
        }
      ]
    },
    ...stamp()
  };
}

function cliData(base, code) {
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local', name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'code', value: code, enabled: true },
        { key: 'host', value: 'env-host', enabled: true }
      ],
      secretVariables: [],
      ...stamp()
    }],
    collections: [{
      id: 'col-cli', name: 'Rows', envIds: [],
      root: {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'decoy', kind: 'request', name: 'Decoy', method: 'GET',
            url: `${base}/decoy`, headers: [], ...stamp()
          },
          {
            id: 'scoped', kind: 'folder', name: 'scoped', children: [
              {
                id: 'status', kind: 'request', name: 'Status', method: 'GET',
                url: `${base}/status/{{code}}`, headers: [],
                assertions: [{ status: 200 }],
                ...stamp()
              }
            ]
          }
        ]
      },
      ...stamp()
    }]
  };
}

function driftData(base) {
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local', name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'mode', value: 'ok', enabled: true },
        { key: 'name', value: 'from-env', enabled: true }
      ],
      secretVariables: [],
      ...stamp()
    }],
    collections: [{
      id: 'col-drift', name: 'Drift', envIds: [],
      root: {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'item', kind: 'request', name: 'Item', method: 'GET', url: `${base}/item`,
            headers: [
              { key: 'X-Mode', value: '{{mode}}', enabled: true },
              { key: 'X-Name', value: '{{name}}', enabled: true },
              { key: 'Accept', value: 'application/json', enabled: true }
            ],
            ...stamp()
          }
        ]
      },
      ...stamp()
    }]
  };
}

function itemSpec() {
  return {
    openapi: '3.0.3',
    info: { title: 'items', version: '1' },
    paths: {
      '/item': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name'],
                    properties: { name: { type: 'string' } }
                  }
                }
              }
            }
          }
        }
      }
    }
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
