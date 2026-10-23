import * as vscode from 'vscode';
import { Store } from './store';
import { isFolder, Node, genId } from './models';
import { timeAgo } from './trees';
import { LicenseState } from './license';
import { UI_CSS } from './uiTheme';
import { RUN_HISTORY_CSS } from './runHistoryView';

export type SidebarTab = 'activity' | 'collections' | 'env';

type SidebarNode =
  | { kind: 'folder'; id: string; name: string; children: SidebarNode[] }
  | { kind: 'request'; id: string; name: string; method: string; url: string; protocol?: string; badges?: string };

interface SidebarSnapshot {
  tab: SidebarTab;
  license: { tier: LicenseState['tier']; daysLeft?: number; email?: string };
  collections: { id: string; name: string; children: SidebarNode[] }[];
  environments: { id: string; name: string; active: boolean; varCount: number }[];
  history: {
    id: string;
    requestId?: string;
    name: string;
    method: string;
    protocol?: string;
    url: string;
    status: number;
    ok: boolean;
    timeAgo: string;
  }[];
}

type MoveDestKind = 'collection' | 'folder' | 'request';

type FromWebview =
  | { type: 'ready' }
  | { type: 'tab'; tab: SidebarTab }
  | { type: 'command'; command: string; arg?: string }
  | { type: 'move'; id: string; destId: string; destKind: MoveDestKind }
  | { type: 'reorder-collections'; id: string; beforeId: string | null };

function isMoveDestKind(v: unknown): v is MoveDestKind {
  return v === 'collection' || v === 'folder' || v === 'request';
}

function isSidebarTab(v: unknown): v is SidebarTab {
  return v === 'activity' || v === 'collections' || v === 'env';
}

function parseFromWebview(m: unknown): FromWebview | undefined {
  if (typeof m !== 'object' || m === null) return undefined;
  if (!('type' in m)) return undefined;
  const rec = m as Record<string, unknown>;
  if (rec.type === 'ready') return { type: 'ready' };
  if (rec.type === 'tab' && isSidebarTab(rec.tab)) return { type: 'tab', tab: rec.tab };
  if (rec.type === 'command' && typeof rec.command === 'string') {
    const arg = rec.arg;
    if (arg === undefined) return { type: 'command', command: rec.command };
    if (typeof arg === 'string') return { type: 'command', command: rec.command, arg };
    return undefined;
  }
  if (rec.type === 'move' && typeof rec.id === 'string' && typeof rec.destId === 'string' && isMoveDestKind(rec.destKind)) {
    return { type: 'move', id: rec.id, destId: rec.destId, destKind: rec.destKind };
  }
  if (rec.type === 'reorder-collections' && typeof rec.id === 'string' && (rec.beforeId === null || typeof rec.beforeId === 'string')) {
    return { type: 'reorder-collections', id: rec.id, beforeId: rec.beforeId };
  }
  return undefined;
}

function toSidebarNode(n: Node, badges: Record<string, string>): SidebarNode {
  if (isFolder(n)) {
    return { kind: 'folder', id: n.id, name: n.name, children: n.children.map(child => toSidebarNode(child, badges)) };
  }
  return {
    kind: 'request', id: n.id, name: n.name, method: n.method, url: n.url,
    protocol: n.protocol || 'http', badges: badges[n.id] || ''
  };
}

