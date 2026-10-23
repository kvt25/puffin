// `puffin run --snapshot` exit codes, JUnit, and --data.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

module.exports = async function runSnapshotCliTests(test) {
  console.log('\n== snapshot CLI ==');
  fs.mkdirSync('/opt/cursor/artifacts', { recursive: true });

  const state = { name: 'ada', status: 200 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = state.status;
    if (url.pathname === '/echo-user') {
      res.end(JSON.stringify({
        user: url.searchParams.get('user') || '',
        timestamp: String(Date.now()),
        id: String(Math.random())
      }));
      return;
    }
    res.end(JSON.stringify({
      name: state.name,
      timestamp: String(Date.now()),
      data: [{ id: String(Date.now()), name: 'one' }]
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-snap-'));
  const dataFile = path.join(dir, 'puffin-data.json');
  const junitReport = path.join(dir, 'report.xml');
  const rows = path.join(dir, 'rows.csv');
  fs.writeFileSync(rows, 'user\nada\ngrace\n');

  const pinnedBody = JSON.stringify({
    name: 'ada',
    timestamp: 'pinned',
    data: [{ id: 'pinned', name: 'one' }]
  });

  try {
    writeData(dataFile, collection(base, pinnedBody));

    await test('puffin run --snapshot exits 0 when ignored fields drift', async () => {
      state.name = 'ada';
      state.status = 200;
      const result = await runCli([
        'run', '--collection', 'Demo', '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--snapshot'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Snapshots: 1 matched, 0 drifted/);
    });

    await test('puffin run --snapshot exits 1 and writes JUnit on field drift', async () => {
      state.name = 'grace';
      const result = await runCli([
        'run', '--collection', 'Demo', '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000',
        '--snapshot', '--junit', junitReport
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /Snapshots: 0 matched, 1 drifted/);
      assert.match(result.stdout, /\$\.name changed/);
      const xml = fs.readFileSync(junitReport, 'utf8');
      assert.ok(xml.includes('<failure'), xml);
      assert.ok(xml.includes('$.name'), xml);
      assert.ok(xml.includes('Get user'), xml);
      fs.writeFileSync(path.join('/opt/cursor/artifacts', 'cli-snapshot-drift.txt'), `$ puffin run --snapshot\n\n${result.stdout}\n${result.stderr}`);
    });

    await test('puffin run --update-snapshots re-pins and a later --snapshot is clean', async () => {
      state.name = 'grace';
      writeData(dataFile, collection(base, pinnedBody, { ping: false }));
      const updated = await runCli([
        'run', '--collection', 'Demo', '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--update-snapshots'
      ]);
      assert.strictEqual(updated.code, 0, updated.stderr + updated.stdout);
      assert.match(updated.stdout, /Snapshots updated/);
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const req = saved.collections[0].root.children.find(item => item.name === 'Get user');
      assert.match(req.snapshot.body, /"name":"grace"/);
      assert.deepStrictEqual(req.snapshotIgnore, ['$.timestamp', '$.data[*].id']);
      const again = await runCli([
        'run', '--collection', 'Demo', '--data-file', dataFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--snapshot'
      ]);
      assert.strictEqual(again.code, 0, again.stderr + again.stdout);
      assert.match(again.stdout, /Snapshots: 1 matched, 0 drifted/);
      fs.writeFileSync(path.join('/opt/cursor/artifacts', 'cli-snapshot-clean.txt'), `$ puffin run --update-snapshots\n\n${updated.stdout}\n${updated.stderr}\n$ puffin run --snapshot\n\n${again.stdout}\n${again.stderr}`);
    });

    await test('puffin run --snapshot exits 1 when nothing is pinned', async () => {
      const emptyFile = path.join(dir, 'empty.json');
      writeData(emptyFile, collection(base, pinnedBody, { snapshot: false }));
      const result = await runCli([
        'run', '--collection', 'Demo', '--data-file', emptyFile,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--snapshot'
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stderr, /No pinned snapshots/);
    });

    await test('puffin run --data --snapshot fails the drifting row and still finishes', async () => {
      const dataDriven = path.join(dir, 'rows-data.json');
      writeData(dataDriven, rowsCollection(base));
      const result = await runCli([
        'run', '--collection', 'Rows', '--data', rows, '--data-file', dataDriven,
        '--license-key', 'PF-TEST-health', '--timeout', '5000',
        '--snapshot', '--junit', junitReport
      ]);
      assert.strictEqual(result.code, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /iter 1  pass/);
      assert.match(result.stdout, /iter 2  fail/);
      assert.match(result.stdout, /\$\.user changed/);
      const xml = fs.readFileSync(junitReport, 'utf8');
      assert.ok(xml.includes('Echo user [iter 1]'), xml);
      assert.ok(xml.includes('Echo user [iter 2]'), xml);
      assert.ok(xml.includes('<failure'), xml);
    });

    await test('puffin run --data without --snapshot still exits 0', async () => {
      const dataDriven = path.join(dir, 'rows-plain.json');
      writeData(dataDriven, rowsCollection(base));
      const result = await runCli([
        'run', '--collection', 'Rows', '--data', rows, '--data-file', dataDriven,
        '--license-key', 'PF-TEST-health', '--timeout', '5000'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      assert.doesNotMatch(result.stdout, /Snapshots:/);
    });

    await test('puffin run --data --update-snapshots keeps the last row', async () => {
      const dataDriven = path.join(dir, 'rows-update.json');
      writeData(dataDriven, rowsCollection(base));
      const result = await runCli([
        'run', '--collection', 'Rows', '--data', rows, '--data-file', dataDriven,
        '--license-key', 'PF-TEST-health', '--timeout', '5000', '--update-snapshots'
      ]);
      assert.strictEqual(result.code, 0, result.stderr + result.stdout);
      const saved = JSON.parse(fs.readFileSync(dataDriven, 'utf8'));
      const req = saved.collections[0].root.children[0];
      assert.match(req.snapshot.body, /"user":"grace"/);
      assert.deepStrictEqual(req.snapshotIgnore, ['$.timestamp', '$.id']);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

function collection(base, body, opts = {}) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  const getUser = {
    id: 'get-user', kind: 'request', name: 'Get user', method: 'GET',
    url: `${base}/user`, headers: [],
    snapshotIgnore: ['$.timestamp', '$.data[*].id'],
    snapshotHeaders: ['content-type'],
    ...stamp
  };
  if (opts.snapshot !== false) {
    getUser.snapshot = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body,
      pinnedAt: 1
    };
  }
  const children = [getUser];
  if (opts.ping !== false) {
    children.push({ id: 'ping', kind: 'request', name: 'Ping', method: 'GET', url: `${base}/user`, headers: [], ...stamp });
  }
  return {
    id: 'col-demo', name: 'Demo', envIds: [], root: {
      id: 'root', kind: 'folder', name: '__root__', children
    },
    ...stamp
  };
}

function rowsCollection(base) {
  const stamp = { createdAt: 1, updatedAt: 1 };
  return {
    id: 'col-rows', name: 'Rows', envIds: [], root: {
      id: 'root', kind: 'folder', name: '__root__', children: [
        {
          id: 'echo-user', kind: 'request', name: 'Echo user', method: 'GET',
          url: `${base}/echo-user?user={{user}}`, headers: [],
          snapshot: {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user: 'ada', timestamp: '0', id: '0' }),
            pinnedAt: 1
          },
          snapshotIgnore: ['$.timestamp', '$.id'],
          snapshotHeaders: ['content-type'],
          ...stamp
        }
      ]
    },
    ...stamp
  };
}

function writeData(file, col) {
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    activeEnvironmentId: null,
    history: [],
    environments: [],
    collections: [col]
  }, null, 2));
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
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
