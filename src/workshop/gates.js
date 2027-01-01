'use strict';

/**
 * 发布门位状态机：八态、只许前进一格、`rejected` 终态、`signed` 需人签。
 * Publish-gate state machine: eight stages, one step at a time, rejected is terminal,
 * signed needs an approver. 门内 `check()` 是桩，真实尺子归 s1m 五连。
 * The in-gate check is a stub; the real rulers live in s1m.
 */

const { get } = require('./draft');

const ORDER = ['draft', 'mechanical', 'crafted', 'labeled', 'regressed', 'gray', 'signed'];
const REJECTED = 'rejected';

/** 门内尺子（桩）：恒 ok / in-gate ruler stub, always ok */
function check() {
  return { ok: true };
}

/** 落库更新 / persist the new stage */
function store(db, id, stage, extra = {}) {
  db.prepare(
    `UPDATE criteria_draft SET stage = ?, reject_reason = ?, approver = ?, updated_at = ?
      WHERE draft_id = ?`,
  ).run(stage, extra.rejectReason || null, extra.approver || null, new Date().toISOString(), id);
}

/** 驳回：终态，`reject_reason` 恒记「当前门名」（发布门状态机口径），`--reason` 不覆盖它 */
function reject(db, row) {
  store(db, row.draft_id, REJECTED, { rejectReason: row.stage });
  return { stage: REJECTED, rejectReason: row.stage };
}

/** 前进一步 / advance exactly one stage */
function advance(db, input) {
  const row = get(db, input.id);
  if (!row) throw new Error(`draft not found: ${input.id}`);
  if (row.stage === REJECTED) throw new Error('rejected is terminal');
  if (input.fail) return reject(db, row);
  const from = ORDER.indexOf(row.stage);
  const to = ORDER.indexOf(input.to);
  if (to !== from + 1) throw new Error(`stage must advance one step: ${row.stage} → ${input.to}`);
  if (input.to === 'signed' && !input.approver) throw new Error('signed requires approver');
  const verdict = check(input.to, row.payload);
  if (!verdict.ok) return reject(db, row);
  store(db, row.draft_id, input.to, { approver: input.to === 'signed' ? input.approver : null });
  return { stage: input.to, rejectReason: null };
}

module.exports = { advance, check, ORDER, REJECTED };
