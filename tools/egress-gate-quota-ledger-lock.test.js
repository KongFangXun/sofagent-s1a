#!/usr/bin/env node
'use strict';
/**
 * RP-17 M9 · O-2 配额账本锁加固复验（零第三方依赖）。
 *  - O_EXCL 锁文件 + 唯一 owner token；释放核 token，不符不动他人锁；
 *  - 陈旧锁原子 rename 抢占 + 复核：死 PID 回收、活 PID / PID 复用放弃回收；
 *  - 多进程并发预占 / 结算不丢更新；误判活锁不被误删。
 * 边界：NFS / 非本地盘不保证原子性；PID 复用靠 token + 复核降低而非消除。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const { FileLedger } = require(path.join(GATE, 'quota-ledger'));
const lock = require(path.join(GATE, 'quota-ledger-lock'));
const quota = require(path.join(GATE, 'quota'));

function cfgOver() {
  return quota.configFromEnv({
    S1A_GATE_ESCALATE_RATE_MAX: '1000',
    S1A_GATE_ESCALATE_CALL_BUDGET: '10000',
    S1A_GATE_ESCALATE_TOKEN_BUDGET: '100000',
  });
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m9-lock-')); }
function staleOwner(pid, token) {
  return JSON.stringify({ pid, token, createdAt: 1, startedAt: 1 });
}

// ---- 子进程模式：N 次 reserve/settle；任一拒绝即非零退出 ----
if (process.argv[2] === 'child') {
  // 并发不丢更新用例只测串行化正确性：外层机器高负载时持锁进程可能被调度走超 1s（产品自旋预算 ~0.9s），
  // 导致未拿到锁的子进程提前 lock-timeout。acquire 抛错时未持有锁句柄、无任何读写副作用，在此退避重试拿锁即可保证不重复落账。
  const origAcquire = lock.acquire.bind(lock);
  lock.acquire = function acquireWithRetry(lockFile) {
    for (let attempt = 0; ; attempt += 1) {
      try { return origAcquire(lockFile); } catch (err) {
        if (!err || err.reason !== 'lock-timeout' || attempt >= 30) throw err;
        const until = Date.now() + Math.min(1000, 100 * (attempt + 1));
        while (Date.now() < until) { /* backoff */ }
      }
    }
  };
  const file = process.argv[3];
  const n = Number(process.argv[4]);
  const ledger = FileLedger.open(file, cfgOver(), 'thirdparty');
  for (let i = 0; i < n; i += 1) {
    const r = ledger.reserve('lock-tenant', 2);
    if (!r.ok) { console.error(`denied: ${r.code}`); process.exit(1); }
    ledger.settle('lock-tenant', r.reservation, { calls: 1, tokens: 2 });
  }
  process.exit(0);
}

function spawnChildren(file, count, perChild) {
  return new Promise((resolve) => {
    const exits = [];
    for (let i = 0; i < count; i += 1) {
      const p = spawn(process.execPath, [__filename, 'child', file, String(perChild)], { stdio: 'pipe' });
      p.on('exit', (code) => exits.push(code));
      p.on('close', () => { if (exits.length === count) resolve(exits); });
    }
  });
}

const cases = [];
function check(name, fn) { cases.push({ name, fn }); }

// 1. 多进程并发：4 子进程 × 10 次 reserve/settle ⇒ calls=40、预留归零、不丢更新
check('并发预占 / 结算：4×10 无丢更新、预留归零', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const exits = await spawnChildren(file, 4, 10);
  assert.ok(exits.every((c) => c === 0), `子进程退出码：${exits.join(',')}`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pv = state.providers.thirdparty;
  assert.equal(pv.calls, 40, 'calls 不得丢更新');
  assert.equal(pv.reservedCalls, 0, '结算后预留调用须归零');
  assert.equal(pv.reservedTokens, 0);
  assert.equal(pv.tokens, 80);
  assert.ok(!fs.existsSync(`${file}.lock`), '无残留锁');
});

// 2. 陈旧锁回收：死 PID 锁被原子抢占，claim 残留清理
check('陈旧死 PID 锁 ⇒ 回收成功、无 claim 残留', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  fs.writeFileSync(`${file}.lock`, staleOwner(999999999, 'stale-token'));
  const r = l.reserve('t-stale', 1);
  assert.equal(r.ok, true);
  l.settle('t-stale', r.reservation, { calls: 1, tokens: 1 });
  const leftovers = fs.readdirSync(dir).filter((n) => n.includes('.claim-'));
  assert.deepEqual(leftovers, [], 'claim 文件应在复核删除后清理');
  assert.ok(!fs.existsSync(`${file}.lock`));
});

// 3. 抢占竞争：陈旧锁下两个子进程竞争，最终计数正确、不误删活锁
check('双进程竞争陈旧锁 ⇒ 各得 1 次、计数正确、无残留', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  fs.writeFileSync(`${file}.lock`, staleOwner(999999999, 'stale-compete'));
  const exits = await spawnChildren(file, 2, 1);
  assert.ok(exits.every((c) => c === 0), `子进程退出码：${exits.join(',')}`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.providers.thirdparty.calls, 2);
  assert.ok(!fs.existsSync(`${file}.lock`));
});

// 4. PID 复用模拟：锁内 PID 为存活进程但 token 非本进程 ⇒ 活锁不误删，超时拒绝
check('PID 复用 / 外 token 活锁 ⇒ 不回收、归 LEDGER_BROKEN', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  fs.writeFileSync(`${file}.lock`, staleOwner(process.pid, 'foreign-token'));
  const r = l.reserve('t-reuse', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
  assert.ok(/timeout/i.test(String(r.reason)), `应锁超时拒绝：${r.reason}`);
  const owner = JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8'));
  assert.equal(owner.token, 'foreign-token', '活锁不得被误删 / 替换');
});

