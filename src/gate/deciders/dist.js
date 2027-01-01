'use strict';

/**
 * dist 校验与归一：两档共用一份口径，越界即抛（不夹到 1）。
 * Shared distribution validation for both tiers; an out-of-range value throws instead of
 * being clamped, because clamping would launder a wrong probability into a valid one.
 * 两形态同一套校验：对象形态（`{noul}` / `{choice:{…}}` / `{score:{…}}`）与数组形态
 * 都先落成「按 candidates 逐位排列的值表」，再过同一组检查——键集、和、区间一条不少。
 * Both shapes run the same checks: the object shape and the array shape are both reduced
 * to a value list ordered by `candidates` and then validated identically, so an object
 * reply can never smuggle a bad sum, a stray key or a wrong width past the gate.
 */

/** 保留名：对象键写这些会打到原型链上，落键即失效 / reserved names hit the prototype chain */
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);

/** choice / noul 的和容差：须 = 1 ± 0.02（闭区间）/ sum tolerance, closed interval */
const SUM_TOL = 0.02;
/** 浮点余量：1.02 与 0.98 的差是 0.020000000000000018，不设它会被误拒 */
const SUM_EPS = 1e-9;

/** 候选表：只认判据显式声明的 `candidates` / candidate list, explicit `candidates` only */
function candidatesOf(criterion) {
  // 只认显式声明的 `candidates`。删掉了早先的 `|| match` 兜底：`match` 是切分用的触发词，
  // 常有 1 个，拿它当候选表既会把键集比错（1 个触发词对 2 个候选），也会把 `want 0`
  // 这种空表假象带到读者眼前。候选只有一种来源，口径才只有一套。
  // Only an explicit `candidates` counts. The old `|| match` fallback is gone: `match`
  // holds split keywords (often just one), so using it as the candidate list compares key
  // sets against the wrong width and surfaces bogus `want 0` messages.
  const cands = criterion && Array.isArray(criterion.candidates) ? criterion.candidates : [];
  return cands;
}

/**
 * 类型先判：数字字符串不是数字。先报类型再报区间，否则 `"0.7"` 会被说成越界。
 * Type first: a numeric string is not a number, so say that instead of blaming the range.
 */
function checkNumber(value, index) {
  if (typeof value !== 'number') {
    throw new Error(`dist 值非数字：第 ${index + 1} 项 = ${JSON.stringify(value)}`);
  }
  if (!Number.isFinite(value)) throw new Error(`dist out of [0,1]: ${value}`);
  return value;
}

/** 概率值：有限且落在 [0,1] / one probability: finite and inside [0,1] */
function checkValue(value, index) {
  checkNumber(value, index);
  if (value < 0 || value > 1) throw new Error(`dist out of [0,1]: ${value}`);
  return value;
}

/**
 * 值表 → 对象形态。两形态的共同出口：逐项查类型与区间 → 查和 → 按 candidates 落键。
 * `score` 是排序分数，可为任意实数，只查有限性（不查和、不夹到 [0,1]）。
 * The shared exit for both shapes: per-item type and range, then the sum, then keying by
 * `candidates`. `score` is a ranking, so any finite real passes.
 */
