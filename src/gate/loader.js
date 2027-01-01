'use strict';

/**
 * 判据快照与灰度选版。`open()` 一次性装载，进程内**不重载**（`AGENTS.md` §3 硬线 3）。
 * Snapshot loader; open() loads once and never watches the filesystem.
 * `pick()` 按 (tenant, user, criterion_id) 哈希决定读 candidate 还是 current，
 * 同一人同一判据在同一快照内恒同版。
 */

const crypto = require('node:crypto');
const { openDb } = require('../migrate');
const { loadCriteria } = require('./criteria');
const bands = require('./bands');

const DEFAULT_GRAY = 10;

/** 判据键 / snapshot key */
function keyOf(criterion) {
  return `${criterion.criterionId}:${criterion.criterionVersion}`;
}

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 灰度比例：缺省 DEFAULT_GRAY；非法值即拒，不静默——NaN → 全员不灰度，>100 → 全员灰度，
 *  两者都让「灰度」名存实亡而不报错 / gray ratio: default DEFAULT_GRAY; reject non-numeric or out of [0,100] */
function readGrayPct(env) {
  // 空串 / 全空白 = 未设（走缺省），不交给 Number——Number('')=0 会把「设成空」当合法 0 全员不灰度
  const raw = env.S1A_GRAY_PCT;
  const v = Number(raw === undefined || String(raw).trim() === '' ? DEFAULT_GRAY : raw);
  if (!Number.isFinite(v) || v < 0 || v > 100) {
    throw new Error(`S1A_GRAY_PCT must be a number in [0, 100], got ${JSON.stringify(env.S1A_GRAY_PCT)}`);
  }
  return v;
}

/**
 * 一次装载出快照。`archived`（退役）判据一律不进装载集；给了 `tenantId` 再核 derived 态
 * 判据的阈值行（本租户 · 已复核 · 未退役）：核不到的不进装载集，`unavailable` 里留痕——
 * 此前只读 state 行，退役了阈值的 derived 判据照样装载，等派发到 `resolveAction` 才
 * fail-closed 转 ask；装载期就摘掉，快照内 `effective()` 不再把它当可用判据。无 `tenantId`
 * 不核 derived 阈值（调用方在读到任务租户之前开的快照，核不了），主路径 `runRequest` 必传。
 * Load one snapshot. With a tenant, every derived criterion must still have a reviewed,
 * non-retired threshold row of that tenant; those without one are left out and traced in
 * `unavailable` as `criteria-unavailable:<id>`. Without a tenant nothing is checked —
 * the request path always passes one.
 *
 * `unavailable` / `dropped` 按 `criterion_id:version` 键控：同一判据 retired v1 不得把
 * 候选 v2 一并摘掉——此前按 `criterion_id` 键控，v1 归档即整条判据「不可用」，v2 照样命中不了。
 * `unavailable` / `dropped` are keyed by `criterion_id:version`: a retired v1 must not
 * shadow a live v2 of the same criterion.
 */
function open(env = process.env, tenantId) {
  const grayPct = readGrayPct(env); // 配置错第一时间拒，不等开库
  const db = openDb(env);
  try {
    const rows = db.prepare('SELECT criterion_id, version, threshold_state, is_current FROM criteria_state').all();
    const byKey = new Map();
    for (const criterion of loadCriteria(env)) byKey.set(keyOf(criterion), criterion);
    const current = new Map();
    const candidate = new Map();
    const unavailable = new Map();
    const dropped = new Map();
    for (const row of rows) {
      const key = `${row.criterion_id}:${row.version}`;
      if (!byKey.has(key)) continue;
      // 退役（archived）判据不进装载集：归档版若仍留在 candidate，灰度命中即可复活承接
      // 流量并把归档判定落库。生命周期态与租户无关，无 tenantId 时同样剔除。
      // Retired criteria never enter the load set: an archived version left in candidate can
      // be revived on a gray hit and persist an archived verdict. The state is tenant-independent.
      if (row.threshold_state === 'archived') {
        unavailable.set(key, `criteria-archived:${row.criterion_id}@${row.version}`);
        continue;
      }
      if (row.threshold_state === 'derived' && tenantId !== undefined) {
        const threshold = bands.readThreshold(db, byKey.get(key).thresholdRef, tenantId);
        // 仅 current 阈值缺失/退役进 dropped 回捞；纯候选缺阈值不塞 dropped，留 candidate 走 pick 灰度桶。
        if (!threshold && row.is_current === 1) {
          unavailable.set(key, `criteria-unavailable:${row.criterion_id}@${row.version}`);
          dropped.set(key, byKey.get(key));
          continue;
        }
      }
      if (row.is_current === 1) current.set(row.criterion_id, key);
      else candidate.set(row.criterion_id, key);
    }
    // 无 state 行的判据按 current 形态装载（无行 = provisional），否则会被误丢；
    // 有 state 行却因阈值退役被摘的判据不在此列——它们不是「无行」，不能从后门装回。
    // `dropped` 只收 derived 阈值缺失/退役被摘项（供 request 阈值退役回退判 ask）；archived 与纯候选
    // 灰度未命中不进 `dropped`，避免被 dropped 回捞复活成判定（纯候选未命中经 pick 返 null 走直通）。
    for (const [key, criterion] of byKey) {
      const id = criterion.criterionId;
      if (!current.has(id) && !candidate.has(id) && !unavailable.has(key)) current.set(id, key);
    }
    return {
      byKey, current, candidate, grayPct, dropped,
      unavailable: [...unavailable.values()], loadedAt: new Date().toISOString(),
    };
  } finally {
    db.close();
  }
}

/** 灰度桶 / gray bucket for one (tenant, user, criterion) */
function bucket(tenant, user, criterionId) {
  return parseInt(sha256(`${tenant}|${user}|${criterionId}`).slice(0, 8), 16) % 100;
}

/**
 * 选版：命中灰度读 candidate，否则 current。
 * Pick candidate on a gray hit, current otherwise.
 * 只有候选没有 current 时同样过灰度桶：未命中返 null（读侧拿不到任何版），不白给候选——
 * 此前 `!cur` 直接返候选，灰度比例形同虚设，灰度 0 时 200/200 全员拿到候选。
 * A candidate-only criterion still goes through the bucket: a miss returns null
 * instead of handing out the candidate to everyone regardless of S1A_GRAY_PCT.
 */
function pick(snapshot, who) {
  const cur = snapshot.current.get(who.criterionId);
  const cand = snapshot.candidate.get(who.criterionId);
  if (!cur && !cand) return null;
  if (!cand) return snapshot.byKey.get(cur) || null;
  const hit = bucket(who.tenant, who.user, who.criterionId) < snapshot.grayPct;
  if (!cur) return hit ? snapshot.byKey.get(cand) || null : null;
  return snapshot.byKey.get(hit ? cand : cur) || null;
}

/** 快照内该 (tenant,user) 的生效判据，保持文件顺序 / effective criteria in file order */
function effective(snapshot, who) {
  const out = [];
  for (const [key, criterion] of snapshot.byKey) {
    const picked = pick(snapshot, { ...who, criterionId: criterion.criterionId });
    if (picked && keyOf(picked) === key) out.push(picked);
  }
  return out;
}

module.exports = { open, pick, effective, bucket, keyOf, DEFAULT_GRAY, readGrayPct };