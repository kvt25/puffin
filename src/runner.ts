import { TLRequest, TLFolder, TLCollection, isFolder } from './models';
import { SendResult, SendOptions } from './sender';
import { dispatchRequest } from './senders';
import { VarEngine, ResolvedVars } from './vars';
import { runScripts, ScriptContextResult } from './sandbox';
import { prepareRequest, varsWithInheritance } from './inherit';
import { evaluateSavedAssertions } from './assertions';
import { checkContract, contractAssertionRows } from './contract';
import { applyExtractWrites, collectExtractWrites } from './extract';
import { diffSnapshot, headerNamesFor, snapshotAssertion } from './snapshot';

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

/** One failed request, with the data row that produced it when the run was data-driven. */
export interface RerunItem {
  requestId: string;
  dataRow?: Record<string, string>;
}

export interface RunnerRunOptions {
  iterationCount?: number;
  delayMs?: number;
  /**
   * Data-driven rows (CSV/JSON). Each row is one iteration.
   * Columns overlay environment and collection variables for that iteration only
   * and are not written back to the session or the saved environment. Pro.
   */
  dataRows?: Record<string, string>[];
  /** When set, only these request ids run. Ignored when `onlyItems` is set. */
  onlyRequestIds?: string[];
  /** Re-run specific request/row pairs. Each entry is its own iteration. */
  onlyItems?: RerunItem[];
  /** Collection used to inherit auth, headers, and variables. */
  collection?: TLCollection;
  /** OpenAPI document. When set, drift findings are failed assertions. Pro. */
  contract?: { document: any };
  /** Compare each response with the snapshot pinned on that request. Drift is a failed test. */
  snapshot?: boolean;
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
   * Without a data file, variable writes from scripts and extracts persist across
   * requests and iterations in the run.
   * With a data file, each row is an isolated iteration: columns win over
   * environment and collection variables for that iteration, extracts and scripts
   * still chain to later requests in the same iteration, and the next row starts
   * from the original environment again. Row values are not persisted.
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
    const delay = runOpts.delayMs ?? delayMs;
    const passes = planPasses(selected, order, dataRows, runOpts.onlyItems, runOpts.iterationCount ?? iterationCount);
    const baseVars = new Map(resolved.vars);
    const sharedSession = new Map(resolved.vars);
    const collectionSnapshot = passes.some(pass => pass.row) && runOpts.collection
      ? (runOpts.collection.variables || []).map(variable => ({ ...variable }))
      : undefined;

