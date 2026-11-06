// Golden snippets plus resolution rules for code export.
// Goldens live in src/test/fixtures/snippets/<language>.golden.txt

import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, execFileSync, spawn, spawnSync } from 'child_process';
import { TLCollection, TLRequest, genId, now } from '../models';
import {
  SNIPPET_LANGUAGES, SECRET_PLACEHOLDER, SnippetLanguage, SnippetRequest,
  buildSnippetUrl, generateSnippet, resolveSnippetRequest, scrubSecretValues
} from '../snippets';

type TestFn = (name: string, fn: () => Promise<void> | void) => Promise<void>;

const CASES = ['get-query', 'json-post', 'multipart-file', 'basic-auth', 'bearer-auth', 'custom-headers', 'escaping'] as const;

export async function runSnippetTests(test: TestFn): Promise<void> {
  console.log('\n== code snippets ==');

  await test('golden files match every language', () => {
    for (const lang of SNIPPET_LANGUAGES) {
      const golden = parseGolden(readGolden(lang.id));
      for (const name of CASES) {
        const code = generateSnippet(lang.id, fixtures()[name]).code;
        assert.strictEqual(code, golden[name], `${lang.id} ${name} drifted`);
      }
    }
  });

  await test('generated sources parse', () => {
    for (const lang of SNIPPET_LANGUAGES) {
      for (const name of CASES) {
        const code = generateSnippet(lang.id, fixtures()[name]).code;
        assert.ok(code.trim().length > 0, `${lang.id} ${name} empty`);
        if (lang.id === 'python-requests') pyCompile(code, `${lang.id}-${name}`);
        if (lang.id === 'javascript-fetch' || lang.id === 'node-axios') nodeCheck(code, `${lang.id}-${name}`);
        if (lang.id === 'go-net-http') goFmt(code, `${lang.id}-${name}`);
        if (lang.id === 'curl') {
          // The command is a single shell pipeline. Parsing it must not throw.
          shellArgs(code);
        }
      }
    }
  });

  await test('escaping curl round-trips the body and header', () => {
    const code = generateSnippet('curl', fixtures()['escaping']).code;
    const args = shellArgs(code);
    const body = fixtures()['escaping'];
    assert.ok(body.body.mode === 'json');
    assert.ok(args.includes(body.body.text), args.join('\n'));
    assert.ok(args.includes(`X-Note: O'Brien "hi" \\ $HOME \`id\``));
  });

  await test('query, JSON, and multipart share one resolved URL shape', () => {
    const get = buildSnippetUrl('https://api.example.com/items', [{ key: 'q', value: 'a b' }]);
    assert.strictEqual(get.url, 'https://api.example.com/items?q=a+b');
    for (const lang of SNIPPET_LANGUAGES) {
      if (lang.id === 'curl') continue;
      const code = generateSnippet(lang.id, fixtures()['get-query']).code;
      assert.ok(code.includes('https://api.example.com/items?q=a+b'), `${lang.id} missing query url`);
      const post = generateSnippet(lang.id, fixtures()['json-post']).code;
      assert.ok(post.includes('hello') && post.includes('world'), `${lang.id} missing json`);
    }
  });

  await test('secrets stay out unless includeSecrets is set', () => {
    const secret = 'SUPER_SECRET_TOKEN_VALUE';
    const req = request({
      method: 'POST',
      url: 'https://{{host}}/v1/{{apiToken}}',
      headers: [
        { key: 'Authorization', value: 'Bearer {{apiToken}}', enabled: true },
        { key: 'X-Tenant', value: '{{tenant}}', enabled: true }
      ],
      queryParams: [{ key: 'q', value: '{{apiToken}}', enabled: true }],
      body: { mode: 'json', text: '{"token":"{{apiToken}}"}' },
      auth: { type: 'bearer', bearer: { token: '{{apiToken}}' } }
    });
    const ctx = {
      vars: new Map([['host', 'api.example.com'], ['tenant', 'acme'], ['apiToken', secret]]),
      secretKeys: new Set(['apiToken'])
    };
    const hidden = resolveSnippetRequest(req, undefined, ctx, {});
    const hiddenCode = generateSnippet('python-requests', hidden.request).code;
    assert.strictEqual(hiddenCode.includes(secret), false);
    assert.ok(hiddenCode.includes('<SECRET:apiToken>'));
    assert.ok(hiddenCode.includes('https://api.example.com/v1/'));
    assert.ok(hiddenCode.includes('acme'));

    const shown = resolveSnippetRequest(req, undefined, ctx, { includeSecrets: true });
    const shownCode = generateSnippet('python-requests', shown.request).code;
    assert.ok(shownCode.includes(secret));

    const kept = resolveSnippetRequest(req, undefined, ctx, { keepPlaceholders: true });
    assert.ok(kept.request.url.includes('{{host}}'));
    assert.ok(kept.request.url.includes('{{apiToken}}'));
    assert.strictEqual(JSON.stringify(kept.request).includes(secret), false);
  });

  await test('literal Authorization and OAuth2 tokens are redacted by default', () => {
    const token = 'oauth-access-token-value';
    const req = request({
      method: 'GET',
      url: 'https://api.example.com/me',
      headers: [{ key: 'Authorization', value: 'Bearer literal-token', enabled: true }],
      auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', accessTokenUrl: 'https://auth.example/token', clientSecret: 'client-secret-value' } }
    });
    const redacted = resolveSnippetRequest(req, undefined, {
      vars: new Map(),
      secretKeys: new Set(),
      oauthAccessToken: token
    }, {});
    const code = generateSnippet('javascript-fetch', redacted.request).code;
    assert.strictEqual(code.includes(token), false);
    assert.strictEqual(code.includes('literal-token'), false);
    assert.strictEqual(code.includes('client-secret-value'), false);
    assert.ok(code.includes('Bearer <SECRET>'));

    const raw = resolveSnippetRequest(req, undefined, {
      vars: new Map(),
      secretKeys: new Set(),
      oauthAccessToken: token
    }, { includeSecrets: true });
    assert.strictEqual(raw.request.auth.type, 'bearer');
    if (raw.request.auth.type === 'bearer') assert.strictEqual(raw.request.auth.token, token);
    const rawCode = generateSnippet('curl', raw.request).code;
    assert.ok(rawCode.includes(token));
    assert.strictEqual(rawCode.includes('literal-token'), false, 'oauth bearer replaces the Authorization header');
  });

  await test('AWS SigV4 snippet redacts the signature and omits the secret key', () => {
    const secret = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
    const req = request({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      auth: {
        type: 'awssigv4',
        awssigv4: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: secret, region: 'us-east-1', service: 'service' }
      }
    });
    const resolved = resolveSnippetRequest(req, undefined, { vars: new Map(), secretKeys: new Set() }, {});
    const code = generateSnippet('curl', resolved.request).code;
    assert.strictEqual(code.includes(secret), false);
    assert.ok(code.includes('AWS4-HMAC-SHA256 <SECRET>'));
    assert.ok(resolved.warnings.some(warning => warning.includes('<SECRET>')));
  });

  await test('basic password is redacted and username stays', () => {
    const req = request({
      method: 'GET',
      url: 'https://api.example.com/secure',
      auth: { type: 'basic', basic: { username: 'ada', password: 'p w' } }
    });
    const resolved = resolveSnippetRequest(req, undefined, { vars: new Map(), secretKeys: new Set() }, {});
    assert.strictEqual(resolved.request.auth.type, 'basic');
    if (resolved.request.auth.type === 'basic') {
      assert.strictEqual(resolved.request.auth.username, 'ada');
      assert.strictEqual(resolved.request.auth.password, SECRET_PLACEHOLDER);
    }
    const curl = generateSnippet('curl', resolved.request).code;
    assert.ok(curl.includes('ada'));
    assert.ok(curl.includes(SECRET_PLACEHOLDER));
    assert.strictEqual(curl.includes('p w'), false);
  });

  await test('inherited auth and headers are applied before generation', () => {
    const req = request({
      method: 'GET',
      url: '{{base}}/items',
      headers: [{ key: 'X-Child', value: 'yes', enabled: true }],
      auth: { type: 'inherit' }
    });
    const col = collection(req, {
      auth: { type: 'bearer', bearer: { token: 'parent-token' } },
      headers: [{ key: 'X-Parent', value: 'from-folder', enabled: true }],
      variables: [{ key: 'base', value: 'https://api.example.com', enabled: true }]
    });
    const resolved = resolveSnippetRequest(req, col, { vars: new Map(), secretKeys: new Set() }, {});
    assert.strictEqual(resolved.request.url, 'https://api.example.com/items');
    assert.ok(resolved.request.headers.some(header => header.key === 'X-Parent' && header.value === 'from-folder'));
    assert.ok(resolved.request.headers.some(header => header.key === 'X-Child' && header.value === 'yes'));
    assert.strictEqual(resolved.request.auth.type, 'bearer');
    if (resolved.request.auth.type === 'bearer') assert.strictEqual(resolved.request.auth.token, SECRET_PLACEHOLDER);
    const kept = resolveSnippetRequest(req, col, { vars: new Map(), secretKeys: new Set() }, { keepPlaceholders: true });
    assert.strictEqual(kept.request.url, '{{base}}/items');
  });

  await test('disabled rows are dropped and placeholders survive unknown vars', () => {
    const req = request({
      method: 'GET',
      url: 'https://api.example.com/{{missing}}',
      headers: [{ key: 'X-Off', value: 'no', enabled: false }, { key: 'X-On', value: '{{name}}', enabled: true }],
      queryParams: [{ key: 'off', value: '1', enabled: false }, { key: 'on', value: '2', enabled: true }]
    });
    const resolved = resolveSnippetRequest(req, undefined, {
      vars: new Map([['name', 'ada']]),
      secretKeys: new Set()
    }, {});
    assert.strictEqual(resolved.request.url, 'https://api.example.com/{{missing}}');
    assert.deepStrictEqual(resolved.request.query, [{ key: 'on', value: '2' }]);
    assert.deepStrictEqual(resolved.request.headers, [{ key: 'X-On', value: 'ada' }]);
  });

  await test('scrubber removes leaked secret values', () => {
    const secret = 'SUPER_SECRET_TOKEN_VALUE';
    const scrubbed = scrubSecretValues(`token=${secret}&ok=1`, [secret, 'ab']);
    assert.strictEqual(scrubbed.includes(secret), false);
    assert.ok(scrubbed.includes(SECRET_PLACEHOLDER));
    assert.ok(scrubbed.includes('ok=1'));
    const spaced = 's3cret value';
    const encoded = scrubSecretValues(`q=${encodeURIComponent(spaced)}&alt=s3cret+value`, [spaced]);
    assert.strictEqual(encoded.includes(spaced), false);
    assert.strictEqual(encoded.includes('s3cret+value'), false);
    assert.strictEqual(encoded.includes('s3cret%20value'), false);
  });

  await test('python and node snippets run against a local server', async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'] || '',
          body: Buffer.concat(chunks).toString('utf8')
        }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const request = jsonPost(`http://127.0.0.1:${port}/echo`);
      const python = generateSnippet('python-requests', request).code;
      const node = generateSnippet('node-axios', request).code;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-snippet-'));
      const pyFile = path.join(dir, 'snippet.py');
      const jsFile = path.join(dir, 'snippet.js');
      fs.writeFileSync(pyFile, python);
      fs.writeFileSync(jsFile, node);
      const cleanEnv = {
        ...process.env,
        NO_PROXY: '*',
        no_proxy: '*',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        ALL_PROXY: '',
        all_proxy: ''
      };
      const py = await runProcess('python3', [pyFile], cleanEnv);
      assert.strictEqual(py.status, 0, py.stderr || py.stdout);
      assertEcho(py.stdout, 'python');
      const js = await runProcess(process.execPath, [jsFile], {
        ...cleanEnv,
        NODE_PATH: path.join(__dirname, '..', '..', 'node_modules')
      });
      assert.strictEqual(js.status, 0, js.stderr || js.stdout);
      assertEcho(js.stdout, 'node');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}

