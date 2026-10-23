// OAuth2 cache/refresh, PKCE, AWS SigV4 published vectors, secret redaction, CLI.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ACCESS_KEY = 'AKIDEXAMPLE';
const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const AMZ_DATE = '20150830T123600Z';
const SIGNED = {
  authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=`
};

module.exports = async function runAuthFlowTests(test) {
  console.log('\n== auth flows ==');
  const { signAwsSigV4, deriveAwsSigningKey } = require('../../out/sigv4');
  const { prepareRequest } = require('../../out/inherit');
  const { sendRequest, oauth2AuthorizationCode, OAUTH2_REFRESH_SKEW_MS } = require('../../out/sender');
  const { Store } = require('../../out/store');
  const { SingleFileAdapter } = require('../../out/storage');

  await test('SigV4 signing key matches the AWS documented example', () => {
    const key = deriveAwsSigningKey(SECRET_KEY, '20120215', 'us-east-1', 'iam');
    assert.strictEqual(key.toString('hex'), 'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
  });

  await test('SigV4 get-vanilla matches the AWS test suite', () => {
    const signed = signSuite('GET', 'https://example.amazonaws.com/');
    assert.strictEqual(signed.authorization, SIGNED.authorization + '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
    console.log('  transcript sigv4 get-vanilla ' + signed.signature);
  });

  await test('SigV4 get-vanilla-query and query-order match the AWS test suite', () => {
    const one = signSuite('GET', 'https://example.amazonaws.com/?Param1=value1');
    assert.strictEqual(one.authorization, SIGNED.authorization + 'a67d582fa61cc504c4bae71f336f98b97f1ea3c7a6bfe1b6e45aec72011b9aeb');
    const ordered = signSuite('GET', 'https://example.amazonaws.com/?Param2=value2&Param1=value1');
    assert.strictEqual(ordered.authorization, SIGNED.authorization + 'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
    console.log('  transcript sigv4 get-vanilla-query ' + one.signature);
    console.log('  transcript sigv4 get-vanilla-query-order-key ' + ordered.signature);
  });

  await test('SigV4 post-vanilla matches the AWS test suite', () => {
    const signed = signSuite('POST', 'https://example.amazonaws.com/');
    assert.strictEqual(signed.authorization, SIGNED.authorization + '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b');
    console.log('  transcript sigv4 post-vanilla ' + signed.signature);
  });

  await test('SigV4 S3 GET example matches the AWS docs', () => {
    const signed = signAwsSigV4({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      headers: {
        host: 'examplebucket.s3.amazonaws.com',
        range: 'bytes=0-9',
        'x-amz-date': '20130524T000000Z'
      },
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: SECRET_KEY,
      region: 'us-east-1',
      service: 's3'
    });
    assert.strictEqual(signed.payloadHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.strictEqual(
      signed.authorization,
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=67fe34c8530db585abddc51067328adfedb6e42487d2566dc7d927d6e2722900'
    );
    console.log('  transcript sigv4 s3-get ' + signed.signature);
  });

  await test('SigV4 session token is signed', () => {
    const signed = signAwsSigV4({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: { 'x-amz-date': AMZ_DATE },
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
      sessionToken: 'TOKEN123',
      region: 'us-east-1',
      service: 'service'
    });
    assert.strictEqual(signed.headers['x-amz-security-token'], 'TOKEN123');
    assert.ok(signed.authorization.includes('x-amz-security-token'));
    assert.ok(!signed.authorization.includes(SECRET_KEY));
  });

  await test('environment auth is the outermost inherit parent', () => {
    const req = {
      id: 'r', name: 'n', method: 'GET', url: 'https://example.test/x', headers: [],
      auth: { type: 'inherit' }, createdAt: 0, updatedAt: 0
    };
    const col = {
      id: 'c', name: 'C', envIds: [], createdAt: 0, updatedAt: 0,
      root: { id: 'root', kind: 'folder', name: '__root__', children: [req] }
    };
    const fromEnv = prepareRequest(col, req, { auth: { type: 'bearer', bearer: { token: 'env-tok' } } });
    assert.strictEqual(fromEnv.request.auth.bearer.token, 'env-tok');
    const folder = {
      id: 'f', kind: 'folder', name: 'F', auth: { type: 'bearer', bearer: { token: 'folder-tok' } }, children: [req]
    };
    col.root.children = [folder];
    const nearer = prepareRequest(col, req, { auth: { type: 'bearer', bearer: { token: 'env-tok' } } });
    assert.strictEqual(nearer.request.auth.bearer.token, 'folder-tok');
  });

  const tokenLog = [];
  const apiLog = [];
  const tokenServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(body);
      tokenLog.push({
        grant: params.get('grant_type'),
        audience: params.get('audience'),
        refresh: params.get('refresh_token') || '',
        scope: params.get('scope') || ''
      });
      const n = tokenLog.length;
      if (params.get('grant_type') === 'refresh_token') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: 'refreshed-' + n, expires_in: 3600, refresh_token: 'refresh-2' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        access_token: 'access-' + n,
        expires_in: 3600,
        refresh_token: params.get('grant_type') === 'client_credentials' ? undefined : 'refresh-1',
        token_type: 'bearer'
      }));
    });
  });
  const apiServer = http.createServer((req, res) => {
    apiLog.push({ authorization: req.headers.authorization || '', amz: req.headers['x-amz-date'] || '' });
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  await new Promise(resolve => tokenServer.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const tokenUrl = `http://127.0.0.1:${tokenServer.address().port}/token`;
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}/api`;

  try {
    await test('client credentials fetches once, caches, then refreshes before expiry', async () => {
      tokenLog.length = 0;
      apiLog.length = 0;
      const store = memoryStore();
      const req = oauthRequest(apiUrl, tokenUrl);
      const first = await sendRequest(req, sendOpts(store));
      assert.strictEqual(first.error, undefined, first.error);
      assert.strictEqual(apiLog[0].authorization, 'Bearer access-1');
      assert.strictEqual(tokenLog[0].audience, 'https://api.example');
      assert.strictEqual(tokenLog[0].scope, 'read:items');
      const second = await sendRequest(req, sendOpts(store));
      assert.strictEqual(second.error, undefined, second.error);
      assert.strictEqual(tokenLog.length, 1, 'fresh token must be reused');
      assert.strictEqual(apiLog[1].authorization, 'Bearer access-1');

      const cached = JSON.parse(await store.get(require('../../out/sender').oauth2CacheKey(req.id)));
      cached.expiresAt = Date.now() + OAUTH2_REFRESH_SKEW_MS - 1000;
      await store.store(require('../../out/sender').oauth2CacheKey(req.id), JSON.stringify(cached));
      const third = await sendRequest(req, sendOpts(store));
      assert.strictEqual(third.error, undefined, third.error);
      assert.strictEqual(tokenLog.length, 2, 'token inside the refresh window must be fetched again');
      assert.strictEqual(apiLog[2].authorization, 'Bearer access-2');
      console.log(`  transcript client-credentials posts=${tokenLog.length} cached=Bearer access-1 refreshed=Bearer access-2`);
    });

    await test('expired access token uses the refresh_token grant', async () => {
      tokenLog.length = 0;
      apiLog.length = 0;
      const store = memoryStore();
      const { oauth2CacheKey, serializeOAuth2Cache } = require('../../out/sender');
      const req = oauthRequest(apiUrl, tokenUrl);
      await store.store(oauth2CacheKey(req.id), serializeOAuth2Cache({
        accessToken: 'stale', refreshToken: 'refresh-1', expiresAt: Date.now() - 1000, raw: {}
      }));
      const sent = await sendRequest(req, sendOpts(store));
      assert.strictEqual(sent.error, undefined, sent.error);
      assert.strictEqual(tokenLog[0].grant, 'refresh_token');
      assert.strictEqual(tokenLog[0].refresh, 'refresh-1');
      assert.strictEqual(apiLog[0].authorization, 'Bearer refreshed-1');
      const saved = JSON.parse(await store.get(oauth2CacheKey(req.id)));
      assert.strictEqual(saved.refreshToken, 'refresh-2');
      console.log('  transcript oauth refresh_token grant -> Bearer refreshed-1');
    });

    await test('authorization code uses PKCE and can finish through the URI handler', async () => {
      const idpHits = [];
      const idp = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/authorize') {
          idpHits.push(Object.fromEntries(url.searchParams.entries()));
          const back = url.searchParams.get('redirect_uri');
          const state = url.searchParams.get('state');
          res.writeHead(302, { Location: `${back}?code=auth-code&state=${state}` });
          res.end();
          return;
        }
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          idpHits.push(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries()));
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ access_token: 'pkce-access', refresh_token: 'pkce-refresh', expires_in: 120 }));
        });
      });
      await new Promise(resolve => idp.listen(0, '127.0.0.1', resolve));
      const port = idp.address().port;
      try {
        let authorizeQuery = {};
        const tokens = await oauth2AuthorizationCode({
          authorizationUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token`,
          clientId: 'client-app',
          scope: 'openid',
          redirect: 'vscode',
          redirectUri: 'vscode://kienvo.puffin/oauth2',
          openUrl: async (authorizeUrl) => {
            const query = new URL(authorizeUrl).searchParams;
            authorizeQuery = Object.fromEntries(query.entries());
            const { submitOAuth2Redirect } = require('../../out/sender');
            submitOAuth2Redirect(`vscode://kienvo.puffin/oauth2?code=from-vscode&state=${query.get('state')}`);
          }
        }, 5000);
        assert.strictEqual(tokens.accessToken, 'pkce-access');
        assert.strictEqual(tokens.refreshToken, 'pkce-refresh');
        assert.strictEqual(authorizeQuery.code_challenge_method, 'S256');
        assert.ok(authorizeQuery.code_challenge);
        assert.strictEqual(idpHits[0].grant_type, 'authorization_code');
        assert.strictEqual(idpHits[0].code, 'from-vscode');
        assert.strictEqual(idpHits[0].redirect_uri, 'vscode://kienvo.puffin/oauth2');
        const challenge = crypto.createHash('sha256').update(idpHits[0].code_verifier).digest();
        const encoded = challenge.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        assert.strictEqual(encoded, authorizeQuery.code_challenge);
        console.log('  transcript pkce S256 verifier matches code_challenge');
      } finally {
        idp.close();
      }
    });

    await test('loopback authorization code receives the provider redirect', async () => {
      const idpHits = [];
      const idp = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET') {
          idpHits.push(Object.fromEntries(url.searchParams.entries()));
          res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?code=loop-code&state=${url.searchParams.get('state')}` });
          res.end();
          return;
        }
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          idpHits.push(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries()));
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ access_token: 'loop-access', refresh_token: 'loop-refresh', expires_in: 30 }));
        });
      });
      await new Promise(resolve => idp.listen(0, '127.0.0.1', resolve));
      const port = idp.address().port;
      try {
        const tokens = await oauth2AuthorizationCode({
          authorizationUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token`,
          clientId: 'client-app',
          openUrl: (authorizeUrl) => followRedirect(authorizeUrl)
        }, 5000);
        assert.strictEqual(tokens.accessToken, 'loop-access');
        assert.strictEqual(idpHits[0].code_challenge_method, 'S256');
        assert.ok(String(idpHits[0].redirect_uri).startsWith('http://127.0.0.1:'));
        assert.strictEqual(idpHits[1].code, 'loop-code');
      } finally {
        idp.close();
      }
    });

    await test('literal auth secrets are not written to puffin-data.json', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-auth-'));
      const file = path.join(dir, 'puffin-data.json');
      const vault = new Map();
      const store = new Store(new SingleFileAdapter(() => file));
      store.setAuthVault({
        get: async (id) => vault.get(id),
        set: async (id, value) => { vault.set(id, value); }
      });
      await store.load();
      const col = await store.addCollection('Auth');
      await store.addChild(col.root.id, {
        id: 'req-secret', name: 'Secret', method: 'GET', url: 'https://example.test',
        headers: [], createdAt: 1, updatedAt: 1,
        auth: {
          type: 'oauth2',
          oauth2: {
            grantType: 'client_credentials',
            accessTokenUrl: 'https://auth.example/token',
            clientId: 'app',
            clientSecret: 'super-secret-value',
            scope: 'read'
          }
        }
      });
      await store.addChild(col.root.id, {
        id: 'req-var', name: 'Var', method: 'GET', url: 'https://example.test',
        headers: [], createdAt: 1, updatedAt: 1,
        auth: {
          type: 'awssigv4',
          awssigv4: {
            accessKeyId: '{{accessKeyId}}',
            secretAccessKey: '{{awsSecret}}',
            region: 'us-east-1',
            service: 'execute-api'
          }
        }
      });
      const text = fs.readFileSync(file, 'utf8');
      assert.strictEqual(text.includes('super-secret-value'), false);
      assert.ok(text.includes('secret:'));
      assert.ok(text.includes('{{awsSecret}}'));
      assert.ok([...vault.values()].includes('super-secret-value'));
      console.log('  transcript data file redacts client secret as secret:<id>');
    });

    await test('puffin run fetches client credentials and signs SigV4', async () => {
      tokenLog.length = 0;
      apiLog.length = 0;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-auth-cli-'));
      const dataFile = path.join(dir, 'puffin-data.json');
      const secretsFile = path.join(dir, 'secrets.json');
      fs.writeFileSync(secretsFile, JSON.stringify({ 'sec-client': 'cli-client-secret', 'sec-aws': SECRET_KEY }));
      fs.writeFileSync(dataFile, JSON.stringify(cliData(apiUrl, tokenUrl), null, 2));
      const first = await runCli([
        'run', '--collection', 'Auth', '--env', 'local', '--data-file', dataFile,
        '--license-key', 'PF-TEST-auth', '--timeout', '5000', '--no-cookies'
      ], secretsFile);
      assert.strictEqual(first.code, 0, first.stderr + first.stdout);
      assert.strictEqual(tokenLog.length, 1);
      assert.ok(apiLog.some(hit => hit.authorization === 'Bearer access-' + tokenLog.length || hit.authorization.startsWith('Bearer access-')));
      const bearer = apiLog.find(hit => hit.authorization.startsWith('Bearer '));
      const sig = apiLog.find(hit => hit.authorization.startsWith('AWS4-HMAC-SHA256'));
      assert.ok(bearer, 'client-credentials request missing bearer');
      assert.ok(sig, 'sigv4 request missing authorization');
      assert.strictEqual(sig.authorization.includes(SECRET_KEY), false);
      const saved = fs.readFileSync(dataFile, 'utf8');
      assert.strictEqual(saved.includes('cli-client-secret'), false);
      assert.strictEqual(saved.includes(SECRET_KEY), false);

      const kvFile = path.join(os.tmpdir(), `puffin-cli-kv-${crypto.createHash('sha1').update(path.resolve(dataFile)).digest('hex').slice(0, 12)}.json`);
      const kv = JSON.parse(fs.readFileSync(kvFile, 'utf8'));
      const cacheKey = Object.keys(kv).find(key => key.startsWith('puffin.oauth2.'));
      assert.ok(cacheKey, 'oauth cache missing');
      const cache = JSON.parse(kv[cacheKey]);
      cache.expiresAt = Date.now() - 1000;
      kv[cacheKey] = JSON.stringify(cache);
      fs.writeFileSync(kvFile, JSON.stringify(kv));
      const postsBefore = tokenLog.length;
      apiLog.length = 0;
      const second = await runCli([
        'run', '--collection', 'Auth', '--env', 'local', '--data-file', dataFile,
        '--license-key', 'PF-TEST-auth', '--timeout', '5000', '--no-cookies'
      ], secretsFile);
      assert.strictEqual(second.code, 0, second.stderr + second.stdout);
      assert.ok(tokenLog.length > postsBefore, 'expired client-credentials token should be fetched again');
      const refreshed = apiLog.find(hit => hit.authorization.startsWith('Bearer '));
      assert.ok(refreshed);
      assert.notStrictEqual(refreshed.authorization, bearer.authorization);
      const lines = [
        'client-credentials fetch ' + bearer.authorization,
        'client-credentials refresh ' + refreshed.authorization,
        'sigv4 ' + sig.authorization,
        'token posts ' + tokenLog.length
      ];
      console.log('  transcript cli ' + lines.join(' | '));
      fs.writeFileSync(path.join(dir, 'transcript.txt'), lines.join('\n') + '\n');
    });
  } finally {
    tokenServer.close();
    apiServer.close();
  }
};

