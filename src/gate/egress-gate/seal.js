'use strict';

/**
 * Gate 判定留痕：每次出域/拦截判定经真实 seal 入链。
 *
 * 两条留痕通路（同一事件契约、同一 fail-closed 口径）：
 *  - 纯 CLI（同步，`spawnSync` 一次性 `record --event`）：同步面（egress.js / plan 段）沿用；
 *  - 常驻 serve（异步，长驻 `record --serve` 子进程，NDJSON 交换）：异步服务主路径 `/egress` 用，
 *    通道级失败（子进程崩溃 / 超时 / 坏回执）回退纯 CLI；仍失败 ⇒ recorded:false。
 *
 * 硬线（fail-closed）：
 *  - bin 未配置 / 文件不在 / 子进程失败 / 超时 / 回执不可解析 ⇒ `recorded:false`，
 *    调用方（service）必须把定档收口为 block，不静默放行、不写本地日志冒充真链。
 *  - 事件字段严格落在 seal EVENT_KEYS 闭集 8 键内（surface/action/subject/verdict/
 *    detail/ruleId/taskId/actor）；detail 为 JSON 字符串，携 trace_id / band / 判据版本 /
 *    判定概率 / provider / 结果类别等。
 *  - 子进程 env 走白名单透传，不把判定库 / 其他业务环境带进 seal 子进程。
 *
 * Seal trace recording: unavailable / failed / timed out ⇒ recorded:false and the caller
 * closes as block. Event keys stay inside the seal closed set; no local fake chain is written here.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sealServe = require('./seal-serve');

/** seal 事件闭集键（与 sofagent-seal/src/cli/cmd-record.ts EVENT_KEYS 对齐） */
const EVENT_KEYS = new Set([
  'surface', 'action', 'subject', 'verdict', 'detail', 'ruleId', 'taskId', 'actor',
]);

/** verdict 枚举 pass|fail|warn|blocked；四档到 verdict 的收口映射 */
const VERDICT_BY_BAND = Object.freeze({
  local: 'pass',
  strip: 'warn',
  summarize: 'warn',
  block: 'blocked',
});

/** 升级事件 outcome → verdict 收口：仅成功记 warn；off / rejected / fallback 一律 fail，不冒充成功 */
const VERDICT_BY_OUTCOME = Object.freeze({
  success: 'warn',
  fallback: 'fail',
  rejected: 'fail',
  off: 'fail',
});

/** 透传给 seal 子进程的 env 白名单（与 remote.js / ports.mjs 既有口径一致：不进业务钥） */
const CHILD_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR',
  'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE',
]);

function parseTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 5000;
  return Math.min(Math.round(n), 30000);
}

/** 从回执 stdout 末个非空行解析 JSON / parse the last non-empty line of the receipt */
function parseReceipt(stdout) {
  const lines = String(stdout || '').trim().split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return null;
  try {
    return JSON.parse(lines[lines.length - 1]);
  } catch {
    return null;
  }
}

/** 常驻通道开关：`S1A_GATE_SEAL_SERVE=0/off/false` 关闭，回纯 CLI；默认开 */
function serveEnabled(env) {
  const v = String(env.S1A_GATE_SEAL_SERVE || 'on').trim().toLowerCase();
  return !['0', 'off', 'false'].includes(v);
}

function resolveBin(env) {
  return path.resolve(String(env.S1A_GATE_SEAL_BIN || '').trim());
}

function buildChildEnv(env) {
  const childEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return childEnv;
}

/** 解析留痕前置：bin 未配 / 缺失 / subject 空 ⇒ 直接 fail-closed 回执；null 表示可落链 */
function preflight(env, subject) {
  if (env.S1A_GATE_SEAL_BIN === '' || env.S1A_GATE_SEAL_BIN == null) return { recorded: false, code: 'SEAL_UNCONFIGURED' };
  const bin = resolveBin(env);
  if (!fs.existsSync(bin)) return { recorded: false, code: 'SEAL_BIN_MISSING' };
  if (typeof subject !== 'string' || subject.trim() === '') {
    return { recorded: false, code: 'SEAL_RC_BAD_SUBJECT', reason: `subject 缺失或为空：trace_id 须为非空 string（${JSON.stringify(subject)}）` };
  }
  return null;
}

/** 纯 CLI 一次性留痕（同步）：既有行为零变，serve 通道的回退路径也走这里 */
function spawnCli(event, env) {
  const bin = resolveBin(env);
  const cwd = String(env.S1A_GATE_SEAL_CWD || '').trim();
  const timeoutMs = parseTimeout(env.S1A_GATE_SEAL_TIMEOUT_MS);
  const args = [bin, 'record', '--json', '--event', JSON.stringify(event)];
  if (cwd !== '') args.push('--cwd', cwd);

  let out;
  try {
    out = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: buildChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(cwd !== '' ? { cwd } : {}),
    });
  } catch (err) {
    return { recorded: false, code: 'SEAL_SPAWN_ERROR', reason: String(err && err.message || err) };
  }
  if (out.error) {
    return { recorded: false, code: 'SEAL_SPAWN_ERROR', reason: String(out.error && out.error.message || out.error) };
  }
  if (out.status !== 0) {
    const reason = String(out.stderr || out.stdout || '').trim().split('\n')[0];
    return { recorded: false, code: `SEAL_RC_${out.status}`, reason };
  }
  const receipt = parseReceipt(out.stdout);
  if (!receipt || receipt.ok !== true) return { recorded: false, code: 'SEAL_RECEIPT_INVALID' };
  return { recorded: true, code: 'ok', seq: receipt.seq ?? null };
}

