'use strict';

/**
 * v13 新增 trigger 的形状判据（单独一份，免 `trigger-shapes.js` 过 300 行线）。
 * v13 gate shapes, split out so trigger-shapes.js stays under the 300-line cap.
 */
const v13Shapes = {
  trg_tasks_writer_guard_update: {
    event: 'update', table: 'tasks', when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' },
  },
  trg_tasks_immutable_freeze: {
    event: 'update', table: 'tasks', col: 'tenant_id',
    bodyOr: [
      'new.tenant_id is not old.tenant_id', 'new.owner is not old.owner',
      'new.idempotency_key is not old.idempotency_key', 'new.domain is not old.domain',
      'new.acceptance_when is not old.acceptance_when', 'new.payload_digest is not old.payload_digest',
      'new.trigger_id is not old.trigger_id', 'new.object_ref is not old.object_ref',
      'new.deadline is not old.deadline', 'new.parent_id is not old.parent_id',
      'new.blocked_by is not old.blocked_by', 'new.created_at is not old.created_at',
    ],
  },
  trg_judgments_writer_guard_insert: {
    event: 'insert', table: 'judgments', when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' },
  },
};

module.exports = { v13Shapes };
