'use strict';

/**
 * 直通频控：按 (tenant, source) 的**滑动**分钟窗计数，超阈即不派发、转人。
 * Pass-through rate limiting: a sliding 60-second window keyed by tenant and source;
 * over the cap the work is not dispatched and the task goes to a human.
 * 窗内只存时间戳数组：旧的整窗计数器在跨边界时会重置，一分钟内能被放进两倍量。
 * Only timestamps are kept: a floor-aligned window resets at the boundary and lets
 * twice the cap through inside one rolling minute.
 * 状态落 `$S1A_HOME/ratelimit.json`：CLI 每次新进程，进程内计数留不住窗口。
 * 读改写全程持一把 O_EXCL 锁文件，避免并发进程互相覆盖丢计数。
 * The counter lives on disk because every CLI run is a new process; the whole
 * read-modify-write runs under one O_EXCL lock file so concurrent runs never
 * clobber each other's counts.
 */

const fs = require('node:fs');
const path = require('node:path');
const { dbHome } = require('../migrate');
const { transition } = require('../task-writer');
const filelock = require('./filelock');

const LIMIT_ID = 'sys.ratelimit.v1';
const DEFAULT_PER_MINUTE = 100;
const ASK_STATUS = 'awaiting_human';
const WINDOW_MS = 60000;
/** 计数文件 / counter file */
function stateFile(env) {
  return path.join(dbHome(env), 'ratelimit.json');
}

/** 锁文件 / lock file */
function lockFile(env) {
  return path.join(dbHome(env), 'ratelimit.lock');
}

/** 持锁执行：锁实现与判定件熔断表共用 `filelock.js`，一处口径不各抄一份。
 *  Run under the shared O_EXCL lock; stale locks are taken over there. */
function withLock(env, fn) {
  fs.mkdirSync(dbHome(env), { recursive: true });
  return filelock.withLock(lockFile(env), fn, 'ratelimit');
}

/**
 * 读计数表。不存在（ENOENT）= 首启，返 `{}`；其他错误带文件名 throw——此前一律吞成 `{}`，
 * 与 chain 熔断表同款：计数文件损坏静默变空窗，频控等于关掉却不留痕。
 * 与 `deciders/chain.js` 的 load 同口径：读失败（EISDIR / 权限）报 `unreadable`，parse 失败报 `malformed`。
 * Read the counters. ENOENT is a legitimate first start and reads as `{}`; anything else throws
 * with the file name — it used to swallow every error as an empty window, silently disabling the
 * limiter. Same contract as `deciders/chain.js`: read failures report `unreadable`, parse failures `malformed`.
 */
function load(env) {
  const file = stateFile(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`ratelimit state unreadable: ${file} (${err.message})`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`ratelimit state malformed: ${file} (${err.message})`);
  }
}

/**
 * 写计数表：先写 `.tmp` 再 rename——崩溃留的是旧文件或完整新文件，不是半截 JSON。
 * Persist counters atomically: write to a `.tmp` sibling, then rename, so a crash leaves
 * either the old file or the complete new one, never a half-written JSON.
 */
function save(env, state) {
  fs.mkdirSync(dbHome(env), { recursive: true });
  const target = stateFile(env);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, target);
}

/** 取一条记录的槽位；无 hits 数组的旧格式按空窗起算 / slot of one key */
function slotOf(state, key) {
  const slot = state[key];
  if (slot && Array.isArray(slot.hits)) return { hits: slot.hits, blocked: slot.blocked || 0 };
  return { hits: [], blocked: 0 };
}

/**
 * 读阈值；缺行回落内置值。无租户即按缺行处理（uncalibrated），不读别家的 `sys.ratelimit.v1`。
 * Read the threshold of this tenant; fall back to the built-in. Without a tenant the
 * row counts as missing (uncalibrated) rather than reading another tenant's limit.
 */
function limitOf(db, tenantId) {
  const tenant = typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null;
  const row = tenant === null ? undefined : db.prepare(
    `SELECT value FROM thresholds
      WHERE id = ? AND tenant_id = ? AND reviewed_at IS NOT NULL AND retired_at IS NULL
      ORDER BY version DESC LIMIT 1`,
  ).get(LIMIT_ID, tenant);
  if (!row) return { perMinute: DEFAULT_PER_MINUTE, calibrated: false };
  const perMinute = Number(JSON.parse(row.value).per_minute);
  if (!Number.isFinite(perMinute)) throw new Error(`${LIMIT_ID}: per_minute must be numeric`);
  return { perMinute, calibrated: true };
}

/** 拦下：blocked 只累加，不推新时间戳 / block without recording a new timestamp */
function block(options, env, state, key, slot, perMinute, calibrated, now) {
  const { taskId, status } = options;
  const hits = slot.hits.filter((ts) => ts > now - WINDOW_MS);
  const blocked = slot.blocked + 1;
  state[key] = { hits, blocked };
  save(env, state);
  // 以库里的真实状态为准：同一秒内多条被拦时，快照里的 status 可能已过期，
  // 直接再 transition 会撞「同值迁移被拒」。
  // Read the live status: a stale snapshot would re-transition an already-parked task.
  const row = options.db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
  if (row && row.status !== ASK_STATUS) {
    transition(taskId, ASK_STATUS, { env, reason: 'rate-limited' });
  }
  return { blocked: true, perMinute, calibrated, count: hits.length, blockedCount: blocked };
}

/**
 * 计一次并给结论：滑窗内（now-60s 之后）已达上限即拦，否则放行并盖一个时间戳。
 * Count once: at the cap inside the rolling minute the call is blocked, otherwise it
 * passes and stamps its own time. Reads and writes share one lock.
 */
function check(options) {
  const { db, env, tenantId, source } = options;
  const { perMinute, calibrated } = limitOf(db, tenantId);
  const key = `${tenantId || 'unknown'}|${source || 'manual'}`;
  const now = Date.now();
  return withLock(env, () => {
    const state = load(env);
    const slot = slotOf(state, key);
    const hits = slot.hits.filter((ts) => ts > now - WINDOW_MS);
    if (hits.length >= perMinute) {
      return block(options, env, state, key, { hits, blocked: slot.blocked },
        perMinute, calibrated, now);
    }
    hits.push(now);
    state[key] = { hits, blocked: slot.blocked };
    save(env, state);
    return { blocked: false, perMinute, calibrated, count: hits.length, blockedCount: slot.blocked };
  });
}

module.exports = { check, limitOf, load, save, stateFile, DEFAULT_PER_MINUTE };