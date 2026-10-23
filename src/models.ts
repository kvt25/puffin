// Puffin — shared data model

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'TRACE';

export const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'];

export interface KV {
  key: string;
  value: string;
  enabled?: boolean;
}

export type BodyMode = 'none' | 'json' | 'text' | 'xml' | 'form' | 'binary' | 'graphql' | 'multipart';
export type AuthType = 'none' | 'inherit' | 'basic' | 'bearer' | 'oauth2' | 'hawk' | 'digest' | 'ntlm' | 'awssigv4';

/** One part of a multipart/form-data body. A non-empty filePath makes it a file field. */
export interface MultipartPart {
  key: string;
  value?: string;
  filePath?: string;
  contentType?: string;
  enabled?: boolean;
}

export interface RequestBody {
  mode: BodyMode;
  text?: string;        // json / text / xml / graphql payload
  form?: KV[];          // x-www-form-urlencoded rows
  multipart?: MultipartPart[];
  binaryPath?: string;  // file path for binary uploads
}

export interface OAuth2Config {
  grantType: 'authorization_code' | 'client_credentials' | 'password';
  accessTokenUrl: string;
  refreshTokenUrl?: string;
  authorizationUrl?: string; // auth code flow only
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  /** Optional audience (Auth0 and similar token endpoints). */
  audience?: string;
  username?: string;
  password?: string;
  /**
   * authorization_code redirect. `loopback` is a local HTTP callback.
   * `vscode` completes through the extension URI handler. Default loopback.
   * PKCE (S256) is always used for authorization_code.
   */
  redirect?: 'loopback' | 'vscode';
}

export interface AwsSigV4Config {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
}

export interface HawkConfig {
  authId: string;
  authKey: string;
  algorithm: 'sha256' | 'sha1';
  user?: string;
}

export interface AuthConfig {
  type: AuthType;
  basic?: { username: string; password: string };
  bearer?: { token: string };
  oauth2?: OAuth2Config;
  awssigv4?: AwsSigV4Config;
  hawk?: HawkConfig;
  digest?: { username: string; password: string };
  ntlm?: { username: string; password: string; domain?: string; workstation?: string };
}

export interface Script {
  name?: string;
  code: string;
}

/** Links a saved request back to an agent draft case so re-staging updates it. */
export interface AgentRequestLink {
  bundleId: string;
  caseKey: string;
}

export type ExtractScope = 'environment' | 'collection';
export type ExtractSource = 'json' | 'header';

/**
 * Copies one response value into a variable after every send.
 * `path` is a JSON path (dot/bracket or JSON Pointer) or a header name.
 * Older data files omit this field; readers treat that as no rules.
 */
export interface ResponseExtract {
  id: string;
  enabled?: boolean;
  name: string;
  scope: ExtractScope;
  source: ExtractSource;
  path: string;
}

/** Declarative check saved on the request. A status row or a JSON Pointer check. */
export interface RequestAssertion {
  enabled?: boolean;
  /** When set, the row expects this HTTP status. */
  status?: number;
  pointer?: string;
  op?: 'exists' | 'type' | 'equals';
  type?: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';
  value?: unknown;
}

/** Pinned response stored in the collection file. Body is capped. */
export interface SavedExample {
  id: string;
  name: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  createdAt: number;
}

/**
 * Known-good response for the editor Diff view and `puffin run --snapshot`.
 * `headers` holds only the names selected for comparison. Body is capped.
 */
export interface ResponseSnapshot {
  status: number;
  headers: Record<string, string>;
  body: string;
  pinnedAt: number;
}

export const EXAMPLE_BODY_CAP = 64_000;
export const EXAMPLE_MAX_COUNT = 8;

