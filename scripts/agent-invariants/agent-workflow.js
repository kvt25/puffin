'use strict';
const { read, exists } = require('./lib');

module.exports = {
  id: 'workflow',
  name: 'cloud agent workflow rule',
  run(fail, pass) {
    const rel = '.cursor/rules/agent-workflow.mdc';
    if (!exists(rel)) {
      fail(`${rel} missing — alwaysApply cloud-agent workflow (CI, skills, README, proof, yarn, draft PRs)`);
      return;
    }
    const text = read(rel);
    if (!text.includes('alwaysApply: true')) {
      fail(`${rel} must set alwaysApply: true so cloud agents load the workflow every run`);
    } else {
      pass(`${rel} present and alwaysApply`);
    }
    if (!exists('AGENTS.md')) return;
    if (!read('AGENTS.md').includes('agent-workflow.mdc')) {
      fail('AGENTS.md must point at .cursor/rules/agent-workflow.mdc');
    } else {
      pass('AGENTS.md points at agent-workflow.mdc');
    }
  }
};
