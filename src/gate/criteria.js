'use strict';

/**
 * 判据装载：只读 `$S1A_CRITERIA_DIR/*.json`，每文件一条判据。
 * Load criteria read-only from `$S1A_CRITERIA_DIR/*.json`, one criterion per file.
 * 判据正文不改写、不落库 —— 本条仓只读，正本在别处。
 * Criteria are never rewritten or copied into the database; this repo only reads them.
 */

const fs = require('node:fs');
const path = require('node:path');

// score 也在这里放行：十档读表没有它的口径，但那要在读表处报明确原因，
// 不能在装载处用「只准 noul / choice」把它含混挡掉。
// score is admitted here too: the band table has no reading for it, and that must be
// reported where the table lives, not blurred into a load-time primitive whitelist.
const PRIMITIVES = new Set(['noul', 'choice', 'score']);
// 候选名要当 dist 的键：原型链上的名字（`__proto__` / `prototype` / `constructor`）
// 写不进自有属性，落键即丢值，装载处直接拒。
// Candidate names become dist keys; prototype-chain names cannot land as own keys.
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
// primitive 不在这张表里：缺字段与拼写错要落到同一句「点名合法值」的判词上。
// primitive is not listed here: a missing field and a typo must share one wording.
const REQUIRED = ['criterion_id', 'criterion_version', 'question', 'match', 'threshold_ref'];

/** 判据目录（必须是显式配置，缺省即报错）/ criteria dir; must be set explicitly */
function criteriaDir(env = process.env) {
  const dir = (env.S1A_CRITERIA_DIR || '').trim();
  if (dir === '') throw new Error('S1A_CRITERIA_DIR not set');
  return path.resolve(dir);
}

/** 单条判据校验并归一 / validate and normalize one criterion */
function normalize(raw, file) {
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: not an object`);
  for (const key of REQUIRED) {
    if (raw[key] === undefined || raw[key] === null || raw[key] === '') {
      throw new Error(`${file}: missing ${key}`);
    }
  }
  if (!PRIMITIVES.has(raw.primitive)) {
    throw new Error(`${file}: primitive must be noul, choice or score, got ${raw.primitive}`);
  }
  if (String(raw.criterion_id).startsWith('sys.')) {
    throw new Error(`${file}: reserved prefix sys. for criterion_id`);
  }
  if (!Array.isArray(raw.match) || raw.match.length === 0) {
    throw new Error(`${file}: match must be a non-empty array`);
  }
  const declared = Array.isArray(raw.candidates) && raw.candidates.length > 0
    ? raw.candidates.map(String)
    : null;
  // 候选名重复会在落键时静默覆盖（`a` 写两次只剩后一个，和也跟着塌）：装载即拒。
  // Duplicate names would silently overwrite on keying, so they are refused at load time.
  const reserved = declared && declared.find((cand) => RESERVED.has(cand));
  if (reserved) throw new Error(`candidates 含保留字：${file} got "${reserved}"`);
  const dup = declared && declared.find((cand, i) => declared.indexOf(cand) !== i);
  if (dup) throw new Error(`candidates 不得重复：${file} got "${dup}" 两次`);
  // choice 的 top1 就是「候选里的最大概率」：没有候选集就没有分母，只有一个也不是分布。
  // A choice top1 is the max over its candidates: no candidate set means no denominator,
  // and a single candidate is not a distribution either.
  if (raw.primitive === 'choice' && declared === null) {
    throw new Error(`choice 判据必须显式声明 candidates：${file}（未声明时 top1 无候选集，不可判）`);
  }
  if (raw.primitive === 'choice' && declared.length < 2) {
    throw new Error(`choice 判据的 candidates 至少 2 个：${file} got ${declared.length}`);
  }
  return {
    criterionId: String(raw.criterion_id),
    criterionVersion: String(raw.criterion_version),
    primitive: raw.primitive,
    question: String(raw.question),
    match: raw.match.map(String),
    // `candidates` 是 dist 的落点顺序（wire 契约字段，可选）。只透传**显式声明**的：
    // `match` 是切分用的触发词，noul 判据往往只有 1 个，拿它当候选表会误判「候选数不对」。
    // `candidates` is the wire contract's dist order (optional) and is passed through only
    // when declared: `match` holds split keywords, and a noul criterion often has just one,
    // so defaulting candidates to match would fake a wrong candidate count.
    candidates: declared || undefined,
    thresholdRef: String(raw.threshold_ref),
  };
}

/**
 * 读目录下全部判据，按文件名排序（顺序即命中优先级）。
 * 仍 fail-closed：坏一件整目录不生效；但逐件试、把坏件一次报全，
 * 不让读者修好第一条再撞第二条（也不做「跳过坏件」那种 fail-open）。
 * Still fail-closed — one bad file voids the directory — but every bad file is collected
 * and reported at once, instead of stopping at the first one.
 */
function loadCriteria(env = process.env) {
  const dir = criteriaDir(env);
  if (!fs.existsSync(dir)) throw new Error(`criteria dir not found: ${dir}`);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  const good = [];
  const bad = [];
  for (const name of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      good.push(normalize(raw, name));
    } catch (err) {
      // 判词里常带文件名（前缀或句中），汇总层已点名，这里去掉免得重名两遍。
      // The file name is already printed by the aggregation, so drop it from the reason.
      const reason = String(err.message).split(name).join('')
        .replace(/：\s+/g, '：').replace(/：（/g, '（').trim();
      bad.push(`${name}（${reason}）`);
    }
  }
  if (bad.length > 0) {
    throw new Error(`判据装载失败，${bad.length} 件不合格：${bad.join(' · ')}`);
  }
  return good;
}

module.exports = { criteriaDir, loadCriteria, PRIMITIVES };
