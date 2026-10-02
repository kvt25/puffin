const assert = require('assert');
const vm = require('vm');
const Module = require('module');

module.exports = async function responseFindTests(test) {
  const {
    findLiteralMatches,
    nearestMatchIndex,
    highlightWindow,
    RESPONSE_FIND_MATCH_CAP,
    RESPONSE_FIND_ALL_MAX,
    RESPONSE_FIND_WINDOW
  } = require('../../out/responseFind');

  await test('empty query and empty text produce no matches', () => {
    assert.deepStrictEqual(findLiteralMatches('abc', '', false), { matches: [], capped: false });
    assert.deepStrictEqual(findLiteralMatches('', 'a', true), { matches: [], capped: false });
  });

  await test('search is case-insensitive and literal by default', () => {
    const res = findLiteralMatches('AbAb a.b axb', 'ab', false);
    assert.deepStrictEqual(res.matches, [
      { start: 0, end: 2 },
      { start: 2, end: 4 }
    ]);
    assert.strictEqual(res.capped, false);
    const dotted = findLiteralMatches('a.b axb a.b', 'a.b', false);
    assert.strictEqual(dotted.matches.length, 2);
    assert.deepStrictEqual(dotted.matches[1], { start: 8, end: 11 });
  });

  await test('match case keeps only exact characters', () => {
    const res = findLiteralMatches('AbAb', 'ab', true);
    assert.deepStrictEqual(res.matches, []);
    const exact = findLiteralMatches('ab Ab ab', 'ab', true);
    assert.deepStrictEqual(exact.matches, [
      { start: 0, end: 2 },
      { start: 6, end: 8 }
    ]);
  });

  await test('punctuation queries skip case folding', () => {
    const text = 'aAbA { "id": 1 }';
    const res = findLiteralMatches(text, '{', false);
    assert.deepStrictEqual(res.matches, [{ start: text.indexOf('{'), end: text.indexOf('{') + 1 }]);
  });

  await test('non-overlapping matches advance past each hit', () => {
    const res = findLiteralMatches('aaaa', 'aa', true);
    assert.deepStrictEqual(res.matches, [
      { start: 0, end: 2 },
      { start: 2, end: 4 }
    ]);
  });

  await test('cap stops the scan and reports that more matches exist', () => {
    const res = findLiteralMatches('aa aa aa', 'aa', true, 2);
    assert.strictEqual(res.capped, true);
    assert.deepStrictEqual(res.matches, [
      { start: 0, end: 2 },
      { start: 3, end: 5 }
    ]);
  });

  await test('case folding still finds text when lowercasing changes length', () => {
    const text = 'İstanbul station';
    assert.notStrictEqual(text.toLowerCase().length, text.length);
    const res = findLiteralMatches(text, 'stan', false);
    assert.ok(res.matches.length >= 1);
    const hit = text.slice(res.matches[0].start, res.matches[0].end);
    assert.strictEqual(hit.toLowerCase(), 'stan');
  });

  await test('newline and regex metacharacters stay literal', () => {
    const text = 'alpha\nbeta .*+?^${}()|[]\\ gamma';
    const query = '.*+?^${}()|[]\\';
    const res = findLiteralMatches(text, query, false);
    assert.strictEqual(res.matches.length, 1);
    assert.strictEqual(text.slice(res.matches[0].start, res.matches[0].end), query);
    const line = findLiteralMatches(text, 'alpha\nbeta', true);
    assert.strictEqual(line.matches.length, 1);
  });

  await test('nearest match and highlight window keep the current hit', () => {
    const matches = [];
    for (let i = 0; i < 50; i++) matches.push({ start: i * 10, end: i * 10 + 2 });
    assert.strictEqual(nearestMatchIndex(matches, 0), 0);
    assert.strictEqual(nearestMatchIndex(matches, 25), 2);
    assert.strictEqual(nearestMatchIndex(matches, 26), 3);
    const all = highlightWindow(matches, 3, 0, 100, 10);
    assert.strictEqual(all.length, 50);
    const win = highlightWindow(matches, 40, 0, 10, 10);
    assert.ok(win.length <= 11);
    assert.ok(win.includes(matches[40]));
    assert.strictEqual(highlightWindow([], 0, 0).length, 0);
  });

  await test('a large body stays within the match cap quickly', () => {
    const text = 'alpha-'.repeat(200000);
    const started = Date.now();
    const res = findLiteralMatches(text, 'ALPHA', false, RESPONSE_FIND_MATCH_CAP);
    const elapsed = Date.now() - started;
    assert.strictEqual(res.matches.length, RESPONSE_FIND_MATCH_CAP);
    assert.strictEqual(res.capped, true);
    assert.ok(elapsed < 1500, 'scan took ' + elapsed + 'ms');
  });

  await test('webview can eval the same functions it inlines', () => {
    const sandbox = { result: null, windowed: null };
    const code = [
      'const RESPONSE_FIND_MATCH_CAP = ' + RESPONSE_FIND_MATCH_CAP + ';',
      'const RESPONSE_FIND_ALL_MAX = ' + RESPONSE_FIND_ALL_MAX + ';',
      'const RESPONSE_FIND_WINDOW = ' + RESPONSE_FIND_WINDOW + ';',
      'const nearestMatchIndex = ' + nearestMatchIndex.toString() + ';',
      'const highlightWindow = ' + highlightWindow.toString() + ';',
      'const findLiteralMatches = ' + findLiteralMatches.toString() + ';',
      'result = findLiteralMatches("Hello HELLO", "hello", false);',
      'windowed = highlightWindow(result.matches, 0, 0);'
    ].join('\n');
    vm.runInNewContext(code, sandbox);
    assert.strictEqual(sandbox.result.matches.length, 2);
    assert.strictEqual(sandbox.windowed.length, 2);
    assert.ok(!findLiteralMatches.toString().includes('exports'));
    assert.ok(!highlightWindow.toString().includes('exports'));
    assert.ok(!code.includes('</script>'));
  });

  await test('response panel html includes the find chrome and still has copy', () => {
    const html = loadRequestPanelHtml();
    assert.ok(html.includes('id="resp-find-input"'));
    assert.ok(html.includes('id="resp-find-prev"'));
    assert.ok(html.includes('id="resp-find-next"'));
    assert.ok(html.includes('id="resp-find-case"'));
    assert.ok(html.includes('id="resp-find-count"'));
    assert.ok(html.includes('::highlight(puffin-find)'));
    assert.ok(html.includes('function findLiteralMatches'));
    assert.ok(html.includes('function highlightWindow'));
    assert.ok(!html.includes('exports.RESPONSE_FIND'));
    assert.ok(html.includes('id="resp-copy"'));
    assert.ok(html.includes('data-rv="pretty"'));
    assert.ok(html.includes('data-rv="raw"'));
    assert.ok(html.includes('data-rv="headers"'));
    assert.ok(html.includes('data-rv="timeline"'));
    assert.ok(html.includes('data-rv="request"'));
    assert.ok(html.includes('id="rv-body"'));
  });
};

function loadRequestPanelHtml() {
  const orig = Module.prototype.require;
  const vscodeStub = {
    workspace: {
      getConfiguration: () => ({ get: () => 'bottom', update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {},
    commands: { executeCommand: async () => {} },
    env: { openExternal: async () => {} },
    Uri: { parse: (value) => value },
    ConfigurationTarget: { Global: 1 }
  };
  Module.prototype.require = function (id) {
    if (id === 'vscode') return vscodeStub;
    return orig.apply(this, arguments);
  };
  try {
    const panelPath = require.resolve('../../out/requestPanel');
    delete require.cache[panelPath];
    const { RequestPanelManager } = require('../../out/requestPanel');
    return RequestPanelManager.prototype.renderHtml.call({}, { cspSource: "'self'" });
  } finally {
    Module.prototype.require = orig;
  }
}
