// Review panel markup. Kept free of the VS Code API so tests can load it.

import { UI_CSS } from '../uiTheme';

export function reviewPanelHtml(cspSource: string, nonce: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${UI_CSS}
body { padding: 16px 18px 28px; }
h2 { font-size: 16px; font-weight: 650; margin: 0 0 4px; }
.banner { border: 1px solid var(--tl-border); border-radius: var(--tl-radius); padding: 10px 12px; margin: 12px 0; background: var(--tl-fill); }
.banner.warn { border-color: var(--vscode-inputValidation-warningBorder, var(--tl-border)); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.case { border: 1px solid var(--tl-border); border-radius: var(--tl-radius); padding: 12px; margin: 12px 0; }
label.field { display: block; margin: 8px 0; }
label.field span { display: block; margin-bottom: 4px; }
textarea { width: 100%; min-height: 72px; }
input[type=text], input[type=password], select { width: 100%; }
.actions { display: flex; gap: 8px; margin-top: 14px; }
pre.curl, pre.result { white-space: pre-wrap; word-break: break-word; background: var(--tl-fill); padding: 8px; border-radius: var(--tl-radius-sm); }
</style>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">
const vscodeApi = acquireVsCodeApi();
let renderedGen = '';
const root = document.getElementById('root');

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  const a = attrs || {};
  Object.keys(a).forEach(function (key) {
    if (key === 'class') node.className = a[key];
    else if (a[key] !== undefined && a[key] !== null) node.setAttribute(key, String(a[key]));
  });
  (children || []).forEach(function (child) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  });
  return node;
}

function field(label, control) {
  return el('label', { class: 'field' }, [el('span', {}, [label]), control]);
}

function updateChrome(state) {
  const runBtn = document.getElementById('runBtn');
  const reason = document.getElementById('runReason');
  const result = document.getElementById('result');
  if (runBtn) runBtn.disabled = !state.runEnabled;
  if (reason) reason.textContent = state.runDisabledReason || '';
  if (result) result.textContent = state.result ? JSON.stringify(state.result, null, 2) : (state.lastBlock ? state.lastBlock.error : '');
}

