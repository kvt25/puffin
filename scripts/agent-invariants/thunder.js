'use strict';
const { walk, read, exists } = require('./lib');

/** Leftover Thunder Pro product branding after rebrand (d79a49d, 83a9780). */
function checkNoThunderProBrand(fail, pass) {
  const banned = [
    { re: /thunder-pro/i, hint: 'use puffin (repo path, package name, or github.com/kvt25/puffin)' },
    { re: /kienvo\/thunder/i, hint: 'use github.com/kvt25/puffin' },
    { re: /Thunder Pro\b/, hint: 'use Puffin' },
  ];
  const allow = new Set(['CHANGELOG.md', 'AGENTS.md']);
  const files = walk(require('./lib').ROOT).filter(f =>
    /\.(ts|js|md|json|sh|yml|yaml)$/.test(f)
    && !allow.has(f)
    && !f.startsWith('scripts/')
  );
  let hits = 0;
  for (const f of files) {
    let text;
    try { text = read(f); } catch { continue; }
    for (const { re, hint } of banned) {
      if (re.test(text)) {
        hits++;
        fail(`${f}: banned brand ${re} — ${hint}`);
      }
    }
  }
  if (hits === 0) pass('no thunder-pro / Thunder Pro product leftovers outside CHANGELOG');
}

/** Re-adding removed Thunder Client / Postman import UX (PR #5 / 0b42e04). */
function checkNoRemovedImportCommands(fail, pass) {
  if (!exists('package.json')) {
    fail('package.json missing');
    return;
  }
  const pkg = JSON.parse(read('package.json'));
  const cmds = (pkg.contributes && pkg.contributes.commands) || [];
  const banned = new Set(['puffin.importThunderClient', 'puffin.importPostman']);
  let hit = false;
  for (const c of cmds) {
    if (banned.has(c.command)) {
      hit = true;
      fail(`package.json contributes ${c.command} — import UX was removed; keep Postman export (exportToPostmanV21) and cURL/OpenAPI import only`);
    }
  }
  if (exists('src/thunder-client-import.ts')) {
    hit = true;
    fail('src/thunder-client-import.ts exists — deleted in #5; do not restore Thunder Client import');
  }
  const menus = JSON.stringify((pkg.contributes && pkg.contributes.menus) || {});
  if (/importThunderClient|importPostman/.test(menus)) {
    hit = true;
    fail('package.json menus still reference importThunderClient/importPostman — remove those menu entries');
  }
  if (!hit) pass('Thunder Client / Postman import commands stay removed');
}

module.exports = {
  id: 'thunder',
  name: 'Thunder leftovers',
  run(fail, pass) {
    checkNoThunderProBrand(fail, pass);
    checkNoRemovedImportCommands(fail, pass);
  }
};
