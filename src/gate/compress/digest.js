'use strict';

/**
 * 确定性摘要：按码点保留前 N 个字符（不切代理对），再接 sha256。
 * Deterministic digest: keep the first N code points (never split a surrogate pair),
 * then hash. 同一原文同一 N 必然同一 hash；这里不做任何自由摘要。
 * Same text and same N always yield the same hash; no free-form summarisation here.
 */

const crypto = require('node:crypto');

/** 按码点截断 / truncate by code points */
function truncate(text, n) {
  return [...String(text)].slice(0, Math.max(0, n)).join('');
}

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

module.exports = { truncate, sha256 };
