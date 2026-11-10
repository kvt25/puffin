import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Store } from './store';
import { VarEngine } from './vars';
import { CookieJar, KeyValueStore, SendOptions, loadTlsSettings, oauth2CacheKey, oauth2ClientCredentials, oauth2Password, oauth2AuthorizationCode, parseOAuth2Cache, sendRequest, serializeOAuth2Cache, submitOAuth2Redirect, TlsSettings } from './sender';
import { materializeSecret } from './authSecrets';
import { parseCurl } from './curl';
import { exportToPostmanV21 } from './postman-import';
import { CollectionRunner, RerunItem, RunnerRunReport } from './runner';
import { loadDataRows } from './dataFile';
import { prepareRequest, varsWithInheritance } from './inherit';
import { evaluateSavedAssertions } from './assertions';
import { checkContract, contractAssertionRows, loadOpenApiText, resolveSpecPath, specPathForStorage } from './contract';
import { applyExtractWrites, collectExtractWrites } from './extract';
import { folderToHttp, parseHttp } from './httpFile';
import { HttpCodeLensProvider } from './httpLens';
import { editInheritedSettings } from './inheritPanel';
import { EXAMPLE_BODY_CAP, EXAMPLE_MAX_COUNT, ResponseSnapshot, SavedExample } from './models';
import { captureSnapshot } from './snapshot';
import { RequestPanelManager } from './requestPanel';
import { EnvironmentPanelManager } from './envPanel';
import { showRunnerReport } from './runnerReport';
import {
  SECRET_PLACEHOLDER, SNIPPET_LANGUAGES, SnippetLanguage, SnippetResolveContext,
  isSnippetLanguage, scrubSecretValues, secretKeysForEnv, snippetForRequest, snippetVscodeLanguage
} from './snippets';
import { RunHistoryStore, RUN_HISTORY_FILENAME, clampRunHistoryLimit } from './runHistory';
import { healthBadgeHtml, historySectionHtml } from './runHistoryView';
import { runScripts } from './sandbox';
import { SidebarViewProvider } from './sidebarView';
import { TLRequest, TLCollection, TLFolder, TLEnvironment, HistoryEntry, isFolder, genId, now, HttpMethod } from './models';
import { LicenseState, activateLicense, deactivateLicense, isProState, loadLicenseState, requirePro } from './license';
import {
  PersistenceAdapter, SingleFileAdapter, DirectoryAdapter,
  detectStorageMode, StorageModeSetting, migrateSingleToDirectory, DEFAULT_DATA_FILENAME
} from './storage';
import { AgentBridge } from './agent/bridge';
import { agentSendOptions } from './agent/http';
import { registerAgentTools } from './agent/lmTools';
import { AgentReviewPanel } from './agent/reviewPanel';
import { draftRequestsFromDiff, gitDiffArgs, parseUnifiedDiff, SourceMap } from './routeDraft';
import { readGitDiff, readGitShow } from './routeDraft/git';

async function loadRouteSources(
  cwd: string,
  diff: string,
  oldRev: string | null,
  newRev: string | null
): Promise<SourceMap> {
  const sources: SourceMap = {};
  const root = path.resolve(cwd);
  for (const file of parseUnifiedDiff(diff)) {
    if (file.binary) continue;
    const key = file.newPath ?? file.oldPath;
    if (!key) continue;
    const oldText = file.oldPath && oldRev ? await readGitShow(cwd, oldRev, file.oldPath) : undefined;
    let newText: string | undefined;
    if (file.newPath) {
      if (newRev) newText = await readGitShow(cwd, newRev, file.newPath);
      else newText = await readWorktree(root, file.newPath);
    }
    if (file.oldPath && oldText === undefined) continue;
    if (file.newPath && newText === undefined) continue;
    const entry: { old?: string; new?: string } = {};
    if (oldText !== undefined) entry.old = oldText;
    if (newText !== undefined) entry.new = newText;
    sources[key] = entry;
  }
  return sources;
}

