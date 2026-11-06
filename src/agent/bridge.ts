// In-memory agent draft session.
// stageDraft validates and remembers a bundle. It does not touch puffin-data.json or the network.
// Apply writes through Store.applyAgentRequests. Run sends the reviewed snapshot once.

import { prepareRequest } from '../inherit';
import { AuthConfig, HTTP_METHODS, HttpMethod, TLCollection, TLEnvironment, TLRequest, genId } from '../models';
import {
  SNIPPET_LANGUAGES, isSnippetLanguage, scrubSecretValues, secretKeysForEnv, snippetForRequest
} from '../snippets';
import type { SendResult } from '../sender';
import { Store } from '../store';
import { VarEngine } from '../vars';
import {
  AgentExtractValue, assertionsForSend, authFieldSecrets, extractsForSend, headerSecretValues,
  literalAuthSecrets, materializedAuthSecrets, outboundAuthSecrets, shapeAgentResponse
} from './agentResult';
import {
  RunRequestInput, confirmationTargets, normalizeRunInput, prepareSendable, previewResolvedUrl,
  resolveRunEnvironment, shouldConfirmTargets
} from './runRequest';
import { formatChecks, parseChecks } from '../assertions';
import {
  AgentProposal, WorkingCase, WorkingInput,
  acceptProposal, caseFromBundle, catalogRequests, catalogVariables, curlForCase, effectiveInput,
  findLinkedRequest, formatKv, inputsFromBundle, materializeCase, mergeCases, mergeInputs,
  newRequestId, parseKvText, secretVarKeys, unresolvedInputs, walkRequests
} from './adapter';
import {
  DraftBundle, DraftCase, INTEGRATION_VERSION, SCHEMA_VERSION,
  containsApproved, loadDraftBundleSchema, validateDraftBundle
} from './schema';
import {
  PREVIEW_MAX_CHARS, AssertionResult, collectionRevision, evaluateAssertions,
  isLocalHttpUrl, redactText, requestFingerprint, sha256, stableStringify
} from './safety';

export interface AgentBridgeDeps {
  store: Store;
  secretGet: (id: string) => Promise<string | undefined>;
  activeEnvironmentId: () => string | null;
  selectedCollectionId: () => string | null;
  resolveVars: (col: TLCollection | undefined) => Promise<{ env: TLEnvironment | undefined; vars: Map<string, string> }>;
  /** Must send the request once, without redirects, retries, or a proxy. */
  send: (req: TLRequest, ctx: { vars: Map<string, string>; signal?: AbortSignal }) => Promise<SendResult>;
  /** Activity history and run history for puffin_runRequest. Failures are ignored by the caller. */
  recordHistory?: (req: TLRequest, result: SendResult, col: TLCollection | undefined) => Promise<void>;
  openReview?: (draftId: string) => void | Promise<void>;
  /** Cached OAuth2 access token. The code tool redacts it and never returns the value. */
  readOAuthToken?: (requestId: string) => Promise<string | undefined>;
}

export interface CasePatch {
  name?: string;
  method?: string;
  url?: string;
  headersText?: string;
  queryText?: string;
  bodyMode?: string;
  bodyText?: string;
  authRef?: string;
  expectedStatus?: string;
  checksText?: string;
}

export type ReviewPhase = 'pending' | 'cancelled' | 'applied' | 'running';

interface Approval {
  revision: number;
  envId: string | null;
  varsHash: string;
  authHash: string;
}

interface StagedDraft {
  draftId: string;
  reviewId: string;
  bundleId: string;
  revision: number;
  collectionId: string;
  baseRevision: string;
  inputs: WorkingInput[];
  cases: WorkingCase[];
  sideEffectNotes: string[];
  phase: 'pending' | 'cancelled' | 'running';
  applied: boolean;
  requestIds: { caseKey: string; requestId: string }[];
  runId?: string;
  approval: Approval | null;
  abort?: AbortController;
  lastBlock?: { status: string; error: string };
  updatedAt: number;
}

export interface RedactedCaseResult {
  caseKey: string;
  name: string;
  status: 'passed' | 'assertion-failed' | 'transport-error' | 'cancelled' | 'blocked-url' | 'stale-approval';
  httpStatus?: number;
  httpStatusText?: string;
  durationMs?: number;
  timing?: { durationMs: number };
  headers?: Record<string, string>;
  body?: { json?: unknown; text: string; truncated: boolean; bytes: number };
  extracts?: AgentExtractValue[];
  assertions: AssertionResult[];
  preview?: string;
  error?: string;
  url?: string;
  requestId?: string;
}

export interface RedactedRunResult {
  ok: true;
  runId: string;
  draftId: string;
  revision: number;
  status: 'passed' | 'assertion-failed' | 'transport-error' | 'cancelled' | 'unresolved-inputs' | 'stale-approval' | 'blocked-url';
  durationMs: number;
  timing?: { durationMs: number };
  httpStatus?: number;
  headers?: Record<string, string>;
  body?: { json?: unknown; text: string; truncated: boolean; bytes: number };
  extracts?: AgentExtractValue[];
  assertions?: AssertionResult[];
  cases: RedactedCaseResult[];
}

type RunStatus = RedactedRunResult['status'];

interface PlannedSend {
  caseKey: string;
  request: TLRequest;
  vars: Map<string, string>;
  col?: TLCollection;
  previewUrl: string;
  confirmUrls: string[];
}

export class AgentBridge {
  private readonly drafts = new Map<string, StagedDraft>();
  private readonly runs = new Map<string, Record<string, unknown>>();
  private readonly listeners = new Set<() => void>();
  private readonly substitute = new VarEngine(() => [], async () => undefined, () => null);

  constructor(private readonly deps: AgentBridgeDeps) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  capabilities(): Record<string, unknown> {
    return {
      integrationVersion: INTEGRATION_VERSION,
      schemaVersion: SCHEMA_VERSION,
      schema: loadDraftBundleSchema(),
      bodyTypes: ['none', 'json', 'text', 'xml', 'form', 'graphql', 'multipart'],
      methods: HTTP_METHODS,
      checks: ['exists', 'type', 'equals'],
      transports: ['http'],
      snippetLanguages: SNIPPET_LANGUAGES.map(item => item.id),
      limits: {
        localOnly: true,
        redirects: false,
        retries: false,
        inheritedScripts: false,
        deletes: false,
        previewMaxChars: PREVIEW_MAX_CHARS,
        agentBodyMaxBytes: 32 * 1024,
        agentApproval: false
      },
      workflow: [
        'Find the request with puffin_draftFromChanges (a git diff or ref range) or puffin_listRequests.',
        'Call puffin_runRequest with the saved request id or the staged draft id. Pass env, variables, pathParams, and headers for this send only. They are not saved. The send applies request auth, including inherited OAuth 2 client credentials (token fetch) and AWS SigV4. Authorization code stays in the editor. Localhost, 127.0.0.1, and ::1 can send without an extra confirmation. Any other host asks the user to allow the send.',
        'Read status, timing, selected headers, the JSON body (capped at 32KB, truncated when cut), extracts, and assertions. Secret values, including Authorization and auth secrets, are replaced with <SECRET>.',
        'Query your own database tool with ids from extracts or the JSON body. Puffin does not query databases.'
      ]
    };
  }

