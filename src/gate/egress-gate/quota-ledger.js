'use strict';

/**
 * 持久化配额账本（RP-17 M9 · #9 · E11/E12 成本与限流落盘位）。
 * provider × tenant 滑动窗口计数 / 预算；落盘 JSON 重启不丢；进程间经 O_EXCL 锁文件 +
 * owner token 串行读-改-写（见 quota-ledger-lock.js）。fail-closed（M9 · O-1）：损坏 /
 * 不可写 / 校验失败 / 锁超时 / 运行期 I/O 故障一律 LEDGER_BROKEN，不抛泛化异常、不静默
 * 清零、不回落内存态 `quota.singleton`；故障即置粘性 `broken`，后续不再触盘。未设
 * `S1A_GATE_TP_QUOTA_LEDGER` ⇒ 退回既有内存 `quota.Tracker`（口径不变）。不读 key/secret。
 */

const fs = require('node:fs');
const path = require('node:path');
const quota = require('./quota');
const lock = require('./quota-ledger-lock');
const {
  LEDGER_VERSION, providerKey, tenantKey, emptyState, emptyProvider, validateState,
} = require('./quota-ledger-state');

/** 异常 → 短原因（不回显堆栈 / 路径细节）；code 归 io / json / state */
function failReason(err, fallback) {
  const code = err && err.code;
  if (code === 'ENOENT') return 'file-vanished';
  if (code === 'EACCES' || code === 'EPERM') return `access-denied:${code}`;
  if (code === 'ENOTDIR' || code === 'EROFS' || code === 'ENOSPC') return `disk-io:${code}`;
  const msg = String((err && err.message) || err || fallback).split('\n')[0];
  return /JSON|损坏|版本|非法|非对象/.test(msg) ? msg : fallback;
}
/** 文件持久化账本；接口与 quota.Tracker 同形（check/reserve/settle/release/record/snapshot） */
class FileLedger {
  constructor(file, cfg, provider, state, hadFile) {
    this.file = file;
    this.lockFile = `${file}.lock`;
    this.cfg = cfg;
    this.provider = providerKey(provider);
    this.state = state;
    this.hadFile = hadFile; // 装载期文件是否已存在（运行期 ENOENT 不得静默清零）
    this.broken = false;
    this.brokenReason = null;
    this.rateWindowMs = cfg.rateWindowMs;
    this.rateMax = cfg.rateMax;
    this.callBudget = cfg.callBudget;
    this.tokenBudget = cfg.tokenBudget;
  }

  _markBroken(reason) { this.broken = true; this.brokenReason = reason; }
  _deny(reason) { this._markBroken(reason); return { ok: false, code: 'LEDGER_BROKEN', reason }; }
  _acquireLock() {
    try { return lock.acquire(this.lockFile); }
    catch (err) { this._markBroken(err.reason || 'lock-failed'); return null; }
  }