async function readWorktree(root: string, file: string): Promise<string | undefined> {
  const full = path.resolve(root, file);
  if (full !== root && !full.startsWith(root + path.sep)) return undefined;
  try {
    return await fs.promises.readFile(full, 'utf8');
  } catch {
    return undefined;
  }
}

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  // License state is declared first so the storage resolver can gate directory mode.
  let licenseState: LicenseState = { tier: 'free', cachedAt: Date.now(), lastCheck: 0 };
  const getLicenseState = (): LicenseState => licenseState;
  let upgradeNoticeShown = false;

  const store = new Store(() => resolveStorageAdapter(ctx, getLicenseState, {
    onFreeDirectory: () => {
      if (upgradeNoticeShown) return;
      upgradeNoticeShown = true;
      void vscode.window.showInformationMessage(
        'Git-native multi-file storage is a Puffin Pro feature. Using single-file storage for now.',
        'Activate License'
      ).then(choice => {
        if (choice === 'Activate License') void vscode.commands.executeCommand('puffin.activateLicense');
      });
    }
  }));
  await store.load();

  const cookieJar = new CookieJar({
    get: (k) => Promise.resolve(ctx.secrets.get(k)),
    store: (k, v) => Promise.resolve(ctx.secrets.store(k, v))
  });
  if (vscode.workspace.getConfiguration('puffin').get<boolean>('rememberCookies', true)) {
    await cookieJar.load();
  }

  const secretGet = async (id: string): Promise<string | undefined> => ctx.secrets.get(keyFor(id));
  const secretSet = async (id: string, value: string) => { await ctx.secrets.store(keyFor(id), value); return id; };
  const secretDelete = async (id: string) => { await ctx.secrets.delete(keyFor(id)); };
  function keyFor(id: string): string { return `puffin.secret.${id}`; }
  store.setAuthVault({ get: secretGet, set: async (id, value) => { await secretSet(id, value); } });
  await store.protectAuthSecrets();
  ctx.subscriptions.push(vscode.window.registerUriHandler({
    handleUri(uri) { submitOAuth2Redirect(uri.toString(true)); }
  }));
  const oauthStore: KeyValueStore = {
    get: key => Promise.resolve(ctx.secrets.get(key)),
    store: (key, value) => Promise.resolve(ctx.secrets.store(key, value))
  };
  ctx.subscriptions.push(vscode.languages.registerCodeLensProvider(
    [{ language: 'http' }, { pattern: '**/*.{http,rest}' }],
    new HttpCodeLensProvider()
  ));

  // ---------------- license (Solo Pro) ----------------
  async function refreshLicenseState(): Promise<LicenseState> {
    const beforePath = store.filePath;
    licenseState = await loadLicenseState(ctx);
    await vscode.commands.executeCommand('setContext', 'puffin.isPro', isProState(licenseState));
    refreshLicenseUi();
    // Storage adapter may flip between single-file and directory once Pro is known.
    if (store.filePath !== beforePath) {
      await store.load();
    }
    await reloadRunHistory();
    sidebar.refresh();
    void panels.broadcastLicense(licenseState);
    void panels.broadcastRunHistory();
    return licenseState;
  }

  const varEngine = () => new VarEngine(
    () => store.environments,
    secretGet,
    () => store.activeEnvironmentId
  );

  const runHistory = new RunHistoryStore({ gitignore: true });
  await reloadRunHistory();

  const panels = new RequestPanelManager(ctx);
  panels.setLicenseGetter(getLicenseState);
  panels.setRunHistoryRenderer(id => historySectionHtml(runHistory.entries(id)));
  const envPanels = new EnvironmentPanelManager(ctx);

  const sidebar = new SidebarViewProvider(ctx, store, getLicenseState, () => {
    const badges: Record<string, string> = {};
    for (const [id, health] of Object.entries(runHistory.flaggedIds())) {
      const html = healthBadgeHtml(health);
      if (html) badges[id] = html;
    }
    return badges;
  });
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarViewProvider.viewType, sidebar, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  const reviewPanel = new AgentReviewPanel(ctx);
  const bridge: AgentBridge = new AgentBridge({
    store,
    secretGet,
    activeEnvironmentId: () => store.activeEnvironmentId,
    selectedCollectionId: () => ctx.workspaceState.get<string>('puffin.lastCollectionId') ?? null,
    resolveVars: async (col) => varEngine().resolve(col?.envIds ?? null),
    send: async (req, opts) => sendRequest(req, {
      ...agentSendOptions({
        timeoutMs: cfg().timeoutMs,
        cookieJar,
        varEngine: varEngine(),
        vars: opts.vars,
        signal: opts.signal
      }),
      requestId: req.id,
      tokenStore: oauthStore,
      secretGet,
      tls: await readTls()
    }),
    recordHistory: async (req, result, col) => {
      await pushHistory(req, result, col);
    },
    openReview: (draftId) => { reviewPanel.show(bridge, draftId); },
    readOAuthToken: async (requestId) => parseOAuth2Cache(await oauthStore.get(oauth2CacheKey(requestId)))?.accessToken
  });

  async function chooseDraftCollection(collectionId?: string, prompt = false): Promise<TLCollection | undefined> {
    if (collectionId) {
      const named = store.findCollection(collectionId);
      if (named) return named;
    }
    const selectedId = ctx.workspaceState.get<string>('puffin.lastCollectionId');
    if (selectedId) {
      const selected = store.findCollection(selectedId);
      if (selected) return selected;
    }
    if (!prompt) return undefined;
    return pickCollection('Draft changed routes into which collection?');
  }

  async function runDraftFromChanges(input: {
    diff?: string;
    refRange?: string;
    collectionId?: string;
    prompt?: boolean;
  }): Promise<Record<string, unknown>> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    let diffText = input.diff;
    let oldRev: string | null = null;
    let newRev: string | null = null;
    let haveRevs = false;
    if (diffText === undefined) {
      if (!folder) {
        const error = 'Open a folder to draft requests from git changes.';
        void vscode.window.showWarningMessage(error);
        return { ok: false, error };
      }
      let refRange = input.refRange;
      if (input.prompt) {
        const entered = await vscode.window.showInputBox({
          title: 'Draft requests from changes',
          prompt: 'Git ref range. Leave empty to diff the working tree against HEAD.',
          placeHolder: 'main..feature'
        });
        if (entered === undefined) return { ok: false, error: 'Cancelled.' };
        refRange = entered;
      }
      const parsed = gitDiffArgs(refRange ?? '');
      if (!parsed.ok) {
        void vscode.window.showWarningMessage(parsed.error);
        return { ok: false, error: parsed.error };
      }
      oldRev = parsed.oldRev;
      newRev = parsed.newRev;
      haveRevs = true;
      try {
        diffText = await readGitDiff(folder.uri.fsPath, parsed.args);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        void vscode.window.showWarningMessage(`Git diff failed: ${error}`);
        return { ok: false, error };
      }
    } else if (input.refRange) {
      const parsed = gitDiffArgs(input.refRange);
      if (parsed.ok) {
        oldRev = parsed.oldRev;
        newRev = parsed.newRev;
        haveRevs = true;
      }
    }
    const collection = await chooseDraftCollection(input.collectionId, input.prompt);
    if (!collection) {
      if (!input.prompt) return { ok: false, error: 'No collection selected. Pass collectionId or select a collection in Puffin.' };
      return { ok: false, error: 'No collection selected.' };
    }
    const sources = folder && haveRevs && diffText
      ? await loadRouteSources(folder.uri.fsPath, diffText, oldRev, newRev)
      : undefined;
    const result = draftRequestsFromDiff({ diff: diffText ?? '', collection, sources, bridge });
    for (const skipped of result.skipped) void vscode.window.showWarningMessage(skipped.message);
    const stage = result.stage as { ok?: boolean; draftId?: string; revision?: number; unresolvedInputs?: unknown[]; errors?: unknown[] } | undefined;
    if (stage?.ok && stage.draftId && typeof stage.revision === 'number') {
      await bridge.reviewDraft(stage.draftId, stage.revision);
    } else if (!result.staged.length) {
      void vscode.window.showInformationMessage(result.message);
    } else if (stage && stage.ok === false) {
      void vscode.window.showWarningMessage('Could not stage the route draft.');
    }
    return {
      ok: result.ok && stage?.ok !== false,
      message: result.message,
      staged: result.staged,
      skipped: result.skipped,
      deleted: result.deleted,
      truncated: result.truncated,
      draftId: stage?.draftId,
      revision: stage?.revision,
      unresolvedInputs: stage?.unresolvedInputs,
      errors: stage?.errors
    };
  }

  ctx.subscriptions.push(registerAgentTools(bridge, {
    draftFromChanges: (toolInput) => runDraftFromChanges({ ...toolInput, prompt: false })
  }));
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.draftFromChanges', async () => {
    await runDraftFromChanges({ prompt: true });
  }));
  ctx.subscriptions.push(store.onDidChange(() => { void reviewPanel.refresh(); }));
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.showAgentReview', async () => {
    const id = bridge.latestDraftId();
    const revision = id ? bridge.revisionOf(id) : undefined;
    if (!id || revision === undefined) {
      void vscode.window.showInformationMessage('No staged Puffin draft.');
      return;
    }
    await bridge.reviewDraft(id, revision);
  }));

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'puffin.setActiveEnvironment';
  status.name = 'Puffin Environment';
  ctx.subscriptions.push(status);

  function activeEnvName(): string {
    return store.findEnvironment(store.activeEnvironmentId)?.name || '';
  }

  function refreshEnvUi(): void {
    const name = activeEnvName();
    status.text = name ? `$(symbol-parameter) ${name}` : '$(circle-slash) no env';
    status.tooltip = 'Puffin — click to switch environment';
    status.show();
    void panels.broadcastEnv(name);
  }
  refreshEnvUi();

  const licenseStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 89);
  licenseStatus.command = 'puffin.manageLicense';
  licenseStatus.name = 'Puffin License';
  ctx.subscriptions.push(licenseStatus);

  function refreshLicenseUi(): void {
    const s = licenseState;
    if (s.tier === 'pro') {
      licenseStatus.text = '$(verified) PRO';
      licenseStatus.tooltip = s.email ? `Puffin Pro (${s.email}) — click for license details` : 'Puffin Pro — click for license details';
    } else if (s.tier === 'trial') {
      licenseStatus.text = `$(key) Trial ${s.daysLeft ?? ''}d`.trim();
      licenseStatus.tooltip = 'Puffin trial — click to activate Pro';
      licenseStatus.command = 'puffin.activateLicense';
    } else {
      licenseStatus.text = '$(key) Free';
      licenseStatus.tooltip = 'Puffin Free — click to activate Pro';
      licenseStatus.command = 'puffin.activateLicense';
    }
    if (s.tier === 'pro') licenseStatus.command = 'puffin.manageLicense';
    licenseStatus.show();
  }

  // Non-blocking initial license load (trial starts on first run)
  void refreshLicenseState().catch(() => { refreshLicenseUi(); });

  // ---------------- helpers ----------------
  function cfg(): { timeoutMs: number; followRedirects: boolean; rememberCookies: boolean; oauth2Port: number } {
    const c = vscode.workspace.getConfiguration('puffin');
    return {
      timeoutMs: c.get<number>('requestTimeoutMs', 30000),
      followRedirects: c.get<boolean>('followRedirects', true),
      rememberCookies: c.get<boolean>('rememberCookies', true),
      oauth2Port: c.get<number>('oauth2CallbackPort', 53990)
    };
  }

  /** Resolve vars for a request's collection context. */
  async function resolveVarsFor(col?: TLCollection) {
    return varEngine().resolve(col?.envIds ?? null);
  }

  function protocolLabel(p: string): string {
    return p === 'websocket' ? 'WebSocket' : p === 'sse' ? 'SSE' : p === 'grpc' ? 'gRPC' : 'HTTP';
  }

  function collectionHasNonHttp(col: TLCollection): boolean {
    const stack: TLFolder[] = [col.root];
    while (stack.length) {
      const f = stack.pop()!;
      for (const ch of f.children) {
        if (isFolder(ch)) stack.push(ch);
        else if ((ch.protocol || 'http') !== 'http') return true;
      }
    }
    return false;
  }

  async function readTls(): Promise<TlsSettings | undefined> {
    const c = vscode.workspace.getConfiguration('puffin');
    const passphrase = await ctx.secrets.get('puffin.tls.clientKeyPassphrase');
    return loadTlsSettings({
      strictSSL: c.get<boolean>('strictSSL', true) !== false,
      insecureHosts: c.get<string[]>('insecureHosts', []),
      caFile: c.get<string>('caFile', ''),
      certFile: c.get<string>('clientCertFile', ''),
      keyFile: c.get<string>('clientKeyFile', ''),
      passphrase: passphrase || undefined
    });
  }

  async function persistScriptVars(
    envId: string | undefined,
    setVars: Record<string, string>,
    unsetVars: string[]
  ): Promise<void> {
    if (!envId) return;
    if (!Object.keys(setVars || {}).length && !(unsetVars || []).length) return;
    const written = await store.applyScriptWrites(envId, setVars, unsetVars);
    for (const item of written.secretWrites) await secretSet(item.id, item.value);
    for (const id of written.secretDeletes) await secretDelete(id);
    sidebar.refresh();
    await envPanels.reloadAll(store.environments);
  }

  function absorbScriptVars(target: Map<string, string>, result: { setVars: Record<string, string>; unsetVars?: string[]; setGlobals: Record<string, string> }): void {
    for (const key of result.unsetVars || []) target.delete(key);
    for (const [key, value] of Object.entries(result.setVars)) target.set(key, value);
    for (const [key, value] of Object.entries(result.setGlobals)) target.set(key, value);
  }

  async function sendAndShow(req: TLRequest, col?: TLCollection): Promise<SendResultLike> {
    // Pro gate: non-HTTP transports
    const { protocolOf } = await import('./models');
    if (protocolOf(req) !== 'http' && !await requirePro(ctx, getLicenseState, `${protocolLabel(protocolOf(req))} requests`)) {
      const gated: SendResultLike = {
        request: { method: req.method, url: req.url, headers: {} },
        error: 'This protocol requires Puffin Pro.',
        timeline: [], tests: [], scriptLogs: []
      };
      await panels.postStatus(req.id, 'idle');
      await panels.postResponse(req.id, gated);
      return gated;
    }
    await panels.postStatus(req.id, 'sending');
    const resolved = await resolveVarsFor(col);
    const prepared = prepareRequest(col, req, resolved.env);
    const sending = prepared.request;
    const c = cfg();
    let tls: TlsSettings | undefined;
    try {
      tls = await readTls();
    } catch (e: any) {
      const fail: SendResultLike = {
        request: { method: req.method, url: req.url, headers: {} },
        error: e.message || String(e),
        timeline: [], tests: [], scriptLogs: []
      };
      await panels.postResponse(req.id, fail);
      return fail;
    }

    // pre-request scripts
    let vars = varsWithInheritance(resolved.vars, prepared.inheritedVars);
    let logs: string[] = [];
    let tests: { name: string; pass: boolean; error?: string }[] | undefined;
    const preCodes = (req.scripts?.preRequest || []).map(s => s.code);
    if (preCodes.length) {
      try {
        const draft = draftOf(sending, vars, varEngine());
        const pre = await runScripts({ preRequestCode: preCodes, vars: { env: resolved.env, vars }, requestDraft: draft });
        logs = pre.console;
        absorbScriptVars(vars, pre);
        await persistScriptVars(resolved.env?.id, { ...pre.setVars, ...pre.setGlobals }, pre.unsetVars);
      } catch (e: any) {
        const fail: SendResultLike = {
          request: { method: req.method, url: req.url, headers: {} },
          error: `Pre-request script error: ${e.message}`,
          timeline: [], tests: [], scriptLogs: logs
        };
        await panels.postResponse(req.id, fail);
        await pushHistory(req, fail, col);
        return fail;
      }
    }

    const opts: SendOptions = {
      timeoutMs: c.timeoutMs,
      followRedirects: c.followRedirects,
      rememberCookies: c.rememberCookies,
      cookieJar,
      varEngine: varEngine(),
      vars,
      requestId: req.id,
      tokenStore: oauthStore,
      secretGet,
      tls
    };

    const result = await (await import('./senders')).dispatchRequest(sending, opts);

    // test scripts
    const testCodes = (req.scripts?.test || []).map(s => s.code);
    if (testCodes.length && result.response) {
      try {
        const after = await runScripts({
          testCode: testCodes,
          vars: { env: resolved.env, vars },
          requestDraft: draftOf(sending, vars, varEngine()),
          response: {
            status: result.response.status,
            statusText: result.response.statusText,
            headers: result.response.headers,
            bodyText: result.response.bodyText,
            timeMs: result.response.timeMs,
            sizeBytes: result.response.sizeBytes
          }
        });
        tests = after.tests;
        logs = [...logs, ...after.console];
        absorbScriptVars(vars, after);
        await persistScriptVars(resolved.env?.id, { ...after.setVars, ...after.setGlobals }, after.unsetVars);
      } catch (e: any) {
        tests = [{ name: '(script crashed)', pass: false, error: e.message }];
      }
    }
    const declarative = result.response
      ? evaluateSavedAssertions(result.response.status, result.response.bodyText, req.assertions)
      : evaluateSavedAssertions(undefined, undefined, req.assertions);
    if (declarative.length) tests = [...(tests || []), ...declarative];

    if (result.response && req.extracts?.length) {
      const writes = collectExtractWrites(req.extracts, {
        headers: result.response.headers,
        bodyText: result.response.bodyText
      });
      const buckets = applyExtractWrites(vars, col, writes);
      if (Object.keys(buckets.environment).length) {
        await persistScriptVars(resolved.env?.id, buckets.environment, []);
      }
      if (col && Object.keys(buckets.collection).length) {
        await store.applyCollectionVarWrites(col.id, buckets.collection);
      }
    }

    const linked = await linkedContract(col);
    if (linked && 'error' in linked) {
      result.contract = { matched: false, findings: [], error: `OpenAPI spec: ${linked.error}` };
    } else if (linked && result.response && (req.protocol || 'http') === 'http') {
      const check = checkContract(linked.doc, {
        method: req.method,
        urlTemplate: req.url,
        url: result.request.url,
        status: result.response.status,
        headers: result.response.headers,
        bodyText: result.response.bodyText
      });
      result.contract = check;
      const rows = contractAssertionRows(check);
      if (rows.length) tests = [...(tests || []), ...rows];
    }

    result.tests = tests;
    result.scriptLogs = logs;
    lastSent = { requestId: req.id, req: { ...req }, result };
    await panels.postResponse(req.id, result);
    await pushHistory(req, result, col);
    return result;
  }

  // Last completed send, powering AI explain / generate-tests commands.
  let lastSent: { requestId: string; req: TLRequest; result: SendResultLike } | undefined;

  interface SendResultLike {
    request: { method: string; url: string; headers: Record<string, string>; bodyText?: string };
    response?: any;
    error?: string;
    timeline: { label: string; ms: number }[];
    tests?: { name: string; pass: boolean; error?: string }[];
    scriptLogs?: string[];
    contract?: { matched?: boolean; error?: string; findings?: unknown[] };
  }

  function draftOf(req: TLRequest, vars: Map<string, string>, engine: VarEngine) {
    const headers: Record<string, string> = {};
    for (const h of engine.substituteAll(req.headers, vars)) {
      if (h.enabled !== false && h.key) headers[h.key.toLowerCase()] = h.value ?? '';
    }
    const mode = req.body?.mode || 'none';
    const bodyText = mode === 'none' ? undefined :
      mode === 'form'
        ? new URLSearchParams(engine.substituteAll(req.body?.form, vars).filter(r => r.enabled !== false).map((r): [string, string] => [r.key, r.value ?? ''])).toString()
        : engine.substitute(req.body?.text || '', vars);
    return { url: engine.substitute(req.url, vars), method: req.method, headers, bodyText, bodyMode: mode };
  }

  async function linkedContract(col?: TLCollection): Promise<{ doc: any } | { error: string } | undefined> {
    if (!col?.openapi?.path) return undefined;
    if (!isProState(getLicenseState())) return undefined;
    try {
      const roots = [
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '',
        store.filePath ? path.dirname(store.filePath) : ''
      ];
      const abs = resolveSpecPath(col.openapi.path, roots);
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(abs));
      return { doc: loadOpenApiText(Buffer.from(bytes).toString('utf8')) };
    } catch (e: any) {
      return { error: e.message || String(e) };
    }
  }

  async function pushHistory(req: TLRequest, result: SendResultLike, col?: TLCollection, trackRun = true): Promise<void> {
    const entry: HistoryEntry = {
      id: genId(),
      requestId: req.id,
      requestName: req.name,
      collectionName: col?.name,
      method: req.method,
      protocol: req.protocol || 'http',
      url: result.request.url,
      status: result.response?.status ?? 0,
      statusText: result.error ? 'ERROR' : (result.response?.statusText || ''),
      ok: !!result.response && result.response.status < 400,
      timeMs: result.response?.timeMs ?? 0,
      sizeBytes: result.response?.sizeBytes ?? 0,
      at: Date.now(),
      requestBodyText: result.request.bodyText?.slice(0, 4000),
      responsePreview: result.response?.bodyText?.slice(0, 2000)
    };
    await store.pushHistory(entry);
    if (!trackRun) return;
    try {
      await runHistory.record(req.id, {
        status: result.response?.status,
        durationMs: result.response?.timeMs ?? 0,
        error: result.error,
        tests: result.tests,
        contract: result.contract
      });
      sidebar.refresh();
      await panels.postRunHistory(req.id);
    } catch { /* run history is best-effort */ }
  }

  async function reloadRunHistory(): Promise<void> {
    runHistory.configure({
      filePath: resolveRunHistoryPath(ctx, getLicenseState),
      limit: readRunHistoryLimit(),
      gitignore: true
    });
    try { await runHistory.load(); } catch { /* keep the store empty if the file cannot be read */ }
  }

  async function pickCollection(prompt: string): Promise<TLCollection | undefined> {
    const cols = store.collections;
    if (!cols.length) {
      vscode.window.showInformationMessage('Create a collection first.');
      return undefined;
    }
    if (cols.length === 1) return cols[0];
    const pick = await vscode.window.showQuickPick(cols.map(c => ({ label: c.name, id: c.id })), { placeHolder: prompt });
    return pick ? cols.find(c => c.id === pick.id) : undefined;
  }

  function newRequestShell(name: string, url = '', method: HttpMethod = 'GET'): TLRequest {
    return {
      id: genId(), name, method, url, headers: [],
      scripts: { preRequest: [], test: [] },
      createdAt: now(), updatedAt: now()
    };
  }

  // ---------------- commands: requests & collections ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.focus', () => {
    void vscode.commands.executeCommand('puffin.sidebar.focus');
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.refresh', async () => {
    await store.load();
    sidebar.refresh();
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.newCollection', async () => {
    const name = await vscode.window.showInputBox({ prompt: 'Collection name' });
    if (name?.trim()) { await store.addCollection(name.trim()); }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.newRequest', async (arg?: any) => {
    let parentId: string | undefined;
    if (typeof arg === 'string') parentId = arg;
    else if (arg && typeof arg === 'object') {
      if (arg.node) parentId = arg.node.id; else if (!parentId) parentId = arg.col?.root.id;
    }
    if (!parentId) {
      const lastId = ctx.workspaceState.get<string>('puffin.lastCollectionId');
      const col = (lastId ? store.findCollection(lastId) : undefined) || store.collections[0] || await store.addCollection('My Collection');
      parentId = col.root.id;
    }
    const folder = store.findFolder(parentId);
    if (folder) await ctx.workspaceState.update('puffin.lastCollectionId', folder.col.id);
    const req = newRequestShell('New Request');
    await store.addChild(parentId, req);
    await openRequestEditor(req.id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.newFolder', async (arg?: any) => {
    let parentId: string | undefined;
    if (typeof arg === 'string') parentId = arg;
    else if (arg && typeof arg === 'object') parentId = arg.node?.id || arg.col?.root.id;
    if (!parentId) {
      const col = await pickCollection('Add folder to which collection?');
      if (!col) return;
      parentId = col.root.id;
    }
    const name = await vscode.window.showInputBox({ prompt: 'Folder name' });
    if (!name?.trim()) return;
    const folder: TLFolder = { id: genId(), kind: 'folder', name: name.trim(), children: [] };
    await store.addChild(parentId, folder);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.openRequest', async (requestId: string) => {
    await openRequestEditor(requestId);
  }));

  async function openRequestEditor(requestId: string): Promise<void> {
    const found = store.findRequest(requestId);
    if (!found) return;
    await ctx.workspaceState.update('puffin.lastCollectionId', found.col.id);
    await panels.show(found.req, {
      onSave: r => store.updateRequest(r),
      onSend: r => { void sendAndShow(r, found.col); },
      onGetOAuth2Token: (oauth2Cfg, id) => getOAuth2Token(oauth2Cfg, id || requestId),
      onPickBinaryFile: pickBinaryFile,
      activeEnvName: () => activeEnvName(),
      resolvePreviewVars: async text => {
        const resolved = await resolveVarsFor(found.col);
        const prepared = prepareRequest(found.col, found.req, resolved.env);
        const vars = varsWithInheritance(resolved.vars, prepared.inheritedVars);
        return varEngine().substitute(text, vars);
      },
      onSaveExample: (_id, name, payload) => saveExample(requestId, name, payload),
      onDiffExample: (exampleId, current) => diffExample(requestId, exampleId, current),
      onPinSnapshot: (_id, payload) => pinSnapshot(requestId, payload),
      onSavePickedVar: async ({ name, value, scope, requestId: id }) => {
        const foundNow = store.locate(id);
        const result = await store.savePickedVariable({
          name,
          value,
          scope,
          collectionId: foundNow?.col.id
        });
        for (const item of result.secretWrites) await secretSet(item.id, item.value);
        if (result.activatedEnvironment) refreshEnvUi();
        await envPanels.reloadAll(store.environments);
        if (result.scope === 'environment' && result.envId) await openEnvEditor(result.envId);
      }
    });
    void panels.broadcastEnv(activeEnvName());
  }

  async function saveExample(requestId: string, name: string, payload: { status: number; statusText: string; headers: Record<string, string>; body: string }): Promise<SavedExample[] | undefined> {
    const found = store.findRequest(requestId);
    if (!found) return undefined;
    const example: SavedExample = {
      id: genId(),
      name: name.trim() || 'example',
      status: payload.status,
      statusText: payload.statusText || '',
      headers: payload.headers || {},
      body: (payload.body || '').slice(0, EXAMPLE_BODY_CAP),
      createdAt: Date.now()
    };
    const examples = [...(found.req.examples || []), example].slice(-EXAMPLE_MAX_COUNT);
    found.req.examples = examples;
    found.req.updatedAt = Date.now();
    await store.updateRequest(found.req);
    return examples;
  }

  async function pinSnapshot(requestId: string, payload: {
    status: number;
    headers: Record<string, string>;
    body: string;
    ignore: string[];
    headerNames: string[];
  }): Promise<{ snapshot: ResponseSnapshot; snapshotIgnore: string[]; snapshotHeaders: string[] } | undefined> {
    const found = store.findRequest(requestId);
    if (!found) return undefined;
    const headerNames = payload.headerNames || [];
    const ignore = payload.ignore || [];
    found.req.snapshot = captureSnapshot({
      status: payload.status,
      headers: payload.headers,
      body: payload.body
    }, headerNames);
    found.req.snapshotIgnore = ignore.length ? ignore : undefined;
    found.req.snapshotHeaders = headerNames;
    found.req.updatedAt = Date.now();
    await store.updateRequest(found.req);
    return {
      snapshot: found.req.snapshot,
      snapshotIgnore: found.req.snapshotIgnore || [],
      snapshotHeaders: found.req.snapshotHeaders
    };
  }

  async function diffExample(requestId: string, exampleId: string, current: string): Promise<void> {
    const found = store.findRequest(requestId);
    const example = found?.req.examples?.find(item => item.id === exampleId);
    if (!example) {
      vscode.window.showInformationMessage('Save an example response first.');
      return;
    }
    const left = await vscode.workspace.openTextDocument({ language: 'json', content: exampleDocument(example) });
    const right = await vscode.workspace.openTextDocument({ language: 'json', content: current || '' });
    await vscode.commands.executeCommand('vscode.diff', left.uri, right.uri, `${example.name} ↔ response`);
  }

  function exampleDocument(example: SavedExample): string {
    const headers = Object.entries(example.headers || {}).map(([key, value]) => `${key}: ${value}`).join('\n');
    return `HTTP ${example.status} ${example.statusText}\n${headers}\n\n${example.body}`;
  }

  async function pickBinaryFile(): Promise<string | undefined> {
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Select file for binary body' });
    return uris?.[0]?.fsPath;
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.sendRequest', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id || arg?.req?.id;
    if (!id) return;
    const found = store.findRequest(id);
    if (!found) return;
    await sendAndShow(found.req, found.col);
  }));

  ['renameRequest', 'renameFolder'].forEach(cmd =>
    ctx.subscriptions.push(vscode.commands.registerCommand(`puffin.${cmd}`, async (arg?: any) => {
      const id = typeof arg === 'string' ? arg : arg?.node?.id;
      if (!id) return;
      const loc = store.locate(id);
      if (!loc) return;
      const current = loc.parent.children[loc.index].name;
      const name = await vscode.window.showInputBox({ prompt: 'New name', value: current });
      if (name?.trim()) await store.renameNode(id, name.trim());
    }))
  );

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.duplicateRequest', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    if (id) await store.duplicateNode(id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deleteRequest', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    if (!id) return;
    const loc = store.locate(id);
    if (!loc) return;
    const name = loc.parent.children[loc.index].name;
    const yes = await vscode.window.showWarningMessage(`Delete request "${name}"?`, { modal: true }, 'Delete');
    if (yes === 'Delete') await store.deleteNode(id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deleteFolder', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    if (!id) return;
    const loc = store.locate(id);
    if (!loc) return;
    const n = loc.parent.children[loc.index];
    const count = countRequests(n as TLFolder);
    const yes = await vscode.window.showWarningMessage(
      `Delete folder "${n.name}"${count ? ` and its ${count} request(s)` : ''}?`, { modal: true }, 'Delete');
    if (yes === 'Delete') await store.deleteNode(id);
  }));

  function countRequests(f: TLFolder): number {
    let n = 0;
    for (const ch of f.children) { if (isFolder(ch)) n += countRequests(ch); else n++; }
    return n;
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.moveRequest', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    if (!id) return;
    const dest = await pickTargetQuickPick('Move to…');
    if (!dest) return;
    await store.moveNode(id, dest.colId, dest.parentId);
  }));

  async function pickTargetQuickPick(title: string): Promise<{ colId: string; parentId: string | null } | undefined> {
    type Item = vscode.QuickPickItem & { colId: string; parentId: string | null };
    const items: Item[] = [];
    for (const c of store.collections) {
      items.push({ label: c.name, description: 'collection root', colId: c.id, parentId: null });
      const walk = (f: TLFolder, path: string) => {
        for (const ch of f.children) {
          if (isFolder(ch)) {
            items.push({ label: `${path}${ch.name}`, description: 'folder', colId: c.id, parentId: ch.id });
            walk(ch, `${path}${ch.name} / `);
          }
        }
      };
      walk(c.root, '');
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: title });
    return pick ? { colId: pick.colId, parentId: pick.parentId } : undefined;
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.renameCollection', async (arg?: any) => {
    const col = resolveCollectionArg(arg);
    if (!col) return;
    const name = await vscode.window.showInputBox({ prompt: 'New collection name', value: col.name });
    if (name?.trim()) await store.renameCollection(col, name.trim());
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.duplicateCollection', async (arg?: any) => {
    const col = resolveCollectionArg(arg);
    if (col) await store.duplicateCollection(col.id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deleteCollection', async (arg?: any) => {
    const col = resolveCollectionArg(arg);
    if (!col) return;
    const yes = await vscode.window.showWarningMessage(
      `Delete collection "${col.name}" with ${countRequests(col.root)} request(s)?`, { modal: true }, 'Delete');
    if (yes === 'Delete') await store.deleteCollection(col.id);
  }));

  function resolveCollectionArg(arg?: any): TLCollection | undefined {
    if (arg && typeof arg === 'object' && 'col' in arg) return arg.col as TLCollection;
    if (typeof arg === 'string') return store.findCollection(arg);
    return undefined;
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.exportCollection', async (arg?: any) => {
    const col = resolveCollectionArg(arg) || await pickCollection('Export which collection?');
    if (!col) return;
    const json = exportToPostmanV21(col, store.environments);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`${col.name.replace(/[^\w-]+/g, '_')}.postman_collection.json`),
      filters: { JSON: ['json'] }
    });
    if (uri) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));
      vscode.window.showInformationMessage(`Exported ${uri.fsPath}`);
    }
  }));

  // ---------------- runner ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.runCollection', async (arg?: any) => {
    const col = resolveCollectionArg(arg) || await pickCollection('Run which collection?');
    if (!col) return;

    // Pro gate when the collection contains non-HTTP requests
    if (collectionHasNonHttp(col) && !await requirePro(ctx, getLicenseState, 'WebSocket/SSE/gRPC collection runs')) return;

    const runOpts = await promptRunOptions();
    if (!runOpts) return;
    await executeRun(col, col.root, runOpts);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.runFolder', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    const found = id ? store.findFolder(id) : undefined;
    if (!found) return;
    if (collectionHasNonHttp(found.col) && !await requirePro(ctx, getLicenseState, 'WebSocket/SSE/gRPC collection runs')) return;
    const runOpts = await promptRunOptions();
    if (!runOpts) return;
    await executeRun(found.col, found.folder, runOpts);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.runRequest', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id || arg?.req?.id;
    const found = id ? store.findRequest(id) : undefined;
    if (!found) return;
    const protocol = found.req.protocol || 'http';
    if (protocol !== 'http' && !await requirePro(ctx, getLicenseState, `${protocolLabel(protocol)} requests`)) return;
    const runOpts = await promptRunOptions();
    if (!runOpts) return;
    await executeRun(found.col, found.col.root, {
      ...runOpts,
      onlyIds: [found.req.id],
      label: `${found.col.name} / ${found.req.name}`
    });
  }));

  async function promptRunOptions(): Promise<{ iterations: number; delayMs: number; dataRows?: Record<string, string>[] } | undefined> {
    const iterationsStr = await vscode.window.showInputBox({
      prompt: 'Number of iterations', value: '1',
      validateInput: (v: string) => (/^\d+$/.test(v) && Number(v) > 0) ? undefined : 'Enter a positive integer'
    });
    if (!iterationsStr) return undefined;
    const delayStr = await vscode.window.showInputBox({ prompt: 'Delay between requests (ms)', value: '0' });
    const iterations = Number(iterationsStr);
    const delayMs = Math.max(0, Number(delayStr || 0));

    // Same Pro gate as before: fixed iterations stay available; the data file does not.
    const useData = await vscode.window.showQuickPick(['No — fixed iterations', 'Yes — pick CSV/JSON data file (Pro)'], {
      placeHolder: 'Data-driven run?'
    });
    if (!useData?.startsWith('Yes')) return { iterations, delayMs };
    if (!await requirePro(ctx, getLicenseState, 'Data-driven runs')) return undefined;
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, title: 'Select CSV or JSON data file',
      filters: { Data: ['csv', 'json'] }
    });
    if (!picked?.[0]) return undefined;
    try {
      const dataRows = await loadDataRows(picked[0].fsPath);
      if (!dataRows.length) {
        vscode.window.showErrorMessage('Data file has no rows.');
        return undefined;
      }
      return { iterations, delayMs, dataRows };
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not read data file: ${e.message}`);
      return undefined;
    }
  }

  async function executeRun(
    col: TLCollection,
    folder: TLFolder,
    opts: {
      iterations: number;
      delayMs: number;
      dataRows?: Record<string, string>[];
      onlyIds?: string[];
      onlyItems?: RerunItem[];
      label?: string;
    }
  ): Promise<void> {
    const label = opts.label || (folder.id === col.root.id ? col.name : `${col.name} / ${folder.name}`);
    let tls: TlsSettings | undefined;
    try { tls = await readTls(); } catch (e: any) {
      vscode.window.showErrorMessage(e.message || String(e));
      return;
    }
    const linked = await linkedContract(col);
    if (linked && 'error' in linked) {
      vscode.window.showErrorMessage(`OpenAPI spec: ${linked.error}`);
      return;
    }
    const contractDoc = linked && 'doc' in linked ? linked.doc : undefined;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Running "${label}"`, cancellable: true },
      async (progress, token) => {
        const runner = new CollectionRunner();
        token.onCancellationRequested(() => runner.abort());
        const resolved = await resolveVarsFor(col);
        const c = cfg();
        const sub = runner.onProgress(p => progress.report({ message: `${p.index}/${p.total} · ${p.name}`, increment: p.total ? (100 / p.total) : 0 }));
        try {
          const report = await runner.run(
            label, folder,
            {
              timeoutMs: c.timeoutMs, followRedirects: c.followRedirects, rememberCookies: c.rememberCookies,
              cookieJar, varEngine: varEngine(), tls, tokenStore: oauthStore, secretGet
            },
            resolved, secretGet, opts.iterations, opts.delayMs,
            {
              iterationCount: opts.iterations, delayMs: opts.delayMs, dataRows: opts.dataRows,
              onlyRequestIds: opts.onlyIds, onlyItems: opts.onlyItems, collection: col,
              contract: contractDoc ? { document: contractDoc } : undefined,
              onScriptVars: async (envId, setVars, unsetVars, setGlobals) => {
                await persistScriptVars(envId, { ...setVars, ...(setGlobals || {}) }, unsetVars);
              },
              onCollectionVars: async (setVars) => {
                await store.applyCollectionVarWrites(col.id, setVars);
              }
            }
          );
          for (const item of report.items) {
            await pushHistoryById(item.requestId, item.result, col, false);
          }
          try {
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
          } catch { /* run history is best-effort */ }
          sidebar.refresh();
          for (const id of [...new Set(report.items.map(item => item.requestId))]) {
            await panels.postRunHistory(id);
          }
          showRunnerReport(
            report,
            (ids, items) => {
              void executeRun(col, folder, {
                iterations: 1,
                delayMs: 0,
                onlyIds: items?.length ? undefined : ids,
                onlyItems: items?.length ? items : undefined,
                label
              });
            },
            runHistory.flagsFor(report.items.map(item => item.requestId))
          );
          if (report.failed > 0 || report.errors > 0) {
            vscode.window.showWarningMessage(`Runner finished with failures (${report.failed} failed assertions, ${report.errors} errors).`);
          } else {
            vscode.window.showInformationMessage(`Runner finished OK — ${(report.totalMs / 1000).toFixed(1)}s.`);
          }
        } finally {
          sub.dispose();
        }
      }
    );
  }

  async function pushHistoryById(requestId: string, result: SendResultLike, col: TLCollection, trackRun = true): Promise<void> {
    const found = store.findRequest(requestId);
    if (found) await pushHistory(found.req, result, col, trackRun);
  }

  // ---------------- environments ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.newEnvironment', async () => {
    const name = await vscode.window.showInputBox({ prompt: 'Environment name (e.g. staging)' });
    if (name?.trim()) {
      const env = await store.addEnvironment(name.trim());
      await openEnvEditor(env.id);
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.editEnvironment', async (envId?: string) => {
    const id = envId || await pickEnvironment('Edit which environment?');
    if (id) await openEnvEditor(id);
  }));

  async function openEnvEditor(envId: string): Promise<void> {
    const env = store.findEnvironment(envId);
    if (!env) return;
    await envPanels.show(env, {
      onSave: (envId, drafts, secrets, loadedKeys, auth) => store.saveEnvironmentVariables(envId, drafts, secrets, loadedKeys, auth),
      secretGet, secretSet, secretDelete
    });
  }

  async function pickEnvironment(placeHolder: string): Promise<string | undefined> {
    if (!store.environments.length) return undefined;
    const pick = await vscode.window.showQuickPick(
      store.environments.map(e => ({ label: e.name, id: e.id })),
      { placeHolder });
    return pick?.id;
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.setActiveEnvironment', async (envId?: unknown) => {
    if (typeof envId === 'string') {
      await store.saveActiveEnvironment(envId || null);
      refreshEnvUi();
      return;
    }
    const items = [
      { label: '$(circle-slash) No Environment', id: '' },
      ...store.environments.map(e => ({ label: `$(circle-filled) ${e.name}`, id: e.id }))
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select active environment' });
    if (!pick) return;
    await store.saveActiveEnvironment(pick.id || null);
    refreshEnvUi();
    vscode.window.showInformationMessage(`Active environment: ${activeEnvName() || 'none'}`);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.clearActiveEnvironment', async () => {
    await store.saveActiveEnvironment(null);
    refreshEnvUi();
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.duplicateEnvironment', async (envId?: string) => {
    const id = envId || await pickEnvironment('Duplicate which environment?');
    if (id) await store.duplicateEnvironment(id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deleteEnvironment', async (envId?: string) => {
    const id = envId || await pickEnvironment('Delete which environment?');
    if (!id) return;
    const env = store.findEnvironment(id);
    const yes = await vscode.window.showWarningMessage(`Delete environment "${env?.name}"?`, { modal: true }, 'Delete');
    if (yes === 'Delete') await store.deleteEnvironment(id);
  }));

  // ---------------- imports ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.importCurl', async () => {
    const clip = await vscode.env.clipboard.readText();
    const cmd = await vscode.window.showInputBox({
      prompt: 'Paste cURL command', value: clip.startsWith('curl') ? clip : '',
      ignoreFocusOut: true
    });
    if (!cmd?.trim()) return;
    await importCurlToStore(cmd);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.importFromEditorSelection', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.selection.isEmpty) return;
    await importCurlToStore(ed.document.getText(ed.selection));
  }));

  async function importCurlToStore(cmd: string): Promise<void> {
    try {
      const parsed = parseCurl(cmd);
      const col = await pickCollection('Import into which collection?');
      if (!col) return;
      const name = await vscode.window.showInputBox({ prompt: 'Request name', value: new URL(/^https?:\/\//.test(parsed.url) ? parsed.url : 'https://' + parsed.url).hostname + ' request' });
      const req: TLRequest = {
        id: genId(),
        name: name?.trim() || 'cURL import',
        method: parsed.method,
        url: parsed.url,
        headers: parsed.headers,
        body: parsed.body,
        auth: parsed.auth,
        insecure: parsed.insecure,
        scripts: { preRequest: [], test: [] },
        createdAt: now(), updatedAt: now()
      };
      await store.addChild(col.root.id, req);
      vscode.window.showInformationMessage(`Imported "${req.name}" into "${col.name}".`);
      await openRequestEditor(req.id);
    } catch (e: any) {
      vscode.window.showErrorMessage(`cURL import failed: ${e.message}`);
    }
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.exportHttp', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id;
    const folder = id ? store.findFolder(id) : undefined;
    const col = folder?.col || resolveCollectionArg(arg) || await pickCollection('Export which collection as .http?');
    const root = folder?.folder || col?.root;
    if (!col || !root) return;
    const text = folderToHttp(root);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`${col.name.replace(/[^\w.-]+/g, '_')}.http`),
      filters: { HTTP: ['http', 'rest'] }
    });
    if (uri) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
      vscode.window.showInformationMessage(`Exported ${uri.fsPath}`);
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.importHttp', async () => {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { HTTP: ['http', 'rest'] },
      title: 'Import .http / .rest file'
    });
    if (!uris?.[0]) return;
    const text = Buffer.from(await vscode.workspace.fs.readFile(uris[0])).toString('utf8');
    const blocks = parseHttp(text);
    if (!blocks.length) {
      vscode.window.showErrorMessage('No HTTP requests found in that file.');
      return;
    }
    const col = await pickCollection('Import into which collection?');
    if (!col) return;
    for (const block of blocks) {
      const req = newRequestShell(block.name, block.url, block.method);
      req.headers = block.headers;
      req.body = block.body;
      await store.addChild(col.root.id, req);
    }
    vscode.window.showInformationMessage(`Imported ${blocks.length} request(s) into "${col.name}".`);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.sendHttpRequest', async (arg?: { text?: string; name?: string }) => {
    const text = arg?.text || vscode.window.activeTextEditor?.document.getText() || '';
    const blocks = parseHttp(text);
    const block = blocks[0];
    if (!block) {
      vscode.window.showWarningMessage('No HTTP request found to send.');
      return;
    }
    let col = store.collections.find(item => item.name === 'HTTP files');
    if (!col) col = await store.addCollection('HTTP files');
    const existing = col.root.children.find(node => !isFolder(node) && node.name === block.name && node.url === block.url) as TLRequest | undefined;
    let req = existing;
    if (req) {
      req.method = block.method;
      req.headers = block.headers;
      req.body = block.body;
      req.updatedAt = now();
      await store.updateRequest(req);
    } else {
      req = newRequestShell(block.name, block.url, block.method);
      req.headers = block.headers;
      req.body = block.body;
      await store.addChild(col.root.id, req);
    }
    await openRequestEditor(req.id);
    await sendAndShow(req, col);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.editInheritance', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.node?.id || arg?.col?.id;
    if (!id) return;
    const asCollection = store.findCollection(id);
    const asFolder = asCollection ? undefined : store.findFolder(id);
    const col = asCollection || asFolder?.col;
    if (!col) return;
    const folder = asCollection ? undefined : asFolder?.folder;
    const target = {
      id,
      title: folder ? `${col.name} / ${folder.name}` : col.name,
      auth: folder ? folder.auth : col.auth,
      headers: folder ? folder.headers : col.headers,
      variables: folder ? folder.variables : col.variables
    };
    await editInheritedSettings(target, async patch => {
      await store.updateInheritedSettings(id, patch);
    });
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.setClientCertPassphrase', async () => {
    const value = await vscode.window.showInputBox({
      prompt: 'Client certificate key passphrase (stored in Secret Storage)',
      password: true,
      ignoreFocusOut: true
    });
    if (value === undefined) return;
    if (!value) await ctx.secrets.delete('puffin.tls.clientKeyPassphrase');
    else await ctx.secrets.store('puffin.tls.clientKeyPassphrase', value);
    vscode.window.showInformationMessage(value ? 'Client key passphrase saved.' : 'Client key passphrase cleared.');
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.importOpenApi', async () => {
    if (!await requirePro(ctx, getLicenseState, 'OpenAPI import')) return;
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true, title: 'Select OpenAPI 3 JSON/YAML files',
      filters: { 'OpenAPI': ['json', 'yaml', 'yml'] }
    });
    if (!uris?.length) return;
    const { importOpenApi } = await import('./openapi');
    const texts: string[] = [];
    for (const u of uris) {
      try { texts.push(Buffer.from(await vscode.workspace.fs.readFile(u)).toString('utf8')); }
      catch (e: any) { vscode.window.showErrorMessage(`Could not read ${u.fsPath}: ${e.message}`); }
    }
    const result = importOpenApi(texts);
    await store.insertImported(result.collections, result.environments);
    const notes = result.summary.notes.length ? `\n${result.summary.notes.join('\n')}` : '';
    vscode.window.showInformationMessage(
      `Imported: ${result.summary.collections} collection(s), ${result.summary.folders} folder(s), ${result.summary.requests} request(s), ${result.summary.environments} environment(s).${notes}`
    );
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.exportOpenApi', async (arg?: any) => {
    if (!await requirePro(ctx, getLicenseState, 'OpenAPI export')) return;
    const col = resolveCollectionArg(arg) || await pickCollection('Export which collection as OpenAPI?');
    if (!col) return;
    const { exportToOpenApi } = await import('./openapi');
    const json = exportToOpenApi(col);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`${col.name.replace(/[^\w-]+/g, '_')}.openapi.json`),
      filters: { JSON: ['json'] }
    });
    if (uri) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));
      vscode.window.showInformationMessage(`Exported OpenAPI to ${uri.fsPath}`);
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.linkOpenApi', async (arg?: any) => {
    if (!await requirePro(ctx, getLicenseState, 'OpenAPI contract')) return;
    const col = resolveCollectionArg(arg) || await pickCollection('Link an OpenAPI spec to which collection?');
    if (!col) return;
    if (col.openapi?.path) {
      const pick = await vscode.window.showQuickPick([
        { label: 'Choose a different OpenAPI file…', action: 'choose' as const },
        { label: 'Unlink OpenAPI spec', description: col.openapi.path, action: 'unlink' as const }
      ], { placeHolder: `OpenAPI spec for ${col.name}` });
      if (!pick) return;
      if (pick.action === 'unlink') {
        await store.setOpenApiLink(col.id, undefined);
        vscode.window.showInformationMessage(`Unlinked OpenAPI spec from ${col.name}.`);
        return;
      }
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      title: 'Select an OpenAPI 3 JSON or YAML file',
      filters: { OpenAPI: ['json', 'yaml', 'yml'] }
    });
    if (!picked?.[0]) return;
    try {
      const bytes = await vscode.workspace.fs.readFile(picked[0]);
      loadOpenApiText(Buffer.from(bytes).toString('utf8'));
    } catch (e: any) {
      vscode.window.showErrorMessage(`OpenAPI spec: ${e.message || e}`);
      return;
    }
    const stored = specPathForStorage(picked[0].fsPath, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
    await store.setOpenApiLink(col.id, stored);
    vscode.window.showInformationMessage(`Linked OpenAPI spec to ${col.name}. Sends and collection runs will check drift.`);
  }));

  // ---------------- AI (BYOK, Pro) ----------------
  const AI_SECRET_KEY = 'puffin.aiKey';
  async function aiOptions(): Promise<{ provider: any; model: string; baseUrl?: string; apiKey: string } | undefined> {
    const c = vscode.workspace.getConfiguration('puffin');
    const provider = c.get<string>('aiProvider', 'openai');
    const model = c.get<string>('aiModel', 'gpt-4o-mini') || 'gpt-4o-mini';
    const baseUrl = (c.get<string>('aiBaseUrl') || '').trim() || undefined;
    const apiKey = (await ctx.secrets.get(AI_SECRET_KEY))
      || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    if (!apiKey) {
      const set = await vscode.window.showWarningMessage(
        'No AI key configured. Set one to use Pro AI features (stored securely, never in the data file).',
        'Set AI Key'
      );
      if (set === 'Set AI Key') void vscode.commands.executeCommand('puffin.setAiKey');
      return undefined;
    }
    return { provider, model, baseUrl, apiKey };
  }

  function aiInputFromLastSent(): { method: string; url: string; status?: number; statusText?: string; headers?: Record<string, string>; bodyText?: string; error?: string; tests?: { name: string; pass: boolean; error?: string }[] } | undefined {
    if (!lastSent) {
      vscode.window.showInformationMessage('Send a request first, then use AI on its response.');
      return undefined;
    }
    const r = lastSent.result;
    return {
      method: r.request.method,
      url: r.request.url,
      status: r.response?.status,
      statusText: r.response?.statusText,
      headers: r.response?.headers,
      bodyText: r.response?.bodyText,
      error: r.error,
      tests: r.tests
    };
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.setAiKey', async () => {
    if (!await requirePro(ctx, getLicenseState, 'AI features')) return;
    const key = await vscode.window.showInputBox({
      prompt: 'Enter your AI API key (stored in VS Code encrypted storage)',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'sk-...'
    });
    if (!key?.trim()) return;
    await ctx.secrets.store(AI_SECRET_KEY, key.trim());
    vscode.window.showInformationMessage('AI key saved securely.');
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.aiExplainResponse', async () => {
    if (!await requirePro(ctx, getLicenseState, 'AI explain')) return;
    const input = aiInputFromLastSent();
    const opts = input ? await aiOptions() : undefined;
    if (!input || !opts) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'AI is explaining the response…' }, async () => {
      try {
        const { chat, buildExplainPrompt } = await import('./ai');
        const out = await chat(opts as any, buildExplainPrompt(input));
        const doc = await vscode.workspace.openTextDocument({
          content: `# AI explanation — ${input.method} ${input.url}\n\n${out}`,
          language: 'markdown'
        });
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
      } catch (e: any) {
        vscode.window.showErrorMessage(`AI explain failed: ${e.message}`);
      }
    });
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.aiGenerateTests', async () => {
    if (!await requirePro(ctx, getLicenseState, 'AI test generation')) return;
    const input = aiInputFromLastSent();
    const opts = input ? await aiOptions() : undefined;
    if (!input || !opts || !lastSent) return;
    const targetRequestId = lastSent.requestId;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'AI is generating tests…' }, async () => {
      try {
        const { chat, buildTestsPrompt } = await import('./ai');
        let code = (await chat(opts as any, buildTestsPrompt(input))).trim();
        // Strip accidental fences
        code = code.replace(/^```(?:js|javascript)?\n/, '').replace(/\n```$/, '');
        const pick = await vscode.window.showQuickPick(['Insert into Tests tab', 'Open in editor only'], {
          placeHolder: 'AI generated test code — what next?'
        });
        if (!pick) return;
        if (pick.startsWith('Insert')) {
          void panels.postAiTests(targetRequestId, code);
          vscode.window.showInformationMessage('Inserted AI tests into the request Tests tab (unsaved).');
        } else {
          const doc = await vscode.workspace.openTextDocument({ content: code, language: 'javascript' });
          await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
        }
      } catch (e: any) {
        vscode.window.showErrorMessage(`AI test generation failed: ${e.message}`);
      }
    });
  }));

  // ---------------- code generation / copy as code ----------------
  function snippetTarget(arg: any): { req: TLRequest; col?: TLCollection } | undefined {
    const draft: TLRequest | undefined = arg?.request;
    const id = draft?.id ?? arg?.requestId ?? (typeof arg === 'string' ? arg : arg?.node?.id ?? arg?.req?.id ?? lastSent?.requestId);
    const found = id ? store.findRequest(id) : undefined;
    const req = draft ?? found?.req;
    if (!req) return undefined;
    return { req, col: found?.col };
  }

  async function snippetContext(req: TLRequest, col?: TLCollection): Promise<SnippetResolveContext> {
    const resolved = await resolveVarsFor(col);
    const prepared = prepareRequest(col, req, resolved.env);
    let oauthAccessToken: string | undefined;
    if (prepared.request.auth?.type === 'oauth2') {
      oauthAccessToken = parseOAuth2Cache(await oauthStore.get(oauth2CacheKey(req.id)))?.accessToken;
    }
    return {
      vars: resolved.vars,
      secretKeys: secretKeysForEnv(resolved.env),
      oauthAccessToken,
      environment: resolved.env
    };
  }

  function rememberedSnippetLang(): SnippetLanguage {
    const stored = ctx.workspaceState.get<string>('puffin.snippetLang');
    return isSnippetLanguage(stored) ? stored : 'curl';
  }

  async function copySnippet(req: TLRequest, col: TLCollection | undefined, language: SnippetLanguage, keepPlaceholders: boolean, includeSecrets: boolean): Promise<void> {
    const context = await snippetContext(req, col);
    const result = snippetForRequest(req, col, context, language, { keepPlaceholders, includeSecrets });
    const secretValues: string[] = [];
    if (!includeSecrets) {
      for (const key of context.secretKeys) {
        const value = context.vars.get(key);
        if (value) secretValues.push(value);
      }
      if (context.oauthAccessToken) secretValues.push(context.oauthAccessToken);
    }
    const code = includeSecrets ? result.code : scrubSecretValues(result.code, secretValues);
    await vscode.env.clipboard.writeText(code);
    const notes = [`Copied as ${result.label}.`];
    if (!includeSecrets && code.includes(SECRET_PLACEHOLDER)) notes.push('Secret values were replaced with <SECRET>.');
    if (result.warnings.length) notes.push(result.warnings.join(' '));
    vscode.window.showInformationMessage(notes.join(' '));
    await ctx.workspaceState.update('puffin.snippetLang', language);
  }

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.generateCode', async (arg?: any) => {
    const target = snippetTarget(arg);
    if (!target) return;
    if ((target.req.protocol || 'http') !== 'http') {
      vscode.window.showWarningMessage(`Generate code only supports HTTP requests (this one is ${protocolLabel(target.req.protocol!)}).`);
      return;
    }
    const pick = await vscode.window.showQuickPick(
      SNIPPET_LANGUAGES.map(item => ({ label: item.label, description: item.id, language: item.id })),
      { placeHolder: 'Generate client code' }
    );
    if (!pick) return;
    const context = await snippetContext(target.req, target.col);
    const keepPlaceholders = ctx.workspaceState.get<boolean>('puffin.snippetKeepPlaceholders') === true;
    const result = snippetForRequest(target.req, target.col, context, pick.language, { keepPlaceholders, includeSecrets: false });
    const secretValues: string[] = [];
    for (const key of context.secretKeys) {
      const value = context.vars.get(key);
      if (value) secretValues.push(value);
    }
    if (context.oauthAccessToken) secretValues.push(context.oauthAccessToken);
    const code = scrubSecretValues(result.code, secretValues);
    const doc = await vscode.workspace.openTextDocument({ content: code, language: snippetVscodeLanguage(pick.language) });
    await vscode.window.showTextDocument(doc);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.copyRequestAsCode', async (arg?: any) => {
    const target = snippetTarget(arg);
    if (!target) {
      vscode.window.showInformationMessage('Open or select a request to copy it as code.');
      return;
    }
    if ((target.req.protocol || 'http') !== 'http') {
      vscode.window.showWarningMessage(`Copy as code only supports HTTP requests (this one is ${protocolLabel(target.req.protocol!)}).`);
      return;
    }
    let language: SnippetLanguage = isSnippetLanguage(arg?.language) ? arg.language : rememberedSnippetLang();
    let keepPlaceholders = !!arg?.keepPlaceholders;
    let includeSecrets = !!arg?.includeSecrets;
    if (!arg?.skipPick) {
      const picked = await pickSnippetOptions();
      if (!picked) return;
      language = picked.language;
      keepPlaceholders = picked.keepPlaceholders;
      includeSecrets = picked.includeSecrets;
      await ctx.workspaceState.update('puffin.snippetKeepPlaceholders', keepPlaceholders);
    }
    await copySnippet(target.req, target.col, language, keepPlaceholders, includeSecrets);
  }));

  function pickSnippetOptions(): Promise<{ language: SnippetLanguage; keepPlaceholders: boolean; includeSecrets: boolean } | undefined> {
    let keepPlaceholders = ctx.workspaceState.get<boolean>('puffin.snippetKeepPlaceholders') === true;
    let includeSecrets = false;
    const last = rememberedSnippetLang();
    const pick = vscode.window.createQuickPick<{ label: string; description?: string; language: SnippetLanguage }>();
    pick.title = 'Copy Request as Code';
    pick.placeholder = 'Choose a language. Use the buttons to keep {{variables}} or include secrets.';
    const items = SNIPPET_LANGUAGES.map(item => ({
      label: item.label,
      description: item.id === last ? 'last used' : undefined,
      language: item.id
    }));
    pick.items = [items.find(item => item.language === last)!, ...items.filter(item => item.language !== last)];
    const refreshButtons = () => {
      pick.buttons = [
        {
          iconPath: new vscode.ThemeIcon(keepPlaceholders ? 'check' : 'circle-outline'),
          tooltip: keepPlaceholders ? 'Keeping {{variables}}' : 'Keep {{variables}} as placeholders'
        },
        {
          iconPath: new vscode.ThemeIcon(includeSecrets ? 'key' : 'lock'),
          tooltip: includeSecrets ? 'Secret values will be copied' : 'Include secret values'
        }
      ];
    };
    refreshButtons();
    return new Promise(resolve => {
      let settled = false;
      const finish = (value: { language: SnippetLanguage; keepPlaceholders: boolean; includeSecrets: boolean } | undefined) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      pick.onDidTriggerButton(button => {
        const tip = button.tooltip || '';
        if (tip.startsWith('Keep') || tip.startsWith('Keeping')) keepPlaceholders = !keepPlaceholders;
        else includeSecrets = !includeSecrets;
        refreshButtons();
      });
      pick.onDidAccept(() => {
        const language = pick.selectedItems[0]?.language;
        pick.hide();
        finish(language ? { language, keepPlaceholders, includeSecrets } : undefined);
      });
      pick.onDidHide(() => { finish(undefined); pick.dispose(); });
      pick.show();
    });
  }

  // arg: request id, sidebar node, or { request } with an unsaved draft from the request panel
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.copyRequestAsCurl', async (arg?: any) => {
    const base = typeof arg === 'string' ? { requestId: arg } : (arg || {});
    await vscode.commands.executeCommand('puffin.copyRequestAsCode', {
      ...base,
      language: 'curl',
      keepPlaceholders: false,
      includeSecrets: false,
      skipPick: true
    });
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.setAuthForRequest', async () => {
    vscode.window.showInformationMessage('Use the Auth tab inside the request editor.');
  }));

  // ---------------- OAuth2 helper ----------------
  async function getOAuth2Token(oauth2: any, requestId: string): Promise<{ ok: boolean; error?: string }> {
    const found = store.findRequest(requestId);
    const resolved = await resolveVarsFor(found?.col);
    const sub = (value: string) => varEngine().substitute(value, resolved.vars);
    const field = async (raw: unknown): Promise<string> => sub(await materializeSecret(raw == null ? '' : String(raw), secretGet));
    const tokenUrl = await field(oauth2?.accessTokenUrl);
    if (!tokenUrl) return { ok: false, error: 'Token URL is required' };
    const grant = oauth2.grantType || 'client_credentials';
    try {
      let tokens;
      const clientId = await field(oauth2.clientId);
      const clientSecret = (await field(oauth2.clientSecret)) || undefined;
      const scope = (await field(oauth2.scope)) || undefined;
      const audience = (await field(oauth2.audience)) || undefined;
      if (grant === 'client_credentials') {
        tokens = await oauth2ClientCredentials(tokenUrl, clientId, clientSecret, scope, cfg().timeoutMs, audience);
      } else if (grant === 'password') {
        tokens = await oauth2Password(tokenUrl, clientId, clientSecret, await field(oauth2.username), await field(oauth2.password), scope, cfg().timeoutMs, audience);
      } else {
        const authorizationUrl = await field(oauth2.authorizationUrl);
        if (!authorizationUrl) return { ok: false, error: 'Auth URL is required for authorization_code flow' };
        const redirect = oauth2.redirect === 'vscode' ? 'vscode' : 'loopback';
        tokens = await oauth2AuthorizationCode({
          authorizationUrl,
          tokenUrl,
          clientId,
          clientSecret,
          scope,
          audience,
          callbackPort: cfg().oauth2Port,
          redirect,
          redirectUri: redirect === 'vscode' ? `${vscode.env.uriScheme}://kienvo.puffin/oauth2` : undefined,
          openUrl: async (url) => { await vscode.env.openExternal(vscode.Uri.parse(url)); },
          externalizeRedirect: async (local) => (await vscode.env.asExternalUri(vscode.Uri.parse(local))).toString(true)
        });
      }
      await oauthStore.store(oauth2CacheKey(requestId), serializeOAuth2Cache(tokens));
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  // ---------------- history ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.openHistoryEntry', async (entryId?: string) => {
    const entry = store.history.find(h => h.id === entryId);
    if (!entry) return;
    if (entry.requestId && store.findRequest(entry.requestId)) {
      await openRequestEditor(entry.requestId);
    } else {
      // recreate as ad-hoc request in a scratch collection
      let scratch = store.collections.find(c => c.name === '__History__');
      if (!scratch) scratch = await store.addCollection('__History__');
      const req: TLRequest = {
        id: genId(), name: entry.requestName, method: entry.method, url: entry.url, headers: [],
        body: entry.requestBodyText ? { mode: 'text', text: entry.requestBodyText } : { mode: 'none' },
        createdAt: now(), updatedAt: now()
      };
      await store.addChild(scratch.root.id, req);
      await openRequestEditor(req.id);
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.replayHistory', async (arg?: any) => {
    const entryId = typeof arg === 'string' ? arg : arg?.entry?.id;
    const entry = store.history.find(h => h.id === entryId);
    if (!entry) return;
    if (entry.requestId && store.findRequest(entry.requestId)) {
      const found = store.findRequest(entry.requestId)!;
      await sendAndShow(found.req, found.col);
    } else {
      const req = newRequestShell(entry.requestName, entry.url, entry.method);
      const result = await sendAndShow(req);
      void result;
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deleteHistoryEntry', async (arg?: any) => {
    const id = typeof arg === 'string' ? arg : arg?.entry?.id;
    if (id) await store.deleteHistoryEntry(id);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.clearHistory', async () => {
    await store.clearHistory();
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.clearRunHistory', async () => {
    await runHistory.clear();
    sidebar.refresh();
    await panels.broadcastRunHistory();
    vscode.window.showInformationMessage('Run history cleared.');
  }));

  // ---------------- license commands ----------------
  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.activateLicense', async () => {
    const key = await vscode.window.showInputBox({
      prompt: 'Enter your Puffin Pro license key',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'TL-XXXX-XXXX-XXXX'
    });
    if (!key?.trim()) return;
    const result = await activateLicense(ctx, key.trim());
    licenseState = result.state;
    await vscode.commands.executeCommand('setContext', 'puffin.isPro', isProState(licenseState));
    refreshLicenseUi();
    sidebar.refresh();
    void panels.broadcastLicense(licenseState);
    if (result.ok) {
      vscode.window.showInformationMessage(result.message);
    } else {
      vscode.window.showErrorMessage(`License activation failed: ${result.message}`);
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.deactivateLicense', async () => {
    const yes = await vscode.window.showWarningMessage('Deactivate Puffin Pro on this machine?', { modal: true }, 'Deactivate');
    if (yes !== 'Deactivate') return;
    licenseState = await deactivateLicense(ctx);
    await vscode.commands.executeCommand('setContext', 'puffin.isPro', isProState(licenseState));
    refreshLicenseUi();
    sidebar.refresh();
    void panels.broadcastLicense(licenseState);
    vscode.window.showInformationMessage('License deactivated. You are now on Puffin Free.');
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.manageLicense', async () => {
    const s = await refreshLicenseState();
    const detail = s.tier === 'pro'
      ? `Pro active${s.email ? ` (${s.email})` : ''}${s.offline ? ' — offline grace' : ''}.`
      : s.tier === 'trial'
        ? `Trial: ${s.daysLeft ?? 0} day(s) left. Pro features are unlocked during the trial.`
        : 'Free plan. Trial expired or no license.';
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(key) Activate License', id: 'activate' },
        { label: '$(circle-slash) Deactivate License', id: 'deactivate' },
        { label: '$(info) Close', id: 'close' }
      ],
      { placeHolder: `Puffin license — ${detail}` }
    );
    if (pick?.id === 'activate') void vscode.commands.executeCommand('puffin.activateLicense');
    if (pick?.id === 'deactivate') void vscode.commands.executeCommand('puffin.deactivateLicense');
  }));

  // Re-validate when license settings change
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('puffin.licenseKey') || e.affectsConfiguration('puffin.licenseWorkerUrl')) {
      void refreshLicenseState();
    }
    if (
      e.affectsConfiguration('puffin.dataFilePath')
      || e.affectsConfiguration('puffin.storageMode')
      || e.affectsConfiguration('puffin.runHistoryLimit')
    ) {
      void (async () => {
        if (e.affectsConfiguration('puffin.dataFilePath') || e.affectsConfiguration('puffin.storageMode')) {
          await store.load();
        }
        await reloadRunHistory();
        sidebar.refresh();
        void panels.broadcastRunHistory();
      })();
    }
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('puffin.migrateToMultiFile', async () => {
    if (!await requirePro(ctx, getLicenseState, 'Git-native multi-file storage')) return;
    const cfg = vscode.workspace.getConfiguration('puffin');
    const custom = (cfg.get<string>('dataFilePath') || '').trim();
    // Default source: current single file (or the configured file)
    const source = custom && custom.endsWith('.json')
      ? resolveCustomPath(custom)
      : defaultSingleFilePath(ctx);
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, canSelectFiles: false, canSelectFolders: true,
      title: 'Choose a folder for Git-native Puffin storage'
    });
    if (!picked?.[0]) return;
    const dir = picked[0].fsPath;
    try {
      const counts = await migrateSingleToDirectory(source, dir);
      await cfg.update('dataFilePath', dir, vscode.ConfigurationTarget.Workspace);
      await store.load();
      sidebar.refresh();
      vscode.window.showInformationMessage(
        `Migrated ${counts.collections} collection(s) to ${dir} (history.json and run-history.json are git-ignored).`
      );
    } catch (e: any) {
      vscode.window.showErrorMessage(`Migration failed: ${e.message}`);
    }
  }));

  void getLicenseState;
}

