'use strict';

/**
 * `doctor --release`：四项读数 + `release-ready` 判定。
 * Four release readings plus a release-ready verdict.
 * 机器只报读数：未测到的行写 `not-measured: <实测原因>`，禁拿 100 顶替。
 * The machine only reports; an unmeasured row says so with its measured reason,
 * and is never replaced by a green 100.
 * 发布门分两层：**单仓门 = 两项本仓可测**（replay 一致率 · 导出可还原率）；
 * 二跳拦截率 / 判据变更翻转率两项**跨仓，报读数不计入单仓门**，五仓同天打 tag 时由
 * BOARD 另列记。跨仓项在本仓物理上测不到，有样本也只报 `not-measured`。
 * Two tiers: the single-repo gate covers the two locally measurable rows only;
 * the two cross-repo rows are reported but never counted, and BOARD lists them
 * separately when all five repos tag on the same day.
 * 退出码 fail-closed：本仓两项全 measured、分母 > 0 且逐项一致才 rc=0；未就绪 rc=2
 * （业务 / 判定未过，非用法形态错；rc=1 只留给 CLI 守卫层的用法错）。
 * Exit code is fail-closed: rc=0 only when both local rows are measured, their
 * denominators are non-zero and every reading agrees; otherwise rc=2 (a business
 * verdict failure, not a usage-shape error; rc=1 stays reserved for CLI guard errors).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const bundle = require('../export/bundle');
const restore = require('../export/restore');
const report = require('../replay/report');
const { MIGRATIONS, SCHEMA_VERSION, registerWriterPermit } = require('../migrate');

/** 跨仓项：本仓物理上测不到，只报读数不计入 verdict / cross-repo rows, never in the verdict */
const CROSS_REPO = new Set(['二跳拦截率', '判据变更翻转率']);

/** 读数所属层 / which tier a reading belongs to */
function tierOf(name) {
  return CROSS_REPO.has(name) ? 'cross-repo' : 'local';
}

/** 建一个空的当前版库（用于还原实测）/ build an empty db at the current version */
function freshDb() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-release-'));
  // 还原要写 task_event：裸连接没有 s1a_writer_permit()，写出口闸会拒。
  // Restore writes events, so the raw handle needs the writer permit registered.
  const db = registerWriterPermit(new Database(path.join(home, 's1a.db')));
  db.pragma('foreign_keys = ON');
  for (const step of MIGRATIONS) db.exec(fs.readFileSync(step.file, 'utf8'));
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  return { db, home };
}

/**
 * 导出 → 空机还原 → 在还原库上跑 replay --all 取 rate。
 * Export, restore into an empty machine, then replay the restored ledger and take
 * its rate — the export is only worth what the restored copy can still recompute.
 */
