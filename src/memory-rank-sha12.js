'use strict';

// lineSha12 零依赖纯模块（仅 node:crypto）：抽出供无 node_modules 的 git archive
// 裸副本也能跑 Node 侧对拍（FIX-02 G1-e）。实现与 src/memory-rank.js 逐字一致：
// trim → 去末尾 " · YYYY-MM-DD" 整段 → sha256 → 前 12 位 hex。
const crypto = require('node:crypto');

// lineSha12（冻结 spec）：trim → 去掉末尾 " · YYYY-MM-DD" 整段 → sha256 → 前 12 位 hex。
function lineSha12(line) {
  const noDate = String(line).trim().replace(/ · \d{4}-\d{2}-\d{2}$/, '');
  return crypto.createHash('sha256').update(noDate, 'utf8').digest('hex').slice(0, 12);
}

module.exports = { lineSha12 };
