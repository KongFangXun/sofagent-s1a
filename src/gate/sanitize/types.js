'use strict';

/**
 * 五类识别 + 未知疑似。全部正则可判、可复算，不做语义推断。
 * Five detectable types plus unknown-suspect detection. Everything here is regex or
 * checksum arithmetic — no model, no semantic guesswork.
 * 顺序即优先级：身份证 → 案号 → 邮箱 → 银行卡 → 手机号；已被认领的区间不再参与后续匹配。
 * Match order is priority order; a claimed span is never rewritten by a later type.
 */

const ID_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g;
const CASE_RE = /[（(]\d{4}[）)][^（(]*?\d+号/g;
// R1-M3-02：邮箱本地段 ≤64、域标签 ≤63、TLD ≤24，长度上界截断贪心回溯，避免超长 alnum 串 O(n²) 卡顿；
// 五类识别口径与占位符不变。域段按标签分段（字母数字 / 连字符），多段域名逐级匹配。
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g;
const CARD_RE = /(?<!\d)\d{16,19}(?!\d)/g;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const LONG_DIGITS = /(?<!\d)\d{8,}(?!\d)/g;
const FIELD_NAME = /(?:身份证|手机|电话|卡号|账号|工号|员工号|姓名)\s*[:：]?\s*([A-Za-z0-9-]{6,})/g;

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CODES = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];

/** GB 11643 校验位 / national ID checksum */
function idChecksumOk(value) {
  const chars = value.toUpperCase().split('');
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(chars[i]) * ID_WEIGHTS[i];
  return ID_CODES[sum % 11] === chars[17];
}

/** Luhn 校验 / Luhn checksum for bank cards */
function luhnOk(value) {
  let sum = 0;
  let double = false;
  for (let i = value.length - 1; i >= 0; i -= 1) {
    let digit = Number(value[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** 收集某正则的匹配区间与捕获组 / collect match spans together with capture groups */
function spans(regex, text) {
  const out = [];
  const scanner = new RegExp(regex.source, regex.flags);
  let hit = scanner.exec(text);
  while (hit !== null) {
    out.push({
      start: hit.index,
      end: hit.index + hit[0].length,
      value: hit[0],
      groups: hit.slice(1),
    });
    hit = scanner.exec(text);
  }
  return out;
}

/** 区间是否与已认领区间重叠 / does the span overlap a claimed one */
function overlaps(claimed, span) {
  return claimed.some((c) => span.start < c.end && c.start < span.end);
}

/** 按优先级认领区间 / claim spans in priority order */
function detect(text) {
  const claimed = [];
  const hits = [];
  const suspects = [];
  const claim = (type, span) => {
    claimed.push({ start: span.start, end: span.end });
    hits.push({ type, start: span.start, end: span.end, value: span.value });
  };
  for (const span of spans(ID_RE, text)) {
    if (overlaps(claimed, span)) continue;
    if (idChecksumOk(span.value)) claim('id', span);
    else {
      claimed.push({ start: span.start, end: span.end });
      suspects.push({ type: 'suspect', start: span.start, end: span.end, value: span.value });
    }
  }
  for (const span of spans(CASE_RE, text)) {
    if (!overlaps(claimed, span)) claim('case', span);
  }
  for (const span of spans(EMAIL_RE, text)) {
    if (!overlaps(claimed, span)) claim('email', span);
  }
  for (const span of spans(CARD_RE, text)) {
    if (overlaps(claimed, span)) continue;
    if (luhnOk(span.value)) claim('card', span);
  }
  for (const span of spans(PHONE_RE, text)) {
    if (!overlaps(claimed, span)) claim('phone', span);
  }
  return { hits, suspects, claimed };
}

/**
 * 未知疑似：未被认领的长数字串、18 位但校验失败、常见字段名旁的值。
 * Unknown suspects: long unclaimed digit runs, failed-ID checksums, field-name values.
 */
function findSuspects(text, claimed, already) {
  const out = [...already];
  for (const span of spans(LONG_DIGITS, text)) {
    if (!overlaps(claimed, span)) out.push({ type: 'suspect', start: span.start, end: span.end });
  }
  // W1：只用捕获组框住「值」，字段名不进 span（命中判据不变，只缩区间）。
  // W1: the span covers the captured value only; the field name stays outside it.
  for (const span of spans(FIELD_NAME, text)) {
    const value = span.groups[0];
    if (!value) continue;
    const start = span.start + span.value.lastIndexOf(value);
    const narrowed = { type: 'suspect', start, end: start + value.length };
    if (!overlaps(claimed, narrowed) && !hasClose(out, narrowed.start)) out.push(narrowed);
  }
  return dedupe(out).sort((a, b) => a.start - b.start);
}

/** 去掉被更大疑似区间含住的重复记录 / drop suspects contained in a wider one */
function dedupe(list) {
  return list.filter((item) => !list.some((other) => other !== item
    && other.start <= item.start && other.end >= item.end
    && (other.end - other.start) > (item.end - item.start)));
}

/** 该位置是否已有疑似记录 / is a suspect already recorded near this offset */
function hasClose(list, index) {
  return list.some((s) => index >= s.start && index <= s.end);
}

const PLACEHOLDER = { id: 'ID', phone: 'PHONE', card: 'CARD', email: 'EMAIL', case: 'CASE' };

module.exports = { detect, findSuspects, idChecksumOk, luhnOk, PLACEHOLDER };
