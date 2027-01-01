'use strict';

/**
 * 复算：按记录里的分布与阈值行重算 `top1 → band → action → verdict`。
 * Recompute the decision from the recorded distribution and threshold row.
 * 不调判定件、不跑执行档：复算靠规则与哈希，重跑模型就不再可复算。
 * The decider and the executor are never called here.
 */

/**
 * top-1：`noul` 取 max(p, 1−p)；`choice` 取候选最大值。
 * 任一读数非有限数（`"oops"` → NaN）即 null：此前 NaN 一路传到 `bandOf` 得 `band_NaN`，
 * 再从 `actionAt` 裸抛 `threshold table missing band_NaN`，把一行坏数据变成整库 replay 崩溃。
 * 超出 [0,1] 的有限数同样 null：1.5 会算成 band_9 假绿，-1 会得 band_-10 再裸抛，都不该被复算成一致。
 * Top-1 probability; any non-finite or out-of-[0,1] reading is null, never a fake-green band or a crash.
 */
function top1Of(dist) {
  if (dist && typeof dist.noul === 'number') {
    const top = Math.max(dist.noul, 1 - dist.noul);
    return Number.isFinite(top) && top >= 0 && top <= 1 ? top : null;
  }
  const values = Object.values((dist && dist.choice) || {}).map(Number);
  if (values.length === 0) return null;
  const top = Math.max(...values);
  return Number.isFinite(top) && top >= 0 && top <= 1 ? top : null;
}

/** 十档定位，clamp 0–9 / band index */
function bandOf(top1) {
  return Math.min(9, Math.floor(top1 * 10));
}

/** 档位对应动作 / action of that band */
function actionAt(band, valueJson) {
  const table = JSON.parse(valueJson);
  const action = table[`band_${band}`];
  if (!action) throw new Error(`threshold table missing band_${band}`);
  return action;
}

/** 动作 → verdict：只有 ask 弃权 / action to verdict */
function verdictOf(action) {
  return action === 'ask' ? 'abstain' : 'pass';
}

const fs = require('node:fs');
const path = require('node:path');
const { loadCriteria } = require('../gate/criteria');

// 判据目录只读一次盘的缓存键要带目录签名，不能只有目录名：
// 同一进程里目录被改坏或修好，键不变就会把旧读数一直发下去（先好后坏是假绿、先坏后好是假红）。
// The cache key carries a dir signature, not just the path: otherwise a dir repaired or
// broken inside one process keeps serving the snapshot taken first.
const CRITERIA_CACHE = new Map();

/**
 * 目录签名：目录 mtime + 每件 `*.json` 的名字/大小/mtime。
 * 只取目录 mtime 抓不到「档内改写」（改内容不动目录 mtime），所以要连带逐件签。
 * 读签名只 stat、不解析正文；签名不变才复用已装载的判据表。
 * The signature covers the dir mtime plus each `*.json`'s name/size/mtime: an in-place
 * rewrite changes a file's mtime, not the dir's, so the dir alone would miss it.
 */
function dirSignature(dir) {
  try {
    const stat = fs.statSync(dir);
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
    const entries = files.map((name) => {
      const fileStat = fs.statSync(path.join(dir, name));
      return `${name}:${fileStat.mtimeMs}:${fileStat.size}`;
    });
    return `${stat.mtimeMs}|${entries.join('|')}`;
  } catch {
    return null;
  }
}

/**
 * 判据目录状态：目录缺失 / 装载失败各给一个原因（该行记 not-replayable，不猜拼名），
 * 可用时给已装载的判据表。同一目录只读一次盘。
 * The criteria state: a missing or unreadable dir yields the reason a row is not-replayable;
 * otherwise the loaded criteria list.
 */
function criteriaState(env) {
  const dir = String((env && env.S1A_CRITERIA_DIR) || '').trim();
  if (dir === '') return { reason: 'criteria-dir-missing' };
  const signature = dirSignature(dir);
  const cached = CRITERIA_CACHE.get(dir);
  if (cached && cached.signature === signature) return cached.state;
  let state;
  if (signature === null) {
    state = { reason: 'criteria-dir-unreadable' };
  } else {
    try {
      state = { list: loadCriteria(env) };
    } catch {
      state = { reason: 'criteria-dir-unreadable' };
    }
  }
  CRITERIA_CACHE.set(dir, { signature, state });
  return state;
}

