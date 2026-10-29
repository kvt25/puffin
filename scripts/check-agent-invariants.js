#!/usr/bin/env node
'use strict';

const path = require('path');
const { ROOT, REPO } = require('./agent-invariants/lib');

const checks = [
  require('./agent-invariants/thunder'),
  require('./agent-invariants/curl-tab-row'),
  require('./agent-invariants/yarn-lockfile'),
  require('./agent-invariants/webview-escapes'),
  require('./agent-invariants/reinstall'),
  require('./agent-invariants/lm-tools'),
  require('./agent-invariants/agent-workflow'),
];

const failures = [];
function fail(msg) { failures.push(msg); console.error(`  ✘ ${msg}`); }
function pass(msg) { console.log(`  ✔ ${msg}`); }

function main() {
  const only = process.env.CHECK_ONLY;
  const rel = path.relative(REPO, ROOT) || '.';
  console.log(`\n== agent invariants (${rel}) ==`);
  const selected = only ? checks.filter(c => c.id === only) : checks;
  if (only && selected.length === 0) {
    fail(`unknown CHECK_ONLY=${only} (want: ${checks.map(c => c.id).join('|')})`);
  }
  for (const c of selected) c.run(fail, pass);
  if (failures.length) {
    console.error(`\n${failures.length} agent-invariant failure(s). Fix the named file/pattern, or see AGENTS.md rule table.`);
    process.exit(1);
  }
  console.log('\nagent invariants: ok');
}

main();
