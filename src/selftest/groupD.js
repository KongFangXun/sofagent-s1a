'use strict';

/**
 * D 组 · 二轮收口契约锁 D1–D5：读数与进程环境解耦、不可复算不报满分、
 * 导入同主键全列比对（含丢列）、二跳拦下与 veto 同码。
 * Group D: the second-round contract locks — readings decoupled from the process env,
 * no full marks over a shrunken denominator, full-column import comparison (incl. a
 * dropped key), and the two-hop block carrying the veto's exit code.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const f = require('./fixtures');
const report = require('../replay/report');
const release = require('../audit/release');
const bundle = require('../export/bundle');
const restore = require('../export/restore');
const { openDb, migrate } = require('../migrate');
const { transferAssignee } = require('../task-writer');

const INPUT = '问题39该谁批';

/** 一套可复算夹具：判据声明的 ref 是 `custom.ref`，与旧的拼名不同 / a replayable fixture */
function rigged() {
  const env = f.mkHome();
  f.criterion(env, { ref: 'custom.ref' });
  f.state(env, {});
  f.threshold(env, 'custom.ref', f.bandTable({ band_9: 'ask' }, 'local'));
  f.flags(env, ['gate.self_answer']);
  return env;
}

/** 空机库：新建 home + 迁移 / a fresh empty db on a new home */
function freshDb() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-d-'));
  const env = { S1A_HOME: home };
  const db = openDb(env);
  f.muted(() => migrate({ db, env }));
  return { db, home };
}

/**
 * D1 复算读数只认传入的 env：真把 `process.env` 摆成一个判据齐全的终端，再传 `env: {}`。
 * 只在「没传 env」时断言 not-measured 不够：回落 process.env 时阈值同样可能找不到，
 * 也记 not-measured，锁就跟着回落一起变绿。必须认准原因 `criteria-dir-missing`。
 * D1: the reading must come from the passed env. The process env is deliberately set to a
 * fully equipped terminal, then `env: {}` is passed; a fallback to process.env replays the
 * row to 100.00 instead of not-measured, and the reason must be `criteria-dir-missing`,
 * never `threshold-not-found` (which is what a fallback to some criteria dir would give).
 */
function d1(check) {
  const env = rigged();
  const saved = [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR];
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    const judged = f.lastJudgment(env, id).id;
    // 走 CLI 同款环境：判据目录齐备、阈值行可解析，回落到它就会算出 100.00。
    // Mimic the CLI's terminal: a complete criteria dir, so any fallback resolves and scores.
    process.env.S1A_HOME = env.S1A_HOME;
    process.env.S1A_CRITERIA_DIR = env.S1A_CRITERIA_DIR;
    // `env: {}` 而不是不传：不传会回落 process.env，读数就随跑尺子的终端而变。
    // `env: {}` rather than nothing: the default falls back to process.env, which would make
    // the reading depend on the terminal that runs the ruler.
    const bare = f.readDb(env, (db) => release.run(db, { env: {} }).lines[0]);
    const why = f.readDb(env, (db) => report.one(db, judged, {})[2]);
    const passed = f.readDb(env, (db) => release.run(db, { env }).lines[0]);
    const reading = `无 env ⇒ ${bare.replace('1. replay 一致率: ', '')} · ${why}`
      + ` · 传 env ⇒ ${passed.replace('1. replay 一致率: ', '')}`;
    const ok = bare.includes('not-measured') && passed.includes('100.00')
      && why.includes('criteria-dir-missing') && !why.includes('threshold-not-found');
    return check.finish(
      ok ? reading : `${reading} (expected not-measured / criteria-dir-missing without env)`, ok,
    );
  } finally {
    [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR] = saved;
    f.rmHome(env);
  }
}

