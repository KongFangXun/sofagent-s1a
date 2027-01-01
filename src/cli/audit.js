'use strict';

/**
 * `s1a audit` 子命令：probe 只探 SEAL 在否，不做写入。
 * `s1a audit` subcommand: probe only reports whether SEAL is reachable.
 */

const { probe } = require('../audit/seal-probe');
const { parse, helpToken, versionToken, VERSION } = require('./flags');

const USAGE = 'usage: s1a audit probe';
const AUDIT_DESC = { flags: [], positional: 0 };

function say(text) {
  process.stdout.write(`${text}\n`);
}

function runAudit(argv) {
  // help 先于身份守卫：`audit --help` / `audit -h` 打印帮助 rc=0，不被未知子命令拦 rc=1。
  if (helpToken(argv, AUDIT_DESC)) {
    say(USAGE);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位不当 version，交守卫拒 rc=1。
  if (versionToken(argv, AUDIT_DESC)) {
    return VERSION;
  }
  if (argv[0] !== 'probe') {
    say(USAGE);
    return 1;
  }
  const parsed = parse(argv.slice(1), AUDIT_DESC);
  if (parsed.help) {
    say(USAGE);
    return 0;
  }
  if (parsed.error) {
    say(USAGE);
    return 1;
  }
  const result = probe();
  result.lines.forEach(say);
  return result.code;
}

module.exports = { runAudit };
