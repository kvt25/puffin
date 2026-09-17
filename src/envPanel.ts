import * as vscode from 'vscode';
import { TLEnvironment, EnvironmentKV, SecretEntry, genId, now } from './models';

export interface EnvPanelCallbacks {
  onSave(env: TLEnvironment): Promise<void>;
  secretGet(id: string): Promise<string | undefined>;
  secretSet(key: string, value: string): Promise<string>; // returns ref id
  secretDelete(refId: string): Promise<void>;
}

interface EnvSet { panel: vscode.WebviewPanel; env: TLEnvironment; }

export class EnvironmentPanelManager {
  private panels = new Map<string, EnvSet>();

  constructor(private ctx: vscode.ExtensionContext) {}

  async show(env: TLEnvironment, callbacks: EnvPanelCallbacks): Promise<void> {
    let set = this.panels.get(env.id);
    if (set) { set.panel.reveal(); await post(set.panel, env); return; }

    const panel = vscode.window.createWebviewPanel(
      'thunderPro.environment', `Env: ${env.name}`, vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    set = { panel, env };
    this.panels.set(env.id, set);
    panel.webview.html = html();

    panel.onDidDispose(() => this.panels.delete(env.id), null, this.ctx.subscriptions);
    panel.webview.onDidReceiveMessage(async (m: any) => {
      const cur = this.panels.get(env.id);
      if (!cur) return;
      if (m?.type === 'ready') { await post(cur.panel, cur.env); return; }

      if (m?.type === 'save') {
        const vars: EnvironmentKV[] = [];
        const secrets: SecretEntry[] = [];
        for (const row of m.rows || []) {
          if (!row || typeof row.key !== 'string' || !row.key.trim()) continue;
          if (row.isSecret) {
            // only re-store when the user typed a new value; empty means keep existing
            if (row.value) {
              const refId = cur.env.secretVariables?.find(s => s.key === row.key)?.id;
              if (refId) {
                await callbacks.secretSet(refId, String(row.value));
                secrets.push({ id: refId, key: row.key });
              } else {
                const newId = await callbacks.secretSet(genId(), String(row.value));
                secrets.push({ id: newId, key: row.key });
              }
            } else {
              const existing = cur.env.secretVariables?.find(s => s.key === row.key);
              if (existing) secrets.push(existing);
            }
            vars.push({ key: row.key, value: '', enabled: row.enabled !== false, isSecret: true });
            continue;
          }
          vars.push({ key: row.key, value: String(row.value ?? ''), enabled: row.enabled !== false });
        }
        cur.env.variables = vars;
        cur.env.secretVariables = secrets;
        await callbacks.onSave({ ...cur.env, updatedAt: now() });
        cur.panel.title = `Env: ${cur.env.name}`;
        await cur.panel.webview.postMessage({ type: 'saved' });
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

    async function post(p: vscode.WebviewPanel, e: TLEnvironment) {
      await p.webview.postMessage({
        type: 'env',
        env: {
          name: e.name,
          rows: [
            ...e.variables.filter(v => !v.isSecret).map(v => ({
              key: v.key, value: v.value, enabled: v.enabled !== false, isSecret: false, refId: ''
            })),
            ...(e.secretVariables || []).map(s => ({ key: s.key, value: '', enabled: true, isSecret: true, refId: s.id }))
          ]
        }
      });
    }
  }
}

function esc(s: string): string { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function html(): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 12px; font-size: 13px; margin: 0;}
  input[type=text], input[type=password] { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-panel-border,rgba(128,128,128,.3)); border-radius:3px; padding:5px 7px; font-size:13px; width:100%; }
  button { background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:none; padding:5px 12px; cursor:pointer; border-radius:3px; font-size:13px;}
  button.secondary { background:var(--vscode-button-secondaryBackground); color:var(--vscode-button-secondaryForeground);}
  table { width:100%; border-collapse:collapse; }
  td { padding:2px 4px; vertical-align:middle; }
  .c1 { width:28px; } .ck { width:30%; } .cv { width:45%; } .cs { width:110px;} .cd { width:30px;}
  h3 { text-transform:uppercase; opacity:.7; font-size:12px; letter-spacing:.05em; }
  .muted{opacity:.6;font-size:12px}
  .hidden{display:none!important}
</style>
</head>
<body>
<h3>Variables</h3>
<table><tbody id="rows"></tbody></table>
<div style="margin-top:8px" class="row">
  <button id="add-var">Add variable</button>
  <button id="add-secret" class="secondary">Add secret</button>
</div>
<p class="muted">Secrets are stored in VS Code's encrypted storage — never written to the data file. Leave a secret's value empty to keep the stored one.</p>
<div class="row" style="margin-top:14px"><button id="save">Save Environment</button></div>

<script>
  const vscode = acquireVsCodeApi();
  const rowsEl = document.getElementById('rows');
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
    const rows = Array.from(rowsEl.querySelectorAll('tr')).map(tr => ({
      key: tr.querySelector('.k').value.trim(),
      value: tr.querySelector('.v').value,
      enabled: tr.querySelector('.on').checked,
      isSecret: !!tr.dataset.isSecret,
      refId: tr.dataset.refId
    }));
    vscode.postMessage({ type:'save', rows });
  };
  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'env') { rowsEl.innerHTML=''; for (const r of m.env.rows) addRow(r); }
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
    else if (m.type === 'saved') { const b=document.getElementById('save'); b.textContent='Saved ✓'; setTimeout(()=>b.textContent='Save Environment',1200); }
  });
  vscode.postMessage({ type:'ready' });
</script>
</body>
</html>`;
}