/** D5 不可复算的行不进分母：rate 报 not-measured，不拿可复算子集的 100.00 顶替 */
function d5(check) {
  const env = rigged();
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    // 不传 env ⇒ 该行不可复算；分母若缩到 0，rate 必须如实报 not-measured。
    // Without env the row is un-replayable; the rate must say not-measured, never 100.00.
    const bareAll = f.readDb(env, (db) => report.all(db, {}));
    const reading = `not-replayable=${bareAll.notReplayable} · ${bareAll.lines[1]}`;
    const ok = bareAll.notReplayable === 1 && bareAll.lines[1] === 'rate=not-measured';
    return check.finish(ok ? reading : `${reading} (expected rate=not-measured)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** D2 有不可复算行时 rate 记 not-measured：不拿缩小分母的 100.00 顶替全库 */
function d2(check) {
  const env = rigged();
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    f.readDb(env, (db) => db.prepare(
      `INSERT INTO judgments (id, ts, tenant_id, task_id, criterion_id, criterion_version,
         primitive, probability, action, verdict, threshold_table_version)
       VALUES ('no-prob', '2026-06-02T00:00:00.000Z', ?, ?, 'lock.fix-07', '1',
         'noul', NULL, 'local', 'pass', 1)`,
    ).run(f.TENANT, id));
    const all = f.readDb(env, (db) => report.all(db, env));
    const reading = `${all.lines[0]} · ${all.lines[1]}`;
    const ok = all.total === 2 && all.replayable === 1 && all.notReplayable === 1
      && all.lines[1] === 'rate=not-measured';
    return check.finish(ok ? reading : `${reading} (expected rate=not-measured)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** 改包内一件并把 manifest 的 sha 一起改：模拟跨机分叉 / fork a bundle and re-hash it */
function forkJudgment(dir) {
  const file = path.join(dir, 'judgments.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const original = rows[0].verdict;
  rows[0].verdict = original === 'pass' ? 'abstain' : 'pass';
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const entry of manifest.files) {
    if (entry.path !== 'judgments.jsonl') continue;
    entry.sha256 = bundle.sha256(fs.readFileSync(file));
    entry.bytes = fs.statSync(file).size;
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  return { id: rows[0].id, original };
}

/** 删掉一件里某行的某列（不是改值）并重签 manifest：模拟截断列 / drop a key, not a value */
function dropColumn(dir, column) {
  const file = path.join(dir, 'judgments.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const id = rows[0].id;
  delete rows[0][column];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const entry of manifest.files) {
    if (entry.path !== 'judgments.jsonl') continue;
    entry.sha256 = bundle.sha256(fs.readFileSync(file));
    entry.bytes = fs.statSync(file).size;
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  return id;
}

/** D3 导入同主键全列比对：一致跳过、不一致报冲突且一行不落；丢列也算冲突 */
function d3(check) {
  const env = rigged();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-d-bundle-'));
  const target = freshDb();
  // 新口径：未配验签钥时导入未签名包默认拒绝；本用例导入的是本机刚打出的未签名包，
  // 显式带 `S1A_EXPORT_ALLOW_UNSIGNED=1` 豁免，包内自洽校验（对账 / 丢列 / 冲突）照旧断言。
  const waiver = { ...env, S1A_EXPORT_ALLOW_UNSIGNED: '1' };
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    f.readDb(env, (db) => bundle.run({ db, env, outDir, tenant: null }));
    const first = restore.run({ db: target.db, from: outDir, env: waiver });
    const again = restore.run({ db: target.db, from: outDir, env: waiver });
    const forked = forkJudgment(outDir);
    const conflict = restore.run({ db: target.db, from: outDir, env: waiver });
    const kept = target.db.prepare('SELECT verdict FROM judgments').all().map((row) => row.verdict);
    const hit = conflict.conflicts[0] || {};
    // 删键（不是改值）：比对基准是目标库表结构，缺列按 NULL 比 ⇒ 与库内非 NULL 冲突。
    // A deleted key (not an edited value) must conflict against the target schema's column.
    // 丢列要两面都响：同主键已存在行（有行可比）与空机（**没有**行可比，曾是 fail-open 口子）。
    // 空机上缺可空列会静默落 NULL、缺 NOT NULL 列会抛裸 SqliteError —— 都不是冲突。
    // A dropped column must fail on both faces: a same-key existing row, and an empty target
    // where there is nothing to diff against — absent a check the nullable column lands NULL
    // silently and the NOT NULL one throws a bare SqliteError, neither one a reported conflict.
    const loss = ['provider', 'verdict'].map((column) => (() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-d-drop-'));
      const seeded = freshDb();
      const empty = freshDb();
      try {
        f.readDb(env, (db) => bundle.run({ db, env, outDir: dir, tenant: null }));
        const seedImport = restore.run({ db: seeded.db, from: dir, env: waiver });
        const droppedId = dropColumn(dir, column);
        const fresh = restore.run({ db: empty.db, from: dir, env: waiver });
        const freshHit = fresh.conflicts[0] || {};
        const freshLanded = empty.db.prepare('SELECT count(*) AS n FROM judgments').get().n;
        const lossRun = restore.run({ db: seeded.db, from: dir, env: waiver });
        const lossHit = lossRun.conflicts[0] || {};
        return {
          column, droppedId, seedConflicts: seedImport.conflicts.length,
          freshCount: fresh.conflicts.length, freshTable: freshHit.table,
          freshColumns: freshHit.columns || [], freshLanded,
          count: lossRun.conflicts.length, table: lossHit.table,
          key: lossHit.key, columns: lossHit.columns || [],
          landed: seeded.db.prepare('SELECT count(*) AS n FROM judgments').get().n,
        };
      } finally {
        [seeded, empty].forEach((db) => {
          db.db.close();
          fs.rmSync(db.home, { recursive: true, force: true });
        });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })());
    const reading = `二次导入 skipped=${again.skipped} 新增=${Object.values(again.applied).reduce((s, n) => s + n, 0)}`
      + ` · 分叉 ⇒ conflicts=${conflict.conflicts.length} ${hit.table || '-'}(${hit.key || '-'}) ${(hit.columns || []).join(',')}`
      + loss.map((one) => ` · 丢 ${one.column} ⇒ 空机 conflicts=${one.freshCount}`
        + ` ${one.freshTable || '-'} ${one.freshColumns.join(',')} 落库 ${one.freshLanded} 行`
        + ` / 已有行 conflicts=${one.count} ${one.columns.join(',')} 落库 ${one.landed} 行`).join('')
      + ` · 库里 ${kept.join(',')}`;
    const ok = first.conflicts.length === 0 && again.conflicts.length === 0
      && conflict.conflicts.length === 1 && hit.table === 'judgments'
      && conflict.applied.judgments === 0 && kept.length === 1 && kept[0] === forked.original
      && loss.every((one) => one.seedConflicts === 0 && one.freshLanded === 0
        && one.freshCount === 1 && one.freshTable === 'judgments'
        && one.freshColumns.includes(one.column)
        && one.count === 1 && one.table === 'judgments' && one.columns.includes(one.column)
        && one.key.includes(one.droppedId) && one.landed === 1);
    return check.finish(ok ? reading : `${reading} (expected one conflict, nothing written)`, ok);
  } finally {
    target.db.close();
    fs.rmSync(target.home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    f.rmHome(env);
  }
}

/**
 * D4 二跳样本出自产品转派，拦下与 veto 同码。
 * ① 判据链切档（self 档没接 CLI 必失败 → 落 stub）经 `task-writer.transferAssignee`
 *    把 `hops` 从 0 加到 1 —— 样本由产品路径自己产生，不再由夹具裸 SQL 造。
 * ② `sys.hops.v1` 的 `max_hops` 设成 1 后再跑一次：rc=2 · 一条 `twohop-blocked:` 事件 · 不写 judgments。
 * D4: the two-hop sample now comes from the product transfer path, and a block carries the veto's code.
 */
function d4(check) {
  const hop = rigged();
  const env = rigged();
  try {
    // ① 产品写口：链上第一档 self 未配 CLI ⇒ 切档写 assignee，hops 随之 +1。
    hop.S1A_DECIDER_CHAIN = 'self,stub';
    const movedId = f.task(hop);
    const moved = f.gate(hop, movedId, INPUT);
    const moved2 = f.readDb(hop, (db) => db.prepare(
      'SELECT assignee, hops FROM tasks WHERE id = ?',
    ).get(movedId));
    // ② 阈值卡在 1：转派走同一个产品写出口，再跑一次必须被二跳闸拦下。
    f.threshold(env, 'sys.hops.v1', { max_hops: 1 });
    const id = f.task(env);
    const transfer = transferAssignee(id, 'u-other', { env });
    const run = f.gate(env, id, INPUT);
    const counts = f.readDb(env, (db) => db.prepare(
      `SELECT (SELECT count(*) FROM judgments WHERE task_id = :id) AS judged,
              (SELECT count(*) FROM task_event
                WHERE task_id = :id AND reason LIKE 'twohop-blocked:%') AS blocked,
              (SELECT status FROM tasks WHERE id = :id) AS status`,
    ).get({ id }));
    const reading = `链切档 rc=${moved.code} assignee=${moved2.assignee} hops=${moved2.hops}`
      + ` · 阈值 1 转派 hops=${transfer.hops} ⇒ rc=${run.code} · 判定 ${counts.judged} 条`
      + ` · twohop-blocked 事件 ${counts.blocked} 条 · status=${counts.status}`;
    const ok = moved2.hops === 1 && moved2.assignee === 'stub' && transfer.hops === 1
      && run.code === 2 && counts.judged === 0 && counts.blocked === 1
      && counts.status === 'awaiting_human';
    return check.finish(ok ? reading : `${reading} (expected hops=1 via chain switch, then rc=2 with one block event)`, ok);
  } finally {
    f.rmHome(hop);
    f.rmHome(env);
  }
}

module.exports = [
  { id: 'D1', run: d1 }, { id: 'D2', run: d2 }, { id: 'D3', run: d3 }, { id: 'D4', run: d4 },
  { id: 'D5', run: d5 },
];
