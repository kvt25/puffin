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
    if (!exists('verify.md')) {
      fail('verify.md missing — every PR runs it and pastes proof');
    } else {
      pass('verify.md present');
    }
    if (!read('AGENTS.md').includes('verify.md')) {
      fail('AGENTS.md must point at verify.md');
    } else {
      pass('AGENTS.md points at verify.md');
    }
    if (!exists('.cursor/skills/verify/SKILL.md')) {
      fail('.cursor/skills/verify/SKILL.md missing');
    } else if (!read('.cursor/skills/verify/SKILL.md').includes('verify.md')) {
      fail('.cursor/skills/verify/SKILL.md must point at verify.md');
    } else {
      pass('verify skill points at verify.md');
    }
  }
};
