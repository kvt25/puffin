import { TLRequest, TLFolder, isFolder } from './models';
import { SendResult, SendOptions } from './sender';
import { dispatchRequest } from './senders';
import { VarEngine, ResolvedVars } from './vars';
import { runScripts } from './sandbox';

export interface RunnerItemResult {
  requestId: string;
  name: string;
  result: SendResult;
  tests?: { name: string; pass: boolean; error?: string }[];
  logs: string[];
  durationMs: number;
  iteration?: number;
  dataRowIndex?: number;
  dataRow?: Record<string, string>;
}

export interface RunnerRunReport {
  collectionName: string;
  startedAt: number;
  finishedAt: number;
  items: RunnerItemResult[];
  passed: number;
  failed: number;
  errors: number;
  totalMs: number;
}

export type RunnerProgress = {
  index: number; total: number; name: string;
  iteration?: number; iterationTotal?: number;
};

export interface RunnerRunOptions {
  iterationCount?: number;
  delayMs?: number;
  /** Data-driven rows (CSV/JSON); each row becomes one iteration merged into vars. Pro. */
  dataRows?: Record<string, string>[];
}

export class CollectionRunner {
  private aborted = false;
  private controller: AbortController | null = null;
  private progressListeners = new Set<(p: RunnerProgress) => void>();
  readonly onProgress = (listener: (p: RunnerProgress) => void): { dispose(): void } => {
    this.progressListeners.add(listener);
    return { dispose: () => { this.progressListeners.delete(listener); } };
  };

  abort(): void {
    this.aborted = true;
    try { this.controller?.abort(); } catch { /* ignore */ }
  }

  /**
   * Run every request in a collection (folders flattened depth-first).
   * Variable writes from pre-request scripts persist across requests within the run.
   * When dataRows is provided, each row is one iteration merged into session vars (Pro).
   */
  async run(
    collectionName: string,
    root: TLFolder,
    baseOpts: Omit<SendOptions, 'vars' | 'signal'>,
    resolved: ResolvedVars,
    secretGet: (id: string) => Promise<string | undefined>,
    iterationCount = 1,
    delayMs = 0,
    runOpts: RunnerRunOptions = {}
  ): Promise<RunnerRunReport> {
    const order: TLRequest[] = [];
    const flatten = (f: TLFolder) => {
      for (const ch of f.children) {
        if (isFolder(ch)) flatten(ch);
        else order.push(ch);
      }
    };
    flatten(root);

    const report: RunnerRunReport = {
      collectionName, startedAt: Date.now(), finishedAt: 0,
      items: [], passed: 0, failed: 0, errors: 0, totalMs: 0
    };

    this.controller = new AbortController();
    const dataRows = runOpts.dataRows && runOpts.dataRows.length ? runOpts.dataRows : undefined;
    const iterations = dataRows ? dataRows.length : Math.max(1, runOpts.iterationCount ?? iterationCount);
    const delay = runOpts.delayMs ?? delayMs;

    const sessionVars = new Map(resolved.vars); // mutable copy shared across the run

    outer:
    for (let iter = 0; iter < iterations; iter++) {
      const row = dataRows?.[iter];
      if (row) {
        for (const [k, v] of Object.entries(row)) sessionVars.set(k, v);
      }
      for (let i = 0; i < order.length; i++) {
        if (this.aborted) break outer;
        const req = order[i];
        const progress: RunnerProgress = {
          index: i + 1, total: order.length, name: req.name,
          iteration: iter + 1, iterationTotal: iterations
        };
        for (const fn of this.progressListeners) fn(progress);

        const tItem = Date.now();

        // fresh per-request view over the shared session vars
        const perReqVars: Map<string, string> = new Map(sessionVars);
        const varEngineView: VarEngine = VarEngine.withStaticMap(perReqVars);

        const sendOpts: SendOptions = {
          ...baseOpts,
          vars: perReqVars,
          varEngine: varEngineView,
          signal: this.controller.signal
        };

        // pre-request scripts may mutate vars
        const preCodes = (req.scripts?.preRequest || []).map(s => s.code);
        let preLogs: string[] = [];
        if (preCodes.length) {
          try {
            const draft = await draftFor(req, perReqVars, varEngineView);
            const pre = await runScripts({
              preRequestCode: preCodes,
              vars: { env: resolved.env, vars: perReqVars },
              requestDraft: draft
            });
            preLogs = pre.console;
            for (const [k, v] of Object.entries(pre.setVars)) perReqVars.set(k, v);
            for (const [k, v] of Object.entries(pre.setGlobals)) perReqVars.set(k, v);
          } catch (e: any) {
            report.items.push({
              requestId: req.id, name: req.name,
              result: { request: { method: req.method, url: req.url, headers: {} }, error: `Pre-request script error: ${e.message}`, timeline: [] },
              logs: preLogs, durationMs: Date.now() - tItem,
              iteration: iter + 1, dataRowIndex: row ? iter : undefined, dataRow: row
            });
            report.errors++;
            continue;
          }
        }

        const res = await dispatchRequest(req, sendOpts);

        // test scripts
        let testOut: { name: string; pass: boolean; error?: string }[] = [];
        let testLogs: string[] = [];
        const testCodes = (req.scripts?.test || []).map(s => s.code);
        if (testCodes.length && res.response) {
          try {
            const after = await runScripts({
              testCode: testCodes,
              vars: { env: resolved.env, vars: perReqVars },
              requestDraft: await draftFor(req, perReqVars, varEngineView),
              response: {
                status: res.response.status,
                statusText: res.response.statusText,
                headers: res.response.headers,
                bodyText: res.response.bodyText,
                timeMs: res.response.timeMs,
                sizeBytes: res.response.sizeBytes
              }
            });
            testOut = after.tests;
            testLogs = after.console;
            for (const [k, v] of Object.entries(after.setVars)) sessionVars.set(k, v);
          } catch (e: any) {
            testOut = [{ name: '(script)', pass: false, error: e.message }];
          }
        }

        const passed = testOut.filter(t => t.pass).length;
        const failedTests = testOut.length - passed;
        report.items.push({
          requestId: req.id, name: req.name, result: res,
          tests: testOut, logs: [...preLogs, ...testLogs],
          durationMs: Date.now() - tItem,
          iteration: iter + 1, dataRowIndex: row ? iter : undefined, dataRow: row
        });
        if (res.error) report.errors++;
        else { report.passed += passed; report.failed += failedTests; }

        if (delay > 0) await new Promise(r => setTimeout(r, delay));

        // persist script-set variables into the caller-visible map too
        for (const [k, v] of Object.entries(Object.fromEntries(sessionVars))) resolved.vars.set(k, v);
      }
    }

    report.finishedAt = Date.now();
    report.totalMs = report.finishedAt - report.startedAt;
    return report;
  }
}

async function draftFor(req: TLRequest, vars: Map<string, string>, engine: VarEngine) {
  const url = engine.substitute(req.url, vars);
  const headers: Record<string, string> = {};
  for (const h of engine.substituteAll(req.headers, vars)) {
    if (h.enabled !== false && h.key) headers[h.key.toLowerCase()] = h.value ?? '';
  }
  const bodyMode = req.body?.mode || 'none';
  const bodyText = bodyMode === 'none' ? undefined :
    bodyMode === 'form'
      ? new URLSearchParams(engine.substituteAll(req.body?.form, vars).filter(r => r.enabled !== false).map((r): [string, string] => [r.key, r.value ?? ''])).toString()
      : engine.substitute(req.body?.text || '', vars);
  return { url, method: req.method, headers, bodyText, bodyMode };
}
