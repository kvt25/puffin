import * as vscode from 'vscode';
import { RunnerRunReport } from './runner';

export function showRunnerReport(report: RunnerRunReport, onRerun: () => void): void {
  const panel = vscode.window.createWebviewPanel(
    'thunderPro.runnerReport',
    `Runner · ${report.collectionName}`,
    vscode.ViewColumn.One,
    { enableScripts: true }
  );

  const totalTests = report.passed + report.failed;

  panel.webview.html = /* html */ `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); margin:0; padding:16px; font-size:13px;}
  .summary { display:flex; gap:22px; align-items:center; flex-wrap:wrap; margin-bottom:14px; }
  .big { font-size:26px; font-weight:700; }
  .pass { color:#4caf50; } .fail { color:#ef5350; } .err { color:#ff9800; }
  table { width:100%; border-collapse:collapse; }
  th { text-align:left; opacity:.65; text-transform:uppercase; font-size:11px; letter-spacing:.05em; padding:6px; border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.25)); }
  td { padding:7px 6px; border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.15)); vertical-align:top; }
  details summary { cursor:pointer; }
  pre { background:var(--vscode-textCodeBlock-background); padding:8px; overflow:auto; max-height:260px; white-space:pre-wrap; word-break:break-word; font-family:var(--vscode-editor-font-family,monospace); font-size:12.5px; }
  button { background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:none; padding:6px 14px; cursor:pointer; border-radius:3px; }
</style>
</head>
<body>
<div class="summary">
  <div class="big ${totalTests ? (report.failed ? 'fail' : 'pass') : ''}">
    ${totalTests ? `${report.passed} / ${totalTests} assertions passed` : `${report.items.length} requests`}
  </div>
  <div>${report.errors ? `<span class="err">${report.errors} request error(s)</span>` : 'no request errors'}</div>
  <div>total ${(report.totalMs / 1000).toFixed(2)}s</div>
  <div style="flex:1"></div>
  <div><button onclick="document.getElementById('rerun-msg').textContent='Use the ⚡ Run Collection action on the collection to run again.'">Re-run</button></div>
</div>

<table>
  <thead><tr><th>#</th><th>Request</th><th>Status</th><th>Time</th><th>Size</th><th>Assertions</th><th></th></tr></thead>
  <tbody>
    ${report.items.map((it, i) => {
      const r = it.result.response;
      const status = it.result.error
        ? `<span class="err">✘ ${escapeHtml(it.result.error.slice(0, 60))}</span>`
        : `<span class="${r && r.status < 400 ? 'pass' : 'fail'}">${r!.status} ${escapeHtml((r!.statusText||'').slice(0,18))}</span>`;
      const tline = it.tests && it.tests.length
        ? `${it.tests.filter(t=>t.pass).length}/${it.tests.length} pass`
        : '';
      const logs = [...it.logs].join('\n') || '(no script output)';
      const body = it.result.error ? '' : (it.result.response!.bodyText || '').slice(0, 3000);
      return `<tr>
        <td>${i + 1}</td>
        <td><b>${escapeHtml(it.name)}</b><br><span style="opacity:.6">${escapeHtml(it.result.request.method)} ${escapeHtml(it.result.request.url.slice(0, 70))}</span></td>
        <td>${status}</td>
        <td>${it.durationMs} ms</td>
        <td>${r ? fmtBytes(r.sizeBytes) : '—'}</td>
        <td>${tline}${it.tests && it.tests.some(t=>!t.pass) ? '<br>' + it.tests.filter(t=>!t.pass).map(t=>`<span class="fail">✘ ${escapeHtml(t.name)}</span>`).join('<br>') : ''}</td>
        <td><details><summary>detail</summary>
          <pre>[logs]\n${escapeHtml(logs)}</pre>
          <pre>[body]\n${escapeHtml(body || '(none)')}</pre>
        </details></td>
      </tr>`;
    }).join('')}
  </tbody>
</table>
<script>
  window.addEventListener('message', e => { if (e.data && e.data.type === 'rerun-note') location.reload(); });
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtBytes(n: number): string {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
