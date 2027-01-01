'use strict';

/**
 * 三段带路由：self_answer 不出执行档 · local 调执行档 · escalate 留位 no-op · ask 转人。
 * Three-band routing: self_answer never touches the executor, local calls it,
 * escalate is a reserved no-op, and ask hands the task to a human.
 * 执行档只在 `dispatch.js` 里被调用；本文件只决定「走不走」，外加影子降级的一条留痕。
 * The executor is only reached through dispatch.js; this file decides the band and
 * leaves one trace when shadow mode downgrades a non-local action.
 */

const { transition, recordEvent } = require('../task-writer');
const { dispatch } = require('./dispatch');
const flags = require('./flags');

const ASK_STATUS = 'awaiting_human';

/** 按动作路由，返回输出行与是否改了状态 / route by action */
function route(options) {
  const { action, env, status } = options;
  // self_answer 开关关掉时带位照判、路由恒走 local（记录值不变）。
  // With self_answer off the band still records itself but never short-circuits.
  const effective = !flags.get(env, 'gate.self_answer') && action === 'self_answer' ? 'local' : action;
  if ((env.S1A_GATE_SHADOW || '') === '1') {
    // 影子模式：真跑执行档，但降级必须落账。判定值不改（judgments 仍是 ask/abstain），
    // 事后拿 judgments 对账能对出「判定 ask、执行 local」这一对，而不是误以为从未执行。
    // Shadow runs the executor for real, but the downgrade leaves a trace: the judgment
    // keeps its value, so "judged ask, executed local" reconciles instead of looking unexecuted.
    // 只有真的被降级的动作才记；本来就是 local 的没有「降级」可言。
    // Only a genuinely downgraded action is recorded; local→local is no downgrade.
    if (effective !== 'local') {
      try {
        recordEvent(options.taskId, { env, reason: `shadow-override:${effective}→local`, actor: 'process:shadow' });
      } catch (err) {
        // 留痕失败不吞：影子降级没留痕等于洗账，宁可让这次路由失败。
        // A failed trace is not swallowed: an untraced downgrade is a cooked ledger.
        return { line: `route: shadow trace failed (${err.message})`, statusChanged: false, executed: false, code: 2 };
      }
    }
    // 影子模式同样透传执行档返回码：canary leak 等 code≠0 不得在此被硬返 0 吞掉。
    // 「是否执行过」沿用执行档记账：频控未拦、未派发（executed=false）不得在影子分支被硬置 true；
    // 影子只改「按判定动作降级执行」的留痕，不改执行记账。只有真跑（executed===true）才盖
    // shadow 留痕行；未执行路径保留执行档原行与返回码。
    // Shadow forwards the executor's code; a leak (code≠0) is not flattened. The executed
    // flag is the executor's own: a rate-limited run must not be stamped executed here.
    // Only a real run carries the shadow trace line; otherwise keep the executor's own line.
    const result = dispatch(options);
    const ran = result.executed === true;
    return {
      ...result,
      line: result.code === 0 && ran ? 'route: shadow→local' : result.line,
      statusChanged: false,
      executed: ran,
    };
  }
  if (effective === 'ask') {
    if (status === ASK_STATUS) {
      return { line: `route: ask→${ASK_STATUS} (already)`, statusChanged: false, executed: false, code: 0 };
    }
    transition(options.taskId, ASK_STATUS, { env });
    return { line: `route: ask→${ASK_STATUS}`, statusChanged: true, executed: false, code: 0 };
  }
  if (effective === 'local') {
    const result = dispatch(options);
    return { ...result, statusChanged: false };
  }
  if (effective === 'escalate') {
    return { line: 'route: escalate(no-op)', statusChanged: false, executed: false, code: 0 };
  }
  return { line: 'route: self_answer(no-op)', statusChanged: false, executed: false, code: 0 };
}

module.exports = { route, ASK_STATUS };
