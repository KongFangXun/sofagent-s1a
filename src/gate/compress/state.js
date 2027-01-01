'use strict';

/**
 * 四态定值与整体装配。A 相关 / B 压后够判，双判定组合出 keep / digest / ref；
 * `drop` 只来自白名单。A/B 任一 not-measured ⇒ keep（判不了不等于可以丢）。
 * Four-state decision plus assembly. drop comes from the whitelist only, and any
 * not-measured judgment falls back to keep.
 */

const { truncate, sha256 } = require('./digest');
const { length } = require('./units');

/** 单元定态 / decide one unit's state */
function decideUnit(options) {
  const { whiteReason, noulA, noulB, params } = options;
  if (whiteReason) return { state: 'drop', reason: whiteReason };
  if (noulA === null || noulB === null) return { state: 'keep', reason: null, notMeasured: true };
  if (noulA >= params.tauA) {
    return { state: noulB >= params.tauB ? 'digest' : 'keep', reason: null };
  }
  return { state: 'ref', reason: null };
}

/**
 * 装配压缩后上下文：keep 留原文、ref 留内容寻址指针、drop 略去，
 * 全部 digest 单元拼起来截到 N 字。
 * Assemble the compressed context; digest units are joined and truncated to N.
 */
function assemble(units, decisions, N) {
  let lenBefore = 0;
  let kept = 0;
  let refs = 0;
  let droppedReason = null;
  const digestParts = [];
  const out = [];
  for (const unit of units) {
    lenBefore += length(unit.text);
    const decided = decisions[unit.index];
    if (decided.state === 'drop') {
      if (droppedReason === null) droppedReason = decided.reason;
      continue;
    }
    if (decided.state === 'keep') {
      out.push(unit.text);
      kept += 1;
      continue;
    }
    if (decided.state === 'ref') {
      out.push(`ref:${sha256(unit.text).slice(0, 12)}`);
      refs += 1;
      continue;
    }
    digestParts.push(unit.text);
  }
  if (digestParts.length > 0) out.push(truncate(digestParts.join('\n'), N));
  const text = out.join('\n');
  const state = digestParts.length > 0 ? 'digest' : (kept > 0 ? 'keep' : (refs > 0 ? 'ref' : 'drop'));
  return {
    state,
    lenBefore,
    lenAfter: length(text),
    text,
    digestSha: state === 'digest' ? sha256(text) : null,
    droppedReason,
  };
}

module.exports = { decideUnit, assemble };
