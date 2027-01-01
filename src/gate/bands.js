'use strict';

/**
 * 十档定位与读表。等宽十档：`band = min(9, floor(top1 × 10))`。
 * Ten-band lookup: band = min(9, floor(top1 * 10)), clamped so 1.0 lands in band_9.
 * 读表规则单值（`src/gate/bands.js` `readThreshold`）：只认已复核且未退役的最新一行。
 * 读不到时一律 fail-closed：provisional / suspended / 未注册三态不可复算，derived 读不到表
 * 是异常（表退役或从未复核），三者都转 `ask`，见 `resolve-action.js`。
 * 所有读表按 `tenant_id` 过滤：无租户即读不到（fail-closed），不回落到别家的阈值。
 * The read rule is single-valued: newest reviewed, non-retired row of the tenant. A miss
 * fails closed to ask in every lifecycle: provisional/suspended/unregistered are
 * non-replayable, and a derived row with no table is an exception (see resolve-action.js).
 * Every read is tenant-scoped; without a tenant nothing is read.
 */

/** 十档读表只对 choice / noul：score 是序数，跨原语不可比 / ten bands are choice and noul only */
const UNSUPPORTED_SCORE = 'score 原语无十档读表口径（序数不可跨原语比）';

/** top-1：noul 取 max(p, 1−p)；choice 取候选最大值 / top-1 probability */
function top1Of(primitive, dist) {
  if (primitive === 'noul') {
    const p = Number(dist.noul);
    if (!Number.isFinite(p)) throw new Error('noul dist is not numeric');
    return Math.max(p, 1 - p);
  }
  // score 不是概率：排序分数无 [0,1] 语义，也不该拿 choice 的文案冒充原因。
  // A score is a ranking, not a probability: say so instead of blaming an empty choice dist.
  if (primitive === 'score') {
    const err = new Error(UNSUPPORTED_SCORE);
    err.code = 'E_PRIMITIVE_UNSUPPORTED';
    throw err;
  }
  const values = Object.values(dist.choice || {}).map(Number);
  if (values.length === 0) throw new Error('choice dist is empty');
  if (values.some((v) => !Number.isFinite(v))) throw new Error('choice dist has a non-numeric value');
  return Math.max(...values);
}

/** 十档定位，clamp 到 0–9 / band index, clamped to 0–9 */
function bandOf(top1) {
  return Math.min(9, Math.floor(top1 * 10));
}

/** 动作 → verdict：只有 ask 弃权 / action to verdict; only ask abstains */
function verdictOf(action) {
  return action === 'ask' ? 'abstain' : 'pass';
}

/**
 * 租户实参：非空字符串才算；缺失即 null（调用方据此 fail-closed，不回落到全表读）。
 * threshold 行按 `(id, version)` 全局唯一键入库但带 `tenant_id`，不按租户读等于让 A 的阈值管 B。
 * A usable tenant is a non-empty string; anything else reads as null so the caller can fail
 * closed instead of falling back to a cross-tenant read.
 */
function tenantOf(tenantId) {
  return typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null;
}

/**
 * 运行时读表：本租户已复核、未退役的最新一行；无租户即读不到。
 * Newest reviewed, non-retired row of this tenant; without a tenant nothing is read.
 */
function readThreshold(db, thresholdRef, tenantId) {
  const tenant = tenantOf(tenantId);
  if (tenant === null) return null;
  const sql = `SELECT value, version FROM thresholds
                WHERE id = :ref AND tenant_id = :tenant
                  AND reviewed_at IS NOT NULL AND retired_at IS NULL
                ORDER BY version DESC LIMIT 1`;
  return db.prepare(sql).get({ ref: thresholdRef, tenant }) || null;
}

/**
 * 该 ref 的 bootstrap 行版本（provisional 期填它，不校验复核状态）；无租户即 null。
 * Bootstrap row version of this tenant; null without a tenant.
 */
function readBootstrapVersion(db, thresholdRef, tenantId) {
  const tenant = tenantOf(tenantId);
  if (tenant === null) return null;
  const sql = `SELECT version FROM thresholds
                WHERE id = :ref AND tenant_id = :tenant AND retired_at IS NULL
                ORDER BY version DESC LIMIT 1`;
  const row = db.prepare(sql).get({ ref: thresholdRef, tenant });
  return row ? row.version : null;
}

/**
 * 生命周期行：先按被选中那版 `(criterion_id, version)` 查，该版本无行才回落当前指针行。
 * 灰度候选版（`is_current=0`）有自己的 state 行；只按 `is_current = 1` 查会把候选版
 * 读成当前版的形态（候选 derived 被判成 provisional），随之读不到它自己的阈值表。
 * The lifecycle row for the picked version, falling back to the current pointer only when
 * that version has none. A gray candidate carries its own row, and reading by
 * `is_current = 1` alone would hand it the current version's state.
 */
function readStateRow(db, criterionId, version) {
  const byVersion = db.prepare(
    `SELECT threshold_state FROM criteria_state WHERE criterion_id = ? AND version = ?`,
  ).get(criterionId, version);
  if (byVersion) return byVersion;
  return db.prepare(
    `SELECT threshold_state FROM criteria_state WHERE criterion_id = ? AND is_current = 1`,
  ).get(criterionId) || null;
}

/** 十档 JSON 里取该档动作 / action of that band */
function actionAt(band, valueJson) {
  const table = JSON.parse(valueJson);
  const action = table[`band_${band}`];
  if (!action) throw new Error(`threshold table missing band_${band}`);
  return action;
}

module.exports = {
  top1Of, bandOf, verdictOf, readThreshold, readBootstrapVersion, readStateRow, actionAt, tenantOf,
  UNSUPPORTED_SCORE,
};