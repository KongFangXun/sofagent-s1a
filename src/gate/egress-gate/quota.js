'use strict';

/**
 * 云端升级链限流 / 成本计数位（RP-17 M4 · G9 / E11）。
 *
 * 口径（INPUT-VARIABLES §2.4 V-4；默认关闭、缺省不限额仅作 dev 观测位）：
 *  - 每租户滑动窗口限流：窗口内调用次数超 `rateMax` 即拒（fail-closed 回退本地 / 转人）；
 *  - 成本预算：调用数预算 `callBudget`、token 预算 `tokenBudget`，用尽即拒；
 *  - 计数为进程内内存态（跨重启可重置；站点持久化额度位归 M5 / 部署收口，本批不扩落盘面）；
 *  - 计数与拒绝原因随升级事件留痕（gate:escalate detail.usage / code）；不回显 key 与响应原文。
 *
 * 并发口径（R1-M4-01）：plan 段同步 `reserve` 原子预占槽位（1 次调用 + 估算 token 预留），
 * run 段按实际用量 `settle` 结算（成功按实际 token 调账，多退少补；失败/异常释放预留、不计 token）；
 * 预占即在余额内扣减预留额度，并发请求在首个回包返回前不会同时通过预检，三档上限进程内不被刷穿。
 *
 * 本件不发起任何网络请求、不做供应商编排；只做计数、预占与结算。
 */

const DEFAULT_RATE_WINDOW_MS = 60000;
const DEFAULT_RATE_MAX = 100;
const MAX_WINDOW_MS = 300000;

