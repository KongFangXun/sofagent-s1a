'use strict';

/**
 * ⑧ 后置三门：相关度 / 质量 / 合规，共用一条降级链但入口不同。
 * Post gates: relevance, quality, compliance share one degrade chain with different entries.
 * 相关度 ⇒ 重试 1 次 → 仍不过 ⇒ 升档；质量 ⇒ 直接升档；合规 ⇒ 不重试不升档，转人。
 * Relevance retries once, quality escalates at once, compliance hands over at once.
 */

const decider = require('./decider');
const { transition } = require('../task-writer');

const PASS = 0.7;
const ASK_STATUS = 'awaiting_human';

/**
 * 取某道门的读数；读数为 null（not-measured）回落 **0**，低于 PASS、判不过。
 * 与家族口径「not-measured 是结果」「没得审 ≠ 审过了」同向：此前回落 1 等于「判不了就满分放行」，
 * 一旦上游校验放宽，后置三门对「判不了」的输入会全部放行。
 * Read one gate score; a null (not-measured) reading falls back to 0, below PASS.
 * Nothing measured must not read as a pass.
 */
function score(env, role) {
  const criterion = {
    criterionId: 'post', criterionVersion: '1', primitive: 'noul',
    question: role, match: [], thresholdRef: '',
  };
  const value = decider.decide(criterion, env, role).dist.noul;
  return value === null || value === undefined ? 0 : Number(value);
}

/** 三门主流程，返回 { line, outcome } / run the three gates */
function postgate(options) {
  const { env, taskId, retry, status } = options;
  if (score(env, 'post.rel') < PASS) {
    retry();
    if (score(env, 'post.rel') < PASS) {
      return { line: 'postgate: retry=1 → escalate', outcome: 'escalate' };
    }
  }
  if (score(env, 'post.qual') < PASS) {
    return { line: 'postgate: escalate', outcome: 'escalate' };
  }
  if (score(env, 'post.compliance') < PASS) {
    if (status !== ASK_STATUS) transition(taskId, ASK_STATUS, { env });
    return { line: `postgate: degrade→${ASK_STATUS}`, outcome: 'degrade' };
  }
  return { line: 'postgate: pass', outcome: 'pass' };
}

module.exports = { postgate, score, PASS };
