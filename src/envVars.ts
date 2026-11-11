// Shared environment variable names. Each environment keeps its own values.

import { EnvironmentKV, SecretEntry, TLEnvironment, genId } from './models';

export interface EnvironmentVariableDraft {
  /** Key this row had when the editor loaded it. Empty for a new row. */
  originalKey: string;
  key: string;
  value: string;
  enabled: boolean;
  isSecret: boolean;
}

export function variableKeys(env: TLEnvironment): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const v of env.variables || []) {
    if (!v.key || seen.has(v.key)) continue;
    seen.add(v.key);
    keys.push(v.key);
  }
  for (const s of env.secretVariables || []) {
    if (!s.key || seen.has(s.key)) continue;
    seen.add(s.key);
    keys.push(s.key);
  }
  return keys;
}

/** Rows the environment Variables editor renders. Secret values stay out of the webview until Reveal. */
export interface VariablePanelRow {
  key: string;
  value: string;
  enabled: boolean;
  isSecret: boolean;
  refId: string;
}

export function variablePanelRows(env: TLEnvironment): VariablePanelRow[] {
  return [
    ...(env.variables || []).filter(v => v.key && !v.isSecret).map(v => ({
      key: v.key,
      value: v.value ?? '',
      enabled: v.enabled !== false,
      isSecret: false,
      refId: ''
    })),
    ...(env.secretVariables || []).filter(s => s.key).map(s => {
      const variable = (env.variables || []).find(v => v.key === s.key);
      return {
        key: s.key,
        value: '',
        enabled: variable ? variable.enabled !== false : true,
        isSecret: true,
        refId: s.id
      };
    })
  ];
}

function hasKey(env: TLEnvironment, key: string): boolean {
  if ((env.variables || []).some(v => v.key === key)) return true;
  return (env.secretVariables || []).some(s => s.key === key);
}

function keySet(env: TLEnvironment): Set<string> {
  return new Set(variableKeys(env));
}

function isSecretKey(env: TLEnvironment, key: string): boolean {
  const variable = (env.variables || []).find(v => v.key === key);
  if (variable) return !!variable.isSecret;
  return (env.secretVariables || []).some(s => s.key === key);
}

/** True when every environment that has the key stores it as a secret. */
function secretEverywhere(environments: TLEnvironment[], key: string): boolean {
  let found = false;
  for (const env of environments) {
    if (!hasKey(env, key)) continue;
    found = true;
    if (!isSecretKey(env, key)) return false;
  }
  return found;
}

function pushBlank(env: TLEnvironment, key: string, isSecret: boolean, enabled = true): boolean {
  if (!key || hasKey(env, key)) return false;
  env.variables = env.variables || [];
  if (isSecret) {
    env.variables.push({ key, value: '', enabled, isSecret: true });
    env.secretVariables = env.secretVariables || [];
    env.secretVariables.push({ id: genId(), key });
  } else {
    env.variables.push({ key, value: '', enabled });
  }
  return true;
}

function renameKeys(env: TLEnvironment, renameMap: Map<string, string>): void {
  const variables = env.variables || [];
  const plannedVars = variables.map(v => ({ v, key: renameMap.get(v.key) || v.key }));
  for (const item of plannedVars) item.v.key = item.key;
  const secrets = env.secretVariables || [];
  const plannedSecrets = secrets.map(s => ({ s, key: renameMap.get(s.key) || s.key }));
  for (const item of plannedSecrets) item.s.key = item.key;
}

const SECRET_NAME = /(token|secret|password|passwd|authorization|api[-_]?key|credential)/i;

export interface ScriptWriteResult {
  secretWrites: { id: string; value: string }[];
  secretDeletes: string[];
}

/**
 * Persist pm.environment.set / unset onto one environment.
 * Secret keys (already secret, or a new key whose name looks secret) go to SecretStorage.
 * unset removes the shared variable name from every environment.
 */