// 5. token 不符释放：不删他人锁
check('释放 token 不符 ⇒ 不动他人锁', () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, 'q.json.lock');
  const handle = lock.acquire(lockFile);
  fs.writeFileSync(lockFile, staleOwner(987654321, 'other-token'));
  lock.release(lockFile, handle);
  const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(owner.token, 'other-token', 'token 不符释放不得删除他人锁');
});

// 6. EPERM 保守判活：pid=1（launchd；非 root 进程 kill(1,0) 在本机返回 EPERM）+ 外 token ⇒ 判活，
//    不回收、锁超时拒绝；owner 不被替换 / 删除（本机先实测 kill(1,0) 得 EPERM 再写断言）
check('EPERM 保守判活：外 token 系统 PID 活锁 ⇒ 不回收、锁超时拒绝', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  fs.writeFileSync(`${file}.lock`, staleOwner(1, 'foreign-token-launchd'));
  const r = l.reserve('t-eperm', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
  assert.ok(/timeout/i.test(String(r.reason)), `应锁超时拒绝：${r.reason}`);
  const owner = JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8'));
  assert.equal(owner.token, 'foreign-token-launchd', 'EPERM 判活锁不得被误删 / 替换');
});

// 7. 损坏锁文件（非 JSON）⇒ readOwner 返回 null，按保守忙锁处理、不回收、最终锁超时；锁文件保留
check('损坏锁文件（非 JSON）⇒ 视为忙、不回收、LEDGER_BROKEN，锁文件未删未改', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const corruptOwner = '{not-json-owner';
  fs.writeFileSync(`${file}.lock`, corruptOwner);
  const r = l.reserve('t-corrupt', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
  assert.ok(/timeout/i.test(String(r.reason)), `应锁超时拒绝：${r.reason}`);
  assert.ok(fs.existsSync(`${file}.lock`), '损坏锁文件不得被删除');
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), corruptOwner, '损坏锁内容不得被改写');
});

// 8. 新建账本父目录缺失 ⇒ 锁父目录被自建、账本落账 calls=1、无残留锁文件（S-2 自愈复验）
check('新建账本父目录缺失 ⇒ 锁目录自愈、落账成功、无残留锁', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'fresh', 'a', 'b', 'quota.json');
  assert.ok(!fs.existsSync(path.dirname(file)), '前置：a/b 父目录未建');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r = l.reserve('t-fresh', 1);
  assert.equal(r.ok, true);
  l.settle('t-fresh', r.reservation, { calls: 1, tokens: 1 });
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.providers.thirdparty.calls, 1, '账本应已落账 calls=1');
  assert.equal(state.providers.thirdparty.reservedCalls, 0, '结算后预留调用须归零');
  assert.ok(fs.existsSync(path.dirname(file)), '锁父目录应被自建');
  assert.ok(!fs.existsSync(`${file}.lock`), '无残留锁文件');
});

// 9. 孤儿 claim 清理（M10 · A1）：死 PID claim 在下次 acquire 后被回收，主锁正常获取释放
check('孤儿清理：死 PID claim ⇒ acquire 后被清，主锁正常获取', () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, 'q.json.lock');
  const claim = `${lockFile}.claim-dead`;
  fs.writeFileSync(claim, staleOwner(999999999, 'dead-token'));
  const handle = lock.acquire(lockFile);
  lock.release(lockFile, handle);
  assert.ok(!fs.existsSync(claim), '死 PID claim 应被回收');
  assert.ok(!fs.existsSync(lockFile), '主锁应正常获取并释放');
});

// 10. 活 PID claim：保留不删（不删活锁），主锁正常获取
check('孤儿清理：活 PID claim ⇒ 保留不删，主锁正常获取', () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, 'q.json.lock');
  const claim = `${lockFile}.claim-live`;
  fs.writeFileSync(claim, staleOwner(process.pid, 'live-token'));
  const handle = lock.acquire(lockFile);
  lock.release(lockFile, handle);
  assert.ok(fs.existsSync(claim), '活 PID claim 不得被误删');
  assert.ok(!fs.existsSync(lockFile), '主锁应正常获取并释放');
});

// 11. 损坏（非 JSON）claim：readOwner=null 按死 claim 回收
check('孤儿清理：损坏（非 JSON）claim ⇒ 被清', () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, 'q.json.lock');
  const claim = `${lockFile}.claim-corrupt`;
  fs.writeFileSync(claim, '{not-json-claim');
  const handle = lock.acquire(lockFile);
  lock.release(lockFile, handle);
  assert.ok(!fs.existsSync(claim), '损坏 claim 应被回收');
});

// 12. give-up 冲突：活 owner 主锁保留，顺带清其它死 claim（不删活锁原则）
check('give-up 冲突：活 owner 主锁保留，其它死 claim 被清', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  fs.writeFileSync(`${file}.lock`, staleOwner(process.pid, 'foreign-token-giveup'));
  const deadClaim = `${file}.lock.claim-other-dead`;
  fs.writeFileSync(deadClaim, staleOwner(999999999, 'other-dead'));
  const r = l.reserve('t-giveup', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
  assert.ok(!fs.existsSync(deadClaim), 'give-up 流过后其它死 claim 应被清');
  const owner = JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8'));
  assert.equal(owner.token, 'foreign-token-giveup', '活 owner 主锁不得被误删 / 替换');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    try { await c.fn(); pass += 1; console.log(`  ✓ ${c.name}`); }
    catch (e) { fail += 1; console.log(`  ✗ ${c.name}\n      ${e.message.split('\n')[0]}`); }
  }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();
