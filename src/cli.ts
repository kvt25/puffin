#!/usr/bin/env node
// Thunder Pro CLI (Pro) — run collections in CI.
// vscode-free: reuses Store, VarEngine, CollectionRunner, sender, sandbox.
//
// Usage:
//   thunder-pro run --collection <name|id> [--env <name|id>]
//     [--data rows.csv|rows.json] [--iterations N] [--delay ms]
//     [--timeout ms] [--no-follow-redirects] [--no-cookies]
//     [--data-file ./thunder-pro-data.json|--data-dir ./tl-data]
//     [--junit report.xml] [--json report.json]
//     [--license-key TL-...]  (or THUNDER_PRO_LICENSE env)
// Env:
//   THUNDER_PRO_DATA / THUNDER_PRO_DATA_DIR, THUNDER_PRO_LICENSE,
//   THUNDER_PRO_WORKER_URL, THUNDER_PRO_TIMEOUT

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Store } from './store';
import { SingleFileAdapter, DirectoryAdapter, PersistenceAdapter } from './storage';
import { VarEngine } from './vars';
import { CookieJar, KeyValueStore } from './sender';
import { CollectionRunner } from './runner';
import { loadDataRows } from './dataFile';
import { exitCodeFor, reportToJUnit, reportToJson, reportToSummary } from './runnerReportCli';
import { validateViaWorker, validateOfflineDevKey } from './licenseCore';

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

function printHelp(): void {
  // eslint-disable-next-line no-console
  console.log(`thunder-pro (Pro) — collection runner for CI

Usage:
  thunder-pro run --collection <name|id> [options]

Options:
  --collection <name|id>   Collection to run (required)
  --env <name|id>          Environment to use
  --data <file.csv|json>   Data-driven rows (Pro)
  --iterations <n>         Iterations when --data is not used (default 1)
  --delay <ms>             Delay between requests (default 0)
  --timeout <ms>           Request timeout (default 30000)
  --no-follow-redirects    Disable redirect following
  --no-cookies             Disable cookie jar
  --data-file <path>       Single-file data path (or THUNDER_PRO_DATA)
  --data-dir <path>        Multi-file directory (or THUNDER_PRO_DATA_DIR)
  --junit <path>           Write JUnit XML report
  --json <path>            Write JSON report
  --license-key <key>      Pro license key (or THUNDER_PRO_LICENSE)
  --worker-url <url>       License worker URL (or THUNDER_PRO_WORKER_URL)
  -h, --help               Show this help

Exit code is 1 when any assertion fails or any request errors.`);
}

async function checkLicense(licenseKey: string, workerUrl: string): Promise<void> {
  if (!licenseKey) {
    throw new Error('Thunder Pro CLI is a Pro feature. Provide --license-key or THUNDER_PRO_LICENSE.');
  }
  if (!workerUrl) {
    const dev = validateOfflineDevKey(licenseKey);
    if (dev?.valid) return;
    throw new Error('No license worker configured (--worker-url / THUNDER_PRO_WORKER_URL). Use a TL-TEST-* key for local dev.');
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
  const timeoutMs = Math.max(1000, Number(argValue(argv, ['--timeout']) || process.env.THUNDER_PRO_TIMEOUT || '30000') || 30000);
  const followRedirects = !hasFlag(argv, ['--no-follow-redirects']);
  const rememberCookies = !hasFlag(argv, ['--no-cookies']);
  const junitPath = argValue(argv, ['--junit']);
  const jsonPath = argValue(argv, ['--json']);
  const licenseKey = argValue(argv, ['--license-key']) || process.env.THUNDER_PRO_LICENSE || '';
  const workerUrl = argValue(argv, ['--worker-url']) || process.env.THUNDER_PRO_WORKER_URL || '';

  await checkLicense(licenseKey, workerUrl);

  const dataDir = argValue(argv, ['--data-dir']) || process.env.THUNDER_PRO_DATA_DIR || '';
  const dataFilePath = argValue(argv, ['--data-file']) || process.env.THUNDER_PRO_DATA || './thunder-pro-data.json';
  const adapter: PersistenceAdapter = dataDir
    ? new DirectoryAdapter(() => path.resolve(dataDir))
    : new SingleFileAdapter(() => path.resolve(dataFilePath));

  const store = new Store(adapter);
  await store.load();

  const col = store.collections.find(c => c.id === collectionSel || c.name === collectionSel);
  if (!col) {
    // eslint-disable-next-line no-console
    console.error(`Collection not found: ${collectionSel}`);
    return 2;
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

  // CLI secrets: read from THUNDER_PRO_SECRETS_FILE (JSON map refId->value) if present.
  const secretsFile = process.env.THUNDER_PRO_SECRETS_FILE || '';
  let secretsMap: Record<string, string> = {};
  if (secretsFile) {
    try {
      secretsMap = JSON.parse(await fs.promises.readFile(secretsFile, 'utf8'));
    } catch { /* ignore */ }
  }
  const secretGet = async (id: string): Promise<string | undefined> => secretsMap[id];

  const kvFile = path.join(os.tmpdir(), 'thunder-pro-cli-kv.json');
  const cookieJar = new CookieJar(new FileKeyValueStore(kvFile));
  if (rememberCookies) await cookieJar.load();

  const engine = new VarEngine(() => store.environments, secretGet, () => envId);
  const resolved = await engine.resolve(col.envIds.length ? col.envIds : null);

  let dataRows: Record<string, string>[] | undefined;
  if (dataFile) {
    dataRows = await loadDataRows(path.resolve(dataFile));
    if (!dataRows.length) {
      // eslint-disable-next-line no-console
      console.error(`Data file has no rows: ${dataFile}`);
      return 2;
    }
  }

  const runner = new CollectionRunner();
  const onSigint = () => runner.abort();
  process.on('SIGINT', onSigint);
  try {
    const report = await runner.run(
      col.name, col.root,
      { timeoutMs, followRedirects, rememberCookies, cookieJar, varEngine: engine },
      resolved, secretGet, iterations, delayMs,
      { iterationCount: iterations, delayMs, dataRows }
    );
    if (junitPath) {
      await fs.promises.mkdir(path.dirname(path.resolve(junitPath)), { recursive: true });
      await fs.promises.writeFile(path.resolve(junitPath), reportToJUnit(report), 'utf8');
    }
    if (jsonPath) {
      await fs.promises.mkdir(path.dirname(path.resolve(jsonPath)), { recursive: true });
      await fs.promises.writeFile(path.resolve(jsonPath), reportToJson(report), 'utf8');
    }
    // eslint-disable-next-line no-console
    console.log(reportToSummary(report));
    return exitCodeFor(report);
  } finally {
    process.off('SIGINT', onSigint);
  }
}

main().then(
  code => process.exit(code),
  err => {
    // eslint-disable-next-line no-console
    console.error(err?.message || String(err));
    process.exit(2);
  }
);
