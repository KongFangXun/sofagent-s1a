'use strict';

/**
 * 唯一执行入口：频控 → 本地执行档 → canary 校验 → 结果落库。
 * The single dispatch entry: rate limit, run the local executor, check the canary,
 * then persist the result. 直通与带判据两条路都走这里，不给某条路留旁门。
 * Both the pass-through and the routed path come through here; no side door.
 */

const crypto = require('node:crypto');
const { run } = require('./executors/local-stub');
const { setResult } = require('../task-writer');
const canary = require('./canary');
const ratelimit = require('./ratelimit');

const CALIBRATION_WARN = 'warn: ratelimit uncalibrated';

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** 跑一次执行档并落结果 / run once and persist the result */
function dispatch(options) {
  const { db, task, env, sessionId, source } = options;
  const gate = ratelimit.check({
    db, env, tenantId: task.tenant_id, source, taskId: task.id, status: task.status,
  });
  const warn = gate.calibrated ? null : CALIBRATION_WARN;
  if (gate.blocked) {
    return { code: 0, line: 'route: rate-limited', executed: false, warn };
  }
  const own = canary.mark(sessionId);
  // 生产只用本会话标记；测试缝仅在 NODE_ENV=test 下才可覆盖，免得线上把闸弄成恒真/恒假。
  // Production stamps the session's own mark only; the S1A_CANARY_FAKE seam is honoured
  // under NODE_ENV=test alone, so a stray env var can never neutralise the guard.
  const stamped = (env.NODE_ENV === 'test' ? env.S1A_CANARY_FAKE : '') || own;
  // 标记由执行档带出，guard 比的是执行档自己的产出，不是入口补盖的一枚自证。
  // The mark comes back from the executor, so the guard compares real output rather
  // than a self-stamp appended at the entry.
  const text = run(env, task.id, stamped);
  const leak = canary.guard(text, own);
  const result = {
    executor: 'local-stub',
    text_digest: sha256(text),
    canary: own,
    leaked: leak.leaked,
    at: new Date().toISOString(),
  };
  if (leak.leaked) result.other = leak.other;
  setResult(task.id, result, { env });
  if (leak.leaked) {
    return { code: 2, line: `canary leak: ${leak.other}`, executed: true, warn, result };
  }
  return { code: 0, line: 'route: local', executed: true, warn, result };
}

module.exports = { dispatch, sha256 };