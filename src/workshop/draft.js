'use strict';

/**
 * 草案产物落点：`add` / `get` / `list`。本模块**不生成草案**，只存别人送来的原文。
 * Draft artefacts are stored, never generated here: the source is recorded verbatim.
 * `source` 必填（`llm-draft@<evidence_id>` 或 `fixture`），缺即拒。
 */

const STAGES = ['draft', 'mechanical', 'crafted', 'labeled', 'regressed', 'gray', 'signed', 'rejected'];

/** 字段校验 / validate the incoming draft */
function check(input) {
  if (!input.id) throw new Error('draft add needs --id');
  if (!input.criterionId) throw new Error('draft add needs --criterion');
  if (!input.criterionVersion) throw new Error('draft add needs --version');
  if (!input.source) throw new Error('draft add needs --source');
  if (typeof input.payload !== 'string' || input.payload === '') {
    throw new Error('draft add needs --payload');
  }
  return input;
}

/** 新建草案 / insert one draft at stage=draft */
function add(db, input) {
  check(input);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO criteria_draft (draft_id, criterion_id, criterion_version, source, stage,
       payload, reject_reason, approver, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, NULL, NULL, ?, ?)`,
  ).run(input.id, input.criterionId, input.criterionVersion, input.source, input.payload, now, now);
  return get(db, input.id);
}

/** 取一条 / read one draft */
function get(db, id) {
  return db.prepare('SELECT * FROM criteria_draft WHERE draft_id = ?').get(id) || null;
}

/** 列全部，按创建时间升序 / list all, oldest first */
function list(db) {
  return db.prepare('SELECT * FROM criteria_draft ORDER BY created_at, draft_id').all();
}

module.exports = { add, get, list, STAGES };