/**
 * 该判定引用的阈值行 id：优先用判据定义里的 `threshold_ref`（与运行时读表同口径）。
 * 判据目录缺失 / 读不动 ⇒ 返回 `{ reason }`，该行记 `not-replayable`：
 * 阈值 id 只能从判据声明里得知，猜一个拼名会让读数随进程环境变。
 * 目录里没有这一版（老库的历史版本）才回落旧拼名 `<cid>.v<ver>.bootstrap`。
 * The declared `threshold_ref` wins. A missing or unreadable criteria dir is unmeasurable —
 * never silently guessed — and only an absent *version* falls back to the legacy name.
 */
function declaredRef(row, env) {
  const state = criteriaState(env);
  if (state.reason) return { reason: state.reason };
  const found = state.list.find((criterion) => criterion.criterionId === row.criterion_id
    && criterion.criterionVersion === row.criterion_version);
  return { ref: found ? found.thresholdRef : `${row.criterion_id}.v${row.criterion_version}.bootstrap` };
}

/** 阈值行 id；判据目录不可用 ⇒ null（调用方据此记 not-replayable）/ row id or null */
function thresholdId(row, env) {
  return declaredRef(row, env).ref || null;
}

/**
 * 按 id 取该判定当时可用的阈值行：必须已复核，且复核时间不晚于判定时刻。
 * 事后回填一行 reviewed_at 晚于判定的阈值，不能让已经判过的分歧变回一致。
 * The row must be reviewed, and reviewed no later than the judgment itself; a row
 * backfilled after the fact can never whiten a judgment that already diverged.
 * 时间比较先归一成 `%Y-%m-%dT%H:%M:%fZ`，避免 `.000Z` 与 `Z` 两种写法的字典序误差。
 * Timestamps are normalised first so `.000Z` and `Z` compare correctly.
 */
function rowById(db, row, id) {
  return db.prepare(
    `SELECT value, version FROM thresholds
      WHERE id = ? AND version = ? AND reviewed_at IS NOT NULL
        AND strftime('%Y-%m-%dT%H:%M:%fZ', reviewed_at)
            <= strftime('%Y-%m-%dT%H:%M:%fZ', ?)`,
  ).get(id, row.threshold_table_version, row.ts);
}

/** 取该判定当时可用的阈值行；判据目录不可用时无从取 ⇒ undefined / threshold or undefined */
function thresholdFor(db, row, env) {
  const id = thresholdId(row, env);
  return id === null ? undefined : rowById(db, row, id);
}

/**
 * 复算一条。返回 `{ replayable, consistent, diverged, expected }`。
 * Replay one row; `not-replayable` is reported separately, never counted as a pass.
 */
function reevaluate(db, row, env = process.env) {
  let dist = null;
  try {
    dist = row.probability ? JSON.parse(row.probability) : null;
  } catch {
    dist = null;
  }
  const top1 = dist ? top1Of(dist) : null;
  if (top1 === null) {
    // 无分布与分布里有非有限数分开报：前者是没记，后者是记坏了，读数要能分清。
    // A missing distribution and a non-finite one are different readings.
    return {
      replayable: false, consistent: false, diverged: null, expected: null,
      reason: dist ? 'probability-not-finite' : 'no-probability',
    };
  }
  const band = bandOf(top1);
  const declared = declaredRef(row, env);
  if (declared.reason) {
    // 判据目录不在 = 阈值 id 无从得知：量不到，不是算错。
    // No criteria dir means the threshold id is unknowable: unmeasurable, not a divergence.
    return { replayable: false, consistent: false, diverged: null, expected: null, reason: declared.reason };
  }
  const threshold = rowById(db, row, declared.ref);
  if (!threshold) {
    // 没有阈值行 = 量不到，不是算错：记 not-replayable，不再与一致率混为一谈。
    // A missing threshold row is unmeasurable, not a divergence.
    return { replayable: false, consistent: false, diverged: null, expected: null, reason: 'threshold-not-found' };
  }
  const action = actionAt(band, threshold.value);
  const verdict = verdictOf(action);
  const expected = { top1, band, action, verdict, threshold_table_version: threshold.version };
  if (row.action !== action) return { replayable: true, consistent: false, diverged: 'action', expected };
  if (row.verdict !== verdict) return { replayable: true, consistent: false, diverged: 'verdict', expected };
  return { replayable: true, consistent: true, diverged: null, expected };
}

module.exports = {
  reevaluate, top1Of, bandOf, actionAt, verdictOf, declaredRef, thresholdId, thresholdFor,
};
