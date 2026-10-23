// HTML CI report: fixture rendering, redaction, contract, history, and `puffin run --html-report`.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SECRET = 'SUPER_SECRET_TOKEN_VALUE';
const MARKER = 'MARKER_SECRET_VALUE_99';

module.exports = async function runHtmlReportTests(test) {
  console.log('\n== HTML CI report ==');
  const { reportToHtml } = require('../../out/ciReportHtml');
  const { reportToJUnit } = require('../../out/runnerReportCli');

  await test('JUnit XML is unchanged when an HTML report is built from the same results', () => {
    const report = junitFixture();
    const xml = reportToJUnit(report);
    assert.strictEqual(xml, [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuite name="Demo" tests="1" failures="1" errors="0" time="0.500" timestamp="1970-01-01T00:00:00.000Z">',
      '  <testcase classname="Demo" name="Login [iter 2]" time="0.120">',
      '    <failure message="status: expected 201, got 200"><![CDATA[status: expected 201, got 200]]></failure>',
      '  </testcase>',
      '</testsuite>'
    ].join('\n'));
    reportToHtml(report, { secrets: [SECRET] });
    assert.strictEqual(reportToJUnit(report), xml);
    assert.equal(xml.includes('<!DOCTYPE html'), false);
  });

  await test('HTML report summarizes iterations, failures, contract drift, and flaky/slow rows', () => {
    const html = reportToHtml(richFixture(), {
      historyRecorded: true,
      secrets: [SECRET],
      health: [{
        requestId: 'req-login',
        name: 'Login',
        flaky: true,
        slow: true,
        flips: 3,
        latestMs: 840,
        baselineMs: 120,
        samples: 10
      }]
    });
    assertSelfContained(html);
    assert.match(html, /data-passed="1"/);
    assert.match(html, /data-failed="1"/);
    assert.match(html, /data-skipped="0"/);
    assert.match(html, /data-duration-ms="1500"/);
    assert.match(html, /data-assertions-passed="2"/);
    assert.match(html, /data-assertions-failed="2"/);
    const summary = html.slice(html.indexOf('id="summary"'), html.indexOf('id="failures"'));
    assert.match(summary, /<b>1<\/b><span>passed<\/span>/);
    assert.match(summary, /<b>1<\/b><span>failed<\/span>/);
    assert.match(summary, /<b>0<\/b><span>skipped<\/span>/);
    assert.match(summary, /<b>1\.50s<\/b><span>duration<\/span>/);
    assert.ok(html.includes('Health [iter 1]'), html);
    assert.ok(html.includes('Login [iter 2]'), html);
    assert.ok(html.includes('expected 201, got 200'), html);
    assert.ok(html.includes('$.extra'), html);
    assert.ok(html.includes('field added'), html);
    assert.ok(html.includes('matches spec'), html);
    assert.ok(html.includes('visible-marker'), html);
    assert.ok(html.includes('Flaky'), html);
    assert.ok(html.includes('Slow'), html);
    assert.ok(html.includes('3 flips in last 10'), html);
    assert.ok(html.includes('840ms &gt; 2x baseline 120ms'), html);
    assert.equal(html.includes(SECRET), false);
    assert.equal(html.includes('hunter2-extra-value'), false);
    assert.ok(html.includes('Bearer &lt;SECRET&gt;'), html);
    assert.ok(html.includes('token=&lt;SECRET&gt;'), html);
    assert.ok(html.includes('Pets&lt;/style&gt;'), html);
    assert.equal(html.includes('</script><script>'), false);
    assert.ok(html.includes('id="results"'), html);
    assert.ok(html.includes('Snapshot check was not run.'), html);
  });

  await test('HTML report works without a contract and without run history', () => {
    const report = richFixture();
    for (const item of report.items) {
      delete item.result.contract;
      item.tests = (item.tests || []).filter(row => !String(row.name).startsWith('contract'));
    }
    const html = reportToHtml(report, { historyRecorded: false });
    assert.ok(html.includes('OpenAPI contract check was not run.'), html);
    assert.ok(html.includes('Snapshot check was not run.'), html);
    assert.ok(html.includes('Run history was not recorded. Pass --run-history or use --data-dir.'), html);
    assert.equal(html.includes('$.extra'), false);
    assert.equal(html.includes('Flaky / slow: none'), false);
    assert.equal(html.includes(SECRET), false);
    assert.match(html, /data-skipped="0"/);
    assert.ok(html.includes('Login [iter 2]'));
  });

  await test('HTML report lists snapshot drift from the snapshot test row', () => {
    const html = reportToHtml({
      collectionName: 'Demo',
      startedAt: 0,
      finishedAt: 20,
      totalMs: 20,
      passed: 1,
      failed: 1,
      errors: 0,
      items: [
        {
          requestId: 'a',
          name: 'List',
          iteration: 1,
          durationMs: 10,
          logs: [],
          tests: [{ name: 'snapshot', pass: true }],
          result: {
            request: { method: 'GET', url: 'https://example.test/list' },
            response: { status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}', timeMs: 10 },
            timeline: []
          }
        },
        {
          requestId: 'b',
          name: 'List',
          iteration: 2,
          durationMs: 10,
          logs: [],
          tests: [{ name: 'snapshot', pass: false, error: '$.note added: "x"; status changed: expected 200, actual 201' }],
          result: {
            request: { method: 'GET', url: 'https://example.test/list' },
            response: { status: 201, statusText: 'Created', headers: {}, bodyText: '{"ok":true}', timeMs: 10 },
            timeline: []
          }
        }
      ]
    });
    const section = html.slice(html.indexOf('id="snapshot"'), html.indexOf('</main>'));
    assert.ok(section.includes('Snapshots: 1 matched, 1 drifted'), section);
    assert.ok(section.includes('List [iter 1]'), section);
    assert.ok(section.includes('matches snapshot'), section);
    assert.ok(section.includes('List [iter 2]'), section);
    assert.ok(section.includes('$.note added'), section);
    assert.ok(section.includes('status changed: expected 200, actual 201'), section);
    assert.equal(section.includes('Snapshot check was not run.'), false);
    assert.equal(html.includes('</script><script>'), false);
  });

  await test('recorded history with nothing flaky says none', () => {
    const html = reportToHtml(richFixture(), { historyRecorded: true, health: [] });
    assert.ok(html.includes('Flaky / slow: none'), html);
    assert.equal(html.includes('Run history was not recorded'), false);
  });

  await test('request errors count as failures and a short query secret is redacted', () => {
    const html = reportToHtml({
      collectionName: 'Demo',
      startedAt: 0,
      finishedAt: 10,
      totalMs: 10,
      passed: 0,
      failed: 0,
      errors: 1,
      items: [{
        requestId: 'req-err',
        name: 'Down',
        iteration: 1,
        durationMs: 10,
        logs: [],
        tests: [],
        result: {
          request: {
            method: 'GET',
            url: 'https://example.test/down?api_key=ab',
            headers: { authorization: `Bearer ${SECRET}` }
          },
          error: 'ECONNREFUSED: connect',
          timeline: []
        }
      }]
    });
    assert.match(html, /data-passed="0"/);
    assert.match(html, /data-failed="1"/);
    assert.match(html, /data-skipped="0"/);
    assert.match(html, /data-errors="1"/);
    assert.ok(html.includes('ECONNREFUSED: connect'), html);
    assert.ok(html.includes('(no response)'), html);
    assert.ok(html.includes('Down [iter 1]'), html);
    assert.equal(html.includes(SECRET), false);
    assert.equal(html.includes('api_key=ab'), false);
    assert.ok(html.includes('api_key=&lt;SECRET&gt;'), html);
    assert.ok(html.includes('Bearer &lt;SECRET&gt;'), html);
  });

  await test('auth secrets and Authorization headers are redacted, including AWS SigV4', () => {
    const awsSecret = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
    const clientSecret = 'oauth-client-secret-value';
    const session = 'aws-session-token-value';
    const signature = '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31';
    const authorization = `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=${signature}`;
    const html = reportToHtml({
      collectionName: 'Auth',
      startedAt: 0,
      finishedAt: 10,
      totalMs: 10,
      passed: 0,
      failed: 1,
      errors: 0,
      items: [{
        requestId: 'req-aws',
        name: 'Signed',
        iteration: 0,
        durationMs: 10,
        logs: [`client ${clientSecret}`],
        tests: [{ name: 'status', pass: false, error: `saw ${signature}` }],
        result: {
          request: {
            method: 'GET',
            url: 'https://example.amazonaws.com/?note=1',
            headers: {
              authorization,
              'x-amz-security-token': session
            },
            bodyText: `{"note":"${awsSecret}"}`
          },
          response: {
            status: 403,
            statusText: 'Forbidden',
            headers: { 'www-authenticate': `Bearer realm="${clientSecret}"` },
            bodyText: `{"error":"${signature}","secretAccessKey":"${awsSecret}"}`
          },
          timeline: []
        }
      }]
    }, { secrets: [awsSecret, clientSecret] });
    assert.equal(html.includes(awsSecret), false, html);
    assert.equal(html.includes(clientSecret), false, html);
    assert.equal(html.includes(session), false, html);
    assert.equal(html.includes(signature), false, html);
    assert.equal(html.includes('Credential=AKIDEXAMPLE'), false, html);
    assert.ok(html.includes('AWS4-HMAC-SHA256 &lt;SECRET&gt;'), html);
    assert.ok(html.includes('x-amz-security-token: &lt;SECRET&gt;'), html);
  });

  await test('--help documents --html-report', async () => {
    const result = await runCli(['--help']);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.match(result.stdout, /--html-report/);
  });

  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push(url.pathname + url.search);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Set-Cookie', `session=${SECRET}`);
    if (url.searchParams.get('mode') === 'bad') {
      res.end(JSON.stringify({ ok: true, extra: true, marker: req.headers['x-marker'] || '' }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-html-'));
  const dataFile = path.join(dir, 'puffin-data.json');
  const rows = path.join(dir, 'rows.csv');
  const spec = path.join(dir, 'openapi.json');
  const history = path.join(dir, 'run-history.json');
  const secretsFile = path.join(dir, 'secrets.json');
  const junit = path.join(dir, 'junit.xml');
  const htmlPath = path.join(dir, 'out', 'puffin-report.html');
  const plainJunit = path.join(dir, 'plain.xml');
  const plainHtml = path.join(dir, 'plain.html');
  fs.writeFileSync(rows, 'mode\nok\nbad\n');
  fs.writeFileSync(spec, JSON.stringify(specFor(base)));
  fs.writeFileSync(secretsFile, JSON.stringify({ sec1: MARKER }));
  fs.writeFileSync(history, JSON.stringify({
    version: 1,
    requests: {
      'req-check': [1, 2, 3, 4].map(at => ({
        at,
        status: at % 2 ? 200 : 500,
        durationMs: 30,
        pass: at % 2 === 1,
        failedAssertions: at % 2 ? [] : ['status'],
        contractDrift: 0
      }))
    }
  }));
  fs.writeFileSync(dataFile, JSON.stringify(dataFor(base), null, 2));

  try {
    await test('puffin run --html-report writes iterations, drift, and flaky data without changing JUnit', async () => {
      hits.length = 0;
      const result = await runCli([
        'run', '--collection', 'Check', '--env', 'local',
        '--data', rows, '--contract', spec,
        '--data-file', dataFile, '--run-history', history,
        '--license-key', 'PF-TEST-html', '--timeout', '5000',
        '--junit', junit, '--html-report', htmlPath
      ], { PUFFIN_SECRETS_FILE: secretsFile });
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /iter 2  fail/);
      const xml = fs.readFileSync(junit, 'utf8');
      assert.equal(xml.includes('<!DOCTYPE html'), false);
      assert.ok(xml.includes('<failure'), xml);
      assert.ok(xml.includes('Check [iter 1]'), xml);
      assert.ok(xml.includes('Check [iter 2]'), xml);
      assert.equal(xml.includes(SECRET), false, xml);
      assert.equal(xml.includes(MARKER), false, xml);
      const html = fs.readFileSync(htmlPath, 'utf8');
      assertSelfContained(html);
      assert.match(html, /data-passed="1"/);
      assert.match(html, /data-failed="1"/);
      assert.match(html, /data-skipped="0"/);
      assert.ok(html.includes('Check [iter 1]'), html);
      assert.ok(html.includes('Check [iter 2]'), html);
      assert.ok(html.includes('field added'), html);
      assert.ok(html.includes('matches spec'), html);
      assert.ok(html.includes('Flaky'), html);
      assert.ok(html.includes('flips in last 10'), html);
      assert.equal(html.includes('Run history was not recorded'), false);
      assert.equal(html.includes('OpenAPI contract check was not run'), false);
      assert.equal(html.includes(SECRET), false, html);
      assert.equal(html.includes(MARKER), false, html);
      assert.ok(html.includes('Bearer &lt;SECRET&gt;'), html);
      assert.ok(html.includes('&lt;SECRET&gt;'), html);
      assert.deepStrictEqual(hits.map(hit => hit.split('?')[1]), ['mode=ok', 'mode=bad']);
    });

    await test('puffin run --html-report works without --contract and without history', async () => {
      const result = await runCli([
        'run', '--collection', 'Check', '--env', 'local',
        '--data-file', dataFile, '--license-key', 'PF-TEST-html',
        '--timeout', '5000', '--junit', plainJunit, '--html-report', plainHtml
      ], { PUFFIN_SECRETS_FILE: secretsFile });
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      const xml = fs.readFileSync(plainJunit, 'utf8');
      assert.equal(xml.includes('<failure'), false, xml);
      assert.ok(xml.includes('<testcase '), xml);
      assert.equal(xml.includes(SECRET), false);
      const html = fs.readFileSync(plainHtml, 'utf8');
      assertSelfContained(html);
      assert.match(html, /data-passed="1"/);
      assert.match(html, /data-failed="0"/);
      assert.match(html, /data-skipped="0"/);
      assert.ok(html.includes('OpenAPI contract check was not run.'), html);
      assert.ok(html.includes('Run history was not recorded.'), html);
      assert.equal(html.includes(SECRET), false, html);
      assert.equal(html.includes(MARKER), false, html);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function assertSelfContained(html) {
  assert.ok(html.startsWith('<!DOCTYPE html>'), html.slice(0, 40));
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(html), false);
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/@import\b/.test(html), false);
  assert.equal(/url\(\s*['"]?https?:/i.test(html), false);
  assert.ok(html.includes('<style>'));
  assert.ok(html.includes('<script>'));
}

function junitFixture() {
  return {
    collectionName: 'Demo',
    startedAt: 0,
    finishedAt: 500,
    totalMs: 500,
    passed: 0,
    failed: 1,
    errors: 0,
    items: [{
      requestId: 'req-login',
      name: 'Login',
      iteration: 2,
      durationMs: 120,
      logs: [],
      tests: [{ name: 'status', pass: false, error: 'expected 201, got 200' }],
      result: {
        request: { method: 'GET', url: 'https://example.test/login', headers: {} },
        response: {
          status: 200, statusText: 'OK', headers: {}, bodyText: 'hi',
          isBinary: false, timeMs: 120, sizeBytes: 2
        },
        timeline: []
      }
    }]
  };
}

function richFixture() {
  return {
    collectionName: 'Pets</style>',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_500,
    totalMs: 1500,
    passed: 2,
    failed: 2,
    errors: 0,
    items: [
      {
        requestId: 'req-health',
        name: 'Health',
        iteration: 1,
        durationMs: 40,
        logs: [],
        dataRow: { mode: 'ok' },
        tests: [{ name: 'status', pass: true }, { name: 'contract', pass: true }],
        result: {
          request: { method: 'GET', url: 'https://api.example.test/health', headers: { accept: 'application/json' } },
          response: {
            status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' },
            bodyText: '{"ok":true,"note":"visible-marker"}',
            isBinary: false, timeMs: 40, sizeBytes: 20
          },
          timeline: [],
          contract: { matched: true, method: 'get', path: '/health', findings: [] }
        }
      },
      {
        requestId: 'req-login',
        name: 'Login',
        iteration: 2,
        durationMs: 120,
        logs: [],
        dataRow: { mode: 'bad', token: SECRET },
        tests: [
          { name: 'status', pass: false, error: 'expected 201, got 200' },
          { name: 'contract $.extra field added', pass: false, error: 'expected (not in spec), actual string' }
        ],
        result: {
          request: {
            method: 'POST',
            url: `https://api.example.test/login?api_key=${SECRET}`,
            headers: {
              authorization: `Bearer ${SECRET}`,
              accept: 'application/json'
            },
            bodyText: `{"user":"ada","password":"hunter2-extra-value","comment":"</script><script>alert(1)</script>"}`
          },
          response: {
            status: 200,
            statusText: 'OK',
            headers: {
              'content-type': 'application/json',
              'set-cookie': `session=${SECRET}`
            },
            bodyText: `{"ok":false,"note":"visible-marker","trace":"${SECRET}","extra":true}`,
            isBinary: false,
            timeMs: 120,
            sizeBytes: 80
          },
          timeline: [],
          contract: {
            matched: true,
            method: 'post',
            path: '/login',
            findings: [{
              kind: 'added',
              path: '$.extra',
              expected: '(not in spec)',
              actual: 'boolean',
              message: 'field added'
            }]
          }
        }
      }
    ]
  };
}

function specFor(base) {
  return {
    openapi: '3.0.3',
    info: { title: 'Check', version: '1.0.0' },
    servers: [{ url: base }],
    paths: {
      '/check': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok'],
                    additionalProperties: false,
                    properties: { ok: { type: 'boolean' } }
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

function dataFor(base) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    version: 1,
    activeEnvironmentId: 'env-local',
    history: [],
    environments: [{
      id: 'env-local',
      name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'mode', value: 'ok', enabled: true }
      ],
      secretVariables: [{ id: 'sec1', key: 'apiToken' }],
      ...stamp
    }],
    collections: [{
      id: 'col-check',
      name: 'Check',
      envIds: [],
      ...stamp,
      root: {
        id: 'root',
        kind: 'folder',
        name: '__root__',
        children: [{
          id: 'req-check',
          kind: 'request',
          name: 'Check',
          method: 'GET',
          url: '{{base}}/check?mode={{mode}}',
          headers: [{ key: 'X-Marker', value: '{{apiToken}}', enabled: true }],
          auth: { type: 'bearer', bearer: { token: SECRET } },
          assertions: [{ status: 200 }],
          ...stamp
        }]
      }
    }]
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
        PUFFIN_RUN_HISTORY: '',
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
