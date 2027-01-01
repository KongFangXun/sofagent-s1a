'use strict';

/**
 * 二跳闸：派发前读 `tasks.hops`，达阈值即不派发、转人、记 reason。
 * Two-hop gate: before dispatch, hop depth at or above the threshold blocks dispatch,
 * hands the task to a human and records the reason on the event.
 * `hops` 语义不动（只随转派增仍由 trigger 保证），本模块只做计数闸。
 */

/**
 * 现读 `hops`/`status`，不吃调用方手里的快照。
 * 判据链切档发生在本闸**之前**（`gate/request.js` 先 `chain.decide` 再 `preDispatch`），
 * 那一步已经把 `hops` 加过 1；沿用入口处读到的旧值，等于让同一次运行里的转派凭空消失，
 * 阈值正好卡在边界上时就是 fail-open。
 * Re-read from the db: the chain switch runs before this gate in the same request and
 * has already grown `hops`, so the caller's entry snapshot would silently drop it.
 */
function readTask(db, taskId) {
  if (!db || !taskId) return null;
  return db.prepare('SELECT hops, status, tenant_id FROM tasks WHERE id = ?').get(taskId) || null;
}

const { transition, recordEvent } = require('../task-writer');

const DEFAULT_MAX = 8;
/**
 * `max_hops` 上界。理由：这道闸的语义是「多深的链还允许机器自己派发」，阈值越大越接近把它关掉；
 * 缺省 8 已是本仓链深（链切档 + 转派）的量级，32（4×缺省）留足校准余量，再大就等于永不触发。
 * 而该行经 v7 冻结后不可改回、只能退役 —— 静默接受一个超大值 = 这道闸永久失效。
 * 所以超界一律装载期报错，与 `max_hops must be numeric` 同口径，绝不静默接受。
 */
const MAX_HOPS_CAP = 32;
const ASK_STATUS = 'awaiting_human';
const GATE_ID = 'sys.hops.v1';
/** 拦下时落库的 reason 前缀：与 pregate veto 同族，拦一条留一条痕 / block trace prefix */
const BLOCK_REASON = 'twohop-blocked:hops-exceeded';

/**
 * 读阈值行；缺行回落内置 8。无租户即按缺行处理（uncalibrated），不读别家的 `sys.hops.v1`。
 * Read the threshold of this tenant; fall back to the built-in 8. Without a tenant the
 * row counts as missing rather than reading another tenant's cap.
 */
function loadMaxHops(db, tenantId) {
  const tenant = typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null;
  const row = tenant === null ? undefined : db.prepare(
    `SELECT value FROM thresholds
      WHERE id = ? AND tenant_id = ? AND reviewed_at IS NOT NULL AND retired_at IS NULL
      ORDER BY version DESC LIMIT 1`,
  ).get(GATE_ID, tenant);
  if (!row) return { max: DEFAULT_MAX, calibrated: false };
  const max = Number(JSON.parse(row.value).max_hops);
  if (!Number.isFinite(max)) throw new Error(`${GATE_ID}: max_hops must be numeric`);
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`${GATE_ID}: max_hops must be a positive integer (got ${max})`);
  }
  if (max > MAX_HOPS_CAP) {
    throw new Error(`${GATE_ID}: max_hops ${max} exceeds upper bound ${MAX_HOPS_CAP}`
      + ' (a threshold above the cap silently disables the two-hop gate)');
  }
  return { max, calibrated: true };
}

/**
 * 拦下必留痕：状态没到人手上就迁一次（迁移事件即留痕），已等人的记一条非迁移事件。
 * 拦是主责，缺痕不让它变放行 —— 与 pregate veto 同一口径。
 * A block always leaves one event: a real transition when the task is not yet with a human,
 * a non-transition trace when it already is. A block always wins over a missing trace.
 */
function traceBlock(taskId, status, env) {
  if (status !== ASK_STATUS) {
    return transition(taskId, ASK_STATUS, { env, reason: BLOCK_REASON });
  }
  return { id: recordEvent(taskId, { env, reason: BLOCK_REASON, actor: 'process:twohop' }) };
}

/** 计数闸主流程 / the counter gate */
function gate(options) {
  const { db, taskId, env } = options;
  const row = readTask(db, taskId);
  const hops = row ? row.hops : options.hops;
  const status = row ? row.status : options.status;
  // 阈值按任务行自己的 tenant_id 读：闸内自取，不依赖调用方转传。
  // The threshold is read for the task row's own tenant, fetched here, not relayed by the caller.
  const { max, calibrated } = loadMaxHops(db, row ? row.tenant_id : options.tenantId);
  const lines = [];
  if (hops >= max) {
    try {
      traceBlock(taskId, status, env);
      lines.push(`event: ${BLOCK_REASON}`);
    } catch (err) {
      lines.push(`event: write failed (${err.message})`);
    }
    lines.push(`twohop: blocked(hops=${hops})`);
  } else {
    lines.push('twohop: pass');
  }
  if (!calibrated) lines.push('warn: hops threshold uncalibrated');
  return { blocked: hops >= max, lines, max };
}

module.exports = { gate, loadMaxHops, readTask, DEFAULT_MAX, MAX_HOPS_CAP, GATE_ID, BLOCK_REASON };