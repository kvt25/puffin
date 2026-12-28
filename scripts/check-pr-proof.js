#!/usr/bin/env node
'use strict';

// PR-only: the description must include a Verify/Proof section with a transcript or screenshot.
// Dependabot cannot run verify.md; skip that author, keyed off the PR author.

const { isDependabotExempt } = require('./pr-dependabot');

if (isDependabotExempt()) {
  console.log('pr-proof: skip dependabot');
  process.exit(0);
}

const body = process.env.PR_BODY;
if (body === undefined) {
  console.error('PR_BODY is required');
  process.exit(1);
}

const heading = /^#{1,3}\s+(verify|proof)\b/im;
if (!heading.test(body)) {
  console.error('PR body must include a ## Verify or ## Proof section (see verify.md).');
  process.exit(1);
}

const evidence = /```[\s\S]+```|!\[[^\]]*\]\([^)]+\)|<img\s|<video\s/i;
if (!evidence.test(body)) {
  console.error('PR Verify/Proof section must include a command transcript (fenced block) or a screenshot.');
  process.exit(1);
}

console.log('pr-proof: Verify/Proof section present');
