// Git invocations for the draft-from-changes command. execFile only — no shell.

import { execFile } from 'child_process';
import { gitShowArgs } from './diff';

export function readGitDiff(cwd: string, args: string[]): Promise<string> {
  return execGit(cwd, args);
}

/** File text at `rev:file`, or undefined when git cannot show it. */
export async function readGitShow(cwd: string, rev: string, file: string): Promise<string | undefined> {
  try {
    return await execGit(cwd, gitShowArgs(rev, file));
  } catch {
    return undefined;
  }
}

function execGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      }
    );
  });
}
