'use strict';

/**
 * 原子文件锁（RP-17 M9 · O-2 · E11/E12 配额账本进程间互斥）。
 *
 * 机制：O_EXCL 锁文件 + 唯一 owner token（每把锁随机 hex）。
 *  - 获取：首次获取且父目录缺失时 `mkdirSync(dirname(lockFile), {recursive:true})`
 *    自愈锁父目录（mkdir 自身失败归 `lock-io:<code>`）；已初始化路径的父目录运行期
 *    消失不再重建，交 `openSync(wx)` 以 ENOENT 收口 fail-closed；随后
 *    `openSync(lockFile, 'wx')` 成功者即持有，写 owner JSON
 *    `{pid, token, createdAt, startedAt}`；写入失败则回滚自开的锁。
 *  - 释放：先核 owner token 与本进程持有 token 一致才 unlink；不一致（锁被抢占 /
 *    他人替换）一律不动他人锁。
 *  - 陈旧回收：`process.kill(pid, 0)` 判活——ESRCH 视为已死；EPERM 保守视为活；
 *    其余错误保守视为活。疑似已死时先原子 `renameSync(lock, claim-<token>)`，
 *    rename 成功者取得回收权；再读 claim 复核 PID 确实已死：
 *      · 复核已死 → 删 claim，重新竞争获取；
 *      · 复核存活（PID 复用 / 误判）→ 无冲突则 rename 回原位并放弃回收；
 *      · 任何 rename 失败（ENOENT/EEXIST/ENOTEMPTY）→ 竞争失败，继续自旋，绝不 unlink。
 *
 * 剩余保证 / 边界（不夸大为强一致）：
 *  - owner 文件写入前的极短窗口内，后续进程看到空 / 半写锁，按保守活锁自旋；
 *  - NFS / 非本地盘不保证 O_EXCL / rename 原子性，本锁只面向本地磁盘账本；
 *  - PID 复用只能靠 token + 复核降低误回收概率，不能消除；跨机器并发不在本件范围；
 *  - corrupt-claim 口径：`reclaim()` 后 claim 内容不可读 / 损坏（readOwner 返回 null）按
 *    「已死」回收（激进侧）——claim 是已 rename 到唯一名的私有件，无人会再合法持有它；
 *    正常活锁 owner 可读，复核判活会被 rename 回原位放弃回收；
 *  - 孤儿 claim 清理（M10 · A1）：`cleanupClaims(lockFile)` best-effort 扫同目录
 *    `${basename}.claim-*`：PID 已死 / 损坏（readOwner=null）→ unlink 回收；PID 存活 →
 *    保留不删（不得误删活锁）。边界：give-up 冲突路径上，活 owner 的 claim 仍按「不删活
 *    锁」原则保留；清理只回收死 / 损坏 claim，任何单件错误吞掉不影响主流程；
 *  - 锁超时 / 锁目录不可创建归 LEDGER_BROKEN 拒绝码，由 quota-ledger.js 收口外抛。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOCK_RETRY_MS = 60;
const LOCK_SPIN = 20;

/**
 * 本进程内已初始化过的锁路径（锁文件键）。
 * 首次获取时父目录缺失 ⇒ 自愈 mkdir；此后父目录运行期消失（O-1 场景）不再重建，
 * 交 `openSync(wx)` 以 `ENOENT` 收口 fail-closed，避免静默复活账本目录。
 */
const initialized = new Set();

/** 锁获取失败（外层收口为 LEDGER_BROKEN；reason 区分 lock-timeout / lock-io:<code>） */
class LockError extends Error {
  constructor(reason) {
    super(reason);
    this.code = 'LEDGER_BROKEN';
    this.reason = reason;
  }
}

function newToken() { return crypto.randomBytes(16).toString('hex'); }

/** PID 判活：ESRCH 已死；EPERM / 其他错误保守视为活 */
function pidAlive(pid) {
  if (!pid || pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (err) { return !(err && err.code === 'ESRCH'); }
}

/** 读 owner 文件；不可读 / 损坏 / 形状不对返回 null（按保守活锁处理） */
function readOwner(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.token === 'string' && Number.isInteger(obj.pid)) return obj;
    return null;
  } catch { return null; }
}