function signSuite(method, url) {
  const { signAwsSigV4 } = require('../../out/sigv4');
  return signAwsSigV4({
    method,
    url,
    headers: { 'x-amz-date': AMZ_DATE, host: 'example.amazonaws.com' },
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    region: 'us-east-1',
    service: 'service'
  });
}

function oauthRequest(apiUrl, tokenUrl) {
  return {
    id: 'oauth-req', name: 'OAuth', method: 'GET', url: apiUrl, headers: [],
    auth: {
      type: 'oauth2',
      oauth2: {
        grantType: 'client_credentials',
        accessTokenUrl: tokenUrl,
        clientId: 'app',
        clientSecret: 'super-secret-value',
        scope: 'read:items',
        audience: 'https://api.example'
      }
    },
    createdAt: 1, updatedAt: 1
  };
}

function sendOpts(store) {
  const { VarEngine } = require('../../out/vars');
  return {
    timeoutMs: 5000,
    followRedirects: false,
    rememberCookies: false,
    cookieJar: { headerFor: () => undefined, storeFromResponse: () => {} },
    varEngine: new VarEngine(() => [], async () => undefined, () => null),
    vars: new Map(),
    tokenStore: store,
    secretGet: async () => undefined
  };
}

function memoryStore() {
  const mem = new Map();
  return {
    get: async (key) => mem.get(key),
    store: async (key, value) => { mem.set(key, value); }
  };
}