  _readLocked() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); }
    catch (err) {
      if (err && err.code === 'ENOENT' && !this.hadFile) return emptyState();
      throw err;
    }
    let state;
    try { state = JSON.parse(raw); } catch { throw new Error('ledger JSON 损坏'); }
    validateState(state);
    return state;
  }

  _writeLocked(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, this.file);
  }

  /** 决策路径读写：故障收口 LEDGER_BROKEN（不抛泛化异常）；返回 fn 结果或拒绝件。
   *  拒绝路径（预算耗尽 / RATE_LIMITED）不重写账本：不落 tmp、不 rename，文件内容与
   *  mtime 不变，锁正常释放；成功 reserve 与 settle/record 路径照旧写。 */
  _mutate(fn) {
    if (this.broken) return { ok: false, code: 'LEDGER_BROKEN', reason: this.brokenReason };
    const handle = this._acquireLock();
    if (!handle) return { ok: false, code: 'LEDGER_BROKEN', reason: this.brokenReason };
    try {
      const state = this._readLocked();
      const pv = state.providers[this.provider] || emptyProvider();
      const out = fn(pv);
      if (out && out.ok === false) return out; // 拒绝：内存槽不落盘，文件原样保留
      state.providers[this.provider] = pv;
      this._writeLocked(state);
      return out;
    } catch (err) {
      return this._deny(failReason(err, 'write-failed'));
    } finally {
      lock.release(this.lockFile, handle);
    }
  }

  /** 记账路径（settle/release/record）：故障置 broken 并变 no-op，绝不外抛 */
  _mutateNoop(fn) {
    if (this.broken) return;
    const handle = this._acquireLock();
    if (!handle) return;
    try {
      const state = this._readLocked();
      const pv = state.providers[this.provider] || emptyProvider();
      fn(pv);
      state.providers[this.provider] = pv;
      this._writeLocked(state);
    } catch (err) {
      this._markBroken(failReason(err, 'write-failed'));
    } finally {
      lock.release(this.lockFile, handle);
    }
  }

  _budgetBlocked(pv) {
    if (this.callBudget !== Infinity && pv.calls + pv.reservedCalls >= this.callBudget) return 'CALL_BUDGET_EXHAUSTED';
    if (this.tokenBudget !== Infinity && pv.tokens + pv.reservedTokens >= this.tokenBudget) return 'TOKEN_BUDGET_EXHAUSTED';
    return null;
  }

  _prune(pv, now) {
    for (const [tk, slot] of Object.entries(pv.windows)) {
      if (now >= slot.until) delete pv.windows[tk];
    }
  }

  _slot(pv, tenant, now) {
    const tk = tenantKey(tenant);
    let slot = pv.windows[tk];
    if (!slot || now >= slot.until) {
      slot = { count: 0, pending: 0, until: now + this.rateWindowMs };
      pv.windows[tk] = slot;
    }
    return slot;
  }

  /** 只读预检（不预占、不落盘）；故障拒放行 */
  check(tenant, now = Date.now()) {
    if (this.broken) return { ok: false, code: 'LEDGER_BROKEN', reason: this.brokenReason };
    const handle = this._acquireLock();
    if (!handle) return { ok: false, code: 'LEDGER_BROKEN', reason: this.brokenReason };
    try {
      const state = this._readLocked();
      const pv = state.providers[this.provider] || emptyProvider();
      const blocked = this._budgetBlocked(pv);
      if (blocked) return { ok: false, code: blocked };
      const slot = pv.windows[tenantKey(tenant)];
      if (slot && now < slot.until && slot.count + slot.pending >= this.rateMax) {
        return { ok: false, code: 'RATE_LIMITED' };
      }
      return { ok: true };
    } catch (err) {
      return this._deny(failReason(err, 'read-failed'));
    } finally {
      lock.release(this.lockFile, handle);
    }
  }

  /** 同步预检 + 原子预占；任一档超限整单拒绝、不预占、不落盘 */
  reserve(tenant, estTokens = 1, now = Date.now()) {
    const est = Math.max(0, Math.round(Number(estTokens) || 0));
    return this._mutate((pv) => {
      const blocked = this._budgetBlocked(pv);
      if (blocked) return { ok: false, code: blocked };
      const slot = this._slot(pv, tenant, now);
      if (slot.count + slot.pending >= this.rateMax) {
        return { ok: false, code: 'RATE_LIMITED' };
      }
      slot.pending += 1;
      pv.reservedCalls += 1;
      pv.reservedTokens += est;
      return { ok: true, reservation: { estTokens: est } };
    });
  }

  /** 结算：释放在途预留，按实际用量落账；预留缺失 / 账本故障不抛错、不落账 */
  settle(tenant, reservation, { calls = 1, tokens = 0 } = {}, now = Date.now()) {
    if (!reservation) return;
    this._mutateNoop((pv) => {
      const slot = pv.windows[tenantKey(tenant)];
      if (slot && slot.pending > 0) slot.pending -= 1;
      pv.reservedCalls = Math.max(0, pv.reservedCalls - 1);
      pv.reservedTokens = Math.max(0, pv.reservedTokens - (reservation.estTokens || 0));
      pv.calls += calls;
      pv.tokens += Math.max(0, Math.round(tokens));
      if (slot) slot.count += calls;
      this._prune(pv, now);
    });
  }

  /** 释放预留：异常中断回滚在途槽位，不落账 */
  release(tenant, reservation) { this.settle(tenant, reservation, { calls: 0, tokens: 0 }); }

  /** 直接落账（不经预占；兼容直调路径）；故障 no-op 不抛 */
  record(tenant, { calls = 1, tokens = 0 } = {}, now = Date.now()) {
    this._mutateNoop((pv) => {
      const slot = this._slot(pv, tenant, now);
      slot.count += calls;
      pv.calls += calls;
      pv.tokens += Math.max(0, Math.round(tokens));
      this._prune(pv, now);
    });
  }

  /** 留痕快照（只读；不含凭据）；故障返回 `{persisted:false, broken:true}` 而不抛 */
  snapshot() {
    if (this.broken) {
      return { persisted: false, broken: true, provider: this.provider, reason: this.brokenReason };
    }
    const handle = this._acquireLock();
    if (!handle) {
      return { persisted: false, broken: true, provider: this.provider, reason: this.brokenReason };
    }
    try {
      const state = this._readLocked();
      const pv = state.providers[this.provider] || emptyProvider();
      return {
        calls: pv.calls, tokens: pv.tokens, rateMax: this.rateMax,
        rateWindowMs: this.rateWindowMs, persisted: true, broken: false, provider: this.provider,
      };
    } catch (err) {
      this._markBroken(failReason(err, 'read-failed'));
      return { persisted: false, broken: true, provider: this.provider, reason: this.brokenReason };
    } finally {
      lock.release(this.lockFile, handle);
    }
  }

  /** 装载：读盘校验；坏态 / 不可读抛错（由 openLedger 收口为 BrokenLedger） */
  static open(file, cfg, provider) {
    let state;
    let hadFile = true;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      state = JSON.parse(raw);
      validateState(state);
    } catch (err) {
      if (err && err.code === 'ENOENT') { state = emptyState(); hadFile = false; }
      else throw new Error(`ledger 不可装载：${String(err && err.message || err).split('\n')[0]}`);
    }
    return new FileLedger(file, cfg, provider, state, hadFile);
  }
}

