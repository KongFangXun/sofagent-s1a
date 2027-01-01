'use strict';

/**
 * 两档横评：同题集跑两档，出 n / ece / agreement 并落 `provider_bench`。
 * Two-tier bench: run the same item set through both tiers, then store n, ECE and
 * agreement. 只落读数，不派生阈值（≥300 门槛未到，口径见 `src/gate/bands.js` `readThreshold`）。
 * Readings only; no threshold derivation here because the 300-sample floor is unmet.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const decider = require('./decider');
const deciders = require('./deciders');
const { compute } = require('../calib/ece');

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 读题集 JSONL / read the item set */
function loadItems(file, limit) {
  if (!file) throw new Error('bench needs questions: set S1A_BENCH_QUESTIONS');
  const items = fs.readFileSync(file, 'utf8').split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
  return limit ? items.slice(0, limit) : items;
}

/** top-1 标签：noul 取 0.5 分界，choice 取最大者 / top-1 label */
function top1Label(primitive, dist) {
  if (primitive === 'noul') return Number(dist.noul) >= 0.5 ? 'yes' : 'no';
  const entries = Object.entries(dist.choice || {});
  return entries.sort((a, b) => b[1] - a[1])[0][0];
}

/** 最高概率 / top probability */
function confOf(primitive, dist) {
  if (primitive === 'noul') return Math.max(Number(dist.noul), 1 - Number(dist.noul));
  return Math.max(...Object.values(dist.choice || {}));
}

/** 用某一档跑完题集 / run the whole set through one tier */
function runTier(name, items, env) {
  return items.map((item) => {
    // 候选集从题集的 `candidates` 显式带过来：`deciders/dist` 只认显式声明，
    // 早先把它塞进 `match` 会让 choice 题永远拿不到候选（dist 落键丢失 ⇒ 整轮 rc=2）。
    // Candidates come from the item's own `candidates`; `deciders/dist` only reads an
    // explicit list, and routing them through `match` left every choice item keyless.
    const criterion = {
      criterionId: item.criterion_id || 'bench', criterionVersion: '1',
      primitive: item.primitive || 'noul', question: item.question,
      match: [], thresholdRef: '',
      ...(Array.isArray(item.candidates) ? { candidates: item.candidates } : {}),
    };
    const result = name === 'stub'
      ? decider.decide(criterion, { ...env, S1A_GATE_PROVIDER: 'stub' })
      : deciders.decide(criterion, env, { provider: name });
    const label = top1Label(criterion.primitive, result.dist);
    return {
      label,
      conf: confOf(criterion.primitive, result.dist),
      // 无真值（`label` 缺）的题没有「对错」可言：不进 ECE 分母，另计 `labelMissing`。
      // An item without a ground-truth label has no correctness; it leaves the ECE denominator.
      labeled: item.label !== undefined && item.label !== null && item.label !== '',
      correct: item.label ? label === item.label : false,
      weightsSha: result.weightsSha,
    };
  });
}

/** 一档读数：ECE 只算有真值的题；无真值题单列 / one tier's reading over labeled items only */
function tierReading(rows, baselineRows, items) {
  const labeled = rows.filter((row) => row.labeled);
  const baseLabeled = baselineRows.filter((row) => row.labeled);
  const labelMissing = rows.length - labeled.length;
  const { ece, bands } = compute(labeled.map((row) => ({ conf: row.conf, correct: row.correct })));
  // 一致率只在两档都有真值的题上比（位置对齐：有真值的题两档同时有）。
  // Agreement compares the labeled items only, which line up positionally for both tiers.
  const same = labeled.filter((row, i) => row.label === baseLabeled[i].label).length;
  const agreement = labeled.length === 0 ? null : (same / labeled.length) * 100;
  // choice 题数单列：卷里有 choice 题却没跑成（早先 rc=2）时，这一格会跟着变，读数看得见。
  // The choice count rides along so a set that carries choice items proves it ran them.
  const choice = items.filter((item) => (item.primitive || 'noul') === 'choice').length;
  return { ece, bands, agreement, labelMissing, choice, n: labeled.length };
}

/** 跑一轮横评，返回输出行 / run one bench round */
function run(db, options) {
  const items = loadItems(options.questions, options.n);
  if (items.length === 0) throw new Error('bench needs at least one item');
  const first = runTier(options.providers[0], items, options.env);
  if (!first.some((row) => row.labeled)) {
    // 全卷无真值：一致率与 ECE 都是空分母，报 not-measured 而不是 100 / 0.0000。
    // No labeled item at all: an empty denominator is not-measured, never a fake 100.
    return [`bench: not-measured (label-missing=${first.length})`];
  }
  const lines = [];
  for (const name of options.providers) {
    const rows = name === options.providers[0] ? first : runTier(name, items, options.env);
    const reading = tierReading(rows, first, items);
    const measured = reading.n === 0 ? null : reading;
    db.prepare(
      `INSERT INTO provider_bench (bench_id, provider, n, ece, agreement, bands, weights_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sha256(`${name}|${Date.now()}|${items.length}`).slice(0, 16), name, reading.n,
      measured ? reading.ece : null, measured ? reading.agreement : null,
      JSON.stringify(reading.bands), rows[0].weightsSha, new Date().toISOString(),
    );
    const eceText = measured ? measured.ece.toFixed(4) : 'not-measured';
    const agrText = measured ? measured.agreement.toFixed(2) : 'not-measured';
    lines.push(`${name}|${reading.n}|${eceText}|${agrText}|choice=${reading.choice}`
      + (reading.labelMissing ? `|label-missing=${reading.labelMissing}` : ''));
  }
  return lines;
}

module.exports = { run, loadItems, top1Label, confOf };