  async context(): Promise<Record<string, unknown>> {
    const selected = this.selectedCollection();
    const resolved = await this.deps.resolveVars(selected);
    const active = this.deps.store.findEnvironment(this.deps.activeEnvironmentId());
    return {
      integrationVersion: INTEGRATION_VERSION,
      schemaVersion: SCHEMA_VERSION,
      environment: active ? { id: active.id, name: active.name } : null,
      tenant: tenantInfo(resolved.env),
      selectedCollection: selected
        ? { id: selected.id, name: selected.name, revision: collectionRevision(selected) }
        : null,
      collections: this.deps.store.collections.map(col => ({
        id: col.id,
        name: col.name,
        revision: collectionRevision(col),
        requestCount: requestCount(col)
      })),
      authRefs: this.authRefs(),
      requests: catalogRequests(this.deps.store.collections),
      variables: catalogVariables(this.deps.store.environments)
    };
  }

  /**
   * Code for one saved HTTP request.
   * `includeSecrets` is ignored. SecretStorage values, Authorization tokens,
   * and OAuth2 access tokens are always replaced with placeholders.
   */
  async requestCode(input: {
    requestId?: string;
    language?: string;
    keepPlaceholders?: boolean;
    includeSecrets?: boolean;
  }): Promise<Record<string, unknown>> {
    const found = input?.requestId ? this.deps.store.findRequest(input.requestId) : undefined;
    if (!found) return { ok: false, error: 'Request not found.' };
    if ((found.req.protocol || 'http') !== 'http') return { ok: false, error: 'Only HTTP requests can be copied as code.' };
    if (!isSnippetLanguage(input.language)) {
      return { ok: false, error: `language must be one of: ${SNIPPET_LANGUAGES.map(item => item.id).join(', ')}` };
    }
    const resolved = await this.deps.resolveVars(found.col);
    const secretKeys = secretKeysForEnv(resolved.env);
    const prepared = prepareRequest(found.col, found.req, resolved.env);
    let oauthAccessToken: string | undefined;
    if (prepared.request.auth?.type === 'oauth2' && this.deps.readOAuthToken) {
      oauthAccessToken = await this.deps.readOAuthToken(found.req.id);
    }
    const result = snippetForRequest(found.req, found.col, {
      vars: resolved.vars,
      secretKeys,
      oauthAccessToken,
      environment: resolved.env
    }, input.language, {
      keepPlaceholders: !!input.keepPlaceholders,
      includeSecrets: false
    });
    const secretValues: string[] = [];
    for (const key of secretKeys) {
      const value = resolved.vars.get(key);
      if (value) secretValues.push(value);
    }
    if (oauthAccessToken) secretValues.push(oauthAccessToken);
    return {
      ok: true,
      language: result.language,
      label: result.label,
      code: scrubSecretValues(result.code, secretValues),
      warnings: result.warnings.map(warning => scrubSecretValues(warning, secretValues)),
      secretsIncluded: false
    };
  }

  /** Request ids and variable names. No values, bodies, or history. */
  listRequests(collectionId?: string): Record<string, unknown> {
    const collections = collectionId
      ? this.deps.store.collections.filter(col => col.id === collectionId)
      : this.deps.store.collections;
    return {
      requests: catalogRequests(collections),
      variables: catalogVariables(this.deps.store.environments)
    };
  }

  stageDraft(raw: unknown): Record<string, unknown> {
    if (containsApproved(raw)) {
      return {
        ok: false,
        errors: [{ path: 'approved', message: 'Agent approval is not accepted. The user reviews the draft in Puffin.' }],
        unresolvedInputs: []
      };
    }
    const validated = validateDraftBundle(raw);
    if (!validated.ok) return { ok: false, errors: validated.errors, unresolvedInputs: [] };
    const bundle = validated.bundle;
    const located = this.locateCollection(bundle);
    if ('error' in located) {
      return { ok: false, errors: [{ path: 'targetCollection', message: located.error }], unresolvedInputs: [] };
    }
    const authErrors = this.unknownAuthErrors(bundle);
    if (authErrors.length) return { ok: false, errors: authErrors, unresolvedInputs: [] };
    const targetErrors = this.targetErrors(bundle, located.col);
    if (targetErrors.length) return { ok: false, errors: targetErrors, unresolvedInputs: [] };

    const existing = [...this.drafts.values()].find(d => d.bundleId === bundle.bundleId && d.collectionId === located.col.id);
    if (existing?.phase === 'running') {
      return { ok: false, errors: [{ path: 'bundleId', message: 'This draft is running. Wait for it to finish before staging again.' }], unresolvedInputs: [] };
    }

    const currentRevision = collectionRevision(located.col);
    const baseRevision = bundle.baseRevision || currentRevision;
    const incoming = bundle.cases.map(draftCase => this.workingFromCase(bundle, draftCase, located.col, existing));
    const merged = mergeCases(existing?.cases, incoming);
    const inputs = mergeInputs(existing?.inputs, inputsFromBundle(bundle.inputs));

    const draft: StagedDraft = existing ?? {
      draftId: `draft_${genId()}`,
      reviewId: `review_${genId()}`,
      bundleId: bundle.bundleId,
      revision: 0,
      collectionId: located.col.id,
      baseRevision,
      inputs,
      cases: merged.cases,
      sideEffectNotes: bundle.sideEffectNotes ? [...bundle.sideEffectNotes] : [],
      phase: 'pending',
      applied: false,
      requestIds: [],
      approval: null,
      updatedAt: Date.now()
    };
    draft.revision += 1;
    draft.collectionId = located.col.id;
    draft.baseRevision = baseRevision;
    draft.inputs = inputs;
    draft.cases = merged.cases;
    draft.sideEffectNotes = bundle.sideEffectNotes ? [...bundle.sideEffectNotes] : [];
    draft.approval = null;
    draft.updatedAt = Date.now();
    if (draft.phase !== 'running') draft.phase = 'pending';
    this.drafts.set(draft.draftId, draft);
    this.emit();
    return {
      ok: true,
      draftId: draft.draftId,
      reviewId: draft.reviewId,
      revision: draft.revision,
      bundleId: draft.bundleId,
      collectionId: draft.collectionId,
      baseRevision: draft.baseRevision,
      currentRevision,
      revisionMismatch: baseRevision !== currentRevision,
      unresolvedInputs: unresolvedInputs(draft.inputs).map(input => ({ key: input.key, reason: input.reason })),
      errors: [],
      preservedUserEdits: merged.preserved,
      caseKeys: draft.cases.map(c => c.caseKey)
    };
  }

