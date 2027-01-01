'use strict';

/**
 * 第三方调用留痕件（RP-17 M5 · G11 / E11 / E12 / E13）。
 *
 * 每次第三方调用落一条 `gate:thirdparty` 事件；事件键在 seal EVENT_KEYS 8 键闭集内。
 * detail 携 trace_id / band / provider / 脱敏 url / 时间 / 结果类别 / 用量 / 合同编号。
 * 不回显 key / secret / 响应原文；留痕失败记 recorded:false，由调用方 fail-closed 收口。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const seal = require('./seal');

const { EVENT_KEYS, CHILD_ENV_KEYS, VERDICT_BY_OUTCOME, parseTimeout, parseReceipt } = seal;

/**
 * 落一条第三方调用事件。
 * @param {{env:object, input:object, info:object}} args
 * @returns {{recorded:boolean, code:string, seq:(number|null), reason?:string}}
 */
function recordThirdpartyEvent({ env = process.env, input = {}, info = {} } = {}) {
  const bin = path.resolve(String(env.S1A_GATE_SEAL_BIN || '').trim());
  if (env.S1A_GATE_SEAL_BIN === '' || env.S1A_GATE_SEAL_BIN == null) return { recorded: false, code: 'SEAL_UNCONFIGURED' };
  if (!fs.existsSync(bin)) return { recorded: false, code: 'SEAL_BIN_MISSING' };

  const cwd = String(env.S1A_GATE_SEAL_CWD || '').trim();
  const timeoutMs = parseTimeout(env.S1A_GATE_SEAL_TIMEOUT_MS);
  const subject = info.trace_id || input.trace_id || null;
  if (typeof subject !== 'string' || subject.trim() === '') {
    return { recorded: false, code: 'SEAL_RC_BAD_SUBJECT', reason: 'thirdparty 事件 subject 缺失或为空：trace_id 须为非空 string' };
  }
  const detail = JSON.stringify({
    trace_id: subject,
    band: info.band || null,
    outcome: info.outcome || null,
    code: info.code || null,
    provider: info.provider || null,
    endpoint: info.endpoint || null,
    criteriaVersion: info.criteriaVersion ?? null,
    ts: info.ts || null,
    usage: info.usage || null,
    contract_dpa_id: info.contract || null,
    enabled: info.enabled === true,
    residual: info.residual ?? null,
    tenant: input.tenant,
  });
  const event = {
    surface: 'network',
    action: 'check',
    subject,
    verdict: VERDICT_BY_OUTCOME[info.outcome] || 'fail',
    detail,
    ruleId: 'gate:thirdparty',
    ...(input.tenant ? { taskId: String(input.tenant) } : {}),
    actor: 'gate-thirdparty',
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

module.exports = { recordThirdpartyEvent };
