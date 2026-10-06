'use strict';
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '../..');
const ROOT = process.env.CHECK_ROOT ? path.resolve(process.env.CHECK_ROOT) : REPO;

const SKIP_DIR = new Set([
  'node_modules', 'out', '.git', '.cursor', 'media', 'worker', 'coverage'
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      if (SKIP_DIR.has(ent.name) || rel.startsWith('scripts/fixtures')) continue;
      if (ent.name.startsWith('.') && ent.name !== '.') continue;
      walk(full, out);
    } else if (!ent.name.startsWith('.')) {
      out.push(rel);
    }
  }
  return out;
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

function isRepoRoot() {
  return ROOT === REPO;
}

module.exports = { REPO, ROOT, walk, read, exists, isRepoRoot };
