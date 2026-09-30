// Editable review surface for a staged draft.
// Apply and Run are separate. Run stays disabled until required inputs are resolved
// and the reviewed environment/auth stamp is still current.

import * as vscode from 'vscode';
import { AgentBridge } from './bridge';
import { genId } from '../models';
import { reviewPanelHtml } from './reviewHtml';

// TODO: edit JSON Pointer checks in the panel. They are shown and executed, but the editor is still read-only.
export class AgentReviewPanel {
  private panel: vscode.WebviewPanel | undefined;
  private bridge: AgentBridge | undefined;
  private draftId: string | undefined;
  private sub: { dispose(): void } | undefined;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  show(bridge: AgentBridge, draftId: string): void {
    this.bridge = bridge;
    this.draftId = draftId;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'puffin.agentReview',
        'Puffin draft review',
        vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      const nonce = genId();
      this.panel.webview.html = reviewPanelHtml(this.panel.webview.cspSource || "'self'", nonce);
      this.ctx.subscriptions.push(this.panel.webview.onDidReceiveMessage(msg => { void this.onMessage(msg); }));
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.sub?.dispose();
        this.sub = undefined;
      });
    }
    this.sub?.dispose();
    this.sub = bridge.onDidChange(() => { void this.refresh(); });
    this.panel.reveal(vscode.ViewColumn.Beside);
    void this.refresh();
  }

  refresh(): Promise<void> {
    return this.postState();
  }

  private async postState(): Promise<void> {
    if (!this.panel || !this.bridge || !this.draftId) return;
    const state = await this.bridge.panelState(this.draftId);
    if (!state) return;
    await this.panel.webview.postMessage({ type: 'state', state });
  }

  private async onMessage(msg: { type?: string; key?: string; value?: string; caseKey?: string; patch?: Record<string, string>; rebase?: boolean; overwrite?: string[] }): Promise<void> {
    if (!this.bridge || !this.draftId) return;
    const id = this.draftId;
    if (msg.type === 'ready') await this.postState();
    else if (msg.type === 'input' && msg.key !== undefined) await this.bridge.updateInput(id, msg.key, msg.value ?? '');
    else if (msg.type === 'case' && msg.caseKey && msg.patch) await this.bridge.updateCase(id, msg.caseKey, msg.patch);
    else if (msg.type === 'take-agent' && msg.caseKey) this.bridge.acceptAgentProposal(id, msg.caseKey);
    else if (msg.type === 'acknowledge') await this.bridge.acknowledge(id);
    else if (msg.type === 'apply') {
      const result = await this.bridge.apply(id, { rebase: !!msg.rebase, overwriteCaseKeys: msg.overwrite || [] });
      if (!result.ok && result.conflict) {
        void vscode.window.showWarningMessage('Puffin did not apply the draft because the collection changed. Review the diff, then apply onto the current revision.');
      }
    } else if (msg.type === 'run') await this.bridge.run(id, { approved: false });
    else if (msg.type === 'cancel') this.bridge.cancel(id);
    else if (msg.type === 'copy-curl' && msg.caseKey) {
      const state = await this.bridge.panelState(id);
      const curls = (state?.curls as { caseKey: string; command: string }[] | undefined) || [];
      const curl = curls.find(item => item.caseKey === msg.caseKey);
      if (curl) await vscode.env.clipboard.writeText(curl.command);
    }
  }
}
