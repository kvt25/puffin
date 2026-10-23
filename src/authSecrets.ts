// Auth secrets are {{environment variables}} or SecretStorage refs.
// A typed secret is replaced with secret:<id> before puffin-data.json is written.

import { AuthConfig, TLCollection, TLEnvironment, TLFolder, isFolder, genId } from './models';

export const SECRET_REF_PREFIX = 'secret:';

const REF_RE = /^secret:([A-Za-z0-9_-]+)$/;
const ENV_RE = /^\{\{\s*[\w.$-]+\s*\}\}$/;

export interface AuthSecretVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
}

export function secretRefId(value: string | undefined): string | undefined {
  const match = REF_RE.exec((value || '').trim());
  return match ? match[1] : undefined;
}

export function isEnvReference(value: string | undefined): boolean {
  return ENV_RE.test((value || '').trim());
}

/** Resolve a secret:<id> field. Other values, including {{vars}}, are returned unchanged. */
export async function materializeSecret(
  raw: string | undefined,
  secretGet?: (id: string) => Promise<string | undefined>
): Promise<string> {
  const text = raw ?? '';
  const id = secretRefId(text);
  if (!id) return text;
  if (!secretGet) return '';
  return (await secretGet(id)) ?? '';
}

export async function liftAuthSecrets(auth: AuthConfig | undefined, vault: AuthSecretVault): Promise<void> {
  if (!auth) return;
  for (const field of secretFields(auth)) {
    const value = field.get();
    if (!value || !value.trim()) continue;
    if (isEnvReference(value) || secretRefId(value)) continue;
    const id = genId();
    await vault.set(id, value);
    field.set(`${SECRET_REF_PREFIX}${id}`);
  }
}

export async function liftPersistedAuthSecrets(
  data: { collections: TLCollection[]; environments: TLEnvironment[] },
  vault: AuthSecretVault
): Promise<void> {
  const pending: AuthConfig[] = [];
  for (const env of data.environments || []) if (env.auth) pending.push(env.auth);
  for (const col of data.collections || []) {
    if (col.auth) pending.push(col.auth);
    collectTreeAuth(col.root, pending);
  }
  for (const auth of pending) await liftAuthSecrets(auth, vault);
}

function collectTreeAuth(folder: TLFolder | undefined, out: AuthConfig[]): void {
  if (!folder) return;
  if (folder.auth) out.push(folder.auth);
  for (const child of folder.children || []) {
    if (isFolder(child)) collectTreeAuth(child, out);
    else if ((child as { auth?: AuthConfig }).auth) out.push((child as { auth?: AuthConfig }).auth!);
  }
}

interface SecretField { get(): string | undefined; set(value: string): void }

function secretFields(auth: AuthConfig): SecretField[] {
  const fields: SecretField[] = [];
  const add = (get: () => string | undefined, set: (value: string) => void) => fields.push({ get, set });
  if (auth.basic) add(() => auth.basic?.password, value => { if (auth.basic) auth.basic.password = value; });
  if (auth.bearer) add(() => auth.bearer?.token, value => { if (auth.bearer) auth.bearer.token = value; });
  if (auth.oauth2) {
    add(() => auth.oauth2?.clientSecret, value => { if (auth.oauth2) auth.oauth2.clientSecret = value; });
    add(() => auth.oauth2?.password, value => { if (auth.oauth2) auth.oauth2.password = value; });
  }
  if (auth.hawk) add(() => auth.hawk?.authKey, value => { if (auth.hawk) auth.hawk.authKey = value; });
  if (auth.digest) add(() => auth.digest?.password, value => { if (auth.digest) auth.digest.password = value; });
  if (auth.ntlm) add(() => auth.ntlm?.password, value => { if (auth.ntlm) auth.ntlm.password = value; });
  if (auth.awssigv4) {
    add(() => auth.awssigv4?.secretAccessKey, value => { if (auth.awssigv4) auth.awssigv4.secretAccessKey = value; });
    add(() => auth.awssigv4?.sessionToken, value => { if (auth.awssigv4) auth.awssigv4.sessionToken = value; });
  }
  return fields;
}