export class SidebarViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'puffin.sidebar';

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private pending: unknown[] = [];

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly store: Store,
    private readonly getLicense?: () => LicenseState,
    private readonly runHealthBadges: () => Record<string, string> = () => ({})
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(): void {
    void this.post({ type: 'snapshot', payload: this.snapshot() });
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.ready = false;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.renderHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (raw: unknown) => {
      const m = parseFromWebview(raw);
      if (!m) return;
      switch (m.type) {
        case 'ready':
          this.ready = true;
          this.refresh();
          for (const p of this.pending.splice(0)) {
            await webviewView.webview.postMessage(p);
          }
          break;
        case 'tab':
          await this.ctx.workspaceState.update('puffin.sidebarTab', m.tab);
          break;
        case 'command':
          await vscode.commands.executeCommand(m.command, m.arg);
          break;
        case 'move': {
          if (m.id === m.destId) break;
          const dest = this.resolveMoveDest(m.destKind, m.destId);
          if (!dest) break;
          await this.store.moveNode(m.id, dest.colId, dest.parentId, dest.atIndex);
          break;
        }
        case 'reorder-collections':
          await this.store.reorderCollection(m.id, m.beforeId);
          break;
        default: {
          const _exhaustive: never = m;
          void _exhaustive;
        }
      }
    });
  }

  private resolveMoveDest(
    destKind: MoveDestKind,
    destId: string
  ): { colId: string; parentId: string | null; atIndex?: number } | undefined {
    if (destKind === 'collection') {
      const col = this.store.findCollection(destId);
      return col ? { colId: col.id, parentId: null } : undefined;
    }
    if (destKind === 'folder') {
      const found = this.store.findFolder(destId);
      if (!found) return undefined;
      const parentId = found.folder.id === found.col.root.id ? null : found.folder.id;
      return { colId: found.col.id, parentId };
    }
    const loc = this.store.locate(destId);
    if (!loc) return undefined;
    const parentId = loc.parent.id === loc.col.root.id ? null : loc.parent.id;
    return { colId: loc.col.id, parentId, atIndex: loc.index };
  }

  private snapshot(): SidebarSnapshot {
    const saved = this.ctx.workspaceState.get<unknown>('puffin.sidebarTab');
    const tab: SidebarTab = isSidebarTab(saved) ? saved : 'collections';
    const lic: LicenseState = this.getLicense?.() || { tier: 'free', cachedAt: 0, lastCheck: 0 };
    const badges = this.runHealthBadges();
    return {
      tab,
      license: { tier: lic.tier, daysLeft: lic.daysLeft, email: lic.email },
      collections: this.store.collections.map(c => ({
        id: c.id,
        name: c.name,
        children: c.root.children.map(node => toSidebarNode(node, badges))
      })),
      environments: this.store.environments.map(e => ({
        id: e.id,
        name: e.name,
        active: e.id === this.store.activeEnvironmentId,
        varCount: e.variables.filter(v => v.enabled !== false).length
      })),
      history: this.store.history.slice(0, 200).map(h => ({
        id: h.id,
        requestId: h.requestId,
        name: h.requestName,
        method: h.method,
        protocol: (h as any).protocol || 'http',
        url: h.url,
        status: h.status,
        ok: h.ok,
        timeAgo: timeAgo(h.at)
      }))
    };
  }

  private async post(message: unknown): Promise<void> {
    if (!this.view) return;
    if (!this.ready) {
      this.pending.push(message);
      return;
    }
    try {
      await this.view.webview.postMessage(message);
    } catch {
      /* view disposed */
    }
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = genId();
    const csp = webview.cspSource ?? "'self'";
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${UI_CSS}
${RUN_HISTORY_CSS}
  :root { --tl-bg: var(--vscode-sideBar-background); --tl-fg: var(--vscode-foreground, var(--vscode-editor-foreground)); }
  html, body { height: 100%; overflow: hidden; }
  body { display: flex; flex-direction: column; }
  .split { display: flex; gap: 6px; margin: 12px 12px 8px; }
  .split .main { flex: 1; height: 32px; font-size: 13px; }
  .split .more {
    width: 32px; height: 32px; padding: 0; flex-shrink: 0;
    background: var(--tl-fill); color: inherit; font-size: 12px; font-weight: 500;
  }
  .split .more:hover { background: var(--tl-fill-2); }
  .tabs {
    display: flex; gap: 2px; margin: 2px 12px 0; padding: 3px;
    background: var(--tl-fill); border-radius: var(--tl-pill);
  }
  .tab {
    flex: 1; border-radius: var(--tl-pill); padding: 6px 4px;
    font-size: 12px; opacity: .5; letter-spacing: -0.01em;
  }
  .tab:hover { opacity: .85; background: transparent; }
  .tab.active {
    opacity: 1; font-weight: 600;
    background: var(--vscode-input-background, var(--tl-bg));
    box-shadow: 0 1px 2px rgba(0,0,0,.14);
  }
  .tab.active:hover { opacity: 1; background: var(--vscode-input-background, var(--tl-bg)); }
  .filter-row { display: flex; gap: 4px; padding: 10px 12px 6px; align-items: center; position: relative; z-index: 2; }
  .filter-row input {
    flex: 1; background: var(--tl-fill); color: inherit;
    border: none; border-radius: var(--tl-pill); padding: 7px 12px;
    font-size: 12px; box-shadow: none;
  }
  .filter-row input:focus {
    outline: none; background: var(--vscode-input-background);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent);
  }
  .filter-menu { width: 28px; height: 28px; padding: 0; opacity: .55; font-size: 14px; border-radius: var(--tl-pill); }
  .filter-menu:hover { opacity: 1; }
  #list { flex: 1; overflow: auto; padding: 2px 6px 16px; }
  .empty { opacity: .45; padding: 28px 16px; font-size: 12.5px; line-height: 1.5; letter-spacing: -0.01em; text-align: center; }
  .row {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 10px; cursor: pointer; min-height: 28px; user-select: none;
    margin: 1px 2px; border-radius: var(--tl-radius-sm);
    transition: background var(--tl-ease);
  }
  .row:hover { background: var(--vscode-list-hoverBackground, var(--tl-fill)); }
  .row.active-env { background: var(--vscode-list-inactiveSelectionBackground, var(--tl-fill-2)); }
  .col-icon { width: 16px; height: 16px; flex-shrink: 0; opacity: .72; display: block; }
  .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { opacity: .42; font-size: 11px; flex-shrink: 0; letter-spacing: -0.01em; }
  .method {
    font-size: 10px; font-weight: 700; width: 42px; flex-shrink: 0; letter-spacing: .04em;
  }
  .method.GET, .method.HEAD, .method.OPTIONS, .method.TRACE { color: var(--vscode-puffin-get, #6bd98a); }
  .method.POST { color: var(--vscode-puffin-post, #f5c26b); }
  .method.PUT, .method.PATCH { color: var(--vscode-puffin-put, #6bb3f5); }
  .method.DELETE { color: var(--vscode-puffin-delete, #f56b6b); }
  .method.proto { color: var(--vscode-symbolIcon-variableForeground, #9c7bff); }
  .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; border: 1.5px solid currentColor; opacity: .4; }
  .dot.on { background: var(--vscode-button-background); border-color: var(--vscode-button-background); opacity: 1; }
  .play { opacity: 0; width: 22px; height: 22px; padding: 0; font-size: 11px; border-radius: var(--tl-pill); }
  .row:hover .play { opacity: .8; }
  .row[data-kind="request"], .row[data-kind="collection"] { cursor: grab; }
  .row.dragging { opacity: .4; }
  .row.drop-over { background: var(--vscode-list-dropBackground, var(--tl-fill-2)); box-shadow: inset 0 0 0 1px var(--vscode-focusBorder); }
  .row.drop-before { box-shadow: inset 0 2px 0 0 var(--vscode-focusBorder); }
  .row.drop-after { box-shadow: inset 0 -2px 0 0 var(--vscode-focusBorder); }
  .ctx, .drop {
    position: fixed; z-index: 10000; min-width: 188px; padding: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--tl-border);
    border-radius: var(--tl-radius);
    box-shadow: 0 16px 48px rgba(0,0,0,.28);
  }
  .drop { max-width: calc(100vw - 8px); }
  .ctx button, .drop button {
    display: block; width: 100%; text-align: left; background: none;
    color: inherit; padding: 7px 12px; font-size: 12.5px; font-weight: 500;
    border-radius: var(--tl-radius-sm); letter-spacing: -0.01em;
  }
  .ctx button:hover, .drop button:hover {
    background: var(--vscode-menu-selectionBackground, var(--tl-fill));
  }
  .ctx .sep, .drop .sep { height: 1px; background: var(--tl-border); margin: 5px 6px; opacity: .7; }
  .license-row { display: flex; padding: 0 14px 6px; align-items: center; }
  .license-badge {
    font-size: 10px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase;
    padding: 3px 9px; opacity: .55;
  }
  .license-badge:hover { opacity: .9; background: var(--tl-fill); }
  .license-badge.pro { opacity: 1; color: var(--vscode-button-background); }
  .license-badge.trial { opacity: 1; color: var(--vscode-puffin-post, #f5c26b); }
</style>
</head>
<body>
  <div class="split">
    <button class="main" id="newReq" title="New Request">New Request</button>
    <button class="more" id="newMore" title="More" aria-label="More">···</button>
  </div>
  <div class="license-row"><button class="license-badge" id="licenseBadge" title="License status">Free</button></div>
  <nav class="tabs">
    <button class="tab" data-tab="activity">Activity</button>
    <button class="tab" data-tab="collections">Collections</button>
    <button class="tab" data-tab="env">Env</button>
  </nav>
  <div class="filter-row">
    <input id="filter" type="text" spellcheck="false" placeholder="Search">
    <button class="filter-menu" id="extra" title="More actions">☰</button>
  </div>
  <div id="list"></div>
  <div id="ctx" class="ctx hidden"></div>
  <div id="drop" class="drop hidden"></div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
  const shortcut = isMac ? '⇧⌘R' : 'Ctrl+Shift+R';
  document.getElementById('newReq').title = 'New Request (' + shortcut + ')';

  let state = { tab: 'collections', tabReady: false, filter: '', expanded: {}, snapshot: null };
  let skipClick = false;
  const saved = vscode.getState();
  if (saved && typeof saved === 'object') {
    if (saved.filter) state.filter = saved.filter;
    if (saved.expanded) state.expanded = saved.expanded;
  }

  function persist() {
    vscode.setState({ filter: state.filter, expanded: state.expanded });
  }
  function post(msg) { vscode.postMessage(msg); }
  function cmd(command, arg) { post({ type: 'command', command: command, arg: arg }); }
  function esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function matches(hay, q) {
    if (!q) return true;
    return hay.toLowerCase().indexOf(q) !== -1;
  }
  function hideMenus() {
    document.getElementById('ctx').classList.add('hidden');
    document.getElementById('drop').classList.add('hidden');
  }

  function renderLicense(lic) {
    const el = document.getElementById('licenseBadge');
    if (!el) return;
    const tier = (lic && lic.tier) || 'free';
    el.classList.toggle('pro', tier === 'pro');
    el.classList.toggle('trial', tier === 'trial');
    if (tier === 'pro') {
      el.textContent = 'PRO';
      el.title = lic.email ? 'Pro active (' + lic.email + ')' : 'Pro active';
    } else if (tier === 'trial') {
      el.textContent = 'Trial ' + (lic.daysLeft != null ? lic.daysLeft + 'd' : '');
      el.title = 'Trial active — click to activate Pro';
    } else {
      el.textContent = 'Free';
      el.title = 'Free plan — click to activate Pro';
    }
  }

  const TABS = ['activity', 'collections', 'env'];
  const PLACEHOLDERS = {
    activity: 'Search',
    collections: 'Search',
    env: 'Search'
  };

  function setTab(tab) {
    state.tab = tab;
    TABS.forEach(function (t) {
      const el = document.querySelector('.tab[data-tab="' + t + '"]');
      if (el) el.classList.toggle('active', t === tab);
    });
    document.getElementById('filter').placeholder = PLACEHOLDERS[tab];
    post({ type: 'tab', tab: tab });
    render();
  }

  function filterNode(n, q) {
    if (n.kind === 'request') return matches(n.name + ' ' + n.method + ' ' + n.url, q);
    const kids = n.children.filter(function (c) { return filterNode(c, q); });
    if (matches(n.name, q) || kids.length) {
      return true;
    }
    return false;
  }
  function prune(n, q) {
    if (n.kind === 'request') return n;
    return {
      kind: 'folder', id: n.id, name: n.name,
      children: n.children.filter(function (c) { return filterNode(c, q); }).map(function (c) { return prune(c, q); })
    };
  }

  // Tabler Icons outline folder / folder-open (MIT). https://tabler.io/icons
  function folderSvg(open) {
    const attrs = 'class="col-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
    if (open) {
      return '<svg ' + attrs + '><path d="M5 19l2.757-7.351a1 1 0 0 1 .936-.649h12.307a1 1 0 0 1 .986 1.164l-.996 5.211a2 2 0 0 1-1.964 1.625h-14.026a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v2"/></svg>';
    }
    return '<svg ' + attrs + '><path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2"/></svg>';
  }

  function renderNode(n, depth) {
    if (n.kind === 'folder') {
      const open = q ? true : !!state.expanded[n.id];
      const pad = 8 + depth * 12;
      let html = '<div class="row" data-kind="folder" data-id="' + esc(n.id) + '" style="padding-left:' + pad + 'px">'
        + folderSvg(open)
        + '<span class="name">' + esc(n.name) + '</span></div>';
      if (open) {
        html += n.children.map(function (c) { return renderNode(c, depth + 1); }).join('');
      }
      return html;
    }
    const pad = 8 + depth * 12;
    const badge = (n.protocol && n.protocol !== 'http') ? protoChip(n.protocol) : '<span class="method ' + esc(n.method) + '">' + esc(n.method) + '</span>';
    return '<div class="row" data-kind="request" data-id="' + esc(n.id) + '" draggable="true" style="padding-left:' + pad + 'px">'
      + badge
      + '<span class="name" title="' + esc(n.url) + '">' + esc(n.name) + '</span>'
      + (n.badges || '')
      + '<button class="play" data-act="send" title="Send" draggable="false">▶</button></div>';
  }

  function protoChip(p) {
    const label = p === 'websocket' ? 'WS' : p === 'sse' ? 'SSE' : p === 'grpc' ? 'gRPC' : esc(p);
    return '<span class="method proto">' + label + '</span>';
  }

  function render() {
    const snap = state.snapshot;
    renderLicense(snap && snap.license);
    const list = document.getElementById('list');
    if (!snap) { list.innerHTML = ''; return; }
    const q = (state.filter || '').trim().toLowerCase();

    if (state.tab === 'activity') {
      const rows = snap.history.filter(function (h) {
        return matches(h.name + ' ' + h.method + ' ' + h.url + ' ' + h.status, q);
      });
      if (!rows.length) {
        list.innerHTML = '<div class="empty">' + (snap.history.length ? 'No matching activity.' : 'No activity yet. Send a request to see it here.') + '</div>';
        return;
      }
      list.innerHTML = rows.map(function (h) {
        const badge = (h.protocol && h.protocol !== 'http') ? protoChip(h.protocol) : '<span class="method ' + esc(h.method) + '">' + esc(h.method) + '</span>';
        return '<div class="row" data-kind="history" data-id="' + esc(h.id) + '">'
          + badge
          + '<span class="name" title="' + esc(h.url) + '">' + esc(h.name) + '</span>'
          + '<span class="meta">' + (h.status || 'ERR') + ' · ' + esc(h.timeAgo) + '</span>'
          + '<button class="play" data-act="replay" title="Send again">▶</button></div>';
      }).join('');
      return;
    }

    if (state.tab === 'env') {
      const rows = snap.environments.filter(function (e) { return matches(e.name, q); });
      if (!rows.length) {
        list.innerHTML = '<div class="empty">' + (snap.environments.length ? 'No matching environments.' : 'No environments yet. Use the ☰ menu to create one.') + '</div>';
        return;
      }
      list.innerHTML = rows.map(function (e) {
        return '<div class="row' + (e.active ? ' active-env' : '') + '" data-kind="env" data-id="' + esc(e.id) + '">'
          + '<span class="dot' + (e.active ? ' on' : '') + '"></span>'
          + '<span class="name">' + esc(e.name) + '</span>'
          + '<span class="meta">' + (e.active ? 'active' : e.varCount + ' vars') + '</span></div>';
      }).join('');
      return;
    }

    const cols = snap.collections.filter(function (c) {
      if (matches(c.name, q)) return true;
      return c.children.some(function (n) { return filterNode(n, q); });
    });
    if (!cols.length) {
      list.innerHTML = '<div class="empty">' + (snap.collections.length ? 'No matching collections.' : 'No collections yet. Click New Request to start.') + '</div>';
      return;
    }
    list.innerHTML = cols.map(function (c) {
      const open = q ? true : state.expanded[c.id] !== false;
      const kids = q ? c.children.filter(function (n) { return filterNode(n, q); }).map(function (n) { return prune(n, q); }) : c.children;
      let html = '<div class="row" data-kind="collection" data-id="' + esc(c.id) + '" draggable="true" title="Drag to reorder" style="padding-left:8px">'
        + folderSvg(open)
        + '<span class="name">' + esc(c.name) + '</span></div>';
      if (open) {
        html += kids.map(function (n) { return renderNode(n, 1); }).join('');
      }
      return html;
    }).join('');
  }

  function showCtx(x, y, kind, id) {
    const menus = {
      request: [
        { label: 'Open', command: 'puffin.openRequest' },
        { label: 'Send', command: 'puffin.sendRequest' },
        { label: 'Run Request', command: 'puffin.runRequest' },
        { sep: true },
        { label: 'Rename', command: 'puffin.renameRequest' },
        { label: 'Duplicate', command: 'puffin.duplicateRequest' },
        { label: 'Move…', command: 'puffin.moveRequest' },
        { label: 'Copy as cURL', command: 'puffin.copyRequestAsCurl' },
        { label: 'Generate Code', command: 'puffin.generateCode' },
        { sep: true },
        { label: 'Delete', command: 'puffin.deleteRequest' }
      ],
      folder: [
        { label: 'New Request', command: 'puffin.newRequest' },
        { label: 'New Folder', command: 'puffin.newFolder' },
        { label: 'Run Folder', command: 'puffin.runFolder' },
        { label: 'Edit Inheritance', command: 'puffin.editInheritance' },
        { label: 'Export .http', command: 'puffin.exportHttp' },
        { sep: true },
        { label: 'Rename', command: 'puffin.renameFolder' },
        { label: 'Delete', command: 'puffin.deleteFolder' }
      ],
      collection: [
        { label: 'New Request', command: 'puffin.newRequest' },
        { label: 'New Folder', command: 'puffin.newFolder' },
        { label: 'Run Collection', command: 'puffin.runCollection' },
        { label: 'Edit Inheritance', command: 'puffin.editInheritance' },
        { label: 'Export .http', command: 'puffin.exportHttp' },
        { sep: true },
        { label: 'Rename', command: 'puffin.renameCollection' },
        { label: 'Duplicate', command: 'puffin.duplicateCollection' },
        { label: 'Export Postman v2.1', command: 'puffin.exportCollection' },
        { label: 'Export OpenAPI (Pro)', command: 'puffin.exportOpenApi' },
        { label: 'Link OpenAPI Spec (Pro)', command: 'puffin.linkOpenApi' },
        { sep: true },
        { label: 'Delete', command: 'puffin.deleteCollection' }
      ],
      env: [
        { label: 'Set Active', command: 'puffin.setActiveEnvironment' },
        { label: 'Edit', command: 'puffin.editEnvironment' },
        { label: 'Duplicate', command: 'puffin.duplicateEnvironment' },
        { sep: true },
        { label: 'Delete', command: 'puffin.deleteEnvironment' }
      ],
      history: [
        { label: 'Open', command: 'puffin.openHistoryEntry' },
        { label: 'Send Again', command: 'puffin.replayHistory' },
        { sep: true },
        { label: 'Delete', command: 'puffin.deleteHistoryEntry' }
      ]
    };
    const items = menus[kind];
    if (!items) return;
    const ctx = document.getElementById('ctx');
    ctx.innerHTML = items.map(function (it) {
      if (it.sep) return '<div class="sep"></div>';
      return '<button data-command="' + it.command + '" data-arg="' + esc(id) + '">' + esc(it.label) + '</button>';
    }).join('');
    ctx.classList.remove('hidden');
    const w = ctx.offsetWidth, h = ctx.offsetHeight;
    ctx.style.left = Math.min(x, window.innerWidth - w - 4) + 'px';
    ctx.style.top = Math.min(y, window.innerHeight - h - 4) + 'px';
  }

  function showDrop(anchor, items) {
    const drop = document.getElementById('drop');
    drop.innerHTML = items.map(function (it) {
      if (it.sep) return '<div class="sep"></div>';
      return '<button data-command="' + it.command + '">' + esc(it.label) + '</button>';
    }).join('');
    drop.classList.remove('hidden');
    const r = anchor.getBoundingClientRect();
    const maxW = Math.max(80, window.innerWidth - 8);
    drop.style.minWidth = Math.min(Math.max(160, r.width), maxW) + 'px';
    const w = drop.offsetWidth;
    const h = drop.offsetHeight;
    let left = r.right - w;
    if (left < 4) left = 4;
    if (left + w > window.innerWidth - 4) left = Math.max(4, window.innerWidth - w - 4);
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 4) top = Math.max(4, r.top - h - 4);
    drop.style.left = left + 'px';
    drop.style.top = top + 'px';
  }

  document.getElementById('newReq').addEventListener('click', function () {
    hideMenus();
    cmd('puffin.newRequest');
  });
  document.getElementById('licenseBadge').addEventListener('click', function () {
    hideMenus();
    const tier = state.snapshot && state.snapshot.license && state.snapshot.license.tier;
    cmd(tier === 'pro' ? 'puffin.manageLicense' : 'puffin.activateLicense');
  });
  document.getElementById('newMore').addEventListener('click', function (e) {
    e.stopPropagation();
    const drop = document.getElementById('drop');
    if (!drop.classList.contains('hidden')) { hideMenus(); return; }
    hideMenus();
    showDrop(document.querySelector('.split'), [
      { label: 'New Request', command: 'puffin.newRequest' },
      { label: 'New Collection', command: 'puffin.newCollection' },
      { label: 'New Folder', command: 'puffin.newFolder' },
      { sep: true },
      { label: 'Import cURL', command: 'puffin.importCurl' },
      { label: 'Import OpenAPI (Pro)', command: 'puffin.importOpenApi' }
    ]);
  });
  document.getElementById('extra').addEventListener('click', function (e) {
    e.stopPropagation();
    hideMenus();
    const items = state.tab === 'activity'
      ? [
          { label: 'Clear History', command: 'puffin.clearHistory' },
          { label: 'Clear Run History', command: 'puffin.clearRunHistory' }
        ]
      : state.tab === 'env'
        ? [{ label: 'New Environment', command: 'puffin.newEnvironment' }]
        : [
          { label: 'New Collection', command: 'puffin.newCollection' },
          { label: 'Import cURL', command: 'puffin.importCurl' },
          { label: 'Import OpenAPI (Pro)', command: 'puffin.importOpenApi' }
        ];
    showDrop(e.currentTarget, items);
  });

  document.querySelectorAll('.tab').forEach(function (el) {
    el.addEventListener('click', function () { setTab(el.getAttribute('data-tab')); });
  });
  document.getElementById('filter').addEventListener('input', function (e) {
    state.filter = e.target.value;
    persist();
    render();
  });

  document.getElementById('list').addEventListener('click', function (e) {
    if (skipClick) { skipClick = false; return; }
    const play = e.target.closest('.play');
    const row = e.target.closest('.row');
    if (!row) return;
    const kind = row.getAttribute('data-kind');
    const id = row.getAttribute('data-id');
    if (play) {
      e.stopPropagation();
      if (play.getAttribute('data-act') === 'send') cmd('puffin.sendRequest', id);
      else cmd('puffin.replayHistory', id);
      return;
    }
    if (kind === 'request') cmd('puffin.openRequest', id);
    else if (kind === 'history') cmd('puffin.openHistoryEntry', id);
    else if (kind === 'env') cmd('puffin.setActiveEnvironment', id);
    else if (kind === 'collection' || kind === 'folder') {
      if (kind === 'collection') {
        state.expanded[id] = state.expanded[id] === false ? true : false;
      } else {
        state.expanded[id] = !state.expanded[id];
      }
      persist();
      render();
    }
  });
  document.getElementById('list').addEventListener('contextmenu', function (e) {
    const row = e.target.closest('.row');
    if (!row) return;
    e.preventDefault();
    hideMenus();
    showCtx(e.clientX, e.clientY, row.getAttribute('data-kind'), row.getAttribute('data-id'));
  });
  document.getElementById('list').addEventListener('dblclick', function (e) {
    const row = e.target.closest('.row');
    if (!row) return;
    if (row.getAttribute('data-kind') === 'env') cmd('puffin.editEnvironment', row.getAttribute('data-id'));
  });

  (function bindDrag() {
    const list = document.getElementById('list');
    let dragKind = null;
    let dragId = null;
    function clearDrop() {
      list.querySelectorAll('.drop-over, .drop-before, .drop-after').forEach(function (el) {
        el.classList.remove('drop-over', 'drop-before', 'drop-after');
      });
    }
    function prevCollection(row) {
      let el = row;
      while (el) {
        if (el.classList && el.classList.contains('row') && el.getAttribute('data-kind') === 'collection') return el;
        el = el.previousElementSibling;
      }
      return null;
    }
    function nextCollectionId(row) {
      let el = row.nextElementSibling;
      while (el) {
        if (el.classList && el.classList.contains('row') && el.getAttribute('data-kind') === 'collection') {
          return el.getAttribute('data-id');
        }
        el = el.nextElementSibling;
      }
      return null;
    }
    function placeOn(row, e) {
      const r = row.getBoundingClientRect();
      return (e.clientY < r.top + r.height / 2) ? 'before' : 'after';
    }
    function requestDropRow(e) {
      const row = e.target.closest('.row');
      if (!row) return null;
      const kind = row.getAttribute('data-kind');
      if (kind === 'collection' || kind === 'folder' || kind === 'request') return row;
      return null;
    }
    function collectionDrop(e) {
      const row = e.target.closest('.row');
      if (!row) return null;
      const kind = row.getAttribute('data-kind');
      if (kind === 'collection') {
        return { row: row, place: placeOn(row, e) };
      }
      if (kind === 'folder' || kind === 'request') {
        const col = prevCollection(row);
        return col ? { row: col, place: 'after' } : null;
      }
      return null;
    }
    list.addEventListener('dragstart', function (e) {
      const row = e.target.closest('.row');
      const kind = row && row.getAttribute('data-kind');
      if (!row || (kind !== 'request' && kind !== 'collection')) {
        e.preventDefault();
        return;
      }
      dragKind = kind;
      dragId = row.getAttribute('data-id');
      skipClick = true;
      e.dataTransfer.setData('text/plain', dragId);
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    list.addEventListener('dragend', function () {
      list.querySelectorAll('.dragging').forEach(function (el) { el.classList.remove('dragging'); });
      clearDrop();
      dragKind = null;
      dragId = null;
      setTimeout(function () { skipClick = false; }, 0);
    });
    list.addEventListener('dragover', function (e) {
      if (dragKind === 'collection') {
        const dest = collectionDrop(e);
        if (!dest) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        clearDrop();
        dest.row.classList.add(dest.place === 'before' ? 'drop-before' : 'drop-after');
        return;
      }
      const row = requestDropRow(e);
      if (!row) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    list.addEventListener('dragenter', function (e) {
      if (dragKind === 'collection') return;
      const row = requestDropRow(e);
      if (!row) return;
      e.preventDefault();
      clearDrop();
      row.classList.add('drop-over');
    });
    list.addEventListener('dragleave', function (e) {
      const row = e.target.closest('.row');
      if (row && !row.contains(e.relatedTarget)) {
        row.classList.remove('drop-over', 'drop-before', 'drop-after');
      }
    });
    list.addEventListener('drop', function (e) {
      e.preventDefault();
      const kind = dragKind;
      const id = dragId || e.dataTransfer.getData('text/plain');
      clearDrop();
      if (kind === 'collection') {
        const dest = collectionDrop(e);
        if (!dest || !id) return;
        const destId = dest.row.getAttribute('data-id');
        const beforeId = dest.place === 'before' ? destId : nextCollectionId(dest.row);
        if (id === destId && dest.place === 'before') return;
        if (id === beforeId) return;
        post({ type: 'reorder-collections', id: id, beforeId: beforeId });
        return;
      }
      const row = requestDropRow(e);
      if (!row || !id) return;
      const destId = row.getAttribute('data-id');
      const destKind = row.getAttribute('data-kind');
      if (!destId || id === destId) return;
      post({ type: 'move', id: id, destId: destId, destKind: destKind });
    });
  })();

  document.getElementById('ctx').addEventListener('click', function (e) {
    const b = e.target.closest('button');
    if (!b) return;
    cmd(b.getAttribute('data-command'), b.getAttribute('data-arg') || undefined);
    hideMenus();
  });
  document.getElementById('drop').addEventListener('click', function (e) {
    const b = e.target.closest('button');
    if (!b) return;
    cmd(b.getAttribute('data-command'));
    hideMenus();
  });
  document.addEventListener('click', hideMenus);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') hideMenus();
  });

  window.addEventListener('message', function (event) {
    const m = event.data;
    if (!m || m.type !== 'snapshot') return;
    state.snapshot = m.payload;
    if (!state.tabReady && m.payload && m.payload.tab) {
      state.tab = m.payload.tab;
      state.tabReady = true;
    }
    TABS.forEach(function (t) {
      const el = document.querySelector('.tab[data-tab="' + t + '"]');
      if (el) el.classList.toggle('active', t === state.tab);
    });
    document.getElementById('filter').placeholder = PLACEHOLDERS[state.tab];
    document.getElementById('filter').value = state.filter;
    render();
  });

  post({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }
}
