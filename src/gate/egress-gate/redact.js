'use strict';

/**
 * 出站规则管道（RP-17 M3，消化 M1/M2 遗留 L-2）。
 *
 * 口径：五类证件号（复用 `sanitize/types` detect + 占位符口径）+ 版本化敏感对象表
 * 关键词 / 正则命中 → 在**出站文本中真替换 / 遮蔽**（不再只记录定档）；strip / summarize
 * 两档出站文本均过本管道；交付前残留检测为硬闸（残留 >0 不得出站）。
 *
 * 硬线不变：不用模型、不改写语义、不删段落、不上云；本机可逆映射仍走 `sanitize/store`。
 * 占位符口径沿用既有管道：`<ID_1>` / `<PHONE_1>` / `<PII_1>` …，同值同号。
 */

const types = require('../sanitize/types');
const objects = require('./objects');

/** 区间是否与已认领区间重叠 / does the span overlap a claimed one */
function overlaps(claimed, span) {
  return claimed.some((c) => span.start < c.end && c.start < span.end);
}

/** 单条对象 clue 的全部命中区间（关键词全部出现 / 正则全局匹配）。
 *  All matches for one object clue: every keyword occurrence and every regex match. */
function clueSpans(entry, text) {
  const out = [];
  if (entry.clue.type === 'keyword') {
    const lower = text.toLowerCase();
    for (const word of entry.clue.words) {
      const w = String(word).toLowerCase();
      let at = lower.indexOf(w);
      while (at >= 0) {
        out.push({ start: at, end: at + w.length, value: text.slice(at, at + w.length) });
        at = lower.indexOf(w, at + w.length);
      }
    }
  } else if (entry.clue.type === 'regex') {
    const re = new RegExp(entry.clue.pattern, entry.clue.flags || 'g');
    let hit;
    while ((hit = re.exec(text)) !== null) {
      out.push({ start: hit.index, end: hit.index + hit[0].length, value: hit[0] });
      if (hit[0].length === 0) re.lastIndex += 1;
    }
  }
  return out.map((s) => ({
    ...s, placeholder: entry.placeholder, class: entry.class, type: 'object',
    defaultBand: entry.defaultBand,
  }));
}

/** 五类 + 对象表命中区间合并（builtin 优先，重叠去重）。
 *  Five-type and object-table spans merged; builtin takes priority on overlap. */
function collectSpans(table, text) {
  const detected = types.detect(text);
  const claimed = detected.claimed.map((c) => ({ start: c.start, end: c.end }));
  const builtinByPlaceholder = new Map();
  for (const entry of (table ? table.entries : [])) {
    if (entry.clue.type === 'builtin') builtinByPlaceholder.set(entry.placeholder, entry);
  }
  const spans = [];
  for (const hit of detected.hits) {
    const entry = builtinByPlaceholder.get(types.PLACEHOLDER[hit.type]);
    if (!entry) continue; // 表内无对应 builtin 条目：交调用方记疑似，不兜底首条
    spans.push({
      start: hit.start, end: hit.end, value: hit.value,
      placeholder: entry.placeholder, class: entry.class, type: hit.type,
      defaultBand: entry.defaultBand,
    });
  }
  if (table) {
    for (const entry of table.entries) {
      if (entry.clue.type === 'builtin') continue;
      for (const span of clueSpans(entry, text)) {
        if (overlaps(claimed, span)) continue;
        claimed.push({ start: span.start, end: span.end });
        spans.push(span);
      }
    }
  }
  return { spans, claimed, detected };
}

/** 稳定占位符：同值同号（`<PHONE_1>`），按占位符名计数 / stable placeholder per value */
function assignPlaceholders(spans) {
  const counters = {};
  const seen = new Map();
  return spans.map((s) => {
    if (seen.has(s.value)) return { ...s, placeholder: seen.get(s.value) };
    counters[s.placeholder] = (counters[s.placeholder] || 0) + 1;
    const ph = `<${s.placeholder}_${counters[s.placeholder]}>`;
    seen.set(s.value, ph);
    return { ...s, placeholder: ph };
  });
}

/** 按区间把原文替换成占位符，其余字符原样保留 / rewrite spans, keep the rest verbatim */
function rewrite(text, spans) {
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const span of ordered) {
    out += text.slice(cursor, span.start) + span.placeholder;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

/**
 * 规则管道主流程：识别 → 合并 → 占位替换 → 疑似清单。
 * @returns {{text:string, hits:array, suspects:array}}
 *   suspects：未被覆盖的长数字 / 字段名值 / 表内无 builtin 条目的类型命中，出站前须转人。
 */
function redactText(text, table) {
  const value = String(text == null ? '' : text);
  const { spans, claimed, detected } = collectSpans(table, value);
  const hits = assignPlaceholders(spans);

  // 疑似清单：五类校验失败的长数字串、字段名旁值，沿用 types.findSuspects 口径
  const suspects = types.findSuspects(value, claimed, detected.suspects).map((s) => ({
    type: s.type || 'suspect', start: s.start, end: s.end, value: s.value,
  }));
  // 表内无对应 builtin 条目的类型命中，记为未知类型疑似（不兜底首条，沿用 judge 口径）
  const matched = new Set(spans.map((s) => s.value));
  for (const hit of detected.hits) {
    if (!matched.has(hit.value)) {
      suspects.push({ type: 'unknown-builtin', start: hit.start, end: hit.end, value: hit.value, detected: hit.type });
    }
  }
  return { text: rewrite(value, hits), hits, suspects };
}

/**
 * 交付前残留硬闸：对（已脱敏 / 改写后）文本复跑五类识别 + 对象表全局扫描。
 * Residual hard gate: re-run five-type detection and object-table scan on outbound text.
 * @returns {{count:number, hits:Array<{type?:string,class?:string,value:string}>}}
 */
function residualScan(text, table) {
  const value = String(text == null ? '' : text);
  const hits = [];
  const detected = types.detect(value);
  for (const h of detected.hits) hits.push({ type: h.type, value: h.value, start: h.start, end: h.end });
  if (table) {
    for (const entry of table.entries) {
      if (entry.clue.type === 'builtin') continue;
      for (const span of clueSpans(entry, value)) {
        hits.push({ class: entry.class, value: span.value, start: span.start, end: span.end });
      }
    }
  }
  return { count: hits.length, hits };
}

module.exports = { redactText, residualScan, collectSpans, assignPlaceholders, clueSpans };
