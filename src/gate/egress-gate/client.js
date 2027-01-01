'use strict';

/**
 * Gate 本机服务 HTTP 客户端（RP-17 M2）：环回调用 `/egress` 窄接口。
 *
 * Fail-closed 收口：未配置 / 不可达 / 非 2xx / 坏回执 / 档位非法 ⇒
 * `{ ok:false, band:'block', code }`，调用方不得放行。
 * 地址解析：`S1A_GATE_URL` 优先；缺省回 `http://127.0.0.1:${S1A_GATE_PORT}`；两者皆空 ⇒ 未配置。
 */

const { BANDS } = require('./env');
const loopback = require('./loopback');

/** 基址是否本机（S2-M3-02 严格口径，与 rewrite.js 共用 loopback.js：拒 DNS 标签 / userinfo / 尾点） */
function isLocalUrl(text) {
  return loopback.isLocalUrl(text);
}

/** 解析服务基址 / resolve the service base URL */
function baseUrl(env = process.env) {
  const fromUrl = String(env.S1A_GATE_URL || '').trim();
  if (fromUrl !== '') return fromUrl;
  const port = String(env.S1A_GATE_PORT || '').trim();
  if (port !== '') return `http://127.0.0.1:${port}`;
  return '';
}

/** 超时毫秒 / resolve timeout */
function timeoutMs(env, options) {
  const n = Number(options.timeoutMs ?? env.S1A_GATE_TIMEOUT_MS ?? 3000);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 30000) : 3000;
}

/**
 * 调一次 Gate 定档。
 * @param {{tenant:string,payload:string,target:string,purpose:string}} input
 * @param {object} env
 * @param {{baseUrl?:string, timeoutMs?:number}} options
 * @returns {Promise<{ok:boolean, band:string, text:string, trace_id:(string|null), seal:object, code:string, reasons?:array}>}
 */
async function postEgress(input, env = process.env, options = {}) {
  const base = options.baseUrl || baseUrl(env);
  if (base === '') {
    return { ok: false, band: 'block', code: 'GATE_UNCONFIGURED', text: '', trace_id: null, seal: { recorded: false, code: 'UNCONFIGURED' } };
  }
  // O5：显式配置 / 注入的基址若非本机回环，直接 fail-closed，不发起请求
  if (!isLocalUrl(base)) {
    return { ok: false, band: 'block', code: 'GATE_URL_NOT_LOCAL', reason: 'Gate URL 不在回环白名单', text: '', trace_id: null, seal: { recorded: false, code: 'NOT_LOCAL' } };
  }
  const body = JSON.stringify(input);
  let res;
  try {
    res = await fetch(`${base.replace(/\/+$/, '')}/egress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs(env, options)),
    });
  } catch (err) {
    return { ok: false, band: 'block', code: 'GATE_UNREACHABLE', reason: String(err && err.message || err), text: '', trace_id: null, seal: { recorded: false, code: 'UNREACHABLE' } };
  }
  if (!res.ok) {
    return { ok: false, band: 'block', code: `GATE_HTTP_${res.status}`, text: '', trace_id: null, seal: { recorded: false, code: `HTTP_${res.status}` } };
  }
  let v;
  try {
    v = await res.json();
  } catch {
    return { ok: false, band: 'block', code: 'GATE_BAD_REPLY', text: '', trace_id: null, seal: { recorded: false, code: 'BAD_REPLY' } };
  }
  if (!v || typeof v !== 'object' || !BANDS.includes(v.band)) {
    return { ok: false, band: 'block', code: 'GATE_BAD_REPLY', text: '', trace_id: null, seal: { recorded: false, code: 'BAD_REPLY' } };
  }
  return {
    ok: true,
    band: v.band,
    text: typeof v.text === 'string' ? v.text : '',
    trace_id: v.trace_id ?? null,
    seal: v.seal || { recorded: false, code: 'NO_SEAL_BLOCK' },
    reasons: Array.isArray(v.reasons) ? v.reasons : [],
  };
}

module.exports = { postEgress, baseUrl, isLocalUrl };
