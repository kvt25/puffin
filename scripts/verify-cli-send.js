#!/usr/bin/env node
'use strict';

// Live `puffin send` against a disposable data file and a real local HTTP server.

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

async function main() {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-verify-cli-'));
  const dataFile = path.join(dir, 'puffin-data.json');
  const seen = [];

  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, tenant: req.headers['x-tenant'] });
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'cli-verify' });
    res.end(JSON.stringify({ id: 'row-9', url: req.url, tenant: req.headers['x-tenant'] || '' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  fs.writeFileSync(dataFile, JSON.stringify({
    version: 1,
    collections: [{
      id: 'c-cli',
      name: 'Verify',
      root: {
        id: 'root',
        kind: 'folder',
        name: '__root__',
        children: [{
          id: 'r-cli',
          name: 'Ping',
          method: 'GET',
          url: '{{base}}/ping/{{id}}',
          headers: [{ key: 'X-Tenant', value: '{{tenant}}', enabled: true }],
          assertions: [{ status: 200, enabled: true }],
          extracts: [{ id: 'ex1', name: 'rowId', path: '/id', scope: 'environment', source: 'json', enabled: true }],
          createdAt: 1,
          updatedAt: 1
        }]
      },
      envIds: ['e-cli'],
      createdAt: 1,
      updatedAt: 1
    }],
    environments: [{
      id: 'e-cli',
      name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'id', value: 'stored', enabled: true },
        { key: 'tenant', value: 'stored-tenant', enabled: true }
      ],
      secretVariables: [],
      createdAt: 1,
      updatedAt: 1
    }],
    history: [],
    activeEnvironmentId: 'e-cli'
  }, null, 2));

  const cli = path.join(root, 'out', 'cli.js');
  const child = spawn(process.execPath, [
    cli, 'send', 'Ping',
    '--data-file', dataFile,
    '--env', 'local',
    '--var', 'id=9',
    '--var', 'tenant=acme',
    '--json'
  ], { cwd: root });

  let out = '';
  let err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  server.close();

  if (code !== 0) {
    console.error(err || out);
    process.exit(code || 1);
  }
  const payload = JSON.parse(out);
  if (payload.httpStatus !== 200 || !payload.body || !payload.body.json || payload.body.json.id !== 'row-9') {
    console.error(out);
    process.exit(1);
  }
  if (payload.body.json.url !== '/ping/9' || payload.body.json.tenant !== 'acme') {
    console.error(`CLI send did not apply --var overrides: ${out}`);
    process.exit(1);
  }
  if (!seen.some(item => item.url === '/ping/9' && item.tenant === 'acme')) {
    console.error(`local server did not see the CLI send: ${JSON.stringify(seen)}`);
    process.exit(1);
  }
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const idVar = saved.environments[0].variables.find(item => item.key === 'id');
  if (!idVar || idVar.value !== 'stored') {
    console.error('--var override was written to the environment');
    process.exit(1);
  }
  process.stdout.write(out);
  console.error(`cli send: live ${payload.httpStatus} ${payload.body.json.url} tenant=${payload.body.json.tenant}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
