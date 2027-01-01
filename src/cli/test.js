'use strict';

/**
 * `s1a test --group A|B|C|D|all`：把 `src/selftest/` 的行为锁（现 84 条）跑成一条带 rc 的命令。
 * Runs the behaviour locks (84 today) as one command with an exit code.
 * 本命令只量不改：不写用户库（每 case 自建临时库），不改任何被测量的产品行为。
 * It measures only: every case uses its own temp db and no product path is modified.
 * rc 不只看 FAIL 计数：`src/selftest-keys.js` 的外部锚点同时对账键集合与每条锁的态。
 * rc is not a plain FAIL count: the external anchor also audits the key set and every state.
 */

const fs = require('node:fs');
const runner = require('../selftest/runner');
const anchor = require('../selftest-keys');
const { parse, valueOf, versionToken, VERSION } = require('./flags');

const GROUPS = {
  A: require('../selftest/groupA'),
  B: require('../selftest/groupB'),
  C: require('../selftest/groupC'),
  D: require('../selftest/groupD'),
};

const USAGE = 'usage: s1a test --group A|B|C|D|all';

/** 入口：解析 group，跑 runner，按 rc 退出 / entry: parse the group, run, return rc */
function runTest(argv) {
  const desc = { flags: ['--group'], positional: 0 };
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--group -v`）不当 version，按缺值拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  const parsed = parse(argv, desc);
  if (parsed.help) {
    fs.writeSync(1, `${USAGE}\n`);
    return 0;
  }
  if (parsed.error) {
    fs.writeSync(1, `${USAGE}\n`);
    return 1;
  }
  const group = (valueOf(parsed, '--group') || '').trim();
  if (group !== 'all' && !GROUPS[group]) {
    fs.writeSync(1, `${USAGE}\n`);
    return 1;
  }
  const selected = group === 'all' ? GROUPS : { [group]: GROUPS[group] };
  const run = runner.runAll(selected, process.env, anchor);
  fs.writeSync(1, `${run.lines.join('\n')}\n`);
  return run.rc;
}

module.exports = { runTest };
