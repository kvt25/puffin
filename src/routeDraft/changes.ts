// Framework detection and old-vs-new route comparison per diff file.

import { parseExpressRoutes } from './express';
import { parseFastApiRoutes } from './fastapi';
import { normalizeRoutePath } from './paths';
import { parseSpringRoutes } from './spring';
import { DetectedChanges, DiffFile, Framework, RouteChange, RouteDef, SkippedFile, SourceMap } from './types';

const UNKNOWN = '(no Spring, Express, or FastAPI routes found)';

export function detectFramework(file: string, text: string): Framework | undefined {
  if (parseSpringRoutes(text, file).length) return 'spring';
  if (parseExpressRoutes(text, file).length) return 'express';
  if (parseFastApiRoutes(text, file).length) return 'fastapi';
  return undefined;
}

export function parseRoutes(file: string, text: string): RouteDef[] {
  const spring = parseSpringRoutes(text, file);
  if (spring.length) return spring;
  const express = parseExpressRoutes(text, file);
  if (express.length) return express;
  return parseFastApiRoutes(text, file);
}

export function detectRouteChanges(files: DiffFile[], sources?: SourceMap): DetectedChanges {
  const changes: RouteChange[] = [];
  const deleted: RouteDef[] = [];
  const skipped: SkippedFile[] = [];
  for (const file of files) {
    const label = file.newPath ?? file.oldPath ?? '';
    if (file.binary) {
      skipped.push(skip(label));
      continue;
    }
    const source = lookupSource(file, sources);
    const oldText = source && source.old !== undefined ? source.old : file.oldText;
    const newText = source && source.new !== undefined ? source.new : file.newText;
    const oldRoutes = oldText.trim() ? parseRoutes(file.oldPath ?? label, oldText) : [];
    const newRoutes = newText.trim() ? parseRoutes(file.newPath ?? label, newText) : [];
    if (!oldRoutes.length && !newRoutes.length) {
      skipped.push(skip(label));
      continue;
    }
    const diff = diffRoutes(oldRoutes, newRoutes);
    changes.push(...diff.changes);
    deleted.push(...diff.deleted);
  }
  return { changes, deleted, skipped };
}

function lookupSource(file: DiffFile, sources?: SourceMap): { old?: string; new?: string } | undefined {
  if (!sources) return undefined;
  if (file.newPath && sources[file.newPath]) return sources[file.newPath];
  if (file.oldPath && sources[file.oldPath]) return sources[file.oldPath];
  return undefined;
}

function skip(file: string): SkippedFile {
  return {
    file,
    reason: 'unknown-framework',
    message: `${file}: unknown-framework ${UNKNOWN}`
  };
}

function diffRoutes(oldRoutes: RouteDef[], newRoutes: RouteDef[]): { changes: RouteChange[]; deleted: RouteDef[] } {
  const usedOld = new Set<number>();
  const usedNew = new Set<number>();
  const partner = new Map<number, number>();

  const takeNew = (pred: (route: RouteDef) => boolean): number | undefined => {
    for (let j = 0; j < newRoutes.length; j++) {
      if (usedNew.has(j)) continue;
      if (pred(newRoutes[j])) return j;
    }
    return undefined;
  };
  const pair = (i: number, j: number): void => {
    usedOld.add(i);
    usedNew.add(j);
    partner.set(j, i);
  };

  for (let i = 0; i < oldRoutes.length; i++) {
    const j = takeNew(route => signature(route) === signature(oldRoutes[i]));
    if (j !== undefined) pair(i, j);
  }
  for (let i = 0; i < oldRoutes.length; i++) {
    if (usedOld.has(i)) continue;
    const j = takeNew(route => identity(route) === identity(oldRoutes[i]));
    if (j !== undefined) pair(i, j);
  }
  for (let i = 0; i < oldRoutes.length; i++) {
    if (usedOld.has(i) || !oldRoutes[i].handler) continue;
    const handler = oldRoutes[i].handler;
    const j = takeNew(route => route.handler === handler && route.method === oldRoutes[i].method);
    if (j !== undefined) pair(i, j);
  }
  for (let i = 0; i < oldRoutes.length; i++) {
    if (usedOld.has(i) || !oldRoutes[i].handler) continue;
    const handler = oldRoutes[i].handler;
    const j = takeNew(route => route.handler === handler);
    if (j !== undefined) pair(i, j);
  }
  const oldLeft: number[] = [];
  const newLeft: number[] = [];
  for (let i = 0; i < oldRoutes.length; i++) if (!usedOld.has(i)) oldLeft.push(i);
  for (let j = 0; j < newRoutes.length; j++) if (!usedNew.has(j)) newLeft.push(j);
  if (oldLeft.length === 1 && newLeft.length === 1 && oldRoutes[oldLeft[0]].handler && newRoutes[newLeft[0]].handler) {
    pair(oldLeft[0], newLeft[0]);
  }

  const changes: RouteChange[] = [];
  for (let j = 0; j < newRoutes.length; j++) {
    const oldIndex = partner.get(j);
    if (oldIndex === undefined) {
      if (!usedNew.has(j)) changes.push({ kind: 'added', route: newRoutes[j] });
      continue;
    }
    if (signature(oldRoutes[oldIndex]) === signature(newRoutes[j])) continue;
    changes.push({ kind: 'changed', route: newRoutes[j], previous: oldRoutes[oldIndex] });
  }
  const deleted = oldRoutes.filter((_, index) => !usedOld.has(index));
  return { changes, deleted };
}

function identity(route: RouteDef): string {
  return `${route.method}\0${normalizeRoutePath(route.path)}`;
}

function signature(route: RouteDef): string {
  return JSON.stringify({ method: route.method, path: route.path, query: route.query, body: route.body });
}
