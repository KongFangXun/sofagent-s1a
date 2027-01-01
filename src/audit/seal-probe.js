'use strict';

/**
 * SEAL spawn 契约：只读 rc 与版本，不写链。
 * SEAL spawn contract: read the exit code and version only — never write the chain.
 *
 * 审计写链归 SEAL 仓（独立 CLI，spawn、读 rc、用完即走）。本仓只证明
 * 「SEAL 在或不在都能建任务」：缺失时报 `seal=absent` 且仍 rc=0。
 * The audit write chain belongs to the SEAL repo. This module only proves the
 * runtime keeps working with or without it: absent is reported and still rc=0.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

/** 跑一次 CLI，返回退出码与 stdout / run the CLI once, return code and stdout */
function runCli(file, args) {
  try {
    const out = execFileSync(process.execPath, [file, ...args], {
      encoding: 'utf8',
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out: String(out) };
  } catch (err) {
    const code = typeof err.status === 'number' ? err.status : 1;
    return { code, out: String(err.stdout || '') };
  }
}

/** 探测 SEAL 在否 / probe whether SEAL is reachable */
function probe(options = {}) {
  const cli = String(options.cli ?? process.env.S1A_SEAL_CLI ?? '').trim();
  if (cli === '' || !fs.existsSync(cli)) return { lines: ['seal=absent'], code: 0 };
  const version = runCli(cli, ['--version']);
  if (version.code !== 0) return { lines: [`seal=error rc:${version.code}`], code: 0 };
  const first = version.out.trim().split('\n')[0];
  const trail = runCli(cli, ['trail', '--verify']);
  return { lines: [`seal=${first}`, `trail_verify=rc:${trail.code}`], code: 0 };
}

module.exports = { probe, runCli };