export interface TLRequest {
  id: string;
  kind?: 'request';
  name: string;
  method: HttpMethod;
  url: string;
  headers: KV[];
  queryParams?: KV[];
  body?: RequestBody;
  auth?: AuthConfig;
  scripts?: { preRequest?: Script[]; test?: Script[] };
  /** Present after an agent draft is applied. Unknown to older builds and ignored by them. */
  agent?: AgentRequestLink;
  /** No-code checks. Evaluated on send, in the runner, and by `puffin run`. */
  assertions?: RequestAssertion[];
  /** No-code response chaining. Refreshed on send, in folder runs, and by `puffin run`. */
  extracts?: ResponseExtract[];
  /** Named responses pinned from the editor. */
  examples?: SavedExample[];
  /** Known-good response compared by the Diff view and `puffin run --snapshot`. */
  snapshot?: ResponseSnapshot;
  /** JSONPath globs skipped on body compare. `$.data[*].id` skips that field at every index. */
  snapshotIgnore?: string[];
  /**
   * Header names included in the compare, lowercase.
   * An empty list compares no headers. Omitted uses the names stored on the snapshot, or `content-type`.
   */
  snapshotHeaders?: string[];
  /** Skip TLS verification for this request (cURL -k / --insecure). */
  insecure?: boolean;
  /** Transport protocol. Undefined = 'http' (backward compatible). Non-HTTP is Pro. */
  protocol?: Protocol;
  ws?: WebSocketConfig;
  sse?: SseConfig;
  grpc?: GrpcConfig;
  createdAt: number;
  updatedAt: number;
}

export type Protocol = 'http' | 'websocket' | 'sse' | 'grpc';

export const PROTOCOLS: Protocol[] = ['http', 'websocket', 'sse', 'grpc'];

export function protocolOf(req: TLRequest): Protocol {
  return req.protocol || 'http';
}

export interface WebSocketConfig {
  subprotocols?: string[];
  /** Messages to send after connect (one per entry, {{vars}} substituted). */
  messages?: string[];
  /** Close the socket this many ms after the last send (default 5000). */
  closeAfterMs?: number;
  /** Max messages to collect before closing early (default 100). */
  maxMessages?: number;
}

export interface SseConfig {
  /** Only keep these event types (empty = all). */
  eventTypes?: string[];
  /** Stop reading after this many ms (default 10000). */
  readDurationMs?: number;
  /** Max events to collect (default 200). */
  maxEvents?: number;
  /** Last-Event-ID header value. */
  lastEventId?: string;
}

export interface GrpcConfig {
  /** Absolute or workspace-relative path to the .proto file. */
  protoPath: string;
  /** Fully-qualified service name, e.g. "helloworld.Greeter". */
  service: string;
  /** Unary method name, e.g. "SayHello". */
  method: string;
  /** JSON message body ({{vars}} substituted). */
  messageJson?: string;
  /** Metadata key/value rows ({{vars}} substituted). */
  metadata?: KV[];
  /** Use TLS (default false = insecure). */
  tls?: boolean;
}

export interface TLFolder {
  id: string;
  kind: 'folder';
  name: string;
  children: Node[];
  auth?: AuthConfig;
  headers?: KV[];
  variables?: KV[];
}

export type Node = TLFolder | TLRequest;

export function isFolder(n: Node): n is TLFolder {
  return (n as TLFolder).kind === 'folder' && Array.isArray((n as TLFolder).children);
}

/** OpenAPI 3 file linked to a collection. Contract checks use it on send and in runs. Pro. */
export interface OpenApiLink {
  /** Workspace-relative or absolute path to a JSON or YAML document. */
  path: string;
}

export interface TLCollection {
  id: string;
  name: string;
  description?: string;
  root: TLFolder;
  envIds: string[];
  /** Linked spec for contract drift checks. Ignored unless the user has Pro. */
  openapi?: OpenApiLink;
  /** Inherited by requests whose auth type is `inherit`. */
  auth?: AuthConfig;
  headers?: KV[];
  variables?: KV[];
  createdAt: number;
  updatedAt: number;
}

export interface EnvironmentKV extends KV {
  isSecret?: boolean;
}

/** Secret stored in VS Code SecretStorage, referenced from the environment by id. */
export interface SecretEntry {
  id: string;
  key: string;
}

export interface TLEnvironment {
  id: string;
  name: string;
  variables: EnvironmentKV[];
  secretVariables?: SecretEntry[];
  /**
   * Used when a request's auth is `inherit` and no folder or collection auth is set.
   * Secret fields are `{{variables}}` or `secret:<id>` refs, same as request auth.
   */
  auth?: AuthConfig;
  createdAt: number;
  updatedAt: number;
}

export interface HistoryEntry {
  id: string;
  requestId?: string;
  requestName: string;
  collectionName?: string;
  method: HttpMethod;
  protocol?: Protocol;
  url: string;
  status: number;
  statusText: string;
  ok: boolean;
  timeMs: number;
  sizeBytes: number;
  at: number;
  requestBodyText?: string;
  responsePreview?: string; // first ~2000 chars
}

// ---- misc helpers ----
export function genId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function now(): number {
  return Date.now();
}
