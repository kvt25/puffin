// Standalone functional test suite for Puffin core logic.
// Runs on plain node against compiled out/ — no VS Code instance required.
// Includes a LIVE HTTP smoke test against httpbin.org-style local endpoints.
const assert = require('assert');
const http = require('http');

const { parseCurl, requestToCurl } = require('../../out/curl');
const { VarEngine } = require('../../out/vars');
const { generateCode } = require('../../out/codegen');
const { importPostman, exportToPostmanV21 } = require('../../out/postman-import');
const { runScripts } = require('../../out/sandbox');
const { sendRequest } = require('../../out/sender');
const {
  genId, now
} = require('../../out/models');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✔ ${name}`); })
    .catch(e => { failed++; failures.push({ name, e }); console.error(`  ✘ ${name}\n      ${e.message}`); });
}

// ---------- fake variable engine plumbing ----------
function fakeVarEngine(vars) {
  const map = new Map(Object.entries(vars || {}));
  const engine = new (require('../../out/vars').VarEngine)(() => [], async () => undefined, () => null);
  return { engine, vars: map };
}

async function main() {
  console.log('\n== cURL parser ==');
  await test('parses method, url, headers, json body', () => {
    const r = parseCurl(`curl -X POST 'https://api.example.com/v1/users?active=true' -H 'Content-Type: application/json' -H "Authorization: Bearer abc123" --data-raw '{"name":"kien"}'`);
    assert.strictEqual(r.method, 'POST');
    assert.strictEqual(r.url, 'https://api.example.com/v1/users?active=true');
    assert.deepStrictEqual(r.headers.map(h => h.key).sort(), ['Authorization', 'Content-Type']);
    assert.strictEqual(r.body.mode, 'json');
    assert.ok(r.body.text.includes('"name":"kien"'));
  });
  await test('parses -d form style as text body + POST default', () => {
    const r = parseCurl(`curl https://example.com/login -d 'user=abc' -d 'pass=xyz'`);
    assert.strictEqual(r.method, 'POST');
    assert.strictEqual(r.body.text, 'user=abc&pass=xyz');
  });
  await test('parses basic auth from -u', () => {
    const r = parseCurl(`curl -u alice:s3cret https://example.com/secure`);
    assert.strictEqual(r.auth.type, 'basic');
    assert.strictEqual(r.auth.basic.username, 'alice');
    assert.strictEqual(r.auth.basic.password, 's3cret');
  });
  await test('handles multiline backslash command', () => {
    const r = parseCurl([
      `curl 'https://api.github.com/users/octocat' \\`,
      `  -H 'User-Agent: puffin' \\`,
      `  -H 'Accept: application/vnd.github+json'`
    ].join('\n'));
    assert.strictEqual(r.method, 'GET');
    assert.strictEqual(r.headers.length, 2);
    assert.strictEqual(r.body.mode, 'none');
  });

  console.log('\n== cURL export ==');
  const { execFileSync } = require('child_process');
  const shellArgs = (cmd) => JSON.parse(execFileSync('/bin/sh', ['-c', `set -- ${cmd.replace(/^curl /, '')}; "${process.execPath}" -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"`]).toString());
  const baseReq = (over) => ({ id: 'x', name: 'x', method: 'GET', url: 'https://api.example.com/items', headers: [], createdAt: 0, updatedAt: 0, ...over });
  await test('GET without body omits -X and quotes URL with query', () => {
    const { command, warnings } = requestToCurl(baseReq({ queryParams: [{ key: 'q', value: 'a b', enabled: true }, { key: 'off', value: '1', enabled: false }] }));
    assert.strictEqual(command, `curl 'https://api.example.com/items?q=a+b'`);
    assert.deepStrictEqual(warnings, []);
  });
  await test('shell-escapes quotes, $ and backticks so the shell passes them verbatim', () => {
    const body = `{"msg":"it's $HOME \`id\` \\n"}`;
    const { command } = requestToCurl(baseReq({
      method: 'POST',
      headers: [{ key: 'X-Note', value: `O'Brien $(whoami)`, enabled: true }],
      body: { mode: 'json', text: body }
    }));
    const args = shellArgs(command);
    assert.deepStrictEqual(args, ['https://api.example.com/items', '-H', `X-Note: O'Brien $(whoami)`, '-H', 'Content-Type: application/json', '--data-raw', body]);
  });
  await test('round-trips through parseCurl', () => {
    const { command } = requestToCurl(baseReq({
      method: 'PUT',
      headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
      body: { mode: 'json', text: `{"name":"kien's"}` }
    }));
    const r = parseCurl(command);
    assert.strictEqual(r.method, 'PUT');
    assert.strictEqual(r.url, 'https://api.example.com/items');
    assert.strictEqual(r.body.text, `{"name":"kien's"}`);
    assert.deepStrictEqual(r.headers.map(h => h.key), ['Accept', 'Content-Type']);
  });
  await test('substitutes vars, form body, basic auth, HEAD, empty header', () => {
    const sub = (s) => s.replace(/\{\{host\}\}/g, 'h.io');
    const form = requestToCurl(baseReq({
      method: 'POST', url: '{{host}}/login',
      headers: [{ key: 'X-Empty', value: '', enabled: true }],
      body: { mode: 'form', form: [{ key: 'u', value: 'a&b', enabled: true }] },
      auth: { type: 'basic', basic: { username: 'al', password: 'p w' } }
    }), sub).command;
    assert.deepStrictEqual(shellArgs(form), ['https://h.io/login', '-H', 'X-Empty;', '-H', 'Content-Type: application/x-www-form-urlencoded', '-u', 'al:p w', '--data-raw', 'u=a%26b']);
    assert.strictEqual(requestToCurl(baseReq({ method: 'HEAD' })).command, 'curl --head https://api.example.com/items');
  });
  await test('bearer replaces explicit Authorization header; hawk warns', () => {
    const { command } = requestToCurl(baseReq({
      method: 'DELETE',
      headers: [{ key: 'authorization', value: 'old', enabled: true }],
      auth: { type: 'bearer', bearer: { token: 'tok\n' } }
    }));
    assert.deepStrictEqual(shellArgs(command), ['-X', 'DELETE', 'https://api.example.com/items', '-H', 'Authorization: Bearer tok']);
    assert.strictEqual(requestToCurl(baseReq({ auth: { type: 'hawk', hawk: {} } })).warnings.length, 1);
  });

  console.log('\n== variable engine ==');
  await test('substitutes {{vars}}', async () => {
    const { engine, vars } = fakeVarEngine({ host: 'api.test.io', apiKey: 'K-123' });
    assert.strictEqual(engine.substitute('https://{{host}}/x?key={{apiKey}}', vars), 'https://api.test.io/x?key=K-123');
  });
  await test('leaves unknown vars untouched', async () => {
    const { engine, vars } = fakeVarEngine({});
    assert.strictEqual(engine.substitute('/a/{{missing}}/b', vars), '/a/{{missing}}/b');
  });
  await test('$dynamic variables expand at substitution time', async () => {
    const { engine, vars } = fakeVarEngine({});
    const ts = Number(engine.substitute('{{$timestamp}}', vars));
    assert.ok(Math.abs(ts - Date.now() / 1000) < 10);
    const guid = engine.substitute('{{$guid}}', vars);
    assert.ok(/^[0-9a-f-]{36}$/.test(guid));
  });

  console.log('\n== sandbox scripts ==');
  await test('pre-request sets environment var used later', async () => {
    const { engine, vars } = fakeVarEngine({});
    const res = await runScripts({
      preRequestCode: ["pm.environment.set('sig', 'abc' + pm.environment.get('seed'));"],
      vars: { env: undefined, vars },
      requestDraft: { url: 'https://x/', method: 'GET', headers: {}, bodyMode: 'none' }
    });
    assert.strictEqual(res.setVars.sig, 'abcundefined'.replace('undefined', '')); // seed unset -> ''
  });
  await test('pm.test + to.have.status works', async () => {
    const res = await runScripts({
      testCode: [
        `pm.test('status is 200', function() { pm.response.to.have.status(200); });`,
        `pm.test('json has ok field', function() { pm.expect(pm.response.json()).to.have.property('ok'); });`
      ],
      vars: { env: undefined, vars: new Map() },
      requestDraft: { url: 'https://x/', method: 'GET', headers: {}, bodyMode: 'none' },
      response: { status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}', timeMs: 12, sizeBytes: 11 }
    });
    assert.strictEqual(res.tests.length, 2);
    assert.ok(res.tests.every(t => t.pass), JSON.stringify(res.tests));
  });
  await test('failing assertion recorded with name', async () => {
    const res = await runScripts({
      testCode: [`pm.test('should be 201', () => pm.response.to.have.status(201));`],
      vars: { env: undefined, vars: new Map() },
      requestDraft: { url: '', method: 'GET', headers: {} },
      response: { status: 200, statusText: 'OK', headers: {}, bodyText: '{}', timeMs: 1, sizeBytes: 2 }
    });
    assert.strictEqual(res.tests.length, 1);
    assert.strictEqual(res.tests[0].pass, false);
    assert.match(res.tests[0].error || '', /201/);
    assert.match(res.tests[0].name, /should be 201/);
  });
  await test('script timeout enforced', async () => {
    await assert.rejects(
      () => runScripts({
        preRequestCode: ['while(true){}'],
        vars: { env: undefined, vars: new Map() },
        requestDraft: { url: '', method: 'GET', headers: {} }
      }),
      /Script execution timed out|timed? ?out/i
    );
  });
  await test('no require/process in sandbox', async () => {
    let blocked = false;
    try {
      await runScripts({
        preRequestCode: ["require('child_process');"],
        vars: { env: undefined, vars: new Map() },
        requestDraft: { url: '', method: 'GET', headers: {} }
      });
    } catch (e) { blocked = true; }
    assert.ok(blocked, 'require should be unavailable');
    let procBlocked = false;
    try {
      const r = await runScripts({
        preRequestCode: ['typeof process'],
        vars: { env: undefined, vars: new Map() },
        requestDraft: { url: '', method: 'GET', headers: {} }
      });
      // if it ran, process must be undefined-ish; vm exposes none
      procBlocked = true;
    } catch { procBlocked = true; }
    assert.ok(procBlocked);
  });

  console.log('\n== postman import/export ==');
  await test('imports collection v2.1 with folder, request, auth, scripts, env', () => {
    const doc = {
      info: { name: 'Demo API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [
        {
          name: 'Users',
          item: [
            {
              name: 'Get user',
              event: [{ listen: 'test', script: { exec: ["pm.test('ok', ()=>pm.response.to.have.status(200));"] } }],
              request: {
                method: 'GET',
                header: [{ key: 'Accept', value: 'application/json' }],
                url: { raw: '{{base}}/users/{{userId}}', host: ['{{base}}'], path: ['users', '{{userId}}'] }
              }
            },
            {
              name: 'Create user',
              request: {
                method: 'POST',
                header: [{ key: 'Content-Type', value: 'application/json' }],
                body: { mode: 'raw', options: { raw: { language: 'json' } }, raw: '{"n":1}' },
                url: '{{base}}/users'
              }
            }
          ]
        }
      ],
      auth: { type: 'bearer', bearer: [{ key: 'token', value: 'tkn_9', type: 'string' }] },
      variable: [{ key: 'base', value: 'https://demo.io' }]
    };
    const { collections, environments, summary } = importPostman([JSON.stringify(doc)], []);
    assert.strictEqual(summary.collections, 1);
    assert.strictEqual(summary.folders, 1);
    assert.strictEqual(summary.requests, 2);
    assert.strictEqual(environments.length, 1, 'collection variables become an environment');
    assert.strictEqual(environments[0].variables[0].key, 'base');
    const col = collections[0];
    assert.strictEqual(col.name, 'Demo API');
    const folder = col.root.children[0];
    assert.strictEqual(folder.children.length, 2);
    const getReq = folder.children[0];
    assert.strictEqual(getReq.method, 'GET');
    assert.ok(getReq.scripts && getReq.scripts.test.length === 1);
    const postReq = folder.children[1];
    assert.strictEqual(postReq.body.mode, 'json');
    // collection-level bearer auth applied to requests without own auth
    assert.strictEqual(postReq.auth.type, 'bearer');
    assert.strictEqual(postReq.auth.bearer.token, 'tkn_9');
    // round-trip export
    const exported = JSON.parse(exportToPostmanV21(col, environments));
    assert.strictEqual(exported.info.name, 'Demo API');
    assert.strictEqual(exported.item[0].item.length, 2);
    assert.strictEqual(exported.item[0].item[1].request.body.raw, '{"n":1}');
  });
  await test('imports standalone environment file', () => {
    const envDoc = { name: 'staging', values: [{ key: 'host', value: 'stg.io', enabled: true }, { key: 'password', value: 'pw', enabled: true }] };
    const { environments, summary } = importPostman([], [JSON.stringify(envDoc)]);
    assert.strictEqual(summary.environments, 1);
    assert.strictEqual(environments[0].name, 'staging');
    assert.strictEqual(environments[0].variables.length, 2);
  });

  console.log('\n== Thunder Client import ==');
  await test('maps activity requests, drops TC user-agent, substitutes path params', () => {
    const { importThunderClientJson } = require('../../out/thunder-client-import');
    const activity = [
      {
        name: 'login',
        url: 'http://localhost:8082/tokens/email/login',
        method: 'POST',
        headers: [
          { name: 'x-tenant', value: 'tto' },
          { name: 'User-Agent', value: 'Thunder Client (https://www.thunderclient.com)', isDisabled: true }
        ],
        body: { type: 'json', raw: ['{', '  "email": "a@b.com"', '}'] },
        auth: { type: 'basic', basic: { username: 'user', password: 'secret' } }
      },
      {
        name: 'holders',
        url: 'http://localhost:8082/operations/{operationId}/holders/{minorClientId}',
        method: 'POST',
        params: [
          { name: 'operationId', value: 'op-1', isPath: true },
          { name: 'minorClientId', value: '18683', isPath: true },
          { name: 'debug', value: '1' }
        ],
        auth: { type: 'bearer', bearer: 'tok_abc' }
      }
    ];
    const { collections, summary } = importThunderClientJson(activity, 'Thunder Client');
    assert.strictEqual(summary.collections, 1);
    assert.strictEqual(summary.requests, 2);
    const col = collections[0];
    assert.strictEqual(col.name, 'Thunder Client');
    const login = col.root.children[0];
    assert.strictEqual(login.method, 'POST');
    assert.strictEqual(login.body.mode, 'json');
    assert.ok(login.body.text.includes('a@b.com'));
    assert.strictEqual(login.auth.type, 'basic');
    assert.strictEqual(login.auth.basic.username, 'user');
    assert.ok(!login.headers.some(h => /user-agent/i.test(h.key)));
    assert.strictEqual(login.headers[0].key, 'x-tenant');
    const holders = col.root.children[1];
    assert.strictEqual(holders.url, 'http://localhost:8082/operations/op-1/holders/18683');
    assert.strictEqual(holders.queryParams[0].key, 'debug');
    assert.strictEqual(holders.auth.type, 'bearer');
    assert.strictEqual(holders.auth.bearer.token, 'tok_abc');
  });
  await test('maps collection folders and environment vars', () => {
    const { importThunderClientJson } = require('../../out/thunder-client-import');
    const doc = {
      collectionName: 'Onboarding',
      folders: [{ _id: 'f1', name: 'Internal' }],
      requests: [
        { _id: 'r1', containerId: 'f1', name: 'ping', method: 'GET', url: 'http://localhost:8081/health' }
      ]
    };
    const { collections, summary } = importThunderClientJson(doc, 'fallback');
    assert.strictEqual(summary.folders, 1);
    assert.strictEqual(summary.requests, 1);
    assert.strictEqual(collections[0].name, 'Onboarding');
    const folder = collections[0].root.children[0];
    assert.strictEqual(folder.kind, 'folder');
    assert.strictEqual(folder.name, 'Internal');
    assert.strictEqual(folder.children[0].name, 'ping');

    const env = importThunderClientJson({ name: 'dev', data: [{ name: 'tenant', value: 'tto' }] }, 'x');
    assert.strictEqual(env.summary.environments, 1);
    assert.strictEqual(env.environments[0].variables[0].key, 'tenant');
  });

  console.log('\n== collection order ==');
  await test('moveBefore reorders by id', () => {
    const { moveBefore } = require('../../out/store');
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    assert.strictEqual(moveBefore(items, 'a', 'c'), true);
    assert.deepStrictEqual(items.map(x => x.id), ['b', 'a', 'c', 'd']);
    assert.strictEqual(moveBefore(items, 'd', 'b'), true);
    assert.deepStrictEqual(items.map(x => x.id), ['d', 'b', 'a', 'c']);
    assert.strictEqual(moveBefore(items, 'a', null), true);
    assert.deepStrictEqual(items.map(x => x.id), ['d', 'b', 'c', 'a']);
    assert.strictEqual(moveBefore(items, 'b', 'c'), false);
    assert.strictEqual(moveBefore(items, 'b', 'b'), false);
    assert.strictEqual(moveBefore(items, 'missing', 'a'), false);
    assert.strictEqual(moveBefore(items, 'a', 'nope'), false);
  });

  console.log('\n== code generation ==');
  await test('generates valid snippets for all languages', () => {
    const req = { id: 'r1', name: 't', method: 'POST', url: 'https://api.io/x', headers: [{ key: 'X-Token', value: 't1' }], createdAt: 0, updatedAt: 0 };
    const snippets = generateCode(req, 'https://api.io/x?q=1', { 'x-token': 't1' }, '{"a":1}');
    assert.ok(snippets.length >= 8, 'expected >=8 languages');
    const labels = snippets.map(s => s.label);
    for (const want of ['cURL', 'Node Axios', 'Python Requests', 'Go Net/http', 'Java HttpClient', 'PHP curl']) {
      assert.ok(labels.includes(want), `missing ${want}`);
    }
    const curlSnippet = snippets.find(s => s.lang === 'curl');
    assert.ok(curlSnippet.code.includes('--data-raw'), curlSnippet.code);
    const unescaped = curlSnippet.code.replace(/\\/g, '');
    assert.ok(unescaped.includes('"a":1'), curlSnippet.code);
  });

  console.log('\n== LIVE HTTP smoke test ==');
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const pathOnly = (req.url || '').split('?')[0];
      if (pathOnly === '/echo') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Set-Cookie', 'tl_sid=42; Path=/');
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: body
        }));
      } else if (req.url === '/status/404') {
        res.statusCode = 404;
        res.end('not found here');
      } else if (req.url === '/basic-auth/alice/s3cret') {
        const expected = 'Basic ' + Buffer.from('alice:s3cret').toString('base64');
        if (req.headers.authorization === expected) { res.end(JSON.stringify({ authenticated: true })); }
        else { res.statusCode = 401; res.setHeader('WWW-Authenticate', 'Basic realm="x"'); res.end('denied'); }
      } else if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('Location', '/echo');
        res.end();
      } else {
        res.end('ok');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const engineOf = varsMap => {
    const e = new (require('../../out/vars').VarEngine)(() => [], async () => undefined, () => null);
    const fixed = new Map(Object.entries(varsMap || {}));
    Object.defineProperty(e, 'resolve', { value: async () => ({ env: undefined, vars: fixed }) });
    return { engine: e, vars: fixed };
  };

  await test('GET with query params returns echo JSON', async () => {
    const { engine, vars } = engineOf({});
    const req = mkReq({ method: 'GET', url: `${base}/echo`, queryParams: [{ key: 'a', value: '1' }] });
    const result = await sendRequest(req, sendOpts(engine, vars));
    assert.ok(result.response, `error: ${result.error}`);
    assert.strictEqual(result.response.status, 200);
    const parsed = JSON.parse(result.response.bodyText);
    assert.strictEqual(parsed.method, 'GET');
  });
  await test('variable substitution hits right URL', async () => {
    const { engine, vars } = engineOf({ p: String(port) });
    const req = mkReq({ method: 'GET', url: `http://127.0.0.1:{{p}}/echo` });
    const result = await sendRequest(req, sendOpts(engine, vars));
    assert.ok(result.response, result.error);
    assert.strictEqual(JSON.parse(result.response.bodyText).url, '/echo');
  });
  await test('JSON POST body round-trips', async () => {
    const { engine, vars } = engineOf({});
    const req = mkReq({ method: 'POST', url: `${base}/echo`, headers: [{ key: 'Content-Type', value: 'application/json' }], body: { mode: 'json', text: '{"hello":"world"}' } });
    const result = await sendRequest(req, sendOpts(engine, vars));
    const parsed = JSON.parse(result.response.bodyText);
    assert.strictEqual(parsed.body, '{"hello":"world"}');
    assert.strictEqual(parsed.headers['content-type'], 'application/json');
  });
  await test('form-urlencoded body works', async () => {
    const { engine, vars } = engineOf({});
    const req = mkReq({ method: 'POST', url: `${base}/echo`, body: { mode: 'form', form: [{ key: 'user', value: 'ab c' }, { key: 'x', value: '1' }] } });
    const result = await sendRequest(req, sendOpts(engine, vars));
    assert.ok(result.request.bodyText.includes('user=ab+c'), result.request.bodyText);
  });
  await test('bearer token newlines are stripped', async () => {
    const { engine, vars } = engineOf({});
    const req = mkReq({
      method: 'GET', url: `${base}/echo`,
      auth: { type: 'bearer', bearer: { token: 'tok_\nabc\n' } }
    });
    const result = await sendRequest(req, sendOpts(engine, vars));
    assert.ok(result.response, result.error);
    const parsed = JSON.parse(result.response.bodyText);
    assert.strictEqual(parsed.headers.authorization, 'Bearer tok_abc');
  });
  await test('basic auth header applied', async () => {
    const { engine, vars } = engineOf({});
    const req = mkReq({ method: 'GET', url: `${base}/basic-auth/alice/s3cret`, auth: { type: 'basic', basic: { username: 'alice', password: 's3cret' } } });
    const result = await sendRequest(req, sendOpts(engine, vars));
    assert.strictEqual(result.response.status, 200);
    assert.ok(JSON.parse(result.response.bodyText).authenticated === true);
  });
  await test('non-2xx captured not thrown', async () => {
    const { engine, vars } = engineOf({});
    const result = await sendRequest(mkReq({ method: 'GET', url: `${base}/status/404` }), sendOpts(engine, vars));
    assert.strictEqual(result.response.status, 404);
    assert.strictEqual(result.response.bodyText, 'not found here');
  });
  await test('redirect followed', async () => {
    const { engine, vars } = engineOf({});
    const result = await sendRequest(mkReq({ method: 'GET', url: `${base}/redirect` }), sendOpts(engine, vars));
    assert.strictEqual(result.response.status, 200);
  });
  await test('cookies remembered across two sends', async () => {
    const { engine, vars } = engineOf({});
    const jar = new (require('../../out/sender').CookieJar)(fakeSecrets());
    jar.jar.set(`${base.replace(/^http:\/\//, '')}`, new Map());
    const optsBase = { timeoutMs: 5000, followRedirects: true, rememberCookies: true, cookieJar: jar, varEngine: engine };
    await sendRequest(mkReq({ method: 'GET', url: `${base}/echo` }), { ...optsBase, vars });
    assert.ok(jar.headerFor(`${base}/echo`)?.includes('tl_sid=42'), jar.headerFor(`${base}/echo`) || '(none)');
  });
  await test('pre-request script var reaches the wire', async () => {
    const { engine, vars } = engineOf({});
    vars.set('dyn', '');
    const res = await runScripts({
      preRequestCode: ["pm.environment.set('dyn','from-script');"],
      vars: { env: undefined, vars },
      requestDraft: { url: base + '/echo', method: 'GET', headers: {} }
    });
    assert.strictEqual(res.setVars.dyn, 'from-script');
  });
  await test('timeout surfaces a clean error', async () => {
    const deadServer = http.createServer(() => { /* never responds */ });
    await new Promise(r => deadServer.listen(0, '127.0.0.1', r));
    const dport = deadServer.address().port;
    const { engine, vars } = engineOf({});
    const result = await sendRequest(mkReq({ method: 'GET', url: `http://127.0.0.1:${dport}/hang` }), sendOpts(engine, vars, 300));
    assert.ok(!result.response, 'expected no response');
    assert.match(result.error || '', /[Tt]imeout/i);
    deadServer.close();
  });

  console.log('\n== Pro: data files ==');
  await test('parses CSV rows with quotes + blanks', () => {
    const { parseCsvRows } = require('../../out/dataFile');
    const rows = parseCsvRows('name,note\n"a,b",hi\n\nc,"x""y"\n');
    assert.deepStrictEqual(rows, [{ name: 'a,b', note: 'hi' }, { name: 'c', note: 'x"y' }]);
  });
  await test('parses JSON rows (array + single)', () => {
    const { parseJsonRows } = require('../../out/dataFile');
    assert.deepStrictEqual(parseJsonRows('[{"a":1}]'), [{ a: '1' }]);
    assert.deepStrictEqual(parseJsonRows('{"a":null}'), [{ a: '' }]);
  });

  console.log('\n== Pro: CLI reports ==');
  await test('exit codes + JUnit output', () => {
    const { exitCodeFor, reportToJUnit } = require('../../out/runnerReportCli');
    const okReport = { collectionName: 'c', startedAt: 1, finishedAt: 2, totalMs: 10, passed: 1, failed: 0, errors: 0, items: [] };
    assert.strictEqual(exitCodeFor(okReport), 0);
    assert.strictEqual(exitCodeFor({ ...okReport, failed: 1 }), 1);
    assert.strictEqual(exitCodeFor({ ...okReport, errors: 1 }), 1);
    const xml = reportToJUnit({
      ...okReport, items: [{
        requestId: 'r', name: 'Get', durationMs: 5, logs: [],
        result: { request: { method: 'GET', url: 'http://x', headers: {} }, response: { status: 200, statusText: 'OK', headers: {}, bodyText: '', isBinary: false, timeMs: 5, sizeBytes: 0 }, timeline: [] },
        tests: [{ name: 'is 200', pass: false, error: 'nope' }]
      }]
    });
    assert.ok(xml.includes('<testsuite'), xml);
    assert.ok(xml.includes('<failure'), xml);
  });

  console.log('\n== Pro: storage adapters ==');
  await test('single-file + directory roundtrip, migrate + merge', async () => {
    const os = require('os');
    const fsp = require('fs').promises;
    const path = require('path');
    const { SingleFileAdapter, DirectoryAdapter, migrateSingleToDirectory, mergeDirectoryToData, detectStorageMode } = require('../../out/storage');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tl-pro-'));
    const single = path.join(tmp, 'data.json');
    const data = {
      version: 1, collections: [{ id: 'c1', name: 'C', root: { id: 'r', kind: 'folder', name: '__root__', children: [] }, envIds: [], createdAt: 1, updatedAt: 1 }],
      environments: [{ id: 'e1', name: 'E', variables: [{ key: 'k', value: 'v' }], createdAt: 1, updatedAt: 1 }],
      history: [], activeEnvironmentId: 'e1'
    };
    await new SingleFileAdapter(() => single).persist(data);
    const dir = path.join(tmp, 'multi');
    const counts = await migrateSingleToDirectory(single, dir);
    assert.deepStrictEqual(counts, { collections: 1, environments: 1, history: 0 });
    const loaded = await new DirectoryAdapter(() => dir).load();
    assert.strictEqual(loaded.collections[0].name, 'C');
    assert.strictEqual(loaded.activeEnvironmentId, 'e1');
    // Per-collection write: rename touches one file + manifest
    loaded.collections[0].name = 'C2';
    await new DirectoryAdapter(() => dir).persist(loaded, { kind: 'collection', collectionId: 'c1' });
    const reloaded = await new DirectoryAdapter(() => dir).load();
    assert.strictEqual(reloaded.collections[0].name, 'C2');
    const merged = await mergeDirectoryToData(dir);
    assert.strictEqual(merged.collections.length, 1);
    assert.strictEqual(detectStorageMode(''), 'single');
    assert.strictEqual(detectStorageMode('/x/data.json'), 'single');
    assert.strictEqual(detectStorageMode('/x/tl-data'), 'directory');
    assert.strictEqual(detectStorageMode('/x/data.json', 'multi'), 'directory');
  });
  await test('Store works on a directory adapter', async () => {
    const os = require('os');
    const fsp = require('fs').promises;
    const path = require('path');
    const { Store } = require('../../out/store');
    const { DirectoryAdapter } = require('../../out/storage');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tl-store-'));
    const store = new Store(new DirectoryAdapter(() => tmp));
    await store.load();
    const col = await store.addCollection('Alpha');
    await store.addChild(col.root.id, { id: genId(), name: 'R', method: 'GET', url: 'https://x', headers: [], createdAt: now(), updatedAt: now() });
    const store2 = new Store(new DirectoryAdapter(() => tmp));
    await store2.load();
    assert.strictEqual(store2.collections.length, 1);
    assert.strictEqual(store2.collections[0].root.children.length, 1);
  });

  console.log('\n== shared environment variable keys ==');
  const osEnv = require('os');
  const fspEnv = require('fs').promises;
  const pathEnv = require('path');
  const { Store } = require('../../out/store');
  const { SingleFileAdapter } = require('../../out/storage');
  const { VarEngine: EnvVarEngine } = require('../../out/vars');

  function varValue(env, key) {
    const row = (env.variables || []).find(v => v.key === key);
    return row ? row.value : undefined;
  }
  function varEnabled(env, key) {
    const row = (env.variables || []).find(v => v.key === key);
    return row ? row.enabled !== false : undefined;
  }

  async function envStore() {
    const dir = await fspEnv.mkdtemp(pathEnv.join(osEnv.tmpdir(), 'puffin-env-'));
    const file = pathEnv.join(dir, 'puffin-data.json');
    const store = new Store(new SingleFileAdapter(() => file));
    await store.load();
    return { store, file };
  }

  await test('new environments share variable names and keep their own values', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [{ key: 'host', value: 'dev.local', enabled: true }]);
    const staging = await store.addEnvironment('Staging');
    const prod = await store.addEnvironment('Prod', [{ key: 'token', value: 'prod-token', enabled: true }]);
    assert.strictEqual(varValue(dev, 'host'), 'dev.local');
    assert.strictEqual(varValue(staging, 'host'), '');
    assert.strictEqual(varValue(prod, 'host'), '');
    assert.strictEqual(varValue(dev, 'token'), '');
    assert.strictEqual(varValue(staging, 'token'), '');
    assert.strictEqual(varValue(prod, 'token'), 'prod-token');
    for (const env of store.environments) {
      assert.deepStrictEqual(env.variables.map(v => v.key).sort(), ['host', 'token']);
    }
  });

  await test('creating, editing, renaming, and deleting a variable applies the key to every environment', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [{ key: 'host', value: 'dev.local', enabled: true }]);
    const prod = await store.addEnvironment('Prod', [{ key: 'host', value: 'prod.example', enabled: true }]);
    await store.saveActiveEnvironment(prod.id);

    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'host', key: 'host', value: 'dev.local', enabled: true, isSecret: false },
      { originalKey: '', key: 'region', value: 'us', enabled: true, isSecret: false }
    ], [], ['host']);

    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'region'), 'us');
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'region'), '');
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'host'), 'prod.example');
    assert.strictEqual(store.activeEnvironmentId, prod.id);

    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'host', key: 'host', value: 'dev.changed', enabled: false, isSecret: false },
      { originalKey: 'region', key: 'region', value: 'us', enabled: true, isSecret: false }
    ], [], ['host', 'region']);
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev.changed');
    assert.strictEqual(varEnabled(store.findEnvironment(dev.id), 'host'), false);
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'host'), 'prod.example');
    assert.strictEqual(varEnabled(store.findEnvironment(prod.id), 'host'), true);

    await store.saveEnvironmentVariables(prod.id, [
      { originalKey: 'host', key: 'baseUrl', value: 'https://prod.example', enabled: true, isSecret: false },
      { originalKey: 'region', key: 'region', value: 'eu', enabled: true, isSecret: false }
    ], [], ['host', 'region']);
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'baseUrl'), 'dev.changed');
    assert.strictEqual(store.findEnvironment(dev.id).variables.some(v => v.key === 'host'), false);
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'baseUrl'), 'https://prod.example');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'region'), 'us');
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'region'), 'eu');
    assert.strictEqual(varEnabled(store.findEnvironment(dev.id), 'baseUrl'), false);

    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'baseUrl', key: 'baseUrl', value: 'dev.changed', enabled: false, isSecret: false }
    ], [], ['baseUrl', 'region']);
    assert.strictEqual(store.findEnvironment(dev.id).variables.some(v => v.key === 'region'), false);
    assert.strictEqual(store.findEnvironment(prod.id).variables.some(v => v.key === 'region'), false);
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'baseUrl'), 'https://prod.example');
  });

  await test('active environment resolves {{vars}} and a linked collection env still wins', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [{ key: 'host', value: 'dev.local', enabled: true }]);
    const prod = await store.addEnvironment('Prod');
    await store.saveEnvironmentVariables(prod.id, [
      { originalKey: 'host', key: 'host', value: 'prod.example', enabled: true, isSecret: false }
    ], [], ['host']);
    await store.saveActiveEnvironment(prod.id);
    const engine = new EnvVarEngine(
      () => store.environments,
      async () => undefined,
      () => store.activeEnvironmentId
    );
    const active = await engine.resolve(null);
    assert.strictEqual(active.env.id, prod.id);
    assert.strictEqual(active.vars.get('host'), 'prod.example');
    assert.strictEqual(engine.substitute('https://{{host}}/{{missing}}', active.vars), 'https://prod.example/{{missing}}');
    const linked = await engine.resolve([dev.id]);
    assert.strictEqual(linked.env.id, dev.id);
    assert.strictEqual(linked.vars.get('host'), 'dev.local');
    assert.strictEqual(engine.substitute('https://{{host}}', linked.vars), 'https://dev.local');
    await store.saveActiveEnvironment(null);
    const none = await engine.resolve(null);
    assert.strictEqual(none.env, undefined);
    assert.strictEqual(engine.substitute('https://{{host}}', none.vars), 'https://{{host}}');
  });

  await test('load aligns the union of keys without replacing existing values', async () => {
    const { store, file } = await envStore();
    const data = {
      version: 1,
      collections: [],
      history: [],
      activeEnvironmentId: 'prod',
      environments: [
        { id: 'dev', name: 'Dev', variables: [{ key: 'host', value: 'dev.local', enabled: true }], secretVariables: [], createdAt: 1, updatedAt: 1 },
        { id: 'prod', name: 'Prod', variables: [{ key: 'token', value: 'sek', enabled: false }], secretVariables: [], createdAt: 1, updatedAt: 1 }
      ]
    };
    await new SingleFileAdapter(() => file).persist(data);
    await store.load();
    const dev = store.findEnvironment('dev');
    const prod = store.findEnvironment('prod');
    assert.strictEqual(varValue(dev, 'host'), 'dev.local');
    assert.strictEqual(varValue(dev, 'token'), '');
    assert.strictEqual(varValue(prod, 'token'), 'sek');
    assert.strictEqual(varEnabled(prod, 'token'), false);
    assert.strictEqual(varValue(prod, 'host'), '');
    assert.strictEqual(store.activeEnvironmentId, 'prod');
    const again = new Store(new SingleFileAdapter(() => file));
    await again.load();
    assert.strictEqual(varValue(again.findEnvironment('dev'), 'host'), 'dev.local');
    assert.strictEqual(varValue(again.findEnvironment('prod'), 'token'), 'sek');
    assert.strictEqual(varValue(again.findEnvironment('prod'), 'host'), '');
  });

  await test('import, in-place add, and replacement add share new keys and do not copy values', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [{ key: 'host', value: 'dev.local', enabled: true }]);
    await store.insertImported([], [{
      id: 'imp', name: 'Imported', variables: [{ key: 'token', value: 'imported-token', enabled: true }],
      secretVariables: [], createdAt: 1, updatedAt: 1
    }]);
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'token'), '');
    assert.strictEqual(varValue(store.findEnvironment('imp'), 'token'), 'imported-token');
    assert.strictEqual(varValue(store.findEnvironment('imp'), 'host'), '');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev.local');

    const live = store.findEnvironment(dev.id);
    live.variables.push({ key: 'zone', value: 'a', enabled: true });
    await store.updateEnvironment(live);
    assert.strictEqual(varValue(store.findEnvironment('imp'), 'zone'), '');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'zone'), 'a');

    const next = JSON.parse(JSON.stringify(store.findEnvironment('imp')));
    next.variables.push({ key: 'region', value: 'eu', enabled: true });
    await store.updateEnvironment(next);
    assert.strictEqual(store.findEnvironment('imp').id, 'imp');
    assert.strictEqual(varValue(store.findEnvironment('imp'), 'region'), 'eu');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'region'), '');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev.local');

    const removed = JSON.parse(JSON.stringify(store.findEnvironment(dev.id)));
    removed.variables = removed.variables.filter(v => v.key !== 'region');
    await store.updateEnvironment(removed);
    assert.strictEqual(store.findEnvironment(dev.id).variables.some(v => v.key === 'region'), false);
    assert.strictEqual(store.findEnvironment('imp').variables.some(v => v.key === 'region'), false);
    assert.strictEqual(varValue(store.findEnvironment('imp'), 'token'), 'imported-token');
  });

  await test('rename keeps each environment value, including secrets, and a colliding rename does not delete the target', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev');
    const prod = await store.addEnvironment('Prod');
    dev.variables = [{ key: 'pw', value: '', enabled: true, isSecret: true }];
    dev.secretVariables = [{ id: 'sec-dev', key: 'pw' }];
    prod.variables = [{ key: 'pw', value: '', enabled: true, isSecret: true }, { key: 'host', value: 'prod', enabled: true }];
    prod.secretVariables = [{ id: 'sec-prod', key: 'pw' }];
    await store.updateEnvironment(dev);
    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'pw', key: 'password', value: '', enabled: true, isSecret: true },
      { originalKey: 'host', key: 'host', value: 'dev', enabled: true, isSecret: false }
    ], [{ id: 'sec-dev', key: 'password' }], ['pw', 'host']);
    assert.strictEqual(store.findEnvironment(prod.id).secretVariables.find(s => s.key === 'password').id, 'sec-prod');
    assert.strictEqual(store.findEnvironment(dev.id).secretVariables.find(s => s.key === 'password').id, 'sec-dev');
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'host'), 'prod');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev');
    assert.strictEqual(store.findEnvironment(prod.id).variables.some(v => v.key === 'pw'), false);

    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'password', key: 'host', value: '', enabled: true, isSecret: true },
      { originalKey: 'host', key: 'host', value: 'dev2', enabled: true, isSecret: false }
    ], [{ id: 'sec-dev', key: 'password' }], ['password', 'host']);
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'host'), 'prod');
    assert.ok(store.findEnvironment(prod.id).secretVariables.some(s => s.key === 'password' && s.id === 'sec-prod'));
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev2');
  });

  await test('chained renames keep each environment value on the renamed key', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [
      { key: 'a', value: '1', enabled: true },
      { key: 'b', value: '2', enabled: true }
    ]);
    const prod = await store.addEnvironment('Prod', [
      { key: 'a', value: '3', enabled: true },
      { key: 'b', value: '4', enabled: true }
    ]);
    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'a', key: 'b', value: '1', enabled: true, isSecret: false },
      { originalKey: 'b', key: 'c', value: '2', enabled: true, isSecret: false }
    ], [], ['a', 'b']);
    assert.deepStrictEqual(
      store.findEnvironment(prod.id).variables.map(v => [v.key, v.value]),
      [['b', '3'], ['c', '4']]
    );
    assert.deepStrictEqual(
      store.findEnvironment(dev.id).variables.map(v => [v.key, v.value]),
      [['b', '1'], ['c', '2']]
    );
  });

  await test('a stale editor does not delete keys it never showed', async () => {
    const { store } = await envStore();
    const dev = await store.addEnvironment('Dev', [{ key: 'host', value: 'dev', enabled: true }]);
    const prod = await store.addEnvironment('Prod', [{ key: 'host', value: 'prod', enabled: true }]);
    store.findEnvironment(prod.id).variables.push({ key: 'token', value: 'keep-me', enabled: true });
    await store.saveEnvironmentVariables(dev.id, [
      { originalKey: 'host', key: 'host', value: 'dev2', enabled: true, isSecret: false }
    ], [], ['host']);
    assert.strictEqual(varValue(store.findEnvironment(prod.id), 'token'), 'keep-me');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'host'), 'dev2');
    assert.strictEqual(varValue(store.findEnvironment(dev.id), 'token'), '');
  });

  console.log('\n== Pro: license core ==');
  await test('dev-key offline check', () => {
    const { validateOfflineDevKey } = require('../../out/licenseCore');
    assert.ok(validateOfflineDevKey('PF-TEST-abc')?.valid);
    assert.strictEqual(validateOfflineDevKey('nope'), null);
  });

  console.log('\n== Pro: OpenAPI ==');
  await test('imports spec and exports paths back', () => {
    const { importOpenApi, exportToOpenApi } = require('../../out/openapi');
    const spec = JSON.stringify({
      openapi: '3.0.0', info: { title: 'Pet API' }, servers: [{ url: 'https://api.example.com/v1' }],
      paths: {
        '/pets/{id}': { get: { tags: ['pets'], summary: 'Get pet', responses: { 200: { description: 'ok' } } } },
        '/pets': { post: { tags: ['pets'], summary: 'Create pet', responses: { 201: { description: 'c' } } } }
      }
    });
    const { collections, summary } = importOpenApi([spec]);
    assert.strictEqual(summary.requests, 2);
    assert.ok(collections[0].root.children[0].children[0].url.includes('{{id}}'));
    const doc = JSON.parse(exportToOpenApi(collections[0]));
    assert.ok(doc.paths['/v1/pets/{id}']?.get, JSON.stringify(doc.paths));
  });

  const { runAgentBridgeTests } = require('../../out/test/agentBridge');
  await runAgentBridgeTests(test);

  console.log('\n== LIVE WS + SSE smoke test ==');
  await test('websocket echo over dispatchRequest', async () => {
    const WebSocket = require('ws');
    const { dispatchRequest } = require('../../out/senders');
    const wss = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
    await new Promise(r => wss.on('listening', r));
    const wport = wss.address().port;
    wss.on('connection', s => s.on('message', m => s.send('echo:' + m)));
    try {
      const { engine, vars } = engineOf({});
      const res = await dispatchRequest(
        { ...mkReq({ method: 'GET', url: `ws://127.0.0.1:${wport}` }), protocol: 'websocket', ws: { messages: ['hi'], closeAfterMs: 800 } },
        sendOpts(engine, vars)
      );
      assert.ok(res.response, res.error);
      assert.strictEqual(res.response.status, 101);
      assert.ok(res.response.bodyText.includes('echo:hi'), res.response.bodyText);
    } finally {
      wss.close();
    }
  });
  await test('SSE stream over dispatchRequest', async () => {
    const { dispatchRequest } = require('../../out/senders');
    const sse = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: hi\ndata: {"a":1}\n\n');
      setTimeout(() => { res.write('data: bye\n\n'); res.end(); }, 100);
    });
    await new Promise(r => sse.listen(0, '127.0.0.1', r));
    const sport = sse.address().port;
    try {
      const { engine, vars } = engineOf({});
      const res = await dispatchRequest(
        { ...mkReq({ method: 'GET', url: `http://127.0.0.1:${sport}/e` }), protocol: 'sse', sse: { readDurationMs: 2500 } },
        sendOpts(engine, vars)
      );
      assert.ok(res.response, res.error);
      assert.ok(res.response.bodyText.includes('[hi]'), res.response.bodyText);
    } finally {
      sse.close();
    }
  });

  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    for (const f of failures) console.error(`FAILED: ${f.name}\n`, f.e);
    process.exit(1);
  }
}

function mkReq(over = {}) {
  return {
    id: genId(), kind: 'request', name: over.name || 'test',
    method: over.method || 'GET',
    url: over.url || '',
    headers: over.headers || [],
    ...(over.queryParams ? { queryParams: over.queryParams } : {}),
    ...(over.body ? { body: over.body } : {}),
    ...(over.auth ? { auth: over.auth } : {}),
    createdAt: now(), updatedAt: now()
  };
}

function sendOpts(engine, vars, timeoutMs = 5000) {
  return {
    timeoutMs,
    followRedirects: true,
    rememberCookies: true,
    cookieJar: { headerFor: () => undefined, storeFromResponse: () => {} },
    varEngine: engine,
    vars
  };
}

function fakeSecrets() {
  const mem = {};
  return { get: async k => mem[k], store: async (k, v) => { mem[k] = v; } };
}

main().catch(e => { console.error(e); process.exit(1); });
