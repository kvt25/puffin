// Runs inside the VS Code Extension Development Host.
// Invokes the real language-model tools against the live local server.

import * as assert from 'assert';
import * as vscode from 'vscode';

interface ToolJson {
  [key: string]: unknown;
}

export async function run(): Promise<void> {
  const requestId = requiredEnv('PUFFIN_VERIFY_REQUEST_ID');
  const dataFile = requiredEnv('PUFFIN_VERIFY_DATA');
  const base = requiredEnv('PUFFIN_VERIFY_BASE');

  const ext = vscode.extensions.getExtension('kienvo.puffin');
  assert.ok(ext, 'extension kienvo.puffin is not installed in this host');
  await ext!.activate();
  assert.strictEqual(ext!.isActive, true, 'kienvo.puffin did not activate');

  const names = vscode.lm.tools.map(tool => tool.name);
  for (const name of [
    'puffin_getCapabilities',
    'puffin_listRequests',
    'puffin_runRequest',
    'puffin_getRunResult',
    'puffin_getContext'
  ]) {
    assert.ok(names.includes(name), `language-model tool ${name} is not registered; have ${names.join(', ')}`);
  }

  const caps = await invokeTool('puffin_getCapabilities', {});
  const workflow = caps.workflow as string[] | undefined;
  assert.ok(Array.isArray(workflow) && workflow.some(step => step.includes('puffin_runRequest')), JSON.stringify(caps));

  const listed = await invokeTool('puffin_listRequests', {});
  const requests = listed.requests as { id: string; name: string; url: string }[];
  const variables = listed.variables as { name: string; secret: boolean }[];
  assert.ok(requests.some(item => item.id === requestId && item.url === '{{base}}/users/{{userId}}'), JSON.stringify(listed));
  assert.ok(variables.some(item => item.name === 'base' && item.secret === false), JSON.stringify(variables));
  assert.ok(variables.some(item => item.name === 'userId'), JSON.stringify(variables));
  assert.strictEqual(JSON.stringify(listed).includes(base), false, 'listRequests must not return variable values');

  const context = await invokeTool('puffin_getContext', {});
  const environment = context.environment as { name?: string } | null;
  assert.strictEqual(environment && environment.name, 'local');

  const run = await invokeTool('puffin_runRequest', {
    requestId,
    env: 'local',
    variables: { userId: '42' },
    headers: { 'X-Tenant': 'acme', 'X-Trace': 'verify-1' }
  });
  assert.strictEqual(run.ok, true, JSON.stringify(run));
  assert.strictEqual(run.status, 'passed', JSON.stringify(run));
  assert.strictEqual(run.httpStatus, 200, JSON.stringify(run));
  const body = run.body as { json?: { id?: string; url?: string; trace?: string; tenant?: string } };
  assert.strictEqual(body.json && body.json.id, 'user-42', JSON.stringify(run));
  assert.strictEqual(body.json && body.json.url, '/users/42', JSON.stringify(run));
  assert.strictEqual(body.json && body.json.trace, 'verify-1', JSON.stringify(run));
  assert.strictEqual(body.json && body.json.tenant, 'acme', JSON.stringify(run));
  const extracts = run.extracts as { name: string; value: string }[];
  assert.deepStrictEqual(extracts.map(item => ({ name: item.name, value: item.value })), [{ name: 'extractedId', value: 'user-42' }]);
  assert.ok(String(run.url || '').includes('/users/42'), String(run.url));

  const runId = String(run.runId || '');
  assert.ok(runId.startsWith('run_'), runId);
  const again = await invokeTool('puffin_getRunResult', { runId });
  assert.strictEqual(again.httpStatus, 200, JSON.stringify(again));
  assert.strictEqual((again.body as { json?: { id?: string } }).json?.id, 'user-42');

  const listedAfter = await invokeTool('puffin_listRequests', {});
  const afterReq = (listedAfter.requests as { id: string; url: string }[]).find(item => item.id === requestId);
  assert.ok(afterReq);
  assert.strictEqual(afterReq!.url, '{{base}}/users/{{userId}}');

  const fs = await import('fs');
  const saved = JSON.parse(await fs.promises.readFile(dataFile, 'utf8')) as {
    environments: { variables: { key: string; value: string }[] }[];
  };
  const storedUser = saved.environments[0].variables.find(item => item.key === 'userId');
  assert.strictEqual(storedUser && storedUser.value, 'stored');

  console.log(`vscode suite: puffin_runRequest ${run.httpStatus} ${body.json && body.json.id} extracts=${extracts[0].value}`);
}

async function invokeTool(name: string, input: Record<string, unknown>): Promise<ToolJson> {
  const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined });
  const text = result.content
    .map(part => part instanceof vscode.LanguageModelTextPart ? part.value : '')
    .join('');
  assert.ok(text, `${name} returned an empty result`);
  return JSON.parse(text) as ToolJson;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
