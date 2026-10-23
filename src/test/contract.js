// Contract drift: schema diff, operation match, runner, and `puffin run --contract`.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runContractTests(test) {
  console.log('\n== contract drift ==');
  const {
    diffAgainstSchema, checkContract, contractAssertionRows, renderDriftSection, loadOpenApiText
  } = require('../../out/contract');

  const pet = {
    type: 'object',
    required: ['id', 'name'],
    additionalProperties: false,
    properties: {
      id: { type: 'integer' },
      name: { type: 'string' },
      tag: { type: 'string', nullable: true },
      tags: { type: 'array', items: { type: 'string' } },
      address: {
        type: 'object',
        nullable: true,
        required: ['city'],
        additionalProperties: false,
        properties: { city: { type: 'string' } }
      },
      'x-trace': { type: 'string' }
    }
  };

  await test('schema diff walks nested objects and arrays', () => {
    const findings = diffAgainstSchema({}, pet, {
      id: '1',
      name: 'Ada',
      tags: ['bird', 2],
      address: { city: 3, zip: 'no' }
    });
    const at = (path, kind) => findings.find(f => f.path === path && f.kind === kind);
    assert.ok(at('$.id', 'type'), JSON.stringify(findings));
    assert.strictEqual(at('$.id', 'type').expected, 'integer');
    assert.strictEqual(at('$.id', 'type').actual, 'string');
    assert.ok(at('$.tags[1]', 'type'));
    assert.strictEqual(at('$.tags[1]', 'type').expected, 'string');
    assert.strictEqual(at('$.tags[1]', 'type').actual, 'integer');
    assert.ok(at('$.address.city', 'type'));
    assert.strictEqual(at('$.address.city', 'type').actual, 'integer');
    assert.ok(at('$.address.zip', 'added'));
    assert.strictEqual(at('$.address.zip', 'added').expected, '(not in spec)');
    assert.strictEqual(at('$.address.zip', 'added').actual, 'string');
  });

  await test('required fields, nullable values, and optional omissions', () => {
    const missing = diffAgainstSchema({}, pet, { name: 'Ada' });
    assert.ok(missing.some(f => f.kind === 'required' && f.path === '$.id' && f.actual === '(missing)'));
    assert.ok(!missing.some(f => f.path === '$.tag'));

    assert.deepStrictEqual(diffAgainstSchema({}, pet, { id: 1, name: 'Ada', tag: null, address: null }), []);
    const nullName = diffAgainstSchema({}, pet, { id: 1, name: null });
    assert.ok(nullName.some(f => f.kind === 'type' && f.path === '$.name' && f.actual === 'null'));

    const union = diffAgainstSchema({}, { type: ['string', 'null'] }, null);
    assert.deepStrictEqual(union, []);
    const trace = diffAgainstSchema({}, pet, { id: 1, name: 'Ada', 'x-trace': 1 });
    assert.strictEqual(trace[0].path, '$["x-trace"]');
    assert.strictEqual(trace[0].kind, 'type');
  });

  await test('oneOf matches exactly one branch', () => {
    const schema = {
      oneOf: [
        { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'integer' } } },
        { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string' } } }
      ]
    };
    assert.deepStrictEqual(diffAgainstSchema({}, schema, { id: 1 }), []);
    assert.deepStrictEqual(diffAgainstSchema({}, schema, { name: 'Ada' }), []);
    const none = diffAgainstSchema({}, schema, true);
    assert.ok(none.some(f => f.kind === 'type' && f.path === '$' && f.expected.startsWith('oneOf')));
    assert.strictEqual(none.find(f => f.expected.startsWith('oneOf')).actual, 'boolean');
    const both = diffAgainstSchema({}, {
      oneOf: [
        { type: 'object', additionalProperties: true, properties: { a: { type: 'string' } } },
        { type: 'object', additionalProperties: true, properties: { a: { type: 'string' } } }
      ]
    }, { a: 'x' });
    assert.ok(both.some(f => f.expected === 'exactly one oneOf schema' && f.actual === 'matches 2'));
  });

  await test('anyOf accepts one matching schema', () => {
    const schema = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
    assert.deepStrictEqual(diffAgainstSchema({}, schema, 'a'), []);
    assert.deepStrictEqual(diffAgainstSchema({}, schema, 2), []);
    const none = diffAgainstSchema({}, schema, true);
    assert.ok(none.some(f => f.expected.startsWith('anyOf')));
  });

  await test('additionalProperties false, true, schema, and omitted', () => {
    const closed = { type: 'object', additionalProperties: false, properties: { id: { type: 'integer' } } };
    const opened = { type: 'object', additionalProperties: true, properties: { id: { type: 'integer' } } };
    const typed = { type: 'object', additionalProperties: { type: 'string' }, properties: { id: { type: 'integer' } } };
    const omitted = { type: 'object', properties: { id: { type: 'integer' } } };
    const extra = diffAgainstSchema({}, closed, { id: 1, extra: true });
    assert.strictEqual(extra.length, 1);
    assert.strictEqual(extra[0].kind, 'added');
    assert.strictEqual(extra[0].path, '$.extra');
    assert.deepStrictEqual(diffAgainstSchema({}, opened, { id: 1, extra: true }), []);
    assert.deepStrictEqual(diffAgainstSchema({}, omitted, { id: 1, extra: true }), []);
    assert.deepStrictEqual(diffAgainstSchema({}, typed, { id: 1, note: 'ok' }), []);
    const wrong = diffAgainstSchema({}, typed, { id: 1, note: 2 });
    assert.ok(wrong.some(f => f.kind === 'type' && f.path === '$.note' && f.expected === 'string' && f.actual === 'integer'));
  });

  await test('allOf merges properties and does not flag a sibling as added', () => {
    const schema = {
      allOf: [
        { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'number' } } }
      ]
    };
    assert.deepStrictEqual(diffAgainstSchema({}, schema, { a: 'x', b: 1 }), []);
    const missing = diffAgainstSchema({}, schema, { a: 'x' });
    assert.ok(missing.some(f => f.kind === 'required' && f.path === '$.b'));
    const typed = diffAgainstSchema({}, schema, { a: 1, b: 1 });
    assert.ok(typed.some(f => f.kind === 'type' && f.path === '$.a'));
  });

  await test('empty body is removed, and $ref plus status and content-type are checked', () => {
    const doc = {
      openapi: '3.0.3',
      info: { title: 'Pets', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com/v1' }],
      paths: {
        '/pets/{id}': {
          get: {
            responses: {
              '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
              '2XX': { description: 'range' },
              default: { description: 'fallback' }
            }
          }
        },
        '/health': {
          get: {
            responses: {
              '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } } } }
            }
          }
        }
      },
      components: { schemas: { Pet: pet } }
    };
    const ok = checkContract(doc, {
      method: 'GET',
      urlTemplate: 'https://api.example.com/v1/pets/{{id}}',
      url: 'https://api.example.com/v1/pets/15',
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      bodyText: JSON.stringify({ id: 15, name: 'Ada', tag: null })
    });
    assert.strictEqual(ok.matched, true);
    assert.strictEqual(ok.path, '/pets/{id}');
    assert.deepStrictEqual(ok.findings, []);

    const empty = checkContract(doc, {
      method: 'GET', urlTemplate: '{{base}}/v1/pets/{{id}}', url: 'https://api.example.com/v1/pets/1',
      status: 200, headers: { 'content-type': 'application/json' }, bodyText: '  '
    });
    assert.ok(empty.findings.some(f => f.kind === 'removed' && f.path === '$' && f.actual === '(empty)'));

    const status = checkContract(doc, {
      method: 'GET', urlTemplate: 'https://api.example.com/v1/health', status: 500,
      headers: { 'content-type': 'application/json' }, bodyText: '{"ok":false}'
    });
    assert.strictEqual(status.path, '/health');
    assert.ok(status.findings.some(f => f.kind === 'status' && f.path === 'status' && f.actual === '500'));

    const typed = checkContract(doc, {
      method: 'GET', urlTemplate: 'https://api.example.com/v1/pets/1', status: 200,
      headers: { 'content-type': 'text/plain' }, bodyText: 'nope'
    });
    assert.ok(typed.findings.some(f => f.kind === 'content-type' && f.actual === 'text/plain' && f.expected.includes('application/json')));

    const wildcard = checkContract({
      openapi: '3.0.3', paths: { '/health': { get: { responses: { '200': { description: 'ok', content: { 'application/*': { schema: { type: 'object' } } } } } } } }
    }, { method: 'get', urlTemplate: '/health', status: 200, headers: { 'content-type': 'application/json' }, bodyText: '{}' });
    assert.deepStrictEqual(wildcard.findings, []);

    const miss = checkContract(doc, { method: 'POST', urlTemplate: 'https://api.example.com/v1/pets/1', status: 200, bodyText: '{}' });
    assert.strictEqual(miss.matched, false);
    assert.deepStrictEqual(contractAssertionRows(miss), []);
    assert.deepStrictEqual(contractAssertionRows(ok), [{ name: 'contract', pass: true }]);
    const rows = contractAssertionRows(typed);
    assert.strictEqual(rows[0].pass, false);
    assert.ok(rows[0].name.includes('content-type'));
    assert.ok(rows[0].error.includes('text/plain'));
  });

  await test('YAML status keys and a concrete path still match the template', () => {
    const doc = loadOpenApiText([
      'openapi: 3.0.3',
      'info: { title: Y, version: "1" }',
      'paths:',
      '  /pets/{id}:',
      '    get:',
      '      responses:',
      '        200:',
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema: { type: object, required: [id], properties: { id: { type: integer } } }'
    ].join('\n'));
    const check = checkContract(doc, {
      method: 'GET', urlTemplate: 'http://127.0.0.1:9/pets/abc', status: 200,
      headers: { 'content-type': 'application/json' }, bodyText: '{"id":1}'
    });
    assert.strictEqual(check.matched, true);
    assert.strictEqual(check.path, '/pets/{id}');
    assert.deepStrictEqual(check.findings, []);
  });

  await test('drift markup escapes findings and shows the matches-spec badge', () => {
    assert.strictEqual(renderDriftSection({ matched: true, findings: [] }), '<span class="drift-ok">matches spec</span>');
    const html = renderDriftSection({
      matched: true,
      findings: [{ kind: 'added', path: '$.<x>', expected: '<b>', actual: '<i>', message: 'field added' }]
    });
    assert.ok(html.includes('Drift'));
    assert.ok(html.includes('field added'));
    assert.ok(html.includes('&lt;b&gt;'));
    assert.ok(!html.includes('<b>'));
    assert.ok(renderDriftSection({ matched: false, findings: [] }).includes('no matching operation'));
  });

  await test('runner records contract failures for a folder and a pass for a match', async () => {
    const { CollectionRunner } = require('../../out/runner');
    const { reportToJUnit, reportToSummary, exitCodeFor } = require('../../out/runnerReportCli');
    const server = await listen(mockServer());
    try {
      const doc = specFor(server.base);
      const good = req('good', 'GET', `${server.base}/health`);
      const bad = req('bad', 'GET', `${server.base}/pets/drift`);
      const folder = {
        id: 'folder', kind: 'folder', name: 'api', children: [good, bad]
      };
      const report = await new CollectionRunner().run('Pets', folder, baseOpts(), { env: undefined, vars: new Map() }, async () => undefined, 1, 0, {
        contract: { document: doc }
      });
      assert.strictEqual(report.errors, 0);
      assert.ok(report.items[0].result.contract.matched);
      assert.deepStrictEqual(report.items[0].result.contract.findings, []);
      assert.ok(report.items[0].tests.some(row => row.pass && row.name === 'contract'));
      assert.ok(report.items[1].result.contract.findings.some(f => f.kind === 'added' && f.path === '$.extra'));
      assert.ok(report.items[1].result.contract.findings.some(f => f.kind === 'required' && f.path === '$.id'));
      assert.ok(report.items[1].tests.some(row => !row.pass && row.name.includes('$.tags[1]')));
      assert.strictEqual(exitCodeFor(report), 1);
      const xml = reportToJUnit(report);
      assert.ok(xml.includes('$.extra'));
      assert.ok(xml.includes('field added'));
      assert.ok(xml.includes('<failure'));
      const summary = reportToSummary(report);
      assert.ok(summary.includes('good: matches spec'));
      assert.ok(summary.includes('bad $.extra field added'));
    } finally {
      server.close();
    }
  });

  await test('puffin run --contract passes a matching spec and fails drift into JUnit', async () => {
    const server = await listen(mockServer());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-contract-'));
    const dataFile = path.join(dir, 'puffin-data.json');
    const specFile = path.join(dir, 'pets.openapi.json');
    const passJunit = path.join(dir, 'pass.xml');
    const failJunit = path.join(dir, 'fail.xml');
    fs.writeFileSync(specFile, JSON.stringify(specFor(server.base)));
    const stamp = { createdAt: 1, updatedAt: 1 };
    fs.writeFileSync(dataFile, JSON.stringify({
      version: 1,
      activeEnvironmentId: null,
      history: [],
      environments: [],
      collections: [
        {
          id: 'pass', name: 'Pass', envIds: [], openapi: { path: 'pets.openapi.json' }, ...stamp,
          root: { id: 'root-pass', kind: 'folder', name: '__root__', children: [req('health', 'GET', `${server.base}/health`)] }
        },
        {
          id: 'drift', name: 'Drift', envIds: [], ...stamp,
          root: {
            id: 'root-drift', kind: 'folder', name: '__root__', children: [
              req('drift', 'GET', `${server.base}/pets/drift`),
              req('empty', 'GET', `${server.base}/pets/empty`),
              req('status', 'GET', `${server.base}/status`),
              req('plain', 'GET', `${server.base}/pets/plain`)
            ]
          }
        }
      ]
    }));
    try {
      const pass = await runCli([
        'run', '--collection', 'Pass', '--contract',
        '--data-file', dataFile, '--license-key', 'PF-TEST-contract',
        '--timeout', '5000', '--junit', passJunit
      ]);
      assert.strictEqual(pass.code, 0, pass.stderr + pass.stdout);
      assert.ok(pass.stdout.includes('matches spec'), pass.stdout);
      assert.ok(!fs.readFileSync(passJunit, 'utf8').includes('<failure'));

      const fail = await runCli([
        'run', '--collection', 'Drift', '--contract', specFile,
        '--data-file', dataFile, '--license-key', 'PF-TEST-contract',
        '--timeout', '5000', '--junit', failJunit
      ]);
      assert.strictEqual(fail.code, 1, fail.stderr + fail.stdout);
      assert.ok(fail.stdout.includes('field added'), fail.stdout);
      assert.ok(fail.stdout.includes('required field missing'), fail.stdout);
      assert.ok(fail.stdout.includes('type changed'), fail.stdout);
      assert.ok(fail.stdout.includes('field removed'), fail.stdout);
      assert.ok(fail.stdout.includes('unexpected status code'), fail.stdout);
      assert.ok(fail.stdout.includes('content-type mismatch'), fail.stdout);
      const xml = fs.readFileSync(failJunit, 'utf8');
      assert.ok(xml.includes('<failure'));
      assert.ok(xml.includes('$.extra'));
      assert.ok(xml.includes('$.id'));
      assert.ok(xml.includes('content-type'));

      const missing = await runCli([
        'run', '--collection', 'Drift', '--contract',
        '--data-file', dataFile, '--license-key', 'PF-TEST-contract'
      ]);
      assert.strictEqual(missing.code, 2, missing.stderr + missing.stdout);
      assert.match(missing.stderr, /OpenAPI spec/);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
};

function specFor(base) {
  return {
    openapi: '3.0.3',
    info: { title: 'Pets', version: '1.0.0' },
    servers: [{ url: base }],
    paths: {
      '/health': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: {
                type: 'object', required: ['ok'], additionalProperties: false,
                properties: { ok: { type: 'boolean' } }
              } } }
            }
          }
        }
      },
      '/pets/{id}': {
        get: {
          responses: {
            '200': { description: 'pet', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } }
          }
        }
      },
      '/status': {
        get: {
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } }
          }
        }
      }
    },
    components: {
      schemas: {
        Pet: {
          type: 'object',
          required: ['id', 'name'],
          additionalProperties: false,
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            address: {
              type: 'object', required: ['city'], additionalProperties: false,
              properties: { city: { type: 'string' } }
            }
          }
        }
      }
    }
  };
}

function mockServer() {
  return http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/health')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.startsWith('/status')) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (url.startsWith('/pets/empty')) {
      res.setHeader('Content-Type', 'application/json');
      res.end('');
      return;
    }
    if (url.startsWith('/pets/plain')) {
      res.setHeader('Content-Type', 'text/plain');
      res.end('nope');
      return;
    }
    if (url.startsWith('/pets/drift')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name: 2, extra: true, tags: ['ok', 1], address: { city: 3, zip: 'n' } }));
      return;
    }
    res.statusCode = 404;
    res.end('no');
  });
}

function req(id, method, url) {
  return {
    id, kind: 'request', name: id, method, url, headers: [],
    scripts: { preRequest: [], test: [] }, createdAt: 1, updatedAt: 1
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

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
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
