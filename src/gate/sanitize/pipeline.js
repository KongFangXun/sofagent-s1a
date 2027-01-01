'use strict';

/**
 * 脱敏管道四步：识别 → 替换（同 payload 内同值同号）→ 建映射 → 未知疑似拦。
 * Four steps: detect, replace with a stable placeholder per value, persist the local
 * map, then block anything suspicious that the type table did not cover.
 * 四条硬线：不用模型、不做同义改写、不删段落、不在云端做。
 * Hard lines: no model, no paraphrase, no deletion, never in the cloud.
 */

const crypto = require('node:crypto');
const types = require('./types');
const store = require('./store');

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** 分配占位符：同值同号 / assign a stable placeholder per identical value */
function assign(hits) {
  const counters = {};
  const byType = {};
  return hits.map((hit) => {
    if (hit.type === 'suspect') return { ...hit, placeholder: null };
    const seen = byType[hit.type] || (byType[hit.type] = new Map());
    if (!seen.has(hit.value)) {
      counters[hit.type] = (counters[hit.type] || 0) + 1;
      seen.set(hit.value, `<${types.PLACEHOLDER[hit.type]}_${counters[hit.type]}>`);
    }
    return { ...hit, placeholder: seen.get(hit.value) };
  });
}

/** 按区间把原文替换成占位符，其余字符原样保留 / rewrite spans, keep the rest verbatim */
function rewrite(text, hits) {
  const ordered = [...hits].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const hit of ordered) {
    if (!hit.placeholder) continue;
    out += text.slice(cursor, hit.start) + hit.placeholder;
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}

/**
 * 映射 id：脱敏后的文本 + 被脱敏原文的指纹。
 * 只按 `redacted` 取会撞号：两条不同手机号脱敏后是同形的 `<PHONE_1>`，文本一模一样，
 * 于是共用一个 `map_id`，`INSERT OR IGNORE` 把后一条的原值吞掉，反查只回第一条。
 * 原文按占位符排序后再拼，同一 payload 重跑仍得同一个 id（映射表不多行）。
 * The map id covers the redacted text *and* the originals it replaced: two different
 * phone numbers redact to the same `<PHONE_1>`, so a redacted-only fingerprint would
 * collide and `INSERT OR IGNORE` would keep just the first original. Sorting the
 * originals keeps the id stable across reruns of the same payload.
 */
function mapIdOf(redacted, hits) {
  const originals = hits
    .filter((hit) => hit.placeholder)
    .map((hit) => [hit.placeholder, hit.value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(`${redacted}\u0000${JSON.stringify(originals)}`).slice(0, 16);
}

/**
 * 脱敏主流程。blocked 时原文原样返回，映射不落库（没有东西要出去）。
 * Main entry. When blocked the original text is returned untouched and nothing is stored.
 */
function sanitize(payload, options = {}) {
  const text = String(payload == null ? '' : payload);
  const detected = types.detect(text);
  const suspects = types.findSuspects(text, detected.claimed, detected.suspects);
  const hits = assign(detected.hits);
  const redacted = rewrite(text, hits);
  const mapId = mapIdOf(redacted, hits);
  const blocked = suspects.length > 0;
  const report = {
    text: blocked ? text : redacted,
    mapId,
    hits: [
      ...hits.map((h) => ({ type: h.type, start: h.start, end: h.end, placeholder: h.placeholder })),
      ...suspects.map((s) => ({ type: 'suspect', start: s.start, end: s.end, placeholder: null })),
    ].sort((a, b) => a.start - b.start),
    blocked,
    error: null,
  };
  if (blocked || !options.db) return report;
  try {
    store.writeMap(options.db, {
      mapId,
      tenantId: options.tenantId || 't-default',
      entries: hits
        .filter((h) => h.placeholder)
        .map((h) => ({ placeholder: h.placeholder, original: h.value })),
    });
  } catch (err) {
    // 映射写失败 ⇒ 整条拦（`src/gate/sanitize/pipeline.js` 脱敏管道第 ③ 步）/ a failed map write blocks the whole payload
    return { ...report, text, blocked: true, error: 'map write failed' };
  }
  return report;
}

module.exports = { sanitize, sha256 };