function fixtures(): Record<typeof CASES[number], SnippetRequest> {
  return {
    'get-query': {
      method: 'GET',
      url: 'https://api.example.com/items',
      query: [{ key: 'q', value: 'a b' }],
      headers: [{ key: 'Accept', value: 'application/json' }],
      body: { mode: 'none' },
      auth: { type: 'none' }
    },
    'json-post': jsonPost('https://api.example.com/items'),
    'multipart-file': {
      method: 'POST',
      url: 'https://api.example.com/upload',
      query: [],
      headers: [{ key: 'X-Trace', value: 'abc' }],
      body: {
        mode: 'multipart',
        parts: [
          { key: 'note', value: 'hello "world"' },
          { key: 'file', filePath: '/tmp/note.txt', contentType: 'text/plain' }
        ]
      },
      auth: { type: 'none' }
    },
    'basic-auth': {
      method: 'GET',
      url: 'https://api.example.com/secure',
      query: [],
      headers: [],
      body: { mode: 'none' },
      auth: { type: 'basic', username: 'al', password: 'p w' }
    },
    'bearer-auth': {
      method: 'DELETE',
      url: 'https://api.example.com/items',
      query: [],
      headers: [{ key: 'Accept', value: 'application/json' }],
      body: { mode: 'none' },
      auth: { type: 'bearer', token: 'tok' }
    },
    'custom-headers': {
      method: 'PUT',
      url: 'https://api.example.com/items/1',
      query: [],
      headers: [
        { key: 'X-Request-Id', value: 'abc-123' },
        { key: 'Accept', value: 'application/json' }
      ],
      body: { mode: 'text', text: 'hello' },
      auth: { type: 'none' }
    },
    escaping: {
      method: 'POST',
      url: 'https://api.example.com/v1/search',
      query: [{ key: 'q', value: 'a b&c=d' }],
      headers: [
        { key: 'X-Note', value: 'O\'Brien "hi" \\ $HOME `id`' },
        { key: 'X-Empty', value: '' }
      ],
      body: { mode: 'json', text: '{"msg":"it\'s $HOME `id` \\n","quote":"say \\"hi\\""}' },
      auth: { type: 'none' }
    }
  };
}

