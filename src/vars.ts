import { TLEnvironment, KV } from './models';

export interface ResolvedVars {
  env: TLEnvironment | undefined;
  vars: Map<string, string>;
}

/**
 * Resolution order (later wins):
 *   collection envs -> active environment -> $dynamic variables
 * Dynamic variables ($guid, $timestamp, $isoTimestamp, $randomInt) are computed at send time.
 */
export class VarEngine {
  private fixed?: Map<string, string>;

  /** Engine bound to an explicit map — used by the collection runner for per-run session vars. */
  static withStaticMap(vars: Map<string, string>): VarEngine {
    const e = new VarEngine(() => [], async () => undefined, () => null);
    e.fixed = vars;
    return e;
  }

  constructor(
    private getEnvs: () => TLEnvironment[],
    private secretGet: (refId: string) => Promise<string | undefined>,
    private activeEnvironmentId: () => string | null
  ) {}

  async resolve(collectionEnvIds?: string[] | null): Promise<ResolvedVars> {
    if (this.fixed) return { env: undefined, vars: this.fixed };
    const vars = new Map<string, string>();
    let env: TLEnvironment | undefined;
    if (collectionEnvIds && collectionEnvIds.length) {
      env = this.getEnvs().find(e => e.id === collectionEnvIds[0]);
    }
    if (!env) {
      const activeId = this.activeEnvironmentId();
      env = this.getEnvs().find(e => e.id === activeId);
    }
    if (env) {
      for (const v of env.variables) {
        if (v.enabled !== false && v.key) vars.set(v.key, v.value);
      }
      // secrets from SecretStorage
      for (const s of env.secretVariables || []) {
        try {
          const val = await this.secretGet(s.id);
          if (val !== undefined) vars.set(s.key, val);
          else vars.set(s.key, '');
        } catch {
          /* ignore */
        }
      }
    }
    return { env, vars };
  }

  /** Names still wrapped in {{ }} after substitution. Dynamic hints are not unknown. */
  static undefinedNames(input: string, vars: Map<string, string>): string[] {
    const engine = new VarEngine(() => [], async () => undefined, () => null);
    const resolved = engine.substitute(input || '', vars);
    const names: string[] = [];
    const seen = new Set<string>();
    const re = /\{\{\s*([\w.$-]+)\s*\}\}/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(resolved))) {
      if (seen.has(match[1])) continue;
      seen.add(match[1]);
      names.push(match[1]);
    }
    return names;
  }

  /** Substitute {{var}} occurrences; unknown vars left as-is. */
  substitute(input: string, vars: Map<string, string>): string {
    return input.replace(/\{\{\s*([\w.$-]+)\s*\}\}/g, (m, name) => {
      const dynamic = dynamicVar(name);
      if (dynamic !== undefined) return dynamic;
      const v = vars.get(name);
      return v === undefined ? m : v;
    });
  }

  substituteAll(items: KV[] | undefined, vars: Map<string, string>): KV[] {
    return (items || []).map(kv => ({
      ...kv,
      key: this.substitute(String(kv.key ?? ''), vars),
      value: this.substitute(String(kv.value ?? ''), vars)
    }));
  }

  static DYNAMIC_HINTS = ['$guid', '$timestamp', '$isoTimestamp', '$randomInt'];
}

function dynamicVar(name: string): string | undefined {
  switch (name) {
    case '$guid': return uuidv4();
    case '$timestamp': return String(Math.floor(Date.now() / 1000));
    case '$isoTimestamp': return new Date().toISOString();
    case '$randomInt': return String(Math.floor(Math.random() * 1000));
    default: return undefined;
  }
}

function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
