import * as vscode from 'vscode';
import { TLEnvironment, SecretEntry, genId } from './models';
import { EnvironmentVariableDraft, variableKeys } from './envVars';
import { UI_CSS } from './uiTheme';

export interface EnvPanelCallbacks {
  onSave(envId: string, drafts: EnvironmentVariableDraft[], secrets: SecretEntry[], loadedKeys: string[]): Promise<void>;
  secretGet(id: string): Promise<string | undefined>;
  secretSet(key: string, value: string): Promise<string>; // returns ref id
  secretDelete(refId: string): Promise<void>;
}

interface EnvSet {
  panel: vscode.WebviewPanel;
  env: TLEnvironment;
  /** Keys this editor was showing. Saves only delete from this set. */
  loadedKeys: string[];
  saving?: boolean;
}

export class EnvironmentPanelManager {
  private panels = new Map<string, EnvSet>();

  constructor(private ctx: vscode.ExtensionContext) {}

  async show(env: TLEnvironment, callbacks: EnvPanelCallbacks): Promise<void> {
    let set = this.panels.get(env.id);
    if (set) {
      set.env = env;
      set.panel.reveal();
      await postEnv(set);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'puffin.environment', `Env: ${env.name}`, vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    set = { panel, env, loadedKeys: variableKeys(env) };
    this.panels.set(env.id, set);
    panel.webview.html = html();

    panel.onDidDispose(() => this.panels.delete(env.id), null, this.ctx.subscriptions);
    panel.webview.onDidReceiveMessage(async (m: any) => {
      const cur = this.panels.get(env.id);
      if (!cur) return;
      if (m?.type === 'ready') { await postEnv(cur); return; }

      if (m?.type === 'save') {
        if (!m.hydrated || cur.saving) return;
        cur.saving = true;
        const drafts: EnvironmentVariableDraft[] = [];
        const secrets: SecretEntry[] = [];
        const loadedKeys = cur.loadedKeys.slice();
        for (const row of m.rows || []) {
          if (!row || typeof row.key !== 'string') continue;
          const key = row.key.trim();
          const originalKey = typeof row.originalKey === 'string' ? row.originalKey : '';
          if (!key) continue;
          if (row.isSecret) {
            const existing = findSecret(cur.env, key, originalKey);
            if (row.value) {
              const refId = existing?.id || genId();
              await callbacks.secretSet(refId, String(row.value));
              secrets.push({ id: refId, key });
            } else if (existing) {
              secrets.push({ id: existing.id, key });
            } else {
              secrets.push({ id: genId(), key });
            }
            drafts.push({ originalKey, key, value: '', enabled: row.enabled !== false, isSecret: true });
            continue;
          }
          drafts.push({
            originalKey, key, value: String(row.value ?? ''),
            enabled: row.enabled !== false, isSecret: false
          });
        }
        try {
          await callbacks.onSave(cur.env.id, drafts, secrets, loadedKeys);
          cur.panel.title = `Env: ${cur.env.name}`;
          for (const open of this.panels.values()) await postEnv(open);
          await cur.panel.webview.postMessage({ type: 'saved' });
        } finally {
          cur.saving = false;
          await cur.panel.webview.postMessage({ type: 'save-idle' });
        }
        return;
      }

      if (m?.type === 'reveal-secret') {
        const entry = cur.env.secretVariables?.find(s => s.id === m.refId);
        const val = entry ? await callbacks.secretGet(entry.id) : undefined;
        await cur.panel.webview.postMessage({
          type: 'secret-revealed', key: m.key,
          value: val !== undefined ? val : '(no value stored)'
        });
      }
    }, null, this.ctx.subscriptions);
  }
}

function findSecret(env: TLEnvironment, key: string, originalKey: string): SecretEntry | undefined {
  const list = env.secretVariables || [];
  return list.find(s => s.key === key) || (originalKey ? list.find(s => s.key === originalKey) : undefined);
}

async function postEnv(set: EnvSet): Promise<void> {
  const e = set.env;
  set.loadedKeys = variableKeys(e);
  await set.panel.webview.postMessage({
    type: 'env',
    env: {
      name: e.name,
      rows: [
        ...(e.variables || []).filter(v => !v.isSecret).map(v => ({
          key: v.key, value: v.value, enabled: v.enabled !== false, isSecret: false, refId: ''
        })),
        ...(e.secretVariables || []).map(s => {
          const variable = (e.variables || []).find(v => v.key === s.key);
          return {
            key: s.key, value: '', enabled: variable ? variable.enabled !== false : true,
            isSecret: true, refId: s.id
          };
        })
      ]
    }
  });
}

function esc(s: string): string { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function html(): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
${UI_CSS}
  body { padding: 20px 22px; max-width: 720px; }
  input[type=text], input[type=password] { width:100%; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  table { width:100%; border-collapse:collapse; }
  td { padding:4px 4px; vertical-align:middle; }
  .c1 { width:28px; } .ck { width:30%; } .cv { width:45%; } .cs { width:110px;} .cd { width:30px;}
  h3 { font-size:15px; font-weight:550; letter-spacing:-0.02em; margin: 0 0 14px; opacity:.85; }
  .del { padding: 4px 8px; opacity:.45; }
  .del:hover { opacity:1; background: var(--tl-fill); }
  p.muted { margin-top: 12px; line-height: 1.45; }
</style>
</head>
<body>
<h3>Variables</h3>
<table><tbody id="rows"></tbody></table>
<div style="margin-top:12px" class="row">
  <button id="add-var" class="secondary">Add variable</button>
  <button id="add-secret" class="secondary">Add secret</button>
</div>
<p class="muted">Secrets stay in VS Code encrypted storage — never written to the data file. Leave a secret value empty to keep the stored one.</p>
<div class="row" style="margin-top:18px"><button id="save">Save</button></div>

<script>
  const vscode = acquireVsCodeApi();
  const rowsEl = document.getElementById('rows');
  let hydrated = false;
  let saving = false;
  function addRow(r) {
    r = r || { key:'', value:'', enabled:true, isSecret:false, refId:'' };
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td class="c1"><input type="checkbox" class="on"' + (r.enabled !== false ? ' checked':'') + '></td>' +
      '<td class="ck"><input type="text" class="k" placeholder="key"></td>' +
      '<td class="cv">' + (r.isSecret ? '<input type="password" class="v" placeholder="(stored — leave blank to keep)">' : '<input type="text" class="v" placeholder="value">') + '</td>' +
      '<td class="cs">' + (r.isSecret ? '<button class="secondary reveal">Reveal once</button>' : '') + '</td>' +
      '<td class="cd"><button class="del">✕</button></td>';
    tr.dataset.refId = r.refId || '';
    tr.dataset.isSecret = r.isSecret ? '1' : '';
    tr.dataset.originalKey = r.originalKey != null ? r.originalKey : (r.key || '');
    tr.querySelector('.k').value = r.key || '';
    if (!r.isSecret) tr.querySelector('.v').value = r.value || '';
    tr.querySelector('.del').onclick = () => tr.remove();
    const rb = tr.querySelector('.reveal');
    if (rb) rb.onclick = () => vscode.postMessage({ type:'reveal-secret', refId: tr.dataset.refId, key: tr.querySelector('.k').value });
    rowsEl.appendChild(tr);
  }
  document.getElementById('add-var').onclick = () => addRow();
  document.getElementById('add-secret').onclick = () => addRow({ isSecret: true });
  document.getElementById('save').onclick = () => {
    if (saving || !hydrated) return;
    saving = true;
    const rows = Array.from(rowsEl.querySelectorAll('tr')).map(tr => ({
      key: tr.querySelector('.k').value.trim(),
      originalKey: tr.dataset.originalKey || '',
      value: tr.querySelector('.v').value,
      enabled: tr.querySelector('.on').checked,
      isSecret: !!tr.dataset.isSecret,
      refId: tr.dataset.refId
    }));
    vscode.postMessage({ type:'save', rows, hydrated });
  };
  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'env') {
      hydrated = false;
      rowsEl.innerHTML='';
      for (const r of m.env.rows) addRow(r);
      hydrated = true;
    }
    else if (m.type === 'secret-revealed') {
      for (const tr of rowsEl.querySelectorAll('tr')) {
        if (tr.querySelector('.k').value === m.key) {
          const inp = tr.querySelector('.v');
          inp.type = 'text'; inp.readOnly = true; inp.value = m.value;
          setTimeout(() => { inp.type='password'; inp.readOnly=false; inp.value=''; }, 4000);
        }
      }
      alert('Value shown in the field for 4 seconds.');
      setTimeout(()=>{},0);
    }
    else if (m.type === 'save') {}
    else if (m.type === 'save-idle') { saving = false; }
    else if (m.type === 'saved') {
      saving = false;
      const b=document.getElementById('save');
      b.textContent='Saved ✓';
      setTimeout(()=>b.textContent='Save',1200);
    }
  });
  vscode.postMessage({ type:'ready' });
</script>
</body>
</html>`;
}
