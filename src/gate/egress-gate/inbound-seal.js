'use strict';

/**
 * 回流闸门留痕件（RP-17 M5 · G5 / E10 / E13）。
 *
 * 通过 / 丢弃各落一条 `gate:inbound` 事件；事件键在 seal EVENT_KEYS 8 键闭集内。
 * detail 携 trace_id / tenant / 三道命中码 / verdict / safety_class / 残留计数 / 原因。
 * 留痕失败记 recorded:false，由调用方 fail-closed 收口为 blocked；不回显回流原文与 key。
 * 与 seal.js 共享子进程 env 白名单 / 超时 / 回执解析口径，不另造一套留痕协议。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const seal = require('./seal');

const { EVENT_KEYS, CHILD_ENV_KEYS, parseTimeout, parseReceipt } = seal;

/** verdict → seal verdict 收口：通过记 pass，丢弃记 blocked */
function verdictOf(outcome) {
  return outcome === 'pass' ? 'pass' : 'blocked';
}

/**
 * 落一条回流事件。
 * @param {{env:object, input:object, info:object}} args
 * @returns {{recorded:boolean, code:string, seq:(number|null), reason?:string}}
 */
function recordInboundEvent({ env = process.env, input = {}, info = {} } = {}) {
  const bin = path.resolve(String(env.S1A_GATE_SEAL_BIN || '').trim());
  if (env.S1A_GATE_SEAL_BIN === '' || env.S1A_GATE_SEAL_BIN == null) return { recorded: false, code: 'SEAL_UNCONFIGURED' };
  if (!fs.existsSync(bin)) return { recorded: false, code: 'SEAL_BIN_MISSING' };

  const cwd = String(env.S1A_GATE_SEAL_CWD || '').trim();
  const timeoutMs = parseTimeout(env.S1A_GATE_SEAL_TIMEOUT_MS);
  const subject = info.trace_id || input.trace_id || null;
  if (typeof subject !== 'string' || subject.trim() === '') {
    return { recorded: false, code: 'SEAL_RC_BAD_SUBJECT', reason: 'inbound 事件 subject 缺失或为空：trace_id 须为非空 string' };
  }
  const detail = JSON.stringify({
    trace_id: subject,
    tenant: info.tenant || input.tenant,
    verdict: info.verdict || 'blocked',
    outcome: info.outcome || null,
    band: info.band || null,
    criteriaVersion: info.criteriaVersion ?? null,
    safety_class: info.safetyClass || 'rejected',
    checks: Array.isArray(info.checks) ? info.checks : [],
    residual: info.residual ?? null,
    reasons: Array.isArray(info.reasons) ? info.reasons : [],
    provider: info.provider || 'local-gate',
    evidence: info.evidence || null,
  });
  const event = {
    surface: 'network',
    action: 'check',
    subject,
    verdict: verdictOf(info.verdict),
    detail,
    ruleId: 'gate:inbound',
    ...(input.tenant ? { taskId: String(input.tenant) } : {}),
    actor: 'gate-inbound',
  };
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) throw new Error(`seal event 越界键：${key}`);
  }

  const childEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  const args = [bin, 'record', '--json', '--event', JSON.stringify(event)];
  if (cwd !== '') args.push('--cwd', cwd);

  let out;
  try {
    out = spawnSync(process.execPath, args, {
      encoding: 'utf8', timeout: timeoutMs, env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'], ...(cwd !== '' ? { cwd } : {}),
    });
  } catch (err) {
    return { recorded: false, code: 'SEAL_SPAWN_ERROR', reason: String(err && err.message || err) };
  }
  if (out.error) return { recorded: false, code: 'SEAL_SPAWN_ERROR', reason: String(out.error && out.error.message || out.error) };
  if (out.status !== 0) {
    const reason = String(out.stderr || out.stdout || '').trim().split('\n')[0];
    return { recorded: false, code: `SEAL_RC_${out.status}`, reason };
  }
  const receipt = parseReceipt(out.stdout);
  if (!receipt || receipt.ok !== true) return { recorded: false, code: 'SEAL_RECEIPT_INVALID' };
  return { recorded: true, code: 'ok', seq: receipt.seq ?? null };
}

module.exports = { recordInboundEvent, verdictOf };
