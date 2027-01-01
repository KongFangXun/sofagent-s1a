'use strict';

/**
 * `s1a instance`：注册 / 心跳 / 列表 / 选实例。
 * `s1a instance`: register, heartbeat, list and pick.
 */

const { openDb } = require('../migrate');
const instance = require('../gate/instance');
const { parse, valueOf, helpToken, versionToken, VERSION } = require('./flags');

function say(text) {
  process.stdout.write(`${text}\n`);
}

const DESCRIPTORS = {
  add: { flags: ['--id', '--capacity', '--host', '--slot'], required: ['--id'], positional: 0 },
  heartbeat: { flags: ['--id'], required: ['--id'], positional: 0 },
  list: { flags: [], positional: 0 },
  pick: { flags: ['--tenant', '--user'], positional: 0 },
};

const USAGE = 'usage: s1a instance <add|heartbeat|list|pick> | add --id <id> [--capacity n] [--host h] [--slot s] | '
  + 'heartbeat --id <id> | pick [--tenant t] [--user u]';

/** 子命令实现 / sub-command implementations */
function runSub(db, argv) {
  const sub = argv[0];
  // help 先于身份守卫：`instance list --help` 打印帮助 rc=0；
  // 值位上的 help（`add --id --help`）不当 help，交 parse 拒 rc=1。
  if (helpToken(argv, DESCRIPTORS[sub])) {
    say(USAGE);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位（`add --id -v`）不当 version，交 parse 拒 rc=1。
  if (versionToken(argv, DESCRIPTORS[sub])) {
    return VERSION;
  }
  const desc = DESCRIPTORS[sub];
  if (!desc) {
    say(USAGE);
    return 1;
  }
  const parsed = parse(argv.slice(1), desc);
  if (parsed.help) {
    say(USAGE);
    return 0;
  }
  if (parsed.error) {
    say(USAGE);
    return 1;
  }
  if (sub === 'add') {
    const row = instance.add(db, {
      id: valueOf(parsed, '--id'), capacity: valueOf(parsed, '--capacity'),
      host: valueOf(parsed, '--host'), slot: valueOf(parsed, '--slot'),
    });
    say(`instance ${row.instance_id} capacity=${row.capacity} healthy=${row.healthy}`);
    return 0;
  }
  if (sub === 'heartbeat') {
    const id = valueOf(parsed, '--id');
    instance.heartbeat(db, id);
    say(`heartbeat ${id}`);
    return 0;
  }
  if (sub === 'list') {
    for (const row of instance.list(db)) {
      say(`${row.instance_id}|${row.healthy}|${row.last_seen}|${row.capacity}`);
    }
    return 0;
  }
  if (sub === 'pick') {
    const picked = instance.pick(db, { tenant: valueOf(parsed, '--tenant'), user: valueOf(parsed, '--user') });
    say(`instance_id=${picked.instanceId} non-primary=${picked.nonPrimary}`);
    return 0;
  }
  say(USAGE);
  return 1;
}

/** 入口 / entry point */
function runInstance(argv) {
  // help / version / 参数守卫先于 openDb：全新 S1A_HOME 下参数错不建目录与空库。
  const desc = DESCRIPTORS[argv[0]];
  if (helpToken(argv, desc)) {
    say(USAGE);
    return 0;
  }
  if (versionToken(argv, desc)) return VERSION;
  if (!desc) {
    say(USAGE);
    return 1;
  }
  const pre = parse(argv.slice(1), desc);
  if (pre.help) {
    say(USAGE);
    return 0;
  }
  if (pre.error) {
    say(USAGE);
    return 1;
  }
  const db = openDb();
  try {
    return runSub(db, argv);
  } catch (err) {
    say(`instance: ${err.message}`);
    return 2;
  } finally {
    db.close();
  }
}

module.exports = { runInstance };