export function applyScriptEnvironmentWrites(
  environments: TLEnvironment[],
  envId: string,
  setVars: Record<string, string>,
  unsetVars: string[]
): ScriptWriteResult {
  const env = environments.find(item => item.id === envId);
  const secretWrites: { id: string; value: string }[] = [];
  const secretDeletes: string[] = [];
  if (!env) return { secretWrites, secretDeletes };

  const unset = new Set((unsetVars || []).filter(key => key && !Object.prototype.hasOwnProperty.call(setVars || {}, key)));
  if (unset.size) {
    for (const other of environments) {
      for (const secret of other.secretVariables || []) {
        if (unset.has(secret.key)) secretDeletes.push(secret.id);
      }
      dropKeys(other, unset);
      other.updatedAt = Date.now();
    }
  }

  for (const [key, value] of Object.entries(setVars || {})) {
    if (!key) continue;
    const exists = hasKey(env, key);
    const asSecret = exists ? isSecretKey(env, key) : SECRET_NAME.test(key);
    if (asSecret) {
      let entry = (env.secretVariables || []).find(secret => secret.key === key);
      if (!entry) {
        entry = { id: genId(), key };
        env.secretVariables = env.secretVariables || [];
        env.secretVariables.push(entry);
      }
      const row = (env.variables || []).find(variable => variable.key === key);
      if (row) {
        row.value = '';
        row.isSecret = true;
        row.enabled = row.enabled !== false;
      } else {
        env.variables = env.variables || [];
        env.variables.push({ key, value: '', enabled: true, isSecret: true });
      }
      secretWrites.push({ id: entry.id, value: String(value) });
    } else {
      const row = (env.variables || []).find(variable => variable.key === key);
      if (row) row.value = String(value);
      else {
        env.variables = env.variables || [];
        env.variables.push({ key, value: String(value), enabled: true });
      }
    }
  }

  alignEnvironmentVariableKeys(environments);
  env.updatedAt = Date.now();
  return { secretWrites, secretDeletes };
}

function dropKeys(env: TLEnvironment, keys: Set<string>): void {
  if (!keys.size) return;
  env.variables = (env.variables || []).filter(v => !keys.has(v.key));
  if (env.secretVariables) env.secretVariables = env.secretVariables.filter(s => !keys.has(s.key));
}

/**
 * Give every environment the union of variable names.
 * Missing keys are added with an empty value; existing values are left alone.
 * Returns true when any environment changed.
 */
export function alignEnvironmentVariableKeys(environments: TLEnvironment[]): boolean {
  const order: string[] = [];
  const seen = new Set<string>();
  for (const env of environments) {
    for (const key of variableKeys(env)) {
      if (seen.has(key)) continue;
      seen.add(key);
      order.push(key);
    }
  }
  let changed = false;
  for (const key of order) {
    const asSecret = secretEverywhere(environments, key);
    for (const env of environments) {
      if (!pushBlank(env, key, asSecret, true)) continue;
      env.updatedAt = Date.now();
      changed = true;
    }
  }
  return changed;
}

function normalizeDrafts(drafts: EnvironmentVariableDraft[]): EnvironmentVariableDraft[] {
  const list: EnvironmentVariableDraft[] = [];
  const indexByKey = new Map<string, number>();
  for (const row of drafts) {
    const key = (row?.key ?? '').trim();
    if (!key) continue;
    const draft: EnvironmentVariableDraft = {
      originalKey: (row.originalKey ?? '').trim(),
      key,
      value: row.isSecret ? '' : String(row.value ?? ''),
      enabled: row.enabled !== false,
      isSecret: !!row.isSecret
    };
    const at = indexByKey.get(key);
    if (at === undefined) {
      indexByKey.set(key, list.length);
      list.push(draft);
      continue;
    }
    const prev = list[at];
    // Two existing rows renamed onto one name: keep both until rename resolution.
    if (prev.originalKey && draft.originalKey && prev.originalKey !== draft.originalKey) {
      list.push(draft);
      continue;
    }
    list[at] = {
      originalKey: prev.originalKey || draft.originalKey,
      key,
      value: draft.value,
      enabled: draft.enabled,
      isSecret: draft.isSecret
    };
  }
  return list;
}

function toKV(row: EnvironmentVariableDraft): EnvironmentKV {
  const kv: EnvironmentKV = {
    key: row.key,
    value: row.isSecret ? '' : row.value,
    enabled: row.enabled !== false
  };
  if (row.isSecret) kv.isSecret = true;
  return kv;
}

/**
 * Apply an editor save from one environment.
 * New keys are added to every environment (blank except on the editor).
 * Deleted keys are removed everywhere. Renames keep each environment's value.
 * Values and the enabled flag are written only on the environment being saved.
 *
 * `loadedKeys` is the set of names the editor was showing. Names that appeared
 * on the environment after the editor loaded are preserved, not deleted.
 * Omit it to treat the draft list as the full key set.
 */
