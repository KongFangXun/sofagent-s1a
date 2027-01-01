'use strict';

/**
 * doctor 的环境体检项：memory-rank 判定件三读数。
 * Environment-dependent doctor readings: the memory-rank decider's three lines.
 * 独立成件使 `doctor.js` 留在 300 行线内；与 `doctor-probes.js` 同一拆法。
 * Split out so `doctor.js` stays under the 300-line cap, the same way `doctor-probes.js` is.
 */

const { spawnSync } = require('node:child_process');
const { extractCorpus, preflightCorpus, childEnvWhitelist } = require('./memory-rank');

/** 一条检查结果 / one check result */
function pass(ok, text) {
  return { ok, text: ok ? `${text} ok` : `${text} FAIL` };
}

// H9 三项：缺 CMD → not-configured；卷预检（存在 / 非空 / 全行 dict）；s1m CLI --selftest 一次。
// Three readings: no CMD means not-configured; then the corpus preflight; then one --selftest call.
function checkMemoryRank(env) {
  const whole = (env.S1A_DECIDER_CMD_MEMORY || '').trim();
  if (!whole) return [{ ok: true, text: 'memory-rank decider not-configured (S1A_DECIDER_CMD_MEMORY 缺，回落 rule-only)' }];
  const argv = whole.split(/\s+/);
  const corpus = extractCorpus(argv);
  const pre = preflightCorpus(corpus);
  let ok = false;
  let note = '';
  try {
    const o = spawnSync(argv[0], argv.slice(1).concat(['--selftest']), { encoding: 'utf8', timeout: 10000, env: childEnvWhitelist(env) });
    ok = o.status === 0;
    note = ok ? '' : ` rc=${o.status}`;
  } catch (err) { note = ` ${err.message}`; }
  return [
    pass(true, 'memory-rank decider configured'),
    pass(pre.ok, `memory-rank corpus ${corpus || '(none)'} ${pre.ok ? 'ok' : 'invalid'}`),
    pass(ok, `memory-rank s1m CLI --selftest${note}`),
  ];
}

module.exports = { checkMemoryRank };
