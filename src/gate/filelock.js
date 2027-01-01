'use strict';

/**
 * 跨进程文件锁（O_EXCL 建锁、退出即删、过旧视为残留并接管）。
 * Cross-process file lock: O_EXCL creation, removed on exit, stale locks are taken over.
 * 供落盘读-改-写（频控计数、判定件熔断表）共用，一把锁一處实现，不各抄一份。
 * Shared by every on-disk read-modify-write (rate limiter, decider breaker); one lock, one home.
 */

const fs = require('node:fs');

const RETRY_MS = 5;
const TIMEOUT_MS = 5000;
const STALE_MS = 10000;

/** 同步小睡，用于锁重试 / synchronous sleep for lock retries */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 持锁执行：`file` 为锁路径；`label` 进超时文案（如 `ratelimit`），`fn` 的返回值原样透传。
 * Run `fn` under the lock at `file`; `label` names the caller in the timeout message. */
function withLock(file, fn, label = 'file') {
  const start = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(file, 'wx');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(file).mtimeMs > STALE_MS;
      } catch {
        stale = false;
      }
      if (stale) {
        // 只有真删掉旧锁才重试：unlink 失败若也 continue，目录形态的「锁」删不掉，
        // 循环就永远绕过下面的 TIMEOUT 检查，进程卡死不抛。
        // Retry only when the stale lock was really removed; a failed unlink must fall
        // through to the timeout check, or a directory-shaped lock hangs the process forever.
        let removed = false;
        try { fs.unlinkSync(file); removed = true; } catch { /* 已被别人取走 / taken by another */ }
        if (removed) continue;
      }
      if (Date.now() - start > TIMEOUT_MS) throw new Error(`${label} lock timeout: ${file}`);
      sleep(RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(file); } catch { /* 已被清掉 / already gone */ }
  }
}

module.exports = { withLock, RETRY_MS, TIMEOUT_MS, STALE_MS };
