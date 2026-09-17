// Thunder Pro — Solo Pro license manager (LemonSqueezy + offline grace).
// VS Code-dependent wrapper + vscode-free validation helpers reused by the CLI.

import * as vscode from 'vscode';
import { validateViaWorker, validateOfflineDevKey } from './licenseCore';

export type { WorkerValidation } from './licenseCore';
export { validateViaWorker, validateOfflineDevKey };

export type LicenseTier = 'free' | 'trial' | 'pro';

export interface LicenseState {
  tier: LicenseTier;
  email?: string;
  daysLeft?: number;
  cachedAt: number;
  lastCheck: number;
  offline?: boolean;
}

export const LICENSE_SECRET_KEY = 'thunderpro.license';
const LICENSE_CACHE_KEY = 'thunderpro.licenseCache';
const TRIAL_START_KEY = 'thunderpro.trialStart';
const INSTANCE_ID_KEY = 'thunderpro.instanceId';

export const GRACE_MS = 7 * 24 * 3600 * 1000;
export const TRIAL_DAYS = 30;

export function getWorkerUrl(): string {
  const cfg = vscode.workspace.getConfiguration('thunderPro');
  return (cfg.get<string>('licenseWorkerUrl') || '').trim();
}

export function getConfiguredKey(): string {
  const cfg = vscode.workspace.getConfiguration('thunderPro');
  return (cfg.get<string>('licenseKey') || '').trim();
}