function render(state) {
  const gen = [state.revision, state.status, state.conflict, state.cases.length, state.inputs.length, (state.conflictingCases || []).length].join(':');
  const active = document.activeElement;
  const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
  if (gen === renderedGen && typing) {
    updateChrome(state);
    return;
  }
  renderedGen = gen;
  root.textContent = '';
  root.append(el('h2', {}, ['Review draft']));
  root.append(el('p', { class: 'muted' }, [
    state.collectionName + ' · rev ' + state.revision + ' · ' + state.status
    + (state.environment ? ' · ' + state.environment.name : ' · no environment')
  ]));
  root.append(el('p', { class: 'muted' }, ['Apply saves the reviewed requests. Run sends that snapshot. Chat is not approval.']));

  if (state.conflict) {
    const banner = el('div', { class: 'banner warn' }, [
      el('strong', {}, ['This collection changed after the draft was staged.']),
      el('p', {}, ['Apply onto the current revision only after you check each request you intend to overwrite. Unchecked requests are left as they are.'])
    ]);
    (state.conflictingCases || []).forEach(function (item) {
      const box = el('input', { type: 'checkbox', 'data-overwrite': item.caseKey });
      banner.append(el('label', { class: 'row' }, [
        box,
        item.caseKey + ': saved ' + item.currentUrl + ' → proposed ' + item.proposedUrl
      ]));
    });
    const rebase = el('button', { id: 'rebaseBtn', class: 'secondary', type: 'button' }, ['Apply onto current revision']);
    rebase.addEventListener('click', function () {
      const keys = Array.from(document.querySelectorAll('[data-overwrite]:checked')).map(function (node) { return node.getAttribute('data-overwrite'); });
      vscodeApi.postMessage({ type: 'apply', rebase: true, overwrite: keys });
    });
    banner.append(rebase);
    root.append(banner);
  }

  if (state.sideEffectNotes && state.sideEffectNotes.length) {
    const notes = el('div', { class: 'banner' }, [el('strong', {}, ['Side effects'])]);
    state.sideEffectNotes.forEach(function (note) { notes.append(el('p', {}, [note])); });
    root.append(notes);
  }

  const inputsTitle = el('h3', {}, ['Inputs']);
  root.append(inputsTitle);
  if (!state.inputs.length) root.append(el('p', { class: 'muted' }, ['No inputs.']));
  state.inputs.forEach(function (input) {
    const control = el('input', {
      type: input.secret ? 'password' : 'text',
      value: input.value || '',
      'data-input': input.key
    });
    control.addEventListener('input', function () {
      vscodeApi.postMessage({ type: 'input', key: input.key, value: control.value });
    });
    const label = (input.required ? 'Required: ' : '') + input.label + (input.unresolved ? ' (needed to run)' : '');
    root.append(field(label, control));
    if (input.description) root.append(el('p', { class: 'muted' }, [input.description]));
  });

  state.cases.forEach(function (item) {
    const box = el('div', { class: 'case' });
    box.append(el('strong', {}, [item.name]));
    if (item.diffFields && item.diffFields.length) {
      box.append(el('p', {}, ['Your edits differ from the latest agent proposal (' + item.diffFields.join(', ') + ').']));
      const take = el('button', { class: 'secondary', type: 'button' }, ['Use agent version']);
      take.addEventListener('click', function () {
        vscodeApi.postMessage({ type: 'take-agent', caseKey: item.caseKey });
      });
      box.append(take);
      if (item.proposal) box.append(el('p', { class: 'muted' }, ['Agent url: ' + item.proposal.url]));
    }
    if (item.savedUrl && item.savedUrl !== item.url) {
      box.append(el('p', { class: 'muted' }, ['Saved request url: ' + item.savedUrl]));
    }
    const name = el('input', { type: 'text', value: item.name, 'data-case': item.caseKey, 'data-field': 'name' });
    const method = el('select', { 'data-case': item.caseKey, 'data-field': 'method' });
    ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'].forEach(function (m) {
      const opt = el('option', { value: m }, [m]);
      if (m === item.method) opt.setAttribute('selected', 'selected');
      method.append(opt);
    });
    const url = el('input', { type: 'text', value: item.url, 'data-case': item.caseKey, 'data-field': 'url' });
    const headers = el('textarea', { 'data-case': item.caseKey, 'data-field': 'headersText' }, [item.headersText || '']);
    const query = el('textarea', { 'data-case': item.caseKey, 'data-field': 'queryText' }, [item.queryText || '']);
    const bodyMode = el('select', { 'data-case': item.caseKey, 'data-field': 'bodyMode' });
    ['none', 'json', 'text', 'xml', 'form', 'graphql', 'multipart'].forEach(function (m) {
      const opt = el('option', { value: m }, [m]);
      if (m === item.bodyMode) opt.setAttribute('selected', 'selected');
      bodyMode.append(opt);
    });
    const body = el('textarea', { 'data-case': item.caseKey, 'data-field': 'bodyText' }, [item.bodyText || '']);
    const auth = el('select', { 'data-case': item.caseKey, 'data-field': 'authRef' });
    (state.authChoices || []).forEach(function (choice) {
      const opt = el('option', { value: choice.ref }, [choice.label]);
      if (choice.ref === item.authRef) opt.setAttribute('selected', 'selected');
      auth.append(opt);
    });
    const expected = el('input', { type: 'text', value: item.expectedStatus || '', 'data-case': item.caseKey, 'data-field': 'expectedStatus' });
    const checks = el('textarea', {
      'data-case': item.caseKey,
      'data-field': 'checksText',
      placeholder: 'exists /id\\ntype /name string\\nequals /n 1'
    }, [item.checksText || '']);
    [name, method, url, headers, query, bodyMode, body, auth, expected, checks].forEach(function (control) {
      control.addEventListener('change', function () { postCase(item.caseKey); });
      control.addEventListener('input', function () { postCase(item.caseKey); });
    });
    box.append(field('Name', name));
    box.append(field('Method', method));
    box.append(field('URL', url));
    box.append(field('Headers', headers));
    box.append(field('Query', query));
    box.append(field('Body type', bodyMode));
    box.append(field('Body', body));
    box.append(field('Auth reference', auth));
    box.append(field('Expected status', expected));
    box.append(field('Checks', checks));
    if (item.notes) box.append(el('p', {}, [item.notes]));
    const curl = (state.curls || []).find(function (c) { return c.caseKey === item.caseKey; });
    if (curl) {
      box.append(el('pre', { class: 'curl' }, [curl.command]));
      (curl.warnings || []).forEach(function (warning) { box.append(el('p', { class: 'muted' }, [warning])); });
      const copy = el('button', { class: 'secondary', type: 'button' }, ['Copy cURL']);
      copy.addEventListener('click', function () {
        vscodeApi.postMessage({ type: 'copy-curl', caseKey: item.caseKey });
      });
      box.append(copy);
    }
    root.append(box);
  });

  const actions = el('div', { class: 'actions' });
  const applyBtn = el('button', { id: 'applyBtn', type: 'button' }, ['Apply']);
  applyBtn.disabled = !!state.conflict;
  applyBtn.addEventListener('click', function () { vscodeApi.postMessage({ type: 'apply', rebase: false }); });
  const runBtn = el('button', { id: 'runBtn', type: 'button' }, ['Run']);
  runBtn.disabled = !state.runEnabled;
  runBtn.addEventListener('click', function () { vscodeApi.postMessage({ type: 'run' }); });
  const reviewBtn = el('button', { class: 'secondary', type: 'button' }, ['Review again']);
  reviewBtn.addEventListener('click', function () { vscodeApi.postMessage({ type: 'acknowledge' }); });
  const cancelBtn = el('button', { class: 'secondary', type: 'button' }, ['Cancel']);
  cancelBtn.addEventListener('click', function () { vscodeApi.postMessage({ type: 'cancel' }); });
  actions.append(applyBtn, runBtn, reviewBtn, cancelBtn);
  root.append(actions);
  root.append(el('p', { id: 'runReason', class: 'muted' }, [state.runDisabledReason || '']));
  root.append(el('pre', { id: 'result', class: 'result' }, [
    state.result ? JSON.stringify(state.result, null, 2) : (state.lastBlock ? state.lastBlock.error : '')
  ]));
}

function postCase(caseKey) {
  const read = function (field) {
    const node = document.querySelector('[data-case="' + caseKey + '"][data-field="' + field + '"]');
    return node ? node.value : undefined;
  };
  vscodeApi.postMessage({
    type: 'case',
    caseKey: caseKey,
    patch: {
      name: read('name'),
      method: read('method'),
      url: read('url'),
      headersText: read('headersText'),
      queryText: read('queryText'),
      bodyMode: read('bodyMode'),
      bodyText: read('bodyText'),
      authRef: read('authRef'),
      expectedStatus: read('expectedStatus'),
      checksText: read('checksText')
    }
  });
}

window.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'state') render(event.data.state);
});
vscodeApi.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

