// Thunder Pro — license validation core (vscode-free, shared by extension + CLI).
// The extension wraps this with SecretStorage caching in src/license.ts.

export type LicenseTierCore = 'free' | 'trial' | 'pro';

export interface WorkerValidation {
  valid: boolean;
  tier?: LicenseTierCore;
  email?: string;
  error?: string;
}

export async function validateViaWorker(
  workerUrl: string,
  action: 'validate' | 'activate' | 'deactivate',
  licenseKey: string,
  instanceId: string,
  timeoutMs = 8000
): Promise<WorkerValidation> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${workerUrl.replace(/\/$/, '')}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ licenseKey, instanceId }),
      signal: ctrl.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { valid: false, error: `License server ${res.status}: ${text.slice(0, 200)}` };
    }
    return (await res.json()) as WorkerValidation;
  } catch (e: any) {
    return { valid: false, error: e?.name === 'AbortError' ? 'License server timeout' : String(e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

/** Dev/offline fallback when no worker is configured: accept TL-TEST-* keys as Pro. */
export function validateOfflineDevKey(licenseKey: string): WorkerValidation | null {
  if (/^TL-TEST-/i.test(licenseKey.trim())) {
    return { valid: true, tier: 'pro', email: 'dev@localhost' };
  }
  return null;
}
