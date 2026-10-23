// Puffin — CLI report rendering (vscode-free). Pro.
import { RunnerItemResult, RunnerRunReport, dataIterations, itemFailed } from './runner';
import { contractSummaryLines } from './contract';
import { snapshotSummaryLines } from './snapshot';

export function exitCodeFor(report: RunnerRunReport): 0 | 1 {
  return report.errors > 0 || report.failed > 0 ? 1 : 0;
}

export function reportToJson(report: RunnerRunReport): string {
  return JSON.stringify(report, null, 2);
}

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** JUnit XML: one testsuite, one testcase per request per iteration. Data iterations are named `Request [iter N]`. */
export function reportToJUnit(report: RunnerRunReport): string {
  const total = report.items.length;
  const failures = report.items.filter(it => (it.tests || []).some(t => !t.pass)).length;
  const errors = report.items.filter(it => !!it.result.error).length;
  const timeSec = (report.totalMs / 1000).toFixed(3);
  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<testsuite name="${escXml(report.collectionName)}" tests="${total}" failures="${failures}" errors="${errors}" time="${timeSec}" timestamp="${new Date(report.startedAt).toISOString()}">`
  );
  for (const it of report.items) {
    const t = (it.durationMs / 1000).toFixed(3);
    const caseName = it.iteration ? `${it.name} [iter ${it.iteration}]` : it.name;
    lines.push(`  <testcase classname="${escXml(report.collectionName)}" name="${escXml(caseName)}" time="${t}">`);
    if (it.result.error) {
      lines.push(`    <error message="${escXml(it.result.error.slice(0, 500))}"><![CDATA[${it.result.error}]]></error>`);
    }
    for (const test of it.tests || []) {
      if (!test.pass) {
        const msg = test.error ? `${test.name}: ${test.error}` : test.name;
        lines.push(`    <failure message="${escXml(msg.slice(0, 500))}"><![CDATA[${msg}]]></failure>`);
      }
    }
    if (it.logs.length) {
      lines.push(`    <system-out><![CDATA[${it.logs.join('\n').slice(0, 4000)}]]></system-out>`);
    }
    lines.push(`  </testcase>`);
  }
  lines.push(`</testsuite>`);
  return lines.join('\n');
}

/** One line per data-file iteration: pass/fail, status, time, and failed findings. */
export function iterationSummaryLines(report: RunnerRunReport): string[] {
  const groups = dataIterations(report);
  if (!groups) return [];
  let passed = 0;
  let failed = 0;
  const lines: string[] = [];
  for (const group of groups) {
    const bad = group.items.some(itemFailed);
    if (bad) failed++;
    else passed++;
    const status = group.items.map(statusToken).join(' ');
    const time = group.items.reduce((sum, item) => sum + item.durationMs, 0);
    const findings = group.items.flatMap(findingTexts).join('; ');
    lines.push(`  iter ${group.iteration}  ${bad ? 'fail' : 'pass'}  ${status}  ${time}ms${findings ? `  ${findings}` : ''}`);
  }
  return [`Iterations: ${groups.length}  Passed: ${passed}  Failed: ${failed}`, ...lines];
}

export function reportToSummary(report: RunnerRunReport): string {
  const secs = (report.totalMs / 1000).toFixed(1);
  const lines = [
    `Collection: ${report.collectionName}`,
    `Items: ${report.items.length}  Passed assertions: ${report.passed}  Failed: ${report.failed}  Errors: ${report.errors}`,
    `Time: ${secs}s`,
    ...iterationSummaryLines(report),
    ...contractSummaryLines(report.items),
    ...snapshotSummaryLines(report.items)
  ];
  return lines.join('\n');
}

function statusToken(item: RunnerItemResult): string {
  if (item.result.error || !item.result.response) return 'error';
  return String(item.result.response.status);
}

function findingTexts(item: RunnerItemResult): string[] {
  return (item.tests || [])
    .filter(test => !test.pass)
    .map(test => (test.error ? `${test.name}: ${test.error}` : test.name));
}
