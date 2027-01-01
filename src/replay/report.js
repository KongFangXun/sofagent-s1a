'use strict';

/**
 * 复算报表：单条四元组、整库一致率与不可复算计数。
 * Replay reporting: one row's four-tuple, the whole-ledger rate and the not-replayable count.
 * 不可复算的条目从分母扣除并单列，不静默算成通过。
 * Not-replayable rows leave the denominator and are reported on their own line.
 */

const { reevaluate } = require('./reeval');

/**
 * 一条判定的复算：返回输出行与判红状态（replayable / consistent）。
 * One judgment's replay: output lines plus the verdict flags a dispatcher gates on.
 */
function oneVerdict(db, id, env = process.env) {
  const row = db.prepare('SELECT * FROM judgments WHERE id = ?').get(id);
  if (!row) throw new Error(`judgment not found: ${id}`);
  // 单行复算抛错按不可复算报（与 `all` 同口径），不把坏行裸抛成崩溃。
  // A throwing single row reads as not-replayable, the same as in `all`.
  let result;
  try {
    result = reevaluate(db, row, env);
  } catch (err) {
    result = { replayable: false, consistent: false, diverged: null, expected: null, reason: err.message };
  }
  const lines = [`judgment ${id} criterion=${row.criterion_id}:${row.criterion_version}`];
  // `recorded` 段用库内原值（`row.action` / `row.verdict`），不可复算的是复算侧不是记录侧——
  // 此前硬编码 `action=- verdict=-`，记录明明是 local/pass 也被打成 `-`，读数与库不符。
  // `recorded` prints the row's own values: the record exists even when the replay does not.
  const shown = (value) => (value === null || value === undefined ? '-' : value);
  if (!result.replayable) {
    lines.push(`recorded action=${shown(row.action)} verdict=${shown(row.verdict)} top1=- band=-`);
    lines.push(`replay: not-replayable${result.reason ? ` (${result.reason})` : ''}`);
    return { lines, replayable: false, consistent: false };
  }
  lines.push(`recorded action=${row.action} verdict=${row.verdict}`
    + ` top1=${result.expected ? result.expected.top1.toFixed(4) : '-'}`
    + ` band=${result.expected ? result.expected.band : '-'}`);
  lines.push(result.consistent ? 'replay: consistent' : `replay: diverged: ${result.diverged}`);
  return { lines, replayable: true, consistent: result.consistent };
}

/** 一条判定的复算行（仅输出行，兼容既有调用方）/ one judgment's replay lines only */
function one(db, id, env = process.env) {
  return oneVerdict(db, id, env).lines;
}

/**
 * 全库复算，返回计数与输出行。`env` 决定按哪份判据目录解析 `threshold_ref`。
 * 有不可复算行时 `rate` 输出 `not-measured`：一致率只覆盖缩小的分母，
 * 拿它当全库读数就是用一个子集的 100 顶替整库。
 * Replay the whole ledger; `env` decides which criteria directory resolves `threshold_ref`.
 * With any un-replayable row the printed rate is `not-measured`: a 100 over the shrunken
 * denominator is the reading of a subset, not of the ledger.
 */
function all(db, env = process.env) {
  // H8'：读出路（provider='memory'）行不进 replay 分母；NULL provider 是种子老行，仍须留在分母。
  // 过滤必须 NULL 安全：`provider != 'memory'` 会把 NULL 行整体剔出（NULL 比较为 NULL ⇒ 假），
  // 老行被静默抹掉。不选短路：短路会把「不复算」伪报成「一致」。
  const rows = db.prepare(
    "SELECT * FROM judgments WHERE provider IS NULL OR provider != 'memory' ORDER BY id",
  ).all();
  let consistent = 0;
  let replayable = 0;
  let notReplayable = 0;
  const diverged = {};
  for (const row of rows) {
    // 单行复算抛错归该行 not-replayable，不让一行坏数据把整库 replay 变成裸栈、连 `total=` 汇总都打不出。
    // A throwing row is not-replayable on its own; one bad row never crashes the whole-ledger summary.
    let result;
    try {
      result = reevaluate(db, row, env);
    } catch (err) {
      result = { replayable: false, consistent: false, diverged: null, expected: null, reason: err.message };
    }
    if (!result.replayable) {
      notReplayable += 1;
      continue;
    }
    replayable += 1;
    if (result.consistent) consistent += 1;
    else diverged[result.diverged] = (diverged[result.diverged] || 0) + 1;
  }
  const rate = replayable === 0 ? 0 : (consistent / replayable) * 100;
  const rateText = notReplayable > 0 || replayable === 0 ? 'not-measured' : rate.toFixed(2);
  const dims = Object.keys(diverged).sort().map((k) => `${k}=${diverged[k]}`).join(' ');
  return {
    total: rows.length,
    replayable,
    consistent,
    notReplayable,
    rate,
    rateText,
    lines: [
      `replay: total=${rows.length} replayable=${replayable} consistent=${consistent}`
      + ` not-replayable=${notReplayable}`,
      `rate=${rateText}`,
      dims === '' ? 'diverged: none' : `diverged: ${dims}`,
    ],
  };
}

module.exports = { one, oneVerdict, all };
