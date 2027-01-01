'use strict';

/**
 * `s1a gate` 子命令：probe / run。
 * `s1a gate` subcommands: probe and run.
 * 本文件不直接引用判定件模块，判定只能经门控层编排进入（`AGENTS.md` §2 目录职责子节 `src/gate/` 行）。
 * This file never imports the decision client directly; decisions only enter
 * through the gate orchestration.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runRequest, probe } = require('../gate/request');
const Database = require('better-sqlite3');
const { dbHome, dbFile } = require('../migrate');
const { parse, valueOf, helpToken, versionToken, VERSION } = require('./flags');

function say(text) {
  process.stdout.write(`${text}\n`);
}

/** `gate run` 已声明旗标集合；集合外的 `--token` 一律按未知旗标拒 */
const RUN_FLAGS = ['--task', '--input', '--session', '--history', '--action', '--actor', '--context', '--preview'];

const RUN_DESC = { flags: RUN_FLAGS, bool: ['--preview'], required: ['--task', '--input'], positional: 0 };
const PROBE_DESC = { flags: ['--provider'], positional: 0 };

const RUN_USAGE = 'usage: s1a gate run --task <id> --input <text> [--session <id>]'
  + ' [--history <file>] [--action <action_ref>] [--actor <id>] [--context <json>] [--preview]'
  + '；旗标值支持 `--flag=value` 等号形态；以 `--` 开头的值须用等号形态；空串、重复旗标、未知旗标与多余位置参数拒重';

const PROBE_USAGE = 'usage: s1a gate probe [--provider <name>]';

/**
 * 解析 `--history`：字面量 JSON（null / true / false / 数字 / 对象 / 数组）同级解析；
 * 非 JSON 令牌按文件路径读取。读不到 / 非法 JSON / 非数组形状抛友好错误（文件名 + 原因），不裸抛解析错。
 */
function resolveHistory(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    let fileRaw;
    try {
      fileRaw = fs.readFileSync(raw, 'utf8');
    } catch (err) {
      throw new Error(`--history ${raw}: 读不到（${err.message}）`);
    }
    try {
      parsed = JSON.parse(fileRaw);
    } catch (err) {
      throw new Error(`--history ${raw}: 不是合法 JSON（${err.message}）`);
    }
  }
  // 形状校验不依赖 compress 开关：非数组（含 JSON null）一律拒，不静默当缺省跳过压缩。
  // Shape check is independent of the compress flag: any non-array value, JSON null included,
  // is rejected; it must not be silently treated as the default.
  if (!Array.isArray(parsed)) {
    const actual = parsed == null ? 'null' : typeof parsed;
    throw new Error(`--history ${raw}: 形状须为消息历史数组（实际为 ${actual}）`);
  }
  return parsed;
}

/** 解析 `--context` JSON；非法 JSON 抛友好错误（参数名 + 原因），与 `--history` 同款 */
function parseContext(contextRaw) {
  try {
    return JSON.parse(contextRaw);
  } catch (err) {
    throw new Error(`--context: 不是合法 JSON（${err.message}）`);
  }
}

/**
 * 预览需要带进副本的 home 内文件白名单：库三件（db / wal / shm）+ 三个 home 内状态文件。
 * `gate run` 在 home 下只读写这几样（flags / breaker / ratelimit / executor.log），其余目录（备份、导出、
 * .seal 临时账本等）与预览无关——整 home cpSync 会随生产 home 体积线性变慢，而插件侧 TIMEOUT_MS=500。
 * Copy allowlist for the preview: the db trio plus the three home-level state files; nothing else under
 * S1A_HOME is read by `gate run`, and a whole-home cpSync grows with production home size against a 500 ms budget.
 */
const PREVIEW_FILES = ['s1a.db', 's1a.db-wal', 's1a.db-shm', 'flags.json', 'breaker.json', 'ratelimit.json'];

/** 库坏 / 未建库的统一指路文案（预检与拷贝后校验共用一份）/ one message for an absent or broken ledger */
const LEDGER_HINT = '账本库未建或不可读（请先运行 `s1a migrate`；已建库仍报此错请核对库文件与 schema 版本）'
  + ' / ledger absent or unreadable, run `s1a migrate` first (if already migrated, check the db file and schema version)';

/**
 * 预检真开一次库：只核 `s1a.db` 存在挡不住「文件在但库坏」——0 字节 / 目录当库 / 旧 schema 改前都裸抛
 * `no such table: tasks`。这里只读 `user_version` 与 `tasks` 一行，不写库；任何异常统一走 migrate 指路。
 * Opens the ledger once, read-only: an existence check cannot tell a 0-byte file, a directory or an
 * old schema from a healthy db; every failure here routes to the migrate hint instead of a raw SQL error.
 */
