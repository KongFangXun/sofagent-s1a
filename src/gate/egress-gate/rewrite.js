'use strict';

/**
 * 本地摘要 / 改写层（RP-17 M3 · G8 / D10）。
 *
 * 独立成层，是规则管道之外的**可选增强**，不是替代；未就位 / 回退时 summarize 档退化为
 * 纯规则（只出规则脱敏文本，不做本机改写）。
 *
 * 硬线：
 *  - 只接收**已脱敏**文本：送模型前断言输入已过规则管道且残留 = 0，否则直接回退，不发请求；
 *  - **仅本机**：endpoint host 必须 ∈ 回环白名单（127.0.0.0/8、::1、localhost）；
 *    非本机 / 坏 URL → 不求值直接回退；
 *  - 输出再过规则管道残留检测：残留 >0 → 丢弃输出，回退纯规则；
 *  - 超时 / 非 200 / 坏 JSON / 空输出 / 模型名缺失 → 回退纯规则；
 *  - 回退产物必须仍是规则管道脱敏文本，不裸出；任何失败自动回退并留痕（seal 事件闭集键）。
 *
 * 启用前置（D10）：`S1A_GATE_REWRITE=1` 显式启用 + D7 配置在位（endpoint + 三角色模型名）；
 * E8 未通过不得启用（dev 级 mock/stub 标 dev-pass，site-pass 待站点注入后复跑）。
 *
 * 两段式：`plan` 同步做开关 / 配置 / 租户 / 输入残留 / 本机闸并构造请求；`run` 异步经
 * 传输件（默认进程内本机回环 HTTP）取模型回包并做输出残留硬闸。judge 链路保持同步，
 * 异步边界（service 服务）在判定后接 `run`；传输件可由测试注入桩。
 */

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const redact = require('./redact');
const roles = require('./roles');
const seal = require('./seal');
const loopback = require('./loopback');

const MAX_TIMEOUT_MS = 30000;

/** 回环闸（S2-M3-02 严格口径，与 client.js 共用 loopback.js）：仅字面回环，拒 DNS 标签 / userinfo / 尾点 */
function checkLoopback(urlText) {
  return loopback.checkLoopbackUrl(urlText);
}

/** 超时归一：缺省 2000ms，上限 30000ms / timeout normalization */
function timeoutMs(cfg, env) {
  const n = Number(cfg.timeoutMs ?? env.S1A_GATE_LOCAL_TIMEOUT_MS ?? 2000);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), MAX_TIMEOUT_MS) : 2000;
}

/** max_tokens 归一（M9 · O-4）：缺省 256，env 覆盖，上限 1024；给足额度防 reasoning 空 content */
function maxTokens(env) {
  const n = Number(env.S1A_GATE_REWRITE_MAX_TOKENS);
  if (!Number.isFinite(n) || n <= 0) return 256;
  return Math.min(Math.round(n), 1024);
}

/** 凭据脱敏：把错误 / 回显串里的 stand-in key 片段替换掉（key 不入日志 / 留痕 / 回执） */
function redactSecret(text, secret) {
  const s = String(text == null ? '' : text);
  return secret ? s.split(secret).join('<redacted>') : s;
}

/** 收口一条同步回退留痕 / record a sync fallback event */
function recordFallback(info, env, input) {
  return seal.recordRewriteEvent({ env, input, info: { ...info, outcome: 'fallback', fallback: true } });
}

/**
 * 同步计划段：开关 / D7 配置 / 租户 / 输入残留 / 本机闸；命中任一闸口直接回退纯规则。
 * @returns {{eligible:boolean, info:object, request:null|object}}
 */