  async reviewDraft(draftId: string, revision: number, caller?: { approved?: boolean }): Promise<Record<string, unknown>> {
    if (caller?.approved === true) {
      return { ok: false, error: 'agent-approval-rejected' };
    }
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, error: 'not-found' };
    if (draft.revision !== revision) {
      return { ok: false, error: 'revision-mismatch', revision: draft.revision, draftId: draft.draftId };
    }
    if (draft.phase === 'cancelled') draft.phase = 'pending';
    await this.acknowledge(draftId);
    let ui = true;
    if (this.deps.openReview) {
      try {
        await this.deps.openReview(draftId);
      } catch {
        ui = false;
      }
    }
    this.emit();
    return { ok: true, ui, ...this.reviewStatus(draft.reviewId) };
  }

  reviewStatus(reviewId: string): Record<string, unknown> {
    const draft = [...this.drafts.values()].find(item => item.reviewId === reviewId);
    if (!draft) return { ok: false, error: 'not-found' };
    const col = this.deps.store.findCollection(draft.collectionId);
    const currentRevision = col ? collectionRevision(col) : null;
    return {
      ok: true,
      reviewId: draft.reviewId,
      draftId: draft.draftId,
      revision: draft.revision,
      status: this.phase(draft),
      requestIds: draft.requestIds,
      runId: draft.runId ?? null,
      conflict: !!col && currentRevision !== draft.baseRevision,
      conflictingCases: col ? this.conflictCases(draft, col).map(item => item.caseKey) : [],
      unresolvedInputs: unresolvedInputs(draft.inputs).map(input => ({ key: input.key, reason: input.reason })),
      preservedUserEdits: draft.cases.filter(item => item.userEdited).map(item => item.caseKey)
    };
  }

  runResult(runId: string): Record<string, unknown> {
    const result = this.runs.get(runId);
    if (!result) return { ok: false, error: 'not-found' };
    return result;
  }

  /**
   * Side-effect free. VS Code calls this from prepareInvocation before the Allow prompt.
   * Localhost can skip confirmation when autoAllowLocalhost is true (the default).
   */
  async prepareRunRequest(raw: unknown, opts?: { autoAllowLocalhost?: boolean }): Promise<{
    invocationMessage: string;
    confirmationMessages?: { title: string; message: string };
  }> {
    const autoAllow = opts?.autoAllowLocalhost !== false;
    const plan = await this.planRun(normalizeRunInput(raw));
    if ('error' in plan) return { invocationMessage: 'Sending a Puffin request' };
    const lines = plan.targets.flatMap(target => confirmationLines(target, plan.secrets));
    const invocationMessage = plan.targets.length === 1
      ? `Sending ${plan.targets[0].request.name}`
      : `Sending ${plan.targets.length} Puffin requests`;
    const needsConfirm = plan.targets.some(target => shouldConfirmTargets(target.confirmUrls, autoAllow));
    if (!needsConfirm) return { invocationMessage };
    return {
      invocationMessage,
      confirmationMessages: {
        title: 'Send request with Puffin?',
        message: `Puffin will send:\n${lines.join('\n')}`
      }
    };
  }

  /**
   * Send a saved request or every case in a staged draft.
   * Variable, path, header, and env overrides are not written back.
   * History is recorded when the host provides recordHistory.
   */
  async runRequest(raw: unknown): Promise<Record<string, unknown>> {
    const plan = await this.planRun(normalizeRunInput(raw));
    if ('error' in plan) return { ok: false, error: plan.error };
    const runId = `run_${genId()}`;
    const started = Date.now();
    const cases: Record<string, unknown>[] = [];
    let status: 'passed' | 'assertion-failed' | 'transport-error' = 'passed';
    for (const target of plan.targets) {
      let sent: SendResult;
      try {
        sent = await this.deps.send(target.request, { vars: target.vars });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sent = {
          request: { method: target.request.method, url: target.previewUrl, headers: {} },
          error: message,
          timeline: []
        };
      }
      const assertions = assertionsForSend(sent, target.request);
      const extracts = extractsForSend(target.request, sent);
      const secrets = [...plan.secrets, ...outboundAuthSecrets(sent.request?.headers)];
      const shaped = shapeAgentResponse({ sent, assertions, extracts, secrets });
      const caseStatus: 'passed' | 'assertion-failed' | 'transport-error' = !sent.response || sent.error
        ? 'transport-error'
        : assertions.some(item => !item.pass) ? 'assertion-failed' : 'passed';
      if (caseStatus === 'transport-error') status = 'transport-error';
      else if (caseStatus === 'assertion-failed' && status === 'passed') status = 'assertion-failed';
      sent.tests = assertions.map(item => ({ name: item.name, pass: item.pass, error: item.error }));
      if (this.deps.recordHistory) {
        try { await this.deps.recordHistory(target.request, sent, target.col); }
        catch { /* history is best-effort */ }
      }
      cases.push({
        caseKey: target.caseKey,
        name: target.request.name,
        requestId: target.request.id,
        status: caseStatus,
        httpStatus: shaped.httpStatus,
        httpStatusText: shaped.httpStatusText,
        durationMs: shaped.durationMs,
        timing: shaped.timing,
        headers: shaped.headers,
        body: shaped.body,
        extracts: shaped.extracts,
        assertions,
        url: shaped.url,
        error: shaped.error
      });
    }
    const durationMs = Date.now() - started;
    const payload: Record<string, unknown> = {
      ok: true,
      runId,
      draftId: plan.draftId ?? null,
      requestId: plan.requestId ?? null,
      status,
      durationMs,
      timing: { durationMs },
      cases
    };
    if (cases.length === 1) {
      const one = cases[0];
      for (const key of ['httpStatus', 'httpStatusText', 'headers', 'body', 'extracts', 'assertions', 'url']) {
        payload[key] = one[key];
      }
    }
    let scrubbed = payload;
    try {
      scrubbed = JSON.parse(scrubSecretValues(JSON.stringify(payload), plan.secrets)) as Record<string, unknown>;
    } catch { /* keep the already masked payload */ }
    this.runs.set(runId, scrubbed);
    return scrubbed;
  }

  latestDraftId(): string | undefined {
    let latest: StagedDraft | undefined;
    for (const draft of this.drafts.values()) {
      if (!latest || draft.updatedAt > latest.updatedAt) latest = draft;
    }
    return latest?.draftId;
  }

  revisionOf(draftId: string): number | undefined {
    return this.drafts.get(draftId)?.revision;
  }

  async acknowledge(draftId: string): Promise<{ ok: boolean; error?: string }> {
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, error: 'not-found' };
    if (draft.phase === 'cancelled') draft.phase = 'pending';
    const stamp = await this.stamps(draft);
    draft.approval = {
      revision: draft.revision,
      envId: stamp.envId,
      varsHash: stamp.varsHash,
      authHash: stamp.authHash
    };
    draft.lastBlock = undefined;
    this.emit();
    return { ok: true };
  }

  async updateInput(draftId: string, key: string, value: string): Promise<void> {
    const draft = this.drafts.get(draftId);
    const input = draft?.inputs.find(item => item.key === key);
    if (!draft || !input) return;
    input.value = value;
    input.userEdited = true;
    draft.updatedAt = Date.now();
    this.emit();
  }

  async updateCase(draftId: string, caseKey: string, patch: CasePatch): Promise<void> {
    const draft = this.drafts.get(draftId);
    const working = draft?.cases.find(item => item.caseKey === caseKey);
    if (!draft || !working) return;
    if (patch.name !== undefined) working.name = patch.name.slice(0, 200);
    if (patch.method !== undefined && (HTTP_METHODS as string[]).includes(patch.method)) working.method = patch.method as HttpMethod;
    if (patch.url !== undefined) working.url = patch.url;
    if (patch.headersText !== undefined) working.headers = parseKvText(patch.headersText);
    if (patch.queryText !== undefined) working.query = parseKvText(patch.queryText);
    if (patch.bodyMode !== undefined && ['none', 'json', 'text', 'xml', 'form', 'graphql', 'multipart'].includes(patch.bodyMode)) {
      working.bodyMode = patch.bodyMode as WorkingCase['bodyMode'];
    }
    if (patch.bodyText !== undefined) working.bodyText = patch.bodyText;
    if (patch.authRef !== undefined) working.authRef = patch.authRef === 'none' || patch.authRef === '' ? undefined : patch.authRef;
    if (patch.expectedStatus !== undefined) {
      const codes = patch.expectedStatus.split(/[,\s]+/).map(s => Number(s)).filter(n => Number.isInteger(n) && n >= 100 && n <= 599);
      working.expectedStatus = codes.length ? codes : undefined;
    }
    if (patch.checksText !== undefined) working.checks = parseChecks(patch.checksText);
    working.userEdited = true;
    if (working.agentProposal) working.agentDiffFields = diffAgainstProposal(working);
    draft.updatedAt = Date.now();
    if (draft.approval && patch.authRef !== undefined) {
      draft.approval.authHash = (await this.stamps(draft)).authHash;
    }
    this.emit();
  }

  acceptAgentProposal(draftId: string, caseKey: string): void {
    const draft = this.drafts.get(draftId);
    const index = draft?.cases.findIndex(item => item.caseKey === caseKey) ?? -1;
    if (!draft || index < 0) return;
    draft.cases[index] = acceptProposal(draft.cases[index]);
    draft.updatedAt = Date.now();
    this.emit();
  }

  async apply(draftId: string, opts: { rebase?: boolean; overwriteCaseKeys?: string[] } = {}): Promise<Record<string, unknown>> {
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, error: 'not-found' };
    if (draft.phase === 'running') return { ok: false, error: 'running' };
    const col = this.deps.store.findCollection(draft.collectionId);
    if (!col) return { ok: false, error: 'missing-collection' };

    const currentRevision = collectionRevision(col);
    const drifted = currentRevision !== draft.baseRevision;
    const conflicts = this.conflictCases(draft, col);
    if (drifted && !opts.rebase) {
      return {
        ok: false,
        conflict: true,
        error: 'base-revision-mismatch',
        currentRevision,
        baseRevision: draft.baseRevision,
        conflictingCases: conflicts
      };
    }
    if (drifted && opts.rebase) {
      const overwrite = new Set(opts.overwriteCaseKeys || []);
      const blocked = conflicts.filter(item => !overwrite.has(item.caseKey));
      if (blocked.length) {
        return {
          ok: false,
          conflict: true,
          error: 'overwrite-required',
          currentRevision,
          baseRevision: draft.baseRevision,
          conflictingCases: blocked
        };
      }
    }

    const writes: { existingId?: string; request: TLRequest }[] = [];
    for (const working of draft.cases) {
      const auth = this.authForPersist(working.authRef);
      if (auth.error) return { ok: false, error: auth.error };
      const materialized = materializeCase(working, draft.inputs, draft.bundleId, false, auth.auth);
      delete materialized.request.scripts;
      writes.push({ existingId: working.existingRequestId, request: materialized.request });
    }

    const expected = drifted ? collectionRevision(col) : draft.baseRevision;
    if (!drifted && collectionRevision(col) !== draft.baseRevision) {
      return { ok: false, conflict: true, error: 'base-revision-mismatch', currentRevision: collectionRevision(col), baseRevision: draft.baseRevision, conflictingCases: this.conflictCases(draft, col) };
    }
    const saved = await this.deps.store.applyAgentRequests(col.id, expected, writes, collectionRevision);
    if (!saved.ok) {
      return {
        ok: false,
        conflict: saved.reason === 'conflict',
        error: saved.reason,
        currentRevision: saved.currentRevision,
        baseRevision: draft.baseRevision,
        conflictingCases: this.conflictCases(draft, col)
      };
    }

    draft.applied = true;
    draft.baseRevision = saved.revision;
    draft.phase = 'pending';
    draft.requestIds = draft.cases.map(working => {
      const requestId = working.existingRequestId || working.assignedRequestId;
      working.existingRequestId = requestId;
      working.assignedRequestId = requestId;
      working.operation = 'update';
      const stored = this.deps.store.findRequest(requestId);
      if (stored) working.baselineFingerprint = requestFingerprint(stored.req);
      return { caseKey: working.caseKey, requestId };
    });
    draft.updatedAt = Date.now();
    this.emit();
    return { ok: true, requestIds: draft.requestIds, revision: draft.revision, collectionRevision: saved.revision };
  }

  async run(draftId: string, caller?: { approved?: boolean }): Promise<Record<string, unknown>> {
    if (caller?.approved === true) {
      return { ok: false, status: 'stale-approval', error: 'Agent approval is not accepted.' };
    }
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, error: 'not-found' };
    const gate = await this.assess(draft);
    if (!gate.ok) {
      draft.lastBlock = { status: gate.code, error: gate.reason };
      this.emit();
      return { ok: false, status: gate.code, error: gate.reason };
    }

    const stamp = await this.stamps(draft);
    if (!draft.approval || stamp.envId !== draft.approval.envId || stamp.varsHash !== draft.approval.varsHash || stamp.authHash !== draft.approval.authHash) {
      draft.lastBlock = { status: 'stale-approval', error: 'Environment or auth changed since review.' };
      this.emit();
      return { ok: false, status: 'stale-approval', error: draft.lastBlock.error };
    }

    const secrets = await this.secretValues(draft, stamp.env, stamp.vars);
    const controller = new AbortController();
    draft.abort = controller;
    draft.phase = 'running';
    draft.lastBlock = undefined;
    const runId = `run_${genId()}`;
    draft.runId = runId;
    this.emit();
    const started = Date.now();
    const cases: RedactedCaseResult[] = [];
    let status: RunStatus = 'passed';

    try {
      for (const working of draft.cases) {
        if (controller.signal.aborted) {
          cases.push({ caseKey: working.caseKey, name: working.name, status: 'cancelled', assertions: [] });
          status = 'cancelled';
          break;
        }
        const live = await this.stamps(draft);
        if (live.envId !== stamp.envId || live.varsHash !== stamp.varsHash || live.authHash !== stamp.authHash) {
          cases.push({ caseKey: working.caseKey, name: working.name, status: 'stale-approval', assertions: [], error: 'Environment or auth changed since review.' });
          status = 'stale-approval';
          break;
        }
        const auth = await this.authForRun(working.authRef);
        if (auth.error) {
          cases.push({ caseKey: working.caseKey, name: working.name, status: 'transport-error', assertions: [], error: 'Auth reference could not be resolved.' });
          status = 'transport-error';
          break;
        }
        const materialized = materializeCase(working, draft.inputs, draft.bundleId, true, auth.auth);
        const request = materialized.request;
        delete request.scripts;
        const resolvedUrl = this.absoluteHttpUrl(this.substitute.substitute(request.url, live.vars));
        const local = isLocalHttpUrl(resolvedUrl);
        if (!local.ok) {
          cases.push({ caseKey: working.caseKey, name: working.name, status: 'blocked-url', assertions: [], error: local.reason });
          status = 'blocked-url';
          break;
        }
        let sent: SendResult;
        try {
          sent = await this.deps.send(request, { vars: live.vars, signal: controller.signal });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          cases.push({ caseKey: working.caseKey, name: working.name, status: 'transport-error', assertions: [], error: redactText(message, secrets) });
          status = 'transport-error';
          break;
        }
        cases.push(this.classify(working, materialized.expectedStatus, materialized.checks, sent, controller.signal.aborted, secrets));
        const last = cases[cases.length - 1];
        if (last.status === 'cancelled') status = 'cancelled';
        else if (last.status === 'transport-error' && status === 'passed') status = 'transport-error';
        else if (last.status === 'assertion-failed' && status === 'passed') status = 'assertion-failed';
        if (last.status === 'cancelled') break;
      }
    } finally {
      draft.phase = controller.signal.aborted ? 'cancelled' : 'pending';
      draft.abort = undefined;
    }

    const durationMs = Date.now() - started;
    const result: RedactedRunResult = {
      ok: true,
      runId,
      draftId: draft.draftId,
      revision: draft.revision,
      status,
      durationMs,
      timing: { durationMs },
      cases
    };
    if (cases.length === 1) {
      result.httpStatus = cases[0].httpStatus;
      result.headers = cases[0].headers;
      result.body = cases[0].body;
      result.extracts = cases[0].extracts;
      result.assertions = cases[0].assertions;
    }
    const scrubbed = scrubResult(result, secrets);
    this.runs.set(runId, scrubbed as unknown as Record<string, unknown>);
    draft.updatedAt = Date.now();
    this.emit();
    return scrubbed as unknown as Record<string, unknown>;
  }

  cancel(draftId: string): void {
    const draft = this.drafts.get(draftId);
    if (!draft) return;
    draft.abort?.abort();
    draft.phase = 'cancelled';
    this.emit();
  }

  async panelState(draftId: string): Promise<Record<string, unknown> | undefined> {
    const draft = this.drafts.get(draftId);
    if (!draft) return undefined;
    const col = this.deps.store.findCollection(draft.collectionId);
    const stamp = await this.stamps(draft);
    const gate = await this.assess(draft);
    const conflicts = col ? this.conflictCases(draft, col) : [];
    const curls = draft.cases.map(working => {
      const exported = curlForCase(working, draft.inputs, draft.bundleId, stamp.vars, secretVarKeys(stamp.env));
      return { caseKey: working.caseKey, command: exported.command, warnings: exported.warnings };
    });
    return {
      draftId: draft.draftId,
      reviewId: draft.reviewId,
      revision: draft.revision,
      status: this.phase(draft),
      collectionName: col?.name || '',
      baseRevision: draft.baseRevision,
      currentRevision: col ? collectionRevision(col) : null,
      conflict: !!col && collectionRevision(col) !== draft.baseRevision,
      conflictingCases: conflicts,
      environment: stamp.env ? { id: stamp.env.id, name: stamp.env.name } : null,
      inputs: draft.inputs.map(input => ({
        key: input.key,
        label: input.label || input.key,
        description: input.description || '',
        required: input.required,
        secret: input.secret,
        value: input.userEdited ? (input.value ?? '') : (input.defaultValue ?? ''),
        unresolved: input.required && !(effectiveInput(input) || '').length
      })),
      cases: draft.cases.map(working => ({
        caseKey: working.caseKey,
        name: working.name,
        method: working.method,
        url: working.url,
        headersText: formatKv(working.headers),
        queryText: formatKv(working.query),
        bodyMode: working.bodyMode,
        bodyText: working.bodyText,
        authRef: working.authRef || 'none',
        expectedStatus: (working.expectedStatus || []).join(', '),
        notes: working.notes || '',
        checks: working.checks,
        checksText: formatChecks(working.checks),
        userEdited: working.userEdited,
        diffFields: working.agentDiffFields || [],
        proposal: proposalPreview(working.agentProposal),
        savedUrl: savedUrl(this.deps.store, working.existingRequestId)
      })),
      authChoices: [{ ref: 'none', label: 'No auth' }, ...this.authRefs()],
      sideEffectNotes: draft.sideEffectNotes,
      curls,
      runEnabled: gate.ok,
      runDisabledReason: gate.ok ? null : gate.reason,
      requestIds: draft.requestIds,
      lastBlock: draft.lastBlock || null,
      result: draft.runId ? this.runs.get(draft.runId) || null : null
    };
  }

  curlPreview(draftId: string, caseKey: string): { command: string; warnings: string[] } | undefined {
    const draft = this.drafts.get(draftId);
    const working = draft?.cases.find(item => item.caseKey === caseKey);
    if (!draft || !working) return undefined;
    // Synchronous preview uses no env values. The panel path substitutes non-secret vars.
    const exported = curlForCase(working, draft.inputs, draft.bundleId, new Map(), new Set());
    return { command: exported.command, warnings: exported.warnings };
  }

  private async assess(draft: StagedDraft): Promise<{ ok: true } | { ok: false; code: RunStatus; reason: string }> {
    if (draft.phase === 'cancelled') return { ok: false, code: 'cancelled' as RunStatus, reason: 'Draft was cancelled.' };
    if (draft.phase === 'running') return { ok: false, code: 'stale-approval', reason: 'A run is already in progress.' };
    if (!draft.approval || draft.approval.revision !== draft.revision) {
      return { ok: false, code: 'stale-approval', reason: 'Review the latest draft before running.' };
    }
    const missing = unresolvedInputs(draft.inputs);
    if (missing.length) {
      return { ok: false, code: 'unresolved-inputs', reason: 'Add required inputs before running.' };
    }
    for (const working of draft.cases) {
      if (working.authRef && !this.authRefExists(working.authRef)) {
        return { ok: false, code: 'stale-approval', reason: 'Auth reference is no longer available.' };
      }
    }
    const stamp = await this.stamps(draft);
    if (stamp.envId !== draft.approval.envId || stamp.varsHash !== draft.approval.varsHash) {
      return { ok: false, code: 'stale-approval', reason: 'Environment changed since review.' };
    }
    if (stamp.authHash !== draft.approval.authHash) {
      return { ok: false, code: 'stale-approval', reason: 'Auth changed since review.' };
    }
    for (const working of draft.cases) {
      const materialized = materializeCase(working, draft.inputs, draft.bundleId, true, { type: 'none' });
      const resolved = this.absoluteHttpUrl(this.substitute.substitute(materialized.request.url, stamp.vars));
      const local = isLocalHttpUrl(resolved);
      if (!local.ok) return { ok: false, code: 'blocked-url', reason: local.reason };
    }
    return { ok: true };
  }

  private async stamps(draft: StagedDraft): Promise<{ envId: string | null; varsHash: string; authHash: string; env?: TLEnvironment; vars: Map<string, string> }> {
    const col = this.deps.store.findCollection(draft.collectionId);
    const resolved = await this.deps.resolveVars(col);
    const entries = [...resolved.vars.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const authParts = [];
    for (const working of draft.cases) {
      const auth = await this.authForRun(working.authRef);
      authParts.push({ ref: working.authRef || 'none', ok: !auth.error, auth: auth.auth });
    }
    return {
      envId: resolved.env?.id ?? null,
      varsHash: sha256(stableStringify(entries)),
      authHash: sha256(stableStringify(authParts)),
      env: resolved.env,
      vars: resolved.vars
    };
  }

  private classify(
    working: WorkingCase,
    expectedStatus: number[] | undefined,
    checks: WorkingCase['checks'],
    sent: SendResult,
    aborted: boolean,
    secrets: string[]
  ): RedactedCaseResult {
    if (aborted || sent.error === 'Request aborted') {
      return { caseKey: working.caseKey, name: working.name, status: 'cancelled', assertions: [] };
    }
    const masked = [...secrets, ...outboundAuthSecrets(sent.request?.headers)];
    if (sent.error || !sent.response) {
      const shaped = shapeAgentResponse({ sent, assertions: [], extracts: [], secrets: masked, preview: true });
      return {
        caseKey: working.caseKey,
        name: working.name,
        status: 'transport-error',
        assertions: [],
        error: shaped.error || redactText(sent.error || 'Request failed', secrets),
        timing: shaped.timing,
        headers: shaped.headers,
        body: shaped.body,
        extracts: [],
        preview: shaped.preview
      };
    }
    const assertions = evaluateAssertions(sent.response.status, sent.response.bodyText, expectedStatus, checks);
    const failed = assertions.some(item => !item.pass);
    const shaped = shapeAgentResponse({
      sent,
      assertions,
      extracts: [],
      secrets: masked,
      preview: true
    });
    return {
      caseKey: working.caseKey,
      name: working.name,
      status: failed ? 'assertion-failed' : 'passed',
      httpStatus: shaped.httpStatus,
      httpStatusText: shaped.httpStatusText,
      durationMs: shaped.durationMs,
      timing: shaped.timing,
      headers: shaped.headers,
      body: shaped.body,
      extracts: shaped.extracts,
      assertions,
      preview: shaped.preview,
      url: shaped.url
    };
  }

  private async secretValues(draft: StagedDraft, env: TLEnvironment | undefined, vars: Map<string, string>): Promise<string[]> {
    const secrets: string[] = [];
    for (const key of secretVarKeys(env)) {
      const value = vars.get(key);
      if (value) secrets.push(value);
    }
    for (const input of draft.inputs) {
      if (!input.secret) continue;
      const value = effectiveInput(input);
      if (value) secrets.push(value);
    }
    for (const working of draft.cases) {
      const auth = await this.authForRun(working.authRef);
      const request = materializeCase(working, draft.inputs, draft.bundleId, true, auth.auth).request;
      secrets.push(...await this.planSecrets(env, vars, vars, request));
    }
    return secrets;
  }

  private workingFromCase(bundle: DraftBundle, draftCase: DraftCase, col: TLCollection, existing: StagedDraft | undefined): WorkingCase {
    const linked = findLinkedRequest(col, bundle.bundleId, draftCase.caseKey);
    const requested = draftCase.existingRequestId;
    const existingId = (requested && this.deps.store.findRequest(requested)?.col.id === col.id)
      ? requested
      : linked?.id;
    const previous = existing?.cases.find(item => item.caseKey === draftCase.caseKey);
    const assigned = existingId || previous?.assignedRequestId || newRequestId();
    const stored = existingId ? this.deps.store.findRequest(existingId) : undefined;
    return caseFromBundle(draftCase, assigned, existingId, stored ? requestFingerprint(stored.req) : undefined);
  }

  private targetErrors(bundle: DraftBundle, col: TLCollection): { path: string; message: string }[] {
    const errors: { path: string; message: string }[] = [];
    bundle.cases.forEach((draftCase, index) => {
      if (draftCase.operation === 'update' && draftCase.existingRequestId) {
        const found = this.deps.store.findRequest(draftCase.existingRequestId);
        if (!found || found.col.id !== col.id) {
          errors.push({ path: `cases.${index}.existingRequestId`, message: 'Request to update was not found in the target collection.' });
        }
      } else if (draftCase.operation === 'update' && !draftCase.existingRequestId && !findLinkedRequest(col, bundle.bundleId, draftCase.caseKey)) {
        errors.push({ path: `cases.${index}.existingRequestId`, message: 'update requires an existing request.' });
      }
    });
    return errors;
  }

  private unknownAuthErrors(bundle: DraftBundle): { path: string; message: string }[] {
    const errors: { path: string; message: string }[] = [];
    bundle.cases.forEach((draftCase, index) => {
      if (draftCase.authRef && draftCase.authRef !== 'none' && !this.authRefExists(draftCase.authRef)) {
        errors.push({ path: `cases.${index}.authRef`, message: 'Unknown authRef. Call getContext for opaque refs.' });
      }
    });
    return errors;
  }

  private locateCollection(bundle: DraftBundle): { col: TLCollection } | { error: string } {
    const target = bundle.targetCollection;
    if (target.id) {
      const col = this.deps.store.findCollection(target.id);
      return col ? { col } : { error: 'Collection was not found.' };
    }
    const matches = this.deps.store.collections.filter(col => col.name === target.name);
    if (matches.length === 1) return { col: matches[0] };
    if (matches.length === 0) return { error: 'Collection was not found.' };
    return { error: 'Collection name matches more than one collection. Pass an id.' };
  }

  private selectedCollection(): TLCollection | undefined {
    const selected = this.deps.selectedCollectionId();
    if (selected) {
      const col = this.deps.store.findCollection(selected);
      if (col) return col;
    }
    return this.deps.store.collections.length === 1 ? this.deps.store.collections[0] : undefined;
  }

  private authRefs(): { ref: string; type: string; label: string; secret?: boolean }[] {
    const refs: { ref: string; type: string; label: string; secret?: boolean }[] = [];
    for (const col of this.deps.store.collections) {
      walkRequests(col, req => {
        if (req.auth && req.auth.type !== 'none') {
          refs.push({ ref: `request:${req.id}`, type: req.auth.type, label: `${col.name} / ${req.name}` });
        }
      });
    }
    for (const env of this.deps.store.environments) {
      for (const secret of env.secretVariables || []) {
        refs.push({
          ref: `env-secret:${env.id}:${secret.id}`,
          type: 'bearer',
          label: `${env.name} / ${secret.key}`,
          secret: true
        });
      }
    }
    return refs;
  }

  private authRefExists(authRef: string): boolean {
    if (authRef === 'none') return true;
    if (authRef.startsWith('request:')) return !!this.deps.store.findRequest(authRef.slice('request:'.length));
    if (authRef.startsWith('env-secret:')) {
      const [, envId, secretId] = authRef.split(':');
      const env = this.deps.store.findEnvironment(envId);
      return !!env?.secretVariables?.some(secret => secret.id === secretId);
    }
    return false;
  }

  private authForPersist(authRef: string | undefined): { auth: AuthConfig; error?: string } {
    if (!authRef) return { auth: { type: 'none' } };
    if (authRef.startsWith('request:')) {
      const found = this.deps.store.findRequest(authRef.slice('request:'.length));
      if (!found) return { auth: { type: 'none' }, error: 'Unknown authRef.' };
      return { auth: clone(found.req.auth || { type: 'none' }) };
    }
    if (authRef.startsWith('env-secret:')) {
      const [, envId, secretId] = authRef.split(':');
      const env = this.deps.store.findEnvironment(envId);
      const entry = env?.secretVariables?.find(secret => secret.id === secretId);
      if (!entry) return { auth: { type: 'none' }, error: 'Unknown authRef.' };
      return { auth: { type: 'bearer', bearer: { token: `{{${entry.key}}}` } } };
    }
    return { auth: { type: 'none' } };
  }

  private async authForRun(authRef: string | undefined): Promise<{ auth: AuthConfig; error?: string }> {
    if (!authRef) return { auth: { type: 'none' } };
    if (authRef.startsWith('request:')) {
      const found = this.deps.store.findRequest(authRef.slice('request:'.length));
      if (!found) return { auth: { type: 'none' }, error: 'missing' };
      return { auth: clone(found.req.auth || { type: 'none' }) };
    }
    if (authRef.startsWith('env-secret:')) {
      const [, envId, secretId] = authRef.split(':');
      const env = this.deps.store.findEnvironment(envId);
      const entry = env?.secretVariables?.find(secret => secret.id === secretId);
      if (!entry) return { auth: { type: 'none' }, error: 'missing' };
      const token = await this.deps.secretGet(entry.id);
      if (!token) return { auth: { type: 'none' }, error: 'empty' };
      return { auth: { type: 'bearer', bearer: { token } } };
    }
    return { auth: { type: 'none' }, error: 'missing' };
  }

  private conflictCases(draft: StagedDraft, col: TLCollection): { caseKey: string; requestId: string; currentUrl: string; proposedUrl: string }[] {
    const out: { caseKey: string; requestId: string; currentUrl: string; proposedUrl: string }[] = [];
    for (const working of draft.cases) {
      if (!working.existingRequestId || !working.baselineFingerprint) continue;
      const found = this.deps.store.findRequest(working.existingRequestId);
      if (!found || found.col.id !== col.id) continue;
      if (requestFingerprint(found.req) === working.baselineFingerprint) continue;
      const proposed = materializeCase(working, draft.inputs, draft.bundleId, false, { type: 'none' });
      out.push({
        caseKey: working.caseKey,
        requestId: working.existingRequestId,
        currentUrl: found.req.url,
        proposedUrl: proposed.request.url
      });
    }
    return out;
  }

  private phase(draft: StagedDraft): ReviewPhase {
    if (draft.phase === 'running') return 'running';
    if (draft.phase === 'cancelled') return 'cancelled';
    if (draft.applied) return 'applied';
    return 'pending';
  }

  private absoluteHttpUrl(raw: string): string {
    const trimmed = raw.trim();
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  }

  private async planRun(input: RunRequestInput): Promise<{ error: string } | {
    targets: PlannedSend[];
    secrets: string[];
    draftId?: string;
    requestId?: string;
  }> {
    if (input.requestId) {
      const found = this.deps.store.findRequest(input.requestId);
      if (!found) return { error: 'Request not found.' };
      return this.planSaved(found.col, found.req, input);
    }
    if (input.draftId) {
      const draft = this.drafts.get(input.draftId);
      if (!draft) return { error: 'Draft not found.' };
      return this.planDraft(draft, input);
    }
    if (input.id) {
      const found = this.deps.store.findRequest(input.id);
      if (found) return this.planSaved(found.col, found.req, input);
      const draft = this.drafts.get(input.id);
      if (draft) return this.planDraft(draft, input);
      return { error: 'Request not found.' };
    }
    return { error: 'Pass a saved request id or a staged draft id.' };
  }

  private async planSaved(col: TLCollection, req: TLRequest, input: RunRequestInput): Promise<{ error: string } | {
    targets: PlannedSend[];
    secrets: string[];
    requestId: string;
  }> {
    const envResult = await resolveRunEnvironment(col, input.env, {
      environments: this.deps.store.environments,
      secretGet: this.deps.secretGet,
      resolveVars: this.deps.resolveVars
    });
    if ('error' in envResult) return envResult;
    const prepared = prepareSendable(col, req, envResult.vars, input, envResult.env);
    const secrets = await this.planSecrets(envResult.env, envResult.vars, prepared.vars, prepared.request);
    return {
      requestId: req.id,
      secrets,
      targets: [{
        caseKey: req.id,
        request: prepared.request,
        vars: prepared.vars,
        col,
        previewUrl: previewResolvedUrl(prepared.request.url, prepared.vars),
        confirmUrls: confirmationTargets(prepared.request, prepared.vars)
      }]
    };
  }

  private async planDraft(draft: StagedDraft, input: RunRequestInput): Promise<{ error: string } | {
    targets: PlannedSend[];
    secrets: string[];
    draftId: string;
  }> {
    const col = this.deps.store.findCollection(draft.collectionId);
    const envResult = await resolveRunEnvironment(col, input.env, {
      environments: this.deps.store.environments,
      secretGet: this.deps.secretGet,
      resolveVars: this.deps.resolveVars
    });
    if ('error' in envResult) return envResult;
    const inputs = draft.inputs.map(item => {
      const override = input.variables?.[item.key] ?? input.pathParams?.[item.key];
      return override === undefined ? item : { ...item, value: override };
    });
    const secrets: string[] = [];
    for (const item of inputs) {
      if (!item.secret) continue;
      const value = effectiveInput(item);
      if (value) secrets.push(value);
    }
    const targets: PlannedSend[] = [];
    for (const working of draft.cases) {
      const auth = await this.authForRun(working.authRef);
      collectAuthSecrets(auth.auth, secrets);
      const materialized = materializeCase(working, inputs, draft.bundleId, true, auth.auth);
      if (working.existingRequestId) {
        const saved = this.deps.store.findRequest(working.existingRequestId);
        if (saved?.req.extracts && !materialized.request.extracts) {
          materialized.request.extracts = saved.req.extracts.map(item => ({ ...item }));
        }
      }
      const prepared = prepareSendable(col, materialized.request, envResult.vars, input, envResult.env);
      secrets.push(...await this.planSecrets(envResult.env, envResult.vars, prepared.vars, prepared.request));
      targets.push({
        caseKey: working.caseKey,
        request: prepared.request,
        vars: prepared.vars,
        col,
        previewUrl: previewResolvedUrl(prepared.request.url, prepared.vars),
        confirmUrls: confirmationTargets(prepared.request, prepared.vars)
      });
    }
    if (!targets.length) return { error: 'Draft has no requests.' };
    return { draftId: draft.draftId, secrets, targets };
  }

  private async planSecrets(
    env: TLEnvironment | undefined,
    original: Map<string, string>,
    used: Map<string, string>,
    req: TLRequest
  ): Promise<string[]> {
    const secrets: string[] = [];
    for (const key of secretKeysForEnv(env)) {
      const prior = original.get(key);
      const value = used.get(key);
      if (prior) secrets.push(prior);
      if (value && value !== prior) secrets.push(value);
    }
    secrets.push(...headerSecretValues(req));
    secrets.push(...literalAuthSecrets(req.auth));
    secrets.push(...authFieldSecrets(req.auth, used));
    secrets.push(...await materializedAuthSecrets(req.auth, this.deps.secretGet));
    return secrets;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

function confirmationLines(target: PlannedSend, secrets: string[]): string[] {
  const urls = target.confirmUrls.length ? target.confirmUrls : [target.previewUrl];
  return urls.map((url, index) => {
    const shown = scrubSecretValues(url, secrets);
    return index === 0 ? `${target.request.method} ${shown}` : `OAuth ${shown}`;
  });
}

function requestCount(col: TLCollection): number {
  let n = 0;
  walkRequests(col, () => { n += 1; });
  return n;
}

function tenantInfo(env: TLEnvironment | undefined): { key: string; secret: boolean; value?: string } | null {
  if (!env) return null;
  const secret = (env.secretVariables || []).find(item => /tenant/i.test(item.key));
  if (secret) return { key: secret.key, secret: true };
  const variable = (env.variables || []).find(item => /^(tenant|tenantId|tenant_id)$/i.test(item.key));
  if (!variable) return null;
  if (variable.isSecret) return { key: variable.key, secret: true };
  return { key: variable.key, secret: false, value: variable.value };
}

function savedUrl(store: Store, requestId: string | undefined): string | null {
  if (!requestId) return null;
  return store.findRequest(requestId)?.req.url ?? null;
}

function proposalPreview(proposal: AgentProposal | undefined): { url: string; method: string; bodyText: string } | null {
  if (!proposal) return null;
  return { url: proposal.url, method: proposal.method, bodyText: proposal.bodyText };
}

function diffAgainstProposal(working: WorkingCase): string[] {
  if (!working.agentProposal) return [];
  const fields: string[] = [];
  const proposal = working.agentProposal;
  if (working.url !== proposal.url) fields.push('url');
  if (working.method !== proposal.method) fields.push('method');
  if (working.name !== proposal.name) fields.push('name');
  if (working.bodyText !== proposal.bodyText || working.bodyMode !== proposal.bodyMode) fields.push('body');
  if ((working.authRef || '') !== (proposal.authRef || '')) fields.push('authRef');
  if (formatKv(working.headers) !== formatKv(proposal.headers)) fields.push('headers');
  if (formatKv(working.query) !== formatKv(proposal.query)) fields.push('query');
  return fields;
}

function collectAuthSecrets(auth: AuthConfig, secrets: string[]): void {
  secrets.push(...literalAuthSecrets(auth));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function scrubResult(result: RedactedRunResult, secrets: string[]): RedactedRunResult {
  try {
    return JSON.parse(redactText(JSON.stringify(result), secrets)) as RedactedRunResult;
  } catch {
    return result;
  }
}