function assertLedgerReadable(env) {
  // 纯只读直开：不走 openDb（它会 mkdir 建目录 + 建写凭据连接）——预检不得创建任何文件或目录。
  // Pure read-only open: never mkdir and never open a read-write handle during a pre-check.
  const db = new Database(dbFile(env), { readonly: true, fileMustExist: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get();
    if (!table) throw new Error('tasks table missing');
    db.prepare('SELECT id FROM tasks LIMIT 1').get();
  } finally {
    db.close();
  }
}

/** --preview 隔离预览：按白名单复制真实库 home 到系统临时目录，在副本 env 上跑完即清理 */
function runPreview(opts) {
  const home = dbHome(process.env);
  // 未建库预检：挡在临时目录之前、不裸抛 ENOENT / pre-check: absent or broken s1a.db, no temp dir, no raw ENOENT
  let broken;
  try {
    if (!fs.existsSync(path.join(home, 's1a.db'))) throw new Error('s1a.db missing');
    assertLedgerReadable(process.env);
  } catch (err) {
    broken = err;
  }
  if (broken) throw new Error(LEDGER_HINT);
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-gate-preview-'));
  try {
    // 白名单逐件拷贝：缺件即跳过（wal / shm / 三个状态文件都不是必备）；
    // 拷贝失败（含 home 内 chmod 000 子项）统一包成友好文案，不裸抛 EACCES。
    // Copy the allowlist one by one, skipping absent files; any failure (EACCES included) is wrapped.
    try {
      for (const name of PREVIEW_FILES) {
        const src = path.join(home, name);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(tmpHome, name);
        fs.copyFileSync(src, dst);
        // 副本补 u+w：copyFile 保留 ro 位，只读 home 的副本会在 INSERT judgment 时报 readonly database；
        // 预览本就该在副本上写，真实库不受影响。
        // Restore u+w on the copy: copyFile keeps ro bits, and a read-only home would make the
        // preview fail on its own judgment insert. Only the copy is written; the real db is untouched.
        fs.chmodSync(dst, fs.statSync(dst).mode | 0o200);
      }
    } catch (err) {
      throw new Error(`预览副本拷贝失败（${err.message}）：请核对 $S1A_HOME 下库文件读权限 / preview copy failed, check db file permissions`);
    }
    const result = runRequest({ ...opts, env: { ...process.env, S1A_HOME: tmpHome } });
    // 预览首行标明只读预览，否则 stdout 与真跑同形 / first line marks read-only preview, not a real run
    result.lines.unshift('preview: 只读预览，不写账本 / read-only preview, nothing written');
    return result;
  } finally {
    // 只读 home 的副本保留 ro 位，rmSync 清不掉会残留 s1a-gate-preview-*；先补 u+w 再删，并给重试。
    // A copy of a read-only home keeps its ro bits and would survive rmSync; restore u+w first, then retry.
    try { fs.chmodSync(tmpHome, 0o700); } catch { /* 目录本身不可改也继续尝试删除 */ }
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

/** gate run --task <id> --input <text> [--session <id>] [--history <file>]
 *           [--action <action_ref>] [--actor <id>] [--context <json>] [--preview] */
function runCmd(argv) {
  const parsed = parse(argv, RUN_DESC);
  if (parsed.help) {
    say(RUN_USAGE);
    return 0;
  }
  if (parsed.error) {
    say(RUN_USAGE);
    return 1;
  }
  const historyRaw = valueOf(parsed, '--history');
  const contextRaw = valueOf(parsed, '--context');
  const opts = {
    taskId: valueOf(parsed, '--task'),
    input: valueOf(parsed, '--input'),
    sessionId: valueOf(parsed, '--session'),
    history: historyRaw !== undefined ? resolveHistory(historyRaw) : undefined,
    actionRef: valueOf(parsed, '--action'),
    actor: valueOf(parsed, '--actor'),
    context: contextRaw !== undefined ? parseContext(contextRaw) : {},
  };
  const result = parsed.values.has('--preview') ? runPreview(opts) : runRequest(opts);
  result.lines.forEach(say);
  return result.code;
}

/** 子命令分发 / dispatch */
function runGate(argv) {
  const cmd = argv[0];
  const desc = cmd === 'run' ? RUN_DESC : PROBE_DESC;
  // help 先于身份守卫：`gate --help` / `gate -h` 打印帮助 rc=0；
  // 值位上的 help（`run --task --help` / `run --input -h`）不当 help，交 parse 拒 rc=1。
  // 顶层 help 按子命令给完整 usage：`run` 的四个可选旗标（--history --action --actor --context）此前被短 usage 漏掉。
  // Top-level help prints the full per-subcommand usage; the short form used to omit four `run` flags.
  if (helpToken(argv, desc)) {
    say(cmd === 'run' ? RUN_USAGE : cmd === 'probe' ? PROBE_USAGE : `${PROBE_USAGE}\n${RUN_USAGE}`);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位（`run --task -v`）不当 version，交 parse 拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  try {
    if (cmd === 'probe') {
      const parsed = parse(argv.slice(1), PROBE_DESC);
      if (parsed.help) {
        say(PROBE_USAGE);
        return 0;
      }
      if (parsed.error) {
        say(PROBE_USAGE);
        return 1;
      }
      probe(process.env, valueOf(parsed, '--provider')).forEach(say);
      return 0;
    }
    if (cmd === 'run') return runCmd(argv.slice(1));
  } catch (err) {
    say(`gate: ${err.message}`);
    return 2;
  }
  say('usage: s1a gate <probe | run --task <id> --input <text> [--session <id>]>');
  return 1;
}

module.exports = { runGate };
