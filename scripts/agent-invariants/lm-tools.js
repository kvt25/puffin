'use strict';

const { read, exists, isRepoRoot } = require('./lib');

module.exports = {
  id: 'lm-tools',
  name: 'Language model tool visibility',
  run(fail, pass) {
    if (!exists('package.json')) {
      fail('package.json missing');
      return;
    }
    const pkg = JSON.parse(read('package.json'));
    const tools = (pkg.contributes && pkg.contributes.languageModelTools) || [];
    const events = pkg.activationEvents || [];
    let bad = false;
    const mark = (msg) => { bad = true; fail(msg); };
    if (!tools.some(tool => tool && tool.name === 'puffin_runRequest')) {
      mark('package.json languageModelTools is missing puffin_runRequest');
    }
    for (const tool of tools) {
      const name = tool && tool.name || '(unnamed tool)';
      if (!tool || tool.canBeReferencedInPrompt !== true) {
        mark(`${name} needs canBeReferencedInPrompt: true so Copilot can #reference it`);
      }
      if (!tool || !String(tool.userDescription || '').trim()) {
        mark(`${name} needs a userDescription`);
      }
      if (!tool || String(tool.modelDescription || '').trim().length < 20) {
        mark(`${name} needs a modelDescription that tells the agent when to call it`);
      }
      if (!tool || !tool.icon) {
        mark(`${name} needs an icon`);
      }
      if (tool && tool.name && !events.includes(`onLanguageModelTool:${tool.name}`)) {
        mark(`activationEvents missing onLanguageModelTool:${tool.name} (engines ^1.95 do not always imply it)`);
      }
    }
    if (!events.includes('onStartupFinished')) {
      mark('activationEvents missing onStartupFinished so tools register without opening a .http file');
    }
    if (isRepoRoot() || exists('src/agent/lmTools.ts')) {
      if (!exists('src/agent/lmTools.ts')) {
        mark('src/agent/lmTools.ts missing');
      } else {
        const src = read('src/agent/lmTools.ts');
        if (!src.includes("registerTool('puffin_runRequest'")) {
          mark('src/agent/lmTools.ts does not register puffin_runRequest');
        }
        if (!src.includes('confirmationMessages')) {
          mark('src/agent/lmTools.ts must return confirmationMessages from puffin_runRequest prepareInvocation');
        }
      }
    }
    if (!bad) pass('language-model tools are visible, activated without a .http file, and puffin_runRequest confirms before send');
  }
};