/** fail-closed 坏账本：预检 / 预占全拒；结算 / 释放 / 记录空操作，不回落内存态 */
class BrokenLedger {
  constructor(cfg) { this.cfg = cfg; }
  check() { return { ok: false, code: 'LEDGER_BROKEN' }; }
  reserve() { return { ok: false, code: 'LEDGER_BROKEN' }; }
  settle() { /* no-op：坏账不落账 */ }
  release() { /* no-op */ }
  record() { /* no-op */ }
  snapshot() { return { persisted: false, broken: true }; }
}

/**
 * 按 env 解析账本：未设路径 ⇒ 复用既有进程内 `quota.singleton`（跨调用 / 跨段共享同一计数位，
 * 不新建 Tracker）；已设 ⇒ 持久化 FileLedger；装载失败 ⇒ BrokenLedger（fail-closed）。
 */
function openLedger(env = process.env, opts = {}) {
  const cfg = opts.quotaCfg || quota.configFromEnv({
    S1A_GATE_ESCALATE_RATE_WINDOW_MS: env.S1A_GATE_TP_RATE_WINDOW_MS,
    S1A_GATE_ESCALATE_RATE_MAX: env.S1A_GATE_TP_RATE_MAX,
    S1A_GATE_ESCALATE_CALL_BUDGET: env.S1A_GATE_TP_CALL_BUDGET,
    S1A_GATE_ESCALATE_TOKEN_BUDGET: env.S1A_GATE_TP_TOKEN_BUDGET,
  });
  const file = String(env.S1A_GATE_TP_QUOTA_LEDGER || '').trim();
  if (file === '') return quota.singleton;
  try {
    return FileLedger.open(file, cfg, opts.provider || 'default');
  } catch (err) {
    const broken = new BrokenLedger(cfg);
    broken.loadError = String(err && err.message || err);
    return broken;
  }
}

module.exports = { FileLedger, BrokenLedger, openLedger, LEDGER_VERSION };
