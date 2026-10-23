// VS Code language-model tools are the agent interface.
// `vscode.lm.registerTool` is part of the VS Code API this extension builds against
// (engine ^1.95.0). MCP is not registered: it would duplicate these tools.

import * as vscode from 'vscode';
import { AgentBridge } from './bridge';
import { containsApproved } from './schema';

function toolResult(value: unknown): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(value))]);
}

function tool<T>(message: string, run: (input: T) => Promise<unknown> | unknown): vscode.LanguageModelTool<T> {
  return {
    prepareInvocation: () => ({ invocationMessage: message }),
    invoke: async (options) => {
      try {
        if (containsApproved(options.input)) {
          return toolResult({ ok: false, error: 'agent-approval-rejected' });
        }
        return toolResult(await run(options.input));
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        return toolResult({ ok: false, error: messageText });
      }
    }
  };
}

/**
 * Registers the agent tools. Call during activation.
 * If this host has no language-model tool API, registration is a no-op.
 */
export function registerAgentTools(bridge: AgentBridge): vscode.Disposable {
  if (!vscode.lm || typeof vscode.lm.registerTool !== 'function') {
    return new vscode.Disposable(() => { /* LM tools are unavailable in this host. */ });
  }
  return vscode.Disposable.from(
    vscode.lm.registerTool('puffin_getCapabilities', tool('Checking Puffin capabilities', () => bridge.capabilities())),
    vscode.lm.registerTool('puffin_getContext', tool('Reading Puffin context', () => bridge.context())),
    vscode.lm.registerTool('puffin_listRequests', tool(
      'Listing Puffin requests',
      (input: { collectionId?: string }) => bridge.listRequests(input?.collectionId)
    )),
    vscode.lm.registerTool('puffin_stageDraft', tool(
      'Staging a Puffin draft',
      (input: { bundle?: unknown }) => bridge.stageDraft(input?.bundle)
    )),
    vscode.lm.registerTool('puffin_reviewDraft', tool(
      'Opening the Puffin review',
      (input: { draftId?: string; revision?: number }) => {
        if (!input?.draftId || typeof input.revision !== 'number') {
          return { ok: false, error: 'draftId and revision are required.' };
        }
        return bridge.reviewDraft(input.draftId, input.revision);
      }
    )),
    vscode.lm.registerTool('puffin_getReviewStatus', tool(
      'Reading Puffin review status',
      (input: { reviewId?: string }) => bridge.reviewStatus(input?.reviewId || '')
    )),
    vscode.lm.registerTool('puffin_getRunResult', tool(
      'Reading a redacted Puffin run result',
      (input: { runId?: string }) => bridge.runResult(input?.runId || '')
    )),
    vscode.lm.registerTool('puffin_getRequestCode', tool(
      'Building a redacted code snippet',
      (input: { requestId?: string; language?: string; keepPlaceholders?: boolean }) => bridge.requestCode({
        requestId: input?.requestId,
        language: input?.language,
        keepPlaceholders: input?.keepPlaceholders
      })
    ))
  );
}
