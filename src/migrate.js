'use strict';

/**
 * 幂等迁移：以 PRAGMA user_version 为版本游标，按 `MIGRATIONS` 步进表逐版本推进。
 * 每一步包一层事务并写自己的版本号：失败即回滚到该步起点，数据不改写（fail-closed）。
 *
 * Idempotent migration driven by PRAGMA user_version. Each step runs in its own
 * transaction and writes its own version, so a failing step rolls back to its
 * starting point and never rewrites data (fail-closed).
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

/** 步进表：v0→v1 六表 · v1→v2 criteria_state CHECK · v2→v3 sanitize_map · v3→v4 车间/指针/实例
 *  · v4→v5 provider_bench · v5→v6 thresholds 只追加 trigger · v6→v7 阈值行列冻结
 *  · v7→v8 judgments 行存在即拒写（封 REPLACE 旁路）
 *  · v8→v9 给老库补 tasks 的 INSERT 侧四道闸与事件写出口闸（新库 v1 已建，v9 是空操作）
 *  · v9→v10 补 task_event 的 UPDATE/DELETE 闸与 criteria_state 三面闸（新库 v1 已建，v10 是空操作）
 *  · v10→v11 补 tasks.updated_at 单调闸、状态迁移前进闸与 thresholds 三面写出口闸（新库 v1 已建，v11 是空操作）
 *  · v11→v12 三条 tasks 闸 DROP 重建（状态闸的租户 EXISTS 为重言式 noop，定义与 v11 逐字同；两道 updated_at 闸改 julianday 数值比）并补附属六表十八道写出口闸（新库 v1 已建闸的部分为空操作）
 *  · v12→v13 no_overwrite 补复合唯一键换血收口 + tasks UPDATE 写出口闸与诞生列冻结 + judgments INSERT 写出口闸
 *  · v13→v14 judgments 加 abstain ⟺ ask CHECK（只加 CHECK 不加列，重建表随附索引与四条 trigger 重建） */
const MIGRATIONS = [
  { to: 1, file: path.join(__dirname, 'schema.sql') },
  { to: 2, file: path.join(__dirname, 'migrations', 'v2.sql') },
  { to: 3, file: path.join(__dirname, 'migrations', 'v3.sql') },
  { to: 4, file: path.join(__dirname, 'migrations', 'v4.sql') },
  { to: 5, file: path.join(__dirname, 'migrations', 'v5.sql') },
  { to: 6, file: path.join(__dirname, 'migrations', 'v6.sql') },
  { to: 7, file: path.join(__dirname, 'migrations', 'v7.sql') },
  { to: 8, file: path.join(__dirname, 'migrations', 'v8.sql') },
  { to: 9, file: path.join(__dirname, 'migrations', 'v9.sql') },
  { to: 10, file: path.join(__dirname, 'migrations', 'v10.sql') },
  { to: 11, file: path.join(__dirname, 'migrations', 'v11.sql') },
  { to: 12, file: path.join(__dirname, 'migrations', 'v12.sql') },
  { to: 13, file: path.join(__dirname, 'migrations', 'v13.sql') },
  { to: 14, file: path.join(__dirname, 'migrations', 'v14.sql') },
];

const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].to;

/** 库根：$S1A_HOME，缺省 ./.s1a / database home: $S1A_HOME, defaults to ./.s1a */
function dbHome(env = process.env) {
  const home = (env.S1A_HOME || '').trim();
  return home ? path.resolve(home) : path.join(process.cwd(), '.s1a');
}

/** 库文件绝对路径 / absolute path of the sqlite file */
function dbFile(env = process.env) {
  return path.join(dbHome(env), 's1a.db');
}

/** 撞锁等多久（ms）。SQLite 缺省 0 = 一撞立即抛 SQLITE_BUSY；同幂等键的两个写者并发时，
 *  后到者本该等到前者提交、再走幂等命中，而不是把「重复请求」报成「库崩了」。5 秒够单机多进程排队。 */
const BUSY_TIMEOUT_MS = 5000;

/** 打开库（自动建目录）/ open the database, creating its directory if needed */
function openDb(env = process.env) {
  fs.mkdirSync(dbHome(env), { recursive: true });
  const db = new Database(dbFile(env));
  db.pragma('foreign_keys = ON');
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return registerWriterPermit(db);
}

/**
 * 写出口凭据：只有经本模块打开的连接才注册 `s1a_writer_permit()`。
 * `trg_task_event_writer_guard` 在 WHEN 里调它，裸连接调不到同名函数 ⇒ 整条 INSERT 报错，
 * 伪造事件落不了库。事件是状态闸的唯一凭据，验「有没有那行」而不验「谁写的」等于没闸。
 * Writer permit: only connections opened here register `s1a_writer_permit()`. A raw
 * connection has no such function, so the guard trigger aborts the INSERT outright.
 */
function registerWriterPermit(db) {
  db.function('s1a_writer_permit', () => 1);
  return db;
}

/** 当前 schema 版本 / current schema version */
function currentVersion(db) {
  return db.pragma('user_version', { simple: true });
}

/** 单步迁移：整步一个事务，版本号与 DDL 同进同退 / one step, one transaction */
function runStep(db, from, step) {
  const ddl = fs.readFileSync(step.file, 'utf8');
  try {
    db.transaction(() => {
      db.exec(ddl);
      db.pragma(`user_version = ${step.to}`);
    })();
  } catch (err) {
    throw new Error(`migration failed at v${from} → v${step.to}: ${err.message}`);
  }
}

/**
 * 迁移到最新版；已到版本只回报不重跑 DDL。
 * Migrate to the latest version; when already there, only report — never re-run DDL.
 */
function migrate(options = {}) {
  const ownsHandle = !options.db;
  const db = options.db || openDb(options.env);
  try {
    let at = currentVersion(db);
    if (at > SCHEMA_VERSION) {
      // 超前库（user_version 高于本件 schema）不静默放行：fail-closed 抛错，CLI 收口 rc=2。
      // A newer schema than this build never passes silently: fail closed and exit 2.
      throw new Error(`schema v${at} 超前于本件 v${SCHEMA_VERSION}（旧件库 / 版本不符，先核对版本）`);
    }
    if (at === SCHEMA_VERSION) {
      process.stdout.write(`already at v${at}\n`);
      return at;
    }
    for (const step of MIGRATIONS) {
      if (step.to <= at) continue;
      runStep(db, at, step);
      process.stdout.write(`v${at} → v${step.to}\n`);
      at = step.to;
    }
    process.stdout.write(`migrated to v${at}\n`);
    return at;
  } finally {
    if (ownsHandle) db.close();
  }
}

module.exports = {
  SCHEMA_VERSION, MIGRATIONS, dbHome, dbFile, openDb, currentVersion, migrate,
  registerWriterPermit,
};
