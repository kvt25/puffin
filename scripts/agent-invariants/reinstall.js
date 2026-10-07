'use strict';
const { read, exists } = require('./lib');

module.exports = {
  id: 'reinstall',
  name: 'reinstall after changes',
  run(fail, pass) {
    if (!exists('scripts/reinstall-vscode.sh')) {
      fail('scripts/reinstall-vscode.sh missing — after src/ changes run yarn reinstall (Reload Window is not enough); see .cursor/rules/reinstall-vscode.mdc');
    } else {
      pass('scripts/reinstall-vscode.sh present');
    }
    const pkg = JSON.parse(read('package.json'));
    if (!pkg.scripts || pkg.scripts.reinstall !== 'bash scripts/reinstall-vscode.sh') {
      fail('package.json scripts.reinstall must be "bash scripts/reinstall-vscode.sh"');
    } else {
      pass('yarn reinstall script wired');
    }
    if (!exists('.cursor/rules/reinstall-vscode.mdc')) {
      fail('.cursor/rules/reinstall-vscode.mdc missing — alwaysApply rule that Reload Window is not enough');
    } else {
      pass('.cursor/rules/reinstall-vscode.mdc present');
    }
  }
};
