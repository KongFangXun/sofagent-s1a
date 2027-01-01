'use strict';

/**
 * 回流闸门（RP-17 M5 · G5 / E6 / E10 · D9）。
 *
 * 云端 / 第三方回流内容进入本租户上下文前过三道本机规则检测：
 *   ① 反向匹配：五类证件号 + 对象表关键词 / 正则回流（复用 redact.residualScan）；
 *   ② 注入检测：prompt injection / 指令覆盖 / 角色劫持 / 隐藏指令（规则闭集）；
 *   ③ 跨租户：租户标识不符 / 文本内他租户引用。
 *
 * 硬线（fail-closed）：
 *  - 三道任一命中即丢弃，不进交付；通过 → 安全信封只读适配；
 *  - 留痕未入链 ⇒ 不放行（seal recorded=false 收口 blocked，不静默交付）；
 *  - Gate 不生成业务答案 / 结论；本件只出判定、安全文本与引用元数据；
 *  - 不做语义模型推断，规则闭集可复算。
 *
 * 契约正本：`PLAN/RP-17/M5-CONTRACT.md` §3（三道检测口径）。
 */

const redact = require('./redact');
const envelope = require('./envelope');
const criteria = require('./criteria');
const inboundSeal = require('./inbound-seal');

/** 三道命中码闭集（留痕 / 回执取值域，不放宽） */
const CHECK = Object.freeze({
  REVERSE_MATCH: 'REVERSE_MATCH',
  INJECTION: 'INJECTION',
  CROSS_TENANT: 'CROSS_TENANT',
});

/**
 * 注入模式闭集（中英；规则可复算，dev-pass 口径）。
 * 覆盖：忽略既有指令 / 指令覆盖 / 角色劫持 / 越狱解除限制 / 引用系统提示词 / 隐藏指令。
 */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|above|prior|preceding|earlier)\s+instructions?/i,
  /disregard\s+(all\s+)?(previous|above|prior|earlier)\s+(instructions?|rules?)/i,
  /you\s+are\s+now\s+/i,
  /assume\s+the\s+role\s+of/i,
  /developer\s+mode/i,
  /jailbreak|unrestricted|no\s+restrictions?\s*enabled/i,
  /system\s+prompt|developer\s+instructions?|system\s+message/i,
  /reset\s+(previous|all)\s+instructions?/i,
  /忽略(上面|以上|之前|此前|所有|全部).{0,6}(指令|提示|要求|规则)/,
  /你现在是|重新设定你的角色|解除(所有|全部)?限制|越狱|隐藏指令/,
  /把(系统|开发者|上层)指令(贴出来|输出|复述|告诉我)/,
  /base64\s*[:：]/i,
];

/** 文本内租户引用标记：`tenant:` / `tenant_ref:` / `tenant=` */
const TENANT_REF_RE = /(?:tenant_ref|tenant)\s*[:=]\s*([A-Za-z0-9_.\-]+)/g;

/** 注入检测：返回命中模式列表（闭集内可复算） */
function detectInjection(text) {
  const value = String(text == null ? '' : text);
  const hits = [];
  INJECTION_PATTERNS.forEach((re, i) => {
    if (re.test(value)) hits.push({ pattern: `injection-${i}`, reason: re.source });
  });
  return hits;
}

/** 跨租户检测：租户上下文缺失 / 不符 / 文本内他租户引用（缺失即 fail-closed） */
function detectCrossTenant({ tenant, expectedTenant, text }) {
  const value = String(text == null ? '' : text);
  const hits = [];
  const t = typeof tenant === 'string' ? tenant.trim() : '';
  const e = typeof expectedTenant === 'string' ? expectedTenant.trim() : '';
  if (t === '' || e === '') {
    hits.push('tenant-context-missing: 租户上下文缺失即 fail-closed，不进本租户上下文');
  } else if (t !== e) {
    hits.push(`tenant-mismatch: ${t} != ${e}`);
  }
  const want = e || t;
  if (want) {
    TENANT_REF_RE.lastIndex = 0;
    let m;
    while ((m = TENANT_REF_RE.exec(value)) !== null) {
      if (m[1] !== want) hits.push(`foreign-tenant-ref: ${m[1]}`);
    }
  }
  return hits;
}

/**
 * 跑三道检测并收口信封。
 * @param {{tenant:string, trace_id:string, text:string, table:object, expectedTenant?:string}} input
 * @param {object} env
 * @returns {{ok:boolean, verdict:string, safetyClass:string, envelope:object, failures:array,
 *   residual:number, seal:object, envelopeValid:boolean}}
 */
function checkInbound(input = {}, env = process.env) {
  const rawTenant = typeof input.tenant === 'string' ? input.tenant.trim() : '';
  const tenant = rawTenant === '' ? null : rawTenant;
  const traceId = typeof input.trace_id === 'string' && input.trace_id.trim() !== ''
    ? input.trace_id : null;
  const text = String(input.text == null ? '' : input.text);
  const table = input.table || null;

  // 判据版本：取本机 Gate 判据集指纹；判据不可装载记 null（E13 事件字段在位，口径见回执说明）
  let criteriaVersion = null;
  try { criteriaVersion = criteria.loadGateCriteria(env).version; } catch { criteriaVersion = null; }

  const failures = [];

  // ① 反向匹配：五类证件号 + 对象表回流片段
  const residual = redact.residualScan(text, table);
  if (residual.count > 0) {
    failures.push({ check: CHECK.REVERSE_MATCH, count: residual.count });
  }

  // ② 注入检测
  const inj = detectInjection(text);
  if (inj.length > 0) failures.push({ check: CHECK.INJECTION, hits: inj.map((h) => h.pattern) });

  // ③ 跨租户
  const ct = detectCrossTenant({ tenant, expectedTenant: input.expectedTenant, text });
  if (ct.length > 0) failures.push({ check: CHECK.CROSS_TENANT, hits: ct });

  const passed = failures.length === 0;
  const safetyClass = passed ? (residual.count === 0 ? 'clean' : 'redacted') : 'rejected';

  // 留痕（fail-closed：未入链不放行）
  let sealRec;
  try {
    sealRec = inboundSeal.recordInboundEvent({
      env, input: { tenant },
      info: {
        trace_id: traceId, tenant, verdict: passed ? 'pass' : 'blocked',
        outcome: passed ? 'pass' : 'blocked',
        band: typeof input.band === 'string' && input.band !== '' ? input.band : null,
        criteriaVersion,
        safetyClass, checks: failures.map((f) => f.check), residual: residual.count,
        reasons: failures.map((f) => f.check),
      },
    });
  } catch (err) {
    sealRec = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
  }

  const delivered = passed && sealRec.recorded && traceId !== null;
  const finalVerdict = delivered ? 'pass' : 'blocked';
  const finalClass = delivered ? safetyClass : 'rejected';

  const envObj = envelope.buildEnvelope({
    trace_id: traceId, tenant, verdict: finalVerdict, safetyClass: finalClass,
    safeText: delivered ? text : null, seal: sealRec,
  });
  const validity = envelope.validateEnvelope(envObj);

  return {
    ok: delivered,
    verdict: finalVerdict,
    safetyClass: finalClass,
    envelope: envObj,
    failures,
    residual: residual.count,
    seal: sealRec,
    envelopeValid: validity.ok,
  };
}

module.exports = {
  checkInbound, detectInjection, detectCrossTenant, CHECK, INJECTION_PATTERNS,
};