function assemble(values, cands, primitive) {
  values.forEach((value, i) => (primitive === 'score' ? checkNumber(value, i) : checkValue(value, i)));
  // 容器用无原型的对象：`out['__proto__'] = p` 在普通 `{}` 上改的是原型不是自有属性，
  // 值会静默消失（键集 1 ≠ 2、和 0.4 仍放行）。无原型容器让每个名字都是真键。
  // A null-prototype container: on a plain `{}`, `out['__proto__'] = p` mutates the
  // prototype instead of adding an own key, so the value vanishes silently.
  // 本仓没有对 dist 直调 `.hasOwnProperty` / `toString`（`grep -rn hasOwnProperty src` ⇒ 0），
  // 故无原型容器安全；将来谁对 dist 调 `.hasOwnProperty` 会直接抛，别当它还在。
  // Nothing in this repo calls `.hasOwnProperty` on a dist, so the null prototype is safe;
  // a future direct-call would throw instead of silently answering.
  const out = Object.create(null);
  cands.forEach((cand, i) => { out[cand] = values[i]; });
  // 落键后复核：键集与和都不许因为「写进去了」就假定成立。
  // Re-check after keying: a key that failed to land must not pass on the value list.
  const keys = Object.keys(out);
  if (keys.length !== cands.length) {
    throw new Error(`dist 落键丢失：got ${keys.length} 键，want ${cands.length}（candidates: ${cands.join(',')}）`);
  }
  const sum = keys.reduce((acc, key) => acc + out[key], 0);
  if (primitive === 'score') return { score: out };
  // 闭区间：|sum − 1| ≤ 0.02 一律放行（1.02 / 0.98 是边界内的合法值），
  // 只用 epsilon 吸收浮点表示误差，不放宽契约。
  // Closed interval: |sum − 1| ≤ 0.02 passes; the epsilon only absorbs float noise.
  if (sum > 1 + SUM_TOL + SUM_EPS || sum < 1 - SUM_TOL - SUM_EPS) {
    throw new Error(`dist sum out of 1±0.02: ${sum}`);
  }
  if (primitive === 'noul') return { noul: values[0] };
  return { choice: out };
}

/**
 * 数组形态：长度先对（不等即抛），再按候选逐位交给共同出口。
 * 数组是**位置**语义：没有 `candidates` 就没有位置可言，先拒并指对方向——
 * 否则读者只会看到 `want 0`，以为是判定件坏了。
 * Array path: positions need a name list. Without declared `candidates` there is no
 * position to map to, so say exactly that instead of a `want 0` length mismatch.
 */
function fromArray(list, cands, primitive) {
  if (!cands) {
    throw new Error('判据未声明 candidates，无法按位置映射数组 dist（got '
      + `${list.length} 项）；请在判据里补 candidates，或让判定件回对象形态`);
  }
  if (list.length !== cands.length) {
    throw new Error(`dist length mismatch: got ${list.length}, want ${cands.length}`);
  }
  return assemble(list, cands, primitive);
}

/**
 * 对象形态：取回包里那一个块，键集逐字对 `candidates`（多键 / 少键 / 未知键都拒），
 * 再按候选顺序排成值表交给共同出口。`noul` 是单值，另一半由 1−p 补，和恒为 1。
 * Object path: take the one block, match its key set against `candidates` exactly, then
 * order the values and hand them to the shared exit. `noul` is single-valued — the
 * complement is implied, so its sum is 1 by construction.
 */
function fromObject(raw, cands, primitive) {
  if (!raw || typeof raw !== 'object') throw new Error('decider returned no dist');
  const blockName = ['noul', 'choice', 'score'].find((name) => name in raw) || null;
  // 块名与判据原语必须一致：choice 判据收 noul 块、noul 判据收 choice 块等互相偷换，
  // 旧版只按 `primitive || blockName` 取 kind，把错块重装成目标原语，到下游 top1Of 才炸空。
  // 原语未声明（探针/压缩位合成判据）才保留按回包块名归类的旧口径。
  // The reply block must match the criterion primitive; swapping noul/choice/score blocks
  // was re-keyed under the target primitive and only blew up as an empty dist downstream.
  // Only an undeclared primitive keeps the legacy block-name fallback.
  if (primitive && blockName && blockName !== primitive) {
    throw new Error(`dist 块名与原语不符：primitive=${primitive}，回包块=${blockName}`);
  }
  if ('noul' in raw) {
    checkValue(raw.noul, 0);
    return { noul: raw.noul };
  }
  const block = blockName ? raw[blockName] : null;
  if (!block || typeof block !== 'object') throw new Error('decider returned no dist');
  const keys = Object.keys(block);
  if (keys.length === 0) throw new Error('decider returned no dist');
  const kind = primitive || blockName;
  // 没有候选集就没有键集可对：choice 已在上面被拒，其余原语也不许拿回包自己的键当正本。
  // No candidate set means no key set to compare against; nothing is invented here.
  if (keys.length !== cands.length) {
    throw new Error(`dist length mismatch: got ${keys.length}, want ${cands.length}`);
  }
  const stray = keys.filter((key) => cands.indexOf(key) === -1);
  if (stray.length > 0) {
    // 值一律加引号：`got 甲 want 甲 ` 肉眼看不出差在尾空格 / quote every key.
    const quoted = (list) => list.map((key) => JSON.stringify(key)).join(',');
    throw new Error(`dist 键集不符：got ${quoted(keys)} want ${quoted(cands)}`);
  }
  return assemble(cands.map((cand) => block[cand]), cands, kind);
}

