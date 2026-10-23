// Self-contained HTML report for `puffin run --html-report`.
// vscode-free. Inline CSS and script only — no external assets.
// Secrets use the same `<SECRET>` placeholder as copy-as-code.

import { ContractCheck, driftLabel } from './contract';
import { FLAKY_WINDOW, HealthReportRow, SLOW_RATIO } from './runHistory';
import { RunnerItemResult, RunnerRunReport, itemFailed } from './runner';
import { SECRET_PLACEHOLDER, scrubSecretValues } from './snippets';

const EXCERPT_CHARS = 1200;

/** Header, query, and JSON field names whose values are credentials. */
const SECRET_FIELD = /(token|secret|password|passwd|authorization|api[-_]?key|credential|cookie|session)/i;

export interface CiHtmlReportOptions {
  /** Flaky/slow rows from `RunHistoryStore.reportFor` (the `--report-flaky` data). */
  health?: HealthReportRow[];
  /** False when no history file was configured. */
  historyRecorded?: boolean;
  /** Secret values to replace, in addition to credentials found on the run. */
  secrets?: string[];
}

/** One HTML document. Request counts are passed, failed, and skipped; skipped stays 0 because every executed request is passed or failed. */
export function reportToHtml(report: RunnerRunReport, options: CiHtmlReportOptions = {}): string {
  const secrets = collectSecrets(report, options.secrets || []);
  const failed = report.items.filter(item => itemFailed(item)).length;
  const skipped = 0;
  const passed = report.items.length - failed - skipped;
  const duration = formatSeconds(report.totalMs);
  const health = healthRows(options.health);
  const recorded = options.historyRecorded === true || health.length > 0;
  const showContract = report.items.some(item => !!item.result?.contract);
  const safe = (value: string) => escapeHtml(scrubSecretValues(value, secrets));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Puffin report · ${safe(report.collectionName)}</title>
<style>
${CI_REPORT_CSS}
</style>
</head>
<body data-passed="${passed}" data-failed="${failed}" data-skipped="${skipped}" data-duration-ms="${Math.round(report.totalMs)}" data-assertions-passed="${report.passed}" data-assertions-failed="${report.failed}" data-errors="${report.errors}" data-show="all">
<header class="top">
  <p class="brand">Puffin</p>
  <h1>${safe(report.collectionName)}</h1>
  <p class="when">${escapeHtml(formatStamp(report.startedAt))} · ${escapeHtml(duration)}</p>
</header>
<main>
<section id="summary" aria-label="Summary">
  <div class="counts">
    <div class="count pass"><b>${passed}</b><span>passed</span></div>
    <div class="count fail"><b>${failed}</b><span>failed</span></div>
    <div class="count skip"><b>${skipped}</b><span>skipped</span></div>
    <div class="count time"><b>${escapeHtml(duration)}</b><span>duration</span></div>
  </div>
  <p class="sub">${report.passed} assertions passed · ${report.failed} failed · ${plural(report.errors, 'request error')}</p>
  <div class="filters">
    <button type="button" data-filter="all" aria-pressed="true">All</button>
    <button type="button" data-filter="failed" aria-pressed="false">Failures</button>
  </div>
</section>
<section id="failures">
  <h2>Failures</h2>
  ${failuresHtml(report, secrets)}
</section>
<section id="requests">
  <h2>Requests</h2>
  ${requestsTable(report, health, showContract, secrets)}
</section>
<section id="health">
  <h2>Flaky and slow</h2>
  ${healthHtml(health, recorded, safe)}
</section>
<section id="contract">
  <h2>OpenAPI contract</h2>
  ${contractHtml(report, secrets)}
</section>
<section id="snapshot">
  <h2>Snapshots</h2>
  ${snapshotHtml(report, secrets)}
</section>
</main>
<script>
${CI_REPORT_JS}
</script>
</body>
</html>
`;
}

function failuresHtml(report: RunnerRunReport, secrets: string[]): string {
  const failed = report.items.filter(item => itemFailed(item));
  if (!failed.length) return '<p class="empty">No failures.</p>';
  return failed.map((item, index) => failureCard(item, index + 1, secrets)).join('');
}

function failureCard(item: RunnerItemResult, index: number, secrets: string[]): string {
  const tests = (item.tests || []).filter(test => !test.pass);
  const assertions = tests.length
    ? `<ul class="assertions">${tests.map(test => {
      const detail = test.error ? `: ${test.error}` : '';
      return `<li>${text(`${test.name}${detail}`, secrets)}</li>`;
    }).join('')}</ul>`
    : '';
  const error = item.result?.error
    ? `<p class="error">${text(item.result.error, secrets)}</p>`
    : '';
  const row = item.dataRow ? `<p class="row-line">row ${text(formatRow(item.dataRow, secrets), secrets)}</p>` : '';
  return `<article class="failure" id="fail-${index}">
  <h3>${text(caseName(item), secrets)}</h3>
  ${row}${error}${assertions}
  ${excerptBlock('Request', requestExcerpt(item, secrets), secrets)}
  ${excerptBlock('Response', responseExcerpt(item, secrets), secrets)}
</article>`;
}

function requestsTable(
  report: RunnerRunReport,
  health: HealthReportRow[],
  showContract: boolean,
  secrets: string[]
): string {
  if (!report.items.length) return '<p class="empty">No requests.</p>';
  const byId = new Map(health.map(row => [row.requestId, row]));
  const head = `<tr><th>#</th><th>Request</th><th>Result</th><th>Status</th><th>Time</th><th>Assertions</th>${showContract ? '<th>Contract</th>' : ''}<th>Health</th></tr>`;
  const body = report.items.map((item, index) => {
    const outcome = itemFailed(item) ? 'fail' : 'pass';
    const response = item.result?.response;
    const status = item.result?.error
      ? 'error'
      : response ? `${response.status} ${response.statusText || ''}`.trim() : '—';
    const tests = item.tests || [];
    const passed = tests.filter(test => test.pass).length;
    const assertion = tests.length ? `${passed}/${tests.length}` : '—';
    const contract = showContract ? `<td>${text(contractShort(item.result?.contract), secrets)}</td>` : '';
    const flags = byId.get(item.requestId);
    const method = item.result?.request?.method || '';
    const url = redactUrl(item.result?.request?.url || '', secrets);
    return `<tr class="outcome-${outcome}" id="request-${index + 1}">
      <td>${index + 1}</td>
      <td><b>${text(caseName(item), secrets)}</b><br><span class="muted">${text(`${method} ${url}`.trim(), secrets)}</span>
        <details><summary>excerpt</summary>${excerptBlock('Request', requestExcerpt(item, secrets), secrets)}${excerptBlock('Response', responseExcerpt(item, secrets), secrets)}</details>
      </td>
      <td><span class="badge ${outcome}">${outcome}</span></td>
      <td>${text(status, secrets)}</td>
      <td>${item.durationMs} ms</td>
      <td>${assertion}</td>
      ${contract}
      <td>${badgeHtml(flags)}</td>
    </tr>`;
  }).join('');
  return `<table id="results"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function healthHtml(
  rows: HealthReportRow[],
  recorded: boolean,
  safe: (value: string) => string
): string {
  if (!recorded) {
    return '<p class="empty">Run history was not recorded. Pass --run-history or use --data-dir.</p>';
  }
  if (!rows.length) return '<p class="empty">Flaky / slow: none</p>';
  const items = rows.map(row => {
    const tags = [
      row.flaky ? '<span class="badge flaky">Flaky</span>' : '',
      row.slow ? '<span class="badge slow">Slow</span>' : ''
    ].filter(Boolean).join(' ');
    return `<li>${tags} <b>${safe(row.name)}</b> <span class="muted">${safe(healthDetail(row))}</span></li>`;
  }).join('');
  return `<ul class="health">${items}</ul>`;
}

function contractHtml(report: RunnerRunReport, secrets: string[]): string {
  const items = report.items.filter(item => item.result?.contract);
  if (!items.length) return '<p class="empty">OpenAPI contract check was not run.</p>';
  return items.map(item => {
    const lines = contractLines(item.result.contract).map(line => `<li>${text(line, secrets)}</li>`).join('');
    return `<article class="contract-item"><h3>${text(caseName(item), secrets)}</h3><ul>${lines}</ul></article>`;
  }).join('');
}

/** Drift already lives on the `snapshot` test row produced by `--snapshot`. */
function snapshotHtml(report: RunnerRunReport, secrets: string[]): string {
  let matched = 0;
  let drifted = 0;
  const cards: string[] = [];
  for (const item of report.items) {
    const row = (item.tests || []).find(entry => entry.name === 'snapshot');
    if (!row) continue;
    const title = text(caseName(item), secrets);
    if (row.pass) {
      matched++;
      cards.push(`<article class="snapshot-item ok"><h3>${title}</h3><p>matches snapshot</p></article>`);
    } else {
      drifted++;
      cards.push(`<article class="snapshot-item"><h3>${title}</h3><p>${text(row.error || 'drift', secrets)}</p></article>`);
    }
  }
  if (!matched && !drifted) return '<p class="empty">Snapshot check was not run.</p>';
  return `<p class="sub">Snapshots: ${matched} matched, ${drifted} drifted</p>${cards.join('')}`;
}

function excerptBlock(label: string, body: string, secrets: string[]): string {
  return `<p class="excerpt-label">${label}</p><pre class="excerpt">${text(clip(body), secrets)}</pre>`;
}

function requestExcerpt(item: RunnerItemResult, secrets: string[]): string {
  const request = item.result?.request;
  const method = request?.method || '';
  const url = redactUrl(request?.url || '', secrets);
  const headers = formatHeaders(request?.headers, secrets);
  const body = redactBody(request?.bodyText || '', secrets);
  return `${method} ${url}\n\n${headers}\n\n${body || '(no body)'}`;
}

function responseExcerpt(item: RunnerItemResult, secrets: string[]): string {
  if (item.result?.error && !item.result.response) return '(no response)';
  const response = item.result?.response;
  if (!response) return '(no response)';
  const status = `${response.status} ${response.statusText || ''}`.trim();
  const headers = formatHeaders(response.headers, secrets);
  const body = redactBody(response.bodyText || '', secrets);
  return `${status}\n\n${headers}\n\n${body || '(none)'}`;
}

function formatHeaders(headers: Record<string, string> | undefined, secrets: string[]): string {
  const entries = Object.entries(headers || {});
  if (!entries.length) return '(no headers)';
  return entries.map(([key, value]) => `${key}: ${redactHeaderValue(key, String(value ?? ''), secrets)}`).join('\n');
}

function formatRow(row: Record<string, string>, secrets: string[]): string {
  return Object.entries(row).map(([key, value]) => {
    const shown = SECRET_FIELD.test(key) ? SECRET_PLACEHOLDER : scrubSecretValues(value ?? '', secrets);
    return `${key}=${shown}`;
  }).join(', ');
}

/** Same case name as JUnit: `Request [iter N]` when the runner set an iteration. */
function caseName(item: RunnerItemResult): string {
  return item.iteration ? `${item.name} [iter ${item.iteration}]` : item.name;
}

function contractShort(check: ContractCheck | undefined): string {
  if (!check) return '—';
  if (check.error) return 'spec error';
  if (!check.matched) return 'no match';
  if (!check.findings?.length) return 'matches spec';
  const n = check.findings.length;
  return `${n} finding${n === 1 ? '' : 's'}`;
}

function contractLines(check: ContractCheck | undefined): string[] {
  if (!check) return [];
  if (check.error) return [check.error];
  if (!check.matched) return ['no matching operation'];
  if (!check.findings?.length) return ['matches spec'];
  return check.findings.map(finding =>
    `${finding.path} ${driftLabel(finding.kind)}: expected ${finding.expected}, actual ${finding.actual}`
  );
}

function healthRows(rows: HealthReportRow[] | undefined): HealthReportRow[] {
  return [...(rows || [])]
    .filter(row => row && (row.flaky || row.slow))
    .sort((a, b) => {
      if (a.flaky !== b.flaky) return a.flaky ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

function healthDetail(row: HealthReportRow): string {
  const detail: string[] = [];
  if (row.flaky) detail.push(`${row.flips} flips in last ${FLAKY_WINDOW}`);
  if (row.slow) detail.push(`${Math.round(row.latestMs)}ms > ${SLOW_RATIO}x baseline ${Math.round(row.baselineMs ?? 0)}ms`);
  return detail.join('; ');
}

function badgeHtml(row: HealthReportRow | undefined): string {
  if (!row) return '—';
  const parts: string[] = [];
  if (row.flaky) parts.push('<span class="badge flaky">Flaky</span>');
  if (row.slow) parts.push('<span class="badge slow">Slow</span>');
  return parts.join(' ') || '—';
}

function collectSecrets(report: RunnerRunReport, extra: string[]): string[] {
  const values = [...extra];
  for (const item of report.items) {
    pushHeaderSecrets(item.result?.request?.headers, values);
    pushHeaderSecrets(item.result?.response?.headers, values);
    collectJsonSecrets(item.result?.request?.bodyText || '', values);
    collectJsonSecrets(item.result?.response?.bodyText || '', values);
    if (item.dataRow) {
      for (const [key, value] of Object.entries(item.dataRow)) {
        if (SECRET_FIELD.test(key) && value) values.push(value);
      }
    }
  }
  return values;
}

function pushHeaderSecrets(headers: Record<string, string> | undefined, into: string[]): void {
  for (const [key, raw] of Object.entries(headers || {})) {
    const value = String(raw ?? '');
    if (/^(authorization|proxy-authorization)$/i.test(key)) {
      into.push(...credentialParts(value));
      continue;
    }
    if (SECRET_FIELD.test(key) && value && !isSecretPlaceholder(value.trim())) into.push(value);
  }
}

function collectJsonSecrets(text: string, into: string[]): void {
  const re = /("(?:[^"\\]|\\.)*")\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const name = jsonUnescape(match[1].slice(1, -1));
    if (!SECRET_FIELD.test(name)) continue;
    const value = jsonUnescape(match[2]);
    if (value && !isSecretPlaceholder(value)) into.push(value);
  }
}

function redactUrl(url: string, secrets: string[]): string {
  const keyed = url.replace(/([?&])([^=&#]+)=([^&#]*)/g, (full, sep, key, value) => {
    let name = key;
    try { name = decodeURIComponent(key); } catch { /* keep the raw key */ }
    if (!SECRET_FIELD.test(name)) return full;
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* keep the raw value */ }
    if (isSecretPlaceholder(decoded)) return full;
    return `${sep}${key}=${SECRET_PLACEHOLDER}`;
  });
  return scrubSecretValues(keyed, secrets);
}

function redactBody(body: string, secrets: string[]): string {
  const keyed = body.replace(/("(?:[^"\\]|\\.)*")\s*:\s*"((?:[^"\\]|\\.)*)"/g, (full, key, value) => {
    const name = jsonUnescape(key.slice(1, -1));
    if (!SECRET_FIELD.test(name)) return full;
    const decoded = jsonUnescape(value);
    if (isSecretPlaceholder(decoded)) return full;
    return `${key}: "${SECRET_PLACEHOLDER}"`;
  });
  return scrubSecretValues(keyed, secrets);
}

function redactHeaderValue(key: string, value: string, secrets: string[]): string {
  if (/^(authorization|proxy-authorization)$/i.test(key)) return redactAuthorization(value);
  if (SECRET_FIELD.test(key)) {
    if (isSecretPlaceholder(value.trim())) return value;
    return SECRET_PLACEHOLDER;
  }
  return scrubSecretValues(value, secrets);
}

/** Matches copy-as-code: `Bearer <SECRET>`, `AWS4-HMAC-SHA256 <SECRET>`, and any other Authorization value becomes `<SECRET>`. */
function redactAuthorization(value: string): string {
  const trimmed = value.trim();
  if (/^AWS4-HMAC-SHA256\b/i.test(trimmed)) return `AWS4-HMAC-SHA256 ${SECRET_PLACEHOLDER}`;
  const match = /^(Bearer|Basic|Digest|NTLM|Negotiate|Hawk)\s+(\S(?:.*\S)?)$/i.exec(trimmed);
  if (match) {
    if (isSecretPlaceholder(match[2])) return `${match[1]} ${match[2]}`;
    return `${match[1]} ${SECRET_PLACEHOLDER}`;
  }
  if (!trimmed || isSecretPlaceholder(trimmed)) return value;
  return SECRET_PLACEHOLDER;
}

function credentialParts(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed || isSecretPlaceholder(trimmed)) return [];
  if (/^AWS4-HMAC-SHA256\b/i.test(trimmed)) {
    const found: string[] = [trimmed];
    const signature = /\bSignature=([A-Fa-f0-9]{16,})/.exec(trimmed);
    if (signature) found.push(signature[1]);
    return found;
  }
  const match = /^(Bearer|Basic|Digest|NTLM|Negotiate|Hawk)\s+(\S(?:.*\S)?)$/i.exec(trimmed);
  const credential = match ? match[2] : trimmed;
  const found: string[] = [];
  if (credential && !isSecretPlaceholder(credential)) found.push(credential);
  if (match && /^basic$/i.test(match[1])) {
    const decoded = decodeBasic(credential);
    const idx = decoded === undefined ? -1 : decoded.indexOf(':');
    if (decoded !== undefined && idx >= 0) {
      const password = decoded.slice(idx + 1);
      if (password && !isSecretPlaceholder(password)) found.push(password);
    }
  }
  return found;
}

function decodeBasic(value: string): string | undefined {
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length % 4 !== 0) return undefined;
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    if (decoded.includes('\u0000')) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function jsonUnescape(value: string): string {
  try { return JSON.parse(`"${value}"`) as string; } catch { return value; }
}

function isSecretPlaceholder(value: string): boolean {
  return value === SECRET_PLACEHOLDER || /^<SECRET:[\w.$-]+>$/.test(value);
}

function text(value: string, secrets: string[]): string {
  return escapeHtml(scrubSecretValues(value, secrets));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function clip(value: string): string {
  if (value.length <= EXCERPT_CHARS) return value;
  return `${value.slice(0, EXCERPT_CHARS)}\n…[truncated]`;
}

function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0.00s';
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatStamp(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

const CI_REPORT_CSS = `
:root {
  --bg: #f3f6f7;
  --card: #ffffff;
  --ink: #14242b;
  --muted: #5c6f78;
  --line: #d9e3e7;
  --teal: #043a46;
  --pass: #157f3d;
  --pass-bg: #e7f6ec;
  --fail: #b42318;
  --fail-bg: #fdecea;
  --skip: #5c6b7a;
  --warn: #9a6700;
  --warn-bg: #fff6db;
  --slow: #175cd3;
  --slow-bg: #e8f1fd;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 "Segoe UI", system-ui, sans-serif; }
header.top { background: var(--teal); color: #f4fbfc; padding: 28px 32px 22px; }
.brand { margin: 0 0 6px; letter-spacing: .16em; text-transform: uppercase; font-size: 12px; opacity: .75; }
header.top h1 { margin: 0; font-size: 28px; font-weight: 620; letter-spacing: -0.03em; }
.when { margin: 8px 0 0; opacity: .8; }
main { max-width: 1080px; margin: 0 auto; padding: 22px 32px 64px; }
h2 { margin: 0 0 12px; font-size: 16px; }
section { margin-top: 28px; }
.counts { display: flex; gap: 12px; flex-wrap: wrap; }
.count { background: var(--card); border: 1px solid var(--line); border-radius: 12px; min-width: 128px; padding: 12px 16px 14px; }
.count b { display: block; font-size: 28px; letter-spacing: -0.03em; }
.count span { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
.count.pass b { color: var(--pass); }
.count.fail b { color: var(--fail); }
.count.skip b { color: var(--skip); }
.sub { color: var(--muted); margin: 12px 0; }
.filters { display: flex; gap: 8px; }
.filters button { background: var(--card); color: var(--ink); border: 1px solid var(--line); border-radius: 999px; padding: 6px 12px; cursor: pointer; }
.filters button[aria-pressed="true"] { background: var(--teal); color: #fff; border-color: var(--teal); }
.failure, .contract-item, .snapshot-item { background: var(--card); border: 1px solid #f3c7c3; border-left: 4px solid var(--fail); border-radius: 12px; padding: 14px 16px; margin: 0 0 12px; }
.contract-item, .snapshot-item.ok { border-color: var(--line); border-left-color: var(--teal); }
.failure h3, .contract-item h3, .snapshot-item h3 { margin: 0 0 8px; font-size: 15px; }
.assertions, .health, .contract-item ul { margin: 8px 0; padding-left: 18px; }
.error { color: var(--fail); margin: 0 0 8px; }
.row-line, .muted, .empty { color: var(--muted); }
.excerpt-label { margin: 12px 0 4px; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
pre.excerpt { margin: 0; background: #f6f8fa; border-radius: 8px; padding: 10px 12px; overflow: auto; max-height: 280px; white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 12px; }
table { width: 100%; border-collapse: collapse; background: var(--card); border-radius: 12px; overflow: hidden; }
th { text-align: left; font-size: 11px; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); padding: 8px 10px; border-bottom: 1px solid var(--line); }
td { padding: 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
.badge { display: inline-block; font-size: 11px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; border-radius: 999px; padding: 2px 8px; }
.badge.pass { background: var(--pass-bg); color: var(--pass); }
.badge.fail { background: var(--fail-bg); color: var(--fail); }
.badge.flaky { background: var(--warn-bg); color: var(--warn); }
.badge.slow { background: var(--slow-bg); color: var(--slow); }
body[data-show="failed"] tr.outcome-pass { display: none; }
`;

const CI_REPORT_JS = `
(function () {
  var buttons = document.querySelectorAll('[data-filter]');
  function apply(mode) {
    document.body.setAttribute('data-show', mode);
    for (var i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-filter') === mode;
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener('click', function () {
      apply(this.getAttribute('data-filter') || 'all');
    });
  }
})();
`;
