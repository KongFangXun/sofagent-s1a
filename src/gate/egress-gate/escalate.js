'use strict';

/**
 * 云端升级链路（RP-17 M4 · G9 / E9 · D6 唯一出口）。
 *
 * 编排归属（D6 已裁 0137）：升级只在 Gate 内部编排执行；s1a / worker / agent 不直连云端模型。
 * 本模块是 Gate 内的升级编排件：触发判定 → 脱敏硬闸 → 授权 / 协议 / 限流成本预检 →
 * OpenAI-compatible 通道调用 → 回流残留硬闸 → 如实留痕。不自造模型路由器 / 供应商编排层。
 *
 * 硬线（fail-closed）：
 *  - 默认关闭：`S1A_GATE_ESCALATE=1` 显式启用；未开不发起任何云端请求，按既有 band 语义回退；
 *  - 出域文本必须已脱敏：送升级前复跑残留扫描，残留 >0 / 未脱敏 ⇒ 绝不进升级链，回退 / 转人；
 *  - 授权闸：所有者显式授权位 + 密钥就位才发请求；缺省关闭，不开原文直发；
 *  - 协议闸：非回环端点必须 https；公开 http / 坏 URL 拒发；
 *  - 限流 / 成本预算用尽、超时、非 200、坏 JSON、空输出、模型缺失、回流残留 >0 ⇒ 回退本地纯规则
 *    文本或转人，不留成功痕；拒绝 / 回退 / 关闭如实记事件。
 *
 * 两段式（与 rewrite.js 同构）：`plan` 同步做闸定与请求构造；`run` 异步经传输件取回包。
 * 传输件复用 rewrite.js 的本机 / https 兼容传输，不另起一套 HTTP 栈。
 */

const redact = require('./redact');
const sealEvent = require('./escalate-seal');
const loopback = require('./loopback');
const rewrite = require('./rewrite');
const quota = require('./quota');

const MAX_TIMEOUT_MS = 30000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_LOCAL_MAX_CHARS = 2000;

/** 触发原因码闭集（留痕 reasons / trigger 取值域，不放宽） */
const TRIGGER = Object.freeze({
  CLEAN_LOCAL: 'CLEAN_LOCAL',               // 本地可解（band=local），不升级
  REWRITE_LOCAL_OK: 'REWRITE_LOCAL_OK',     // 本机改写层已产出可用结果，不升级
  BLOCK_HANDOVER: 'BLOCK_HANDOVER',         // band=block，转人，不升级
  UNCERTAIN_JUDGMENT: 'UNCERTAIN_JUDGMENT', // 判定不确定（已收口 block），不升级
  REWRITE_UNRESOLVED: 'REWRITE_UNRESOLVED',// 本机摘要 / 改写回退后仍不可解
  BEYOND_LOCAL_CAPACITY: 'BEYOND_LOCAL_CAPACITY', // 本地分层未就位 / 关闭
  BEYOND_LOCAL_LENGTH: 'BEYOND_LOCAL_LENGTH',     // 超本地长度上限
});

/**
 * 结果原因码闭集（留痕 code 取值域，不放宽）。
 * 另含动态族 `HTTP_<status>`：非 200 回包按 `HTTP_` + 三位 HTTP 状态码生成
 * （与 rewrite.js 回退码同口径，见 M4-ESCALATION.md §4.2）；不并入固定枚举，
 * 取值域为 `HTTP_[0-9]{3}`，fail-closed 回退口径不变。
 */
