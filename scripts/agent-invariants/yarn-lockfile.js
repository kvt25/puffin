'use strict';
const { exists, isRepoRoot } = require('./lib');

/** package-lock.json reintroduced while yarn is the package manager (PR #5/#6). */
module.exports = {
  id: 'lockfile',
  name: 'yarn-only lockfile',
  run(fail, pass) {
    if (exists('package-lock.json')) {
      fail('package-lock.json present — this repo uses yarn only (yarn.lock). Delete package-lock.json; it is gitignored.');
    } else {
      pass('no package-lock.json (yarn.lock is the lockfile)');
    }
    if (!exists('yarn.lock') && isRepoRoot()) {
      fail('yarn.lock missing — restore it; do not switch to npm');
    } else if (exists('yarn.lock')) {
      pass('yarn.lock present');
    }
  }
};
