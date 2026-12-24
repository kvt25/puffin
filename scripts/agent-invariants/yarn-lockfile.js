'use strict';
const { exists, isRepoRoot, read } = require('./lib');

const FOREIGN_LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb'
];

module.exports = {
  id: 'lockfile',
  name: 'yarn-only lockfile',
  run(fail, pass) {
    let foreign = 0;
    for (const file of FOREIGN_LOCKFILES) {
      if (exists(file)) {
        foreign++;
        fail(`${file} present — this repo uses yarn only (yarn.lock). Delete ${file}.`);
      }
    }
    if (foreign === 0) {
      pass('no npm/pnpm/bun lockfile (yarn.lock is the lockfile)');
    }
    if (!exists('yarn.lock') && isRepoRoot()) {
      fail('yarn.lock missing — restore it; do not switch to npm');
    } else if (exists('yarn.lock')) {
      pass('yarn.lock present');
      const text = read('yarn.lock');
      if (!/^# yarn lockfile v1\s*$/m.test(text)) {
        fail('yarn.lock must be Yarn classic lockfile v1 (header "# yarn lockfile v1")');
      } else {
        pass('yarn.lock is lockfile v1');
      }
    }
  }
};
