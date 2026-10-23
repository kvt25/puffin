// Snapshot diff: JSON paths, ignore globs, headers, and stored snapshots.
const assert = require('assert');

module.exports = async function runSnapshotTests(test) {
  console.log('\n== response snapshots ==');
  const {
    diffSnapshot, captureSnapshot, snapshotAssertion, renderSnapshotDiff,
    normalizeIgnoreList, sanitizeSnapshot, headerNamesFor, folderHasSnapshot
  } = require('../../out/snapshot');
  const { normalizeData } = require('../../out/storage');

  const pinned = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      timestamp: 't1',
      name: 'ada',
      meta: { at: 'morning', ok: true },
      data: [{ id: 'a', name: 'one' }, { id: 'b', name: 'two' }]
    })
  };

  await test('ignore globs skip volatile fields and keep sibling changes', () => {
    const actual = {
      status: 200,
      headers: { 'content-type': 'application/json', date: 'now' },
      body: JSON.stringify({
        timestamp: 't2',
        name: 'ada',
        meta: { at: 'evening', ok: true },
        data: [{ id: 'x', name: 'one' }, { id: 'y', name: 'two' }]
      })
    };
    const ignored = diffSnapshot(pinned, actual, ['$.timestamp', '$.data[*].id', '$.meta.at'], ['content-type']);
    assert.strictEqual(ignored.match, true, JSON.stringify(ignored.changes));

    const drifted = diffSnapshot(pinned, {
      ...actual,
      body: JSON.stringify({
        timestamp: 't2',
        name: 'grace',
        extra: true,
        meta: { at: 'evening', ok: true },
        data: [{ id: 'x', name: 'one' }, { id: 'y', name: 'renamed' }]
      })
    }, ['$.timestamp', '$.data[*].id', '$.meta.at'], ['content-type']);
    assert.strictEqual(drifted.match, false);
    const paths = drifted.changes.map(change => `${change.kind} ${change.path}`);
    assert.deepStrictEqual(paths, ['changed $.data[1].name', 'added $.extra', 'changed $.name']);
    assert.ok(!paths.some(line => line.includes('timestamp') || line.includes('.id') || line.includes('meta.at')));
  });

  await test('reports removed fields, status, and selected headers only', () => {
    const diff = diffSnapshot(pinned, {
      status: 201,
      headers: { date: 'now' },
      body: JSON.stringify({ timestamp: 't1', meta: { at: 'morning' }, data: [] })
    }, ['$.timestamp'], ['content-type']);
    const paths = diff.changes.map(change => `${change.kind} ${change.path}`);
    assert.ok(paths.includes('changed status'), paths.join('\n'));
    assert.ok(paths.includes('removed header:content-type'));
    assert.ok(paths.includes('removed $.name'));
    assert.ok(paths.includes('removed $.data[0].id'));
    assert.ok(paths.includes('removed $.data[0].name'));
    assert.ok(paths.includes('removed $.data[1].name'));
    assert.ok(paths.includes('removed $.meta.ok'));
    assert.ok(!paths.some(line => line.includes('date') || line.includes('timestamp')));
    assert.strictEqual(diff.changes[0].path, 'status');
    assert.strictEqual(diff.changes[1].path, 'header:content-type');
  });

  await test('an added object still hides ignored fields', () => {
    const diff = diffSnapshot(
      { status: 200, headers: {}, body: JSON.stringify({ user: { name: 'ada' } }) },
      { status: 200, headers: {}, body: JSON.stringify({ user: { name: 'ada', id: 'new' }, note: { id: 1, text: 'hi' } }) },
      ['$.user.id', '$.note.id'],
      []
    );
    assert.deepStrictEqual(diff.changes.map(change => change.path), ['$.note.text']);
    assert.strictEqual(diff.changes[0].kind, 'added');
  });

  await test('prefix and star globs ignore a subtree', () => {
    const body = JSON.stringify({ meta: { at: 't', user: { id: 1 } }, items: [{ id: 1, name: 'a' }] });
    const next = JSON.stringify({ meta: { at: 'u', user: { id: 2 } }, items: [{ id: 9, name: 'a' }] });
    const diff = diffSnapshot(
      { status: 200, headers: {}, body },
      { status: 200, headers: {}, body: next },
      ['$.meta', '$.items.*.id'],
      []
    );
    assert.strictEqual(diff.match, true, JSON.stringify(diff.changes));
  });

  await test('key order does not matter and text bodies compare as text', () => {
    const diff = diffSnapshot(
      { status: 200, headers: {}, body: '{ "b": 1, "a": 2 }' },
      { status: 200, headers: {}, body: '{"a":2,"b":1}' },
      [],
      []
    );
    assert.strictEqual(diff.match, true, JSON.stringify(diff.changes));
    const text = diffSnapshot(
      { status: 200, headers: {}, body: 'hello' },
      { status: 200, headers: {}, body: 'hello!' },
      ['$.timestamp'],
      []
    );
    assert.strictEqual(text.match, false);
    assert.strictEqual(text.changes[0].path, '$');
    assert.strictEqual(text.changes[0].kind, 'changed');
  });

  await test('a broken ignore glob does not hide other paths', () => {
    const diff = diffSnapshot(
      { status: 200, headers: {}, body: '{"name":"ada"}' },
      { status: 200, headers: {}, body: '{"name":"grace"}' },
      ['$.data[', '$.timestamp'],
      []
    );
    assert.deepStrictEqual(diff.changes.map(change => change.path), ['$.name']);
  });

  await test('capture keeps selected headers and the assertion text lists drift', () => {
    const shot = captureSnapshot({
      status: 200,
      headers: { 'Content-Type': 'application/json', Date: 'now' },
      body: '{"ok":true}'
    }, ['content-type'], 5);
    assert.deepStrictEqual(shot.headers, { 'content-type': 'application/json' });
    assert.strictEqual(shot.pinnedAt, 5);
    const row = snapshotAssertion(diffSnapshot(shot, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: '{"ok":false}'
    }, [], headerNamesFor({ snapshot: shot })));
    assert.strictEqual(row.pass, false);
    assert.match(row.error, /header:content-type changed/);
    assert.match(row.error, /\$\.ok changed/);
    const html = renderSnapshotDiff({
      match: false,
      changes: [{ kind: 'changed', path: '$.name', expected: '"<b>"', actual: '"a"' }]
    }, { pinned: true });
    assert.ok(html.includes('$.name'));
    assert.ok(html.includes('&lt;b&gt;'));
    assert.ok(!html.includes('<b>'));
    assert.strictEqual(renderSnapshotDiff(null, { pinned: false }).includes('No snapshot'), true);
  });

  await test('normalize drops comments and a corrupt snapshot does not load', () => {
    assert.deepStrictEqual(normalizeIgnoreList([' $.id ', '', '# skip', '$.id', '$.ts']), ['$.id', '$.ts']);
    assert.strictEqual(sanitizeSnapshot({ status: '200', body: '{}' }), undefined);
    assert.strictEqual(sanitizeSnapshot({ status: 204, body: '' }).status, 204);
    const data = normalizeData({
      version: 1,
      collections: [{
        id: 'c', name: 'C', envIds: [], root: {
          id: 'root', kind: 'folder', name: 'root', children: [
            {
              id: 'ok', kind: 'request', name: 'Ok',
              snapshot: { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}', pinnedAt: 1 },
              snapshotIgnore: ['$.id', '  ', '# no'],
              snapshotHeaders: ['Content-Type', '']
            },
            { id: 'bad', kind: 'request', name: 'Bad', snapshot: { status: 'x' }, snapshotIgnore: 'nope', snapshotHeaders: 'nope' }
          ]
        }
      }],
      environments: [],
      history: []
    });
    const ok = data.collections[0].root.children[0];
    const bad = data.collections[0].root.children[1];
    assert.deepStrictEqual(ok.snapshot.headers, { 'content-type': 'application/json' });
    assert.deepStrictEqual(ok.snapshotIgnore, ['$.id']);
    assert.deepStrictEqual(ok.snapshotHeaders, ['content-type']);
    assert.strictEqual(bad.snapshot, undefined);
    assert.strictEqual(bad.snapshotIgnore, undefined);
    assert.strictEqual(bad.snapshotHeaders, undefined);
    assert.strictEqual(folderHasSnapshot(data.collections[0].root), true);
    assert.strictEqual(folderHasSnapshot({ children: [bad] }), false);
  });
};
