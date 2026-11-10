import * as vscode from 'vscode';
import { normalizeExtracts } from './extract';
import { TLRequest, HttpMethod, HTTP_METHODS, AuthConfig, BodyMode, ResponseSnapshot, genId, now } from './models';
import { diffSnapshot, normalizeHeaderNames, normalizeIgnoreList, renderSnapshotDiff, sanitizeSnapshot } from './snapshot';
import { LicenseState } from './license';
import { SNIPPET_LANGUAGES } from './snippets';
import { UI_CSS } from './uiTheme';
import { RUN_HISTORY_CSS } from './runHistoryView';
import { findLiteralMatches, highlightWindow, nearestMatchIndex, RESPONSE_FIND_ALL_MAX, RESPONSE_FIND_MATCH_CAP, RESPONSE_FIND_WINDOW } from './responseFind';
import { renderDriftSection } from './contract';

export interface RequestPanelCallbacks {
  onSave(req: TLRequest): Promise<void>;
  onSend(req: TLRequest): void;
  onGetOAuth2Token(oauth2: any, requestId: string): Promise<{ ok: boolean; error?: string } | string | null>;
  onPickBinaryFile(): Promise<string | undefined>;
  activeEnvName(): string;
  resolvePreviewVars(text: string): Promise<string>;
  onSaveExample?(requestId: string, name: string, payload: { status: number; statusText: string; headers: Record<string, string>; body: string }): Promise<any[] | undefined>;
  onDiffExample?(requestId: string, exampleId: string, current: string): Promise<void>;
  onPinSnapshot?(requestId: string, payload: {
    status: number;
    headers: Record<string, string>;
    body: string;
    ignore: string[];
    headerNames: string[];
  }): Promise<{ snapshot: ResponseSnapshot; snapshotIgnore: string[]; snapshotHeaders: string[] } | undefined>;
  onSavePickedVar?(input: { name: string; value: string; scope: 'environment' | 'collection'; requestId: string }): Promise<void>;
}

interface PanelSet { panel: vscode.WebviewPanel; req: TLRequest; callbacks: RequestPanelCallbacks; ready: boolean; pending: any[]; }

export type ResponseLayout = 'bottom' | 'right';

export class RequestPanelManager {
  private panels = new Map<string, PanelSet>();
  private getLicense: () => LicenseState = () => ({ tier: 'free', cachedAt: 0, lastCheck: 0 });
  private previewPicker = false;
  private renderRunHistory: (requestId: string) => string = () => '';

  /** Full request-editor document, for a preview outside a VS Code window. */
  previewDocument(cspSource = "'self'", flags?: { pickerOpen?: boolean }): string {
    this.previewPicker = !!flags?.pickerOpen;
    try {
      return this.renderHtml({ cspSource } as vscode.Webview);
    } finally {
      this.previewPicker = false;
    }
  }

  private snippetPrefs(): { lang: string; keepPlaceholders: boolean } {
    const stored = this.ctx.workspaceState.get<string>('puffin.snippetLang');
    const lang = stored && SNIPPET_LANGUAGES.some(item => item.id === stored) ? stored : 'curl';
    return {
      lang,
      keepPlaceholders: this.ctx.workspaceState.get<boolean>('puffin.snippetKeepPlaceholders') === true
    };
  }

