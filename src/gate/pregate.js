'use strict';

/**
 * ⑤ 执行前门控：只判「请求与声明是否一致」，不预测后果。
 * Pre-execution gate: it only checks whether the request matches the declaration.
 * `veto` 三条来源：undeclared / irreversible / when-mismatch。
 * `veto` 只作返回值：不写 judgments、不写 tasks、不改 status（irreversible 与 when 不符
 * 额外把任务转 awaiting_human，那是状态迁移，不是 veto 落库）；`reason` 供调用方留痕。
 * veto has three sources, each with a `reason` the caller records; veto itself writes no
 * judgment and no task row — irreversible and when-mismatch additionally hand the task
 * to a human, which is a status transition, not the veto.
 */

const { loadDeclarations } = require('./declarations');
const { transition } = require('../task-writer');

const ASK_STATUS = 'awaiting_human';
const COMPARE = /^([A-Za-z_][\w.]*)\s*(<=|>=|==|!=|<|>)\s*(-?\d+(?:\.\d+)?)$/;

/** 比较符求值 / evaluate one comparison */
function compare(left, op, right) {
  if (op === '<=') return left <= right;
  if (op === '>=') return left >= right;
  if (op === '<') return left < right;
  if (op === '>') return left > right;
  if (op === '==') return left === right;
  return left !== right;
}

/**
 * `when` 是否成立：`always` 或无表达式即放行，其余按 字段 比较符 数值 解析。
 * context 值只认有限数值（typeof number）：此前 `Number(value)` 强转——`"abc"`→NaN 被 `isFinite` 兜住，
 * 但 `""`→0、`"1e3"`→1000、`" 5 "`→5、布尔 `true`→1 都被当成合法数参与比较。字符串不再隐式强转。
 * The context value must be a finite number; no implicit string coercion.
 */
function whenMatches(when, context) {
  if (!when || when === 'always') return true;
  const matched = String(when).match(COMPARE);
  if (!matched) return false;
  const value = context[matched[1]];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return compare(value, matched[2], Number(matched[3]));
}

/** 转人（已在等人则不重复迁移）/ hand over, idempotent */
function handOver(taskId, env, status) {
  if (status !== ASK_STATUS) transition(taskId, ASK_STATUS, { env });
}

/** 门控主流程，返回 { veto, reason, line } / gate entry point */
function pregate(options) {
  const { env, actionRef, actor, context, taskId, status } = options;
  if (!actionRef) return { veto: false, reason: null, line: 'pregate: skipped(no action)' };
  const decl = loadDeclarations(env).get(actionRef);
  if (!decl) return { veto: true, reason: 'undeclared', line: 'pregate: veto(undeclared)' };
  if (decl.reversible === false && !decl.approvers.includes(actor || '')) {
    handOver(taskId, env, status);
    return { veto: true, reason: 'irreversible', line: 'pregate: veto(irreversible)' };
  }
  if (!whenMatches(decl.when, context)) {
    handOver(taskId, env, status);
    return { veto: true, reason: 'when-mismatch', line: 'pregate: veto(when-mismatch)' };
  }
  return { veto: false, reason: null, line: 'pregate: pass' };
}

module.exports = { pregate, whenMatches };