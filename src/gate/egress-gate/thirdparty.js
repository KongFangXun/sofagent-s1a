'use strict';

/**
 * 第三方 System One API 管控（RP-17 M5 · G11 / E11 / E12 · D8）。
 *
 * OpenAI-compatible provider adapter；默认关闭。复用既有 remote 授权 / https 闸口径与既有
 * transport（rewrite.defaultTransport），不自造模型路由 / 供应商编排 / HTTP 栈。
 *
 * 启用前置（三件齐备 + 授权闸，缺一不发）：
 *   ① 显式开关 `S1A_GATE_TP_ENABLED=1`；
 *   ② 授权位 `S1A_GATE_TP_AUTHORIZED=1` + key 可见 ASCII 就位 + 合同 / DPA 编号在位；
 *   ③ 脱敏前置硬闸：送第三方文本残留 >0 绝不发；
 *   ④ 留痕前置：调用事件入链；留痕未入链不放行该结果（fail-closed）。
 *
 * 失败 / 额度用尽 / 不可达 / 超时 / 坏响应 ⇒ 转人（block/ask），不回落 stub 裸放行。
 * 数据主权：未脱敏文本绝不发第三方；key/secret 不落仓、不入日志 / 留痕 / 响应 / 子进程 env。
 */

const redact = require('./redact');
const quota = require('./quota');
const ledger = require('./quota-ledger');
const loopback = require('./loopback');
const rewrite = require('./rewrite');
const criteria = require('./criteria');
const tpSeal = require('./thirdparty-seal');

const MAX_TIMEOUT_MS = 30000;
const DEFAULT_TIMEOUT_MS = 5000;

/** 结果码闭集（留痕 code 取值域；另含动态族 HTTP_<status>） */
const RESULT_CODE = Object.freeze({
  OK: 'OK',
  SWITCH_OFF: 'SWITCH_OFF',
  AUTHORIZATION_REQUIRED: 'AUTHORIZATION_REQUIRED',
  CONTRACT_MISSING: 'CONTRACT_MISSING',
  TP_URL_INSECURE: 'TP_URL_INSECURE',
  INPUT_RESIDUAL: 'INPUT_RESIDUAL',
  RATE_LIMITED: 'RATE_LIMITED',
  CALL_BUDGET_EXHAUSTED: 'CALL_BUDGET_EXHAUSTED',
  TOKEN_BUDGET_EXHAUSTED: 'TOKEN_BUDGET_EXHAUSTED',
  TIMEOUT: 'TIMEOUT',
  BAD_REPLY: 'BAD_REPLY',
  MODEL_MISSING: 'MODEL_MISSING',
  EMPTY_OUTPUT: 'EMPTY_OUTPUT',
  OUTPUT_RESIDUAL: 'OUTPUT_RESIDUAL',
  REQUEST_FAILED: 'REQUEST_FAILED',
  SEAL_NOT_CHAINED: 'SEAL_NOT_CHAINED',
});

/** 归一第三方配置（env 站点注入；缺省关闭） */
function configFromEnv(env = process.env) {
  const n = Number(env.S1A_GATE_TP_TIMEOUT_MS);
  return {
    enabled: String(env.S1A_GATE_TP_ENABLED || '').trim() === '1',
    authorized: String(env.S1A_GATE_TP_AUTHORIZED || '').trim() === '1',
    key: String(env.S1A_GATE_TP_API_KEY || '').trim(),
    secret: String(env.S1A_GATE_TP_SECRET || '').trim(),
    baseUrl: String(env.S1A_GATE_TP_BASE_URL || '').trim(),
    provider: String(env.S1A_GATE_TP_PROVIDER_ADAPTER || '').trim() || 'openai-compatible',
    model: String(env.S1A_GATE_TP_MODEL || '').trim() || 'mock-thirdparty',
    timeoutMs: Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    contract: String(env.S1A_GATE_TP_CONTRACT_DPA_ID || '').trim(),
    terms: String(env.S1A_GATE_TP_DATA_PROCESSING_TERMS || '').trim(),
  };
}

/** 协议 / 回环闸：非回环端点必须 https；坏 URL / 公开 http 拒发 */
function checkUrl(endpoint) {
  let target;
  try { target = new URL(String(endpoint)); } catch { return { ok: false, reason: 'bad-url' }; }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (target.protocol === 'https:') return { ok: true, target };
  if (target.protocol === 'http:' && loopback.isLoopbackHost(host)) return { ok: true, target };
  return { ok: false, reason: 'protocol-not-https' };
}

/** 授权闸：授权位 + key 可见 ASCII；key 不回显原值 */
function checkAuthority(cfg) {
  return cfg.authorized && /^[\x21-\x7E]+$/.test(cfg.key);
}