export function deactivate(): void { /* nothing */ }

function resolveCustomPath(custom: string): string {
  let p = custom.trim();
  if (p.startsWith('~')) p = path.join(process.env.HOME || '', p.slice(1));
  if (!path.isAbsolute(p)) {
    const roots = vscode.workspace.workspaceFolders;
    p = path.join(roots?.[0]?.uri.fsPath || process.cwd(), p);
  }
  return p;
}

function readRunHistoryLimit(): number {
  return clampRunHistoryLimit(vscode.workspace.getConfiguration('puffin').get('runHistoryLimit'));
}

function resolveRunHistoryPath(ctx: vscode.ExtensionContext, getLicense: () => LicenseState): string {
  const cfg = vscode.workspace.getConfiguration('puffin');
  const custom = (cfg.get<string>('dataFilePath') || '').trim();
  const modeSetting = (cfg.get<string>('storageMode') || 'auto') as StorageModeSetting;
  if (custom) {
    const resolved = resolveCustomPath(custom);
    if (detectStorageMode(resolved, modeSetting) === 'directory' && isProState(getLicense())) {
      return path.join(resolved, RUN_HISTORY_FILENAME);
    }
  }
  return path.join(path.dirname(defaultSingleFilePath(ctx)), RUN_HISTORY_FILENAME);
}