function restoreRate(db, env) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-bundle-'));
  const { db: target, home } = freshDb();
  try {
    bundle.run({ db, env, outDir, tenant: null });
    // 本轮还原的是本进程刚在本机打出的包（非外部导入件）：显式带上未签名豁免，
    // 其余包内自洽校验（对账 / 归属过滤）照旧保留。
    // This round-trip restores a bundle this same process just built locally (not an incoming
    // package): carry the unsigned waiver explicitly; the self-consistency checks still stand.
    restore.run({ db: target, from: outDir, env: { ...env, S1A_EXPORT_ALLOW_UNSIGNED: '1' } });
    const replay = report.all(target, env);
    let same = 0;
    for (const spec of bundle.TABLES) {
      const source = db.prepare(`SELECT count(*) AS n FROM ${spec.name}`).get().n;
      const restored = target.prepare(`SELECT count(*) AS n FROM ${spec.name}`).get().n;
      if (source === restored) same += 1;
    }
    return {
      rate: replay.rate,
      rateText: replay.rateText,
      total: replay.total,
      replayable: replay.replayable,
      consistent: replay.consistent,
      notReplayable: replay.notReplayable,
      same,
      tables: bundle.TABLES.length,
    };
  } finally {
    target.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** 导出可还原率：无样本 / 丢行 ⇒ not-measured，绝不报 100 / export reading */
function exportReading(db, env) {
  let measured;
  try {
    measured = restoreRate(db, env);
  } catch (err) {
    return { value: `error: 还原实测失败（${err.message}）`, facts: null };
  }
  if (measured.total === 0) {
    return { value: 'not-measured: 无样本（还原后 judgments 0 条）', facts: measured };
  }
  // 还原库上还有算不动的一行 ⇒ 一致率只覆盖缩小后的分母，报读数就是拿子集顶整库。
  // One un-replayable row in the restored copy shrinks the denominator, so the reading
  // would be a subset's, not the ledger's.
  if (measured.notReplayable > 0) {
    return {
      value: `not-measured: 还原后 ${measured.notReplayable} 条不可复算（一致率只按 ${measured.replayable} 条算）`,
      facts: measured,
    };
  }
  if (measured.same !== measured.tables) {
    return {
      value: `not-measured: 还原丢行（${measured.same}/${measured.tables} 表行数一致）`,
      facts: measured,
    };
  }
  return { value: measured.rate.toFixed(2), facts: measured };
}

/** 二跳拦截率：样本有无由 tasks.hops 实测决定，原因不是字面量 / two-hop reading */
function twohopReading(db) {
  const hits = db.prepare('SELECT count(*) AS n FROM tasks WHERE hops >= 1').get().n;
  if (hits === 0) return 'not-measured: 无二跳样本（tasks.hops≥1 计 0）';
  return `not-measured: 有二跳样本 ${hits} 条，本仓无拦截率载体（二跳拦截率口径未立）`;
}

/** 判据变更翻转率：跨版本判定有无由表实测决定 / criterion-flip reading */
function flipReading(db) {
  const flips = db.prepare(
    `SELECT count(*) AS n FROM judgments j
       JOIN criteria_state c ON c.criterion_id = j.criterion_id
      WHERE c.version <> j.criterion_version`,
  ).get().n;
  if (flips === 0) return 'not-measured: 无跨版本判定（判据变更样本 0）';
  return `not-measured: 有跨版本判定 ${flips} 条，尺子住兄弟仓 sofagent-s1m`;
}

/**
 * 一致率读数：一条不可复算就报 not-measured，不拿「按缩小的分母算出的 100.00」顶替。
 * 同一份账本里还有算不动的一行时，100.00 只是可复算那部分的读数，不是全库的。
 * A single un-replayable row makes the reading not-measured: a 100.00 over the shrunken
 * denominator is the reading of a subset, not of the ledger.
 */
function replayReading(replay) {
  if (replay.total === 0) return 'not-measured: 无样本（judgments 0 条）';
  if (replay.notReplayable > 0) {
    return `not-measured: ${replay.notReplayable} 条不可复算（一致率只按 ${replay.replayable} 条可复算的算）`;
  }
  return replay.rateText;
}

/** 四项读数（带 tier）与原始计数 / the four readings plus tier and raw counts */
function measure(db, env = process.env) {
  const replay = report.all(db, env);
  const exported = exportReading(db, env);
  const items = [
    { name: 'replay 一致率', value: replayReading(replay) },
    { name: '二跳拦截率', value: twohopReading(db) },
    { name: '判据变更翻转率', value: flipReading(db) },
    { name: '导出可还原率', value: exported.value },
  ].map((item) => ({ ...item, tier: tierOf(item.name) }));
  return { items, replay, exported: exported.facts };
}

/** 兼容导出：只要四行 / compatibility export: just the four rows */
function readings(db, env = process.env) {
  return measure(db, env).items;
}

/** 一行是否已测到 / is a row measured */
function isMeasured(item) {
  return !item.value.startsWith('not-measured:') && !item.value.startsWith('error:');
}

/** rc=0 的必要条件，缺一即 2（业务未就绪）/ the necessary conditions for rc=0; miss any and it is rc=2 */
function decide(measured) {
  const { items, replay, exported } = measured;
  // 跨仓项不计入 verdict：只看本仓两项。
  // Cross-repo rows never enter the verdict: only the two local rows count.
  const local = items.filter((item) => item.tier === 'local');
  const localOk = local.length === 2 && local.every(isMeasured);
  const replayOk = replay.total > 0 && replay.replayable > 0
    && replay.notReplayable === 0 && replay.rate >= 100;
  const exportOk = exported !== null && exported.total > 0
    && exported.same === exported.tables && exported.notReplayable === 0 && exported.rate >= 100;
  return { ok: items.length === 4 && localOk && replayOk && exportOk };
}

/** 末行分层计数：本仓门 N/2 · 跨仓 not-measured M/2 / the tiered tail of the verdict line */
function tierTail(items) {
  const local = items.filter((item) => item.tier === 'local');
  const cross = items.filter((item) => item.tier === 'cross-repo');
  const localDone = local.filter(isMeasured).length;
  const crossMissing = cross.filter((item) => !isMeasured(item)).length;
  return `（本仓门 ${localDone}/${local.length} · 跨仓 not-measured ${crossMissing}/${cross.length}）`;
}

/**
 * 入口：返回输出行与退出码 / entry point。
 * 判据目录来自 `opts.env`（缺省 `process.env`）：程序化调用因此与 CLI 同口径，
 * 读数不再随「谁调我」而变 —— 复核者能拿同一份判据目录复算出同一批数。
 * The criteria dir comes from `opts.env` (defaults to `process.env`), so a programmatic
 * caller reads exactly what the CLI reads.
 */
function run(db, opts = {}) {
  const env = opts.env ?? process.env;
  const measured = measure(db, env);
  const lines = measured.items.map((item, index) => `${index + 1}. ${item.name}: ${item.value}`
    + (item.tier === 'cross-repo' ? ' · 跨仓，不计入单仓门' : ''));
  const verdict = decide(measured);
  lines.push(`release-ready: ${verdict.ok ? 'yes' : 'no'}${tierTail(measured.items)}`);
  return { lines, code: verdict.ok ? 0 : 2 };
}

module.exports = { run, readings, measure, restoreRate, CROSS_REPO };
