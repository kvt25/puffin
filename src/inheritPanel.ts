// Editor for auth, headers, and variables inherited by requests in a collection or folder.

import * as vscode from 'vscode';
import { AuthConfig, KV, TLCollection, TLFolder } from './models';
import { UI_CSS } from './uiTheme';

export interface InheritedTarget {
  id: string;
  title: string;
  auth?: AuthConfig;
  headers?: KV[];
  variables?: KV[];
}

export async function editInheritedSettings(
  target: InheritedTarget,
  onSave: (patch: { auth?: AuthConfig | null; headers: KV[]; variables: KV[] }) => Promise<void>
): Promise<void> {
  const panel = vscode.window.createWebviewPanel(
    'puffin.inherit',
    `Inherit · ${target.title}`,
    vscode.ViewColumn.One,
    { enableScripts: true }
  );
  const auth = target.auth || { type: 'none' };
  panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><style>
${UI_CSS}
body { padding: 16px 18px; }
label { display:block; margin-top:10px; font-size:12px; opacity:.75; }
textarea, input, select { width:100%; box-sizing:border-box; }
textarea { min-height: 90px; font-family: var(--vscode-editor-font-family, monospace); }
</style></head><body>
<h2>${escapeHtml(target.title)}</h2>
<p class="muted">Requests set to Inherit use the nearest folder, then this collection or folder, then the environment. Headers and variables merge outward-in; the request and the active environment win.</p>
<label>Auth</label>
<select id="auth">
  <option value="none">No Auth</option>
  <option value="bearer">Bearer</option>
  <option value="basic">Basic</option>
</select>
<label>Bearer token or basic user:password</label>
<input id="auth-value" value="${escapeAttr(authValue(auth))}">
<label>Headers (Key: Value)</label>
<textarea id="headers">${escapeHtml(kvText(target.headers))}</textarea>
<label>Variables (Key: Value)</label>
<textarea id="variables">${escapeHtml(kvText(target.variables))}</textarea>
<p><button id="save">Save</button></p>
<script>
  const vscode = acquireVsCodeApi();
  document.getElementById('auth').value = ${JSON.stringify(auth.type === 'basic' || auth.type === 'bearer' ? auth.type : 'none')};
  document.getElementById('save').addEventListener('click', () => {
    vscode.postMessage({
      type: 'save',
      authType: document.getElementById('auth').value,
      authValue: document.getElementById('auth-value').value,
      headers: document.getElementById('headers').value,
      variables: document.getElementById('variables').value
    });
  });
</script>
</body></html>`;
  panel.webview.onDidReceiveMessage(async message => {
    if (message?.type !== 'save') return;
    await onSave({
      auth: authFrom(String(message.authType || 'none'), String(message.authValue || '')),
      headers: parseLines(String(message.headers || '')),
      variables: parseLines(String(message.variables || ''))
    });
    panel.dispose();
  });
}

function authValue(auth: AuthConfig): string {
  if (auth.type === 'bearer') return auth.bearer?.token || '';
  if (auth.type === 'basic') return `${auth.basic?.username || ''}:${auth.basic?.password || ''}`;
  return '';
}

function authFrom(type: string, value: string): AuthConfig | null {
  if (type === 'bearer') return { type: 'bearer', bearer: { token: value } };
  if (type === 'basic') {
    const idx = value.indexOf(':');
    return {
      type: 'basic',
      basic: { username: idx >= 0 ? value.slice(0, idx) : value, password: idx >= 0 ? value.slice(idx + 1) : '' }
    };
  }
  return null;
}

function kvText(rows: KV[] | undefined): string {
  return (rows || []).filter(row => row.key).map(row => `${row.key}: ${row.value ?? ''}`).join('\n');
}

function parseLines(text: string): KV[] {
  const rows: KV[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) rows.push({ key: trimmed, value: '', enabled: true });
    else rows.push({ key: trimmed.slice(0, idx).trim(), value: trimmed.slice(idx + 1).trim(), enabled: true });
  }
  return rows;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

export function inheritedTarget(col: TLCollection, folder?: TLFolder): InheritedTarget {
  if (!folder) return { id: col.id, title: col.name, auth: col.auth, headers: col.headers, variables: col.variables };
  return { id: folder.id, title: `${col.name} / ${folder.name}`, auth: folder.auth, headers: folder.headers, variables: folder.variables };
}
