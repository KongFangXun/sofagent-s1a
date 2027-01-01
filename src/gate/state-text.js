'use strict';

/**
 * 门控外部判定上下文摘要（纯函数、零网络、零 DB）：生成有界、本地脱敏后的 state 文本。
 * Bounded local context summary for gate deciders (pure, offline, zero DB).
 * 不走 pipeline.sanitize（其 blocked=true 时返回原文）；先 cleanText 再检测，避免剥控制字符拼回敏感号。
 */
const types = require('./sanitize/types');

const MAX_PRE_CHARS = 4000;
const MAX_CONTEXT_JSON_CHARS = 2000;
const ACTION_LABEL = '[脱敏]';
/** 非字符串安全转文本 / safe string coercion */
function toText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return ''; }
}

/** 合法上限 / normalize maxChars to a non-negative integer */
const limitOf = (n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 800);

/** 剥私有密钥块头尾标记与控制字符（保留 \n）/ strip PEM key markers and control chars, keep \n */
function cleanText(text) {
  return String(text)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, ACTION_LABEL)
    .replace(/-----END [A-Z0-9 ]*PRIVATE KEY-----/g, ACTION_LABEL)
    .replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

/** 合并重叠区间并从后往前原位替换（防位移错位）/ merge overlaps then replace back-to-front */
function rewriteSpans(text, spans) {
  const valid = spans
    .filter((s) => s && Number.isInteger(s.start) && Number.isInteger(s.end) && s.end > s.start)
    .map((s) => ({ start: Math.max(0, s.start), end: Math.min(text.length, s.end), label: s.label }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of valid) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  let out = text;
  for (const s of merged.reverse()) out = out.slice(0, s.start) + s.label + out.slice(s.end);
  return out;
}

/** 五类命中 + findSuspects 疑似扫描 / detect hits plus unknown suspects */
function scanSpans(text, labelFn) {
  const detected = types.detect(text);
  const suspects = types.findSuspects(text, detected.claimed, detected.suspects);
  return {
    clean: detected.hits.length === 0 && suspects.length === 0,
    spans: [...detected.hits, ...suspects].map((h) => ({ start: h.start, end: h.end, label: labelFn(h) })),
  };
}

/** 有界 context JSON：前 40 键、单值截断、总长上限、空对象省略 / bounded context JSON */
function boundedContextJson(context, maxKeys = 40, valueChars = 200) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return '';
  const keys = Object.keys(context).slice(0, maxKeys);
  if (keys.length === 0) return '';
  const bounded = {};
  for (const key of keys) {
    const v = context[key];
    if (typeof v === 'string') bounded[key] = v.slice(0, valueChars);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) bounded[key] = v;
    else bounded[key] = toText(v).slice(0, valueChars);
  }
  const seen = new WeakSet();
  try {
    return JSON.stringify(bounded, (k, v) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    }).slice(0, MAX_CONTEXT_JSON_CHARS);
  } catch {
    return '';
  }
}

/**
 * 动作门控 state：先剥控制字符再检测，纯中文占位符原位替换并最多 4 轮复查；仍有命中/疑似则 fail-safe 返回 ''。
 * 非 ASCII 标签不引入新 FIELD_NAME 疑似，『【输入】』边界阻断跨段拼接，保证 guardEgress 对 state 零误拒。
 * Clean first, replace with pure-Chinese label, recheck up to 4 rounds; otherwise fail-safe to ''.
 */
function buildActionState(input, context, maxChars = 800) {
  const limit = limitOf(maxChars);
  const inText = input == null || input === '' ? '' : `【输入】${toText(input).slice(0, MAX_PRE_CHARS)}`;
  const ctxJson = boundedContextJson(context);
  let cur = cleanText([inText, ctxJson ? `【上下文】${ctxJson}` : ''].filter(Boolean).join('\n'));
  for (let round = 0; round < 4; round += 1) {
    const r = scanSpans(cur, () => ACTION_LABEL);
    if (r.clean) return cur.slice(0, limit);
    cur = cleanText(rewriteSpans(cur, r.spans));
  }
  return '';
}

/**
 * EGRESS state：先用 ruleScan hits 的 placeholder（缺省 [REDACTED]）原位替换，再对替换后文本兜底五类/疑似。
 * EGRESS state: replace ruleScan hit spans with their placeholder, then fallback-detect on the result.
 */
function buildEgressState(text, hits, maxChars = 800) {
  const raw = String(text == null ? '' : text);
  const hitSpans = (Array.isArray(hits) ? hits : []).map((h) => ({
    start: h && h.start, end: h && h.end,
    label: h && h.placeholder ? String(h.placeholder) : '[REDACTED]',
  }));
  const once = cleanText(rewriteSpans(raw, hitSpans));
  return cleanText(rewriteSpans(once, scanSpans(once, (h) => (
    h.type && h.type !== 'suspect' ? `[REDACTED:${h.type}]` : '[REDACTED:suspect]'
  )).spans)).slice(0, limitOf(maxChars));
}

module.exports = { buildActionState, buildEgressState };