async function ensureInstanceId(ctx: vscode.ExtensionContext): Promise<string> {
  let id = ctx.globalState.get<string>(INSTANCE_ID_KEY);
  if (!id) {
    id = `tp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await ctx.globalState.update(INSTANCE_ID_KEY, id);
  }
  return id;
}

async function getTrialStart(ctx: vscode.ExtensionContext): Promise<number> {
  let start = ctx.globalState.get<number>(TRIAL_START_KEY);
  if (!start) {
    start = Date.now();
    await ctx.globalState.update(TRIAL_START_KEY, start);
  }
  return start;
}

export async function getTrialDaysLeft(ctx: vscode.ExtensionContext): Promise<number> {
  const start = await getTrialStart(ctx);
  const elapsed = Date.now() - start;
  const left = Math.ceil(TRIAL_DAYS - elapsed / (24 * 3600 * 1000));
  return Math.max(0, left);
}

// ---------------- vscode-free worker validation (also used by CLI) ----------------
// (moved to ./licenseCore; re-exported above for backward compatibility)

// ---------------- extension state ----------------

function readCache(ctx: vscode.ExtensionContext): LicenseState | undefined {
  return ctx.globalState.get<LicenseState>(LICENSE_CACHE_KEY);
}

async function writeCache(ctx: vscode.ExtensionContext, state: LicenseState): Promise<void> {
  await ctx.globalState.update(LICENSE_CACHE_KEY, state);
}

export async function loadLicenseState(ctx: vscode.ExtensionContext): Promise<LicenseState> {
  const storedKey = (await ctx.secrets.get(LICENSE_SECRET_KEY)) || getConfiguredKey();

  // No key -> trial or free
  if (!storedKey) {
    const daysLeft = await getTrialDaysLeft(ctx);
    const state: LicenseState = daysLeft > 0
      ? { tier: 'trial', daysLeft, cachedAt: Date.now(), lastCheck: Date.now() }
      : { tier: 'free', daysLeft: 0, cachedAt: Date.now(), lastCheck: Date.now() };
    await writeCache(ctx, state);
    return state;
  }

  const workerUrl = getWorkerUrl();
  const instanceId = await ensureInstanceId(ctx);

  // No worker configured -> dev-key offline check + grace from cache
  if (!workerUrl) {
    const dev = validateOfflineDevKey(storedKey);
    if (dev?.valid) {
      const state: LicenseState = { tier: 'pro', email: dev.email, cachedAt: Date.now(), lastCheck: Date.now() };
      await writeCache(ctx, state);
      return state;
    }
    // Fall back to cached pro state within grace, else trial/free
    const cached = readCache(ctx);
    if (cached?.tier === 'pro' && Date.now() - cached.lastCheck < GRACE_MS) {
      return { ...cached, offline: true };
    }
    const daysLeft = await getTrialDaysLeft(ctx);
    const state: LicenseState = daysLeft > 0
      ? { tier: 'trial', daysLeft, cachedAt: Date.now(), lastCheck: Date.now(), offline: true }
      : { tier: 'free', daysLeft: 0, cachedAt: Date.now(), lastCheck: Date.now(), offline: true };
    await writeCache(ctx, state);
    return state;
  }

  // Online validation
  const result = await validateViaWorker(workerUrl, 'validate', storedKey, instanceId);
  if (result.valid) {
    const state: LicenseState = {
      tier: result.tier || 'pro',
      email: result.email,
      cachedAt: Date.now(),
      lastCheck: Date.now()
    };
    await writeCache(ctx, state);
    return state;
  }

  // Network/server error -> grace from cache if fresh
  const cached = readCache(ctx);
  const looksOffline = /timeout|fetch failed|network|ECONN/i.test(result.error || '');
  if (cached?.tier === 'pro' && (looksOffline || Date.now() - cached.lastCheck < GRACE_MS)) {
    return { ...cached, offline: true };
  }
  // Invalid key -> trial/free (do not delete key; let user fix it)
  const daysLeft = await getTrialDaysLeft(ctx);
  const state: LicenseState = daysLeft > 0
    ? { tier: 'trial', daysLeft, cachedAt: Date.now(), lastCheck: Date.now() }
    : { tier: 'free', daysLeft: 0, cachedAt: Date.now(), lastCheck: Date.now() };
  await writeCache(ctx, state);
  return state;
}

export async function activateLicense(
  ctx: vscode.ExtensionContext,
  licenseKey: string
): Promise<{ ok: boolean; state: LicenseState; message: string }> {
  const key = licenseKey.trim();
  if (!key) return { ok: false, state: await loadLicenseState(ctx), message: 'License key is empty.' };

  const workerUrl = getWorkerUrl();
  const instanceId = await ensureInstanceId(ctx);

  if (!workerUrl) {
    const dev = validateOfflineDevKey(key);
    if (!dev?.valid) {
      return {
        ok: false,
        state: await loadLicenseState(ctx),
        message: 'No license server configured. Set thunderPro.licenseWorkerUrl, or use a TL-TEST-* key for local dev.'
      };
    }
    await ctx.secrets.store(LICENSE_SECRET_KEY, key);
    const state: LicenseState = { tier: 'pro', email: dev.email, cachedAt: Date.now(), lastCheck: Date.now() };
    await writeCache(ctx, state);
    return { ok: true, state, message: 'Pro license activated (local dev key).' };
  }

  const result = await validateViaWorker(workerUrl, 'activate', key, instanceId);
  if (!result.valid) {
    return { ok: false, state: await loadLicenseState(ctx), message: result.error || 'Invalid license key.' };
  }
  await ctx.secrets.store(LICENSE_SECRET_KEY, key);
  const state: LicenseState = {
    tier: result.tier || 'pro',
    email: result.email,
    cachedAt: Date.now(),
    lastCheck: Date.now()
  };
  await writeCache(ctx, state);
  return { ok: true, state, message: result.email ? `Pro activated for ${result.email}.` : 'Pro license activated.' };
}

export async function deactivateLicense(ctx: vscode.ExtensionContext): Promise<LicenseState> {
  const storedKey = await ctx.secrets.get(LICENSE_SECRET_KEY);
  const workerUrl = getWorkerUrl();
  if (storedKey && workerUrl) {
    const instanceId = await ensureInstanceId(ctx);
    await validateViaWorker(workerUrl, 'deactivate', storedKey, instanceId).catch(() => null);
  }
  await ctx.secrets.delete(LICENSE_SECRET_KEY);
  // Clear settings key too so secrets don't fight config
  await vscode.workspace.getConfiguration('thunderPro').update('licenseKey', '', vscode.ConfigurationTarget.Global).then(
    () => undefined,
    () => undefined
  );
  return loadLicenseState(ctx);
}

export function isProState(state: LicenseState): boolean {
  return state.tier === 'pro' || state.tier === 'trial';
}

export async function requirePro(
  ctx: vscode.ExtensionContext,
  getState: () => LicenseState,
  feature: string
): Promise<boolean> {
  if (isProState(getState())) return true;
  const choice = await vscode.window.showInformationMessage(
    `${feature} is a Thunder Pro Pro feature. Start a free trial or activate your license.`,
    'Activate License',
    'Learn More'
  );
  if (choice === 'Activate License') {
    void vscode.commands.executeCommand('thunderPro.activateLicense');
  } else if (choice === 'Learn More') {
    void vscode.env.openExternal(vscode.Uri.parse('https://github.com/kienvo/thunder-pro#free-vs-pro'));
  }
  void ctx;
  return false;
}
