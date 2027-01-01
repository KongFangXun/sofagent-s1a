'use strict';

/**
 * `s1a trigger` 子命令：list / tick / scan。
 * `s1a trigger` subcommands: list, tick, scan.
 * 单次命令，无常驻进程；何时拉起由外部调度决定。
 * One-shot commands only — there is no daemon; an external scheduler drives them.
 */

const { loadConfig } = require('../trigger/config');
const registry = require('../trigger/registry');
const scheduler = require('../trigger/scheduler');
const fileWatch = require('../trigger/connectors/file-watch');
const { createFromCron, createFromFile } = require('../trigger/cursor');
const { parse, valueOf, helpToken, versionToken, VERSION } = require('./flags');

function say(text) {
  process.stdout.write(`${text}\n`);
}

/** 列出注册项：表头 + 每行四段；cron 的 spec 按 UTC 求值 / list entries, four fields per line */
function listCmd() {
  say('id|type|enabled|spec (UTC)');
  registry.render(registry.list(loadConfig())).forEach(say);
  return 0;
}

/** 按给定时刻求值并建任务；时刻按 UTC / evaluate at a given instant (UTC) and create tasks */
function tickCmd(at) {
  const config = loadConfig();
  const due = scheduler.dueAt(config.triggers, at);
  if (due.length === 0) {
    say('no trigger due (UTC)');
    return 0;
  }
  for (const trigger of due) {
    const result = createFromCron(config, trigger, at);
    say(`${result.inserted ? 'fired' : 'skipped'} ${trigger.id}`);
  }
  return 0;
}

/** 扫全部文件监听触发器；有越界即整体不建任务 / scan all watchers, bail out on violation */
function scanCmd() {
  const config = loadConfig();
  const targets = config.triggers
    .filter((trigger) => trigger.enabled !== false && trigger.type === 'file_watch');
  const plans = targets.map((trigger) => ({ trigger, result: fileWatch.scan(trigger.spec) }));
  const violations = plans.flatMap((plan) => plan.result.violations);
  if (violations.length > 0) {
    violations.forEach((v) => say(`${v.reason}: ${v.path}`));
    // 越界 / 不可读链接是守卫放行后的下游业务安全校验失败，非用法形态错 → rc=2。
    return 2;
  }
  let created = 0;
  for (const plan of plans) {
    for (const entry of plan.result.entries) {
      if (createFromFile(config, plan.trigger, entry).inserted) {
        say(`new ${plan.trigger.id}/${entry.rel}`);
        created += 1;
      }
    }
  }
  say(`${created} new`);
  return 0;
}

const DESCRIPTORS = {
  list: { flags: [], positional: 0 },
  tick: { flags: ['--at'], required: ['--at'], positional: 0 },
  scan: { flags: [], positional: 0 },
};

/** 子命令分发 / dispatch */
function runTrigger(argv) {
  const cmd = argv[0];
  const usage = 'usage: s1a trigger <list | tick --at ISO | scan>';
  // help 先于身份守卫：`trigger list --help` / `trigger -h` 打印帮助 rc=0；
  // 值位上的 help（`tick --at --help`）不当 help，交 parse 拒 rc=1。
  if (helpToken(argv, DESCRIPTORS[cmd])) {
    say(usage);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位（`tick --at -v`）不当 version，交 parse 拒 rc=1。
  if (versionToken(argv, DESCRIPTORS[cmd])) {
    return VERSION;
  }
  const desc = DESCRIPTORS[cmd];
  if (!desc) {
    say(usage);
    return 1;
  }
  const parsed = parse(argv.slice(1), desc);
  if (parsed.help) {
    say(usage);
    return 0;
  }
  if (parsed.error) {
    say(usage);
    return 1;
  }
  try {
    if (cmd === 'list') return listCmd();
    if (cmd === 'tick') return tickCmd(valueOf(parsed, '--at'));
    if (cmd === 'scan') return scanCmd();
  } catch (err) {
    say(`trigger: ${err.message}`);
    return 2;
  }
  say(usage);
  return 1;
}

module.exports = { runTrigger };