/** 非负整数解析；非法 / 越界回退缺省（配置错不改判法，不静默放宽） */
function intOr(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** 预算解析：空串 / 未设 ⇒ Infinity（不限额）；非负有限数生效，非法回退 Infinity */
function budgetOr(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/** 从 env 归一计数配置 / normalize quota config from env */
function configFromEnv(env = process.env) {
  return {
    rateWindowMs: intOr(env.S1A_GATE_ESCALATE_RATE_WINDOW_MS, DEFAULT_RATE_WINDOW_MS, 1, MAX_WINDOW_MS),
    rateMax: intOr(env.S1A_GATE_ESCALATE_RATE_MAX, DEFAULT_RATE_MAX),
    callBudget: budgetOr(env.S1A_GATE_ESCALATE_CALL_BUDGET, Infinity),
    tokenBudget: budgetOr(env.S1A_GATE_ESCALATE_TOKEN_BUDGET, Infinity),
  };
}

/** 计数跟踪器（进程内；测试可注入新实例 / 生产用单例） */
class Tracker {
  constructor(cfg = {}) {
    this.rateWindowMs = cfg.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.rateMax = cfg.rateMax ?? DEFAULT_RATE_MAX;
    this.callBudget = cfg.callBudget ?? Infinity;
    this.tokenBudget = cfg.tokenBudget ?? Infinity;
    /** 已落账调用数 / token 数 */
    this.calls = 0;
    this.tokens = 0;
    /** 在途预占调用数 / token 预留（未结算） */
    this.reservedCalls = 0;
    this.reservedTokens = 0;
    this.windows = new Map();
  }

  /** 窗口槽位：过期即重置 / refresh a sliding window slot */
  slot(tenant, now = Date.now()) {
    let slot = this.windows.get(tenant);
    if (!slot || now >= slot.until) {
      slot = { count: 0, pending: 0, until: now + this.rateWindowMs };
      this.windows.set(tenant, slot);
    }
    return slot;
  }

  /**
   * 只读预检：未超限放行；否则回拒绝码（闭集）。不预占、不扣减。
   * @returns {{ok:true} | {ok:false, code:string}}
   */
  check(tenant, now = Date.now()) {
    if (this.callBudget !== Infinity && this.calls + this.reservedCalls >= this.callBudget) {
      return { ok: false, code: 'CALL_BUDGET_EXHAUSTED' };
    }
    if (this.tokenBudget !== Infinity && this.tokens + this.reservedTokens >= this.tokenBudget) {
      return { ok: false, code: 'TOKEN_BUDGET_EXHAUSTED' };
    }
    const slot = this.windows.get(tenant);
    if (slot && now < slot.until && slot.count + slot.pending >= this.rateMax) {
      return { ok: false, code: 'RATE_LIMITED' };
    }
    return { ok: true };
  }

  /**
   * 同步预检 + 原子预占：余额内扣减 1 次调用槽与 `estTokens` 预留；任一档超限即整单拒绝、不预占。
   * @param {string|null} tenant 租户键（口径与 record 一致；空落 null 共享窗口）
   * @param {number} estTokens 估算预留 token（plan 段按输入长度估算，run 段结算多退少补）
   * @returns {{ok:true, reservation:object} | {ok:false, code:string}}
   */
  reserve(tenant, estTokens = 1, now = Date.now()) {
    const est = Math.max(0, Math.round(Number(estTokens) || 0));
    if (this.callBudget !== Infinity && this.calls + this.reservedCalls >= this.callBudget) {
      return { ok: false, code: 'CALL_BUDGET_EXHAUSTED' };
    }
    if (this.tokenBudget !== Infinity && this.tokens + this.reservedTokens >= this.tokenBudget) {
      return { ok: false, code: 'TOKEN_BUDGET_EXHAUSTED' };
    }
    const slot = this.slot(tenant, now);
    if (slot.count + slot.pending >= this.rateMax) {
      return { ok: false, code: 'RATE_LIMITED' };
    }
    slot.pending += 1;
    this.reservedCalls += 1;
    this.reservedTokens += est;
    return { ok: true, reservation: { estTokens: est } };
  }

  /**
   * 结算：释放该笔在途预留，按实际用量落账。
   * 失败调用：calls=1、tokens=0（预留 token 全额释放）；成功：calls=1、tokens=实际用量。
   * @param {object} reservation `reserve` 产出；缺失不抛错、不落账（fail-closed 不放宽）
   */
  settle(tenant, reservation, { calls = 1, tokens = 0 } = {}, now = Date.now()) {
    if (!reservation) return;
    const slot = this.windows.get(tenant);
    if (slot && slot.pending > 0) slot.pending -= 1;
    this.reservedCalls = Math.max(0, this.reservedCalls - 1);
    this.reservedTokens = Math.max(0, this.reservedTokens - (reservation.estTokens || 0));
    this.calls += calls;
    this.tokens += Math.max(0, Math.round(tokens));
    if (slot) slot.count += calls;
  }

  /** 释放预留：异常中断 / 未进 run 时回滚在途槽位，不落账 */
  release(tenant, reservation) {
    this.settle(tenant, reservation, { calls: 0, tokens: 0 });
  }

  /** 直接落账（不经预占；兼容既有直调路径）。失败调用也记调用数，tokens 记 0 */
  record(tenant, { calls = 1, tokens = 0 } = {}, now = Date.now()) {
    const slot = this.slot(tenant, now);
    slot.count += calls;
    this.calls += calls;
    this.tokens += Math.max(0, Math.round(tokens));
  }

  /** 留痕快照（不回显敏感件）/ snapshot for audit detail */
  snapshot() {
    return { calls: this.calls, tokens: this.tokens, rateMax: this.rateMax, rateWindowMs: this.rateWindowMs };
  }

  /** 测试复位 / test-only reset */
  _reset() {
    this.calls = 0;
    this.tokens = 0;
    this.reservedCalls = 0;
    this.reservedTokens = 0;
    this.windows.clear();
  }
}

/** 进程内单例（生产默认）；测试经 `new Tracker()` 注入隔离实例 */
const singleton = new Tracker();

module.exports = { Tracker, configFromEnv, singleton, DEFAULT_RATE_WINDOW_MS, DEFAULT_RATE_MAX };
