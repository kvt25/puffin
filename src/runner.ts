import { TLRequest, TLFolder, TLCollection, isFolder } from './models';
import { SendResult, SendOptions } from './sender';
import { dispatchRequest } from './senders';
import { VarEngine, ResolvedVars } from './vars';
import { runScripts, ScriptContextResult } from './sandbox';
import { prepareRequest, varsWithInheritance } from './inherit';
import { evaluateSavedAssertions } from './assertions';
import { checkContract, contractAssertionRows } from './contract';
import { applyExtractWrites, collectExtractWrites } from './extract';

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
  /** When set, only these request ids run. */
  onlyRequestIds?: string[];
  /** Collection used to inherit auth, headers, and variables. */
  collection?: TLCollection;
  /** OpenAPI document. When set, drift findings are failed assertions. Pro. */
  contract?: { document: any };
  /** Persist pm.environment.set / unset onto the active or linked environment. */
  onScriptVars?: (
    envId: string | undefined,
    setVars: Record<string, string>,
    unsetVars: string[],
    setGlobals: Record<string, string>
  ) => Promise<void>;
  /** Persist collection-scoped extract writes onto the collection variable list. */
  onCollectionVars?: (setVars: Record<string, string>) => Promise<void>;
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
    const only = runOpts.onlyRequestIds?.length ? new Set(runOpts.onlyRequestIds) : undefined;
    const selected = only ? order.filter(req => only.has(req.id)) : order;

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
      for (let i = 0; i < selected.length; i++) {
        if (this.aborted) break outer;
        const stored = selected[i];
        const prepared = runOpts.collection ? prepareRequest(runOpts.collection, stored) : { request: stored, inheritedVars: [] as { key: string; value: string }[] };
        const req = prepared.request;
        const progress: RunnerProgress = {
          index: i + 1, total: selected.length, name: req.name,
          iteration: iter + 1, iterationTotal: iterations
        };
        for (const fn of this.progressListeners) fn(progress);

        const tItem = Date.now();

        // fresh per-request view over the shared session vars
        const perReqVars = varsWithInheritance(sessionVars, prepared.inheritedVars);
        const varEngineView: VarEngine = VarEngine.withStaticMap(perReqVars);

        const sendOpts: SendOptions = {
          ...baseOpts,
          vars: perReqVars,
          varEngine: varEngineView,
          signal: this.controller.signal,
          requestId: stored.id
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
            absorbVars(perReqVars, pre);
            absorbVars(sessionVars, pre);
            if (runOpts.onScriptVars) await runOpts.onScriptVars(resolved.env?.id, pre.setVars, pre.unsetVars, pre.setGlobals);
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
            absorbVars(perReqVars, after);
            absorbVars(sessionVars, after);
            if (runOpts.onScriptVars) await runOpts.onScriptVars(resolved.env?.id, after.setVars, after.unsetVars, after.setGlobals);
          } catch (e: any) {
            testOut = [{ name: '(script)', pass: false, error: e.message }];
          }
        }

        if (stored.assertions?.length) {
          const extra = res.response
            ? evaluateSavedAssertions(res.response.status, res.response.bodyText, stored.assertions)
            : evaluateSavedAssertions(undefined, undefined, stored.assertions);
          testOut = [...testOut, ...extra];
        }

        if (res.response && stored.extracts?.length) {
          try {
            const writes = collectExtractWrites(stored.extracts, {
              headers: res.response.headers,
              bodyText: res.response.bodyText
            });
            const buckets = applyExtractWrites(sessionVars, runOpts.collection, writes);
            for (const [key, value] of Object.entries(buckets.environment)) perReqVars.set(key, value);
            if (runOpts.onScriptVars && Object.keys(buckets.environment).length) {
              await runOpts.onScriptVars(resolved.env?.id, buckets.environment, [], {});
            }
            if (runOpts.onCollectionVars && Object.keys(buckets.collection).length) {
              await runOpts.onCollectionVars(buckets.collection);
            }
          } catch (e: any) {
            testOut = [...testOut, { name: 'extract', pass: false, error: e.message || String(e) }];
          }
        }

        if (runOpts.contract && res.response && (stored.protocol || 'http') === 'http') {
          const check = checkContract(runOpts.contract.document, {
            method: stored.method,
            urlTemplate: stored.url,
            url: res.request.url,
            status: res.response.status,
            headers: res.response.headers,
            bodyText: res.response.bodyText
          });
          res.contract = check;
          testOut = [...testOut, ...contractAssertionRows(check)];
        }

        const passed = testOut.filter(t => t.pass).length;
        const failedTests = testOut.length - passed;
        report.items.push({
          requestId: stored.id, name: req.name, result: res,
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

export function failedRequestIds(report: RunnerRunReport): string[] {
  const ids: string[] = [];
  for (const item of report.items) {
    const testsFailed = (item.tests || []).some(test => !test.pass);
    const httpFail = !(item.tests || []).length && !!item.result.response && item.result.response.status >= 400;
    if (item.result.error || testsFailed || httpFail) ids.push(item.requestId);
  }
  return [...new Set(ids)];
}

function absorbVars(target: Map<string, string>, result: ScriptContextResult): void {
  for (const key of result.unsetVars || []) target.delete(key);
  for (const [key, value] of Object.entries(result.setVars)) target.set(key, value);
  for (const [key, value] of Object.entries(result.setGlobals)) target.set(key, value);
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
