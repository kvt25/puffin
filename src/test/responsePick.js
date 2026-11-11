// Response viewer: click copies, {x} / context menu opens Save as variable,
// and the Variables editor renders the saved row.
const assert = require('assert');
const vm = require('vm');
const Module = require('module');

module.exports = async function responsePickTests(test) {
  console.log('\n== response value click ==');

  await test('clicking a value copies it and leaves the save modal closed', async () => {
    const page = bootRequestPanel();
    const body = renderSample(page);
    assert.ok(body.includes('data-copy="eyJhbGci.payload"'), body.slice(0, 500));
    assert.ok(body.includes('data-copy="a&quot;b"'), 'quoted value must stay inside the attribute');
    assert.ok(body.includes('class="j-save"'));
    assert.ok(body.includes('data-source="json"'));
    assert.ok(body.includes('data-path="token"'));
    assert.ok(!body.includes('{x}'), 'the {x} label is CSS, not part of the copied JSON text');
    const headers = page.$('rv-headers').innerHTML;
    assert.ok(headers.includes('data-copy="req-9"'), headers.slice(0, 400));
    assert.ok(headers.includes('data-source="header"'));

    page.$('extract-prompt').classList.add('hidden');
    page.$('copy-toast').classList.add('hidden');
    page.$('pick-menu').classList.add('hidden');
    const pick = page.makeEl('token');
    pick.classList.add('j-pick');
    pick.dataset.copy = 'eyJhbGci.payload';
    pick.dataset.source = 'json';
    pick.dataset.path = 'token';
    pick.dataset.name = 'token';
    pick.textContent = '"eyJhbGci.payload"';
    const text = page.makeEl('text');
    text.parentElement = pick;

    page.fire(page.$('resp-area'), 'click', page.event(text));
    await page.flush();

    assert.deepStrictEqual(page.clipboard, ['eyJhbGci.payload']);
    assert.ok(page.$('extract-prompt').classList.contains('hidden'), 'click opened the save modal');
    assert.ok(!page.$('copy-toast').classList.contains('hidden'));
    assert.ok(!page.messages.some(m => m.type === 'save-picked-var'));
  });

  await test('the {x} button and the context menu open the modal, and Save writes the value', async () => {
    const page = bootRequestPanel();
    renderSample(page);
    page.$('extract-prompt').classList.add('hidden');
    page.$('pick-menu').classList.add('hidden');
    const pick = page.makeEl('token');
    pick.classList.add('j-pick');
    pick.dataset.copy = 'eyJhbGci.payload';
    pick.dataset.source = 'json';
    pick.dataset.path = 'token';
    pick.dataset.name = 'token';
    const button = page.makeEl('save');
    button.classList.add('j-save');
    button.parentElement = pick;

    page.fire(page.$('resp-area'), 'click', page.event(button));
    await page.flush();
    assert.ok(!page.$('extract-prompt').classList.contains('hidden'));
    assert.strictEqual(page.$('extract-title').textContent, 'Save as variable');
    assert.strictEqual(page.$('extract-name').value, 'token');
    assert.strictEqual(page.$('extract-path').value, 'token');
    assert.strictEqual(page.$('extract-scope').value, 'environment');

    page.fire(page.$('extract-ok'), 'click', page.event(page.$('extract-ok')));
    await page.flush();
    const picked = page.messages.filter(m => m.type === 'save-picked-var').map(plain);
    assert.strictEqual(picked.length, 1);
    assert.deepStrictEqual(picked[0], {
      type: 'save-picked-var', name: 'token', scope: 'environment', value: 'eyJhbGci.payload'
    });
    const saved = page.messages.filter(m => m.type === 'save').map(plain);
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].request.extracts.length, 1);
    assert.strictEqual(saved[0].request.extracts[0].path, 'token');
    assert.strictEqual(saved[0].request.extracts[0].source, 'json');
    assert.strictEqual(saved[0].request.extracts[0].scope, 'environment');
    assert.strictEqual(saved[0].request.extracts[0].name, 'token');
    assert.ok(page.$('extract-prompt').classList.contains('hidden'));

    page.$('extract-prompt').classList.add('hidden');
    page.fire(page.$('resp-area'), 'contextmenu', page.event(pick, { clientX: 40, clientY: 50 }));
    assert.ok(!page.$('pick-menu').classList.contains('hidden'));
    page.fire(page.$('pick-menu-save'), 'click', page.event(page.$('pick-menu-save')));
    await page.flush();
    assert.ok(!page.$('extract-prompt').classList.contains('hidden'));
    page.$('extract-scope').value = 'collection';
    page.fire(page.$('extract-ok'), 'click', page.event(page.$('extract-ok')));
    await page.flush();
    const allPicked = page.messages.filter(m => m.type === 'save-picked-var').map(plain);
    assert.deepStrictEqual(allPicked.map(m => m.scope), ['environment', 'collection']);
    assert.strictEqual(allPicked[1].value, 'eyJhbGci.payload');
  });

  await test('Enter on a value copies, and the menu Copy item copies', async () => {
    const page = bootRequestPanel();
    const pick = page.makeEl('id');
    pick.classList.add('j-pick');
    pick.dataset.copy = '7';
    pick.dataset.source = 'json';
    pick.dataset.path = 'user.id';
    pick.dataset.name = 'id';
    page.fire(page.$('resp-area'), 'keydown', page.event(pick, { key: 'Enter' }));
    await page.flush();
    assert.deepStrictEqual(page.clipboard, ['7']);
    assert.ok(page.$('extract-prompt').classList.contains('hidden'));

    page.clipboard.length = 0;
    page.fire(page.$('resp-area'), 'contextmenu', page.event(pick, { clientX: 12, clientY: 18 }));
    page.fire(page.$('pick-menu-copy'), 'click', page.event(page.$('pick-menu-copy')));
    await page.flush();
    assert.deepStrictEqual(page.clipboard, ['7']);
    assert.ok(page.$('pick-menu').classList.contains('hidden'));
  });

  await test('the Variables editor shows a saved environment value and a secret token row', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { Store } = require('../../out/store');
    const { SingleFileAdapter } = require('../../out/storage');
    const { variablePanelRows } = require('../../out/envVars');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puffin-var-view-'));
    const file = path.join(dir, 'puffin-data.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1, activeEnvironmentId: null, history: [], environments: [], collections: []
    }));
    const store = new Store(new SingleFileAdapter(() => file));
    await store.load();
    await store.savePickedVariable({ name: 'userId', value: '7', scope: 'environment' });
    await store.savePickedVariable({ name: 'token', value: 'eyJhbGci.payload', scope: 'environment' });
    const env = store.environments[0];
    const rows = variablePanelRows(env);
    const page = bootEnvironmentPanel();
    page.dispatch({
      type: 'env',
      env: { name: env.name, auth: { type: 'none' }, rows }
    });
    const rendered = page.$('rows').children.map(tr => ({
      key: tr.querySelector('.k') && tr.querySelector('.k').value,
      value: tr.querySelector('.v') && tr.querySelector('.v').value,
      secret: tr.dataset.isSecret === '1'
    }));
    const user = rendered.find(row => row.key === 'userId');
    const token = rendered.find(row => row.key === 'token');
    assert.ok(user, JSON.stringify(rendered));
    assert.strictEqual(user.value, '7');
    assert.strictEqual(user.secret, false);
    assert.ok(token, JSON.stringify(rendered));
    assert.strictEqual(token.secret, true);
    assert.strictEqual(token.value, '');
    assert.ok(page.html.includes('<h3>Variables</h3>'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
};

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function renderSample(page) {
  page.dispatch({
    type: 'response',
    payload: {
      request: { method: 'POST', url: 'http://127.0.0.1/login', headers: {} },
      response: {
        status: 200,
        statusText: 'OK',
        timeMs: 12,
        sizeBytes: 40,
        headers: { 'X-Request-Id': 'req-9' },
        bodyText: JSON.stringify({ token: 'eyJhbGci.payload', note: 'a"b', user: { id: 7 } })
      },
      timeline: [],
      tests: []
    }
  });
  return page.$('rv-body').innerHTML;
}

function bootRequestPanel() {
  const html = loadRequestPanelHtml();
  assert.ok(html.includes('id="copy-toast"'));
  assert.ok(html.includes('id="pick-menu-save"'));
  assert.ok(html.includes('id="extract-prompt"'));
  assert.ok(html.includes('button.j-save::before { content: "{x}"; }'));
  const page = boot(html);
  page.$('extract-prompt').classList.add('hidden');
  page.$('copy-toast').classList.add('hidden');
  page.$('pick-menu').classList.add('hidden');
  for (const id of ['qp-table', 'h-table', 'form-table', 'mp-table', 'assert-table', 'grpc-meta-table']) {
    page.$(id).tagName = 'TBODY';
  }
  return page;
}

function bootEnvironmentPanel() {
  const html = loadEnvironmentPanelHtml();
  return boot(html);
}

function loadRequestPanelHtml() {
  return withVscode(() => {
    const panelPath = require.resolve('../../out/requestPanel');
    delete require.cache[panelPath];
    const { RequestPanelManager } = require('../../out/requestPanel');
    return RequestPanelManager.prototype.renderHtml.call(
      { ctx: { workspaceState: { get: () => undefined } }, snippetPrefs() { return { lang: 'curl', keepPlaceholders: false }; } },
      { cspSource: "'self'" }
    );
  });
}

function loadEnvironmentPanelHtml() {
  return withVscode(() => {
    const panelPath = require.resolve('../../out/envPanel');
    delete require.cache[panelPath];
    const { environmentPanelHtml } = require('../../out/envPanel');
    return environmentPanelHtml();
  });
}

function withVscode(fn) {
  const orig = Module.prototype.require;
  const vscodeStub = {
    workspace: {
      getConfiguration: () => ({ get: () => 'bottom', update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {},
    commands: { executeCommand: async () => {} },
    env: { clipboard: { writeText: async () => {} } },
    Uri: { parse: (value) => value },
    ConfigurationTarget: { Global: 1 }
  };
  Module.prototype.require = function (id) {
    if (id === 'vscode') return vscodeStub;
    return orig.apply(this, arguments);
  };
  try {
    return fn();
  } finally {
    Module.prototype.require = orig;
  }
}

function boot(html) {
  const start = html.indexOf('<script');
  const open = html.indexOf('>', start);
  const close = html.lastIndexOf('</script>');
  const code = html.slice(open + 1, close);
  const page = createPage(html);
  const sandbox = page.sandbox;
  try {
    vm.runInNewContext(code, sandbox, { filename: 'webview.js' });
  } catch (err) {
    err.message = 'webview boot failed: ' + err.message;
    throw err;
  }
  return page;
}

function createPage(html) {
  const elements = new Map();
  const messages = [];
  const clipboard = [];
  let activeElement = null;

  function matchSel(node, sel) {
    if (!node || node.nodeType !== 1 || !sel) return false;
    const part = String(sel).trim();
    if (!part) return false;
    if (part.includes(',')) return part.split(',').some(item => matchSel(node, item));
    if (part.startsWith('.')) return node.classList.contains(part.slice(1));
    if (part.startsWith('#')) return node.id === part.slice(1);
    const tag = part.split(/[#.\s\[]/)[0];
    return !!tag && node.tagName === tag.toUpperCase();
  }

  function walk(node, visit) {
    for (const child of node.children || []) {
      visit(child);
      walk(child, visit);
    }
  }

  function makeEl(id) {
    const listeners = {};
    const classes = new Set();
    const children = [];
    const el = {
      id: id || '',
      tagName: 'DIV',
      nodeType: 1,
      style: {},
      dataset: {},
      value: '',
      textContent: '',
      _html: '',
      className: '',
      checked: true,
      disabled: false,
      title: '',
      placeholder: '',
      type: 'text',
      offsetWidth: 140,
      offsetHeight: 28,
      scrollLeft: 0,
      scrollTop: 0,
      selectionStart: 0,
      selectionEnd: 0,
      parentElement: null,
      parentNode: null,
      children,
      childNodes: children,
      listeners
    };
    el.classList = {
      add(...names) { for (const name of names) if (name) classes.add(name); },
      remove(...names) { for (const name of names) classes.delete(name); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains(name) { return classes.has(name); }
    };
    el.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
    el.removeEventListener = () => {};
    el.setAttribute = (key, value) => { el[key] = value; };
    el.getAttribute = (key) => (el[key] == null ? null : String(el[key]));
    el.removeAttribute = (key) => { delete el[key]; };
    el.appendChild = (child) => {
      children.push(child);
      child.parentElement = el;
      child.parentNode = el;
      return child;
    };
    el.removeChild = (child) => {
      const at = children.indexOf(child);
      if (at >= 0) children.splice(at, 1);
      return child;
    };
    el.remove = () => { if (el.parentElement) el.parentElement.removeChild(el); };
    el.focus = () => { activeElement = el; };
    el.blur = () => { if (activeElement === el) activeElement = null; };
    el.select = () => { el.selectionStart = 0; el.selectionEnd = String(el.value || '').length; };
    el.setSelectionRange = () => {};
    el.click = () => {};
    el.closest = (sel) => {
      let cur = el;
      while (cur) {
        if (matchSel(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el.contains = (node) => {
      if (node === el) return true;
      return (el.children || []).some(child => child === node || (child.contains && child.contains(node)));
    };
    el.getBoundingClientRect = () => ({ top: 30, left: 16, right: 220, bottom: 54, width: 204, height: 24, x: 16, y: 30 });
    el.querySelectorAll = (sel) => {
      const out = [];
      walk(el, node => { if (matchSel(node, sel)) out.push(node); });
      return out;
    };
    el.querySelector = (sel) => el.querySelectorAll(sel)[0] || null;
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html; },
      set(html) {
        el._html = html == null ? '' : String(html);
        children.length = 0;
        const re = /<(input|button|tr|option|div|span)\b([^>]*)>/gi;
        let match;
        while ((match = re.exec(el._html))) {
          const child = makeEl('');
          child.tagName = match[1].toUpperCase();
          const cls = /class="([^"]*)"/.exec(match[2]);
          if (cls) cls[1].split(/\s+/).forEach(name => { if (name) child.classList.add(name); });
          const type = /type="([^"]*)"/.exec(match[2]);
          if (type) child.type = type[1];
          const idMatch = /id="([^"]*)"/.exec(match[2]);
          if (idMatch) child.id = idMatch[1];
          child.parentElement = el;
          child.parentNode = el;
          children.push(child);
        }
      }
    });
    return el;
  }

  function byId(id) {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  }

  const document = {
    getElementById: byId,
    createElement: (tag) => {
      const el = makeEl('');
      el.tagName = String(tag || 'div').toUpperCase();
      return el;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { (document.listeners[type] = document.listeners[type] || []).push(fn); },
    removeEventListener: () => {},
    listeners: {},
    execCommand: () => true,
    body: makeEl('body'),
    documentElement: makeEl('html'),
    activeElement: null
  };
  Object.defineProperty(document, 'activeElement', {
    get() { return activeElement; },
    set(value) { activeElement = value; }
  });

  const windowListeners = {};
  const sandbox = {
    document,
    navigator: {
      clipboard: {
        writeText: async (text) => { clipboard.push(String(text)); }
      }
    },
    acquireVsCodeApi: () => ({
      postMessage: (msg) => { messages.push(msg); },
      getState: () => ({}),
      setState: () => {}
    }),
    addEventListener: (type, fn) => { (windowListeners[type] = windowListeners[type] || []).push(fn); },
    removeEventListener: () => {},
    getSelection: () => ({
      isCollapsed: true,
      rangeCount: 0,
      removeAllRanges() {},
      addRange() {}
    }),
    setTimeout: (fn) => { if (typeof fn === 'function') sandbox._timers.push(fn); return sandbox._timers.length; },
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    getComputedStyle: () => ({}),
    CSS: { highlights: undefined },
    Highlight: function Highlight() {},
    NodeFilter: { SHOW_TEXT: 4 },
    console,
    _timers: []
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  function fire(el, type, event) {
    const list = (el && el.listeners && el.listeners[type]) || [];
    for (const fn of list) fn(event);
  }

  function event(target, extra) {
    return Object.assign({
      target,
      preventDefault() {},
      stopPropagation() {},
      clientX: 20,
      clientY: 24,
      button: 0,
      key: '',
      shiftKey: false
    }, extra || {});
  }

  return {
    sandbox,
    html,
    messages,
    clipboard,
    makeEl,
    $: byId,
    fire,
    event,
    dispatch(data) {
      const list = windowListeners.message || [];
      for (const fn of list) fn({ data });
    },
    async flush() {
      const pending = sandbox.Promise ? sandbox.Promise.resolve() : Promise.resolve();
      await pending;
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}
