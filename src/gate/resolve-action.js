'use strict';

/**
 * 判据 → 动作：十档定位 + 生命周期分态读表。从 `request.js` 抽出（该件压 300 行线），
 * 读表一律按 `tenantId` 过滤——无租户即读不到。`derived` 态读不到表按 fail-closed 转 `ask`；
 * `provisional` / `suspended` / 未注册三态不可复算，同样 fail-closed 转 `ask`，不回落别家阈值。
 * Criterion → action: band lookup plus lifecycle-aware table reads, split out of request.js.
 * Every read is tenant-scoped; without a tenant nothing is read. A derived criterion
 * without a table fails closed to ask; provisional/suspended/unregistered do too.
 */

const bands = require('./bands');
// RP-16 M1：energy 只加严纯函数（未接线）。阈值 R2 签核后另批启用；本批 resolveAction 不调用它。
// Energy-only tightening pure function (not wired); exported here for the signed-threshold batch.
const { tightenByEnergy } = require('./deciders/signals');

/**
 * 生命周期行按**被选中的那一版**查（灰度候选版也有自己的 state 行），见 `bands.readStateRow`。
 * The lifecycle row is read for the picked version, candidate included.
 */
function resolveAction(db, criterion, dist, tenantId) {
  const stateRow = bands.readStateRow(db, criterion.criterionId, criterion.criterionVersion);
  const stateName = stateRow ? stateRow.threshold_state : 'provisional';
  const unregistered = !stateRow;
  // C3 风险 noul（t2-nonself-cert-*）：yes=风险存在，top1 取 dist.noul 保极性；旧 ref 仍取 max(p,1-p)。
  const isRiskNoul = criterion.primitive === 'noul' && typeof criterion.thresholdRef === 'string' && criterion.thresholdRef.startsWith('t2-nonself-cert-');
  const riskP = Number(dist.noul);
  if (isRiskNoul && (!Number.isFinite(riskP) || riskP < 0 || riskP > 1)) throw new Error('noul dist is not numeric');
  const top1 = isRiskNoul ? riskP : bands.top1Of(criterion.primitive, dist);
  const band = bands.bandOf(top1);
  // provisional / suspended / archived / unregistered 不可复算（replay 已标 not-replayable 或已退役）：
  // 按「不可 replay ⇒ 不可自动通过」fail-closed 转 ask 等人，不读阈值表、不按 local/pass 放行。
  // 与 derived 无表同一条收口路径：转 ask → awaiting_human，不派发。
  // Non-replayable lifecycle states must not auto-pass: fail closed to ask, the same
  // handover road a derived criterion without a table takes.
  if (stateName === 'provisional' || stateName === 'suspended' || stateName === 'archived' || unregistered) {
    const warn = unregistered
      ? 'criterion unregistered'
      : stateName === 'archived' ? 'criterion archived'
        : stateName === 'provisional' ? 'criterion provisional' : 'criterion suspended';
    return {
      stateName, top1, band, action: 'ask', verdict: bands.verdictOf('ask'),
      version: null, warn, unregistered,
    };
  }
  const row = bands.readThreshold(db, criterion.thresholdRef, tenantId);
  if (!row) {
    // derived 态读不到表 = 阈值退役 / 从未复核 / 不属本租户，不是常态：fail-closed 转 `ask`
    //（→ awaiting_human，不派发）。此前按 id 全局读，租户 B 能用租户 A 的阈值放行。
    // Derived without a table means retired, never reviewed, or another tenant's: fail closed
    // and ask. The read used to be global by id, so tenant B could pass on tenant A's table.
    return {
      stateName, top1, band, action: 'ask', verdict: bands.verdictOf('ask'),
      version: null, warn: 'threshold retired', unregistered,
    };
  }
  const action = bands.actionAt(band, row.value);
  return {
    stateName, top1, band, action, verdict: bands.verdictOf(action),
    version: row.version, warn: null, unregistered,
  };
}

module.exports = { resolveAction, tightenByEnergy };
