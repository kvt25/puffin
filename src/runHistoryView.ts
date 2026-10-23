// HTML for the request History section and Flaky/Slow badges.
// The extension host renders this and posts it into the webview.

import {
  FLAKY_WINDOW, RunHealth, RunHistoryEntry, SLOW_RATIO, assessRunHealth
} from './runHistory';

export const RUN_HISTORY_CSS = /* css */ `
.run-history-head { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin:0 0 8px; }
.run-history-head h3 { margin:0; font-size:13px; font-weight:600; }
.run-badge {
  font-size:10px; font-weight:700; letter-spacing:.04em; text-transform:uppercase;
  padding:1px 6px; border-radius:999px; flex-shrink:0; line-height:1.5;
}
.run-badge-flaky {
  color: var(--vscode-editorWarning-foreground, #d29922);
  background: color-mix(in srgb, currentColor 16%, transparent);
}
.run-badge-slow {
  color: var(--vscode-charts-orange, #e09b3d);
  background: color-mix(in srgb, currentColor 16%, transparent);
}
.run-spark { display:block; margin:4px 0 0; color: var(--vscode-charts-blue, var(--vscode-button-background, #3794ff)); }
.run-spark polyline { fill:none; stroke:currentColor; stroke-width:1.5; stroke-linejoin:round; stroke-linecap:round; }
.run-spark circle { fill:currentColor; }
.run-dots { position:relative; height:12px; margin:2px 0 12px; }
.run-dot { position:absolute; top:2px; width:7px; height:7px; border-radius:50%; transform:translateX(-50%); }
.run-dot.pass { background: var(--vscode-testing-iconPassed, #3fb950); }
.run-dot.fail { background: var(--vscode-testing-iconFailed, #f85149); }
.run-history-scroll { max-height:240px; overflow:auto; }
.run-history-table { width:100%; border-collapse:collapse; font-size:12px; }
.run-history-table th {
  text-align:left; font-size:10px; letter-spacing:.04em; text-transform:uppercase;
  opacity:.55; font-weight:600; padding:6px 6px 8px; border-bottom:1px solid var(--tl-border);
}
.run-history-table td { padding:6px; border-bottom:1px solid var(--tl-border); vertical-align:top; }
.run-pass { color: var(--vscode-testing-iconPassed, #3fb950); }
.run-fail { color: var(--vscode-testing-iconFailed, #f85149); }
.run-history-note { margin:0 0 8px; opacity:.75; font-size:12px; }
`;

export function healthBadgeHtml(health: { flaky: boolean; slow: boolean } | undefined): string {
  if (!health) return '';
  const parts: string[] = [];
  if (health.flaky) {
    parts.push(`<span class="run-badge run-badge-flaky" title="Pass/fail flipped at least 2 times in the last ${FLAKY_WINDOW} runs">Flaky</span>`);
  }
  if (health.slow) {
    parts.push(`<span class="run-badge run-badge-slow" title="Latest duration is above ${SLOW_RATIO}× the recent median and above 200ms">Slow</span>`);
  }
  return parts.join('');
}

export function historySectionHtml(entries: RunHistoryEntry[]): string {
  const health = assessRunHealth(entries);
  if (!entries.length) {
    return `<section class="run-history" aria-label="Run history">
      <div class="run-history-head"><h3>Run history</h3></div>
      <p class="muted">No runs yet. Send this request, run its folder, or run the collection to record results here.</p>
    </section>`;
  }
  return `<section class="run-history" aria-label="Run history">
    <div class="run-history-head">
      <h3>Run history</h3>
      ${healthBadgeHtml(health)}
      <span class="muted">${entries.length} run${entries.length === 1 ? '' : 's'}</span>
    </div>
    ${noteHtml(health)}
    ${sparklineSvg(entries)}
    ${dotRow(entries)}
    <div class="run-history-scroll">${historyTable(entries)}</div>
  </section>`;
}

function noteHtml(health: RunHealth): string {
  const bits: string[] = [];
  if (health.flaky) bits.push(`${health.flips} flips in the last ${FLAKY_WINDOW} runs`);
  if (health.slow && health.baselineMs != null) {
    bits.push(`latest ${Math.round(health.latestMs)}ms is above ${SLOW_RATIO}× the recent median (${Math.round(health.baselineMs)}ms)`);
  }
  if (!bits.length) return '';
  return `<p class="run-history-note">${escapeHtml(`${bits.join('. ')}.`)}</p>`;
}

function sparklineSvg(entries: RunHistoryEntry[]): string {
  const durations = entries.map(entry => Math.max(0, entry.durationMs));
  const n = durations.length;
  const w = 280;
  const h = 48;
  const max = Math.max(...durations, 1);
  const coords = durations.map((duration, index) => {
    const x = n === 1 ? w / 2 : 4 + (index / (n - 1)) * (w - 8);
    const y = 6 + (1 - duration / max) * (h - 16);
    return { x, y };
  });
  const points = coords.map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');
  const circles = coords.map(point => `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="2"></circle>`).join('');
  return `<svg class="run-spark" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="Duration sparkline"><polyline points="${points}"></polyline>${circles}</svg>`;
}

function dotRow(entries: RunHistoryEntry[]): string {
  const n = entries.length;
  const dots = entries.map((entry, index) => {
    const inset = 4 / 280 * 100;
    const left = n === 1 ? 50 : inset + (index / (n - 1)) * (100 - inset * 2);
    const kind = entry.pass ? 'pass' : 'fail';
    const label = `${kind}, status ${entry.status}, ${Math.round(entry.durationMs)}ms`;
    return `<span class="run-dot ${kind}" style="left:${left.toFixed(2)}%" title="${escapeHtml(label)}"></span>`;
  }).join('');
  return `<div class="run-dots" aria-label="Pass or fail">${dots}</div>`;
}

function historyTable(entries: RunHistoryEntry[]): string {
  const rows = [...entries].reverse().map(entry => `<tr>
    <td>${escapeHtml(formatTime(entry.at))}</td>
    <td>${entry.status || '—'}</td>
    <td>${Math.round(entry.durationMs)} ms</td>
    <td class="${entry.pass ? 'run-pass' : 'run-fail'}">${entry.pass ? 'Pass' : 'Fail'}</td>
    <td>${escapeHtml(entry.failedAssertions.join(', ') || '—')}</td>
    <td>${entry.contractDrift ? String(entry.contractDrift) : '—'}</td>
  </tr>`).join('');
  return `<table class="run-history-table">
    <thead><tr><th>When</th><th>Status</th><th>Time</th><th>Result</th><th>Failed assertions</th><th>Drift</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function formatTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  return new Date(at).toISOString().replace('T', ' ').slice(0, 19);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
