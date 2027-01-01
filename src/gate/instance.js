'use strict';

/**
 * 实例注册、粘性与溢出。粘性单位 = (tenant, user)；过载溢出标 `non-primary` 走冷启动。
 * Instance registry with (tenant, user) stickiness; an overloaded primary spills to the
 * next healthy instance and is flagged non-primary so it takes the cold-start path.
 * 心跳缺失超过窗口即视作 `unknown`：不派新活，但不算故障。
 */

const crypto = require('node:crypto');

const HEALTH_WINDOW_MS = 5 * 60 * 1000;
const BUSY = "('running','awaiting_human')";

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 注册或更新实例 / register or refresh an instance */
function add(db, input) {
  if (!input.id) throw new Error('instance add needs --id');
  const capacity = Number(input.capacity === undefined ? 1 : input.capacity);
  if (!Number.isInteger(capacity) || capacity < 1) throw new Error('capacity must be a positive integer');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO instance (instance_id, host, slot, capacity, healthy, last_seen)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(instance_id) DO UPDATE SET host = excluded.host, slot = excluded.slot,
       capacity = excluded.capacity, healthy = 1, last_seen = excluded.last_seen`,
  ).run(input.id, input.host || null, input.slot || null, capacity, now);
  return db.prepare('SELECT * FROM instance WHERE instance_id = ?').get(input.id);
}

/** 心跳 / heartbeat */
function heartbeat(db, id) {
  const info = db.prepare('UPDATE instance SET healthy = 1, last_seen = ? WHERE instance_id = ?')
    .run(new Date().toISOString(), id);
  if (info.changes !== 1) throw new Error(`instance not found: ${id}`);
}

/**
 * 全部实例（读侧判健康：表内 healthy=1 但心跳过窗或 last_seen 不可解析 ⇒ 返回 healthy=0，不写表）。
 * 条件取「不在窗口内」的否定式而非「过窗」：NaN 的任何比较都是 false，写 `> WINDOW` 会把
 * `last_seen='garbage'` 放成健康（fail-open），取反后 NaN 落入降级（fail-closed）。
 * List instances, health read-side. The negated "inside the window" test fails closed:
 * an unparseable `last_seen` (NaN) compares false either way, so `> WINDOW` would leave it healthy.
 */
function list(db, now = Date.now()) {
  return db.prepare('SELECT * FROM instance ORDER BY instance_id').all().map((row) => (
    row.healthy === 1 && !(now - Date.parse(row.last_seen) <= HEALTH_WINDOW_MS) ? { ...row, healthy: 0 } : row
  ));
}

/** 可用实例：健康且心跳在窗口内，按 id 升序 / healthy and fresh, sorted by id */
function available(db, now = Date.now()) {
  return list(db, now).filter((row) => row.healthy === 1);
}

/** 当前负载 / current load of one instance */
function load(db, instanceId) {
  return db.prepare(
    `SELECT count(*) AS n FROM tasks WHERE assignee = ? AND status IN ${BUSY}`,
  ).get(instanceId).n;
}

/** 选实例：粘性优先，超容顺延并标 non-primary / sticky pick with overflow */
function pick(db, who) {
  const pool = available(db, who.now || Date.now());
  if (pool.length === 0) throw new Error('no healthy instance');
  const start = parseInt(sha256(`${who.tenant}|${who.user}`).slice(0, 8), 16) % pool.length;
  for (let step = 0; step < pool.length; step += 1) {
    const candidate = pool[(start + step) % pool.length];
    if (load(db, candidate.instance_id) < candidate.capacity) {
      return { instanceId: candidate.instance_id, nonPrimary: step > 0 };
    }
  }
  throw new Error('no healthy instance');
}

module.exports = { add, heartbeat, list, available, load, pick, HEALTH_WINDOW_MS };
