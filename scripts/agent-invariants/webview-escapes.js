'use strict';
const { read, exists } = require('./lib');

module.exports = {
  id: 'escapes',
  name: 'webview nested escapes',
  run(fail, pass) {
    const targets = [
      'src/requestPanel.ts',
      'src/sidebarView.ts',
      'src/envPanel.ts',
      'src/agent/reviewHtml.ts',
    ].filter(exists);
    const oneBackslashNewline = /\.(split|join)\(\s*(['"])\\n\2\s*\)/g;
    let found = 0;
    for (const f of targets) {
      const text = read(f);
      let m;
      oneBackslashNewline.lastIndex = 0;
      while ((m = oneBackslashNewline.exec(text))) {
        const line = text.slice(0, m.index).split(/\n/).length;
        fail(`${f}:${line}: nested webview script uses ${m[0]} — inside a TS template this becomes a real newline; write .${m[1]}('\\\\n') instead (c27436f)`);
        found++;
      }
    }
    if (found === 0) pass('webview templates use \\\\n for split/join (no nested-escape bug)');
  }
};
