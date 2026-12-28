#!/usr/bin/env node
'use strict';

// Feature PRs must touch README.md. Docs-only / rules-only diffs are exempt.
// Dependabot lockfile bumps are exempt, keyed off the PR author.

const { execFileSync } = require('child_process');
const { isDependabotExempt } = require('./pr-dependabot');

if (isDependabotExempt()) {
  console.log('pr-readme: skip dependabot');
  process.exit(0);
}

const base = process.env.PR_BASE || 'origin/main';
let files;
try {
  files = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
} catch (err) {
  console.error(`git diff against ${base} failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

if (files.length === 0) {
  console.log('pr-readme: no changed files');
  process.exit(0);
}

const docsOnly = files.every(isDocsOrRules);
if (docsOnly) {
  console.log('pr-readme: docs/rules-only change; README update not required');
  process.exit(0);
}

if (!files.includes('README.md')) {
  console.error('Feature PR must update README.md to document the change. Changed files:');
  for (const file of files) console.error(`  ${file}`);
  process.exit(1);
}

console.log('pr-readme: README.md updated');

function isDocsOrRules(file) {
  if (file === 'README.md' || file === 'CHANGELOG.md' || file === 'AGENTS.md' || file === 'verify.md' || file === 'SECURITY.md' || file === 'CLAUDE.md') {
    return true;
  }
  if (file.startsWith('.cursor/')) return true;
  if (file.startsWith('.github/')) return true;
  if (file.endsWith('.md')) return true;
  return false;
}
