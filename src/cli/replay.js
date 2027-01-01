'use strict';

/**
 * `s1a replay --judgment <id>` / `s1a replay --all`：只复算规则与哈希，不调判定件。
 * Replay recomputes rules and hashes only; no decider is ever invoked.
 */

const fs = require('node:fs');
const { openDb, currentVersion, SCHEMA_VERSION, dbFile } = require('../migrate');
const report = require('../replay/report');
const { parse, valueOf, versionToken, VERSION } = require('./flags');

const USAGE = 'usage: s1a replay --judgment <id> | --all';

function say(text) {
  process.stdout.write(`${text}\n`);
}

/**
 * 未迁移库前置：库文件不存在或 user_version 落后于 SCHEMA_VERSION 时返回友好提示，
 * 否则返回 null。--all 与 --judgment 同口径，不把裸 SQLite `no such table` 抛给调用方。
 * Preflight a missing/unmigrated db: return a friendly migrate hint, or null when ready.
 */
function unmigrated(db) {
  const version = currentVersion(db);
  if (!fs.existsSync(dbFile(process.env)) || version < SCHEMA_VERSION) {
    return `replay: 数据库尚未迁移（schema v${version} < v${SCHEMA_VERSION}），请先运行 \`s1a migrate\``;
  }
  return null;
}

/** 入口 / entry point */
function runReplay(argv) {
  const desc = { flags: ['--judgment', '--all'], bool: ['--all'], positional: 0 };
  const parsed = parse(argv, desc);
  // help 先于 openDb：parsed.help 由 parse 值位判定，全新 S1A_HOME 下不建目录/空库。
  if (parsed.help) {
    say(USAGE);
    return 0;
  }
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--judgment --version`）不当 version，按缺值拒 rc=1。
  // 版本与 parsed.error 守卫均先于 openDb：纯查询/参数错在全新 S1A_HOME 下零建目录/空库副作用。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  if (parsed.error) {
    say(USAGE);
    return 1;
  }
  // 无选择器兜底属纯参数守卫，同样先于 openDb（对齐上方注释承诺）。
  if (valueOf(parsed, '--judgment') === undefined && !parsed.values.has('--all')) {
    say(USAGE);
    return 1;
  }
  const db = openDb();
  try {
    const judgment = valueOf(parsed, '--judgment');
    const all = parsed.values.has('--all');
    // 两个选择器同给是业务级矛盾（不是形态错）：以前 `--all` 被静默忽略只跑单条，现拒收 rc=2。
    // Both selectors at once is a business-level contradiction, not a syntax error:
    // `--all` used to be silently dropped; now it is refused with rc=2.
    if (judgment !== undefined && all) {
      say('replay: --judgment 与 --all 互斥，只能给一个');
      return 2;
    }
    if (judgment !== undefined) {
      const pre = unmigrated(db);
      if (pre) { say(pre); return 2; }
      const verdict = report.oneVerdict(db, judgment);
      verdict.lines.forEach(say);
      // 判红（分歧或不可复算）按下游业务失败 rc=2：单行复算也是判定结果，不被退出码吞掉；
      // 仅守卫层用法/形态错才 rc=1。
      // A red row (diverged or un-replayable) exits 2 as a downstream verdict failure;
      // rc=1 stays reserved for guard-layer usage errors.
      return verdict.replayable && verdict.consistent ? 0 : 2;
    }
    if (all) {
      const pre = unmigrated(db);
      if (pre) { say(pre); return 2; }
      const summary = report.all(db);
      summary.lines.forEach(say);
      // 零分母不是通过：一条证据都没有时打 not-measured 并以 rc=2 退出。
      // A zero denominator is not a pass: report not-measured and exit 2.
      if (summary.total === 0) {
        say('replay: not-measured (total=0)');
        return 2;
      }
      // 有分歧或有不可复算样本即判红：一致率 100 才是 0；判红归下游业务失败 rc=2（非守卫用法错）。
      // Any divergence or un-replayable row is red; only a clean full match exits 0,
      // and a red verdict exits 2 as a downstream business failure, not a usage error.
      return summary.consistent === summary.replayable && summary.notReplayable === 0 ? 0 : 2;
    }
    say(USAGE);
    return 1;
  } catch (err) {
    say(`replay: ${err.message}`);
    return 2;
  } finally {
    db.close();
  }
}

module.exports = { runReplay };
