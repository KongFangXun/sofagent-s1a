'use strict';

/**
 * 安全信封（RP-17 M5 · D9 只读适配）。
 *
 * 信封是回流内容进入 handoff_record / Console / worker 的唯一交付载体；主仓与 worker
 * 只消费信封，不直读回流原始文本。硬线：
 *  - 信封只含安全交付件（判定 / 安全文本 / 引用元数据 / 留痕位），不含业务答案 / 结论；
 *  - 新增字段仅 nullable / 响应字段，不落表、不扩 judgments 22 列；
 *  - 形状闸 fail-closed：非法信封（缺键 / 类型错 / 含禁含业务字段 / safe_text 非字符串或 null）
 *    一律 `{ ok:false, reason }`，调用方不得放行交付。
 *
 * 契约正本：`PLAN/RP-17/M5-CONTRACT.md` §2（M5 开工前定）。
 */

/** 信封允许键闭集（与 CONTRACT §2.1 对齐） */
const ENVELOPE_KEYS = new Set([
  'version', 'trace_id', 'tenant', 'verdict', 'safety_class',
  'safe_text', 'refs', 'source', 'seal',
]);

/** 禁含业务答案 / 结论 / 推理字段（CONTRACT §2.2）；出现即拒绝 */
const FORBIDDEN_KEYS = new Set([
  'answer', 'decision', 'conclusion', 'reply', 'reasoning', 'explanation',
  'business_summary', 'action_item', 'follow_up',
]);

/** verdict 闭集 */
const VERDICTS = new Set(['pass', 'blocked']);
/** safety_class 闭集 */
const SAFETY_CLASSES = new Set(['clean', 'redacted', 'rejected']);

/** 形状闸返回：`{ ok:boolean, reason:string }`；reason 固定文案，不回显回流原文 */
function validateEnvelope(env) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    return { ok: false, reason: 'envelope 须为普通对象' };
  }
  for (const key of Object.keys(env)) {
    if (!ENVELOPE_KEYS.has(key)) return { ok: false, reason: `envelope 越界键：${key}` };
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: `envelope 禁含业务答案字段：${key}` };
  }
  if (!Number.isInteger(env.version) || env.version !== 1) {
    return { ok: false, reason: 'envelope.version 须为 1' };
  }
  if (typeof env.trace_id !== 'string' || env.trace_id.trim() === '') {
    return { ok: false, reason: 'envelope.trace_id 须为非空字符串' };
  }
  if (typeof env.tenant !== 'string' || env.tenant.trim() === '') {
    return { ok: false, reason: 'envelope.tenant 须为非空字符串' };
  }
  if (!VERDICTS.has(env.verdict)) return { ok: false, reason: `envelope.verdict 取值非法：${String(env.verdict)}` };
  if (!SAFETY_CLASSES.has(env.safety_class)) {
    return { ok: false, reason: `envelope.safety_class 取值非法：${String(env.safety_class)}` };
  }
  if (env.safe_text !== null && typeof env.safe_text !== 'string') {
    return { ok: false, reason: 'envelope.safe_text 须为字符串或 null' };
  }
  if (env.refs === null || typeof env.refs !== 'object' || Array.isArray(env.refs)) {
    return { ok: false, reason: 'envelope.refs 须为对象' };
  }
  if (env.refs.object_ref !== null && typeof env.refs.object_ref !== 'string') {
    return { ok: false, reason: 'envelope.refs.object_ref 须为字符串或 null' };
  }
  if (typeof env.refs.source !== 'string' || env.refs.source.trim() === '') {
    return { ok: false, reason: 'envelope.refs.source 须为非空字符串' };
  }
  if (env.source !== 'gate-inbound') return { ok: false, reason: 'envelope.source 须为 gate-inbound' };
  if (env.seal === null || typeof env.seal !== 'object' || Array.isArray(env.seal)) {
    return { ok: false, reason: 'envelope.seal 须为对象' };
  }
  if (typeof env.seal.recorded !== 'boolean') return { ok: false, reason: 'envelope.seal.recorded 须为布尔' };
  if (typeof env.seal.code !== 'string') return { ok: false, reason: 'envelope.seal.code 须为字符串' };
  if (env.seal.seq !== null && typeof env.seal.seq !== 'number') {
    return { ok: false, reason: 'envelope.seal.seq 须为数字或 null' };
  }
  return { ok: true, reason: '' };
}

/**
 * 组信封（纯函数，不联网、不触库）。
 * @param {object} args
 * @returns {object} 信封对象（未过闸；消费方调 validateEnvelope 复核）
 */
function buildEnvelope(args = {}) {
  const sealRec = args.seal || { recorded: false, code: 'PENDING', seq: null };
  return {
    version: 1,
    trace_id: String(args.trace_id || ''),
    tenant: String(args.tenant || ''),
    verdict: args.verdict || 'blocked',
    safety_class: args.safetyClass || 'rejected',
    safe_text: args.safeText === undefined ? null : args.safeText,
    refs: { object_ref: args.objectRef ?? null, source: args.refSource || 'gate-inbound' },
    source: 'gate-inbound',
    seal: { recorded: sealRec.recorded === true, code: sealRec.code || 'PENDING', seq: sealRec.seq ?? null },
  };
}

module.exports = {
  buildEnvelope, validateEnvelope,
  ENVELOPE_KEYS, FORBIDDEN_KEYS, VERDICTS, SAFETY_CLASSES,
};