    outer:
    for (const pass of passes) {
      const sessionVars = pass.row ? new Map(baseVars) : sharedSession;
      if (pass.row && runOpts.collection && collectionSnapshot) {
        runOpts.collection.variables = collectionSnapshot.map(variable => ({ ...variable }));
      }
      for (let i = 0; i < pass.requests.length; i++) {
        if (this.aborted) break outer;
        const stored = pass.requests[i];
        const prepared = runOpts.collection ? prepareRequest(runOpts.collection, stored) : { request: stored, inheritedVars: [] as { key: string; value: string }[] };
        const req = prepared.request;
        const progress: RunnerProgress = {
          index: i + 1, total: pass.requests.length, name: req.name,
          iteration: pass.iteration, iterationTotal: passes.length
        };
        for (const fn of this.progressListeners) fn(progress);

        const tItem = Date.now();
        const inherited = prepared.inheritedVars;
        let perReqVars = viewVars(sessionVars, inherited, pass.row);
        let varEngineView: VarEngine = VarEngine.withStaticMap(perReqVars);

        const sendOpts: SendOptions = {
          ...baseOpts,
          vars: perReqVars,
          varEngine: varEngineView,
          signal: this.controller!.signal,
          requestId: stored.id
        };

        // pre-request scripts may mutate vars. Data columns are re-applied afterwards
        // so a script write cannot outrank the row for this send.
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
            absorbVars(sessionVars, pre);
            perReqVars = viewVars(sessionVars, inherited, pass.row);
            varEngineView = VarEngine.withStaticMap(perReqVars);
            sendOpts.vars = perReqVars;
            sendOpts.varEngine = varEngineView;
            if (runOpts.onScriptVars) await runOpts.onScriptVars(resolved.env?.id, pre.setVars, pre.unsetVars, pre.setGlobals);
          } catch (e: any) {
            report.items.push({
              requestId: req.id, name: req.name,
              result: { request: { method: req.method, url: req.url, headers: {} }, error: `Pre-request script error: ${e.message}`, timeline: [] },
              logs: preLogs, durationMs: Date.now() - tItem,
              iteration: pass.iteration, dataRowIndex: pass.dataRowIndex, dataRow: pass.row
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

        if (runOpts.snapshot && (stored.protocol || 'http') === 'http' && stored.snapshot) {
          if (res.response) {
            const diff = diffSnapshot(
              stored.snapshot,
              {
                status: res.response.status,
                headers: res.response.headers,
                body: res.response.bodyText || ''
              },
              stored.snapshotIgnore,
              headerNamesFor(stored)
            );
            testOut = [...testOut, snapshotAssertion(diff)];
          } else {
            testOut = [...testOut, { name: 'snapshot', pass: false, error: 'no response' }];
          }
        }

        const passed = testOut.filter(t => t.pass).length;
        const failedTests = testOut.length - passed;
        report.items.push({
          requestId: stored.id, name: req.name, result: res,
          tests: testOut, logs: [...preLogs, ...testLogs],
          durationMs: Date.now() - tItem,
          iteration: pass.iteration, dataRowIndex: pass.dataRowIndex, dataRow: pass.row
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

export function itemFailed(item: RunnerItemResult): boolean {
  const testsFailed = (item.tests || []).some(test => !test.pass);
  const httpFail = !(item.tests || []).length && !!item.result.response && item.result.response.status >= 400;
  return !!item.result.error || testsFailed || httpFail;
}

export function failedRequestIds(report: RunnerRunReport): string[] {
  return [...new Set(report.items.filter(itemFailed).map(item => item.requestId))];
}

/** Data-file iterations in order. Undefined when the run did not use a data file. */
export function dataIterations(report: RunnerRunReport): { iteration: number; items: RunnerItemResult[] }[] | undefined {
  if (!report.items.some(item => item.dataRow)) return undefined;
  const groups = new Map<number, RunnerItemResult[]>();
  for (const item of report.items) {
    const n = item.iteration ?? 1;
    const list = groups.get(n) || [];
    list.push(item);
    groups.set(n, list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([iteration, items]) => ({ iteration, items }));
}

/** Failed requests, plus the data rows to send again when the run used a data file. */
export function failedRerunPlan(report: RunnerRunReport): { requestIds: string[]; items?: RerunItem[] } {
  const failed = report.items.filter(itemFailed);
  const requestIds = [...new Set(failed.map(item => item.requestId))];
  if (!failed.some(item => item.dataRow)) return { requestIds };
  return {
    requestIds,
    items: failed.map(item => ({
      requestId: item.requestId,
      dataRow: item.dataRow ? { ...item.dataRow } : undefined
    }))
  };
}

interface RunPass {
  row?: Record<string, string>;
  requests: TLRequest[];
  iteration: number;
  dataRowIndex?: number;
}

function planPasses(
  selected: TLRequest[],
  order: TLRequest[],
  dataRows: Record<string, string>[] | undefined,
  onlyItems: RerunItem[] | undefined,
  iterationCount: number
): RunPass[] {
  if (onlyItems?.length) {
    const passes: RunPass[] = [];
    for (const item of onlyItems) {
      const req = order.find(candidate => candidate.id === item.requestId);
      if (!req) continue;
      const iteration = passes.length + 1;
      passes.push({
        row: item.dataRow,
        requests: [req],
        iteration,
        dataRowIndex: item.dataRow ? iteration - 1 : undefined
      });
    }
    return passes;
  }
  const iterations = dataRows ? dataRows.length : Math.max(1, iterationCount);
  const passes: RunPass[] = [];
  for (let iter = 0; iter < iterations; iter++) {
    passes.push({
      row: dataRows?.[iter],
      requests: selected,
      iteration: iter + 1,
      dataRowIndex: dataRows ? iter : undefined
    });
  }
  return passes;
}

/** Environment and collection values, then the data row on top. The row is not written into `session`. */
function viewVars(
  session: Map<string, string>,
  inherited: { key: string; value: string; enabled?: boolean }[],
  row?: Record<string, string>
): Map<string, string> {
  const layered = varsWithInheritance(session, inherited);
  if (!row) return layered;
  const next = new Map(layered);
  for (const [key, value] of Object.entries(row)) {
    if (!key) continue;
    next.set(key, value ?? '');
  }
  return next;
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
