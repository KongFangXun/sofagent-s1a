'use strict';

/**
 * 文件监听连接器：扫目录、按 realpath 白名单防越界、按内容算 digest。
 * File-watch connector: scan a directory, enforce a realpath whitelist, hash content.
 * 符号链接指向监听根之外 ⇒ 记一条 violation，绝不读、不建任务。
 * A symlink resolving outside the watch root becomes a violation: never read, never enqueue.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** 递归列出目录下所有非目录条目（含符号链接）/ list every non-directory entry */
function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

/** 真实路径是否落在监听根内 / is the resolved path inside the root */
function inside(real, root) {
  return real === root || real.startsWith(`${root}${path.sep}`);
}

/** 文件内容 sha256 / content digest of one file */
function digestOf(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 扫一个监听根，返回可入队条目与越界条目 / scan one root */
function scan(root) {
  const rootReal = fs.realpathSync(root);
  const result = { root: rootReal, entries: [], violations: [] };
  for (const file of walk(rootReal)) {
    let real;
    try {
      real = fs.realpathSync(file);
    } catch {
      result.violations.push({ path: file, reason: 'unreadable link' });
      continue;
    }
    if (!inside(real, rootReal)) {
      result.violations.push({ path: file, reason: 'outside watch root' });
      continue;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) continue;
    result.entries.push({
      path: real,
      rel: path.relative(rootReal, real),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      digest: digestOf(real),
    });
  }
  return result;
}

module.exports = { scan, inside, walk };