function plan(args = {}) {
  const { input = {}, env = {}, tenant, text = '', band = '', table = null, trace_id = null } = args;
  const enabled = String(env.S1A_GATE_REWRITE || '').trim() === '1';
  const base = {
    enabled, tenant: tenant || input.tenant || null, band, trace_id,
    provider: 'local', model: null, endpoint: null, reason: null, code: null,
  };

  // ① 开关：缺省关闭（D10），未显式启用直接纯规则并留痕
  if (!enabled) {
    const info = { ...base, ready: false, reason: 'rewrite-off', code: 'SWITCH_OFF' };
    return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
  }

  // ② D7 配置在位校验：缺 endpoint / 模型名 → 未就位纯规则并留痕说明
  const loaded = roles.loadRoles(env);
  if (!loaded.ok) {
    const info = { ...base, ready: false, reason: loaded.reason, code: 'CONFIG_UNAVAILABLE' };
    return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
  }
  const cfg = loaded.config;
  base.endpoint = cfg.endpoint;
  base.model = cfg.models.rewrite;

  // ③ 按租户关闭（D10 禁用清单）
  if (roles.isTenantDisabled(cfg, base.tenant)) {
    const info = { ...base, ready: false, reason: 'tenant-disabled', code: 'TENANT_DISABLED' };
    return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
  }

  // ④ 输入护栏：未脱敏文本不得送本机模型（残留 >0 直接回退，不发请求）
  const inResidual = redact.residualScan(text, table);
  if (inResidual.count > 0) {
    const info = { ...base, ready: true, reason: 'input-not-sanitized', code: 'INPUT_RESIDUAL', residual: inResidual.count };
    return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
  }

  // ⑤ 本机闸（D7 / E8）：缺省仅允许回环端点，非本机 / 坏 URL 不求值（fail-closed）。
  //    rehearsal-only 开关 `S1A_GATE_REWRITE_STANDIN=1`：仅预演允许把 rewrite 角色指向
  //    远程 OpenAI-compatible 端点（须 https）；默认关闭，生产主权不变量仍 local-only。
  const standin = String(env.S1A_GATE_REWRITE_STANDIN || '').trim() === '1';
  const standinEndpoint = String(env.S1A_GATE_REWRITE_STANDIN_BASE_URL || '').trim();
  const endpoint = standin ? standinEndpoint : cfg.endpoint;
  const model = standin ? String(env.S1A_GATE_REWRITE_STANDIN_MODEL || cfg.models.rewrite) : cfg.models.rewrite;
  if (standin) {
    if (standinEndpoint === '' || !/^https:\/\//.test(standinEndpoint)) {
      const info = { ...base, ready: true, reason: 'standin endpoint must be https', code: 'ENDPOINT_NOT_LOCAL', provider: 'remote-standin' };
      return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
    }
    base.provider = 'remote-standin';
  } else if (!checkLoopback(cfg.endpoint).ok) {
    const info = { ...base, ready: true, reason: checkLoopback(cfg.endpoint).reason, code: 'ENDPOINT_NOT_LOCAL' };
    return { eligible: false, info, request: null, seal: recordFallback(info, env, input) };
  }

  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: '仅对已脱敏文本做结构化摘要 / 改写，不得还原占位符之外的敏感片段。' },
      { role: 'user', content: text },
    ],
    temperature: 0,
    max_tokens: maxTokens(env),
  });
  const info = { ...base, ready: true, reason: 'eligible', code: 'ELIGIBLE' };
  return {
    eligible: true, info,
    // R1-M3-01：request 透传 trace_id，run 段留痕 subject 贯通 judge 响应 / gate:egress 事件
    request: { endpoint, model, provider: base.provider, body, timeoutMs: timeoutMs(cfg, env), ruleText: text, trace_id: base.trace_id },
  };
}

/** 默认传输件：进程内 HTTP（OpenAI-compatible chat/completions 形状）；headers 可选透传（鉴权头） */
function defaultTransport({ endpoint, body, timeoutMs, headers }) {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint);
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(headers || {}) },
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}

