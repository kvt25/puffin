#!/usr/bin/env node
// Puffin CLI (Pro) — run collections in CI.
// vscode-free: reuses Store, VarEngine, CollectionRunner, sender, sandbox.
//
// Usage:
//   puffin run --collection <name|id> [--folder <name|id>] [--env <name|id>]
//     [--data rows.csv|rows.json] [--iterations N] [--delay ms]
//     [--timeout ms] [--no-follow-redirects] [--no-cookies]
//     [--data-file ./puffin-data.json|--data-dir ./puffin-data]
//     [--junit report.xml] [--json report.json] [--html-report report.html]
//     [--contract [openapi.json]]
//     [--snapshot] [--update-snapshots]
//     [--license-key TL-...]  (or PUFFIN_LICENSE env)
// Env:
//   PUFFIN_DATA / PUFFIN_DATA_DIR, PUFFIN_LICENSE,
//   PUFFIN_WORKER_URL, PUFFIN_TIMEOUT

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Store } from './store';
import { TLFolder, isFolder } from './models';
import { SingleFileAdapter, DirectoryAdapter, PersistenceAdapter, DEFAULT_DATA_FILENAME } from './storage';
import { VarEngine } from './vars';
import { CookieJar, KeyValueStore, loadTlsSettings } from './sender';
import { CollectionRunner, RunnerItemResult, RunnerRunReport } from './runner';
import { loadDataRows } from './dataFile';
import { reportToHtml } from './ciReportHtml';
import { exitCodeFor, reportToJUnit, reportToJson, reportToSummary } from './runnerReportCli';
import { captureSnapshot, folderHasSnapshot, headerNamesFor } from './snapshot';
import { RunHistoryStore, RUN_HISTORY_FILENAME, clampRunHistoryLimit, formatHealthReport } from './runHistory';
import { validateViaWorker, validateOfflineDevKey } from './licenseCore';
import { loadOpenApiText, resolveSpecPath } from './contract';

class FileKeyValueStore implements KeyValueStore {
  constructor(private readonly file: string) {}
  private async readAll(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
    } catch {
      return {};
    }
  }
  async get(key: string): Promise<string | undefined> {
    return (await this.readAll())[key];
  }
  async store(key: string, value: string): Promise<void> {
    const all = await this.readAll();
    all[key] = value;
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.writeFile(this.file, JSON.stringify(all, null, 2), 'utf8');
  }
}

function argValue(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1);
    }
  }
  return undefined;
}

function hasFlag(args: string[], names: string[]): boolean {
  return args.some(a => names.includes(a));
}

/** `--contract` uses the collection link. `--contract <file>` and `--contract=<file>` pick a document. */
function contractArg(args: string[]): { enabled: boolean; file?: string } {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--contract') {
      const next = args[i + 1];
      if (next && !next.startsWith('--')) return { enabled: true, file: next };
      return { enabled: true };
    }
    if (arg.startsWith('--contract=')) return { enabled: true, file: arg.slice('--contract='.length) };
  }
  return { enabled: false };
}

function printHelp(): void {
  // eslint-disable-next-line no-console
  console.log(`puffin (Pro) — collection runner for CI

Usage:
  puffin run --collection <name|id> [options]

Options:
  --collection <name|id>   Collection to run (required)
  --folder <name|id>       Run one folder instead of the whole collection
  --env <name|id>          Environment to use
  --data <file.csv|json>   One iteration per CSV or JSON row. Columns override
                           environment and collection variables for that
                           iteration only and are not saved.
  --iterations <n>         Iterations when --data is not used (default 1)
  --delay <ms>             Delay between requests (default 0)
  --timeout <ms>           Request timeout (default 30000)
  --no-follow-redirects    Disable redirect following
  --no-cookies             Disable cookie jar
  --insecure               Skip TLS certificate verification
  --ca <file>              PEM CA bundle
  --cert <file>            Client certificate (PEM) for mTLS
  --key <file>             Client private key (PEM). Passphrase: PUFFIN_CERT_PASSPHRASE
  --data-file <path>       Single-file data path (default ./puffin-data.json, or PUFFIN_DATA)
  --data-dir <path>        Multi-file directory (or PUFFIN_DATA_DIR)
  --junit <path>           Write JUnit XML report
  --json <path>            Write JSON report
  --html-report <path>     Write one self-contained HTML report
  --run-history <path>     Record run history (default: <data-dir>/run-history.json)
  --run-history-limit <n>  Results kept per request (default 50)
  --report-flaky           Print flaky and slow requests (does not change the exit code)
  --contract [<file>]      Fail when responses drift from an OpenAPI 3 spec.
                           Omit the file to use the spec linked on the collection.
  --snapshot               Compare each response with the snapshot pinned on
                           that request. Exit 1 on drift. Requests with no
                           snapshot are skipped. Exit 1 when none are pinned.
  --update-snapshots       Re-pin snapshots from this run. Does not fail on
                           drift. With --data, the last row is stored.
  --license-key <key>      Pro license key (or PUFFIN_LICENSE)
  --worker-url <url>       License worker URL (or PUFFIN_WORKER_URL)
  -h, --help               Show this help

Auth:
  Client credentials and AWS SigV4 run here. Tokens are cached per data file
  and refreshed before they expire. Authorization code (PKCE) is editor-only.
  Secrets are {{variables}} or PUFFIN_SECRETS_FILE (ref id -> value), not
  plain text in the data file. --html-report redacts those secrets and
  Authorization headers.

Exit code is 1 when any assertion fails, any request errors, --contract finds drift, or --snapshot finds drift.
--update-snapshots re-pins and does not fail the run for snapshot drift.
--report-flaky never changes that code.`);
}