function defaultSingleFilePath(ctx: vscode.ExtensionContext): string {
  const ws = vscode.workspace.workspaceFolders?.[0];
  const dir = ws
    ? path.join(ctx.storageUri?.fsPath || ctx.globalStorageUri.fsPath, ws.uri.fsPath.replace(/[\/:]/g, '_'))
    : ctx.globalStorageUri.fsPath;
  return path.join(dir, DEFAULT_DATA_FILENAME);
}

function resolveStorageAdapter(
  ctx: vscode.ExtensionContext,
  getLicense: () => LicenseState,
  opts: { onFreeDirectory?: () => void } = {}
): PersistenceAdapter {
  const cfg = vscode.workspace.getConfiguration('puffin');
  const custom = (cfg.get<string>('dataFilePath') || '').trim();
  const modeSetting = (cfg.get<string>('storageMode') || 'auto') as StorageModeSetting;

  if (!custom) {
    return new SingleFileAdapter(() => defaultSingleFilePath(ctx));
  }
  const resolved = resolveCustomPath(custom);
  const mode = detectStorageMode(resolved, modeSetting);
  if (mode === 'directory') {
    if (!isProState(getLicense())) {
      opts.onFreeDirectory?.();
      return new SingleFileAdapter(() => defaultSingleFilePath(ctx));
    }
    return new DirectoryAdapter(() => resolved);
  }
  return new SingleFileAdapter(() => resolved);
}
