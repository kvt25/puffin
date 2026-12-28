// Launch a real VS Code Extension Development Host via @vscode/test-electron.
// The suite talks to a live local HTTP server. No mocked sender.

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import { resolveVscodeExecutablePath } from './resolveExecutable';

const REQUEST_ID = 'req-verify-get-user';
const COLLECTION_ID = 'col-verify';
const ENV_ID = 'env-verify-local';

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../..');
  const extensionTestsPath = path.resolve(__dirname, './suite');
  const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'puffin-vscode-'));
  const dataFile = path.join(workspace, 'puffin-data.json');

  const seen: { url?: string; trace?: string; tenant?: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      trace: req.headers['x-trace'] as string | undefined,
      tenant: req.headers['x-tenant'] as string | undefined
    });
    const id = decodeURIComponent((req.url || '').split('/').pop() || '');
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'vscode-1' });
    res.end(JSON.stringify({
      id: `user-${id}`,
      url: req.url,
      trace: req.headers['x-trace'] || '',
      tenant: req.headers['x-tenant'] || ''
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  await fs.promises.mkdir(path.join(workspace, '.vscode'), { recursive: true });
  await fs.promises.writeFile(path.join(workspace, '.vscode', 'settings.json'), JSON.stringify({
    'puffin.dataFilePath': dataFile,
    'puffin.agent.autoAllowLocalhost': true
  }, null, 2));
  await fs.promises.writeFile(dataFile, JSON.stringify({
    version: 1,
    collections: [{
      id: COLLECTION_ID,
      name: 'Verify',
      root: {
        id: 'root-verify',
        kind: 'folder',
        name: '__root__',
        children: [{
          id: REQUEST_ID,
          name: 'Get user',
          method: 'GET',
          url: '{{base}}/users/{{userId}}',
          headers: [
            { key: 'X-Tenant', value: '{{tenant}}', enabled: true },
            { key: 'X-Trace', value: 'stored-trace', enabled: true }
          ],
          assertions: [{ status: 200, enabled: true }],
          extracts: [{ id: 'ex-user', name: 'extractedId', path: '/id', scope: 'environment', source: 'json', enabled: true }],
          createdAt: 1,
          updatedAt: 1
        }]
      },
      envIds: [ENV_ID],
      createdAt: 1,
      updatedAt: 1
    }],
    environments: [{
      id: ENV_ID,
      name: 'local',
      variables: [
        { key: 'base', value: base, enabled: true },
        { key: 'userId', value: 'stored', enabled: true },
        { key: 'tenant', value: 'stored-tenant', enabled: true }
      ],
      secretVariables: [],
      createdAt: 1,
      updatedAt: 1
    }],
    history: [],
    activeEnvironmentId: ENV_ID
  }, null, 2));

  const userData = path.join(workspace, 'user-data');
  const extensionsDir = path.join(workspace, 'extensions');
  await fs.promises.mkdir(userData, { recursive: true });
  await fs.promises.mkdir(extensionsDir, { recursive: true });

  try {
    const downloaded = await downloadAndUnzipVSCode({ extensionDevelopmentPath });
    const vscodeExecutablePath = resolveVscodeExecutablePath(downloaded);
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [
        workspace,
        '--disable-extensions',
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensionsDir}`
      ],
      extensionTestsEnv: {
        PUFFIN_VERIFY_BASE: base,
        PUFFIN_VERIFY_DATA: dataFile,
        PUFFIN_VERIFY_REQUEST_ID: REQUEST_ID
      }
    });
    if (seen.length === 0) {
      throw new Error('local HTTP server received no requests from the Extension Host');
    }
    const hit = seen.find(item => item.url === '/users/42');
    if (!hit) {
      throw new Error(`local HTTP server did not receive /users/42; saw ${JSON.stringify(seen)}`);
    }
    if (hit.trace !== 'verify-1' || hit.tenant !== 'acme') {
      throw new Error(`local HTTP server saw unexpected headers: ${JSON.stringify(hit)}`);
    }
    const saved = JSON.parse(await fs.promises.readFile(dataFile, 'utf8')) as {
      collections: { root: { children: { url: string; headers: { key: string; value: string }[] }[] } }[];
      environments: { variables: { key: string; value: string }[] }[];
    };
    const req = saved.collections[0].root.children[0];
    if (req.url !== '{{base}}/users/{{userId}}') {
      throw new Error(`request URL was saved over: ${req.url}`);
    }
    const tenant = req.headers.find(header => header.key === 'X-Tenant');
    if (!tenant || tenant.value !== '{{tenant}}') {
      throw new Error('header override was written back to the saved request');
    }
    const userId = saved.environments[0].variables.find(item => item.key === 'userId');
    if (!userId || userId.value !== 'stored') {
      throw new Error(`environment variable userId was mutated: ${JSON.stringify(userId)}`);
    }
    console.log(`vscode host: live server hits=${seen.length} url=${hit.url} trace=${hit.trace} tenant=${hit.tenant}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
