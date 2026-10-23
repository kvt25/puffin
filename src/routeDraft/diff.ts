// Unified diff parsing and git argv builders. vscode-free; no git binary needed.

import { DiffFile, GitDiffArgs } from './types';

const DIFF_ARGS = ['diff', '--no-color', '--no-ext-diff'];

export function parseUnifiedDiff(diff: string): DiffFile[] {
  if (!diff || !diff.trim()) return [];
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  let inHunk = false;

  const flush = (): void => {
    if (!current) return;
    if (!current.binary) {
      current.oldText = oldLines.join('\n');
      current.newText = newLines.join('\n');
    }
    files.push(current);
    current = null;
    oldLines = [];
    newLines = [];
    inHunk = false;
  };

  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) {
      flush();
      const paths = gitHeaderPaths(line);
      current = {
        oldPath: paths?.oldPath ?? null,
        newPath: paths?.newPath ?? null,
        binary: false,
        oldText: '',
        newText: ''
      };
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('rename from ')) {
      current.oldPath = line.slice('rename from '.length).trim();
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.newPath = line.slice('rename to '.length).trim();
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      current.binary = true;
      oldLines = [];
      newLines = [];
      inHunk = false;
      continue;
    }
    if (line.startsWith('--- ')) {
      current.oldPath = minusPlusPath(line, 'a/');
      continue;
    }
    if (line.startsWith('+++ ')) {
      current.newPath = minusPlusPath(line, 'b/');
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+')) newLines.push(line.slice(1));
    else if (line.startsWith('-')) oldLines.push(line.slice(1));
    else if (line.startsWith(' ')) {
      const content = line.slice(1);
      oldLines.push(content);
      newLines.push(content);
    }
  }
  flush();
  return files;
}

export function gitDiffArgs(refRange?: string): GitDiffArgs {
  if (refRange === undefined || refRange === '') {
    return { ok: true, args: [...DIFF_ARGS, 'HEAD'], oldRev: 'HEAD', newRev: null };
  }
  if (refRange.includes('...')) {
    return { ok: false, error: `Invalid ref range "${refRange}": use base..head (two dots).` };
  }
  const rejected = `Invalid ref range "${refRange}": refs must be non-empty, must not start with "-", and must not contain whitespace.`;
  if (refRange.includes('..')) {
    const parts = refRange.split('..');
    if (parts.length !== 2 || parts.some(ref => !isSafeRef(ref))) return { ok: false, error: rejected };
    return { ok: true, args: [...DIFF_ARGS, parts[0], parts[1]], oldRev: parts[0], newRev: parts[1] };
  }
  if (!isSafeRef(refRange)) return { ok: false, error: rejected };
  return { ok: true, args: [...DIFF_ARGS, refRange], oldRev: refRange, newRev: null };
}

export function gitShowArgs(rev: string, file: string): string[] {
  return ['show', `${rev}:${file}`];
}

function isSafeRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith('-') && !/\s/.test(ref);
}

function gitHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice('diff --git '.length);
  if (rest.startsWith('"')) {
    const match = /^"(a\/(?:\\.|[^"])*)"\s+"(b\/(?:\\.|[^"])*)"$/.exec(rest);
    if (!match) return null;
    return {
      oldPath: unescapeGitPath(match[1]).replace(/^a\//, ''),
      newPath: unescapeGitPath(match[2]).replace(/^b\//, '')
    };
  }
  if (!rest.startsWith('a/')) return null;
  const mid = rest.indexOf(' b/');
  if (mid < 0) return null;
  return { oldPath: rest.slice(2, mid), newPath: rest.slice(mid + ' b/'.length) };
}

function minusPlusPath(line: string, prefix: string): string | null {
  const raw = line.slice(4).split('\t')[0].trim();
  if (raw === '/dev/null') return null;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function unescapeGitPath(path: string): string {
  return path.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}
