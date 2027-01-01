'use strict';

/**
 * 机械白名单：只有这里能产 `drop`，判定件永远不产 `drop`。
 * Mechanical whitelist: only this module may produce `drop`; the decider never does.
 * 命中即丢，并记原因；未命中返回 null。
 * A hit means drop with a reason; a miss returns null.
 */

/** 已完成子任务的中间态：task_event 里记到 to_status=done / finished subtask event */
const SUBTASK_DONE = /\bto_status=done\b/;

/** 逐单元判定白名单原因 / per-unit whitelist reason */
function classify(units) {
  const reasons = new Map();
  const seen = new Set();
  for (const unit of units) {
    if (unit.kind === 'heartbeat') {
      reasons.set(unit.index, 'heartbeat');
      continue;
    }
    const key = `${unit.kind}\u0000${unit.text}`;
    if (seen.has(key)) {
      reasons.set(unit.index, 'duplicate');
      continue;
    }
    seen.add(key);
    if (unit.kind === 'task_event' && SUBTASK_DONE.test(unit.text)) {
      reasons.set(unit.index, 'subtask-done');
    }
  }
  return reasons;
}

module.exports = { classify };