async function checkLicense(licenseKey: string, workerUrl: string): Promise<void> {
  if (!licenseKey) {
    throw new Error('Puffin CLI is a Pro feature. Provide --license-key or PUFFIN_LICENSE.');
  }
  if (!workerUrl) {
    const dev = validateOfflineDevKey(licenseKey);
    if (dev?.valid) return;
    throw new Error('No license worker configured (--worker-url / PUFFIN_WORKER_URL). Use a PF-TEST-* key for local dev.');
  }
  const instanceId = `cli-${os.hostname()}-${process.pid}`;
  const res = await validateViaWorker(workerUrl, 'validate', licenseKey, instanceId);
  if (!res.valid) throw new Error(`License check failed: ${res.error || 'invalid key'}`);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return 0;
  }
  if (cmd !== 'run') {
    // eslint-disable-next-line no-console
    console.error(`Unknown command: ${cmd}\n`);
    printHelp();
    return 2;
  }

  const collectionSel = argValue(argv, ['--collection', '-c']);
  const folderSel = argValue(argv, ['--folder']);
  if (!collectionSel) {
    // eslint-disable-next-line no-console
    console.error('Missing --collection <name|id>\n');
    printHelp();
    return 2;
  }
  const envSel = argValue(argv, ['--env', '-e']);
  const dataFile = argValue(argv, ['--data']);
  const iterations = Math.max(1, Number(argValue(argv, ['--iterations']) || '1') || 1);
  const delayMs = Math.max(0, Number(argValue(argv, ['--delay']) || '0') || 0);
  const timeoutMs = Math.max(1000, Number(argValue(argv, ['--timeout']) || process.env.PUFFIN_TIMEOUT || '30000') || 30000);
  const followRedirects = !hasFlag(argv, ['--no-follow-redirects']);
  const rememberCookies = !hasFlag(argv, ['--no-cookies']);
  const insecure = hasFlag(argv, ['--insecure', '-k']);
  const junitPath = argValue(argv, ['--junit']);
  const jsonPath = argValue(argv, ['--json']);
  const htmlReportPath = argValue(argv, ['--html-report']);
  const reportFlaky = hasFlag(argv, ['--report-flaky']);
  const compareSnapshots = hasFlag(argv, ['--snapshot']);
  const updateSnapshots = hasFlag(argv, ['--update-snapshots']);
  const runHistoryLimit = clampRunHistoryLimit(argValue(argv, ['--run-history-limit']));
  const contractSel = contractArg(argv);
  const licenseKey = argValue(argv, ['--license-key']) || process.env.PUFFIN_LICENSE || '';
  const workerUrl = argValue(argv, ['--worker-url']) || process.env.PUFFIN_WORKER_URL || '';

  await checkLicense(licenseKey, workerUrl);

  const dataDir = argValue(argv, ['--data-dir']) || process.env.PUFFIN_DATA_DIR || '';
  const dataFilePath = argValue(argv, ['--data-file']) || process.env.PUFFIN_DATA || `./${DEFAULT_DATA_FILENAME}`;
  const historyFile = resolveRunHistoryPath(dataDir, argValue(argv, ['--run-history']));
  const runHistory = new RunHistoryStore({ filePath: historyFile, limit: runHistoryLimit, gitignore: true });
  if (historyFile) await runHistory.load();
  const adapter: PersistenceAdapter = dataDir
    ? new DirectoryAdapter(() => path.resolve(dataDir))
    : new SingleFileAdapter(() => path.resolve(dataFilePath));

  const store = new Store(adapter);

  // CLI secrets: read from PUFFIN_SECRETS_FILE (JSON map refId->value) if present.
  const secretsFile = process.env.PUFFIN_SECRETS_FILE || '';
  let secretsMap: Record<string, string> = {};
  if (secretsFile) {
    try {
      secretsMap = JSON.parse(await fs.promises.readFile(secretsFile, 'utf8'));
    } catch { /* ignore */ }
  }
  const kvFile = cliKvPath(dataDir || dataFilePath);
  const kv = new FileKeyValueStore(kvFile);
  const secretGet = async (id: string): Promise<string | undefined> => secretsMap[id] ?? await kv.get(`secret:${id}`);
  const secretSet = async (id: string, value: string): Promise<void> => {
    secretsMap[id] = value;
    await kv.store(`secret:${id}`, value);
    if (secretsFile) await fs.promises.writeFile(secretsFile, JSON.stringify(secretsMap, null, 2), 'utf8');
  };
  const secretDelete = async (id: string): Promise<void> => {
    delete secretsMap[id];
    await kv.store(`secret:${id}`, '');
    if (secretsFile) await fs.promises.writeFile(secretsFile, JSON.stringify(secretsMap, null, 2), 'utf8');
  };
  store.setAuthVault({ get: secretGet, set: async (id, value) => { await secretSet(id, value); } });
  await store.load();
  await store.protectAuthSecrets();

  const col = store.collections.find(c => c.id === collectionSel || c.name === collectionSel);
  if (!col) {
    // eslint-disable-next-line no-console
    console.error(`Collection not found: ${collectionSel}`);
    return 2;
  }
  let root = col.root;
  if (folderSel) {
    const located = store.findFolder(folderSel);
    const byName = findFolderByName(col.root, folderSel);
    const folder = located && located.col.id === col.id ? located.folder : byName;
    if (!folder) {
      // eslint-disable-next-line no-console
      console.error(`Folder not found in ${col.name}: ${folderSel}`);
      return 2;
    }
    root = folder;
  }

  let envId: string | null = store.activeEnvironmentId;
  if (envSel) {
    const env = store.environments.find(e => e.id === envSel || e.name === envSel);
    if (!env) {
      // eslint-disable-next-line no-console
      console.error(`Environment not found: ${envSel}`);
      return 2;
    }
    envId = env.id;
  }

  const cookieJar = new CookieJar(kv);
  if (rememberCookies) await cookieJar.load();

  const engine = new VarEngine(() => store.environments, secretGet, () => envId);
  const resolved = await engine.resolve(col.envIds.length ? col.envIds : null);

  let dataRows: Record<string, string>[] | undefined;
  if (dataFile) {
    // The CLI license check above is the Pro gate, same as every other `puffin run` flag.
    dataRows = await loadDataRows(path.resolve(dataFile));
    if (!dataRows.length) {
      // eslint-disable-next-line no-console
      console.error(`Data file has no rows: ${dataFile}`);
      return 2;
    }
  }

  let contractDoc: any | undefined;
  if (contractSel.enabled) {
    const spec = contractSel.file || col.openapi?.path;
    if (!spec) {
      // eslint-disable-next-line no-console
      console.error('Missing OpenAPI spec. Pass --contract <file> or link a spec on the collection.');
      return 2;
    }
    const anchor = dataDir || path.dirname(path.resolve(dataFilePath));
    const abs = resolveSpecPath(spec, [process.cwd(), anchor]);
    try {
      contractDoc = loadOpenApiText(await fs.promises.readFile(abs, 'utf8'));
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error(`OpenAPI spec: ${e.message || e}`);
      return 2;
    }
  }

  const runner = new CollectionRunner();
  const onSigint = () => runner.abort();
  process.on('SIGINT', onSigint);
  try {
    let tls;
    try {
      tls = loadTlsSettings({
        strictSSL: !insecure,
        caFile: argValue(argv, ['--ca']),
        certFile: argValue(argv, ['--cert']),
        keyFile: argValue(argv, ['--key']),
        passphrase: process.env.PUFFIN_CERT_PASSPHRASE || undefined
      });
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.error(`TLS file: ${e.message}`);
      return 2;
    }
    const report = await runner.run(
      folderSel ? `${col.name} / ${root.name}` : col.name, root,
      {
        timeoutMs, followRedirects, rememberCookies, cookieJar, varEngine: engine, tls,
        tokenStore: kv, secretGet, requestId: undefined
      },
      resolved, secretGet, iterations, delayMs,
      {
        iterationCount: iterations, delayMs, dataRows, collection: col,
        contract: contractDoc ? { document: contractDoc } : undefined,
        snapshot: compareSnapshots && !updateSnapshots,
        onScriptVars: async (env, setVars, unsetVars, setGlobals) => {
          const merged = { ...setVars, ...(setGlobals || {}) };
          if (!env) return;
          if (!Object.keys(merged).length && !unsetVars.length) return;
          const written = await store.applyScriptWrites(env, merged, unsetVars);
          for (const item of written.secretWrites) await secretSet(item.id, item.value);
          for (const id of written.secretDeletes) await secretDelete(id);
        },
        onCollectionVars: async (setVars) => {
          await store.applyCollectionVarWrites(col.id, setVars);
        }
      }
    );
    if (junitPath) {
      await fs.promises.mkdir(path.dirname(path.resolve(junitPath)), { recursive: true });
      await fs.promises.writeFile(path.resolve(junitPath), reportToJUnit(report), 'utf8');
    }
    if (jsonPath) {
      await fs.promises.mkdir(path.dirname(path.resolve(jsonPath)), { recursive: true });
      await fs.promises.writeFile(path.resolve(jsonPath), reportToJson(report), 'utf8');
    }
    if (runHistory.enabled) {
      await runHistory.recordAll(report.items.map(item => ({
        requestId: item.requestId,
        observation: {
          status: item.result.response?.status,
          durationMs: item.result.response?.timeMs ?? item.durationMs,
          error: item.result.error,
          tests: item.tests,
          contract: item.result.contract
        }
      })));
    }
    if (htmlReportPath) {
      const health = runHistory.enabled
        ? runHistory.reportFor(report.items.map(item => ({ requestId: item.requestId, name: item.name })))
        : undefined;
      await fs.promises.mkdir(path.dirname(path.resolve(htmlReportPath)), { recursive: true });
      await fs.promises.writeFile(path.resolve(htmlReportPath), reportToHtml(report, {
        health,
        historyRecorded: runHistory.enabled,
        secrets: Object.values(secretsMap).filter((value): value is string => typeof value === 'string')
      }), 'utf8');
    }
    if (updateSnapshots) await updatePinnedSnapshots(store, report);
    // eslint-disable-next-line no-console
    console.log(reportToSummary(report));
    if (updateSnapshots) {
      // eslint-disable-next-line no-console
      console.log('Snapshots updated.');
    }
    if (reportFlaky) {
      // eslint-disable-next-line no-console
      console.log(runHistory.enabled
        ? formatHealthReport(runHistory.reportFor(report.items.map(item => ({ requestId: item.requestId, name: item.name }))))
        : 'Run history was not recorded. Pass --run-history or use --data-dir.');
    }
    let code = exitCodeFor(report);
    if (compareSnapshots && !updateSnapshots && !folderHasSnapshot(root)) {
      // eslint-disable-next-line no-console
      console.error('No pinned snapshots. Pin a response in the editor or pass --update-snapshots.');
      if (code === 0) code = 1;
    }
    return code;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

function cliKvPath(dataPath: string): string {
  const key = crypto.createHash('sha1').update(path.resolve(dataPath)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `puffin-cli-kv-${key}.json`);
}

/** One snapshot per request. With --data, the last response that arrived is stored. */
async function updatePinnedSnapshots(store: Store, report: RunnerRunReport): Promise<void> {
  const latest = new Map<string, RunnerItemResult>();
  for (const item of report.items) {
    if (item.result.response) latest.set(item.requestId, item);
  }
  for (const [id, item] of latest) {
    const found = store.findRequest(id);
    const response = item.result.response;
    if (!found || !response) continue;
    const names = headerNamesFor(found.req);
    found.req.snapshot = captureSnapshot({
      status: response.status,
      headers: response.headers,
      body: response.bodyText || ''
    }, names);
    if (!Array.isArray(found.req.snapshotHeaders)) found.req.snapshotHeaders = names;
    await store.updateRequest(found.req);
  }
}

function resolveRunHistoryPath(dataDir: string, explicit: string | undefined): string | undefined {
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  const fromEnv = (process.env.PUFFIN_RUN_HISTORY || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (dataDir.trim()) return path.join(path.resolve(dataDir), RUN_HISTORY_FILENAME);
  return undefined;
}

function findFolderByName(folder: TLFolder, name: string): TLFolder | undefined {
  if (folder.name === name) return folder;
  const matches: TLFolder[] = [];
  const walk = (node: TLFolder) => {
    for (const child of node.children) {
      if (!isFolder(child)) continue;
      if (child.name === name) matches.push(child);
      walk(child);
    }
  };
  walk(folder);
  return matches.length === 1 ? matches[0] : undefined;
}

main().then(
  code => process.exit(code),
  err => {
    // eslint-disable-next-line no-console
    console.error(err?.message || String(err));
    process.exit(2);
  }
);