/**
 * best-effort 清理孤儿 claim（M10 · A1）。扫锁同目录 `${basename(lockFile)}.claim-*`：
 *  - readOwner 为 null（损坏 / 非 JSON / 形状不符）或 owner PID 已死 → unlink 回收；
 *  - owner PID 存活 → 保留不删（不得误删活锁，含 give-up 冲突中保留的活 owner claim）；
 *  - 目录不可读 / 单件 unlink 失败一律吞掉，不影响主流程。
 */
function cleanupClaims(lockFile) {
  let dir; let base;
  try {
    dir = path.dirname(lockFile);
    base = path.basename(lockFile);
  } catch { return; }
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(`${base}.claim-`)) continue;
    const claimFile = path.join(dir, name);
    try {
      const owner = readOwner(claimFile);
      if (owner && pidAlive(owner.pid)) continue; // 活 claim：保留
      fs.unlinkSync(claimFile);
    } catch { /* 单件失败吞掉，继续下一件 */ }
  }
}

/** 尝试一次性获取；EEXIST 视为忙，其他打开错误归锁 IO 故障 */
function tryOpen(lockFile) {
  const token = newToken();
  const dir = path.dirname(lockFile);
  if (!fs.existsSync(dir)) {
    if (!initialized.has(lockFile)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        throw new LockError(`lock-io:${(err && err.code) || 'mkdir'}`);
      }
    }
    // 已初始化路径的父目录运行期消失：不重建，openSync 以 ENOENT 收口 fail-closed
  }
  initialized.add(lockFile);
  let fd;
  try {
    fd = fs.openSync(lockFile, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') return { busy: true };
    throw new LockError(`lock-io:${(err && err.code) || 'open'}`);
  }
  const owner = { pid: process.pid, token, createdAt: Date.now(), startedAt: Date.now() };
  try {
    fs.writeSync(fd, JSON.stringify(owner));
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    throw new LockError(`lock-io:${(err && err.code) || 'write'}`);
  }
  return { busy: false, handle: { token, fd } };
}

/** 原子抢占陈旧锁；返回 reclaimed / give-up / compete-failed */
function reclaim(lockFile, claimFile) {
  try {
    fs.renameSync(lockFile, claimFile);
  } catch { return 'compete-failed'; }
  const claimed = readOwner(claimFile);
  if (claimed && pidAlive(claimed.pid)) {
    // PID 复用 / 误判：活锁，无冲突则还原；冲突则保留 claim 留待人工，不删
    try {
      if (!fs.existsSync(lockFile)) fs.renameSync(claimFile, lockFile);
    } catch { /* ignore：冲突保留 claim */ }
    return 'give-up';
  }
  try { fs.unlinkSync(claimFile); } catch { /* ignore */ }
  return 'reclaimed';
}

/** 自旋获取锁；超时抛 LockError('lock-timeout')；锁 IO 故障抛 LockError */
function acquire(lockFile) {
  cleanupClaims(lockFile); // 启动先 best-effort 回收上一轮遗留的死 / 损坏 claim
  for (let i = 0; i < LOCK_SPIN; i += 1) {
    let got;
    try { got = tryOpen(lockFile); } catch (err) { throw err; }
    if (!got.busy) return got.handle;
    const owner = readOwner(lockFile);
    if (owner && !pidAlive(owner.pid)) {
      const claimFile = `${lockFile}.claim-${crypto.randomBytes(6).toString('hex')}`;
      const verdict = reclaim(lockFile, claimFile);
      if (verdict === 'reclaimed') continue; // 抢到回收权：下一轮重新竞争
      if (verdict === 'give-up') cleanupClaims(lockFile); // 冲突放弃：顺带清其它死 claim，活 claim 保留
    }
    const until = Date.now() + Math.min(LOCK_RETRY_MS, 5 * (i + 1));
    while (Date.now() < until) { /* spin */ }
  }
  throw new LockError('lock-timeout');
}

/** 释放：token 不符不删他人锁；fd 关闭失败不影响 */
function release(lockFile, handle) {
  try { fs.closeSync(handle.fd); } catch { /* ignore */ }
  const owner = readOwner(lockFile);
  if (owner && owner.token === handle.token) {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

module.exports = { acquire, release, cleanupClaims, LockError };