function jsonPost(url: string): SnippetRequest {
  return {
    method: 'POST',
    url,
    query: [],
    headers: [{ key: 'Accept', value: 'application/json' }],
    body: { mode: 'json', text: '{"hello":"world","n":1}' },
    auth: { type: 'none' }
  };
}

function request(over: Partial<TLRequest> & Pick<TLRequest, 'method' | 'url'>): TLRequest {
  return {
    id: 'req',
    name: 'Request',
    headers: [],
    createdAt: 0,
    updatedAt: 0,
    ...over
  };
}

function collection(req: TLRequest, inherited: { auth?: TLCollection['auth']; headers?: TLCollection['headers']; variables?: TLCollection['variables'] }): TLCollection {
  const id = genId();
  return {
    id,
    name: 'Demo',
    envIds: [],
    auth: inherited.auth,
    headers: inherited.headers,
    variables: inherited.variables,
    root: { id: genId(), kind: 'folder', name: '__root__', children: [{ ...req, id: req.id }] },
    createdAt: now(),
    updatedAt: now()
  };
}

function goldenPath(language: SnippetLanguage): string {
  return path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'snippets', `${language}.golden.txt`);
}

function readGolden(language: SnippetLanguage): string {
  return fs.readFileSync(goldenPath(language), 'utf8');
}