  constructor(private ctx: vscode.ExtensionContext) {
    ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('puffin.responseLayout')) void this.broadcastWorkspace();
    }));
  }

  setLicenseGetter(getter: () => LicenseState): void {
    this.getLicense = getter;
  }

  setRunHistoryRenderer(renderer: (requestId: string) => string): void {
    this.renderRunHistory = renderer;
  }

  async show(req: TLRequest, callbacks: RequestPanelCallbacks): Promise<void> {
    const existing = this.panels.get(req.id);
    if (existing) {
      existing.callbacks = callbacks;
      existing.req = req;
      existing.panel.reveal(vscode.ViewColumn.One);
      await this.postRequest(existing.panel, req);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'puffin.request',
      `${req.protocol && req.protocol !== 'http' ? req.protocol.toUpperCase() : req.method} ${req.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableCommandUris: false,
        localResourceRoots: []
      }
    );
    const set: PanelSet = { panel, req, callbacks, ready: false, pending: [] };
    this.panels.set(req.id, set);

    panel.webview.html = this.renderHtml(panel.webview);

    panel.onDidDispose(() => this.panels.delete(req.id), null, this.ctx.subscriptions);

    panel.webview.onDidReceiveMessage(async (m: any) => {
      const cur = this.panels.get(req.id);
      if (!cur) return;
      switch (m?.type) {
        case 'ready': {
          cur.ready = true;
          await this.postRequest(cur.panel, cur.req);
          for (const p of cur.pending.splice(0)) {
            await cur.panel.webview.postMessage(p);
          }
          break;
        }
        case 'save': {
          cur.req = normalizeRequest(m.request, cur.req);
          await callbacks.onSave(cur.req);
          cur.panel.title = `${cur.req.protocol && cur.req.protocol !== 'http' ? cur.req.protocol.toUpperCase() : cur.req.method} ${cur.req.name}`;
          break;
        }
        case 'send': {
          const draft = normalizeRequest(m.request, cur.req);
          cur.req = draft; // keep latest edits even if user didn't save
          callbacks.onSend(draft);
          break;
        }
        case 'get-oauth2-token': {
          try {
            const token = await callbacks.onGetOAuth2Token(m.oauth2, cur.req.id);
            const ok = !!token && typeof token === 'object' ? token.ok !== false : !!token;
            const error = token && typeof token === 'object' ? token.error : undefined;
            await panel.webview.postMessage({ type: 'token', ok, error });
          } catch (e: any) {
            await panel.webview.postMessage({ type: 'token', ok: false, error: e.message });
          }
          break;
        }
        case 'save-example': {
          const name = await vscode.window.showInputBox({ prompt: 'Example name', value: 'example' });
          if (!name?.trim() || !cur.callbacks.onSaveExample) break;
          const examples = await cur.callbacks.onSaveExample(cur.req.id, name.trim(), {
            status: Number(m.status) || 0,
            statusText: String(m.statusText || ''),
            headers: m.headers && typeof m.headers === 'object' ? m.headers : {},
            body: String(m.body || '')
          });
          if (examples) {
            cur.req.examples = examples;
            await panel.webview.postMessage({ type: 'examples', examples });
          }
          break;
        }
        case 'diff-example': {
          if (cur.callbacks.onDiffExample) {
            await cur.callbacks.onDiffExample(cur.req.id, String(m.exampleId || ''), String(m.current || ''));
          }
          break;
        }
        case 'pin-snapshot': {
          if (!cur.callbacks.onPinSnapshot) break;
          const headerNames = normalizeHeaderNames(m.headerNames);
          const ignore = normalizeIgnoreList(m.ignore);
          const saved = await cur.callbacks.onPinSnapshot(cur.req.id, {
            status: Number(m.status) || 0,
            headers: m.headers && typeof m.headers === 'object' ? m.headers : {},
            body: String(m.body || ''),
            ignore,
            headerNames
          });
          if (!saved) break;
          cur.req.snapshot = saved.snapshot;
          cur.req.snapshotIgnore = saved.snapshotIgnore.length ? saved.snapshotIgnore : undefined;
          cur.req.snapshotHeaders = saved.snapshotHeaders;
          await panel.webview.postMessage({ type: 'snapshot', ...saved });
          break;
        }
        case 'pick-file': {
          const p = await callbacks.onPickBinaryFile();
          await panel.webview.postMessage({ type: 'file-picked', path: p || '' });
          break;
        }
        case 'resolve-vars': {
          const resolved = await cur.callbacks.resolvePreviewVars(String(m.text || ''));
          await panel.webview.postMessage({ type: 'vars-resolved', id: m.id, original: m.text, resolved });
          break;
        }
        case 'set-layout': {
          const layout = parseLayout(m.layout);
          await vscode.workspace.getConfiguration('puffin').update(
            'responseLayout', layout, vscode.ConfigurationTarget.Global
          );
          break;
        }
        case 'set-split': {
          const layout = parseLayout(m.layout);
          const pct = clampSplitPct(m.pct);
          await this.ctx.workspaceState.update(splitPctKey(layout), pct);
          break;
        }
        case 'activate-license': {
          void vscode.commands.executeCommand('puffin.activateLicense');
          break;
        }
        case 'ai-explain': {
          void vscode.commands.executeCommand('puffin.aiExplainResponse');
          break;
        }
        case 'ai-gen-tests': {
          void vscode.commands.executeCommand('puffin.aiGenerateTests');
          break;
        }
        case 'copy-curl':
        case 'copy-code': {
          const draft = normalizeRequest(m.request, cur.req);
          void vscode.commands.executeCommand('puffin.copyRequestAsCode', {
            request: draft,
            language: m.type === 'copy-curl' ? 'curl' : m.language,
            keepPlaceholders: !!m.keepPlaceholders,
            includeSecrets: !!m.includeSecrets,
            skipPick: true
          });
          break;
        }
        case 'snippet-prefs': {
          if (typeof m.language === 'string') await this.ctx.workspaceState.update('puffin.snippetLang', m.language);
          await this.ctx.workspaceState.update('puffin.snippetKeepPlaceholders', !!m.keepPlaceholders);
          break;
        }
        case 'copy-text': {
          await vscode.env.clipboard.writeText(String(m.text ?? ''));
          break;
        }
        case 'save-picked-var': {
          if (!cur.callbacks.onSavePickedVar) break;
          const scope = m.scope === 'collection' ? 'collection' : 'environment';
          await cur.callbacks.onSavePickedVar({
            name: typeof m.name === 'string' ? m.name : '',
            value: m.value == null ? '' : String(m.value),
            scope,
            requestId: cur.req.id
          });
          break;
        }
      }
    }, null, this.ctx.subscriptions);
  }

  private async safePost(requestId: string, message: any): Promise<void> {
    const set = this.panels.get(requestId);
    if (!set) return;
    if (!set.ready) { set.pending.push(message); return; }
    try {
      await set.panel.webview.postMessage(message);
    } catch {
      /* panel disposed mid-send */
    }
  }

  async postResponse(requestId: string, result: any): Promise<void> {
    await this.safePost(requestId, { type: 'response', payload: result });
  }

  async postStatus(requestId: string, status: 'sending' | 'idle'): Promise<void> {
    await this.safePost(requestId, { type: 'status', status });
  }

  async postRunHistory(requestId: string): Promise<void> {
    await this.safePost(requestId, { type: 'run-history', html: this.historyHtml(requestId) });
  }

  async broadcastRunHistory(): Promise<void> {
    for (const id of [...this.panels.keys()]) await this.postRunHistory(id);
  }

  async postAiTests(requestId: string, code: string): Promise<void> {
    await this.safePost(requestId, { type: 'ai-tests', code });
  }

  /** Called when environment changed — update all open panels' env label. */
  async broadcastEnv(name: string): Promise<void> {
    for (const set of this.panels.values()) {
      if (!set.ready) { set.pending.push({ type: 'env-changed', name }); continue; }
      try { await set.panel.webview.postMessage({ type: 'env-changed', name }); } catch { /* disposed */ }
    }
  }

  /** Called when license changed — update Pro-gated UI in open panels. */
  async broadcastLicense(state?: LicenseState): Promise<void> {
    const lic = state || this.getLicense();
    const payload = { tier: lic.tier, daysLeft: lic.daysLeft, email: lic.email };
    for (const set of this.panels.values()) {
      if (!set.ready) { set.pending.push({ type: 'license-changed', license: payload }); continue; }
      try { await set.panel.webview.postMessage({ type: 'license-changed', license: payload }); } catch { /* disposed */ }
    }
  }

  private async postRequest(panel: vscode.WebviewPanel, req: TLRequest): Promise<void> {
    const lic = this.getLicense();
    await panel.webview.postMessage({
      type: 'request',
      request: req,
      envName: this.envLabel(req),
      license: { tier: lic.tier, daysLeft: lic.daysLeft, email: lic.email },
      runHistoryHtml: this.historyHtml(req.id),
      ...this.workspaceChrome()
    });
  }

  private historyHtml(requestId: string): string {
    try { return this.renderRunHistory(requestId) || ''; } catch { return ''; }
  }

  private async broadcastWorkspace(): Promise<void> {
    const chrome = this.workspaceChrome();
    for (const set of this.panels.values()) {
      if (!set.ready) { set.pending.push({ type: 'workspace', ...chrome }); continue; }
      try { await set.panel.webview.postMessage({ type: 'workspace', ...chrome }); } catch { /* disposed */ }
    }
  }

  private workspaceChrome(): { layout: ResponseLayout; splitPct: Record<ResponseLayout, number> } {
    return {
      layout: currentLayout(),
      splitPct: {
        bottom: clampSplitPct(this.ctx.workspaceState.get<number>(splitPctKey('bottom'), 50)),
        right: clampSplitPct(this.ctx.workspaceState.get<number>(splitPctKey('right'), 50))
      }
    };
  }

  private envLabel(req: TLRequest): string {
    return this.panels.get(req.id)?.callbacks.activeEnvName() || '';
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = genId();
    const layout = currentLayout();
    // responseFind calls renderHtml with a bare this, which has no instance methods.
    const snippet = typeof this.snippetPrefs === 'function'
      ? this.snippetPrefs()
      : { lang: 'curl', keepPlaceholders: false };
    const langOptions = SNIPPET_LANGUAGES.map(item =>
      `<option value="${item.id}"${item.id === snippet.lang ? ' selected' : ''}>${item.label}</option>`
    ).join('');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource ?? "'self'"} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource ?? 'none'};">
<style>
${UI_CSS}
${RUN_HISTORY_CSS}
  html, body { height:100%; }
  body { overflow: hidden; }
  .shell { display:flex; flex-direction:column; height:100%; padding:14px 16px 10px; user-select:none; -webkit-user-select:none; }
  .shell pre.body-view:not(.hidden) { user-select:text; -webkit-user-select:text; }
  .shell input:focus, .shell textarea:focus { user-select:text; -webkit-user-select:text; }
  .chrome { flex-shrink:0; }
  .workspace { flex:1; min-height:0; min-width:0; display:flex; overflow:hidden; margin-top:10px; }
  .workspace[data-layout="bottom"] { flex-direction:column; }
  .workspace[data-layout="right"] { flex-direction:row; }
  .req-pane, .resp-pane {
    flex:1 1 50%; overflow:hidden; display:flex; flex-direction:column; min-width:0; min-height:0;
    background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, var(--tl-fill)));
    border: 1px solid var(--tl-border);
    border-radius: var(--tl-radius);
    padding: 10px 12px;
  }
  .workspace[data-layout="bottom"] .req-pane, .workspace[data-layout="bottom"] .resp-pane { min-height:80px; }
  .workspace[data-layout="right"] .req-pane, .workspace[data-layout="right"] .resp-pane { min-width:180px; }
  .splitter { flex:0 0 8px; position:relative; background:transparent; touch-action:none; }
  .workspace[data-layout="bottom"] .splitter { cursor:row-resize; }
  .workspace[data-layout="right"] .splitter { cursor:col-resize; }
  .splitter::after { content:''; position:absolute; background:var(--tl-border); border-radius:1px; opacity:.7; }
  .workspace[data-layout="bottom"] .splitter::after { left:18%; right:18%; top:3px; height:1px; }
  .workspace[data-layout="right"] .splitter::after { top:12%; bottom:12%; left:3px; width:1px; }
  .splitter:hover::after, .splitter.dragging::after {
    background:var(--vscode-focusBorder); opacity:1;
  }
  .workspace[data-layout="bottom"] .splitter:hover::after, .workspace[data-layout="bottom"] .splitter.dragging::after { height:2px; }
  .workspace[data-layout="right"] .splitter:hover::after, .workspace[data-layout="right"] .splitter.dragging::after { width:2px; }
  .urlbar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; width:100%; flex-shrink:0; }
  .composer {
    display:flex; align-items:center; flex:1 1 280px; min-width:0;
    background: var(--vscode-input-background);
    border: 1px solid var(--tl-border);
    border-radius: var(--tl-pill);
    padding: 3px 3px 3px 6px;
    gap: 0;
    transition: border-color var(--tl-ease), box-shadow var(--tl-ease);
  }
  .composer:focus-within {
    border-color: var(--vscode-focusBorder);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent);
  }
  .composer select, .composer input[type=text] {
    background: transparent; border: none; box-shadow: none; border-radius: 0;
    padding: 7px 10px;
  }
  .composer select:focus, .composer input[type=text]:focus { box-shadow: none; }
  .composer #protocol, .composer #method {
    flex: 0 0 auto; font-weight: 650; text-transform: uppercase;
    font-size: 12px; letter-spacing: .02em;
    border-right: 1px solid var(--tl-border);
  }
  .composer #method { min-width: 6.2rem; }
  .composer #url { flex:1 1 auto; min-width:0; width:auto; padding-left: 12px; }
  .composer #saveBtn { padding: 6px 10px; opacity: .5; font-size: 12px; }
  .composer #saveBtn:not(:disabled) { opacity: .85; }
  .composer #send { padding: 7px 16px; margin-left: 2px; }
  .layout-switch { display:flex; flex:0 0 auto; gap:2px; padding:3px; background:var(--tl-fill); border-radius:var(--tl-pill); }
  .layout-opt { padding:5px 11px; font-size:11.5px; opacity:.5; letter-spacing:-0.01em; }
  .layout-opt.active {
    opacity:1; font-weight:600;
    background: var(--vscode-input-background, var(--tl-bg));
    box-shadow: 0 1px 2px rgba(0,0,0,.12);
  }
  .layout-opt.active:hover { opacity:1; background: var(--vscode-input-background, var(--tl-bg)); }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  textarea.code {
    font-family:var(--vscode-editor-font-family, monospace); width:100%; min-height:120px;
    resize:vertical; white-space:pre; border-radius: var(--tl-radius);
  }
  #pane-body.pane.active { display:flex; flex-direction:column; overflow:auto; }
  #pane-body .code-editor, #pane-body textarea.body-editor.code { flex:1 1 auto; min-height:0; }
  .code-editor {
    position:relative; overflow:hidden; min-height:140px;
    display:flex; flex-direction:column;
    border:1px solid var(--tl-border); border-radius: var(--tl-radius);
    background: var(--vscode-editor-background, var(--vscode-input-background));
  }
  .code-editor:focus-within {
    outline:none;
    border-color: var(--vscode-focusBorder);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--vscode-focusBorder) 18%, transparent);
  }
  .code-hl, .code-input {
    font-family: var(--vscode-editor-font-family, Menlo, Monaco, Consolas, monospace); font-size:13px; line-height:1.5;
    tab-size:2; white-space:pre; word-wrap:normal; overflow-wrap:normal;
    padding:10px 12px; margin:0; border:0; box-sizing:border-box;
    font-variant-ligatures: none; letter-spacing:0; font-weight:400;
  }
  .code-hl {
    position:absolute; top:0; left:0; min-width:100%; z-index:1;
    pointer-events:none; overflow:visible; background:transparent;
    color: var(--vscode-editor-foreground);
  }
  .code-input {
    position:relative; z-index:0; display:block; width:100%; flex:1 1 auto; min-height:140px;
    resize:none; overflow:auto;
    background:transparent !important; background-color:transparent !important;
    color:transparent !important; -webkit-text-fill-color:transparent !important;
    caret-color: var(--vscode-editor-foreground) !important;
    outline:none !important; forced-color-adjust:none; box-shadow:none !important;
  }
  .code-input::placeholder {
    color: var(--vscode-input-placeholderForeground, rgba(128,128,128,.55)) !important;
    -webkit-text-fill-color: var(--vscode-input-placeholderForeground, rgba(128,128,128,.55)) !important;
    opacity:1;
  }
  .code-input::selection {
    background: var(--vscode-editor-selectionBackground, rgba(38,79,120,.72));
    color:transparent; -webkit-text-fill-color:transparent;
  }
  select.method { width:auto; flex:0 0 auto; font-weight:600; text-transform:uppercase; }
  .action-bar {
    display:flex; align-items:center; gap:2px; flex:0 0 auto; min-width:0; flex-wrap:nowrap;
    margin:0 0 0 auto; padding:3px; background:var(--tl-fill); border-radius:var(--tl-pill);
    width:fit-content; max-width:100%; overflow-x:auto;
  }
  .action-bar:not(:has(button)) { display:none; }
  .action-bar .action-btn {
    padding:6px 12px; opacity:.72; font-size:12.5px; border-radius:var(--tl-pill);
    letter-spacing:-0.01em; flex-shrink:0;
  }
  .action-bar .action-btn:hover:not(:disabled) { opacity:1; }
  .action-bar .action-btn:disabled { opacity:.38; }
  .code-export { display:flex; align-items:center; gap:4px; flex:0 0 auto; min-width:0; }
  .code-kicker {
    font-size:12.5px; font-weight:600; opacity:.72; padding:0 2px 0 8px; letter-spacing:-0.01em;
  }
  .code-export select {
    width:auto; max-width:9.5rem; padding:3px 4px; font-size:12px;
    background:transparent; border-color:transparent; border-radius:var(--tl-pill);
  }
  .code-export select:hover, .code-export select:focus {
    background: var(--vscode-input-background); border-color: var(--tl-border);
  }
  .code-export select[size] { max-width:none; background: var(--vscode-input-background); border-color: var(--tl-border); }
  .code-flag {
    display:flex; align-items:center; gap:3px; font-size:11px; opacity:.72; white-space:nowrap; padding:0 2px;
  }
  .code-flag input { margin:0; }
  .req-tools {
    display:flex; align-items:center; gap:8px; margin-top:0; flex-shrink:0; min-width:0;
  }
  .tabs {
    display:flex; gap:2px; margin-top:0; flex:0 1 auto; min-width:0; flex-wrap:nowrap;
    padding: 3px; background: var(--tl-fill); border-radius: var(--tl-pill);
    width: fit-content; max-width: 100%; overflow-x: auto;
    position: relative; z-index: 2;
  }
  .tab { padding:6px 12px; opacity:.5; font-size:12.5px; border-radius: var(--tl-pill); letter-spacing: -0.01em; cursor:pointer; }
  .tab:hover { opacity:.85; background: transparent; }
  .tab.active {
    opacity:1; font-weight:600;
    background: var(--vscode-input-background, var(--tl-bg));
    box-shadow: 0 1px 2px rgba(0,0,0,.12);
  }
  .tab.active:hover { opacity:1; background: var(--vscode-input-background, var(--tl-bg)); }
  .tab-count { font-size:10px; vertical-align:super; opacity:.7; margin-left:1px; font-weight:600; }
  .tab-count:empty { display:none; }
  .pane { display:none; padding-top:12px; }
  .pane.active { display:block; flex:1; overflow:auto; min-height:0; }
  table.kv { width:100%; border-collapse:collapse; margin-top:4px; }
  table.kv td { padding:3px 4px; vertical-align:middle; }
  table.kv td:first-child { width:28px; }
  table.kv td:last-child { width:28px; }
  table.kv input[type=checkbox] { accent-color: var(--vscode-checkbox-background); }
  table.kv .k { width:32%; } table.kv .v { width:52%; }
  table.kv input { width:100%; }
  table.kv.qp .k, table.kv.qp .v { width:47%; }
  table.kv.qp input[type=text] {
    background:transparent; border:none; box-shadow:none;
    border-bottom:1px solid var(--tl-border); border-radius:0; padding:9px 4px;
  }
  table.kv.qp input[type=text]:focus { outline:none; box-shadow:none; border-bottom-color:var(--vscode-focusBorder); }
  table.kv.qp input[type=text]::placeholder { opacity:.4; }
  table.kv.qp .del { opacity:0; }
  table.kv.qp tr:hover .del, table.kv.qp tr:focus-within .del { opacity:.55; }
  .del { padding:0 6px; font-size:14px; opacity:.45; border-radius: var(--tl-radius-sm); }
  .del:hover { opacity:1; background: var(--tl-fill); }
  h3 { font-size:12px; margin:16px 0 8px; font-weight:550; opacity:.55; letter-spacing:-0.01em; }
  h3.section-title { margin:4px 0 10px; font-weight:550; opacity:.7; font-size:13px; }
  .badge { padding:2px 9px; border-radius:var(--tl-pill); font-size:11px; font-weight:600; letter-spacing:-0.01em; }
  .st-ok {
    background: color-mix(in srgb, var(--vscode-testing-iconPassed, #3fb950) 18%, transparent);
    color: var(--vscode-testing-iconPassed, #3fb950);
  }
  .st-warn {
    background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #d29922) 18%, transparent);
    color: var(--vscode-editorWarning-foreground, #d29922);
  }
  .st-err {
    background: color-mix(in srgb, var(--vscode-testing-iconFailed, #f85149) 18%, transparent);
    color: var(--vscode-testing-iconFailed, #f85149);
  }
  .resp-head {
    display:flex; align-items:center; gap:10px; flex-shrink:0;
    padding:2px 0 10px; font-weight:550; font-size:12.5px; letter-spacing:-0.02em; opacity:.72;
  }
  #resp-empty, #resp-loading { flex:1; }
  .empty-hint {
    display:flex; align-items:center; justify-content:center;
    opacity:.4; font-size:13px; letter-spacing:-0.015em;
  }
  #resp-area { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
  pre.body-view {
    background:var(--vscode-textCodeBlock-background, var(--tl-fill));
    padding:12px 14px; overflow:auto; flex:1; min-height:0;
    border-radius: var(--tl-radius);
    font-family:var(--vscode-editor-font-family,monospace); font-size:12.5px;
    white-space:pre-wrap; word-break:break-word; margin:0;
  }
  .j-key { color: var(--vscode-debugTokenExpression-name, #9cdcfe) !important; }
  .j-str { color: var(--vscode-debugTokenExpression-string, #ce9178) !important; }
  .j-num { color: var(--vscode-debugTokenExpression-number, #b5cea8) !important; }
  .j-bool, .j-null { color: var(--vscode-debugTokenExpression-boolean, #569cd6) !important; }
  .j-punct { color: var(--vscode-editorBracketHighlight-foreground1, #d4d4d4) !important; }
  .j-var { color: var(--vscode-debugTokenExpression-name, #4fc1ff) !important; background: rgba(79,193,255,.14); border-radius:4px; }
  .x-tag { color: var(--vscode-symbolIcon-classForeground, #4ec9b0) !important; }
  .x-attr { color: var(--vscode-debugTokenExpression-name, #9cdcfe) !important; }
  .x-str { color: var(--vscode-debugTokenExpression-string, #ce9178) !important; }
  .x-comm { color: var(--vscode-descriptionForeground, #6a9955) !important; }
  .g-kw { color: var(--vscode-debugTokenExpression-boolean, #c586c0) !important; }
  .g-type { color: var(--vscode-symbolIcon-classForeground, #4ec9b0) !important; }
  details summary { cursor:pointer; margin-top:10px; opacity:.7; font-size:12.5px; }
  #resp-meta { display:flex; gap:12px; align-items:center; flex-wrap:wrap; flex-shrink:0; padding: 0 0 8px; }
  .spin { display:inline-block; animation: spin 1s linear infinite; margin-right: 6px; }
  @keyframes spin { from { transform: rotate(0deg);} to { transform: rotate(360deg);} }
  .subtabs { display:flex; gap:2px; margin:4px 0 8px; flex-shrink:0; padding:3px; background:var(--tl-fill); border-radius:var(--tl-pill); width:fit-content; max-width:100%; overflow-x:auto; }
  .subtab { font-size:12px; padding:4px 10px; border-radius:var(--tl-pill); opacity:.5; }
  .subtab:hover { opacity:.85; background: transparent; }
  .subtab.active {
    opacity:1; font-weight:600;
    background: var(--vscode-input-background, var(--tl-bg));
    box-shadow: 0 1px 2px rgba(0,0,0,.12);
  }
  .subtab.active:hover { opacity:1; background: var(--vscode-input-background, var(--tl-bg)); }
  .resp-tools { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-shrink:0; margin:4px 0 8px; min-width:0; flex-wrap:wrap; row-gap:6px; }
  .resp-tools .subtabs { margin:0; min-width:0; flex:1 1 auto; width:auto; }
  .resp-actions { display:flex; align-items:center; gap:6px; margin-left:auto; min-width:0; max-width:100%; }
  .resp-find { display:flex; align-items:center; gap:2px; min-width:0; }
  #resp-find-input {
    width:7.75rem; min-width:4.5rem; flex:1 1 6rem;
    font-size:12px; line-height:1.3; padding:3px 10px;
    border-radius:var(--tl-pill);
  }
  #resp-find-input::placeholder { opacity:.45; }
  #resp-find-input.none { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-testing-iconFailed, #f85149)); }
  .find-count {
    font-size:11px; opacity:.62; white-space:nowrap;
    font-variant-numeric:tabular-nums; letter-spacing:-0.01em;
    padding:0 4px; flex:0 0 auto;
  }
  .find-count:empty { display:none; }
  .find-count.none { color: var(--vscode-errorForeground, var(--vscode-testing-iconFailed, #f85149)); opacity:.95; }
  .find-nav, .find-case {
    font-size:12px; line-height:1; padding:3px 6px; opacity:.8;
    border-radius:var(--tl-pill); flex-shrink:0;
  }
  .find-nav { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; padding:0; }
  .find-nav svg { display:block; }
  .find-case { font-size:11px; letter-spacing:-0.04em; font-weight:600; }
  .find-nav:hover:not(:disabled), .find-case:hover { opacity:1; }
  .find-case[aria-pressed="true"] {
    opacity:1;
    background: var(--vscode-input-background, var(--tl-fill));
    box-shadow: inset 0 0 0 1px var(--tl-border);
  }
  ::highlight(puffin-find) {
    background-color: var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, .33));
  }
  ::highlight(puffin-find-current) {
    background-color: var(--vscode-editor-findMatchBackground, rgba(242, 161, 0, .9));
  }
  mark.find-hit {
    background-color: var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, .33));
    color: inherit; font: inherit; border-radius: 2px;
  }
  mark.find-hit.current {
    background-color: var(--vscode-editor-findMatchBackground, rgba(242, 161, 0, .9));
    color: inherit;
  }
  .resp-error { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; gap:10px; }
  .resp-error-msg {
    flex-shrink:0; font-size:13px; letter-spacing:-0.015em;
    color: var(--vscode-errorForeground, var(--vscode-testing-iconFailed, #f85149));
  }
  .sent-block { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
  .sent-head {
    display:flex; align-items:center; justify-content:space-between; gap:8px;
    flex-shrink:0; margin-bottom:6px; font-size:12.5px; font-weight:550;
    letter-spacing:-0.02em; opacity:.72;
  }
  #sent-copy { font-size:12px; padding:4px 10px; opacity:.72; flex-shrink:0; }
  #sent-copy:hover { opacity:1; }
  #resp-copy { font-size:12px; padding:4px 10px; opacity:.72; flex-shrink:0; }
  #resp-copy:hover:not(:disabled) { opacity:1; }
  #resp-copy.copied { opacity:1; color: var(--vscode-testing-iconPassed, #3fb950); }
  .auth-fields { max-width: 36rem; }
  .auth-fields > div, .auth-fields [data-auth] { margin:8px 0; }
  .auth-fields label { display:block; width:auto; opacity:.5; font-size:11.5px; margin-bottom:4px; letter-spacing:-0.01em; }
  .auth-fields input[type=text], .auth-fields input[type=password], .auth-fields textarea, .auth-fields select { width:100%; }
  .pw-field { display:flex; align-items:center; gap:6px; }
  .pw-field input[type=text], .pw-field input[type=password] { width:auto; flex:1 1 auto; min-width:0; }
  .pw-toggle { flex:0 0 auto; padding:5px 10px; font-size:11.5px; opacity:.6; }
  .pw-toggle:hover { opacity:1; background: var(--tl-fill); }
  .pw-toggle[aria-pressed="true"] { opacity:1; }
  .auth-fields br { display:none; }
  .auth-fields .auth-bearer { display:flex; flex-direction:column; gap:6px; align-items:stretch; }
  .auth-fields .auth-bearer textarea {
    width:100%; min-height:88px; resize:vertical; line-height:1.4;
    font-family: var(--vscode-editor-font-family, monospace); font-size:12.5px;
    white-space:pre-wrap; word-break:break-all; border-radius: var(--tl-radius);
  }
  .url-preview { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; opacity: .8; min-height: 1.1em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .var-bad { color: var(--vscode-errorForeground, #f14c4c); font-weight: 650; }
  #undef-hint { margin-left: 8px; color: var(--vscode-errorForeground, #f14c4c); font-size: 12px; }
  .test-results { margin-top:8px; }
  .test-line { padding:3px 0; font-size:13px; }
  .drift { flex: 0 1 auto; max-height: 38%; overflow: auto; margin: 0 0 6px; padding-top: 6px; border-top: 1px solid var(--tl-border); }
  .drift-ok {
    display: inline-block; font-size: 11px; font-weight: 600; letter-spacing: -0.01em;
    color: var(--vscode-testing-iconPassed, #3fb950);
    background: color-mix(in srgb, var(--vscode-testing-iconPassed, #3fb950) 18%, transparent);
    border-radius: var(--tl-pill); padding: 2px 9px;
  }
  .drift-title { font-size: 12px; font-weight: 550; letter-spacing: -0.01em; opacity: .72; margin-bottom: 4px; }
  .drift-row { font-size: 12.5px; padding: 3px 0; line-height: 1.35; }
  .drift-path { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
  .drift-kind { color: var(--vscode-testing-iconFailed, #f85149); font-weight: 550; }
  .drift-exp { opacity: .72; font-size: 12px; }
  .snapshot-view { display:flex; flex-direction:column; gap:8px; overflow:auto; flex:1; min-height:0; padding:2px 0 8px; }
  .snapshot-label { display:flex; flex-direction:column; gap:4px; font-size:12px; opacity:.8; }
  #snapshot-headers { font-size:12px; }
  #snapshot-ignore { min-height:4.5rem; resize:vertical; font-family:var(--vscode-editor-font-family,monospace); font-size:12px; }
  .snap-row { font-size:12.5px; padding:4px 0; border-top:1px solid var(--tl-border); }
  .snap-path { font-family:var(--vscode-editor-font-family,monospace); font-size:12px; }
  .snap-kind { font-weight:550; margin-left:6px; }
  .snap-kind-added { color: var(--vscode-testing-iconPassed, #73c991); }
  .snap-kind-removed { color: var(--vscode-testing-iconFailed, #f14c4c); }
  .snap-kind-changed { color: var(--vscode-editorWarning-foreground, #cca700); }
  .snap-exp { opacity:.72; font-size:12px; }
  .snap-ok { color: var(--vscode-testing-iconPassed, #73c991); font-weight:550; }
  .snap-empty { opacity:.62; font-size:12.5px; }
  .pass::before { content:'✓ '; color: var(--vscode-testing-iconPassed, #3fb950); }
  .fail::before { content:'✕ '; color: var(--vscode-testing-iconFailed, #f85149); }
  .resp-pane { position: relative; }
  .extract-block { flex-shrink: 0; margin: 0 0 8px; }
  .extract-head { font-size: 11px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; opacity: .62; margin: 0 0 4px; }
  .extract-list { display: flex; flex-direction: column; gap: 4px; }
  .extract-empty { font-size: 12px; margin: 2px 0 6px; }
  .extract-row {
    display: flex; align-items: center; gap: 8px; min-width: 0;
    padding: 4px 8px; border-radius: 8px; background: var(--tl-fill); font-size: 12px;
  }
  .extract-row.off { opacity: .45; }
  .extract-row .extract-name { font-weight: 650; flex: 0 0 auto; }
  .extract-row .extract-path {
    font-family: var(--vscode-editor-font-family, monospace); opacity: .8;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  }
  .extract-row .extract-scope { opacity: .6; flex: 0 0 auto; }
  .extract-row .spacer { flex: 1; }
  .extract-row button { padding: 2px 8px; font-size: 11px; }
  .j-pick { border-radius: 3px; cursor: copy; }
  .j-pick:hover, .j-pick:focus-visible {
    background: color-mix(in srgb, var(--vscode-focusBorder, #007fd4) 24%, transparent);
    outline: 1px solid color-mix(in srgb, var(--vscode-focusBorder, #007fd4) 70%, transparent);
  }
  button.j-save {
    display: none;
    margin-left: 4px;
    padding: 0 4px;
    height: 16px;
    min-width: 18px;
    line-height: 16px;
    font-size: 10px;
    font-weight: 650;
    border-radius: 4px;
    vertical-align: baseline;
    cursor: pointer;
  }
  button.j-save::before { content: "{x}"; }
  .j-pick:hover > button.j-save,
  .j-pick:focus-within > button.j-save,
  button.j-save:focus { display: inline-block; }
  .copy-toast {
    position: absolute; z-index: 32; pointer-events: none; white-space: nowrap;
    padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 650;
    background: var(--vscode-button-background, #0e639c);
    color: var(--vscode-button-foreground, #fff);
    box-shadow: 0 4px 12px rgba(0,0,0,.28);
  }
  .pick-menu {
    position: absolute; z-index: 33; min-width: 168px; padding: 4px;
    border-radius: 8px; border: 1px solid var(--tl-border);
    background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, #252526));
    box-shadow: 0 10px 28px rgba(0,0,0,.32);
  }
  .pick-menu button {
    display: block; width: 100%; text-align: left;
    background: transparent; color: inherit; border-radius: 6px;
    padding: 6px 8px; font-size: 12px; font-weight: 550;
  }
  .pick-menu button:hover { background: var(--tl-fill-2); }
  .extract-prompt {
    position: absolute; z-index: 31; width: 260px; padding: 10px 12px;
    border-radius: 10px; border: 1px solid var(--tl-border);
    background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, #252526));
    box-shadow: 0 10px 28px rgba(0,0,0,.32);
  }
  .extract-prompt-title { font-weight: 650; font-size: 12.5px; margin-bottom: 8px; }
  .extract-prompt label { display: flex; flex-direction: column; gap: 3px; font-size: 11px; margin-bottom: 8px; }
  .extract-prompt input, .extract-prompt select { width: 100%; }
  .h-name { color: var(--vscode-debugTokenExpression-name, #9cdcfe); }
</style>
</head>
<body>
<div class="shell">
<div class="chrome">
<div class="urlbar">
  <div class="composer">
  <select id="protocol" title="Protocol (HTTP free, WS/SSE/gRPC Pro)">
    <option value="http">HTTP</option>
    <option value="websocket">WS</option>
    <option value="sse">SSE</option>
    <option value="grpc">gRPC</option>
  </select>
  <select id="method" class="method" title="HTTP method" aria-label="HTTP method">
    <option value="GET">GET</option>
    <option value="POST">POST</option>
    <option value="PUT">PUT</option>
    <option value="PATCH">PATCH</option>
    <option value="DELETE">DELETE</option>
    <option value="HEAD">HEAD</option>
    <option value="OPTIONS">OPTIONS</option>
    <option value="TRACE">TRACE</option>
  </select>
  <input type="text" id="url" placeholder="https://api.example.com/path?key={{apiKey}}" spellcheck="false">
  <button id="saveBtn" class="ghost" disabled>Save</button>
  <button id="send">Send</button>
  <span id="undef-hint"></span>
  </div>
  <div class="layout-switch" role="radiogroup" aria-label="Response position">
    <button type="button" class="layout-opt${layout === 'bottom' ? ' active' : ''}" data-layout="bottom" aria-pressed="${layout === 'bottom' ? 'true' : 'false'}" title="Response below">Bottom</button>
    <button type="button" class="layout-opt${layout === 'right' ? ' active' : ''}" data-layout="right" aria-pressed="${layout === 'right' ? 'true' : 'false'}" title="Response to the right">Right</button>
  </div>
</div>
<div class="row muted" style="margin-top:6px">
  <span id="env-label"></span>
  <span id="dirty-hint"></span>
  <span id="url-preview" class="url-preview"></span>
</div>
</div>

<div class="workspace" id="workspace" data-layout="${layout}">
<div class="req-pane" id="req-pane">

<div class="req-tools">
<div class="tabs">
  <button type="button" class="tab active" data-pane="query">Query <span class="tab-count" id="count-query"></span></button>
  <button type="button" class="tab" data-pane="headers">Headers <span class="tab-count" id="count-headers"></span></button>
  <button type="button" class="tab" data-pane="body">Body</button>
  <button type="button" class="tab" data-pane="protocol">Protocol</button>
  <button type="button" class="tab" data-pane="auth">Auth</button>
  <button type="button" class="tab" data-pane="scripts">Scripts</button>
  <button type="button" class="tab" data-pane="history">History</button>
</div>
<div class="action-bar" role="toolbar" aria-label="Request actions">
  <div class="code-export">
    <span class="code-kicker" id="codeLabel">Code</span>
    <select id="codeLang" aria-labelledby="codeLabel" title="Snippet language"${this.previewPicker ? ` size="${SNIPPET_LANGUAGES.length}"` : ''}>
      ${langOptions}
    </select>
    <label class="code-flag" title="Keep {{variables}} as placeholders">
      <input type="checkbox" id="codePlaceholders"${snippet.keepPlaceholders ? ' checked' : ''}>
      {{ }}
    </label>
    <label class="code-flag" title="Include secret values. Off replaces SecretStorage values, Authorization tokens, OAuth2 access tokens, and AWS signing material with &lt;SECRET&gt;.">
      <input type="checkbox" id="codeSecrets">
      Secrets
    </label>
    <button type="button" id="curlBtn" class="ghost action-btn" title="Copy this request as code">Copy</button>
  </div>
</div>
</div>

<div class="pane active" id="pane-query">
  <h3 class="section-title">Query Parameters</h3>
  <table class="kv qp" id="qp-table"><tbody></tbody></table>
  <div class="row" style="margin-top:6px">
    <span class="muted">Use {{variable}} syntax anywhere.</span>
  </div>
</div>

<div class="pane" id="pane-headers">
  <table class="kv" id="h-table"><tbody></tbody></table>
  <div class="row" style="margin-top:6px">
    <button class="secondary add-kv" data-target="h">Add Header</button>
    <button class="secondary" id="hide-defaults">Toggle common defaults</button>
  </div>
</div>

<div class="pane" id="pane-body">
  <div class="row" style="margin-bottom:8px">
    <select id="body-mode">
      <option value="none">None</option>
      <option value="json">JSON</option>
      <option value="text">Text</option>
      <option value="xml">XML</option>
      <option value="form">Form URL Encoded</option>
      <option value="multipart">Multipart Form</option>
      <option value="binary">Binary File</option>
      <option value="graphql">GraphQL</option>
    </select>
  </div>
  <div id="body-none" class="body-editor muted">This request has no body.</div>
  <div id="body-json-wrap" class="body-editor code-editor hidden">
    <pre class="code-hl" id="body-json-hl" aria-hidden="true"></pre>
    <textarea id="body-json" class="code-input" spellcheck="false" placeholder='{"key": "{{value}}"}'></textarea>
  </div>
  <textarea id="body-text" class="body-editor code hidden" spellcheck="false"></textarea>
  <div id="body-xml-wrap" class="body-editor code-editor hidden">
    <pre class="code-hl" id="body-xml-hl" aria-hidden="true"></pre>
    <textarea id="body-xml" class="code-input" spellcheck="false" placeholder="<root>{{value}}</root>"></textarea>
  </div>
  <div id="body-form-wrap" class="body-editor hidden">
    <table class="kv" id="form-table"><tbody></tbody></table>
    <div class="row" style="margin-top:6px"><button class="secondary add-kv" data-target="form">Add Field</button></div>
  </div>
  <div id="body-multipart-wrap" class="body-editor hidden">
    <table class="kv" id="mp-table"><tbody></tbody></table>
    <div class="row" style="margin-top:6px"><button class="secondary add-kv" data-target="mp">Add Field</button></div>
    <p class="muted">A file path makes the row a file field. Leave it empty for text.</p>
  </div>
  <div id="body-binary-wrap" class="body-editor hidden row">
    <input type="text" id="binary-path" placeholder="/absolute/path/to/file" style="flex:1">
    <button id="pick-file" class="secondary">Browse…</button>
  </div>
  <div id="body-graphql-wrap" class="body-editor code-editor hidden">
    <pre class="code-hl" id="body-graphql-hl" aria-hidden="true"></pre>
    <textarea id="body-graphql" class="code-input" spellcheck="false" placeholder='{ "query": "query { users { id name } }", "variables": {} }'></textarea>
  </div>
</div>

<div class="pane" id="pane-protocol">
  <div id="proto-lock" class="hidden" style="margin-bottom:8px">
    <span class="muted">WebSocket / SSE / gRPC are Puffin Pro features.</span>
    <button class="secondary" id="proto-activate" style="margin-left:8px">Activate Pro</button>
  </div>
  <div data-proto="websocket" class="hidden">
    <h3 class="section-title">WebSocket</h3>
    <div class="auth-fields">
      <div><label>Subprotocols</label><input type="text" id="ws-subprotocols" placeholder="comma, separated"></div>
      <div><label>Close after (ms)</label><input type="text" id="ws-close-ms" placeholder="5000"></div>
      <div><label>Max messages</label><input type="text" id="ws-max" placeholder="100"></div>
    </div>
    <h3 class="section-title">Messages to send (one per line, {{vars}} allowed)</h3>
    <textarea id="ws-messages" class="body-editor code" spellcheck="false" rows="6" placeholder='{"hello":"world"}'></textarea>
  </div>
  <div data-proto="sse" class="hidden">
    <h3 class="section-title">Server-Sent Events</h3>
    <div class="auth-fields">
      <div><label>Event types</label><input type="text" id="sse-types" placeholder="comma, separated (empty = all)"></div>
      <div><label>Read for (ms)</label><input type="text" id="sse-ms" placeholder="10000"></div>
      <div><label>Max events</label><input type="text" id="sse-max" placeholder="200"></div>
      <div><label>Last-Event-ID</label><input type="text" id="sse-last-id" placeholder="optional"></div>
    </div>
  </div>
  <div data-proto="grpc" class="hidden">
    <h3 class="section-title">gRPC (unary)</h3>
    <div class="auth-fields">
      <div><label>Proto file</label><input type="text" id="grpc-proto" placeholder="/abs/path/service.proto"></div>
      <div><label>Service</label><input type="text" id="grpc-service" placeholder="helloworld.Greeter"></div>
      <div><label>Method</label><input type="text" id="grpc-method" placeholder="SayHello"></div>
      <div><label>TLS</label><input type="checkbox" id="grpc-tls"></div>
    </div>
    <h3 class="section-title">Message JSON ({{vars}} allowed)</h3>
    <textarea id="grpc-message" class="body-editor code" spellcheck="false" rows="6" placeholder='{"name":"world"}'></textarea>
    <h3 class="section-title">Metadata</h3>
    <table class="kv" id="grpc-meta-table"><tbody></tbody></table>
    <div class="row" style="margin-top:6px"><button class="secondary add-kv" data-target="grpc-meta">Add Metadata</button></div>
  </div>
  <div data-proto="http">
    <span class="muted">Plain HTTP — no extra protocol settings. Query, headers, body and auth tabs apply.</span>
  </div>
</div>

<div class="pane" id="pane-auth">
  <div class="row" style="margin-bottom:8px">
    <select id="auth-type">
      <option value="none">No Auth</option>
      <option value="inherit">Inherit from parent or environment</option>
      <option value="basic">Basic Auth</option>
      <option value="bearer">Bearer Token</option>
      <option value="oauth2">OAuth 2</option>
      <option value="awssigv4">AWS SigV4</option>
      <option value="hawk">Hawk</option>
      <option value="digest">Digest</option>
      <option value="ntlm">NTLM</option>
    </select>
  </div>
  <div class="auth-fields">
    <div data-auth="basic" class="hidden">
      <label>Username</label><input type="text" id="auth-basic-user" autocomplete="off"><br>
      <label>Password</label>
      <div class="pw-field">
        <input type="password" id="auth-basic-pass" autocomplete="off">
        <button type="button" class="pw-toggle ghost" data-for="auth-basic-pass" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
    </div>
    <div data-auth="inherit" class="hidden">
      <p class="muted">Uses the nearest folder, then the collection, then the environment for this send. Client credentials and AWS SigV4 run on Send. Authorization code stays on a request set to OAuth 2 so Get New Access Token can open the browser.</p>
    </div>
    <div data-auth="bearer" class="hidden auth-bearer">
      <label for="auth-bearer-token">Token</label>
      <textarea id="auth-bearer-token" rows="4" autocomplete="off" spellcheck="false" placeholder="{{token}} or a value stored in Secret Storage"></textarea>
    </div>
    <div data-auth="oauth2" class="hidden">
      <p class="muted">Client credentials fetch a token on Send, cache it, and refresh it before it expires. Authorization code opens the browser with PKCE (S256). Secrets are {{variables}} or Secret Storage — not saved in the data file. Authorization code is editor-only.</p>
      <label>Grant Type</label>
      <select id="oa-grant">
        <option value="authorization_code">Authorization Code (PKCE)</option>
        <option value="client_credentials">Client Credentials</option>
        <option value="password">Password</option>
      </select>
      <div data-grant="authorization_code">
        <label>Auth URL</label><input type="text" id="oa-auth-url" placeholder="https://auth.example.com/authorize">
        <label>Redirect</label>
        <select id="oa-redirect">
          <option value="loopback">Loopback http://127.0.0.1</option>
          <option value="vscode">VS Code URI handler</option>
        </select>
        <p class="muted">Loopback uses puffin.oauth2CallbackPort (default 53990). The VS Code handler is vscode://kienvo.puffin/oauth2. Register that redirect with the provider.</p>
      </div>
      <label>Token URL</label><input type="text" id="oa-token-url" placeholder="https://auth.example.com/oauth/token">
      <label>Refresh URL</label><input type="text" id="oa-refresh-url" placeholder="defaults to the token URL">
      <label>Client ID</label><input type="text" id="oa-client-id" placeholder="{{clientId}}">
      <label>Client Secret</label>
      <div class="pw-field">
        <input type="password" id="oa-client-secret" autocomplete="off" placeholder="{{clientSecret}}">
        <button type="button" class="pw-toggle ghost" data-for="oa-client-secret" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
      <label>Scope</label><input type="text" id="oa-scope" placeholder="optional">
      <label>Audience</label><input type="text" id="oa-audience" placeholder="optional, sent on the token request">
      <div data-grant="password">
        <label>Username</label><input type="text" id="oa-username">
        <label>Password</label>
        <div class="pw-field">
          <input type="password" id="oa-password" autocomplete="off">
          <button type="button" class="pw-toggle ghost" data-for="oa-password" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
        </div>
      </div>
      <button id="get-token" class="secondary" style="margin-top:6px">Get New Access Token</button>
      <div class="muted" id="token-status"></div>
    </div>
    <div data-auth="awssigv4" class="hidden">
      <p class="muted">Signs every request with AWS Signature Version 4. The secret access key and session token come from {{variables}} or Secret Storage.</p>
      <label>Access Key ID</label><input type="text" id="aws-key" placeholder="{{accessKeyId}}" autocomplete="off">
      <label>Secret Access Key</label>
      <div class="pw-field">
        <input type="password" id="aws-secret" autocomplete="off" placeholder="{{secretAccessKey}}">
        <button type="button" class="pw-toggle ghost" data-for="aws-secret" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
      <label>Session Token</label>
      <div class="pw-field">
        <input type="password" id="aws-session" autocomplete="off" placeholder="optional">
        <button type="button" class="pw-toggle ghost" data-for="aws-session" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
      <label>Region</label><input type="text" id="aws-region" placeholder="us-east-1">
      <label>Service</label><input type="text" id="aws-service" placeholder="execute-api">
    </div>
    <div data-auth="hawk" class="hidden">
      <label>Auth ID</label><input type="text" id="hawk-id"><br>
      <label>Auth Key</label>
      <div class="pw-field">
        <input type="password" id="hawk-key" autocomplete="off">
        <button type="button" class="pw-toggle ghost" data-for="hawk-key" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
      <label>Algorithm</label>
      <select id="hawk-alg"><option value="sha256">sha256</option><option value="sha1">sha1</option></select><br>
      <label>User (ext)</label><input type="text" id="hawk-user">
    </div>
    <div data-auth="digest" class="hidden">
      <label>Username</label><input type="text" id="digest-user"><br>
      <label>Password</label>
      <div class="pw-field">
        <input type="password" id="digest-pass" autocomplete="off">
        <button type="button" class="pw-toggle ghost" data-for="digest-pass" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
    </div>
    <div data-auth="ntlm" class="hidden">
      <label>Username</label><input type="text" id="ntlm-user"><br>
      <label>Password</label>
      <div class="pw-field">
        <input type="password" id="ntlm-pass" autocomplete="off">
        <button type="button" class="pw-toggle ghost" data-for="ntlm-pass" title="Show password" aria-label="Show password" aria-pressed="false">Show</button>
      </div>
      <label>Domain</label><input type="text" id="ntlm-domain"><br>
      <label>Workstation</label><input type="text" id="ntlm-ws">
    </div>
  </div>
</div>

<div class="pane" id="pane-scripts">
  <h3>Pre-request <span class="muted">(runs before send — pm.environment.set('token', …) etc.)</span></h3>
  <textarea id="script-pre" class="code" spellcheck="false" placeholder="// pm.environment.set('ts', Date.now());"></textarea>
  <h3>Tests <span class="muted">(pm.response / pm.expect available)</span></h3>
  <textarea id="script-test" class="code" spellcheck="false" placeholder="pm.test('status is 200', () => pm.response.to.have.status(200));"></textarea>
  <h3>Assertions <span class="muted">(saved checks — status, or JSON Pointer exists / type / equals)</span></h3>
  <table class="kv" id="assert-table"><tbody></tbody></table>
  <div class="row" style="margin-top:6px"><button type="button" class="secondary" id="add-assert">Add assertion</button></div>
  <h3>Extracts <span class="muted">(saved from the response — refreshed on every send)</span></h3>
  <div id="extract-list-scripts" class="extract-list"></div>
</div>

<div class="pane" id="pane-history">
  <div id="history-root"></div>
</div>
</div>

<div class="splitter" id="splitter" role="separator" aria-orientation="${layout === 'right' ? 'vertical' : 'horizontal'}" title="Drag to resize"></div>

<div class="resp-pane" id="resp-pane">
  <div id="copy-toast" class="copy-toast hidden" role="status">Copied</div>
  <div id="pick-menu" class="pick-menu hidden" role="menu" aria-label="Response value">
    <button type="button" id="pick-menu-save" role="menuitem">Save as variable</button>
    <button type="button" id="pick-menu-copy" role="menuitem">Copy</button>
  </div>
  <div id="extract-prompt" class="extract-prompt hidden" role="dialog" aria-label="Save as variable">
    <div class="extract-prompt-title" id="extract-title">Save as variable</div>
    <label>Name<input id="extract-name" type="text" spellcheck="false" autocomplete="off"></label>
    <label>Scope
      <select id="extract-scope">
        <option value="environment">Active environment</option>
        <option value="collection">Collection</option>
      </select>
    </label>
    <label><span id="extract-path-label">Path</span><input id="extract-path" type="text" spellcheck="false" autocomplete="off"></label>
    <div class="row">
      <button type="button" id="extract-ok">Save</button>
      <button type="button" class="ghost" id="extract-cancel">Cancel</button>
    </div>
  </div>
  <div class="resp-head">Response <span id="resp-badge"></span>
    <span style="flex:1"></span>
    <button class="ghost hidden" id="ai-explain" title="AI: explain this response (Pro)">Explain</button>
    <button class="ghost hidden" id="ai-tests" title="AI: generate tests for this response (Pro)">Gen tests</button>
  </div>
  <div id="resp-empty" class="muted empty-hint">Send a request to see a response</div>
  <div id="resp-error" class="resp-error hidden">
    <div id="resp-error-msg" class="resp-error-msg" role="alert"></div>
    <div class="sent-block" id="sent-block">
      <div class="sent-head">
        <span>Sent request</span>
        <button type="button" class="ghost" id="sent-copy" title="Copy the raw request log">Copy</button>
      </div>
      <pre class="body-view sent-log" id="rv-sent-error" aria-label="Raw request log"></pre>
    </div>
  </div>
  <div id="resp-loading" class="hidden muted empty-hint"><span class="spin">◌</span> Sending</div>
  <div id="resp-area" class="hidden">
    <div id="resp-meta"></div>
    <div class="resp-tools">
      <div class="subtabs" role="tablist" aria-label="Response views">
        <button type="button" class="subtab active" data-rv="pretty">Pretty</button>
        <button type="button" class="subtab" data-rv="raw">Raw</button>
        <button type="button" class="subtab" data-rv="headers">Headers (<span id="hdr-count">0</span>)</button>
        <button type="button" class="subtab" data-rv="timeline">Timeline</button>
        <button type="button" class="subtab" data-rv="request" title="Raw log of the request that was sent">Request</button>
        <button type="button" class="subtab" data-rv="diff" title="Compare with the pinned snapshot">Diff<span id="diff-count"></span></button>
      </div>
      <div class="resp-actions">
        <div class="resp-find" role="search">
          <input type="text" id="resp-find-input" placeholder="Find" aria-label="Find in response" autocomplete="off" autocapitalize="off" spellcheck="false">
          <button type="button" class="ghost find-case" id="resp-find-case" title="Match case" aria-pressed="false" aria-label="Match case">Aa</button>
          <span id="resp-find-count" class="find-count" aria-live="polite" aria-atomic="true"></span>
          <button type="button" class="ghost find-nav" id="resp-find-prev" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.4 7.6 6 4l3.6 3.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
          <button type="button" class="ghost find-nav" id="resp-find-next" title="Next match (Enter)" aria-label="Next match" disabled><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.4 4.4 6 8l3.6-3.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        </div>
        <button type="button" class="ghost" id="pin-snapshot" title="Pin this response as the snapshot for later diffs" disabled>Pin snapshot</button>
        <button type="button" class="ghost" id="save-example" title="Pin this response on the request">Save example</button>
        <select id="example-pick" title="Saved example"></select>
        <button type="button" class="ghost" id="diff-example" title="Diff the response with a saved example">Diff</button>
        <button type="button" class="ghost" id="resp-copy" title="Copy this response view. Triple-click the body to copy.">Copy</button>
      </div>
    </div>
    <div id="extract-block" class="extract-block hidden">
      <div class="extract-head">Extracts</div>
      <div id="extract-list" class="extract-list"></div>
    </div>
    <div class="snapshot-view hidden" id="rv-diff">
      <label class="snapshot-label">Headers to compare
        <input type="text" id="snapshot-headers" spellcheck="false" autocomplete="off" placeholder="content-type" title="Comma-separated header names. Only these are compared.">
      </label>
      <label class="snapshot-label">Ignore paths
        <textarea id="snapshot-ignore" spellcheck="false" placeholder="$.timestamp" title="One JSON path per line. $.data[*].id ignores that field at every index. * matches one segment."></textarea>
      </label>
      <div id="snapshot-result"></div>
    </div>
    <pre class="body-view" id="rv-body"></pre>
    <pre class="body-view hidden" id="rv-raw"></pre>
    <pre class="body-view hidden" id="rv-headers"></pre>
    <pre class="body-view hidden" id="rv-timeline"></pre>
    <pre class="body-view hidden" id="rv-request" aria-label="Raw request log"></pre>
    <details><summary>Tests results</summary><div class="test-results" id="test-results"></div></details>
    <div id="drift" class="drift hidden"></div>
  </div>
</div>
</div>
</div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const renderDriftSection = ${renderDriftSection.toString()};
  const diffSnapshot = ${diffSnapshot.toString()};
  const renderSnapshotDiff = ${renderSnapshotDiff.toString()};
  const $ = (id) => document.getElementById(id);
  let currentRequest = null;
  let lastResponse = null;
  let extractRows = [];
  let extractDraft = null;
  let currentLicense = { tier: 'free' };
  function isProLic() { return currentLicense.tier === 'pro' || currentLicense.tier === 'trial'; }

  // ---------- helpers ----------
  function kvPlaceholders(tbodyId) {
    if (tbodyId === 'qp-table') return { key: 'parameter', value: 'value' };
    if (tbodyId === 'h-table') return { key: 'header', value: 'value' };
    return { key: 'name', value: 'value' };
  }
  function kvHost(id) {
    const el = $(id);
    return el.querySelector('tbody') || el;
  }
  function kvTable(tbodyId, rows) {
    const tb = kvHost(tbodyId);
    tb.innerHTML = '';
    for (const row of rows) tb.appendChild(kvRow(tbodyId, row));
    if (tbodyId === 'qp-table') ensureTrailingBlank(tbodyId);
  }
  function kvRow(tbodyId, row) {
    const ph = kvPlaceholders(tbodyId);
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td><input type="checkbox" class="kv-on"' + (row.enabled !== false ? ' checked' : '') + '></td>' +
      '<td class="k"><input type="text" class="kv-key" placeholder="' + ph.key + '" value=""></td>' +
      '<td class="v"><input type="text" class="kv-val" placeholder="' + ph.value + '" value=""></td>' +
      '<td><button class="del" title="remove">✕</button></td>';
    tr.querySelector('.kv-key').value = row.key || '';
    tr.querySelector('.kv-val').value = row.value || '';
    tr.querySelector('.del').onclick = () => {
      tr.remove();
      if (tbodyId === 'qp-table') ensureTrailingBlank(tbodyId);
      markDirty();
    };
    for (const inp of tr.querySelectorAll('input')) {
      inp.addEventListener('input', () => {
        if (tbodyId === 'qp-table') ensureTrailingBlank(tbodyId);
        markDirty();
      });
      inp.addEventListener('change', markDirty);
    }
    return tr;
  }
  function ensureTrailingBlank(tbodyId) {
    const host = kvHost(tbodyId);
    const rows = host.querySelectorAll('tr');
    const last = rows[rows.length - 1];
    const empty = last && !last.querySelector('.kv-key').value.trim() && !last.querySelector('.kv-val').value.trim();
    if (!empty) host.appendChild(kvRow(tbodyId, { key: '', value: '' }));
  }
  function readKv(tbodyId) {
    return Array.from(kvHost(tbodyId).querySelectorAll('tr')).map(tr => ({
      key: tr.querySelector('.kv-key').value,
      value: tr.querySelector('.kv-val').value,
      enabled: tr.querySelector('.kv-on').checked
    })).filter(r => r.key.trim() !== '');
  }
  function addMultipartRow(row) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="on"><input type="checkbox" class="kv-on" checked></td>'
      + '<td class="k"><input type="text" class="kv-key" placeholder="name"></td>'
      + '<td class="v"><input type="text" class="kv-val" placeholder="text value"></td>'
      + '<td class="v"><input type="text" class="mp-file" placeholder="file path"></td>'
      + '<td><button type="button" class="ghost mp-browse">File</button></td>'
      + '<td><button type="button" class="del ghost">✕</button></td>';
    tr.querySelector('.kv-key').value = row.key || '';
    tr.querySelector('.kv-val').value = row.value || '';
    tr.querySelector('.mp-file').value = row.filePath || '';
    tr.querySelector('.kv-on').checked = row.enabled !== false;
    tr.querySelector('.del').onclick = () => { tr.remove(); markDirty(); };
    tr.querySelector('.mp-browse').onclick = () => { pendingFileTarget = tr.querySelector('.mp-file'); vscode.postMessage({ type: 'pick-file' }); };
    for (const inp of tr.querySelectorAll('input')) inp.addEventListener('input', markDirty);
    kvHost('mp-table').appendChild(tr);
  }
  function loadMultipart(rows) {
    kvHost('mp-table').innerHTML = '';
    for (const row of rows) addMultipartRow(row);
  }
  function readMultipart() {
    return Array.from(kvHost('mp-table').querySelectorAll('tr')).map(tr => ({
      key: tr.querySelector('.kv-key').value,
      value: tr.querySelector('.kv-val').value,
      filePath: tr.querySelector('.mp-file').value,
      enabled: tr.querySelector('.kv-on').checked
    })).filter(r => r.key.trim() !== '');
  }
  function addAssertionRow(row) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="on"><input type="checkbox" class="kv-on" checked></td>'
      + '<td><select class="as-op"><option value="status">status</option><option value="exists">exists</option><option value="type">type</option><option value="equals">equals</option></select></td>'
      + '<td class="k"><input type="text" class="as-target" placeholder="200 or /pointer"></td>'
      + '<td class="v"><input type="text" class="as-extra" placeholder="type or expected value"></td>'
      + '<td><button type="button" class="del ghost">✕</button></td>';
    const op = row.status != null && !row.op ? 'status' : (row.op || 'status');
    tr.querySelector('.as-op').value = op;
    tr.querySelector('.as-target').value = op === 'status' ? (row.status != null ? String(row.status) : '') : (row.pointer || '');
    tr.querySelector('.as-extra').value = op === 'type' ? (row.type || '') : (row.value != null ? (typeof row.value === 'string' ? row.value : JSON.stringify(row.value)) : '');
    tr.querySelector('.kv-on').checked = row.enabled !== false;
    tr.querySelector('.del').onclick = () => { tr.remove(); markDirty(); };
    for (const inp of tr.querySelectorAll('input, select')) inp.addEventListener('input', markDirty);
    kvHost('assert-table').appendChild(tr);
  }
  function loadAssertions(rows) {
    kvHost('assert-table').innerHTML = '';
    for (const row of rows) addAssertionRow(row);
  }
  function readAssertions() {
    return Array.from(kvHost('assert-table').querySelectorAll('tr')).map(tr => {
      const op = tr.querySelector('.as-op').value;
      const target = tr.querySelector('.as-target').value.trim();
      const extra = tr.querySelector('.as-extra').value;
      const enabled = tr.querySelector('.kv-on').checked;
      if (op === 'status') {
        const status = Number(target);
        return Number.isInteger(status) ? { enabled, status } : null;
      }
      if (!target) return null;
      const row = { enabled, op, pointer: target.startsWith('/') ? target : '/' + target };
      if (op === 'type') row.type = extra.trim() || 'string';
      if (op === 'equals') {
        const text = extra.trim();
        try { row.value = JSON.parse(text); } catch { row.value = text; }
      }
      return row;
    }).filter(Boolean);
  }
  function fillExamples(examples) {
    const sel = $('example-pick');
    if (!sel) return;
    sel.innerHTML = '';
    for (const example of examples || []) {
      const opt = document.createElement('option');
      opt.value = example.id;
      opt.textContent = example.name + ' (' + example.status + ')';
      sel.appendChild(opt);
    }
  }
  let varTimer = 0;
  let headerResolved = '';
  let urlResolved = '';
  function scheduleVarPreview() {
    clearTimeout(varTimer);
    varTimer = setTimeout(() => {
      vscode.postMessage({ type: 'resolve-vars', id: 'url', text: $('url').value });
      const headers = readKv('h-table').map(h => h.key + ': ' + h.value).join('\\n');
      vscode.postMessage({ type: 'resolve-vars', id: 'headers', text: headers });
    }, 180);
  }
  function unknownCount(text) {
    const found = String(text || '').match(/\\{\\{\\s*[\\w.$-]+\\s*\\}\\}/g) || [];
    return new Set(found).size;
  }
  function applyVarPreview(id, resolved) {
    if (id === 'url') {
      urlResolved = resolved || '';
      const preview = $('url-preview');
      const raw = String(resolved || '');
      const re = /\\{\\{\\s*[\\w.$-]+\\s*\\}\\}/g;
      let html = '';
      let last = 0;
      let match;
      while ((match = re.exec(raw))) {
        html += esc(raw.slice(last, match.index));
        html += '<span class="var-bad">' + esc(match[0]) + '</span>';
        last = match.index + match[0].length;
      }
      html += esc(raw.slice(last));
      preview.innerHTML = html === esc(raw) && raw === $('url').value ? '' : html;
    } else if (id === 'headers') {
      headerResolved = resolved || '';
    }
    const n = unknownCount(urlResolved) + unknownCount(headerResolved);
    $('undef-hint').textContent = n ? (n + ' undefined variable' + (n === 1 ? '' : 's')) : '';
  }
  let pendingFileTarget = null;
  function updateTabCounts() {
    const nq = readKv('qp-table').length;
    const nh = readKv('h-table').length;
    $('count-query').textContent = nq ? String(nq) : '';
    $('count-headers').textContent = nh ? String(nh) : '';
  }
  function collect() {
    const mode = $('body-mode').value;
    const protocol = $('protocol').value || 'http';
    const req = {
      ...currentRequest,
      method: $('method').value,
      protocol: protocol,
      url: $('url').value,
      queryParams: readKv('qp-table'),
      headers: readKv('h-table'),
      body: {
        mode,
        text: ['json','text','xml','graphql'].includes(mode) ? readBodyText(mode) : undefined,
        form: mode === 'form' ? readKv('form-table') : undefined,
        multipart: mode === 'multipart' ? readMultipart() : undefined,
        binaryPath: mode === 'binary' ? $('binary-path').value : undefined
      },
      assertions: readAssertions(),
      extracts: extractRows.map(function (row) {
        return { id: row.id, name: row.name, scope: row.scope, source: row.source, path: row.path, enabled: row.enabled !== false };
      }),
      snapshot: currentRequest && currentRequest.snapshot ? currentRequest.snapshot : undefined,
      snapshotIgnore: readSnapshotIgnore(),
      snapshotHeaders: readSnapshotHeaders(),
      insecure: !!(currentRequest && currentRequest.insecure),
      auth: collectAuth(),
      ws: collectWs(),
      sse: collectSse(),
      grpc: collectGrpc(),
      scripts: {
        preRequest: $('script-pre').value.trim() ? [{ code: $('script-pre').value }] : [],
        test: $('script-test').value.trim() ? [{ code: $('script-test').value }] : []
      }
    };
    if (mode === 'none') req.body = { mode: 'none' };
    return req;
  }
  function isSecretRef(value) {
    return /^secret:[A-Za-z0-9_-]+$/.test(String(value || '').trim());
  }
  function setSecretField(id, value) {
    const el = $(id);
    if (!el) return;
    const raw = value || '';
    if (isSecretRef(raw)) {
      el.value = '';
      el.dataset.secretRef = raw;
      el.placeholder = 'Stored in Secret Storage — leave blank to keep';
    } else {
      el.value = raw;
      delete el.dataset.secretRef;
    }
  }
  function readSecretField(id) {
    const el = $(id);
    if (!el) return '';
    if (!el.value && el.dataset.secretRef) return el.dataset.secretRef;
    return el.value;
  }
  function collectAuth() {
    const t = $('auth-type').value;
    if (t === 'none' || t === 'inherit') return { type: t };
    if (t === 'basic') return { type: 'basic', basic: { username: $('auth-basic-user').value, password: readSecretField('auth-basic-pass') } };
    if (t === 'bearer') return { type: 'bearer', bearer: { token: readSecretField('auth-bearer-token') } };
    if (t === 'hawk') return { type: 'hawk', hawk: { authId: $('hawk-id').value, authKey: readSecretField('hawk-key'), algorithm: $('hawk-alg') ? $('hawk-alg').value : 'sha256', user: $('hawk-user').value } };
    if (t === 'digest') return { type: 'digest', digest: { username: $('digest-user').value, password: readSecretField('digest-pass') } };
    if (t === 'ntlm') return { type: 'ntlm', ntlm: { username: $('ntlm-user').value, password: readSecretField('ntlm-pass'), domain: $('ntlm-domain').value, workstation: $('ntlm-ws').value } };
    if (t === 'awssigv4') {
      const session = readSecretField('aws-session');
      return {
        type: 'awssigv4',
        awssigv4: {
          accessKeyId: $('aws-key').value,
          secretAccessKey: readSecretField('aws-secret'),
          sessionToken: session || undefined,
          region: $('aws-region').value,
          service: $('aws-service').value
        }
      };
    }
    if (t === 'oauth2') return {
      type: 'oauth2',
      oauth2: {
        grantType: $('oa-grant').value,
        authorizationUrl: $('oa-auth-url').value,
        accessTokenUrl: $('oa-token-url').value,
        refreshTokenUrl: $('oa-refresh-url').value,
        clientId: $('oa-client-id').value,
        clientSecret: readSecretField('oa-client-secret'),
        scope: $('oa-scope').value,
        audience: $('oa-audience').value,
        username: $('oa-username').value,
        password: readSecretField('oa-password'),
        redirect: $('oa-redirect').value === 'vscode' ? 'vscode' : 'loopback'
      }
    };
    return { type: 'none' };
  }
  function csvVal(id) {
    return $(id).value.split(',').map(s => s.trim()).filter(Boolean);
  }
  function numVal(id) {
    const n = Number($(id).value);
    return $(id).value.trim() === '' || !Number.isFinite(n) ? undefined : n;
  }
  function collectWs() {
    return {
      subprotocols: csvVal('ws-subprotocols'),
      messages: $('ws-messages').value.split('\\n').map(s => s).filter(s => s.trim() !== ''),
      closeAfterMs: numVal('ws-close-ms'),
      maxMessages: numVal('ws-max')
    };
  }
  function collectSse() {
    return {
      eventTypes: csvVal('sse-types'),
      readDurationMs: numVal('sse-ms'),
      maxEvents: numVal('sse-max'),
      lastEventId: $('sse-last-id').value
    };
  }
  function collectGrpc() {
    return {
      protoPath: $('grpc-proto').value,
      service: $('grpc-service').value,
      method: $('grpc-method').value,
      messageJson: $('grpc-message').value,
      metadata: readKv('grpc-meta-table'),
      tls: $('grpc-tls').checked
    };
  }
  function syncProtocolEditors() {
    const p = $('protocol').value || 'http';
    document.querySelectorAll('[data-proto]').forEach(d => {
      d.classList.toggle('hidden', d.dataset.proto !== p);
    });
    // HTTP-only controls stay visible but method is meaningless off-HTTP
    $('method').disabled = p !== 'http';
    setCodeEnabled(p === 'http');
    const lock = $('proto-lock');
    if (lock) lock.classList.toggle('hidden', p === 'http' || isProLic());
    const placeholders = {
      http: 'https://api.example.com/path?key={{apiKey}}',
      websocket: 'ws://localhost:8080/socket',
      sse: 'https://api.example.com/events',
      grpc: 'localhost:50051'
    };
    $('url').placeholder = placeholders[p] || placeholders.http;
  }
  function syncAiButtons() {
    const show = isProLic() && !!lastResponse && !lastResponse.error && !!lastResponse.response;
    $('ai-explain').classList.toggle('hidden', !show);
    $('ai-tests').classList.toggle('hidden', !show);
  }
  function loadProtocol(req) {
    $('protocol').value = req.protocol || 'http';
    const ws = req.ws || {};
    $('ws-subprotocols').value = (ws.subprotocols || []).join(', ');
    $('ws-messages').value = (ws.messages || []).join('\\n');
    $('ws-close-ms').value = ws.closeAfterMs != null ? String(ws.closeAfterMs) : '';
    $('ws-max').value = ws.maxMessages != null ? String(ws.maxMessages) : '';
    const sse = req.sse || {};
    $('sse-types').value = (sse.eventTypes || []).join(', ');
    $('sse-ms').value = sse.readDurationMs != null ? String(sse.readDurationMs) : '';
    $('sse-max').value = sse.maxEvents != null ? String(sse.maxEvents) : '';
    $('sse-last-id').value = sse.lastEventId || '';
    const g = req.grpc || {};
    $('grpc-proto').value = g.protoPath || '';
    $('grpc-service').value = g.service || '';
    $('grpc-method').value = g.method || '';
    $('grpc-message').value = g.messageJson || '';
    $('grpc-tls').checked = !!g.tls;
    kvTable('grpc-meta-table', g.metadata || []);
    syncProtocolEditors();
  }

  // ---------- wiring ----------
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', (e) => {
    e.preventDefault();
    const pane = t.dataset.pane;
    const target = pane && $('pane-' + pane);
    if (!target) return;
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.pane').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    target.classList.add('active');
    if (pane === 'body') refreshCodeEditors();
  }));
  document.querySelectorAll('.add-kv').forEach(b => b.addEventListener('click', () => {
    const t = b.dataset.target;
    if (t === 'mp') { addMultipartRow({ key: '', value: '' }); markDirty(); return; }
    const target = t === 'qp' ? 'qp-table' : t === 'h' ? 'h-table' : t === 'grpc-meta' ? 'grpc-meta-table' : 'form-table';
    kvRowInto(target);
    markDirty();
  }));
  function kvRowInto(target){ kvHost(target).appendChild(kvRow(target, {key:'',value:''})); }

  $('method').addEventListener('change', markDirty);
  $('protocol').addEventListener('change', () => { syncProtocolEditors(); markDirty(); });
  $('url').addEventListener('input', () => { markDirty(); scheduleVarPreview(); });
  ['body-mode','auth-type'].forEach(id => $(id).addEventListener('change', markDirty));
  $('body-mode').addEventListener('change', syncBodyEditors);
  $('auth-type').addEventListener('change', syncAuthEditors);
  document.querySelectorAll('#pane-auth input, #pane-auth textarea, #pane-auth select').forEach(el => {
    el.addEventListener('input', markDirty);
    el.addEventListener('change', markDirty);
  });
  document.querySelectorAll('.pw-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = $(btn.dataset.for);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.title = show ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      if (show) {
        input.focus();
        input.select();
      }
    });
  });
  ['script-pre','script-test'].forEach(id => $(id).addEventListener('input', markDirty));
  for (const id of ['body-json','body-text','body-xml','body-graphql']) $(id).addEventListener('input', markDirty);
  for (const id of ['ws-subprotocols','ws-messages','ws-close-ms','ws-max','sse-types','sse-ms','sse-max','sse-last-id','grpc-proto','grpc-service','grpc-method','grpc-message']) {
    $(id).addEventListener('input', markDirty);
  }
  $('grpc-tls').addEventListener('change', markDirty);
  $('proto-activate').addEventListener('click', () => vscode.postMessage({ type: 'activate-license' }));
  $('ai-explain').addEventListener('click', () => vscode.postMessage({ type: 'ai-explain' }));
  $('ai-tests').addEventListener('click', () => vscode.postMessage({ type: 'ai-gen-tests' }));
  $('binary-path').addEventListener('input', markDirty);
  $('auth-bearer-token').addEventListener('input', markDirty);
  $('oa-grant').addEventListener('change', syncOauthGrant);

  $('send').addEventListener('click', () => {
    vscode.postMessage({ type: 'send', request: collect() });
    showSending();
  });
  $('curlBtn').addEventListener('click', () => vscode.postMessage({
    type: 'copy-code',
    request: collect(),
    language: $('codeLang').value,
    keepPlaceholders: $('codePlaceholders').checked,
    includeSecrets: $('codeSecrets').checked
  }));
  function rememberSnippetPrefs() {
    vscode.postMessage({
      type: 'snippet-prefs',
      language: $('codeLang').value,
      keepPlaceholders: $('codePlaceholders').checked
    });
  }
  $('codeLang').addEventListener('change', rememberSnippetPrefs);
  $('codePlaceholders').addEventListener('change', rememberSnippetPrefs);
  function setCodeEnabled(on) {
    ['curlBtn', 'codeLang', 'codePlaceholders', 'codeSecrets'].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = !on;
    });
  }
  $('saveBtn').addEventListener('click', async () => {
    vscode.postMessage({ type: 'save', request: collect() });
    $('saveBtn').disabled = true;
    $('dirty-hint').textContent = '';
  });
  $('pick-file').addEventListener('click', () => vscode.postMessage({ type: 'pick-file' }));
  $('get-token').addEventListener('click', () => {
    $('token-status').textContent = 'Requesting token…';
    vscode.postMessage({ type: 'get-oauth2-token', oauth2: collect().auth.oauth2 });
  });
  $('add-assert').addEventListener('click', () => { addAssertionRow({ op: 'status', status: 200 }); markDirty(); });
  $('save-example').addEventListener('click', () => {
    if (!lastResponse || !lastResponse.response) return;
    const r = lastResponse.response;
    vscode.postMessage({ type: 'save-example', status: r.status, statusText: r.statusText, headers: r.headers, body: r.bodyText });
  });
  $('pin-snapshot').addEventListener('click', () => {
    if (!lastResponse || !lastResponse.response) return;
    const r = lastResponse.response;
    vscode.postMessage({
      type: 'pin-snapshot',
      status: r.status,
      headers: r.headers || {},
      body: r.bodyText || '',
      ignore: readSnapshotIgnore(),
      headerNames: readSnapshotHeaders()
    });
  });
  $('snapshot-ignore').addEventListener('input', () => { markDirty(); renderSnapshotPanel(); });
  $('snapshot-headers').addEventListener('input', () => { markDirty(); renderSnapshotPanel(); });
  $('diff-example').addEventListener('click', () => {
    const id = $('example-pick').value;
    if (!id || !lastResponse || !lastResponse.response) return;
    const r = lastResponse.response;
    const headerText = Object.entries(r.headers || {}).map(([k, v]) => k + ': ' + v).join('\\n');
    vscode.postMessage({ type: 'diff-example', exampleId: id, current: 'HTTP ' + r.status + ' ' + (r.statusText || '') + '\\n' + headerText + '\\n\\n' + (r.bodyText || '') });
  });

  const BODY_TEXT_IDS = { json: 'body-json', text: 'body-text', xml: 'body-xml', graphql: 'body-graphql' };
  let lastBodyMode = 'none';
  function readBodyText(mode) {
    const id = BODY_TEXT_IDS[mode || $('body-mode').value];
    if (id) return $(id).value;
    const fallback = BODY_TEXT_IDS[lastBodyMode];
    return fallback ? $(fallback).value : '';
  }
  function writeBodyText(text) {
    for (const id of Object.values(BODY_TEXT_IDS)) $(id).value = text;
  }
  function markDirty() {
    if (!$('saveBtn')) return;
    $('saveBtn').disabled = false;
    $('dirty-hint').textContent = 'unsaved changes';
    updateTabCounts();
    scheduleVarPreview();
  }
  function syncBodyEditors() {
    const m = $('body-mode').value;
    const fromId = BODY_TEXT_IDS[lastBodyMode];
    const toId = BODY_TEXT_IDS[m];
    if (fromId) writeBodyText($(fromId).value);
    else if (toId && !$(toId).value) {
      const existing = $('body-json').value || $('body-text').value || $('body-xml').value || $('body-graphql').value;
      if (existing) writeBodyText(existing);
    }
    lastBodyMode = m;
    for (const el of document.querySelectorAll('.body-editor')) el.classList.add('hidden');
    const map = { none:'body-none', json:'body-json-wrap', text:'body-text', xml:'body-xml-wrap', form:'body-form-wrap', multipart:'body-multipart-wrap', binary:'body-binary-wrap', graphql:'body-graphql-wrap' };
    $(map[m]).classList.remove('hidden');
    refreshCodeEditors();
  }
  function syncAuthEditors() {
    const t = $('auth-type').value;
    document.querySelectorAll('[data-auth]').forEach(d => d.classList.toggle('hidden', d.dataset.auth !== t));
    syncOauthGrant();
  }
  function syncOauthGrant() {
    const grant = $('oa-grant') ? $('oa-grant').value : '';
    document.querySelectorAll('[data-grant]').forEach(el => {
      const ok = el.dataset.grant.split(' ').indexOf(grant) >= 0;
      el.classList.toggle('hidden', !ok);
    });
  }

  function renderRunHistory(html) {
    const root = $('history-root');
    if (root) root.innerHTML = html || '';
  }
  function readSnapshotIgnore() {
    const el = $('snapshot-ignore');
    if (!el) return [];
    return el.value.split('\\n').map(function (line) { return line.trim(); }).filter(function (line) { return line && line.charAt(0) !== '#'; });
  }
  function readSnapshotHeaders() {
    const el = $('snapshot-headers');
    if (!el) return [];
    return el.value.split(',').map(function (part) { return part.trim().toLowerCase(); }).filter(Boolean);
  }
  function fillSnapshot(req) {
    const ignore = (req && req.snapshotIgnore) || [];
    const ignoreEl = $('snapshot-ignore');
    if (ignoreEl) ignoreEl.value = ignore.join('\\n');
    let names;
    if (req && Array.isArray(req.snapshotHeaders)) names = req.snapshotHeaders;
    else if (req && req.snapshot && req.snapshot.headers) names = Object.keys(req.snapshot.headers);
    else names = ['content-type'];
    const headerEl = $('snapshot-headers');
    if (headerEl) headerEl.value = names.join(', ');
    renderSnapshotPanel();
  }
  function renderSnapshotPanel() {
    const result = $('snapshot-result');
    const req = currentRequest;
    const pinned = !!(req && req.snapshot);
    let diff = null;
    if (pinned && lastResponse && lastResponse.response) {
      const r = lastResponse.response;
      diff = diffSnapshot(req.snapshot, {
        status: r.status,
        headers: r.headers || {},
        body: r.bodyText || ''
      }, readSnapshotIgnore(), readSnapshotHeaders());
    }
    const count = diff && diff.changes ? diff.changes.length : 0;
    const badge = $('diff-count');
    if (badge) badge.textContent = count ? ' (' + count + ')' : '';
    if (result) result.innerHTML = renderSnapshotDiff(diff, { pinned: pinned });
    const pin = $('pin-snapshot');
    if (pin) pin.disabled = !(lastResponse && lastResponse.response);
  }
  function loadRequest(req) {
    currentRequest = req;
    $('method').value = req.method || 'GET';
    const loadedUrl = String(req.url || '').trim();
    const named = String(req.name || '').trim();
    const schemeAt = named.indexOf('://');
    $('url').value = loadedUrl || (schemeAt > 0 && schemeAt < 12 ? named : '');
    loadProtocol(req);
    kvTable('qp-table', req.queryParams || parseQueryFromUrl($('url').value));
    kvTable('h-table', req.headers || []);
    const b = req.body || { mode: 'none' };
    $('body-mode').value = b.mode || 'none';
    lastBodyMode = b.mode || 'none';
    const rawText = ['json','text','xml','graphql'].includes(b.mode) ? (b.text || '') : '';
    writeBodyText(rawText);
    if (b.mode === 'binary') $('binary-path').value = b.binaryPath || '';
    kvTable('form-table', b.mode === 'form' ? (b.form || []) : []);
    loadMultipart(b.mode === 'multipart' ? (b.multipart || []) : []);
    loadAssertions(req.assertions || []);
    loadExtracts(req.extracts || []);
    fillExamples(req.examples || []);
    fillSnapshot(req);
    syncBodyEditors();
    scheduleVarPreview();
    loadAuth(req.auth);
    $('script-pre').value = (req.scripts?.preRequest || []).map(s => s.code).join('\\n');
    $('script-test').value = (req.scripts?.test || []).map(s => s.code).join('\\n');
    $('saveBtn').disabled = true;
    $('dirty-hint').textContent = '';
    updateTabCounts();
    refreshCodeEditors();
  }
  function parseQueryFromUrl(url) {
    const i = url.indexOf('?');
    if (i < 0) return [];
    const out = [];
    for (const [k, v] of new URLSearchParams(url.slice(i + 1))) out.push({ key: k, value: v, enabled: true });
    return out;
  }
  function loadAuth(auth) {
    document.querySelectorAll('.pw-toggle').forEach(btn => {
      const input = $(btn.dataset.for);
      if (input) input.type = 'password';
      btn.textContent = 'Show';
      btn.title = 'Show password';
      btn.setAttribute('aria-label', 'Show password');
      btn.setAttribute('aria-pressed', 'false');
    });
    const a = auth || { type: 'none' };
    $('auth-type').value = a.type || 'none';
    if (a.basic) { $('auth-basic-user').value = a.basic.username || ''; setSecretField('auth-basic-pass', a.basic.password || ''); }
    if (a.bearer) setSecretField('auth-bearer-token', a.bearer.token || '');
    if (a.hawk) { $('hawk-id').value = a.hawk.authId || ''; setSecretField('hawk-key', a.hawk.authKey || ''); $('hawk-alg').value = a.hawk.algorithm || 'sha256'; $('hawk-user').value = a.hawk.user || ''; }
    if (a.digest) { $('digest-user').value = a.digest.username || ''; setSecretField('digest-pass', a.digest.password || ''); }
    if (a.ntlm) { $('ntlm-user').value = a.ntlm.username || ''; setSecretField('ntlm-pass', a.ntlm.password || ''); $('ntlm-domain').value = a.ntlm.domain || ''; $('ntlm-ws').value = a.ntlm.workstation || ''; }
    if (a.awssigv4) {
      const aws = a.awssigv4;
      $('aws-key').value = aws.accessKeyId || '';
      setSecretField('aws-secret', aws.secretAccessKey || '');
      setSecretField('aws-session', aws.sessionToken || '');
      $('aws-region').value = aws.region || '';
      $('aws-service').value = aws.service || '';
    }
    if (a.oauth2) {
      const o = a.oauth2;
      $('oa-grant').value = o.grantType || 'client_credentials';
      $('oa-auth-url').value = o.authorizationUrl || '';
      $('oa-token-url').value = o.accessTokenUrl || '';
      $('oa-refresh-url').value = o.refreshTokenUrl || '';
      $('oa-client-id').value = o.clientId || '';
      setSecretField('oa-client-secret', o.clientSecret || '');
      $('oa-scope').value = o.scope || '';
      $('oa-audience').value = o.audience || '';
      $('oa-username').value = o.username || '';
      setSecretField('oa-password', o.password || '');
      $('oa-redirect').value = o.redirect === 'vscode' ? 'vscode' : 'loopback';
    }
    syncAuthEditors();
    syncOauthGrant();
  }

  // ---------- response rendering ----------
  function showSending() {
    $('resp-empty').classList.add('hidden');
    $('resp-error').classList.add('hidden');
    $('resp-area').classList.add('hidden');
    $('resp-loading').classList.remove('hidden');
    resetCopyButton();
    refreshResponseFind({ resetIndex: true, scroll: false });
  }
  const responseViewIds = ['rv-body', 'rv-raw', 'rv-headers', 'rv-timeline', 'rv-request', 'rv-diff'];
  function visibleResponseEl() {
    for (const id of responseViewIds) {
      const el = $(id);
      if (el && !el.classList.contains('hidden')) return el;
    }
    return null;
  }
  let copyResetTimer = 0;
  function resetCopyButton() {
    const btn = $('resp-copy');
    if (!btn) return;
    clearTimeout(copyResetTimer);
    btn.textContent = 'Copy';
    btn.classList.remove('copied');
  }
  function flashCopyButton() {
    const btn = $('resp-copy');
    if (!btn) return;
    btn.textContent = 'Copied';
    btn.classList.add('copied');
    clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(resetCopyButton, 1200);
  }
  function copyWithTextarea(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  async function copyText(text) {
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (e) { copied = false; }
    if (!copied) copied = copyWithTextarea(text);
    if (!copied) vscode.postMessage({ type: 'copy-text', text: text });
    return copied;
  }
  async function copyResponseContent() {
    const el = visibleResponseEl();
    const area = $('resp-area');
    if (!el || !area || area.classList.contains('hidden')) return;
    await copyText(el.textContent || '');
    flashCopyButton();
  }
  function selectResponseContent() {
    const el = visibleResponseEl();
    const area = $('resp-area');
    if (!el || !area || area.classList.contains('hidden')) return false;
    const sel = window.getSelection();
    if (!sel) return false;
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  function isTextField(node) {
    if (!node) return false;
    if (node.nodeType !== 1) node = node.parentElement;
    if (!node || !node.closest) return false;
    const field = node.closest('input, textarea');
    if (!field) return false;
    if (field.tagName === 'INPUT') {
      const type = (field.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'checkbox' || type === 'radio' || type === 'file' || type === 'hidden' || type === 'range' || type === 'color') return false;
    }
    return true;
  }
  function nodeInside(node, root) {
    if (!node || !root) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !!(el && (el === root || root.contains(el)));
  }
  function selectionContainedIn(root) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !root) return false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (!nodeInside(range.startContainer, root) || !nodeInside(range.endContainer, root)) return false;
    }
    return true;
  }
  function selectionHits(root) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !root) return false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (nodeInside(range.startContainer, root) || nodeInside(range.endContainer, root)) return true;
      try { if (range.intersectsNode(root)) return true; } catch (err) {}
    }
    return false;
  }
  function clearTextFieldSelections(except) {
    const fields = document.querySelectorAll('input, textarea');
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (field === except || !isTextField(field)) continue;
      try {
        const end = field.value.length;
        if (field.selectionStart !== field.selectionEnd) field.setSelectionRange(end, end);
      } catch (err) {}
    }
  }
  function selectTextField(field) {
    const len = field.value.length;
    try { field.setSelectionRange(0, len); } catch (err) { try { field.select(); } catch (e2) {} }
  }
  let applyingSelection = false;
  function applyScopedSelectAll() {
    if (applyingSelection) return;
    applyingSelection = true;
    try {
      const active = document.activeElement;
      if (isTextField(active)) {
        clearTextFieldSelections(active);
        selectTextField(active);
        const sel = window.getSelection();
        if (sel && !selectionContainedIn(active)) sel.removeAllRanges();
        return;
      }
      clearTextFieldSelections(null);
      selectResponseContent();
    } finally {
      applyingSelection = false;
    }
  }
  const nativeExecCommand = document.execCommand.bind(document);
  document.execCommand = function (commandId, showUI, value) {
    if (String(commandId).toLowerCase() === 'selectall') {
      applyScopedSelectAll();
      return true;
    }
    return nativeExecCommand(commandId, showUI, value);
  };
  $('resp-copy').addEventListener('click', () => { void copyResponseContent(); });
  $('sent-copy').addEventListener('click', () => {
    const text = ($('rv-sent-error') && $('rv-sent-error').textContent) || '';
    void copyText(text).then(() => {
      const btn = $('sent-copy');
      if (!btn) return;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
    });
  });
  $('resp-pane').addEventListener('mousedown', function (e) {
    if (e.target && e.target.closest && (e.target.closest('.j-pick') || e.target.closest('#extract-prompt') || e.target.closest('.extract-list') || e.target.closest('#pick-menu') || e.target.closest('#copy-toast'))) return;
    if (e.detail === 3 && e.button === 0) {
      const el = visibleResponseEl();
      const area = $('resp-area');
      if (el && area && !area.classList.contains('hidden') && nodeInside(e.target, el)) {
        e.preventDefault();
        selectResponseContent();
        void copyResponseContent();
        return;
      }
    }
    if (isTextField(e.target)) return;
    if (e.target && e.target.closest && e.target.closest('.resp-find')) return;
    const active = document.activeElement;
    if (isTextField(active)) active.blur();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'a' && e.key !== 'A') return;
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    const area = $('resp-area');
    const hasResponse = !!(area && !area.classList.contains('hidden') && visibleResponseEl());
    if (!hasResponse && !isTextField(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    applyScopedSelectAll();
  }, true);
  let lastSelectionClamp = 0;
  document.addEventListener('selectionchange', function () {
    if (applyingSelection) return;
    const now = Date.now();
    if (now - lastSelectionClamp < 80) return;
    const el = visibleResponseEl();
    const area = $('resp-area');
    if (!el || !area || area.classList.contains('hidden')) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const active = document.activeElement;
    if (isTextField(active) && selectionContainedIn(active)) return;
    if (selectionContainedIn(el)) return;
    if (!selectionHits(el)) return;
    lastSelectionClamp = now;
    applyScopedSelectAll();
  });
  function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function escAttr(s){ return esc(s).replace(/"/g, '&quot;').replace(/\\n/g, '&#10;').replace(/\\r/g, '&#13;'); }
  function prettyJson(text){
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return null; }
  }
  function suggestVarName(key) {
    const cleaned = String(key || '').trim().replace(/[^\\w.$-]+/g, '').replace(/^\\.+/, '');
    return cleaned || 'value';
  }
  function isIdentKey(key) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
  }
  function joinJsonPath(path, key) {
    if (typeof key === 'number') return path + '[' + key + ']';
    if (isIdentKey(key)) return path ? path + '.' + key : key;
    return path + '[' + JSON.stringify(String(key)) + ']';
  }
  function pickWrap(source, path, key, inner, raw) {
    const name = typeof key === 'number' ? '' : String(key || '');
    const value = raw == null ? '' : String(raw);
    return '<span class="j-pick" tabindex="0" data-source="' + source + '" data-path="' + escAttr(path) + '" data-name="' + escAttr(name) + '" data-copy="' + escAttr(value) + '">' + inner + '<button type="button" class="j-save" title="Save as variable" aria-label="Save as variable"></button></span>';
  }
  function printJsonValue(value, path, indent, key) {
    const pad = function (n) { return '  '.repeat(n); };
    if (value === null) return pickWrap('json', path, key, '<span class="j-null">null</span>', 'null');
    const kind = typeof value;
    if (kind === 'string') return pickWrap('json', path, key, '<span class="j-str">' + highlightVars(esc(JSON.stringify(value))) + '</span>', value);
    if (kind === 'number') return pickWrap('json', path, key, '<span class="j-num">' + esc(String(value)) + '</span>', String(value));
    if (kind === 'boolean') return pickWrap('json', path, key, '<span class="j-bool">' + (value ? 'true' : 'false') + '</span>', value ? 'true' : 'false');
    if (Array.isArray(value)) {
      if (!value.length) return '<span class="j-punct">[]</span>';
      let out = '<span class="j-punct">[</span>\\n';
      for (let i = 0; i < value.length; i++) {
        out += pad(indent + 1) + printJsonValue(value[i], joinJsonPath(path, i), indent + 1, i);
        if (i < value.length - 1) out += '<span class="j-punct">,</span>';
        out += '\\n';
      }
      out += pad(indent) + '<span class="j-punct">]</span>';
      return out;
    }
    if (kind === 'object') {
      const keys = Object.keys(value);
      if (!keys.length) return '<span class="j-punct">{}</span>';
      let out = '<span class="j-punct">{</span>\\n';
      for (let i = 0; i < keys.length; i++) {
        const childKey = keys[i];
        out += pad(indent + 1) + '<span class="j-key">' + highlightVars(esc(JSON.stringify(childKey))) + '</span><span class="j-punct">: </span>';
        out += printJsonValue(value[childKey], joinJsonPath(path, childKey), indent + 1, childKey);
        if (i < keys.length - 1) out += '<span class="j-punct">,</span>';
        out += '\\n';
      }
      out += pad(indent) + '<span class="j-punct">}</span>';
      return out;
    }
    return esc(String(value));
  }
  function renderPickableJson(text) {
    if (!text || text.length > 500000) return null;
    let data;
    try { data = JSON.parse(text); } catch { return null; }
    if (data === null || typeof data !== 'object') return printJsonValue(data, '$', 0, 'value');
    return printJsonValue(data, '', 0, undefined);
  }
  function renderHeaderView(headers) {
    return Object.entries(headers || {}).map(function (pair) {
      const name = pair[0];
      const value = pair[1];
      const text = value == null ? '' : String(value);
      return '<span class="h-name">' + esc(name) + '</span>: ' + pickWrap('header', name, name, esc(text), text);
    }).join('\\n');
  }
  function scopeLabel(scope) {
    return scope === 'collection' ? 'Collection' : 'Active environment';
  }
  function genExtractId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }
  function loadExtracts(rows) {
    extractRows = (rows || []).map(function (row) {
      return { id: row.id || genExtractId(), name: row.name, scope: row.scope || 'environment', source: row.source, path: row.path, enabled: row.enabled !== false };
    });
    paintExtracts();
  }
  function paintExtractHost(host, rows) {
    if (!host) return;
    host.innerHTML = '';
    if (!rows.length) {
      if (host.id === 'extract-list-scripts') {
        const empty = document.createElement('div');
        empty.className = 'muted extract-empty';
        empty.textContent = 'No extracts yet. Hover a response value and use {x}, or right-click it.';
        host.appendChild(empty);
      }
      return;
    }
    for (const row of rows) {
      const line = document.createElement('div');
      line.className = 'extract-row' + (row.enabled === false ? ' off' : '');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = row.enabled !== false;
      box.title = 'Enabled';
      box.addEventListener('change', function () {
        row.enabled = box.checked;
        commitExtracts();
      });
      const name = document.createElement('span');
      name.className = 'extract-name';
      name.textContent = row.name;
      const arrow = document.createElement('span');
      arrow.className = 'extract-scope';
      arrow.textContent = '←';
      const path = document.createElement('span');
      path.className = 'extract-path';
      path.textContent = (row.source === 'header' ? 'header ' : 'json ') + row.path;
      path.title = (row.source === 'header' ? 'Header ' : 'JSON path ') + row.path;
      const scope = document.createElement('span');
      scope.className = 'extract-scope';
      scope.textContent = scopeLabel(row.scope);
      const spacer = document.createElement('span');
      spacer.className = 'spacer';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'ghost';
      edit.textContent = 'Edit';
      edit.addEventListener('click', function () { openExtractPrompt(edit, row); });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del ghost';
      del.textContent = '✕';
      del.title = 'Delete extract';
      del.addEventListener('click', function () {
        extractRows = extractRows.filter(function (item) { return item.id !== row.id; });
        commitExtracts();
      });
      line.appendChild(box);
      line.appendChild(name);
      line.appendChild(arrow);
      line.appendChild(path);
      line.appendChild(scope);
      line.appendChild(spacer);
      line.appendChild(edit);
      line.appendChild(del);
      host.appendChild(line);
    }
  }
  function paintExtracts() {
    const block = $('extract-block');
    if (block) block.classList.toggle('hidden', extractRows.length === 0);
    paintExtractHost($('extract-list'), extractRows);
    paintExtractHost($('extract-list-scripts'), extractRows);
  }
  function commitExtracts() {
    if (currentRequest) currentRequest.extracts = extractRows.map(function (row) {
      return { id: row.id, name: row.name, scope: row.scope, source: row.source, path: row.path, enabled: row.enabled !== false };
    });
    paintExtracts();
    vscode.postMessage({ type: 'save', request: collect() });
    if ($('saveBtn')) $('saveBtn').disabled = true;
    if ($('dirty-hint')) $('dirty-hint').textContent = '';
  }
  function pickedRaw(pick) {
    if (!pick || !pick.dataset) return '';
    if (pick.dataset.copy != null) return pick.dataset.copy;
    return pick.textContent || '';
  }
  let copiedTimer = 0;
  function showCopied(el) {
    const toast = $('copy-toast');
    const pane = $('resp-pane');
    if (!toast || !pane || !el) return;
    const paneBox = pane.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    toast.classList.remove('hidden');
    const toastW = toast.offsetWidth;
    const toastH = toast.offsetHeight;
    let left = box.left - paneBox.left;
    let top = box.top - paneBox.top - toastH - 4;
    if (top < 4) top = box.bottom - paneBox.top + 4;
    if (left + toastW > paneBox.width - 8) left = Math.max(4, paneBox.width - toastW - 8);
    toast.style.top = Math.max(4, top) + 'px';
    toast.style.left = Math.max(4, left) + 'px';
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(function () { toast.classList.add('hidden'); }, 1200);
  }
  function copyPick(pick) {
    if (!pick) return;
    hidePickMenu();
    const text = pickedRaw(pick);
    void copyText(text).then(function () { showCopied(pick); });
  }
  function hidePickMenu() {
    const menu = $('pick-menu');
    if (menu) menu.classList.add('hidden');
  }
  function showPickMenu(e, pick) {
    const menu = $('pick-menu');
    const pane = $('resp-pane');
    if (!menu || !pane || !pick) return;
    pickMenuAnchor = pick;
    menu.classList.remove('hidden');
    const paneBox = pane.getBoundingClientRect();
    const width = menu.offsetWidth || 168;
    const height = menu.offsetHeight || 64;
    let left = (e.clientX || 0) - paneBox.left;
    let top = (e.clientY || 0) - paneBox.top;
    if (left + width > paneBox.width - 8) left = Math.max(8, paneBox.width - width - 8);
    if (top + height > paneBox.height - 8) top = Math.max(8, paneBox.height - height - 8);
    menu.style.left = Math.max(4, left) + 'px';
    menu.style.top = Math.max(4, top) + 'px';
    const first = $('pick-menu-save');
    if (first && first.focus) first.focus();
  }
  let pickMenuAnchor = null;
  function closeExtractPrompt() {
    extractDraft = null;
    const prompt = $('extract-prompt');
    if (prompt) prompt.classList.add('hidden');
  }
  function openExtractPrompt(anchor, draft) {
    extractDraft = {
      id: draft.id || '',
      source: draft.source || 'json',
      path: draft.path || '',
      name: draft.name || suggestVarName(draft.name),
      scope: draft.scope || 'environment',
      fromPick: !!draft.fromPick,
      value: draft.fromPick ? String(draft.value == null ? '' : draft.value) : ''
    };
    $('extract-title').textContent = draft.id ? 'Edit extract' : 'Save as variable';
    $('extract-name').value = draft.id ? draft.name : suggestVarName(draft.name);
    $('extract-scope').value = extractDraft.scope;
    $('extract-path').value = extractDraft.path;
    $('extract-path-label').textContent = extractDraft.source === 'header' ? 'Header' : 'Path';
    const prompt = $('extract-prompt');
    const pane = $('resp-pane');
    prompt.classList.remove('hidden');
    hidePickMenu();
    const paneBox = pane.getBoundingClientRect();
    const box = anchor.getBoundingClientRect();
    const width = prompt.offsetWidth || 260;
    const height = prompt.offsetHeight || 180;
    let top = box.bottom - paneBox.top + 6;
    if (top + height > paneBox.height - 8) top = Math.max(8, box.top - paneBox.top - height - 6);
    let left = box.left - paneBox.left;
    if (left + width > paneBox.width - 8) left = Math.max(8, paneBox.width - width - 8);
    prompt.style.top = Math.max(8, top) + 'px';
    prompt.style.left = Math.max(8, left) + 'px';
    $('extract-name').focus();
    $('extract-name').select();
  }
  function openFromPick(pick) {
    if (!pick) return;
    hidePickMenu();
    openExtractPrompt(pick, {
      source: pick.dataset.source,
      path: pick.dataset.path,
      name: pick.dataset.name,
      value: pickedRaw(pick),
      fromPick: true
    });
  }
  function saveExtractPrompt() {
    if (!extractDraft) return;
    const name = suggestVarName($('extract-name').value);
    const path = $('extract-path').value.trim();
    const scope = $('extract-scope').value === 'collection' ? 'collection' : 'environment';
    if (!path) {
      $('extract-path').focus();
      return;
    }
    if (!name) {
      $('extract-name').focus();
      return;
    }
    const picked = extractDraft.fromPick
      ? { name: name, scope: scope, value: String(extractDraft.value == null ? '' : extractDraft.value) }
      : null;
    if (extractDraft.id) {
      const row = extractRows.find(function (item) { return item.id === extractDraft.id; });
      if (row) {
        row.name = name;
        row.path = path;
        row.scope = scope;
        row.enabled = true;
      }
    } else {
      const existing = extractRows.find(function (item) { return item.source === extractDraft.source && item.path === path; });
      if (existing) {
        existing.name = name;
        existing.scope = scope;
        existing.enabled = true;
      } else {
        extractRows.push({ id: genExtractId(), name: name, path: path, scope: scope, source: extractDraft.source, enabled: true });
      }
    }
    closeExtractPrompt();
    commitExtracts();
    if (picked) vscode.postMessage({ type: 'save-picked-var', name: picked.name, scope: picked.scope, value: picked.value });
  }
  $('extract-ok').addEventListener('click', saveExtractPrompt);
  $('extract-cancel').addEventListener('click', closeExtractPrompt);
  $('extract-name').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); saveExtractPrompt(); }
    if (e.key === 'Escape') { e.preventDefault(); closeExtractPrompt(); }
  });
  $('extract-path').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); saveExtractPrompt(); }
    if (e.key === 'Escape') { e.preventDefault(); closeExtractPrompt(); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    const menu = $('pick-menu');
    if (menu && !menu.classList.contains('hidden')) {
      e.preventDefault();
      hidePickMenu();
      return;
    }
    const prompt = $('extract-prompt');
    if (!prompt || prompt.classList.contains('hidden')) return;
    e.preventDefault();
    closeExtractPrompt();
  }, true);
  function pickingSelection(pick) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    return selectionContainedIn(pick);
  }
  $('resp-area').addEventListener('click', function (e) {
    const saveBtn = e.target && e.target.closest && e.target.closest('.j-save');
    if (saveBtn) {
      e.preventDefault();
      const pick = saveBtn.closest('.j-pick');
      if (pick) openFromPick(pick);
      return;
    }
    const pick = e.target && e.target.closest && e.target.closest('.j-pick');
    if (!pick) return;
    if (pickingSelection(pick)) return;
    e.preventDefault();
    copyPick(pick);
  });
  $('resp-area').addEventListener('keydown', function (e) {
    if (e.target && e.target.closest && e.target.closest('.j-save')) return;
    const pick = e.target && e.target.closest && e.target.closest('.j-pick');
    if (!pick) return;
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const box = pick.getBoundingClientRect();
      showPickMenu({ clientX: box.left, clientY: box.bottom }, pick);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    copyPick(pick);
  });
  $('resp-area').addEventListener('contextmenu', function (e) {
    const pick = e.target && e.target.closest && e.target.closest('.j-pick');
    if (!pick) return;
    e.preventDefault();
    showPickMenu(e, pick);
  });
  $('pick-menu-save').addEventListener('click', function (e) {
    e.preventDefault();
    const pick = pickMenuAnchor;
    hidePickMenu();
    if (pick) openFromPick(pick);
  });
  $('pick-menu-copy').addEventListener('click', function (e) {
    e.preventDefault();
    const pick = pickMenuAnchor;
    hidePickMenu();
    if (pick) copyPick(pick);
  });
  document.addEventListener('mousedown', function (e) {
    const menu = $('pick-menu');
    if (menu && !menu.classList.contains('hidden')) {
      if (!(e.target && e.target.closest && e.target.closest('#pick-menu'))) hidePickMenu();
    }
    const prompt = $('extract-prompt');
    if (!prompt || prompt.classList.contains('hidden')) return;
    if (e.target && e.target.closest && (e.target.closest('#extract-prompt') || e.target.closest('.j-save') || e.target.closest('#pick-menu'))) return;
    closeExtractPrompt();
  });
  function highlightVars(html) {
    return html.replace(/\{\{[^}]*\}\}/g, '<span class="j-var">$&</span>');
  }
  function isIdentChar(ch) {
    return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-' || ch === '.' || ch === ':';
  }
  function takeString(s, i) {
    const q = s[i];
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === '\\\\') { j += 2; continue; }
      if (s[j] === q) { j++; break; }
      j++;
    }
    return j;
  }
  function takeNumber(s, i) {
    let j = i + 1;
    while (j < s.length) {
      const d = s[j];
      if ((d >= '0' && d <= '9') || d === '.' || d === 'e' || d === 'E' || d === '+' || d === '-') j++;
      else break;
    }
    return j;
  }
  function highlightJson(json) {
    if (json.length > 500000) return highlightVars(esc(json));
    const s = json;
    let i = 0;
    let out = '';
    function identEnd(n) {
      const ch = s[i + n];
      return !ch || !((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_');
    }
    while (i < s.length) {
      const c = s[i];
      if (c === '"') {
        const j = takeString(s, i);
        const token = highlightVars(esc(s.slice(i, j)));
        let k = j;
        while (k < s.length && (s[k] === ' ' || s[k] === '\\n' || s[k] === '\\r' || s[k] === '\\t')) k++;
        if (s[k] === ':') out += '<span class="j-key">' + token + '</span>';
        else out += '<span class="j-str">' + token + '</span>';
        i = j;
        continue;
      }
      if (c === '-' || (c >= '0' && c <= '9')) {
        const j = takeNumber(s, i);
        out += '<span class="j-num">' + esc(s.slice(i, j)) + '</span>';
        i = j;
        continue;
      }
      if (c === 't' && s.startsWith('true', i) && identEnd(4)) {
        out += '<span class="j-bool">true</span>'; i += 4; continue;
      }
      if (c === 'f' && s.startsWith('false', i) && identEnd(5)) {
        out += '<span class="j-bool">false</span>'; i += 5; continue;
      }
      if (c === 'n' && s.startsWith('null', i) && identEnd(4)) {
        out += '<span class="j-null">null</span>'; i += 4; continue;
      }
      if (c === '{' || c === '}' || c === '[' || c === ']' || c === ':' || c === ',') {
        out += '<span class="j-punct">' + c + '</span>';
        i++;
        continue;
      }
      out += highlightVars(esc(c));
      i++;
    }
    return out;
  }
  function highlightXml(xml) {
    if (xml.length > 500000) return highlightVars(esc(xml));
    const s = xml;
    let i = 0;
    let out = '';
    while (i < s.length) {
      if (s.startsWith('<!--', i)) {
        let j = s.indexOf('-->', i + 4);
        if (j < 0) j = s.length; else j += 3;
        out += '<span class="x-comm">' + esc(s.slice(i, j)) + '</span>';
        i = j;
        continue;
      }
      if (s.startsWith('<![CDATA[', i)) {
        let j = s.indexOf(']]>', i + 9);
        if (j < 0) j = s.length; else j += 3;
        out += '<span class="x-comm">' + esc(s.slice(i, j)) + '</span>';
        i = j;
        continue;
      }
      if (s[i] === '<') {
        let j = i + 1;
        let buf = '<span class="x-tag">' + esc('<');
        if (s[j] === '/' || s[j] === '?' || s[j] === '!') { buf += esc(s[j]); j++; }
        const nameStart = j;
        while (j < s.length && isIdentChar(s[j])) j++;
        buf += esc(s.slice(nameStart, j)) + '</span>';
        while (j < s.length && s[j] !== '>') {
          if (s[j] === '/' && s[j + 1] === '>') break;
          if (s[j] === '"' || s[j] === "'") {
            const k = takeString(s, j);
            buf += '<span class="x-str">' + highlightVars(esc(s.slice(j, k))) + '</span>';
            j = k;
            continue;
          }
          if ((s[j] >= 'A' && s[j] <= 'Z') || (s[j] >= 'a' && s[j] <= 'z') || s[j] === '_') {
            const a0 = j;
            while (j < s.length && isIdentChar(s[j])) j++;
            buf += '<span class="x-attr">' + esc(s.slice(a0, j)) + '</span>';
            continue;
          }
          buf += esc(s[j]);
          j++;
        }
        if (s[j] === '/' && s[j + 1] === '>') { buf += '<span class="x-tag">' + esc('/>') + '</span>'; j += 2; }
        else if (s[j] === '>') { buf += '<span class="x-tag">' + esc('>') + '</span>'; j++; }
        out += buf;
        i = j;
        continue;
      }
      let j = i + 1;
      while (j < s.length && s[j] !== '<') j++;
      out += highlightVars(esc(s.slice(i, j)));
      i = j;
    }
    return out;
  }
  function highlightGraphql(src) {
    if (src.length > 500000) return highlightVars(esc(src));
    let t = 0;
    while (t < src.length && (src[t] === ' ' || src[t] === '\\n' || src[t] === '\\r' || src[t] === '\\t')) t++;
    if (src[t] === '{' || src[t] === '[') return highlightJson(src);
    const kw = { query:1, mutation:1, subscription:1, fragment:1, on:1, true:1, false:1, null:1 };
    const s = src;
    let i = 0;
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '#') {
        let j = i + 1;
        while (j < s.length && s[j] !== '\\n') j++;
        out += '<span class="x-comm">' + esc(s.slice(i, j)) + '</span>';
        i = j;
        continue;
      }
      if (c === '"' || c === "'") {
        const j = takeString(s, i);
        out += '<span class="j-str">' + highlightVars(esc(s.slice(i, j))) + '</span>';
        i = j;
        continue;
      }
      if (c === '-' || (c >= '0' && c <= '9')) {
        const j = takeNumber(s, i);
        out += '<span class="j-num">' + esc(s.slice(i, j)) + '</span>';
        i = j;
        continue;
      }
      if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_') {
        let j = i + 1;
        while (j < s.length && isIdentChar(s[j])) j++;
        const word = s.slice(i, j);
        if (kw[word]) out += '<span class="g-kw">' + esc(word) + '</span>';
        else if (c >= 'A' && c <= 'Z') out += '<span class="g-type">' + esc(word) + '</span>';
        else out += highlightVars(esc(word));
        i = j;
        continue;
      }
      if (c === '{' || c === '}' || c === '(' || c === ')' || c === '[' || c === ']' || c === ':' || c === ',') {
        out += '<span class="j-punct">' + c + '</span>';
        i++;
        continue;
      }
      out += highlightVars(esc(c));
      i++;
    }
    return out;
  }
  const codeEditors = [
    { id: 'body-json', highlight: highlightJson },
    { id: 'body-xml', highlight: highlightXml },
    { id: 'body-graphql', highlight: highlightGraphql }
  ];
  function paintCodeEditor(ed) {
    const ta = $(ed.id);
    const hl = $(ed.id + '-hl');
    if (!ta || !hl) return;
    const v = ta.value;
    hl.innerHTML = v ? (ed.highlight(v) + '\\n') : '';
    hl.style.transform = 'translate(' + (-ta.scrollLeft) + 'px,' + (-ta.scrollTop) + 'px)';
  }
  function refreshCodeEditors() {
    for (const ed of codeEditors) paintCodeEditor(ed);
    requestAnimationFrame(function () {
      for (const ed of codeEditors) paintCodeEditor(ed);
    });
  }
  function bindCodeEditors() {
    for (const ed of codeEditors) {
      const ta = $(ed.id);
      if (!ta) continue;
      ta.addEventListener('input', () => paintCodeEditor(ed));
      ta.addEventListener('scroll', () => {
        const hl = $(ed.id + '-hl');
        if (hl) hl.style.transform = 'translate(' + (-ta.scrollLeft) + 'px,' + (-ta.scrollTop) + 'px)';
      });
      ta.addEventListener('keydown', function (e) {
        if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const ins = '  ';
        ta.value = ta.value.slice(0, start) + ins + ta.value.slice(end);
        ta.selectionStart = ta.selectionEnd = start + ins.length;
        paintCodeEditor(ed);
        markDirty();
      });
    }
  }
  bindCodeEditors();
  function formatSentRequest(req) {
    if (!req) return '';
    const lines = [String(req.method || 'GET') + ' ' + String(req.url || '')];
    const headers = req.headers || {};
    const names = Object.keys(headers);
    if (names.length) {
      lines.push('');
      for (let i = 0; i < names.length; i++) lines.push(names[i] + ': ' + String(headers[names[i]] ?? ''));
    }
    if (req.bodyText) {
      lines.push('');
      lines.push(String(req.bodyText));
    }
    return lines.join('\\n');
  }
  function renderResponse(payload) {
    lastResponse = payload;
    syncAiButtons();
    resetCopyButton();
    $('resp-loading').classList.add('hidden');
    const sentLog = formatSentRequest(payload && payload.request);
    $('rv-request').textContent = sentLog;
    $('rv-sent-error').textContent = sentLog;
    if (payload.error) {
      $('resp-empty').classList.add('hidden');
      $('resp-area').classList.add('hidden');
      $('resp-error').classList.remove('hidden');
      $('resp-error-msg').textContent = payload.error;
      $('sent-block').classList.toggle('hidden', !sentLog);
      $('resp-badge').textContent = '';
      const driftErr = $('drift');
      if (driftErr) { driftErr.classList.add('hidden'); driftErr.innerHTML = ''; }
      renderSnapshotPanel();
      refreshResponseFind({ resetIndex: true, scroll: false });
      return;
    }
    const r = payload.response;
    $('resp-empty').classList.add('hidden');
    $('resp-error').classList.add('hidden');
    $('resp-area').classList.remove('hidden');
    const cls = r.status < 300 ? 'st-ok' : r.status < 400 ? 'st-warn' : 'st-err';
    $('resp-meta').innerHTML =
      '<span class="badge ' + cls + '">' + r.status + ' ' + esc((r.statusText||'').slice(0,24)) + '</span>' +
      '<span class="muted">' + r.timeMs + ' ms</span>' +
      '<span class="muted">' + fmtSize(r.sizeBytes) + '</span>';
    $('hdr-count').textContent = Object.keys(r.headers).length;
    const picked = renderPickableJson(r.bodyText);
    if (picked !== null) $('rv-body').innerHTML = picked;
    else {
      const pj = prettyJson(r.bodyText);
      if (pj !== null) $('rv-body').innerHTML = highlightJson(pj);
      else if (/^\\s*</.test(r.bodyText || '')) $('rv-body').innerHTML = highlightXml(r.bodyText);
      else $('rv-body').textContent = r.bodyText;
    }
    $('rv-raw').textContent = r.bodyText;
    $('rv-headers').innerHTML = renderHeaderView(r.headers);
    $('rv-timeline').textContent = (payload.timeline || []).map(t => t.label.padEnd(12) + String(t.ms).padStart(6) + ' ms').join('\\n');
    const tr = $('test-results');
    tr.innerHTML = '';
    for (const t of (payload.tests || [])) {
      const d = document.createElement('div');
      d.className = 'test-line ' + (t.pass ? 'pass' : 'fail');
      d.textContent = t.name + (t.error ? ' — ' + t.error : '');
      tr.appendChild(d);
    }
    if (!(payload.tests || []).length) tr.innerHTML = '<span class="muted">no tests ran</span>';
    const drift = $('drift');
    if (drift) {
      if (payload.contract) {
        drift.classList.remove('hidden');
        drift.innerHTML = renderDriftSection(payload.contract);
      } else {
        drift.classList.add('hidden');
        drift.innerHTML = '';
      }
    }
    $('resp-badge').textContent = '· ' + r.status;
    renderSnapshotPanel();
    refreshResponseFind({ resetIndex: true, scroll: true });
  }
  function fmtSize(n){
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n/1024).toFixed(1) + ' KB';
    return (n/1048576).toFixed(2) + ' MB';
  }
  document.querySelectorAll('.subtab').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('.subtab').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    for (const id of responseViewIds) $(id).classList.add('hidden');
    const viewId = {pretty:'rv-body', raw:'rv-raw', headers:'rv-headers', timeline:'rv-timeline', request:'rv-request', diff:'rv-diff'}[b.dataset.rv];
    if (viewId && $(viewId)) $(viewId).classList.remove('hidden');
    hidePickMenu();
    refreshResponseFind({ resetIndex: true, scroll: true });
  }));

  // ---------- response find ----------
  const RESPONSE_FIND_MATCH_CAP = ${RESPONSE_FIND_MATCH_CAP};
  const RESPONSE_FIND_ALL_MAX = ${RESPONSE_FIND_ALL_MAX};
  const RESPONSE_FIND_WINDOW = ${RESPONSE_FIND_WINDOW};
  const nearestMatchIndex = ${nearestMatchIndex.toString()};
  const highlightWindow = ${highlightWindow.toString()};
  const findLiteralMatches = ${findLiteralMatches.toString()};
  let findQuery = '';
  let findAppliedQuery = '';
  let findCase = false;
  let findAppliedCase = false;
  let findMatches = [];
  let findCapped = false;
  let findIndex = 0;
  let findNodes = [];
  let findTextLength = 0;
  let findRoot = null;
  let findScrolling = false;
  let findScrollGen = 0;
  let findTimer = 0;
  let findGen = 0;
  let findScrollTimer = 0;
  function cssFindSupported() {
    return typeof Highlight === 'function' && typeof CSS !== 'undefined' && CSS.highlights && typeof CSS.highlights.set === 'function';
  }
  function clearMarks(root) {
    if (!root || !root.querySelectorAll) return;
    const marks = root.querySelectorAll('mark.find-hit');
    for (let i = marks.length - 1; i >= 0; i--) {
      const mark = marks[i];
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
    }
  }
  function clearFindDecorations() {
    if (typeof CSS !== 'undefined' && CSS.highlights && typeof CSS.highlights.delete === 'function') {
      CSS.highlights.delete('puffin-find');
      CSS.highlights.delete('puffin-find-current');
    }
    for (let i = 0; i < responseViewIds.length; i++) clearMarks($(responseViewIds[i]));
  }
  function collectTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let offset = 0;
    let node = walker.nextNode();
    while (node) {
      const value = node.nodeValue || '';
      if (value.length) {
        nodes.push({ node: node, start: offset, end: offset + value.length });
        offset += value.length;
      }
      node = walker.nextNode();
    }
    return { nodes: nodes, length: offset };
  }
  function nodeAt(nodes, offset, isEnd) {
    let lo = 0;
    let hi = nodes.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const item = nodes[mid];
      if (!isEnd) {
        if (offset < item.start) hi = mid - 1;
        else if (offset >= item.end) lo = mid + 1;
        else return item;
      } else if (offset <= item.start) hi = mid - 1;
      else if (offset > item.end) lo = mid + 1;
      else return item;
    }
    return null;
  }
  function rangeForMatch(nodes, start, end) {
    if (!nodes.length || end <= start) return null;
    const a = nodeAt(nodes, start, false);
    const b = nodeAt(nodes, end, true);
    if (!a || !b) return null;
    const range = document.createRange();
    try {
      range.setStart(a.node, start - a.start);
      range.setEnd(b.node, end - b.start);
    } catch (err) {
      return null;
    }
    return range;
  }
  function setFindHighlight(name, ranges) {
    if (!cssFindSupported()) return;
    if (!ranges.length) {
      CSS.highlights.delete(name);
      return;
    }
    const highlight = new Highlight();
    for (let i = 0; i < ranges.length; i++) highlight.add(ranges[i]);
    CSS.highlights.set(name, highlight);
  }
  function anchorFromScroll(pre) {
    const span = pre.scrollHeight - pre.clientHeight;
    if (span <= 0 || !findTextLength) return 0;
    const ratio = pre.scrollTop / span;
    if (ratio <= 0) return 0;
    if (ratio >= 1) return findTextLength;
    return Math.floor(ratio * findTextLength);
  }
  function scrollMatchIntoView(range, pre) {
    if (!range || !pre || pre.classList.contains('hidden')) return;
    const rects = range.getClientRects();
    const rect = rects.length ? rects[0] : range.getBoundingClientRect();
    if (!rect || (!rect.height && !rect.width)) return;
    const box = pre.getBoundingClientRect();
    const pad = 20;
    if (rect.top >= box.top + pad && rect.bottom <= box.bottom - pad) return;
    const delta = rect.top - box.top - Math.max(pad, pre.clientHeight / 3);
    findScrolling = true;
    pre.scrollTop += delta;
    findScrolling = false;
  }
  function scrollElementIntoView(el, pre) {
    if (!el || !pre || pre.classList.contains('hidden')) return;
    const rect = el.getBoundingClientRect();
    const box = pre.getBoundingClientRect();
    const pad = 20;
    if (rect.top >= box.top + pad && rect.bottom <= box.bottom - pad) return;
    const delta = rect.top - box.top - Math.max(pad, pre.clientHeight / 3);
    findScrolling = true;
    pre.scrollTop += delta;
    findScrolling = false;
  }
  function scheduleScroll(range, el, pre) {
    const gen = ++findScrollGen;
    requestAnimationFrame(function () {
      if (gen !== findScrollGen) return;
      if (range) scrollMatchIntoView(range, pre);
      else scrollElementIntoView(el, pre);
    });
  }
  function wrapTextSlice(node, localStart, localEnd, className) {
    if (!node || !node.parentNode) return null;
    const text = node.nodeValue || '';
    const mark = document.createElement('mark');
    mark.className = className;
    mark.textContent = text.slice(localStart, localEnd);
    const frag = document.createDocumentFragment();
    if (localStart > 0) frag.appendChild(document.createTextNode(text.slice(0, localStart)));
    frag.appendChild(mark);
    if (localEnd < text.length) frag.appendChild(document.createTextNode(text.slice(localEnd)));
    node.parentNode.replaceChild(frag, node);
    return mark;
  }
  function wrapMatch(nodes, start, end, className) {
    const slices = [];
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i];
      if (item.end <= start) continue;
      if (item.start >= end) break;
      const localStart = Math.max(0, start - item.start);
      const localEnd = Math.min((item.node.nodeValue || '').length, end - item.start);
      if (localEnd > localStart) slices.push({ node: item.node, localStart: localStart, localEnd: localEnd });
    }
    let firstMark = null;
    for (let i = slices.length - 1; i >= 0; i--) {
      const mark = wrapTextSlice(slices[i].node, slices[i].localStart, slices[i].localEnd, className);
      if (mark) firstMark = mark;
    }
    return firstMark;
  }
  function updateFindChrome() {
    const count = $('resp-find-count');
    const prev = $('resp-find-prev');
    const next = $('resp-find-next');
    const input = $('resp-find-input');
    if (!count || !prev || !next) return;
    if (!findQuery) {
      count.textContent = '';
      count.classList.remove('none');
      count.removeAttribute('title');
      if (input) input.classList.remove('none');
      prev.disabled = true;
      next.disabled = true;
      return;
    }
    if (!findMatches.length) {
      count.textContent = 'No results';
      count.classList.add('none');
      count.removeAttribute('title');
      if (input) input.classList.add('none');
      prev.disabled = true;
      next.disabled = true;
      return;
    }
    count.classList.remove('none');
    if (input) input.classList.remove('none');
    const totalLabel = findCapped ? String(findMatches.length) + '+' : String(findMatches.length);
    count.textContent = (findIndex + 1) + ' of ' + totalLabel;
    if (findCapped) count.title = 'Showing the first ' + findMatches.length + ' matches';
    else count.removeAttribute('title');
    prev.disabled = false;
    next.disabled = false;
  }
  function paintResponseFind(scrollCurrent) {
    const pre = findRoot;
    if (!pre || !findQuery || !findMatches.length) {
      clearFindDecorations();
      return;
    }
    const current = findMatches[findIndex];
    const anchor = scrollCurrent && current ? current.start : anchorFromScroll(pre);
    const windowed = highlightWindow(findMatches, findIndex, anchor, RESPONSE_FIND_ALL_MAX, RESPONSE_FIND_WINDOW);
    if (cssFindSupported()) {
      clearMarks(pre);
      const rest = [];
      let curRange = null;
      for (let i = 0; i < windowed.length; i++) {
        const m = windowed[i];
        const range = rangeForMatch(findNodes, m.start, m.end);
        if (!range) continue;
        if (current && m.start === current.start && m.end === current.end) curRange = range;
        else rest.push(range);
      }
      if (!curRange && current) curRange = rangeForMatch(findNodes, current.start, current.end);
      setFindHighlight('puffin-find', rest);
      setFindHighlight('puffin-find-current', curRange ? [curRange] : []);
      if (scrollCurrent && curRange) scheduleScroll(curRange, null, pre);
      return;
    }
    clearFindDecorations();
    const ordered = windowed.slice().sort(function (a, b) { return b.start - a.start; });
    let currentEl = null;
    for (let i = 0; i < ordered.length; i++) {
      const m = ordered[i];
      const indexed = collectTextNodes(pre);
      const cls = current && m.start === current.start && m.end === current.end ? 'find-hit current' : 'find-hit';
      const el = wrapMatch(indexed.nodes, m.start, m.end, cls);
      if (current && m.start === current.start && m.end === current.end) currentEl = el;
    }
    if (scrollCurrent && currentEl) scheduleScroll(null, currentEl, pre);
  }
  function runResponseFind(opts) {
    opts = opts || {};
    const input = $('resp-find-input');
    findQuery = input ? input.value : '';
    findAppliedQuery = findQuery;
    findAppliedCase = findCase;
    const area = $('resp-area');
    const pre = visibleResponseEl();
    if (!findQuery || !pre || !area || area.classList.contains('hidden')) {
      clearFindDecorations();
      findMatches = [];
      findCapped = false;
      findIndex = 0;
      findNodes = [];
      findTextLength = 0;
      findRoot = pre && findQuery ? pre : null;
      updateFindChrome();
      return;
    }
    clearFindDecorations();
    const indexed = collectTextNodes(pre);
    findNodes = indexed.nodes;
    findTextLength = indexed.length;
    findRoot = pre;
    const result = findLiteralMatches(pre.textContent || '', findQuery, findCase, RESPONSE_FIND_MATCH_CAP);
    findMatches = result.matches;
    findCapped = result.capped;
    if (opts.resetIndex || findIndex >= findMatches.length || findIndex < 0) findIndex = 0;
    updateFindChrome();
    paintResponseFind(!!opts.scroll);
  }
  function refreshResponseFind(opts) {
    clearTimeout(findTimer);
    findTimer = 0;
    findGen++;
    runResponseFind(opts || { resetIndex: true, scroll: false });
  }
  function scheduleResponseFind() {
    const gen = ++findGen;
    clearTimeout(findTimer);
    const value = $('resp-find-input').value;
    findTimer = setTimeout(function () {
      findTimer = 0;
      if (gen !== findGen) return;
      runResponseFind({ resetIndex: true, scroll: !!value && $('resp-find-input').value === value });
    }, value ? 160 : 0);
  }
  function stepResponseFind(delta) {
    const input = $('resp-find-input');
    if (!input) return;
    if (input.value !== findAppliedQuery || findCase !== findAppliedCase) {
      runResponseFind({ resetIndex: true, scroll: true });
      return;
    }
    if (!findMatches.length) return;
    findIndex = (findIndex + delta) % findMatches.length;
    if (findIndex < 0) findIndex += findMatches.length;
    updateFindChrome();
    paintResponseFind(true);
  }
  function onFindScroll(e) {
    if (findScrolling) return;
    if (!findQuery || findMatches.length <= RESPONSE_FIND_ALL_MAX) return;
    if (e.target !== findRoot) return;
    clearTimeout(findScrollTimer);
    findScrollTimer = setTimeout(function () { paintResponseFind(false); }, 90);
  }
  const findInput = $('resp-find-input');
  if (findInput) {
    const findKey = navigator.platform && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘F' : 'Ctrl+F';
    findInput.title = 'Find in response (' + findKey + ')';
    findInput.addEventListener('input', scheduleResponseFind);
    findInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (findInput.value) {
          findInput.value = '';
          refreshResponseFind({ resetIndex: true, scroll: false });
        }
        findInput.blur();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        stepResponseFind(e.shiftKey ? -1 : 1);
      }
    });
  }
  const findCaseBtn = $('resp-find-case');
  if (findCaseBtn) {
    findCaseBtn.addEventListener('click', function () {
      findCase = !findCase;
      findCaseBtn.setAttribute('aria-pressed', findCase ? 'true' : 'false');
      refreshResponseFind({ resetIndex: true, scroll: true });
    });
  }
  const findPrevBtn = $('resp-find-prev');
  const findNextBtn = $('resp-find-next');
  if (findPrevBtn) findPrevBtn.addEventListener('click', function () { stepResponseFind(-1); });
  if (findNextBtn) findNextBtn.addEventListener('click', function () { stepResponseFind(1); });
  for (let i = 0; i < responseViewIds.length; i++) {
    const view = $(responseViewIds[i]);
    if (view) view.addEventListener('scroll', onFindScroll, { passive: true });
  }
  document.addEventListener('keydown', function (e) {
    const key = e.key;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && (key === 'f' || key === 'F')) {
      const active = document.activeElement;
      if (isTextField(active) && active.id !== 'resp-find-input') return;
      const area = $('resp-area');
      if (!area || area.classList.contains('hidden') || !findInput) return;
      e.preventDefault();
      e.stopPropagation();
      findInput.focus();
      findInput.select();
      return;
    }
    if (key === 'F3' && !e.altKey && !mod) {
      const active = document.activeElement;
      if (isTextField(active) && active.id !== 'resp-find-input') return;
      const area = $('resp-area');
      if (!area || area.classList.contains('hidden') || !findInput || !findInput.value) return;
      e.preventDefault();
      e.stopPropagation();
      stepResponseFind(e.shiftKey ? -1 : 1);
    }
  }, true);
  updateFindChrome();

  // ---------- messages ----------
  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'request') {
      if (m.license) { currentLicense = m.license; syncAiButtons(); }
      loadRequest(m.request);
      if (m.envName !== undefined) $('env-label').textContent = m.envName ? 'env: ' + m.envName : '';
      if (m.layout) applyWorkspace(m.layout, m.splitPct);
      if (typeof m.runHistoryHtml === 'string') renderRunHistory(m.runHistoryHtml);
    } else if (m.type === 'license-changed') {
      if (m.license) { currentLicense = m.license; syncProtocolEditors(); syncAiButtons(); }
    } else if (m.type === 'ai-tests') {
      const cur = $('script-test').value;
      $('script-test').value = (cur && cur.trim() ? cur.replace(/\\s+$/, '') + '\\n\\n' : '') + (m.code || '');
      markDirty();
      // Jump to the Scripts tab so the user sees the inserted tests
      document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
      document.querySelectorAll('.pane').forEach(x => x.classList.remove('active'));
      document.querySelector('.tab[data-pane="scripts"]').classList.add('active');
      $('pane-scripts').classList.add('active');
    } else if (m.type === 'run-history') {
      renderRunHistory(m.html || '');
    } else if (m.type === 'response') {
      renderResponse(m.payload);
    } else if (m.type === 'status') {
      if (m.status === 'sending') showSending();
    } else if (m.type === 'token') {
      $('token-status').textContent = m.ok ? 'Token saved for this request' : ('Token error: ' + (m.error || 'failed'));
    } else if (m.type === 'snapshot') {
      if (currentRequest) {
        currentRequest.snapshot = m.snapshot;
        currentRequest.snapshotIgnore = m.snapshotIgnore || [];
        currentRequest.snapshotHeaders = m.snapshotHeaders || [];
      }
      fillSnapshot(currentRequest || {});
    } else if (m.type === 'examples') {
      if (currentRequest) currentRequest.examples = m.examples || [];
      fillExamples(m.examples || []);
    } else if (m.type === 'vars-resolved') {
      applyVarPreview(m.id, m.resolved);
    } else if (m.type === 'file-picked') {
      if (m.path && pendingFileTarget) { pendingFileTarget.value = m.path; pendingFileTarget = null; markDirty(); }
      else if (m.path) { $('binary-path').value = m.path; markDirty(); }
    } else if (m.type === 'env-changed') {
      $('env-label').textContent = m.name ? 'env: ' + m.name : '';
    } else if (m.type === 'workspace') {
      applyWorkspace(m.layout, m.splitPct);
    }
  });

  // ---------- workspace layout (response below or to the right) ----------
  const workspace = $('workspace');
  const reqPane = $('req-pane');
  const split = $('splitter');
  let layout = workspace.dataset.layout === 'right' ? 'right' : 'bottom';
  let splitPct = { bottom: 50, right: 50 };
  let dragging = false;

  function applyWorkspace(next, pcts) {
    if (next !== 'right' && next !== 'bottom') next = 'bottom';
    layout = next;
    if (pcts) {
      if (typeof pcts.bottom === 'number') splitPct.bottom = pcts.bottom;
      if (typeof pcts.right === 'number') splitPct.right = pcts.right;
    }
    workspace.dataset.layout = layout;
    split.setAttribute('aria-orientation', layout === 'right' ? 'vertical' : 'horizontal');
    reqPane.style.flex = '0 0 ' + splitPct[layout].toFixed(2) + '%';
    document.querySelectorAll('.layout-opt').forEach(function (b) {
      const on = b.dataset.layout === layout;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function pointerToPct(clientX, clientY) {
    const rect = workspace.getBoundingClientRect();
    if (layout === 'right') {
      const splitW = split.offsetWidth;
      const min = 180;
      const max = Math.max(min, rect.width - min - splitW);
      const x = Math.max(min, Math.min(max, clientX - rect.left));
      return (x / rect.width) * 100;
    }
    const splitH = split.offsetHeight;
    const min = 80;
    const max = Math.max(min, rect.height - min - splitH);
    const y = Math.max(min, Math.min(max, clientY - rect.top));
    return (y / rect.height) * 100;
  }
  function applySplit(clientX, clientY) {
    splitPct[layout] = pointerToPct(clientX, clientY);
    reqPane.style.flex = '0 0 ' + splitPct[layout].toFixed(2) + '%';
  }
  split.addEventListener('mousedown', function (e) {
    dragging = true;
    split.classList.add('dragging');
    document.body.style.cursor = layout === 'right' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  window.addEventListener('mousemove', function (e) {
    if (!dragging) return;
    applySplit(e.clientX, e.clientY);
  });
  window.addEventListener('mouseup', function () {
    if (!dragging) return;
    dragging = false;
    split.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    vscode.postMessage({ type: 'set-split', layout: layout, pct: splitPct[layout] });
  });
  split.addEventListener('dblclick', function () {
    splitPct[layout] = 50;
    reqPane.style.flex = '1 1 50%';
    vscode.postMessage({ type: 'set-split', layout: layout, pct: 50 });
  });
  document.querySelectorAll('.layout-opt').forEach(function (b) {
    b.addEventListener('click', function () {
      const next = b.dataset.layout === 'right' ? 'right' : 'bottom';
      if (next === layout) return;
      applyWorkspace(next, splitPct);
      vscode.postMessage({ type: 'set-layout', layout: next });
    });
  });
  applyWorkspace(layout, splitPct);

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

function currentLayout(): ResponseLayout {
  return parseLayout(vscode.workspace.getConfiguration('puffin').get<string>('responseLayout'));
}

function parseLayout(v: unknown): ResponseLayout {
  return v === 'right' ? 'right' : 'bottom';
}

function splitPctKey(layout: ResponseLayout): string {
  return layout === 'right' ? 'puffin.splitPct.right' : 'puffin.splitPct.bottom';
}

function clampSplitPct(n: unknown): number {
  const x = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(x)) return 50;
  return Math.max(18, Math.min(82, x));
}

/** Merge untrusted webview JSON into a well-formed TLRequest. */
function normalizeWs(input: any, base: any): any {
  if (!input && !base) return undefined;
  const strArr = (v: any): string[] | undefined =>
    Array.isArray(v) ? v.filter(x => typeof x === 'string').map(String) : undefined;
  const num = (v: any): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    subprotocols: strArr(input?.subprotocols) ?? base?.subprotocols,
    messages: strArr(input?.messages) ?? base?.messages,
    closeAfterMs: num(input?.closeAfterMs) ?? base?.closeAfterMs,
    maxMessages: num(input?.maxMessages) ?? base?.maxMessages
  };
}

function normalizeSse(input: any, base: any): any {
  if (!input && !base) return undefined;
  const num = (v: any): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    eventTypes: Array.isArray(input?.eventTypes)
      ? input.eventTypes.filter((x: any) => typeof x === 'string').map(String)
      : base?.eventTypes,
    readDurationMs: num(input?.readDurationMs) ?? base?.readDurationMs,
    maxEvents: num(input?.maxEvents) ?? base?.maxEvents,
    lastEventId: typeof input?.lastEventId === 'string' ? input.lastEventId : base?.lastEventId
  };
}

function normalizeGrpc(input: any, base: any): any {
  if (!input && !base) return undefined;
  return {
    protoPath: typeof input?.protoPath === 'string' ? input.protoPath : (base?.protoPath ?? ''),
    service: typeof input?.service === 'string' ? input.service : (base?.service ?? ''),
    method: typeof input?.method === 'string' ? input.method : (base?.method ?? ''),
    messageJson: typeof input?.messageJson === 'string' ? input.messageJson : base?.messageJson,
    metadata: Array.isArray(input?.metadata)
      ? input.metadata.filter((r: any) => r && typeof r.key === 'string')
        .map((r: any) => ({ key: r.key, value: String(r.value ?? ''), enabled: r.enabled !== false }))
      : base?.metadata,
    tls: typeof input?.tls === 'boolean' ? input.tls : base?.tls
  };
}

function ignoreOrUndefined(input: unknown): string[] | undefined {
  const ignore = normalizeIgnoreList(input);
  return ignore.length ? ignore : undefined;
}

function normalizeRequest(input: any, base: TLRequest): TLRequest {
  const method = HTTP_METHODS.includes(input?.method) ? input.method as HttpMethod : base.method;
  const protocol = ['http', 'websocket', 'sse', 'grpc'].includes(input?.protocol) ? input.protocol : base.protocol;
  const authIn = input?.auth || {};
  let auth: AuthConfig = { type: authIn.type || 'none' };
  if (auth.type === 'basic') auth.basic = { username: String(authIn.basic?.username ?? ''), password: String(authIn.basic?.password ?? '') };
  else if (auth.type === 'bearer') auth.bearer = { token: String(authIn.bearer?.token ?? '') };
  else if (auth.type === 'hawk') auth.hawk = {
    authId: String(authIn.hawk?.authId ?? ''),
    authKey: String(authIn.hawk?.authKey ?? ''),
    algorithm: authIn.hawk?.algorithm === 'sha1' ? 'sha1' : 'sha256',
    ...(authIn.hawk?.user ? { user: String(authIn.hawk.user) } : {})
  };
  else if (auth.type === 'digest') auth.digest = { username: String(authIn.digest?.username ?? ''), password: String(authIn.digest?.password ?? '') };
  else if (auth.type === 'ntlm') auth.ntlm = {
    username: String(authIn.ntlm?.username ?? ''), password: String(authIn.ntlm?.password ?? ''),
    domain: String(authIn.ntlm?.domain ?? ''), workstation: String(authIn.ntlm?.workstation ?? '')
  };
  else if (auth.type === 'inherit') auth = { type: 'inherit' };
  else if (auth.type === 'awssigv4') auth.awssigv4 = {
    accessKeyId: String(authIn.awssigv4?.accessKeyId ?? ''),
    secretAccessKey: String(authIn.awssigv4?.secretAccessKey ?? ''),
    sessionToken: authIn.awssigv4?.sessionToken ? String(authIn.awssigv4.sessionToken) : undefined,
    region: String(authIn.awssigv4?.region ?? ''),
    service: String(authIn.awssigv4?.service ?? '')
  };
  else if (auth.type === 'oauth2') auth.oauth2 = {
    grantType: ['authorization_code', 'client_credentials', 'password'].includes(authIn.oauth2?.grantType)
      ? authIn.oauth2.grantType : 'authorization_code',
    accessTokenUrl: String(authIn.oauth2?.accessTokenUrl ?? ''),
    refreshTokenUrl: authIn.oauth2?.refreshTokenUrl ? String(authIn.oauth2.refreshTokenUrl) : undefined,
    authorizationUrl: authIn.oauth2?.authorizationUrl ? String(authIn.oauth2.authorizationUrl) : undefined,
    clientId: String(authIn.oauth2?.clientId ?? ''),
    clientSecret: String(authIn.oauth2?.clientSecret ?? ''),
    scope: String(authIn.oauth2?.scope ?? ''),
    audience: authIn.oauth2?.audience ? String(authIn.oauth2.audience) : undefined,
    username: String(authIn.oauth2?.username ?? ''),
    password: String(authIn.oauth2?.password ?? ''),
    redirect: authIn.oauth2?.redirect === 'vscode' ? 'vscode' : undefined
  };

  const bm: BodyMode = ['none', 'json', 'text', 'xml', 'form', 'binary', 'graphql', 'multipart'].includes(input?.body?.mode)
    ? input.body.mode : 'none';
  const body = {
    mode: bm,
    text: typeof input?.body?.text === 'string' ? input.body.text : undefined,
    form: Array.isArray(input?.body?.form)
      ? input.body.form.filter((r: any) => r && typeof r.key === 'string')
        .map((r: any) => ({ key: r.key, value: String(r.value ?? ''), enabled: r.enabled !== false }))
      : undefined,
    multipart: Array.isArray(input?.body?.multipart)
      ? input.body.multipart.filter((r: any) => r && typeof r.key === 'string')
        .map((r: any) => ({
          key: r.key,
          value: r.value != null ? String(r.value) : undefined,
          filePath: r.filePath ? String(r.filePath) : undefined,
          contentType: r.contentType ? String(r.contentType) : undefined,
          enabled: r.enabled !== false
        }))
      : undefined,
    binaryPath: typeof input?.body?.binaryPath === 'string' ? input.body.binaryPath : undefined
  };

  const cleanKv = (arr: any): any[] | undefined =>
    Array.isArray(arr)
      ? arr.filter((r: any) => r && typeof r.key === 'string')
        .map((r: any) => ({ key: r.key, value: String(r.value ?? ''), enabled: r.enabled !== false }))
      : undefined;

  const scriptsIn = input?.scripts || {};
  const cleanScript = (s: any) => ({ code: String(s?.code ?? '') });

  return {
    ...base,
    method,
    protocol: protocol === 'http' ? undefined : protocol,
    ws: normalizeWs(input?.ws, base.ws),
    sse: normalizeSse(input?.sse, base.sse),
    grpc: normalizeGrpc(input?.grpc, base.grpc),
    url: String(input?.url ?? base.url),
    headers: cleanKv(input?.headers) || [],
    queryParams: cleanKv(input?.queryParams),
    body,
    auth,
    assertions: Array.isArray(input?.assertions) ? input.assertions.filter((row: any) => row && (row.status || row.pointer)) : base.assertions,
    extracts: Array.isArray(input?.extracts) ? normalizeExtracts(input.extracts) : base.extracts,
    examples: Array.isArray(input?.examples) ? input.examples : base.examples,
    snapshot: input && Object.prototype.hasOwnProperty.call(input, 'snapshot') ? sanitizeSnapshot(input.snapshot) : base.snapshot,
    snapshotIgnore: Array.isArray(input?.snapshotIgnore) ? ignoreOrUndefined(input.snapshotIgnore) : base.snapshotIgnore,
    snapshotHeaders: Array.isArray(input?.snapshotHeaders) ? normalizeHeaderNames(input.snapshotHeaders) : base.snapshotHeaders,
    insecure: typeof input?.insecure === 'boolean' ? input.insecure : base.insecure,
    scripts: {
      preRequest: Array.isArray(scriptsIn.preRequest) && scriptsIn.preRequest.length ? scriptsIn.preRequest.map(cleanScript) : [],
      test: Array.isArray(scriptsIn.test) && scriptsIn.test.length ? scriptsIn.test.map(cleanScript) : []
    },
    updatedAt: now()
  };
}
