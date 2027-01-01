'use strict';

/**
 * B 组的 CLI 入口锁 B40（经 `dist-locks.js` 的 spread 链登记进 B 组）。
 * The B-group CLI entry lock B40, wired into group B through dist-locks.js.
 *
 * 为什么用子进程而不是进程内调 `main()`：`bin/s1a.js` 末尾直接 `process.exit`、不导出，
 * 进程内拿不到它的 rc；更重要的是这条锁量的就是「用户敲命令拿到的退出码」，
 * 与 `sofagent-fdeing` 的 `selftest-cli.mjs` 同口径。
 * Why a subprocess: bin/s1a.js calls process.exit and exports nothing, and what this
 * lock measures is the exit code a user actually gets, same as fdeing's selftest-cli.
 *
 * `--help` 此前与「未知命令」同走 `usage(); return 1`：问「怎么用」被当成错误，
 * 调用方按 rc 判成败就会把帮助当失败。`--version` 早已显式 rc=0，`--help` 对齐它。
 * `--help` used to share the unknown-command path (usage + rc=1), so asking how to use
 * the tool read as a failure. `--version` is already rc=0; `--help` now matches it.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const f = require('./fixtures');

const BIN = path.join(__dirname, '..', '..', 'bin', 's1a.js');

/** 跑一次 CLI，只取 rc 与 stdout 行数 / run the CLI once, return rc and stdout line count */
function runCli(args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return { rc: r.status, lines: (r.stdout || '').split('\n').filter(Boolean).length };
}

/**
 * B40 入口语义：`--help` / `-h` 显式 rc=0 且有 usage 文本；空参 / 未知命令 rc=1 且同样有 usage。
 * B40 entry semantics: --help and -h exit 0 with usage text; no argument and an unknown
 * command exit 1, also with usage text. 帮助与错误分开计费，不能共用一个 rc。
 */
function b40(check) {
  const help = runCli(['--help']);
  const helpShort = runCli(['-h']);
  const none = runCli([]);
  const unknown = runCli(['definitely-not-a-command']);
  const reading = `--help rc=${help.rc}/${help.lines}L · -h rc=${helpShort.rc}/${helpShort.lines}L · no-arg rc=${none.rc}/${none.lines}L · unknown rc=${unknown.rc}/${unknown.lines}L`;
  const ok = help.rc === 0 && help.lines > 0
    && helpShort.rc === 0 && helpShort.lines > 0
    && none.rc === 1 && none.lines > 0
    && unknown.rc === 1 && unknown.lines > 0;
  return check.finish(ok ? reading : `${reading} (expected help=0, no-arg=1, unknown=1, all with usage)`, ok);
}

/** 在指定家目录跑一次 replay，回 rc / stdout / 裸 SQL 命中 */
function replayIn(home, args) {
  const r = spawnSync(process.execPath, [BIN, 'replay', ...args], {
    encoding: 'utf8', env: { ...process.env, S1A_HOME: home },
  });
  const out = r.stdout || '';
  const bareSql = /no such table|SQLITE_ERROR|no such column/i.test(out);
  return { rc: r.status, out, bareSql };
}

/** 全新未迁移家目录跑一次 replay 子命令，回 rc / 友好提示 / 裸 SQL 命中；自造 tmp 家目录跑完即清 */
function replayUnmigrated(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-replay-'));
  try {
    const r = replayIn(home, args);
    const friendly = r.out.includes('migrate');
    return { ...r, friendly };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** 已迁移夹具：灌一条概率 NULL 的判定 ⇒ 复算记 not-replayable，判红分层用 */
function redHome() {
  const env = f.mkHome();
  const taskId = f.task(env);
  f.readDb(env, (db) => db.prepare(
    `INSERT INTO judgments (id, ts, tenant_id, task_id, criterion_id, criterion_version,
       primitive, probability, action, verdict, threshold_table_version)
     VALUES ('no-prob-red', '2026-06-02T00:00:00.000Z', ?, ?, 'lock.fix-07', '1',
       'noul', NULL, 'local', 'pass', 1)`,
  ).run(f.TENANT, taskId));
  return env;
}

/**
 * B46 `replay --all` 前置 + 判红分层：未迁移库（无库文件或 user_version 落后）打友好「先 migrate」
 * rc=2，不裸抛 SQLite `no such table`；已迁移夹具含一条不可复算判定，`--all` 判红按下游业务失败
 * rc=2（非守卫用法错），与 README §7 归类一致。
 * B46 replay --all preflight plus verdict layering: an unmigrated db exits 2 with a migrate
 * hint; a migrated fixture with one un-replayable row exits 2 on a red verdict as a downstream
 * business failure, matching the README §7 classification.
 */
function b46(check) {
  const pre = replayUnmigrated(['--all']);
  const env = redHome();
  let red;
  try {
    red = replayIn(env.S1A_HOME, ['--all']);
  } finally {
    f.rmHome(env);
  }
  const reading = `前置 rc=${pre.rc} · friendly=${pre.friendly} · bare_sql=${pre.bareSql}`
    + ` · 判红 rc=${red.rc} · not-replayable=${red.out.includes('not-replayable')}`;
  const ok = pre.rc === 2 && pre.friendly && !pre.bareSql
    && red.rc === 2 && red.out.includes('not-replayable') && !red.bareSql;
  return check.finish(ok ? reading : `${reading} (expected preflight rc=2, red verdict rc=2)`, ok);
}

/**
 * B47 `replay --judgment <id>` 同口径前置 + 判红分层：未迁移库同样打友好「先 migrate」rc=2；
 * 已迁移夹具里那条不可复算判定，单行复算判红同样 rc=2，与 --all 不偏袒任一路。
 * B47 replay --judgment preflight plus verdict layering: same migrate hint on an unmigrated
 * db; the un-replayable fixture row exits 2 on a red verdict too, matching the --all path.
 */
function b47(check) {
  const pre = replayUnmigrated(['--judgment', '01M9DN71CSE50NGYXZFZVVBDZ8']);
  const env = redHome();
  let red;
  try {
    red = replayIn(env.S1A_HOME, ['--judgment', 'no-prob-red']);
  } finally {
    f.rmHome(env);
  }
  const reading = `前置 rc=${pre.rc} · friendly=${pre.friendly} · bare_sql=${pre.bareSql}`
    + ` · 判红 rc=${red.rc} · not-replayable=${red.out.includes('not-replayable')}`;
  const ok = pre.rc === 2 && pre.friendly && !pre.bareSql
    && red.rc === 2 && red.out.includes('not-replayable') && !red.bareSql;
  return check.finish(ok ? reading : `${reading} (expected preflight rc=2, red verdict rc=2)`, ok);
}

module.exports = [{ id: 'B40', run: b40 }, { id: 'B46', run: b46 }, { id: 'B47', run: b47 }];
