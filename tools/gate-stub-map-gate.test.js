#!/usr/bin/env node
'use strict';

/**
 * S1A_STUB_MAP 的 NODE_ENV=test 闸行为锁（RV7 OWN-6 · 所有者裁「甲」：对齐 README「test seams only」）。
 * Behaviour lock for the NODE_ENV=test gate on S1A_STUB_MAP (README: test seams only).
 * 锁四条：① NODE_ENV=test 时映射生效（role 读数取映射值）；② 未设 NODE_ENV 时映射被忽略、回落 role 标称值；
 * ③ NODE_ENV=production 同样忽略；④ probe 探针只看会生效的映射（未设 NODE_ENV 不误判 choice）。
 * 纯本地进程内计算，零网络零库；末行 N passed, M failed。
 */
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const decider = require(path.join(ROOT, 'src', 'gate', 'decider'));
const { probe } = require(path.join(ROOT, 'src', 'gate', 'request'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

const CRIT = { criterionId: 'post', criterionVersion: '1', primitive: 'noul', question: 'post.rel', match: [], thresholdRef: '' };
const MAP = JSON.stringify({ 'post.rel': { noul: 0.1 } });
/** role 通道读数（缺省标称 post.rel=0.9）/ the post.rel reading, nominal default 0.9 */
const rel = (env) => decider.decide(CRIT, env, 'post.rel').dist.noul;

function main() {
  check('① NODE_ENV=test：S1A_STUB_MAP 生效，post.rel 读数 = 映射值 0.1', () => {
    assert.equal(rel({ NODE_ENV: 'test', S1A_STUB_MAP: MAP }), 0.1);
  });

  check('② 未设 NODE_ENV：映射被忽略，回落 role 标称值 0.9', () => {
    assert.equal(rel({ S1A_STUB_MAP: MAP }), 0.9);
    assert.equal(decider.stubMap({ S1A_STUB_MAP: MAP }), '');
  });

  check('③ NODE_ENV=production：映射同样被忽略（线上误设不得钉死后置门读数）', () => {
    assert.equal(rel({ NODE_ENV: 'production', S1A_STUB_MAP: MAP }), 0.9);
    assert.equal(decider.stubMap({ NODE_ENV: 'production', S1A_STUB_MAP: MAP }), '');
  });

  check('④ probe 探针：只看会生效的映射——未设 NODE_ENV 时 choice 映射不被误判为 choice 判据', () => {
    const map = JSON.stringify({ 'post.rel': { choice: { yes: 0.6 } } });
    const off = probe({ S1A_STUB_MAP: map });
    const on = probe({ NODE_ENV: 'test', S1A_STUB_MAP: map });
    // 探针判据是进程内合成的：走 hashDist，值由 sha256('gate probe') 决定；锁只核键形（noul vs choice），不钉具体概率。
    // The probe criterion is synthetic and hashed, so only the key shape is locked, not the probability.
    assert.match(off[1], /^dist=\{"noul"/, `off=${off[1]}`);
    assert.match(on[1], /^dist=\{"choice":\{"yes"/, `on=${on[1]}`);
  });

  check('⑤ 对照：S1A_STUB_DIST 不受本闸影响（文档化用户配置，不扩面）', () => {
    assert.equal(decider.decide(CRIT, { S1A_STUB_DIST: '{"noul":0.42}' }).dist.noul, 0.42);
  });
}

main();
console.log(`\ngate-stub-map-gate test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