/**
 * 归一一份 dist：两形态同一套校验，都返回对象形态。
 * Normalise one dist: one set of checks for both shapes, always returns the object shape.
 */
function normalizeDist(raw, criterion) {
  const cands = candidatesOf(criterion);
  const primitive = criterion && criterion.primitive;
  // noul 只有一对互补值：候选不是 2 个就没有 P(yes) 可读，先拒，别把三值洗成一个数。
  // 豁免只对「候选未声明」成立：空数组 / 缺字段都算未声明（探针、压缩位的合成判据用
  // `match: []`，它们本来就没有候选表）；一旦声明了非空 candidates，就按「恰两个」硬判。
  // `noul` is a complementary pair; any other declared candidate count has no P(yes).
  // The exemption covers the undeclared case only — an empty array or a missing field
  // (synthetic probe / compression criteria); a non-empty declaration is judged hard.
  const declared = Array.isArray(criterion && criterion.candidates) && criterion.candidates.length > 0
    ? criterion.candidates
    : null;
  // choice 没有候选集就没有 top1：纵深防御（装载处已拒），两形态同一句判词。
  // A choice without candidates has no top1 — defence in depth, one wording for both shapes.
  if (primitive === 'choice' && declared === null) {
    throw new Error('choice 判据必须显式声明 candidates：'
      + `${(criterion && criterion.criterionId) || '（未标 id）'}（未声明时 top1 无候选集，不可判）`);
  }
  // 保留名（原型链上的键）一律拒：装载处已拒，这里是纵深防御。
  // Reserved names never become own keys, so they are refused before keying.
  const reserved = declared && declared.find((cand) => RESERVED.has(cand));
  if (reserved) {
    throw new Error(`candidates 含保留字：${(criterion && criterion.criterionId) || '（未标 id）'} got "${reserved}"`);
  }
  // 重复候选会在落键时静默覆盖：两形态都拒（装载处已拒，这里是纵深防御）。
  // Duplicate names would overwrite silently on keying, so both shapes refuse them.
  const dup = declared && declared.find((cand, i) => declared.indexOf(cand) !== i);
  if (dup) {
    throw new Error(`candidates 不得重复：${(criterion && criterion.criterionId) || '（未标 id）'} got "${dup}" 两次`);
  }
  if (primitive === 'choice' && declared && declared.length < 2) {
    throw new Error('choice 判据的 candidates 至少 2 个：'
      + `${(criterion && criterion.criterionId) || '（未标 id）'} got ${declared.length}`);
  }
  if (primitive === 'noul' && declared && declared.length !== 2) {
    throw new Error(`noul dist needs exactly 2 candidates: got ${declared.length}`);
  }
  // 数组按位置映射，位置只能来自**显式声明**的 candidates：`match` 是切分触发词，
  // 拿它当候选表会把「有 N 个触发词」当成「有 N 个候选」。
  // A position needs a declared candidate list; `match` keywords are not candidates.
  if (Array.isArray(raw)) return fromArray(raw, declared, primitive);
  return fromObject(raw, cands, primitive);
}

module.exports = { normalizeDist, candidatesOf, SUM_TOL, RESERVED };