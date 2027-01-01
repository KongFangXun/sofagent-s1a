'use strict';

/**
 * `s1a sanitize`：stdin 进、JSON 出；`--reverse <map_id>` 反查本机映射。
 * `s1a sanitize` reads stdin and prints JSON; `--reverse <map_id>` looks up the local map.
 */

const fs = require('node:fs');
const { openDb } = require('../migrate');
const { sanitize } = require('../gate/sanitize/pipeline');
const store = require('../gate/sanitize/store');
const { parse, valueOf, versionToken, VERSION } = require('./flags');

const USAGE = 'usage: s1a sanitize | s1a sanitize --reverse <map_id> [--include-legacy]';

/** 写一行 / one line out */
function say(text) {
  process.stdout.write(`${text}\n`);
}

/** 读 stdin 全部内容，去掉行尾换行 / read all of stdin, drop the trailing newline */
function readStdin() {
  const raw = fs.readFileSync(0, 'utf8');
  return raw.replace(/\r?\n$/, '');
}

/**
 * 反查。租户缺失即 rc=2：`S1A_TENANT_ID` 为空时此前静默反解全机映射（原值层）。
 * 默认只读本租户带前缀的行（`<len>:<tenantId>:<map_id>`）；老库（v3 形态）无前缀的裸行与
 * CLI 缺省租户写的 `t-default` 行默认读不到，须显式 `--include-legacy` 才带入（仍需先有合法租户）。
 * 同 placeholder 并存时本租户前缀行优先，其次 `t-default` 前缀行，最后才是裸旧行。
 * Reverse lookup. A missing tenant is rc=2: an empty `S1A_TENANT_ID` used to resolve
 * every tenant's originals. Bare legacy rows and `t-default` rows need `--include-legacy`.
 */
function reverse(mapId, includeLegacy, db) {
  const tenantId = (process.env.S1A_TENANT_ID || '').trim();
  if (!tenantId) {
    // 缺租户属环境 / 配置缺件，守卫放行后的下游失败 → rc=2，非用法形态错 rc=1。
    say('sanitize --reverse 须指定租户（S1A_TENANT_ID）');
    return 2;
  }
  const map = store.readMap(db, mapId, tenantId, { includeLegacy });
  say(JSON.stringify({ map_id: mapId, tenant_id: tenantId, map }));
  return 0;
}

/** 子命令入口 / command entry point */
function runSanitize(argv) {
  const isReverse = argv.some((t) => t === '--reverse' || t.startsWith('--reverse='));
  // `--reverse <map_id>`：map_id 走 `--reverse` 的值（空格 / 等号同义）；`--include-legacy` 为布尔。
  // 值位上的 help（`--reverse --help`）不当 help，按缺值拒 rc=1，与 `tick --at --help` 同口径。
  const desc = isReverse
    ? { flags: ['--reverse', '--include-legacy'], bool: ['--include-legacy'], positional: 0 }
    : { flags: [], positional: 0 };
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--reverse --version`）不当 version，按缺值拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  const parsed = parse(argv, desc);
  // help 先于 openDb：parsed.help 由 parse 值位判定，全新 S1A_HOME 下不建目录/空库。
  if (parsed.help) {
    say(USAGE);
    return 0;
  }
  // 参数形态错先于 openDb 拒收：全新 S1A_HOME 下不建目录/空库。
  if (parsed.error) {
    say(USAGE);
    return 1;
  }
  const db = openDb();
  try {
    if (isReverse) return reverse(valueOf(parsed, '--reverse'), parsed.values.has('--include-legacy'), db);
    const report = sanitize(readStdin(), {
      db,
      tenantId: process.env.S1A_TENANT_ID || 't-default',
    });
    say(JSON.stringify({
      text: report.text,
      map_id: report.mapId,
      hits: report.hits,
      blocked: report.blocked,
    }));
    if (report.error) {
      say(report.error);
      return 2;
    }
    return 0;
  } finally {
    db.close();
  }
}

module.exports = { runSanitize };
