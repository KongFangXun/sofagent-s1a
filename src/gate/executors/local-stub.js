'use strict';

/**
 * 本地执行档桩：返回 `stub-echo` 并自带本会话 canary 标记，每次调用向
 * `$S1A_HOME/executor.log` 追加一行。
 * Local executor stub: returns `stub-echo` carrying the session canary mark, and
 * appends one line to `$S1A_HOME/executor.log`.
 * 日志是本轮唯一的「执行档是否被调用」证据，验收按行数判（每调用恰一行，语义不变）。
 * The log is the only evidence that the executor ran; acceptance counts its lines
 * (exactly one per call, semantics unchanged).
 */

const fs = require('node:fs');
const path = require('node:path');
const { dbHome } = require('../../migrate');

/** 执行档日志路径 / executor log path */
function logFile(env = process.env) {
  return path.join(dbHome(env), 'executor.log');
}

/**
 * 跑一次（桩）。`mark` 是本会话标记，随返回值一起出来，让 canary guard 有得比对；
 * 调用方仍只记一行日志。
 * Run once. `mark` is this session's mark; it rides along on the return value so the
 * canary guard has something to compare. The caller's one-log-line rule is unchanged.
 */
function run(env, payload, mark) {
  const line = `${new Date().toISOString()}\t${payload}\tstub-echo\n`;
  fs.appendFileSync(logFile(env), line);
  return mark ? `stub-echo[canary:${mark}]` : 'stub-echo';
}

module.exports = { run, logFile };