/** 闭集自检：越界键抛错（多键 / 缺键都在白名单内；缺键交给 seal CLI 自身校验） */
function assertClosedSet(event) {
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) throw new Error(`seal event 越界键：${key}`);
  }
}

/** 异步统一留痕：serve 常驻优先，通道级失败回退纯 CLI；业务级拒记原样返回 */
async function recordEvent(event, env) {
  if (serveEnabled(env)) {
    try {
      return await sealServe.recordServe(event, {
        bin: resolveBin(env), cwd: String(env.S1A_GATE_SEAL_CWD || '').trim(),
        childEnv: buildChildEnv(env), timeoutMs: parseTimeout(env.S1A_GATE_SEAL_TIMEOUT_MS),
      });
    } catch { /* 通道级失败：回退纯 CLI 一次性留痕 */ }
  }
  return spawnCli(event, env);
}

function buildGateEvent(input, result) {
  const detail = JSON.stringify({
    trace_id: result.trace_id,
    band: result.band,
    criteriaVersion: result.criteriaVersion,
    objectsVersion: result.objectsVersion,
    provider: result.provider,
    probabilities: result.probabilities,
    threshold: result.threshold,
    evidence: result.evidence ? result.evidence.level : null,
    reasons: result.reasons,
    target: input.target,
    purpose: input.purpose,
    tenant: input.tenant,
    // S2-M3-01：进程内同步面恒纯规则，标注 rewrite 边界，避免与服务路径读数混读
    rewrite: result.rewrite ? { boundary: result.rewrite.boundary || null, code: result.rewrite.code || null } : null,
  });
  return {
    surface: 'network',
    action: 'check',
    subject: result.trace_id,
    verdict: VERDICT_BY_BAND[result.band] || 'blocked',
    detail,
    ruleId: 'gate:egress',
    ...(input.tenant ? { taskId: String(input.tenant) } : {}),
    actor: 'gate-service',
  };
}

/**
 * 落一条 Gate 判定事件（同步纯 CLI 通路，同步面沿用）。
 * @returns {{recorded:boolean, code:string, seq:(number|null), reason?:string}}
 */
function recordGateEvent({ env = process.env, input = {}, result = {} } = {}) {
  const bad = preflight(env, result.trace_id);
  if (bad) return bad;
  const event = buildGateEvent(input, result);
  assertClosedSet(event);
  return spawnCli(event, env);
}

/** 异步 Gate 判定事件（serve 常驻优先，回退纯 CLI）；服务主路径使用 */
async function recordGateEventAsync({ env = process.env, input = {}, result = {} } = {}) {
  const bad = preflight(env, result.trace_id);
  if (bad) return bad;
  const event = buildGateEvent(input, result);
  assertClosedSet(event);
  return recordEvent(event, env);
}

function buildRewriteEvent(input, info) {
  const subject = info.trace_id || input.trace_id || null;
  const detail = JSON.stringify({
    trace_id: subject,
    band: info.band || null,
    layer: info.layer || 'local-rewrite',
    outcome: info.outcome || (info.fallback ? 'fallback' : 'rewrite'),
    reason: info.reason || null,
    code: info.code || null,
    provider: info.provider || 'local',
    enabled: info.enabled === true,
    ready: info.ready === true,
    model: info.model || null,
    endpoint: info.endpoint || null,
    residual: info.residual ?? null,
    tenant: input.tenant,
  });
  return {
    surface: 'network',
    action: 'check',
    subject,
    verdict: info.outcome === 'fallback' ? 'fail' : 'warn',
    detail,
    ruleId: 'gate:rewrite',
    ...(input.tenant ? { taskId: String(input.tenant) } : {}),
    actor: 'gate-rewrite',
  };
}

/**
 * 本地改写层留痕（RP-17 M3 · D10）：成功 / 回退各落一条 rewrite 事件（同步纯 CLI 通路）。
 * 回退事件 verdict=fail，detail 标 outcome=fallback，不得冒充成功；留痕未入链记 recorded:false，
 * 但不改变纯规则回退口径。
 */
function recordRewriteEvent({ env = process.env, input = {}, info = {} } = {}) {
  const subject = info.trace_id || input.trace_id || null;
  const bad = preflight(env, subject);
  if (bad) return bad;
  const event = buildRewriteEvent(input, info);
  assertClosedSet(event);
  return spawnCli(event, env);
}

/** 异步 rewrite 留痕（serve 常驻优先，回退纯 CLI）；异步 run 段使用 */
async function recordRewriteEventAsync({ env = process.env, input = {}, info = {} } = {}) {
  const subject = info.trace_id || input.trace_id || null;
  const bad = preflight(env, subject);
  if (bad) return bad;
  const event = buildRewriteEvent(input, info);
  assertClosedSet(event);
  return recordEvent(event, env);
}

module.exports = {
  recordGateEvent, recordGateEventAsync,
  recordRewriteEvent, recordRewriteEventAsync,
  EVENT_KEYS, VERDICT_BY_BAND, VERDICT_BY_OUTCOME, CHILD_ENV_KEYS,
  parseTimeout, parseReceipt,
  closeServe: sealServe.closeServe,
};
