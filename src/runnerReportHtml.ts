// Runner report markup. vscode-free so tests and a plain browser can render it.
import { RunnerItemResult, RunnerRunReport, dataIterations, failedRerunPlan, itemFailed } from './runner';
import { UI_CSS } from './uiTheme';
import { RUN_HISTORY_CSS, healthBadgeHtml } from './runHistoryView';

export function renderRunnerReportHtml(
  report: RunnerRunReport,
  health?: Record<string, { flaky: boolean; slow: boolean }>
): string {
  const plan = failedRerunPlan(report);
  const iterations = dataIterations(report);
  const rerunCount = plan.items?.length || plan.requestIds.length;
  const totalTests = report.passed + report.failed;
  const counts = healthCounts(report, health);
  const payload = JSON.stringify({ ids: plan.requestIds, items: plan.items }).replace(/</g, '\\u003c');

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8">
<style>
${UI_CSS}
${RUN_HISTORY_CSS}
  body {
    padding: 22px 24px;
    background: var(--vscode-editor-background, #1e1e1e);
    color: var(--vscode-editor-foreground, #cccccc);
  }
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
  tr.iter { cursor:pointer; }
  tr.iter.open { background: var(--tl-fill); }
  tr.iter-detail[hidden] { display:none; }
  .req-block { margin: 8px 0 16px; }
  .req-block h3 { margin: 0 0 4px; font-size: 13px; font-weight: 550; }
  .muted { opacity: .65; }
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
    ${iterations
      ? `${iterations.filter(group => !group.items.some(itemFailed)).length} / ${iterations.length} iterations passed`
      : (totalTests ? `${report.passed} / ${totalTests} assertions passed` : `${report.items.length} requests`)}
  </div>
  <div>${report.errors ? `<span class="err">${report.errors} request error(s)</span>` : 'no request errors'}</div>
  <div>total ${(report.totalMs / 1000).toFixed(2)}s</div>
  <div>${counts.flaky} flaky · ${counts.slow} slow</div>
  <div style="flex:1"></div>
  ${rerunCount ? `<div><button id="rerun-failed" type="button">Re-run failed (${rerunCount})</button></div>` : ''}
</div>
${iterations ? iterationTable(iterations, health) : requestTable(report, health)}
<script>
  var api = null;
  try { api = acquireVsCodeApi(); } catch (err) { api = null; }
  var rerun = ${payload};
  var btn = document.getElementById('rerun-failed');
  if (btn && api) btn.addEventListener('click', function () {
    api.postMessage({ type: 'rerun-failed', ids: rerun.ids, items: rerun.items });
  });
  document.querySelectorAll('tr.iter').forEach(function (row) {
    row.addEventListener('click', function () {
      var id = row.getAttribute('data-detail');
      var detail = id ? document.getElementById(id) : null;
      if (!detail) return;
      var willOpen = detail.hasAttribute('hidden');
      document.querySelectorAll('tr.iter-detail').forEach(function (el) { el.setAttribute('hidden', ''); });
      document.querySelectorAll('tr.iter').forEach(function (el) { el.classList.remove('open'); });
      if (willOpen) {
        detail.removeAttribute('hidden');
        row.classList.add('open');
      }
    });
  });
</script>
</body>
</html>`;
}

function iterationTable(
  groups: { iteration: number; items: RunnerItemResult[] }[],
  health?: Record<string, { flaky: boolean; slow: boolean }>
): string {
  const rows = groups.map(group => {
    const bad = group.items.some(itemFailed);
    const status = group.items.map(statusToken).join(' · ');
    const time = group.items.reduce((sum, item) => sum + item.durationMs, 0);
    const findings = group.items.flatMap(findingTexts);
    const detailId = `iter-${group.iteration}`;
    return `<tr class="iter" data-detail="${detailId}">
      <td>${group.iteration}</td>
      <td class="${bad ? 'fail' : 'pass'}">${bad ? 'fail' : 'pass'}</td>
      <td>${escapeHtml(status)}</td>
      <td>${time} ms</td>
      <td>${findings.length ? findings.map(text => `<span class="fail">✘ ${escapeHtml(text)}</span>`).join('<br>') : '—'}</td>
      <td>${groupHealthHtml(group.items, health)}</td>
    </tr>
    <tr class="iter-detail" id="${detailId}" hidden>
      <td colspan="6">${iterationDetail(group.items, health)}</td>
    </tr>`;
  }).join('');
  return `<table id="iterations">
  <thead><tr><th>#</th><th>Result</th><th>Status</th><th>Time</th><th>Failed assertions</th><th>Health</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function iterationDetail(
  items: RunnerItemResult[],
  health?: Record<string, { flaky: boolean; slow: boolean }>
): string {
  const row = items.find(item => item.dataRow)?.dataRow;
  const rowLine = row
    ? `<div class="muted">row ${escapeHtml(Object.entries(row).map(([key, value]) => `${key}=${value}`).join(', '))}</div>`
    : '';
  const blocks = items.map(item => {
    const response = item.result.response;
    const status = item.result.error
      ? escapeHtml(item.result.error)
      : `${response ? response.status : '—'} ${escapeHtml(response?.statusText || '')}`;
    const findings = findingTexts(item);
    const headers = Object.entries(item.result.request.headers || {})
      .map(([key, value]) => `${key}: ${value}`)
      .join('\n');
    const body = item.result.error ? '' : (response?.bodyText || '');
    return `<div class="req-block">
      <h3>${escapeHtml(item.name)} ${healthBadgeHtml(health?.[item.requestId])}</h3>
      <div>${escapeHtml(item.result.request.method)} ${escapeHtml(item.result.request.url)}</div>
      <div class="${item.result.error ? 'err' : ''}">${status} · ${item.durationMs} ms${response ? ` · ${fmtBytes(response.sizeBytes)}` : ''}</div>
      ${findings.length ? `<div>${findings.map(text => `<span class="fail">✘ ${escapeHtml(text)}</span>`).join('<br>')}</div>` : '<div class="muted">no failed assertions</div>'}
      <pre>[request]\n${escapeHtml(headers || '(no headers)')}</pre>
      <pre>[response]\n${escapeHtml(body || '(none)')}</pre>
    </div>`;
  }).join('');
  return `${rowLine}${blocks}`;
}

function requestTable(
  report: RunnerRunReport,
  health?: Record<string, { flaky: boolean; slow: boolean }>
): string {
  const body = report.items.map((it, i) => {
    const r = it.result.response;
    const status = it.result.error
      ? `<span class="err">✘ ${escapeHtml(it.result.error.slice(0, 60))}</span>`
      : `<span class="${r && r.status < 400 ? 'pass' : 'fail'}">${r!.status} ${escapeHtml((r!.statusText || '').slice(0, 18))}</span>`;
    const tline = it.tests && it.tests.length
      ? `${it.tests.filter(t => t.pass).length}/${it.tests.length} pass`
      : '';
    const logs = [...it.logs].join('\n') || '(no script output)';
    const responseBody = it.result.error ? '' : (it.result.response!.bodyText || '').slice(0, 3000);
    return `<tr>
      <td>${i + 1}</td>
      <td><b>${escapeHtml(it.name)}</b><br><span style="opacity:.6">${escapeHtml(it.result.request.method)} ${escapeHtml(it.result.request.url.slice(0, 70))}</span></td>
      <td>${status}</td>
      <td>${it.durationMs} ms</td>
      <td>${r ? fmtBytes(r.sizeBytes) : '—'}</td>
      <td>${tline}${it.tests && it.tests.some(t => !t.pass) ? '<br>' + it.tests.filter(t => !t.pass).map(t => `<span class="fail">✘ ${escapeHtml(t.error ? `${t.name} — ${t.error}` : t.name)}</span>`).join('<br>') : ''}</td>
      <td>${healthBadgeHtml(health?.[it.requestId]) || '—'}</td>
      <td><details><summary>detail</summary>
        <pre>[logs]\n${escapeHtml(logs)}</pre>
        <pre>[body]\n${escapeHtml(responseBody || '(none)')}</pre>
      </details></td>
    </tr>`;
  }).join('');
  return `<table>
  <thead><tr><th>#</th><th>Request</th><th>Status</th><th>Time</th><th>Size</th><th>Assertions</th><th>Health</th><th></th></tr></thead>
  <tbody>${body}</tbody>
</table>`;
}

function healthCounts(
  report: RunnerRunReport,
  health?: Record<string, { flaky: boolean; slow: boolean }>
): { flaky: number; slow: number } {
  const seen = new Set<string>();
  let flaky = 0;
  let slow = 0;
  for (const item of report.items) {
    if (seen.has(item.requestId)) continue;
    seen.add(item.requestId);
    if (health?.[item.requestId]?.flaky) flaky++;
    if (health?.[item.requestId]?.slow) slow++;
  }
  return { flaky, slow };
}

function groupHealthHtml(
  items: RunnerItemResult[],
  health?: Record<string, { flaky: boolean; slow: boolean }>
): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const item of items) {
    if (seen.has(item.requestId)) continue;
    seen.add(item.requestId);
    const badge = healthBadgeHtml(health?.[item.requestId]);
    if (badge) parts.push(badge);
  }
  return parts.join(' ') || '—';
}

function statusToken(item: RunnerItemResult): string {
  if (item.result.error || !item.result.response) return 'error';
  return String(item.result.response.status);
}

function findingTexts(item: RunnerItemResult): string[] {
  return (item.tests || [])
    .filter(test => !test.pass)
    .map(test => test.error ? `${test.name}: ${test.error}` : test.name);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtBytes(n: number): string {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
