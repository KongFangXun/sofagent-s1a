'use strict';

/**
 * 判定件熔断（与 `gate/deciders/chain.js:20-21` 等价口径）：连续 2 次失败熔断 60s。
 *
 * 复用方式说明：chain.js 的熔断表落 `$S1A_HOME/breaker.json` 且收口依赖
 * `dbHome` / `task-writer.transition`（任务态写库）；Gate 判定位不挂任务账本、
 * M1 为进程内判定，故本模块在进程内实现同参数等价熔断（BREAK_AFTER=2 /
 * COOLDOWN_MS=60000 与 chain.js 一致），不改 chain.js 语义。M2 服务化若需跨进程
 * 熔断留档，再按 chain.js 落盘口径对接。
 *
 * 熔断打开期间的判定请求直接 fail-closed（throw），由 judge 收口为 block 转人；
 * 不静默回落 stub 裸放行。
 */

const { BREAK_AFTER, COOLDOWN_MS } = require('./env');

const state = new Map();

function keyOf(provider, criterionId) {
  return `${provider}:${criterionId}`;
}

/** 熔断是否在冷却期内 / breaker open within cooldown */
function isOpen(key, now = Date.now()) {
  const slot = state.get(key);
  return Boolean(slot && slot.until && now < slot.until);
}

/** 记一次成功：清掉该档连续计数 / record a success */
function recordSuccess(key) {
  state.delete(key);
}

/** 记一次连续失败；返回是否刚刚熔断 / record failure, return whether it tripped */
function recordFailure(key, now = Date.now()) {
  const slot = state.get(key) || { count: 0, until: 0 };
  slot.count += 1;
  let broke = false;
  if (slot.count >= BREAK_AFTER) {
    slot.until = now + COOLDOWN_MS;
    slot.count = 0;
    broke = true;
  }
  state.set(key, slot);
  return broke;
}

/**
 * 包一次判定：熔断打开即拒；成功清计数，失败累加并在达到 BREAK_AFTER 时熔断。
 * Wrap one decide call; open breaker rejects, success resets, failure accumulates.
 */
function guard(provider, criterionId, fn) {
  const key = keyOf(provider, criterionId);
  if (isOpen(key)) {
    throw Object.assign(new Error('判定件熔断中（连续失败已达阈值，冷却 60s）'), {
      code: 'E_GATE_BREAKER_OPEN',
    });
  }
  let result;
  try {
    result = fn();
  } catch (err) {
    recordFailure(key);
    throw err;
  }
  recordSuccess(key);
  return result;
}

/** 测试复位 / test-only reset */
function _reset() {
  state.clear();
}

module.exports = { guard, isOpen, recordSuccess, recordFailure, _reset, BREAK_AFTER, COOLDOWN_MS };
