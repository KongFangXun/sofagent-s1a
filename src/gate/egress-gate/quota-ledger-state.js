'use strict';

/**
 * 持久化配额账本 · 纯状态形状件（RP-17 M10 · A4 300 行触顶拆分）。
 *
 * 只含：版本常量 / provider·tenant 键归一 / 空态工厂 / 装载期形状校验（含 windows 槽位
 * 形状校验，A3）。本件不触盘、不持锁、不依赖账本运行态；`quota-ledger.js` require 之，
 * 对外导出 `{ FileLedger, BrokenLedger, openLedger, LEDGER_VERSION }` 保持不变。
 *
 * 校验口径（坏态一律抛错，由外层收口为装载期 BrokenLedger / 运行期 LEDGER_BROKEN）：
 *  - 顶层 state 为对象；`version` 等于 LEDGER_VERSION；`providers` 为普通对象；
 *  - 每个 provider 桶为对象；`calls/tokens/reservedCalls/reservedTokens` 为非负有限数；
 *  - `windows` 为普通对象；每个槽位为对象：`count`/`pending` 为非负有限整数，
 *    `until` 为有限非负数（毫秒时间戳）。
 */

const LEDGER_VERSION = 1;

function providerKey(provider) {
  const p = String(provider || '').trim();
  return p === '' ? 'default' : p;
}
function tenantKey(tenant) {
  return tenant == null ? '__null__' : String(tenant);
}
function emptyState() {
  return { version: LEDGER_VERSION, updatedAt: null, providers: {} };
}
function emptyProvider() {
  return { calls: 0, tokens: 0, reservedCalls: 0, reservedTokens: 0, windows: {} };
}

/** 非负有限整数（计数 / 在途槽） */
function nonNegInt(v) { return Number.isInteger(v) && v >= 0; }

/** 校验落盘状态形状；坏态抛错（由外层收口为 fail-closed） */
function validateState(state) {
  if (!state || typeof state !== 'object') throw new Error('ledger 状态非对象');
  if (state.version !== LEDGER_VERSION) throw new Error(`ledger 版本不匹配 v${state.version}`);
  if (!state.providers || typeof state.providers !== 'object' || Array.isArray(state.providers)) {
    throw new Error('ledger.providers 非对象');
  }
  for (const [p, pv] of Object.entries(state.providers)) {
    if (!pv || typeof pv !== 'object') throw new Error(`ledger.providers.${p} 非对象`);
    for (const k of ['calls', 'tokens', 'reservedCalls', 'reservedTokens']) {
      if (!Number.isFinite(pv[k]) || pv[k] < 0) throw new Error(`ledger.providers.${p}.${k} 非法`);
    }
    if (!pv.windows || typeof pv.windows !== 'object' || Array.isArray(pv.windows)) {
      throw new Error(`ledger.providers.${p}.windows 非对象`);
    }
    for (const [tk, slot] of Object.entries(pv.windows)) {
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
        throw new Error(`ledger.providers.${p}.windows.${tk} 非对象`);
      }
      if (!nonNegInt(slot.count) || !nonNegInt(slot.pending)) {
        throw new Error(`ledger.providers.${p}.windows.${tk} count/pending 非法`);
      }
      if (!Number.isFinite(slot.until) || slot.until < 0) {
        throw new Error(`ledger.providers.${p}.windows.${tk} until 非法`);
      }
    }
  }
}

module.exports = {
  LEDGER_VERSION, providerKey, tenantKey, emptyState, emptyProvider, validateState,
};