function parseGolden(text: string): Record<string, string> {
  const cases: Record<string, string> = {};
  const parts = text.split(/^--- case: (.+) ---$/m);
  for (let i = 1; i < parts.length; i += 2) {
    cases[parts[i]] = parts[i + 1].replace(/^\n/, '').replace(/\n+$/, '');
  }
  return cases;
}

export function renderGoldens(): string {
  const out: string[] = [];
  for (const lang of SNIPPET_LANGUAGES) {
    const chunks = CASES.map(name => `--- case: ${name} ---\n${generateSnippet(lang.id, fixtures()[name]).code}\n`);
    const file = goldenPath(lang.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, chunks.join('\n'));
    out.push(file);
  }
  return out.join('\n');
}

function assertEcho(stdout: string, label: string): void {
  const lines = stdout.trim().split('\n');
  assert.strictEqual(lines[0], '200', `${label}\n${stdout}`);
  const echoed = JSON.parse(lines.slice(1).join('\n'));
  assert.strictEqual(echoed.method, 'POST', stdout);
  assert.strictEqual(echoed.body, '{"hello":"world","n":1}', stdout);
  assert.ok(String(echoed.contentType).includes('application/json'), stdout);
}

function runProcess(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(cmd, args, { env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function pyCompile(code: string, name: string): void {
  const file = path.join(os.tmpdir(), `${name}.py`);
  fs.writeFileSync(file, code);
  execFileSync('python3', ['-m', 'py_compile', file], { stdio: 'pipe' });
}

function nodeCheck(code: string, name: string): void {
  const file = path.join(os.tmpdir(), `${name}.js`);
  fs.writeFileSync(file, code);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
}

function goFmt(code: string, name: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-go-'));
  const file = path.join(dir, 'main.go');
  fs.writeFileSync(file, code);
  const formatted = spawnSync('gofmt', [file], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(formatted.status, 0, formatted.stderr);
  assert.strictEqual(formatted.stdout, code.endsWith('\n') ? code : code + '\n', `${name} is not gofmt clean`);
}

function shellArgs(cmd: string): string[] {
  const raw = execFileSync('/bin/sh', ['-c', `set -- ${cmd.replace(/^curl /, '')}; "${process.execPath}" -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"`], { encoding: 'utf8', timeout: 10000 });
  return JSON.parse(raw);
}