export function applyEnvironmentVariableDrafts(
  environments: TLEnvironment[],
  envId: string,
  drafts: EnvironmentVariableDraft[],
  secretVariables: SecretEntry[],
  loadedKeys?: string[]
): void {
  const env = environments.find(e => e.id === envId);
  if (!env) return;

  const cleaned = normalizeDrafts(drafts);
  const oldKeys = keySet(env);
  const allKeys = new Set<string>();
  for (const e of environments) for (const key of variableKeys(e)) allKeys.add(key);

  const candidates = cleaned.filter(row => row.originalKey && row.originalKey !== row.key && oldKeys.has(row.originalKey));
  const bySource = new Map<string, EnvironmentVariableDraft>();
  for (const row of candidates) {
    if (bySource.has(row.originalKey)) {
      row.key = row.originalKey;
      continue;
    }
    bySource.set(row.originalKey, row);
  }
  const byTarget = new Map<string, EnvironmentVariableDraft>();
  for (const row of [...bySource.values()]) {
    const prev = byTarget.get(row.key);
    if (prev) {
      row.key = row.originalKey;
      bySource.delete(row.originalKey);
      continue;
    }
    byTarget.set(row.key, row);
  }
  const sources = new Set(bySource.keys());
  const renameMap = new Map<string, string>();
  for (const row of bySource.values()) {
    if (allKeys.has(row.key) && !sources.has(row.key)) {
      row.key = row.originalKey;
      continue;
    }
    renameMap.set(row.originalKey, row.key);
  }

  const kept = new Set<string>();
  const additions: EnvironmentVariableDraft[] = [];
  for (const row of cleaned) {
    if (row.originalKey && oldKeys.has(row.originalKey)) kept.add(row.originalKey);
    else additions.push(row);
  }

  const loaded = loadedKeys ? new Set(loadedKeys) : null;
  const deleteFrom = loaded ? [...loaded] : [...oldKeys];
  const toDelete = new Set(deleteFrom.filter(key => oldKeys.has(key) && !kept.has(key) && !renameMap.has(key)));

  for (const other of environments) {
    if (other.id === envId) continue;
    renameKeys(other, renameMap);
    dropKeys(other, toDelete);
    for (const row of additions) {
      if (pushBlank(other, row.key, row.isSecret, row.enabled !== false)) other.updatedAt = Date.now();
    }
  }

  const draftKeys = new Set(cleaned.map(row => row.key));
  const nextVars = cleaned.map(toKV);
  const nextSecrets = secretVariables.map(s => ({ ...s }));
  const nextSecretKeys = new Set(nextSecrets.map(s => s.key));
  if (loaded) {
    for (const variable of env.variables || []) {
      if (!variable.key || loaded.has(variable.key) || draftKeys.has(variable.key) || renameMap.has(variable.key)) continue;
      nextVars.push(variable);
    }
    for (const secret of env.secretVariables || []) {
      if (!secret.key || loaded.has(secret.key) || nextSecretKeys.has(secret.key) || renameMap.has(secret.key)) continue;
      nextSecrets.push(secret);
    }
  }
  env.variables = nextVars;
  env.secretVariables = nextSecrets;

  alignEnvironmentVariableKeys(environments);
}

/**
 * A full variable-list replacement on one environment (not an in-place edit).
 * Added names are created blank on the other environments. Removed names are
 * deleted everywhere. A pure value change does not touch other environments.
 */
export function propagateReplacedVariableKeys(
  environments: TLEnvironment[],
  previous: TLEnvironment,
  next: TLEnvironment
): void {
  if (previous === next) return;
  const prevKeys = keySet(previous);
  const nextKeys = keySet(next);
  const removed = new Set([...prevKeys].filter(key => !nextKeys.has(key)));
  for (const other of environments) {
    if (other.id === previous.id) continue;
    if (removed.size) {
      dropKeys(other, removed);
      other.updatedAt = Date.now();
    }
    for (const key of nextKeys) {
      if (prevKeys.has(key)) continue;
      if (pushBlank(other, key, isSecretKey(next, key), true)) other.updatedAt = Date.now();
    }
  }
}