/**
 * 异步执行段：取回包 → 校验状态 / JSON / 空输出 / 模型名 → 输出残留硬闸。
 * 任一失败丢弃模型输出，回退纯规则文本并留痕；成功留痕不得冒充失败。
 * @param {object} request plan 段产出的 request
 * @param {{env?:object, input?:object, table?:object, transport?:function}} deps
 * @returns {Promise<{ok:boolean, text:string, info:object}>}
 */
async function run(request, deps = {}) {
  const { env = process.env, input = {}, table = null, transport = defaultTransport } = deps;
  // M8-S2-01：仅 rehearsal stand-in 路径从 env 读 key 附 Bearer 头；key 只进传输头，
  // 不进 info / 留痕事件 / 错误 message / 回执；非 stand-in 路径不读、不附。
  const standin = request.provider === 'remote-standin';
  const standinKey = standin ? String(env.S1A_GATE_REWRITE_STANDIN_KEY || '').trim() : '';
  const headers = standinKey ? { Authorization: `Bearer ${standinKey}` } : undefined;
  const baseInfo = {
    // R1-M3-01：trace_id 取自 plan 段透传的 request（与 judge 响应 / gate:egress 事件贯通）
    enabled: true, tenant: input.tenant || null, band: null, trace_id: request.trace_id || null,
    provider: request.provider || 'local', model: request.model, endpoint: request.endpoint,
  };

  const fail = async (reason, code, extra = {}) => {
    const safeReason = redactSecret(reason, standinKey).split('\n')[0];
    const info = { ...baseInfo, ready: true, reason: safeReason, code, ...extra, outcome: 'fallback', fallback: true };
    const sealRec = await seal.recordRewriteEventAsync({ env, input, info });
    return { ok: false, text: request.ruleText, info: { ...info, seal: sealRec } };
  };

  let reply;
  try {
    reply = await transport({ endpoint: request.endpoint, body: request.body, timeoutMs: request.timeoutMs, headers });
  } catch (err) {
    const rawMsg = String(err && err.message || err);
    const code = rawMsg.includes('timeout') ? 'TIMEOUT' : 'REQUEST_FAILED';
    return fail(redactSecret(rawMsg, standinKey), code);
  }
  if (reply.status !== 200) return fail(`http ${reply.status}`, `HTTP_${reply.status}`);

  let parsed;
  try { parsed = JSON.parse(reply.body); } catch { return fail('reply-bad-json', 'BAD_REPLY'); }
  const model = parsed.model || null;
  const content = parsed.choices && parsed.choices[0] && parsed.choices[0].message
    && typeof parsed.choices[0].message.content === 'string'
    ? parsed.choices[0].message.content.trim() : '';
  if (!model) return fail('model-name-missing', 'MODEL_MISSING');
  if (content === '') return fail('empty-output', 'EMPTY_OUTPUT');

  // 输出残留硬闸：残留 >0 丢弃模型输出，回退纯规则
  const outResidual = redact.residualScan(content, table);
  if (outResidual.count > 0) {
    return fail('output-residual', 'OUTPUT_RESIDUAL', { residual: outResidual.count });
  }

  const info = { ...baseInfo, ready: true, model, reason: 'ok', code: 'OK', outcome: 'rewrite', fallback: false };
  const sealRec = await seal.recordRewriteEventAsync({ env, input, info });
  return { ok: true, text: content, info: { ...info, seal: sealRec } };
}

/** 一站式（测试 / 异步边界便捷件）：plan → run，回退即纯规则文本；transport 透传（M8-S2-01） */
async function tryRewrite(args = {}) {
  const planOut = plan(args);
  if (!planOut.eligible) return { ok: false, text: args.text || '', info: planOut.info, seal: planOut.seal };
  const rw = await run(planOut.request, { env: args.env, input: args.input, table: args.table, transport: args.transport });
  return rw;
}

module.exports = { plan, run, tryRewrite, checkLoopback, timeoutMs, defaultTransport };
