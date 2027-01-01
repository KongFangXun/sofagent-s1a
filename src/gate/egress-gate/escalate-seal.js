'use strict';

/**
 * 云端升级链留痕件（RP-17 M4 · G9 / E13）。
 *
 * 成功 / 回退 / 拒绝 / 关闭各落一条 `gate:escalate` 事件；事件键在 seal EVENT_KEYS 闭集内。
 * detail 携 trace_id / band / 触发 reason / 升级判定 / provider / 模型 / 端点 / 用量计数 /
 * 结果类别 / 残留计数。留痕失败记 recorded:false，但不改变 fail-closed 口径；不回显 key 与响应原文。
 * 与 seal.js 共享子进程 env 白名单 / 超时 / 回执解析口径，不另造一套留痕协议。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const seal = require('./seal');

const { EVENT_KEYS, CHILD_ENV_KEYS, VERDICT_BY_OUTCOME, parseTimeout, parseReceipt } = seal;

/**
 * 落一条升级事件。
 * @param {{env:object, input:object, info:object}} args
 * @returns {{recorded:boolean, code:string, seq:(number|null), reason?:string}}
 */
function recordEscalationEvent({ env = process.env, input = {}, info = {} } = {}) {
  const bin = path.resolve(String(env.S1A_GATE_SEAL_BIN || '').trim());
  if (env.S1A_GATE_SEAL_BIN === '' || env.S1A_GATE_SEAL_BIN == null) return { recorded: false, code: 'SEAL_UNCONFIGURED' };
  if (!fs.existsSync(bin)) return { recorded: false, code: 'SEAL_BIN_MISSING' };

  const cwd = String(env.S1A_GATE_SEAL_CWD || '').trim();
  const timeoutMs = parseTimeout(env.S1A_GATE_SEAL_TIMEOUT_MS);
  const subject = info.trace_id || input.trace_id || null;
  if (typeof subject !== 'string' || subject.trim() === '') {
    return { recorded: false, code: 'SEAL_RC_BAD_SUBJECT', reason: 'escalate 事件 subject 缺失或为空：trace_id 须为非空 string' };
  }
  const detail = JSON.stringify({
    trace_id: subject,
    band: info.band || null,
    reasons: Array.isArray(info.reasons) ? info.reasons : [],
    trigger: info.trigger || null,
    outcome: info.outcome || null,
    code: info.code || null,
    provider: info.provider || null,
    model: info.model || null,
    endpoint: info.endpoint || null,
    enabled: info.enabled === true,
    usage: info.usage || null,
    residual: info.residual ?? null,
    tenant: input.tenant,
    evidence: info.evidence || null,
  });
  const event = {
    surface: 'network',
    action: 'check',
    subject,
    verdict: VERDICT_BY_OUTCOME[info.outcome] || 'fail',
    detail,
    ruleId: 'gate:escalate',
    ...(input.tenant ? { taskId: String(input.tenant) } : {}),
    actor: 'gate-escalation',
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

module.exports = { recordEscalationEvent };
