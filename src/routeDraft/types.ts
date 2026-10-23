// Shared shapes for drafting requests from route changes in a diff. vscode-free.

import { HttpMethod } from '../models';

export type Framework = 'spring' | 'express' | 'fastapi';

export type FieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface RouteQueryParam {
  name: string;
  required: boolean;
}

export type RouteBody =
  | { kind: 'none' }
  | { kind: 'unknown'; typeName?: string }
  | { kind: 'fields'; typeName?: string; fields: { name: string; type: FieldType }[] };

export interface RouteDef {
  framework: Framework;
  /** Repo-relative path from the diff. */
  file: string;
  method: HttpMethod;
  /** Framework-native template with any same-file prefix applied, e.g. /api/users/{id} or /api/users/:id. */
  path: string;
  /** Java method or Python function name. Express inline handlers have none. */
  handler?: string;
  pathParams: string[];
  query: RouteQueryParam[];
  body: RouteBody;
  notes: string[];
}

export interface DiffFile {
  oldPath: string | null;
  newPath: string | null;
  binary: boolean;
  /** Context and removed lines of every hunk, in order, joined by \n. */
  oldText: string;
  /** Context and added lines of every hunk, in order, joined by \n. */
  newText: string;
}

/** Full file text per side, keyed by newPath (oldPath for deleted files). */
export type SourceMap = Record<string, { old?: string; new?: string }>;

export interface RouteChange {
  kind: 'added' | 'changed';
  route: RouteDef;
  previous?: RouteDef;
}

export interface SkippedFile {
  file: string;
  reason: 'unknown-framework';
  message: string;
}

export interface DetectedChanges {
  changes: RouteChange[];
  deleted: RouteDef[];
  skipped: SkippedFile[];
}

export type GitDiffArgs =
  | { ok: true; args: string[]; oldRev: string; newRev: string | null }
  | { ok: false; error: string };
