'use strict';

/**
 * `criteria_set_version` 计算与指针事件。
 * Compute the criteria set version and write the pointer event.
 * 版本 = 只取 is_current=1 的行，按字典序拼 "id:version:state"，sha256 前 16 hex。
 * 指针与 is_current 翻转在同一事务内，任一步失败整体回滚。
 */

const crypto = require('node:crypto');

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 当前版本 hash / current set version */
function setVersion(db) {
  const rows = db.prepare(
    'SELECT criterion_id, version, threshold_state FROM criteria_state WHERE is_current = 1',
  ).all();
  const parts = rows.map((r) => `${r.criterion_id}:${r.version}:${r.threshold_state}`).sort();
  return sha256(parts.join('\n')).slice(0, 16);
}

/**
 * 指针事件：插指针行 + 翻转 is_current，同一事务。
 * Pointer event: insert the pointer row and flip is_current inside one transaction.
 * 目标即当前版 ⇒ 幂等返回，不插冗余指针行（actions.md「版本相同的翻不动」）。
 * 翻回历史版 ⇒ 指针哈希已有行只刷 effective_at（UPSERT），不撞 PK。
 * 任一步失败整体回滚，`is_current` 保持原样。
 */
function pin(db, input) {
  return db.transaction(() => {
    const toVersion = String(input.toVersion);
    const target = db.prepare(
      'SELECT criterion_id, version, is_current FROM criteria_state WHERE criterion_id = ? AND version = ?',
    ).get(input.criterionId, toVersion);
    if (!target) throw new Error(`criterion not found: ${input.criterionId}:${toVersion}`);
    if (target.is_current === 1) return setVersion(db);
    db.prepare('UPDATE criteria_state SET is_current = 0 WHERE criterion_id = ? AND is_current = 1')
      .run(input.criterionId);
    db.prepare('UPDATE criteria_state SET is_current = 1 WHERE criterion_id = ? AND version = ?')
      .run(input.criterionId, toVersion);
    const version = setVersion(db);
    db.prepare(
      'INSERT INTO criteria_set_pointer (criteria_set_version, effective_at) VALUES (?, ?) '
      + 'ON CONFLICT (criteria_set_version) DO UPDATE SET effective_at = excluded.effective_at',
    ).run(version, new Date().toISOString());
    return version;
  })();
}

/** 指针历史 / pointer history */
function history(db) {
  return db.prepare('SELECT criteria_set_version, effective_at FROM criteria_set_pointer ORDER BY effective_at').all();
}

module.exports = { setVersion, pin, history };
