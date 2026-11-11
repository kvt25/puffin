// Saving a response value writes it into the Variables view's scope immediately.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

module.exports = async function pickedVarTests(test) {
  console.log('\n== save response value ==');

  const { resolvePickedEnvironment, isPickedVarName } = require('../../out/pickedVar');
  const { variablePanelRows } = require('../../out/envVars');
  const { Store } = require('../../out/store');
  const { SingleFileAdapter } = require('../../out/storage');

  await test('an active environment is the save target, and a missing one is created', () => {
    assert.deepStrictEqual(resolvePickedEnvironment([{ id: 'a' }, { id: 'b' }], 'b'), {
      envId: 'b', activate: false
    });
    assert.deepStrictEqual(resolvePickedEnvironment([{ id: 'a' }, { id: 'b' }], null), {
      envId: 'a', activate: true
    });
    assert.deepStrictEqual(resolvePickedEnvironment([{ id: 'a' }], 'gone'), {
      envId: 'a', activate: true
    });
    assert.deepStrictEqual(resolvePickedEnvironment([], null), {
      createName: 'Environment', activate: true
    });
    assert.strictEqual(isPickedVarName('userId'), true);
    assert.strictEqual(isPickedVarName('token'), true);
    assert.strictEqual(isPickedVarName('bad name'), false);
    assert.strictEqual(isPickedVarName(''), false);
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-picked-'));
  const file = path.join(dir, 'puffin-data.json');

  try {
    await test('saving to the active environment shows the value in the Variables view', async () => {
      const store = await freshStore(file);
      const col = await store.addCollection('API');
      const local = await store.addEnvironment('local', [{ key: 'base', value: 'http://local', enabled: true }]);
      const staging = await store.addEnvironment('staging', []);
      await store.saveActiveEnvironment(local.id);

      const saved = await store.savePickedVariable({
        name: 'userId', value: '7', scope: 'environment', collectionId: col.id
      });
      assert.strictEqual(saved.scope, 'environment');
      assert.strictEqual(saved.envId, local.id);
      assert.strictEqual(saved.createdEnvironment, false);
      assert.strictEqual(saved.activatedEnvironment, false);
      assert.strictEqual(saved.secretWrites.length, 0);
      assert.strictEqual(store.activeEnvironmentId, local.id);

      const localRows = variablePanelRows(store.findEnvironment(local.id));
      const user = localRows.find(row => row.key === 'userId');
      assert.ok(user, 'userId row missing from Variables view');
      assert.strictEqual(user.value, '7');
      assert.strictEqual(user.isSecret, false);
      const stagingRow = variablePanelRows(store.findEnvironment(staging.id)).find(row => row.key === 'userId');
      assert.ok(stagingRow);
      assert.strictEqual(stagingRow.value, '');
      assert.strictEqual((col.variables || []).find(row => row.key === 'userId'), undefined);

      const again = new Store(new SingleFileAdapter(() => file));
      await again.load();
      const reloaded = again.findEnvironment(local.id);
      assert.strictEqual(reloaded.variables.find(row => row.key === 'userId').value, '7');
    });

    await test('a secret-looking name shows up as a secret row and stays out of the data file', async () => {
      const store = await freshStore(file);
      await store.addCollection('API');
      const local = await store.addEnvironment('local', []);
      await store.saveActiveEnvironment(local.id);
      const saved = await store.savePickedVariable({
        name: 'token', value: 'eyJhbGci.payload', scope: 'environment'
      });
      assert.strictEqual(saved.secretWrites.length, 1);
      assert.strictEqual(saved.secretWrites[0].value, 'eyJhbGci.payload');
      const rows = variablePanelRows(store.findEnvironment(local.id));
      const token = rows.find(row => row.key === 'token');
      assert.ok(token, 'token row missing from Variables view');
      assert.strictEqual(token.isSecret, true);
      assert.strictEqual(token.value, '');
      assert.ok(token.refId);
      const onDisk = fs.readFileSync(file, 'utf8');
      assert.ok(!onDisk.includes('eyJhbGci.payload'));
      assert.ok(onDisk.includes('"token"'));
    });

    await test('no active environment activates the first one and still shows the variable', async () => {
      const store = await freshStore(file);
      const first = await store.addEnvironment('staging', []);
      const second = await store.addEnvironment('local', []);
      await store.saveActiveEnvironment(null);
      const saved = await store.savePickedVariable({
        name: 'userId', value: '9', scope: 'environment'
      });
      assert.strictEqual(saved.envId, first.id);
      assert.strictEqual(saved.activatedEnvironment, true);
      assert.strictEqual(saved.createdEnvironment, false);
      assert.strictEqual(store.activeEnvironmentId, first.id);
      assert.strictEqual(variablePanelRows(store.findEnvironment(first.id)).find(row => row.key === 'userId').value, '9');
      assert.strictEqual(variablePanelRows(store.findEnvironment(second.id)).find(row => row.key === 'userId').value, '');
    });

    await test('no environments at all creates Environment, activates it, and shows the variable', async () => {
      const store = await freshStore(file);
      assert.strictEqual(store.environments.length, 0);
      assert.strictEqual(store.activeEnvironmentId, null);
      const saved = await store.savePickedVariable({
        name: 'userId', value: '4', scope: 'environment'
      });
      assert.strictEqual(saved.createdEnvironment, true);
      assert.strictEqual(saved.activatedEnvironment, true);
      assert.strictEqual(store.environments.length, 1);
      const env = store.environments[0];
      assert.strictEqual(env.name, 'Environment');
      assert.strictEqual(store.activeEnvironmentId, env.id);
      assert.strictEqual(saved.envId, env.id);
      const row = variablePanelRows(env).find(item => item.key === 'userId');
      assert.ok(row);
      assert.strictEqual(row.value, '4');
      assert.strictEqual(row.isSecret, false);
    });

    await test('collection scope writes the collection, not the environment', async () => {
      const store = await freshStore(file);
      const col = await store.addCollection('API');
      const local = await store.addEnvironment('local', [{ key: 'base', value: 'http://local', enabled: true }]);
      await store.saveActiveEnvironment(local.id);
      const saved = await store.savePickedVariable({
        name: 'ticket', value: 'tok-123', scope: 'collection', collectionId: col.id
      });
      assert.strictEqual(saved.scope, 'collection');
      assert.strictEqual(saved.collectionId, col.id);
      assert.strictEqual(saved.envId, undefined);
      assert.strictEqual(store.activeEnvironmentId, local.id);
      assert.strictEqual(col.variables.find(row => row.key === 'ticket').value, 'tok-123');
      assert.ok(!variablePanelRows(store.findEnvironment(local.id)).some(row => row.key === 'ticket'));
      const missed = await store.savePickedVariable({
        name: 'ticket', value: 'nope', scope: 'collection'
      });
      assert.strictEqual(missed.collectionId, undefined);
      assert.strictEqual(col.variables.find(row => row.key === 'ticket').value, 'tok-123');
      const bad = await store.savePickedVariable({
        name: 'bad name', value: 'x', scope: 'environment'
      });
      assert.strictEqual(bad.envId, undefined);
      assert.ok(!variablePanelRows(store.findEnvironment(local.id)).some(row => row.key === 'bad name'));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

async function freshStore(file) {
  fs.writeFileSync(file, JSON.stringify({
    version: 1, activeEnvironmentId: null, history: [], environments: [], collections: []
  }));
  const { Store } = require('../../out/store');
  const { SingleFileAdapter } = require('../../out/storage');
  const store = new Store(new SingleFileAdapter(() => file));
  await store.load();
  return store;
}
