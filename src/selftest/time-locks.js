'use strict';

/**
 * A 组的时区锁 A13（登记在 `groupA.js` 的 ids 里，实现单独一份以免单文件过 300 行）。
 * The A-group time-zone lock A13, registered in groupA.js but implemented here so neither
 * file crosses the 300-line line.
 * 五字段 cron 按 UTC 求值，`--at` 就必须带时区；不带时区按本机本地时解析是另一套口径。
 * A five-field cron is UTC, so an instant without a zone would be a second, local reading.
 */

const fs = require('node:fs');
const path = require('node:path');
const f = require('./fixtures');
const { runTrigger } = require('../cli/trigger');
const scheduler = require('../trigger/scheduler');

/** 取抛出的错误信息；不抛返回 `no throw` / the thrown message, or `no throw` */
function thrownMsg(fn) {
  try {
    fn();
    return 'no throw';
  } catch (err) {
    return err.message;
  }
}

/**
 * A13 `--at` 无时区 fail-closed：不带 `Z` / `±HH:MM` 时 JS 按本机本地时解析，与「按 UTC
 * 求值」的对外口径冲突——一律 rc=2 拒并打明确原因，且不建任务。
 * An instant without a zone is parsed in local time, contradicting the UTC promise, so it
 * is rejected with an explicit reason and no task is created.
 */
function a13(check) {
  const env = f.mkHome();
  try {
    fs.writeFileSync(path.join(env.S1A_HOME, 'triggers.json'), JSON.stringify({
      tenant_id: f.TENANT, triggers: [{ id: 'c9', type: 'cron', spec: '0 9 * * *' }],
    }));
    const saved = process.env.S1A_HOME;
    process.env.S1A_HOME = env.S1A_HOME;
    let rc;
    let msg = '';
    try {
      rc = f.muted(() => runTrigger(['tick', '--at', '2026-12-02T09:00:00']));
      msg = thrownMsg(() => scheduler.dueAt(
        [{ id: 'c9', type: 'cron', spec: '0 9 * * *', enabled: true }], '2026-12-02T09:00:00',
      ));
    } finally {
      process.env.S1A_HOME = saved;
    }
    const tasks = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
    const reading = `rc=${rc} · tasks=${tasks} · ${msg}`;
    const ok = rc === 2 && tasks === 0 && msg.includes('--at 须带时区');
    return check.finish(ok ? reading : `${reading} (expected rc=2, no task, zone required)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [{ id: 'A13', run: a13 }];