const RESULT_CODE = Object.freeze({
  OK: 'OK',
  SWITCH_OFF: 'SWITCH_OFF',
  INPUT_RESIDUAL: 'INPUT_RESIDUAL',
  AUTHORIZATION_REQUIRED: 'AUTHORIZATION_REQUIRED',
  ESCALATE_URL_INSECURE: 'ESCALATE_URL_INSECURE',
  RATE_LIMITED: 'RATE_LIMITED',
  CALL_BUDGET_EXHAUSTED: 'CALL_BUDGET_EXHAUSTED',
  TOKEN_BUDGET_EXHAUSTED: 'TOKEN_BUDGET_EXHAUSTED',
  TIMEOUT: 'TIMEOUT',
  BAD_REPLY: 'BAD_REPLY',
  MODEL_MISSING: 'MODEL_MISSING',
  EMPTY_OUTPUT: 'EMPTY_OUTPUT',
  OUTPUT_RESIDUAL: 'OUTPUT_RESIDUAL',
  REQUEST_FAILED: 'REQUEST_FAILED',
});

function enabled(env) {
  return String(env.S1A_GATE_ESCALATE || '').trim() === '1';
}

function timeoutMs(env) {
  const n = Number(env.S1A_GATE_ESCALATE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

function localMaxChars(env) {
  const n = Number(env.S1A_GATE_LOCAL_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_LOCAL_MAX_CHARS;
}

function providerName(env) {
  return String(env.S1A_GATE_ESCALATE_PROVIDER || '').trim() || 'mock';
}

/** 协议 / 回环闸：非回环端点必须 https；坏 URL / 公开 http 拒发 */
function checkUrl(endpoint) {
  let target;
  try {
    target = new URL(String(endpoint));
  } catch {
    return { ok: false, code: RESULT_CODE.ESCALATE_URL_INSECURE, reason: 'bad-url' };
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const isLoop = loopback.isLoopbackHost(host);
  if (target.protocol === 'https:') return { ok: true, target };
  if (target.protocol === 'http:' && isLoop) return { ok: true, target };
  return { ok: false, code: RESULT_CODE.ESCALATE_URL_INSECURE, reason: 'protocol-not-https' };
}

/** 授权闸：显式授权位 + 密钥就位；key 须可见 ASCII（S-3，对齐 remote 口径），不硬编码、不回显 */
function checkAuthority(env) {
  const authorized = String(env.S1A_M3_AUTHORIZED || '').trim() === '1';
  const key = String(env.S1A_GATE_ESCALATE_KEY || '').trim();
  return authorized && /^[\x21-\x7E]+$/.test(key);
}

function recordEvent(env, input, info) {
  let sealRec;
  try {
    sealRec = sealEvent.recordEscalationEvent({ env, input, info });
  } catch (err) {
    sealRec = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
  }
  return sealRec;
}

/**
 * 同步计划段：开关 / 档位 / 脱敏硬闸 / 触发判定 / 授权 / 协议 / 限流成本预检，构造请求。
 * @param {{input:object, env:object, result:object, text:string, table:object, tracker?:quota.Tracker}} args
 * @returns {{eligible:boolean, info:object, request:null|object, seal:object}}
 */
function plan(args = {}) {
  const { input = {}, env = process.env, result = {}, text = '', table = null, tracker = quota.singleton } = args;
  const tenant = typeof input.tenant === 'string' ? input.tenant : null;
  const band = result.band || null;
  const traceId = result.trace_id || null;
  const rw = result.rewrite || null;
  const base = {
    enabled: enabled(env), tenant, band, trace_id: traceId,
    provider: providerName(env), model: String(env.S1A_GATE_ESCALATE_MODEL || '').trim() || 'mock-cloud',
    endpoint: String(env.S1A_GATE_ESCALATE_URL || '').trim() || null,
    reasons: [...(Array.isArray(result.reasons) ? result.reasons : [])],
    evidence: result.evidence ? result.evidence.level : null,
  };

  const close = (outcome, code, trigger, extra = {}) => {
    const info = { ...base, outcome, code, trigger, ready: false, usage: tracker.snapshot(), ...extra };
    const sealRec = recordEvent(env, input, info);
    return { eligible: false, info, request: null, seal: sealRec };
  };

  // ① 开关：缺省关闭，未开不发任何云端请求（D10 同口径：显式启用）
  if (!base.enabled) return close('off', RESULT_CODE.SWITCH_OFF, null, { ready: false });

  // ② 档位收口：local 本地可解；block 转人；均不升级
  if (band === 'local') return close('off', RESULT_CODE.OK, TRIGGER.CLEAN_LOCAL, { ready: true });
  if (band === 'block') {
    const uncertain = (base.reasons || []).some((r) => /uncertain|q1-invalid|q2-invalid|q3-invalid/i.test(String(r)));
    return close('off', RESULT_CODE.OK, uncertain ? TRIGGER.UNCERTAIN_JUDGMENT : TRIGGER.BLOCK_HANDOVER, { ready: true });
  }

  // ③ 脱敏硬闸（E9）：送升级前再校验残留；残留 >0 绝不进升级链
  const residual = redact.residualScan(text, table);
  if (residual.count > 0) {
    return close('rejected', RESULT_CODE.INPUT_RESIDUAL, null, { residual: residual.count });
  }

  // ④ 触发判定：本机已产出可用结果 ⇒ 不升级；否则按本地不可解原因定档
  if (rw && rw.outcome === 'rewrite') {
    return close('off', RESULT_CODE.OK, TRIGGER.REWRITE_LOCAL_OK, { ready: true });
  }
  let trigger = TRIGGER.REWRITE_UNRESOLVED;
  if (text.length > localMaxChars(env)) trigger = TRIGGER.BEYOND_LOCAL_LENGTH;
  else if (!rw || rw.enabled === false || rw.code === 'CONFIG_UNAVAILABLE') trigger = TRIGGER.BEYOND_LOCAL_CAPACITY;
  base.reasons.push(trigger);

  // ⑤ 授权闸：授权位 + 密钥缺一即拒，不发请求
  if (!checkAuthority(env)) {
    return close('rejected', RESULT_CODE.AUTHORIZATION_REQUIRED, trigger, { ready: false });
  }

  // ⑥ 协议闸：缺端点 / 坏 URL / 公开 http 拒发
  if (!base.endpoint) return close('rejected', RESULT_CODE.ESCALATE_URL_INSECURE, trigger, { reason: 'endpoint-missing' });
  const urlGate = checkUrl(base.endpoint);
  if (!urlGate.ok) return close('rejected', RESULT_CODE.ESCALATE_URL_INSECURE, trigger, { reason: urlGate.reason });

  // ⑦ 限流 / 成本预算：plan 段同步预占槽位（1 次调用 + 估算 token 预留），
  // run 段按实际用量结算（成功调账 / 失败释放预留）；并发下预检即扣减预留，三档上限不刷穿
  const estTokens = Math.max(1, String(text).length);
  const reservation = tracker.reserve(tenant, estTokens);
  if (!reservation.ok) return close('rejected', reservation.code, trigger, { ready: false });

  const body = JSON.stringify({
    model: base.model,
    messages: [
      { role: 'system', content: '仅基于已脱敏文本作答，不得还原占位符之外的敏感片段；不输出原始企业数据。' },
      { role: 'user', content: text },
    ],
    temperature: 0,
  });
  const request = {
    endpoint: base.endpoint, model: base.model, body, ruleText: text,
    timeoutMs: timeoutMs(env), trace_id: traceId, tenant, trigger,
    band: band, evidence: base.evidence, reservation: reservation.reservation,
  };
  const info = { ...base, outcome: 'pending', code: RESULT_CODE.OK, trigger, ready: true, usage: tracker.snapshot() };
  return { eligible: true, info, request, seal: { recorded: false, code: 'PENDING' } };
}

/** 默认传输件：复用 rewrite.js 的 OpenAI-compatible HTTP 栈；鉴权头 Bearer 由 key 注入（不回显） */
function defaultTransport(args) {
  const headers = args.key ? { Authorization: `Bearer ${args.key}` } : undefined;
  return rewrite.defaultTransport({ endpoint: args.endpoint, body: args.body, timeoutMs: args.timeoutMs, headers });
}

/**
 * 异步执行段：取回包 → 状态 / JSON / 模型名 / 空输出 / 回流残留硬闸；失败回退纯规则文本。
 * @param {object} request plan 段产出
 * @param {{env?:object, input?:object, table?:object, transport?:function, tracker?:quota.Tracker}} deps
 */
async function run(request, deps = {}) {
  const { env = process.env, input = {}, table = null, transport = defaultTransport, tracker = quota.singleton } = deps;
  const baseInfo = {
    enabled: true, tenant: request.tenant, band: request.band, trace_id: request.trace_id,
    provider: providerName(env), model: request.model, endpoint: request.endpoint,
    trigger: request.trigger, reasons: [request.trigger], evidence: request.evidence || null,
  };

  const fail = (code, reason, extra = {}) => {
    tracker.settle(request.tenant, request.reservation, { calls: 1, tokens: 0 });
    const info = { ...baseInfo, outcome: 'fallback', code, ready: false, reason, ...extra };
    const sealRec = recordEvent(env, input, info);
    return { ok: false, escalated: false, text: request.ruleText, info: { ...info, seal: sealRec }, seal: sealRec };
  };

  const key = String(env.S1A_GATE_ESCALATE_KEY || '').trim();
  let reply;
  try {
    reply = await transport({ endpoint: request.endpoint, body: request.body, timeoutMs: request.timeoutMs, key });
  } catch (err) {
    const msg = String(err && err.message || err);
    return fail(msg.includes('timeout') ? RESULT_CODE.TIMEOUT : RESULT_CODE.REQUEST_FAILED, msg.split('\n')[0]);
  }
  // 非 200：动态族码 `HTTP_<status>`（登记于 RESULT_CODE 注释 / M4-ESCALATION.md §4.2），回退纯规则
  if (reply.status !== 200) return fail(`HTTP_${reply.status}`, `http ${reply.status}`);

  let parsed;
  try { parsed = JSON.parse(reply.body); } catch { return fail(RESULT_CODE.BAD_REPLY, 'reply-bad-json'); }
  const model = parsed.model || null;
  const content = parsed.choices && parsed.choices[0] && parsed.choices[0].message
    && typeof parsed.choices[0].message.content === 'string'
    ? parsed.choices[0].message.content.trim() : '';
  if (!model) return fail(RESULT_CODE.MODEL_MISSING, 'model-name-missing');
  if (content === '') return fail(RESULT_CODE.EMPTY_OUTPUT, 'empty-output');

  // 回流残留硬闸：云端输出检出原文片段即丢弃，回退纯规则文本
  const outResidual = redact.residualScan(content, table);
  if (outResidual.count > 0) return fail(RESULT_CODE.OUTPUT_RESIDUAL, 'output-residual', { residual: outResidual.count });

  const usage = parsed.usage || { prompt_tokens: 0, completion_tokens: content.length };
  const tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || content.length);
  tracker.settle(request.tenant, request.reservation, { calls: 1, tokens });
  const info = {
    ...baseInfo, outcome: 'success', code: RESULT_CODE.OK, ready: true,
    model, usage: tracker.snapshot(), residual: 0,
  };
  const sealRec = recordEvent(env, input, info);
  return { ok: true, escalated: true, text: content, info: { ...info, seal: sealRec }, seal: sealRec };
}

/** 一站式：plan → eligible 则 run；回退即纯规则文本（测试 / 异步边界便捷件） */
async function tryEscalate(args = {}) {
  const planOut = plan(args);
  if (!planOut.eligible) return { ok: false, escalated: false, text: args.text || '', info: planOut.info, seal: planOut.seal };
  const tracker = args.tracker || quota.singleton;
  try {
    return await run(planOut.request, { env: args.env, input: args.input, table: args.table, tracker });
  } catch (err) {
    tracker.release(planOut.request.tenant, planOut.request.reservation);
    throw err;
  }
}

module.exports = { plan, run, tryEscalate, checkUrl, checkAuthority, TRIGGER, RESULT_CODE, defaultTransport };
