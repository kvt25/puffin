import * as vscode from 'vscode';
import { RunnerRunReport, RerunItem } from './runner';
import { renderRunnerReportHtml } from './runnerReportHtml';

export function showRunnerReport(
  report: RunnerRunReport,
  onRerunFailed?: (ids: string[], items?: RerunItem[]) => void,
  health?: Record<string, { flaky: boolean; slow: boolean }>
): void {
  const panel = vscode.window.createWebviewPanel(
    'puffin.runnerReport',
    `Runner · ${report.collectionName}`,
    vscode.ViewColumn.One,
    { enableScripts: true }
  );
  panel.webview.onDidReceiveMessage(message => {
    if (message?.type !== 'rerun-failed' || !Array.isArray(message.ids)) return;
    const items = Array.isArray(message.items)
      ? message.items
        .filter((item: { requestId?: unknown }) => item && typeof item.requestId === 'string')
        .map((item: { requestId: string; dataRow?: Record<string, string> }) => ({
          requestId: item.requestId,
          dataRow: item.dataRow && typeof item.dataRow === 'object' ? item.dataRow : undefined
        }))
      : undefined;
    onRerunFailed?.(message.ids.map(String), items);
  });
  panel.webview.html = renderRunnerReportHtml(report, health);
}