/** url 脱敏：去 query 与 userinfo，留 protocol//host/path（不回显凭据 / 令牌串） */
function redactUrl(urlText) {
  try {
    const u = new URL(String(urlText));
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

/** 判据版本：上游 result 优先；缺省取本机 Gate 判据集指纹；不可装载记 null（fail-closed 口径说明） */
function criteriaVersionOf(env, result) {
  if (result && typeof result.criteriaVersion === 'string' && result.criteriaVersion !== '') {
    return result.criteriaVersion;
  }
  try { return criteria.loadGateCriteria(env).version; } catch { return null; }
}

/** 限流 / 成本配置归一（对齐 M4 quota 口径） */
function quotaConfig(env) {
  return {
    rateWindowMs: quota.configFromEnv({ S1A_GATE_ESCALATE_RATE_WINDOW_MS: env.S1A_GATE_TP_RATE_WINDOW_MS })
      .rateWindowMs,
    rateMax: quota.configFromEnv({ S1A_GATE_ESCALATE_RATE_MAX: env.S1A_GATE_TP_RATE_MAX }).rateMax,
    callBudget: quota.configFromEnv({ S1A_GATE_ESCALATE_CALL_BUDGET: env.S1A_GATE_TP_CALL_BUDGET }).callBudget,
    tokenBudget: quota.configFromEnv({ S1A_GATE_ESCALATE_TOKEN_BUDGET: env.S1A_GATE_TP_TOKEN_BUDGET }).tokenBudget,
  };
}

/**
 * 同步计划段：开关 / 授权 / 合同 / 协议 / 脱敏 / 限流预检，构造请求。
 * @param {{input:object, env:object, result:object, text:string, table:object, tracker?:quota.Tracker}} args
 */
function plan(args = {}) {
  const { input = {}, env = process.env, result = {}, text = '', table = null } = args;
  const cfg = configFromEnv(env);
  const quotaCfg = quotaConfig(env);
  const tracker = args.tracker || ledger.openLedger(env, { provider: cfg.provider, quotaCfg });
  const tenant = typeof input.tenant === 'string' ? input.tenant : null;
  const traceId = result.trace_id || input.trace_id || null;
  const criteriaVersion = criteriaVersionOf(env, result);
  const base = {
    enabled: cfg.enabled, tenant, band: result.band || null, trace_id: traceId,
    provider: cfg.provider, model: cfg.model,
    endpoint: redactUrl(cfg.baseUrl) || null, criteriaVersion,
    contract: cfg.contract, usage: tracker.snapshot(), terms: cfg.terms,
  };

  const close = (outcome, code, extra = {}) => {
    const info = { ...base, outcome, code, ready: false, ...extra };
    let sealRec;
    try {
      sealRec = tpSeal.recordThirdpartyEvent({ env, input, info: { ...info, ts: new Date().toISOString() } });
    } catch (err) {
      sealRec = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
    }
    return { eligible: false, info, request: null, seal: sealRec };
  };

  // ① 显式开关：缺省关闭
  if (!cfg.enabled) return close('off', RESULT_CODE.SWITCH_OFF);

  // ② 授权闸：授权位 + key 缺一即拒
  if (!checkAuthority(cfg)) return close('rejected', RESULT_CODE.AUTHORIZATION_REQUIRED);

  // ③ 合同 / DPA 编号在位（dev 占位 synthetic-dev；真实件站点注入）
  if (cfg.contract === '') return close('rejected', RESULT_CODE.CONTRACT_MISSING);

  // ④ 协议闸：缺端点 / 坏 URL / 公开 http 拒发
  if (cfg.baseUrl === '') return close('rejected', RESULT_CODE.TP_URL_INSECURE, { reason: 'endpoint-missing' });
  const urlGate = checkUrl(cfg.baseUrl);
  if (!urlGate.ok) return close('rejected', RESULT_CODE.TP_URL_INSECURE, { reason: urlGate.reason });

  // ⑤ 脱敏前置硬闸：残留 >0 绝不进第三方
  const residual = redact.residualScan(text, table);
  if (residual.count > 0) return close('rejected', RESULT_CODE.INPUT_RESIDUAL, { residual: residual.count });

  // ⑥ 限流 / 成本：plan 段同步预占（并发防竞态，对齐 M4 R1-M4-01）
  const estTokens = Math.max(1, String(text).length);
  const reservation = tracker.reserve(tenant, estTokens);
  if (!reservation.ok) return close('rejected', reservation.code);

  const body = JSON.stringify({
    model: cfg.model,
    messages: [
      { role: 'system', content: '仅基于已脱敏文本作答，不得还原占位符之外的敏感片段；不输出原始企业数据。' },
      { role: 'user', content: text },
    ],
    temperature: 0,
  });
  const request = {
    endpoint: cfg.baseUrl, body, ruleText: text, timeoutMs: cfg.timeoutMs,
    trace_id: traceId, tenant, band: result.band || null, criteriaVersion,
    reservation: reservation.reservation,
  };
  const info = { ...base, outcome: 'pending', code: RESULT_CODE.OK, ready: true };
  return { eligible: true, info, request, seal: { recorded: false, code: 'PENDING' } };
}

/** 默认传输件：复用既有 OpenAI-compatible HTTP 栈；Bearer 头由 key 注入（不回显） */
function defaultTransport(args) {
  const headers = args.key ? { Authorization: `Bearer ${args.key}` } : undefined;
  return rewrite.defaultTransport({ endpoint: args.endpoint, body: args.body, timeoutMs: args.timeoutMs, headers });
}

/**
 * 异步执行段：取回包 → 状态 / JSON / 模型 / 空输出 / 回流残留硬闸；留痕未入链不放行。
 * @param {object} request plan 段产出
 * @param {{env?:object, input?:object, table?:object, transport?:function, tracker?:quota.Tracker}} deps
 */
async function run(request, deps = {}) {
  const { env = process.env, input = {}, table = null, transport = defaultTransport } = deps;
  const cfg = configFromEnv(env);
  // M8-S2-02：openLedger 与 plan 同桶（provider 对齐），避免 reserve 记 cfg.provider、settle 落 default 串账
  const tracker = deps.tracker || ledger.openLedger(env, { provider: cfg.provider, quotaCfg: quotaConfig(env) });
  const baseInfo = {
    enabled: true, tenant: request.tenant, band: request.band, trace_id: request.trace_id,
    provider: cfg.provider, model: request.model || cfg.model,
    endpoint: redactUrl(cfg.baseUrl) || null, criteriaVersion: request.criteriaVersion ?? null,
    contract: cfg.contract, terms: cfg.terms,
  };

  const settle = (reservation, tokens) => tracker.settle(request.tenant, reservation, { calls: 1, tokens });

  const fail = (code, reason, extra = {}) => {
    settle(request.reservation, 0);
    const info = { ...baseInfo, outcome: 'fallback', code, ready: false, reason, ...extra };
    let sealRec;
    try {
      sealRec = tpSeal.recordThirdpartyEvent({ env, input, info: { ...info, ts: new Date().toISOString() } });
    } catch (err) {
      sealRec = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
    }
    return { ok: false, delivered: false, text: null, info: { ...info, seal: sealRec }, seal: sealRec };
  };

  let reply;
  try {
    reply = await transport({ endpoint: request.endpoint, body: request.body, timeoutMs: request.timeoutMs, key: cfg.key });
  } catch (err) {
    const msg = String(err && err.message || err);
    return fail(msg.includes('timeout') ? RESULT_CODE.TIMEOUT : RESULT_CODE.REQUEST_FAILED, msg.split('\n')[0]);
  }
  if (reply.status !== 200) return fail(`HTTP_${reply.status}`, `http ${reply.status}`);

  let parsed;
  try { parsed = JSON.parse(reply.body); } catch { return fail(RESULT_CODE.BAD_REPLY, 'reply-bad-json'); }
  const model = parsed.model || null;
  const content = parsed.choices && parsed.choices[0] && parsed.choices[0].message
    && typeof parsed.choices[0].message.content === 'string'
    ? parsed.choices[0].message.content.trim() : '';
  if (!model) return fail(RESULT_CODE.MODEL_MISSING, 'model-name-missing');
  if (content === '') return fail(RESULT_CODE.EMPTY_OUTPUT, 'empty-output');

  // 回流残留硬闸：检出原文片段即丢弃
  const outResidual = redact.residualScan(content, table);
  if (outResidual.count > 0) return fail(RESULT_CODE.OUTPUT_RESIDUAL, 'output-residual', { residual: outResidual.count });

  const usage = parsed.usage || { prompt_tokens: 0, completion_tokens: content.length };
  const tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || content.length);
  settle(request.reservation, tokens);

  // 留痕前置：事件未入链 ⇒ 不放行该结果（E12 fail-closed）
  const info = { ...baseInfo, outcome: 'success', code: RESULT_CODE.OK, ready: true, usage: tracker.snapshot(), residual: 0 };
  let sealRec;
  try {
    sealRec = tpSeal.recordThirdpartyEvent({ env, input, info: { ...info, ts: new Date().toISOString() } });
  } catch (err) {
    sealRec = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
  }
  if (!sealRec.recorded) {
    return {
      ok: false, delivered: false, text: null,
      info: { ...info, outcome: 'rejected', code: RESULT_CODE.SEAL_NOT_CHAINED, seal: sealRec }, seal: sealRec,
    };
  }
  return { ok: true, delivered: true, text: content, info: { ...info, seal: sealRec }, seal: sealRec };
}

/** 一站式：plan → eligible 则 run；失败转人，不回落 stub 裸放行 */
async function callThirdparty(args = {}) {
  const planOut = plan(args);
  if (!planOut.eligible) return { ok: false, delivered: false, text: null, info: planOut.info, seal: planOut.seal };
  const env = args.env || process.env;
  // M8-S2-02：与 plan 同桶（provider 对齐），预留 / 结算落同一 provider 桶，reservedCalls 不泄漏
  const tracker = args.tracker || ledger.openLedger(env, { provider: configFromEnv(env).provider, quotaCfg: quotaConfig(env) });
  try {
    return await run(planOut.request, { env: args.env, input: args.input, table: args.table, tracker, transport: args.transport });
  } catch (err) {
    tracker.release(planOut.request.tenant, planOut.request.reservation);
    throw err;
  }
}

module.exports = {
  plan, run, callThirdparty, checkUrl, checkAuthority, configFromEnv, redactUrl, quotaConfig,
  RESULT_CODE, defaultTransport,
};
