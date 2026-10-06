'use strict';
const { read, exists } = require('./lib');

/** cURL moved off the Query/Headers tab row (ffea627 → c9ae173; also PR #1). */
module.exports = {
  id: 'curl',
  name: 'cURL on tab row',
  run(fail, pass) {
    const rel = 'src/requestPanel.ts';
    if (!exists(rel)) {
      fail(`${rel} missing — cannot verify cURL placement`);
      return;
    }
    const text = read(rel);
    const curlPos = text.indexOf('id="curlBtn"');
    const toolsPos = text.indexOf('class="req-tools"');
    if (toolsPos < 0) {
      fail(`${rel}: missing .req-tools — keep cURL in the request tab row (see PR #1 / c9ae173)`);
      return;
    }
    if (curlPos < 0) {
      fail(`${rel}: missing #curlBtn`);
      return;
    }
    if (curlPos < toolsPos) {
      fail(`${rel}: #curlBtn appears before .req-tools — that is the ffea627 mistake; keep it inside .req-tools on the Query/Headers row (c9ae173)`);
      return;
    }
    const pane = text.indexOf('class="pane active"', toolsPos);
    const block = text.slice(toolsPos, pane > toolsPos ? pane : toolsPos + 2500);
    if (!/id="curlBtn"/.test(block) || !/class="tabs"/.test(block)) {
      fail(`${rel}: #curlBtn must sit inside .req-tools next to .tabs on the Query/Headers tab row (c9ae173)`);
      return;
    }
    pass('cURL button stays on the Query/Headers tab row (.req-tools)');
  }
};
