'use strict';

/**
 * 压缩参数 N / τ_A / τ_B：住在阈值表的保留命名空间 `sys.compression.v1`。
 * Compression parameters live in the thresholds table under `sys.compression.v1`.
 * 缺行 ⇒ 内置初值并告警：缺参数是降级，不是故障。
 * A missing row falls back to built-in defaults and warns; missing params degrade, not fail.
 */

const DEFAULTS = Object.freeze({ N: 200, tauA: 0.8, tauB: 0.65 });
const PARAM_ID = 'sys.compression.v1';

/**
 * 读参数行；读不到返回初值 + calibrated:false。无租户即按缺行处理，不读别家的 `sys.compression.v1`。
 * Read this tenant's params; fall back to the defaults. Without a tenant the row counts as
 * missing rather than reading another tenant's numbers.
 */
function loadParams(db, tenantId) {
  const tenant = typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null;
  const row = tenant === null ? undefined : db.prepare(
    `SELECT value FROM thresholds
      WHERE id = ? AND tenant_id = ? AND reviewed_at IS NOT NULL AND retired_at IS NULL
      ORDER BY version DESC LIMIT 1`,
  ).get(PARAM_ID, tenant);
  if (!row) return { ...DEFAULTS, calibrated: false };
  const parsed = JSON.parse(row.value);
  const N = Number(parsed.N);
  const tauA = Number(parsed.tau_A);
  const tauB = Number(parsed.tau_B);
  if (!Number.isFinite(N) || !Number.isFinite(tauA) || !Number.isFinite(tauB)) {
    throw new Error(`${PARAM_ID}: value needs numeric N, tau_A, tau_B`);
  }
  return { N, tauA, tauB, calibrated: true };
}

module.exports = { loadParams, DEFAULTS, PARAM_ID };