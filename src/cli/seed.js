'use strict';

/**
 * `s1a seed`：在临时目录建一个 v14 库并灌一条可复算 fixture，供 `npm test` 喂非空库。
 * `s1a seed` builds a throwaway v14 database with one replayable fixture row set.
 * 库建在 `fs.mkdtempSync` 目录下，不碰 `~/.s1a` 与 `./.s1a`；路径打到 stdout 由 test 脚本接。
 * 写入全走正规路径：tasks 与 judgments 经 task-writer 写出口（judgment 时间戳由写出口打），
 * thresholds fixture 走句柄 INSERT，不用 REPLACE、不绕 trigger。
 * Everything is written the normal way: tasks and judgments via task-writer, thresholds via INSERT.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, dbFile, migrate, SCHEMA_VERSION, currentVersion } = require('../migrate');
const { createTask, insertJudgment } = require('../task-writer');

const TENANT = 't-seed';
const REVIEWED_AT = '2026-01-01T00:00:00.000Z';
const CREATED_AT = '2026-05-01T00:00:00.000Z';

/** 十档全 local 的阈值表，避开 ask（ask 会把 verdict 变成 abstain）/ all ten bands local */
function thresholdValue() {
  const table = {};
  for (let band = 0; band <= 9; band += 1) table[`band_${band}`] = 'local';
  return JSON.stringify(table);
}

/** 一条 thresholds：主键 (id, version)，reviewed_at 早于判定时刻 / one reviewed threshold row */
function insertThreshold(db, id) {
  return db.prepare(
    `INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id)
     VALUES (?, 1, ?, ?, ?)`,
  ).run(id, thresholdValue(), REVIEWED_AT, TENANT);
}

/** 灌 fixture：1 task · 1 threshold · 1 judgment / seed three rows */
function seedRows(db, env) {
  // createTask / insertJudgment 各自 openDb(env) 开连接与事务（insertJudgment 时间戳由写出口打），
  // 不套进本句柄事务；thresholds fixture 在本句柄事务内 INSERT。
  // createTask and insertJudgment open their own connections and transactions (writer stamps ts),
  // so they run outside this handle's transaction; threshold fixture INSERTs stay in one transaction.
  const task = createTask({
    env,
    id: 'seed-task-1',
    tenantId: TENANT,
    idempotencyKey: 'seed-task-1',
    domain: 'seed',
    owner: 'u-seed',
    acceptanceWhen: 'replay consistent',
    payloadDigest: 'seed',
    triggerId: 'seed',
    actor: 'process:seed',
    now: CREATED_AT,
  });
  if (!task.inserted) throw new Error(`seed task not inserted: ${task.id}`);
  db.transaction(() => {
    insertThreshold(db, 'seed-crit.v1.bootstrap');
  })();
  // top1 = max(0.5, 0.5) = 0.5 → band_5 → local → pass；写出口当前 ISO ts 晚于 REVIEWED_AT。
  insertJudgment({
    env,
    tenantId: TENANT,
    taskId: task.id,
    criterionId: 'seed-crit',
    criterionVersion: '1',
    primitive: 'noul',
    probability: { noul: 0.5 },
    action: 'local',
    verdict: 'pass',
    thresholdTableVersion: 1,
  });
  return task.id;
}

/**
 * 判据文件写到 `<home>/criteria`：复算按判据声明的 `threshold_ref` 找阈值行，
 * 少了判据目录，`replay` 只能记 `not-replayable (criteria-dir-missing)`。
 * 夹具因此自带给得起的判据，`npm test` 与 `doctor --release` 拿到的是真读数。
 * The criteria file lands under `<home>/criteria`: replay resolves the threshold through the
 * declared ref, so a fixture without a criteria dir is only not-replayable.
 *
 * 夹具判据 `match: ['seed']` 走 `src/gate/split.js` 的 `text.includes(keyword)`：区分大小写，
 * `SEEDLING` 不命中（README 2027-01-01 精简时把这句下放到此，运行时事实以 split.js 为准）。
 */
function writeCriteria(home) {
  const dir = path.join(home, 'criteria');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'seed.json'), JSON.stringify({
    criterion_id: 'seed-crit',
    criterion_version: '1',
    primitive: 'noul',
    question: 'seed replay fixture',
    match: ['seed'],
    threshold_ref: 'seed-crit.v1.bootstrap',
  }));
  return dir;
}

/** 入口：建临时库、迁移到最新版、灌行、打路径 / entry point */
function runSeed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-seed-'));
  const env = { S1A_HOME: home, S1A_CRITERIA_DIR: path.join(home, 'criteria') };
  const db = openDb(env);
  try {
    migrate({ db, env });
    if (currentVersion(db) !== SCHEMA_VERSION) {
      throw new Error(`schema v${currentVersion(db)} != v${SCHEMA_VERSION}`);
    }
    writeCriteria(home);
    seedRows(db, env);
    const counts = {
      tasks: db.prepare('SELECT count(*) AS n FROM tasks').get().n,
      thresholds: db.prepare('SELECT count(*) AS n FROM thresholds').get().n,
      judgments: db.prepare('SELECT count(*) AS n FROM judgments').get().n,
    };
    const line = `seed: ok · home=${home} · db=${dbFile(env)} · criteria=${env.S1A_CRITERIA_DIR}`
      + ` · tasks=${counts.tasks} thresholds=${counts.thresholds} judgments=${counts.judgments}`;
    process.stdout.write(`${line}\n`);
    return 0;
  } catch (err) {
    process.stdout.write(`seed: ${err.message}\n`);
    return 2;
  } finally {
    db.close();
  }
}

module.exports = { runSeed };