function cliData(apiUrl, tokenUrl) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local',
      name: 'local',
      variables: [
        { key: 'clientSecret', value: '', enabled: true, isSecret: true },
        { key: 'awsSecret', value: '', enabled: true, isSecret: true },
        { key: 'accessKeyId', value: ACCESS_KEY, enabled: true }
      ],
      secretVariables: [
        { id: 'sec-client', key: 'clientSecret' },
        { id: 'sec-aws', key: 'awsSecret' }
      ],
      auth: {
        type: 'awssigv4',
        awssigv4: {
          accessKeyId: '{{accessKeyId}}',
          secretAccessKey: '{{awsSecret}}',
          region: 'us-east-1',
          service: 'service'
        }
      },
      ...stamp
    }],
    collections: [{
      id: 'col-auth',
      name: 'Auth',
      envIds: ['env-local'],
      root: {
        id: 'root', kind: 'folder', name: '__root__', children: [
          {
            id: 'oauth-cli', kind: 'request', name: 'Token', method: 'GET', url: apiUrl, headers: [],
            auth: {
              type: 'oauth2',
              oauth2: {
                grantType: 'client_credentials',
                accessTokenUrl: tokenUrl,
                clientId: 'cli-app',
                clientSecret: '{{clientSecret}}',
                scope: 'read',
                audience: 'https://api.example'
              }
            },
            assertions: [{ status: 200 }],
            ...stamp
          },
          {
            id: 'sig-cli', kind: 'request', name: 'Signed', method: 'GET',
            url: apiUrl + '/signed', headers: [{ key: 'x-amz-date', value: AMZ_DATE, enabled: true }],
            auth: { type: 'inherit' },
            assertions: [{ status: 200 }],
            ...stamp
          }
        ]
      },
      ...stamp
    }]
  };
}

function followRedirect(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const loc = res.headers.location;
      res.resume();
      if (!loc) { reject(new Error('expected redirect')); return; }
      http.get(loc, (next) => { next.resume(); next.on('end', () => resolve()); }).on('error', reject);
    });
    req.on('error', reject);
  });
}

function runCli(args, secretsFile) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../out/cli.js'), ...args], {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        PUFFIN_LICENSE: '',
        PUFFIN_WORKER_URL: '',
        PUFFIN_DATA: '',
        PUFFIN_DATA_DIR: '',
        PUFFIN_SECRETS_FILE: secretsFile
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
