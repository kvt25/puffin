// Run-history ring, flaky/slow thresholds, and CLI --report-flaky.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runHistoryTests(test) {
  console.log('\n== run history ==');
  const {
    RunHistoryStore, buildRunHistoryEntry, assessRunHealth, assessSlow, countPassFlips,
    contractDriftCount, clampRunHistoryLimit, formatHealthReport, RUN_HISTORY_ENTRY_KEYS,
    FLAKY_MIN_FLIPS, SLOW_MIN_SAMPLES, SLOW_ABSOLUTE_MS
  } = require('../../out/runHistory');
  const { historySectionHtml, healthBadgeHtml } = require('../../out/runHistoryView');
  const secret = 'super-secret-token';

  await test('limit clamps to 1..500 and defaults to 50', () => {
    assert.strictEqual(clampRunHistoryLimit(undefined), 50);
    assert.strictEqual(clampRunHistoryLimit('nope'), 50);
    assert.strictEqual(clampRunHistoryLimit(0), 1);
    assert.strictEqual(clampRunHistoryLimit(50.9), 50);
    assert.strictEqual(clampRunHistoryLimit(900), 500);
  });

  await test('ring buffer keeps the last N results per request', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-'));
    const file = path.join(dir, 'run-history.json');
    const store = new RunHistoryStore({ filePath: file, limit: 3 });
    await store.load();
    for (let i = 1; i <= 5; i++) {
      await store.record('req-a', { at: i, status: 200, durationMs: i * 10 });
    }
    assert.deepStrictEqual(store.entries('req-a').map(entry => entry.at), [3, 4, 5]);
    store.configure({ limit: 50 });
    const wide = new RunHistoryStore({ filePath: path.join(dir, 'wide.json'), limit: 50 });
    await wide.load();
    for (let i = 1; i <= 55; i++) {
      await wide.record('req-b', { at: i, status: 200, durationMs: 10 });
    }
    const kept = wide.entries('req-b');
    assert.strictEqual(kept.length, 50);
    assert.strictEqual(kept[0].at, 6);
    assert.strictEqual(kept[kept.length - 1].at, 55);
    store.configure({ limit: 2 });
    await store.load();
    assert.deepStrictEqual(store.entries('req-a').map(entry => entry.at), [4, 5]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('global cap drops the request with the oldest latest run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-'));
    const store = new RunHistoryStore({ filePath: path.join(dir, 'run-history.json'), limit: 10, maxTracked: 2 });
    await store.load();
    await store.record('old-req', { at: 1, status: 200, durationMs: 10 });
    await store.record('mid-req', { at: 2, status: 200, durationMs: 10 });
    await store.record('new-req', { at: 3, status: 200, durationMs: 10 });
    assert.deepStrictEqual(store.entries('old-req'), []);
    assert.strictEqual(store.entries('mid-req').length, 1);
    assert.strictEqual(store.entries('new-req').length, 1);
    await store.record('../secret', { at: 4, status: 200, durationMs: 1 });
    await store.record('__proto__', { at: 5, status: 200, durationMs: 1 });
    assert.strictEqual(store.entries('../secret').length, 0);
    assert.strictEqual(store.entries('__proto__').length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('pass/fail, assertion names, and contract drift omit bodies and secrets', () => {
    const failed = buildRunHistoryEntry({
      at: 10,
      status: 200,
      durationMs: 12,
      tests: [{ name: 'status', pass: false, error: `body was ${secret}` }],
      responseBody: `{"id":1,"note":"${secret}"}`,
      body: secret,
      headers: { authorization: `Bearer ${secret}` },
      contract: {
        matched: true,
        findings: [
          { path: '$.token', expected: '(not in spec)', actual: secret },
          { path: '$.id', expected: 'present', actual: 'missing' }
        ]
      }
    });
    assert.strictEqual(failed.pass, false);
    assert.deepStrictEqual(failed.failedAssertions, ['status']);
    assert.strictEqual(failed.contractDrift, 2);
    assert.ok(!JSON.stringify(failed).includes(secret));
    assert.deepStrictEqual(Object.keys(failed).sort(), [...RUN_HISTORY_ENTRY_KEYS].sort());
    assert.strictEqual(contractDriftCount({ matched: false, findings: [{ actual: secret }] }), 0);
    assert.strictEqual(contractDriftCount({ matched: true, error: 'bad spec', findings: [{ actual: secret }] }), 0);
    assert.strictEqual(buildRunHistoryEntry({ status: 200, durationMs: 5, tests: [{ name: 'ok', pass: true }] }).pass, true);
    assert.strictEqual(buildRunHistoryEntry({ status: 500, durationMs: 5, tests: [{ name: 'ok', pass: true }] }).pass, true);
    assert.strictEqual(buildRunHistoryEntry({ status: 404, durationMs: 5 }).pass, false);
    assert.strictEqual(buildRunHistoryEntry({ status: 200, durationMs: 5 }).pass, true);
    assert.strictEqual(buildRunHistoryEntry({
      error: 'nope', status: 200, durationMs: 5,
      contract: { matched: true, findings: [{ actual: secret }] },
      responseBody: secret
    }).contractDrift, 0);
    const unnamed = buildRunHistoryEntry({
      status: 200,
      durationMs: 1,
      tests: [{ name: { leak: secret }, pass: false }]
    });
    assert.strictEqual(unnamed.pass, false);
    assert.deepStrictEqual(unnamed.failedAssertions, []);
    assert.ok(!JSON.stringify(unnamed).includes(secret));
    assert.ok(!JSON.stringify(buildRunHistoryEntry({
      status: 200,
      durationMs: 5,
      contract: { matched: true, findings: [{ actual: secret, expected: secret }] }
    })).includes(secret));
  });

  await test('flaky needs two flips inside the last 10 runs', () => {
    const passes = (flags) => flags.split('').map(flag => ({ pass: flag === 'P', durationMs: 10 }));
    assert.strictEqual(countPassFlips(passes('PF')), 1);
    assert.strictEqual(assessRunHealth(passes('PF')).flaky, false);
    assert.strictEqual(assessRunHealth(passes('P')).flaky, false);
    assert.ok(passes('PFP').length < 10);
    assert.strictEqual(assessRunHealth(passes('PFP')).flips, FLAKY_MIN_FLIPS);
    assert.strictEqual(assessRunHealth(passes('PFP')).flaky, true);
    const older = assessRunHealth(passes('FP' + 'P'.repeat(10)));
    assert.strictEqual(older.flips, 0);
    assert.strictEqual(older.flaky, false);
    assert.strictEqual(assessRunHealth(passes('P'.repeat(9) + 'F')).flips, 1);
    assert.strictEqual(assessRunHealth(passes('P'.repeat(9) + 'F')).flaky, false);
  });

  await test('slow needs 5 samples, a latest duration above 2x median, and above 200ms', () => {
    const health = (durations) => assessSlow(durations.map(durationMs => ({ durationMs })));
    assert.strictEqual(SLOW_MIN_SAMPLES, 5);
    assert.strictEqual(SLOW_ABSOLUTE_MS, 200);
    assert.strictEqual(health([10, 10, 10, 500]).slow, false);
    assert.strictEqual(health([10, 10, 10, 10, 500]).slow, true);
    assert.strictEqual(health([10, 10, 10, 10, 500]).baselineMs, 10);
    assert.strictEqual(health([10, 10, 10, 10, 180]).slow, false);
    assert.strictEqual(health([100, 100, 100, 100, 200]).slow, false);
    assert.strictEqual(health([100, 100, 100, 100, 201]).slow, true);
    assert.strictEqual(health([200, 200, 200, 200, 400]).slow, false);
    assert.strictEqual(health([200, 200, 200, 200, 401]).slow, true);
    assert.strictEqual(health([10, 20, 30, 40, 250]).baselineMs, 25);
    assert.strictEqual(health([10, 20, 30, 40, 250]).slow, true);
    assert.strictEqual(health([10, 10, 10, 10, 500, 20]).slow, false);
    assert.strictEqual(assessRunHealth([10, 10, 10, 10, 500].map(durationMs => ({ pass: true, durationMs }))).slow, true);
  });

  await test('stored file drops bodies, secrets, and extra keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-'));
    const file = path.join(dir, 'run-history.json');
    const store = new RunHistoryStore({ filePath: file, limit: 10 });
    await store.record('req-secret', {
      at: 1,
      status: 200,
      durationMs: 15,
      responseBody: secret,
      contract: { matched: true, findings: [{ path: '$.token', expected: '(not in spec)', actual: secret }] },
      tests: [{ name: 'status', pass: false, error: secret }],
      body: secret,
      authorization: `Bearer ${secret}`
    });
    const onDisk = fs.readFileSync(file, 'utf8');
    assert.ok(!onDisk.includes(secret), onDisk);
    assert.ok(!onDisk.includes('password'));
    assert.ok(!onDisk.includes('authorization'));
    assert.ok(!onDisk.includes('responseBody'));
    const entry = store.entries('req-secret')[0];
    assert.deepStrictEqual(entry.failedAssertions, ['status']);
    assert.strictEqual(entry.contractDrift, 1);
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      token: secret,
      requests: {
        'req-secret': [{
          at: 2, status: 200, durationMs: 10, pass: true, failedAssertions: [], contractDrift: 0,
          body: secret, responsePreview: secret
        }]
      }
    }));
    await store.load();
    const scrubbed = fs.readFileSync(file, 'utf8');
    assert.ok(!scrubbed.includes(secret), scrubbed);
    assert.strictEqual(store.entries('req-secret')[0].at, 2);
    assert.deepStrictEqual(Object.keys(JSON.parse(scrubbed)).sort(), ['requests', 'version']);
    await store.clear();
    assert.deepStrictEqual(store.entries('req-secret'), []);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).requests, {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('data-dir run history is gitignored and stays out of the collection file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-'));
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"version":2}');
    const store = new RunHistoryStore({ filePath: path.join(dir, 'run-history.json'), limit: 5, gitignore: true });
    await store.record('req-a', { at: 1, status: 200, durationMs: 10 });
    const ignore = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.ok(ignore.split('\n').includes('run-history.json'));
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-'));
    const loose = new RunHistoryStore({ filePath: path.join(plain, 'run-history.json'), gitignore: true });
    await loose.record('req-a', { at: 1, status: 200, durationMs: 10 });
    assert.strictEqual(fs.existsSync(path.join(plain, '.gitignore')), false);
    const { migrateSingleToDirectory } = require('../../out/storage');
    const single = path.join(dir, 'puffin-data.json');
    fs.writeFileSync(single, JSON.stringify({ version: 1, collections: [], environments: [], history: [] }));
    const migrated = path.join(dir, 'migrated');
    await migrateSingleToDirectory(single, migrated);
    const migratedIgnore = fs.readFileSync(path.join(migrated, '.gitignore'), 'utf8');
    assert.ok(migratedIgnore.includes('history.json'));
    assert.ok(migratedIgnore.includes('run-history.json'));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  });

  await test('history section renders a sparkline, pass/fail dots, and badges', () => {
    const entries = [];
    const pattern = [true, false, true, false, true];
    pattern.forEach((pass, index) => {
      entries.push(buildRunHistoryEntry({
        at: 1_700_000_000_000 + index * 1000,
        status: pass ? 200 : 500,
        durationMs: pass ? 20 : 40,
        tests: [{ name: 'status', pass }]
      }));
    });
    entries.push(buildRunHistoryEntry({ at: 1_700_000_006_000, status: 200, durationMs: 480 }));
    const html = historySectionHtml(entries);
    assert.ok(html.includes('class="run-spark"'));
    assert.ok(html.includes('class="run-dot pass"'));
    assert.ok(html.includes('class="run-dot fail"'));
    assert.ok(html.includes('>Flaky</span>'));
    assert.ok(html.includes('>Slow</span>'));
    assert.ok(html.includes('status'));
    assert.ok(!html.includes(secret));
    assert.strictEqual(healthBadgeHtml({ flaky: true, slow: false }).includes('Flaky'), true);
    assert.strictEqual(healthBadgeHtml({ flaky: false, slow: false }), '');
    const rows = formatHealthReport([
      { requestId: 'a', name: 'Flaky ping', ...assessRunHealth(entries.slice(0, 5).map(entry => ({ ...entry, durationMs: 20 }))) },
      { requestId: 'b', name: 'Slow list', flaky: false, slow: true, flips: 0, latestMs: 480, baselineMs: 20, samples: 6 },
      { requestId: 'c', name: 'Steady', flaky: false, slow: false, flips: 0, latestMs: 20, baselineMs: 20, samples: 6 }
    ].filter(row => row.flaky || row.slow));
    assert.match(rows, /FLAKY  Flaky ping  \d+ flips in last 10/);
    assert.match(rows, /SLOW  Slow list  480ms > 2x baseline 20ms/);
    assert.doesNotMatch(rows, /Steady/);
    assert.strictEqual(formatHealthReport([]), 'Flaky / slow: none');
  });

  await test('a store without a history path records nothing', async () => {
    const store = new RunHistoryStore({ limit: 10 });
    await store.record('req-a', { at: 1, status: 500, durationMs: 10, responseBody: secret });
    assert.deepStrictEqual(store.entries('req-a'), []);
    assert.strictEqual(formatHealthReport(store.reportFor([{ requestId: 'req-a', name: 'Flaky ping' }])), 'Flaky / slow: none');
  });

  console.log('\n== run history CLI ==');
  await runCliProof(test, secret);
};

