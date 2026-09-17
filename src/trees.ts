import * as vscode from 'vscode';
import { Store } from './store';
import { TLCollection, TLFolder, TLRequest, TLEnvironment, HistoryEntry, isFolder, Node, EnvironmentKV } from './models';

const METHOD_ICON: Record<string, string> = {
  GET: '⬇', POST: '⬆', PUT: '➡', PATCH: '⤡', DELETE: '✖', HEAD: '⬇', OPTIONS: '⚙', TRACE: '⬇'
};

export class CollectionsProvider implements vscode.TreeDataProvider<FolderNodeEntry | RequestNodeEntry | CollectionEntry | PlaceholderEntry> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(private store: Store) {
    store.onDidChange(() => this._onDidChange.fire());
  }

  refresh(): void { this._onDidChange.fire(); }

  getTreeItem(el: any): vscode.TreeItem {
    if (el instanceof PlaceholderEntry) return el.item;

    if (el instanceof CollectionEntry) {
      const item = new vscode.TreeItem(el.col.name, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'collection';
      item.iconPath = new vscode.ThemeIcon('book');
      item.id = `col:${el.col.id}`;
      return item;
    }

    if (el.kind === 'folder-node') {
      const folder = el.node as TLFolder;
      const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'folder';
      item.iconPath = new vscode.ThemeIcon('folder');
      item.id = `folder:${folder.id}`;
      return item;
    }

    // request
    const req = el.node as TLRequest;
    const item = new vscode.TreeItem(req.name, vscode.TreeItemCollapsibleState.None);
    item.contextValue = 'request';
    item.tooltip = `${req.method} ${req.url}`;
    item.description = `${req.method} · ${req.url}`;
    item.command = { command: 'thunderPro.openRequest', title: 'Open Request', arguments: [req.id] };
    item.id = `req:${req.id}`;
    return item;
  }

  getChildren(el?: any): any[] {
    if (!el) return this.store.collections.map(c => new CollectionEntry(c));
    if (el instanceof CollectionEntry) {
      const kids = el.col.root.children;
      return kids.length ? kids.map(n => nodeEntry(n)) : [new PlaceholderEntry('No requests yet')];
    }
    if (el && el.kind === 'folder-node') {
      const kids = (el.node as TLFolder).children;
      return kids.length ? kids.map(n => nodeEntry(n)) : [new PlaceholderEntry('(empty)')];
    }
    return [];
  }
}

function nodeEntry(n: Node): FolderNodeEntry | RequestNodeEntry {
  return isFolder(n) ? { kind: 'folder-node', node: n } : { kind: 'request-node', node: n };
}

export interface FolderNodeEntry { kind: 'folder-node'; node: TLFolder; }
export interface RequestNodeEntry { kind: 'request-node'; node: TLRequest; }
export class CollectionEntry { constructor(public col: TLCollection) {} }
export class PlaceholderEntry {
  item = (() => {
    const i = new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
    i.contextValue = 'placeholder';
    return i;
  })();
  constructor(label: string) { this.item.label = label; }
}

// ---------------- Environments ----------------
export class EnvironmentsProvider implements vscode.TreeDataProvider<EnvEntry | ActiveBadgeEntry | EnvPlaceholder> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(private store: Store) {
    store.onDidChange(() => this._onDidChange.fire());
  }

  refresh(): void { this._onDidChange.fire(); }

  getTreeItem(el: any): vscode.TreeItem {
    const activeId = this.store.activeEnvironmentId;
    const item = new vscode.TreeItem(el.env.name, vscode.TreeItemCollapsibleState.None);
    const isActive = el.env.id === activeId;
    item.description = isActive ? '● active' : `${el.env.variables.filter((v: EnvironmentKV) => v.enabled !== false).length} vars`;
    item.contextValue = 'environment';
    item.iconPath = new vscode.ThemeIcon(isActive ? 'circle-filled' : 'circle-outline');
    item.id = `env:${el.env.id}`;
    item.command = { command: 'thunderPro.editEnvironment', title: 'Edit Environment', arguments: [el.env.id] };
    return item;
  }

  getChildren(): any[] {
    return this.store.environments.map(e => new EnvEntry(e));
  }
}

export class EnvEntry { constructor(public env: TLEnvironment) {} }
export class ActiveBadgeEntry {}
export class EnvPlaceholder {}

// ---------------- History ----------------
export class HistoryProvider implements vscode.TreeDataProvider<HistoryTreeEntry | HistPlaceholder> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(private store: Store) {
    store.onDidChange(() => this._onDidChange.fire());
  }

  refresh(): void { this._onDidChange.fire(); }

  getTreeItem(h: HistoryTreeEntry): vscode.TreeItem {
    const e: HistoryEntry = h.entry;
    const item = new vscode.TreeItem(e.requestName, vscode.TreeItemCollapsibleState.None);
    item.description = `${e.method} ${e.status} · ${timeAgo(e.at)}`;
    item.tooltip = `${e.method} ${e.url}\n${e.status} ${e.statusText} — ${e.timeMs}ms\n${new Date(e.at).toLocaleString()}`;
    item.contextValue = 'historyEntry';
    item.iconPath = new vscode.ThemeIcon(e.ok ? 'check' : 'error');
    item.command = { command: 'thunderPro.openHistoryEntry', title: 'Open', arguments: [e.id] };
    item.id = `hist:${e.id}`;
    return item;
  }

  getChildren(): any[] {
    return this.store.history.slice(0, 100).map(e => new HistoryTreeEntry(e));
  }
}

export class HistoryTreeEntry { constructor(public entry: HistoryEntry) {} }
export class HistPlaceholder {}

export function timeAgo(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
