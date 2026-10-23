import * as vscode from 'vscode';
import { RunnerRunReport, failedRequestIds } from './runner';
import { UI_CSS } from './uiTheme';
import { RUN_HISTORY_CSS, healthBadgeHtml } from './runHistoryView';

export function showRunnerReport(
  report: RunnerRunReport,
  onRerunFailed?: (ids: string[]) => void,
  health?: Record<string, { flaky: boolean; slow: boolean }>
): void {
  const failedIds = failedRequestIds(report);
  const panel = vscode.window.createWebviewPanel(
    'puffin.runnerReport',
    `Runner · ${report.collectionName}`,
    vscode.ViewColumn.One,
    { enableScripts: true }
  );
  panel.webview.onDidReceiveMessage(message => {
    if (message?.type === 'rerun-failed' && Array.isArray(message.ids)) onRerunFailed?.(message.ids.map(String));
  });

  const totalTests = report.passed + report.failed;
  const flaggedIds = new Set<string>();
  let flakyCount = 0;
  let slowCount = 0;
  for (const item of report.items) {
    if (flaggedIds.has(item.requestId)) continue;
    flaggedIds.add(item.requestId);
    if (health?.[item.requestId]?.flaky) flakyCount++;
    if (health?.[item.requestId]?.slow) slowCount++;
  }

  panel.webview.html = /* html */ `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8">
<style>
${UI_CSS}
${RUN_HISTORY_CSS}
  body { padding: 22px 24px; }
  .summary { display:flex; gap:18px; align-items:center; flex-wrap:wrap; margin-bottom:22px; }
  .big { font-size:22px; font-weight:550; letter-spacing:-0.03em; }
  .pass { color: var(--vscode-testing-iconPassed, #3fb950); }
  .fail { color: var(--vscode-testing-iconFailed, #f85149); }
  .err { color: var(--vscode-editorWarning-foreground, #d29922); }
  table { width:100%; border-collapse:collapse; }
  th {
    text-align:left; opacity:.42; font-size:11px; font-weight:550;
    letter-spacing:.04em; text-transform:uppercase;
    padding:8px 8px 10px; border-bottom:1px solid var(--tl-border);
  }
  td { padding:10px 8px; border-bottom:1px solid var(--tl-border); vertical-align:top; }
  details summary { cursor:pointer; opacity:.7; font-size:12.5px; }
  pre {
    background: var(--vscode-textCodeBlock-background, var(--tl-fill));
    padding:12px; overflow:auto; max-height:260px; white-space:pre-wrap;
    word-break:break-word; font-family:var(--vscode-editor-font-family,monospace);
    font-size:12.5px; border-radius: var(--tl-radius); margin-top:8px;
  }
</style>
</head>
<body>
<div class="summary">
  <div class="big ${totalTests ? (report.failed ? 'fail' : 'pass') : ''}">
    ${totalTests ? `${report.passed} / ${totalTests} assertions passed` : `${report.items.length} requests`}
  </div>
  <div>${report.errors ? `<span class="err">${report.errors} request error(s)</span>` : 'no request errors'}</div>
  <div>total ${(report.totalMs / 1000).toFixed(2)}s</div>
  <div>${flakyCount} flaky · ${slowCount} slow</div>
  <div style="flex:1"></div>
  ${failedIds.length ? `<div><button id="rerun-failed" type="button">Re-run failed (${failedIds.length})</button></div>` : ''}
</div>

<table>
  <thead><tr><th>#</th><th>Request</th><th>Status</th><th>Time</th><th>Size</th><th>Assertions</th><th>Health</th><th></th></tr></thead>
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
        <td>${tline}${it.tests && it.tests.some(t=>!t.pass) ? '<br>' + it.tests.filter(t=>!t.pass).map(t=>`<span class="fail">✘ ${escapeHtml(t.error ? `${t.name} — ${t.error}` : t.name)}</span>`).join('<br>') : ''}</td>
        <td>${healthBadgeHtml(health?.[it.requestId]) || '—'}</td>
        <td><details><summary>detail</summary>
          <pre>[logs]\n${escapeHtml(logs)}</pre>
          <pre>[body]\n${escapeHtml(body || '(none)')}</pre>
        </details></td>
      </tr>`;
    }).join('')}
  </tbody>
</table>
<script>
  const vscode = acquireVsCodeApi();
  const failed = ${JSON.stringify(failedIds)};
  const btn = document.getElementById('rerun-failed');
  if (btn) btn.addEventListener('click', () => vscode.postMessage({ type: 'rerun-failed', ids: failed }));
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