async function runCliProof(test, secret) {
  const hits = { flaky: 0, slow: 0 };
  const server = http.createServer((req, res) => {
    const send = (status, extra) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: status < 400, token: secret, ...extra }));
    };
    if (req.url.startsWith('/flaky')) {
      hits.flaky += 1;
      send(hits.flaky % 2 === 1 ? 200 : 500);
      return;
    }
    if (req.url.startsWith('/slow')) {
      hits.slow += 1;
      const delayed = hits.slow % 6 === 0;
      const finish = () => send(200);
      if (delayed) setTimeout(finish, 750);
      else finish();
      return;
    }
    send(200);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-hist-cli-'));

  try {
    await test('puffin run does not record history or touch the collection without a history path', async () => {
      hits.flaky = 0;
      hits.slow = 0;
      const dataFile = path.join(root, 'plain.json');
      writeSingle(dataFile, collection(base));
      const before = fs.readFileSync(dataFile, 'utf8');
      const result = await runCli([
        'run', '--collection', 'Health', '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '10000', '--iterations', '1', '--report-flaky'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /not recorded/);
      assert.strictEqual(fs.readFileSync(dataFile, 'utf8'), before);
      assert.ok(!before.includes(secret));
      assert.strictEqual(fs.existsSync(path.join(root, 'run-history.json')), false);
    });

    await test('puffin run --folder records a slow request and --report-flaky stays exit 0', async () => {
      hits.flaky = 0;
      hits.slow = 0;
      const dir = path.join(root, 'latency-dir');
      writeDir(dir, collection(base));
      const collectionFile = path.join(dir, 'collections', 'col-health.json');
      const before = fs.readFileSync(collectionFile, 'utf8');
      const result = await runCli([
        'run', '--collection', 'Health', '--folder', 'latency', '--data-dir', dir,
        '--license-key', 'PF-TEST-health', '--timeout', '10000', '--iterations', '6', '--report-flaky'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /SLOW  Slow list/);
      assert.doesNotMatch(result.stdout, /FLAKY/);
      assert.strictEqual(fs.readFileSync(collectionFile, 'utf8'), before);
      const history = fs.readFileSync(path.join(dir, 'run-history.json'), 'utf8');
      assert.ok(!history.includes(secret), history);
      assert.ok(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').includes('run-history.json'));
      const saved = JSON.parse(history).requests['slow-list'];
      const latest = saved[saved.length - 1].durationMs;
      const priorMax = Math.max(...saved.slice(0, -1).map(entry => entry.durationMs));
      assert.ok(latest > 200 && latest > priorMax * 2, `latest ${latest} prior max ${priorMax}`);
    });

    await test('puffin run --report-flaky prints one flaky and one slow request', async () => {
      hits.flaky = 0;
      hits.slow = 0;
      const dataFile = path.join(root, 'puffin-data.json');
      const historyFile = path.join(root, 'run-history.json');
      writeSingle(dataFile, collection(base));
      const before = fs.readFileSync(dataFile, 'utf8');
      const result = await runCli([
        'run', '--collection', 'Health', '--data-file', dataFile, '--run-history', historyFile,
        '--license-key', 'PF-TEST-health', '--timeout', '10000', '--iterations', '6', '--report-flaky'
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /FLAKY  Flaky ping  5 flips in last 10/);
      assert.match(result.stdout, /SLOW  Slow list/);
      assert.doesNotMatch(result.stdout, /Steady/);
      assert.strictEqual(fs.readFileSync(dataFile, 'utf8'), before);
      const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      const text = JSON.stringify(saved);
      assert.ok(!text.includes(secret), text);
      const flaky = saved.requests['flaky-ping'];
      assert.deepStrictEqual(flaky.map(entry => entry.pass), [true, false, true, false, true, false]);
      assert.ok(flaky.filter(entry => !entry.pass).every(entry => entry.failedAssertions.includes('status')));
      assert.ok(flaky.every(entry => !JSON.stringify(entry).includes('body')));
      const slow = saved.requests['slow-list'];
      assert.ok(slow.every(entry => entry.pass));
      assert.ok(slow.every(entry => entry.contractDrift === 0));
    });

    await test('puffin run --data records each row and --report-flaky prints flaky and slow', async () => {
      hits.flaky = 0;
      hits.slow = 0;
      const dataFile = path.join(root, 'data-driven.json');
      const historyFile = path.join(root, 'data-history.json');
      const rows = path.join(root, 'rows.csv');
      const rowSecret = 'row-secret-value';
      fs.writeFileSync(rows, `n,token\n1,${rowSecret}\n2,${rowSecret}\n3,${rowSecret}\n4,${rowSecret}\n5,${rowSecret}\n6,${rowSecret}\n`);
      writeSingle(dataFile, collection(base));
      const before = fs.readFileSync(dataFile, 'utf8');
      const result = await runCli([
        'run', '--collection', 'Health', '--data', rows, '--data-file', dataFile, '--run-history', historyFile,
        '--license-key', 'PF-TEST-health', '--timeout', '10000', '--report-flaky'
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /Iterations: 6  Passed: 3  Failed: 3/);
      assert.match(result.stdout, /iter 1  pass/);
      assert.match(result.stdout, /iter 6  fail/);
      assert.match(result.stdout, /FLAKY  Flaky ping  5 flips in last 10/);
      assert.match(result.stdout, /SLOW  Slow list/);
      assert.doesNotMatch(result.stdout, /Steady/);
      assert.doesNotMatch(result.stdout, new RegExp(rowSecret));
      assert.strictEqual(fs.readFileSync(dataFile, 'utf8'), before);
      const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      const text = JSON.stringify(saved);
      assert.ok(!text.includes(secret), text);
      assert.ok(!text.includes(rowSecret), text);
      assert.strictEqual(saved.requests['flaky-ping'].length, 6);
      assert.strictEqual(saved.requests['slow-list'].length, 6);
      assert.strictEqual(saved.requests['steady'].length, 6);
      assert.deepStrictEqual(saved.requests['flaky-ping'].map(entry => entry.pass), [true, false, true, false, true, false]);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function collection(base) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    id: 'col-health',
    name: 'Health',
    envIds: [],
    root: {
      id: 'root',
      kind: 'folder',
      name: '__root__',
      children: [
        {
          id: 'flaky-ping', kind: 'request', name: 'Flaky ping', method: 'GET', url: `${base}/flaky`,
          headers: [], assertions: [{ status: 200 }], ...stamp
        },
        {
          id: 'steady', kind: 'request', name: 'Steady', method: 'GET', url: `${base}/steady`,
          headers: [], assertions: [{ status: 200 }], ...stamp
        },
        {
          id: 'latency', kind: 'folder', name: 'latency', children: [
            {
              id: 'slow-list', kind: 'request', name: 'Slow list', method: 'GET', url: `${base}/slow`,
              headers: [], assertions: [{ status: 200 }],
              examples: [{ id: 'ex1', name: 'saved', status: 200, statusText: 'OK', headers: {}, body: '{"ok":true,"extra":1}', createdAt: 5 }],
              ...stamp
            }
          ]
        }
      ]
    },
    ...stamp
  };
}

function writeSingle(file, col) {
  fs.writeFileSync(file, JSON.stringify({
    version: 1, activeEnvironmentId: null, history: [], environments: [], collections: [col]
  }, null, 2));
}

function writeDir(dir, col) {
  fs.mkdirSync(path.join(dir, 'collections'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    version: 2, collectionOrder: [col.id], activeEnvironmentId: null
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'environments.json'), '[]');
  fs.writeFileSync(path.join(dir, 'collections', `${col.id}.json`), JSON.stringify(col, null, 2));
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
        PUFFIN_RUN_HISTORY: '',
        PUFFIN_SECRETS_FILE: ''
      }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
