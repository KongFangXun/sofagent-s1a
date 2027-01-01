#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · #9 持久化配额账本复验（零第三方依赖，dev-pass）：
 *  - 重启保留计数；并发预占不刷穿；超限拒；损坏 / 不可写 fail-closed（不回落内存态）；
 *  - 未设路径兼容既有内存态；落盘状态不含凭据 / 密钥字段。
 * 真实站点额度与合同仍 pending；本件为代码层 dev-pass 夹具验收。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const { FileLedger, BrokenLedger, openLedger } = require(path.join(GATE, 'quota-ledger'));
const quota = require(path.join(GATE, 'quota'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-ledger-'));
  return path.join(dir, 'quota.json');
}
function cfgOver(over = {}) {
  return quota.configFromEnv({
    S1A_GATE_ESCALATE_RATE_MAX: over.rateMax,
    S1A_GATE_ESCALATE_RATE_WINDOW_MS: over.windowMs,
    S1A_GATE_ESCALATE_CALL_BUDGET: over.callBudget,
    S1A_GATE_ESCALATE_TOKEN_BUDGET: over.tokenBudget,
  });
}

// 1. 重启保留计数：落账后重新装载，计数 / 预算快照一致
check('重启后计数保留（calls / tokens 不丢）', () => {
  const file = tmpFile();
  const a = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r1 = a.reserve('tenant-a', 12);
  assert.equal(r1.ok, true);
  a.settle('tenant-a', r1.reservation, { calls: 1, tokens: 10 });
  const r2 = a.reserve('tenant-a', 5);
  assert.equal(r2.ok, true);
  a.release('tenant-a', r2.reservation);
  // 模拟进程重启：同文件重新装载
  const b = FileLedger.open(file, cfgOver(), 'thirdparty');
  const snap = b.snapshot();
  assert.equal(snap.calls, 1);
  assert.equal(snap.tokens, 10);
  assert.equal(snap.persisted, true);
});

// 2. 并发预占不刷穿：rateMax=5，连占 20 次 ⇒ 仅 5 次放行，余 RATE_LIMITED
check('限流窗口并发预占不刷穿（rateMax=5，20 占 5 过）', () => {
  const file = tmpFile();
  const l = FileLedger.open(file, cfgOver({ rateMax: 5 }), 'thirdparty');
  let ok = 0; let rejected = 0;
  const reservations = [];
  for (let i = 0; i < 20; i += 1) {
    const r = l.reserve('tenant-b', 3);
    if (r.ok) { ok += 1; reservations.push(r.reservation); }
    else { rejected += 1; assert.equal(r.code, 'RATE_LIMITED'); }
  }
  assert.equal(ok, 5);
  assert.equal(rejected, 15);
  for (const res of reservations) l.settle('tenant-b', res, { calls: 1, tokens: 3 });
});

// 3. 调用 / token 预算用尽即拒
check('调用预算 / token 预算用尽 ⇒ 拒绝（不放宽）', () => {
  const file = tmpFile();
  const lc = FileLedger.open(file, cfgOver({ callBudget: 1 }), 'thirdparty');
  const r1 = lc.reserve('tenant-c', 1);
  assert.equal(r1.ok, true);
  lc.settle('tenant-c', r1.reservation, { calls: 1, tokens: 2 });
  assert.equal(lc.reserve('tenant-c', 1).code, 'CALL_BUDGET_EXHAUSTED');

  const fileT = tmpFile();
  const lt = FileLedger.open(fileT, cfgOver({ tokenBudget: 4 }), 'thirdparty');
  const t1 = lt.reserve('tenant-t', 4);
  assert.equal(t1.ok, true);
  lt.settle('tenant-t', t1.reservation, { calls: 1, tokens: 4 });
  assert.equal(lt.reserve('tenant-t', 1).code, 'TOKEN_BUDGET_EXHAUSTED');
});

// 3b. 拒绝路径不重写账本（M10 · A2）：预算耗尽拒绝 ⇒ 文件内容逐字节不变、mtime 不变
check('预算耗尽拒绝 ⇒ 账本文件内容与 mtime 不变（不重写同态）', () => {
  const file = tmpFile();
  const lc = FileLedger.open(file, cfgOver({ callBudget: 1 }), 'thirdparty');
  const r1 = lc.reserve('tenant-c', 1);
  assert.equal(r1.ok, true);
  lc.settle('tenant-c', r1.reservation, { calls: 1, tokens: 2 });
  const beforeRaw = fs.readFileSync(file);
  const beforeStat = fs.statSync(file);
  const r2 = lc.reserve('tenant-c', 1);
  assert.equal(r2.code, 'CALL_BUDGET_EXHAUSTED');
  assert.ok(beforeRaw.equals(fs.readFileSync(file)), '拒绝后账本内容须逐字节不变');
  assert.equal(fs.statSync(file).mtimeMs, beforeStat.mtimeMs, '拒绝后 mtime 须不变');
});

// 3c. RATE_LIMITED 拒绝 ⇒ 文件内容 / mtime 不变；成功 reserve 仍正常落账（旁证）
check('限流拒绝 ⇒ 账本文件内容与 mtime 不变；成功预留落账', () => {
  const file = tmpFile();
  const l = FileLedger.open(file, cfgOver({ rateMax: 1 }), 'thirdparty');
  const r1 = l.reserve('tenant-rl', 3);
  assert.equal(r1.ok, true);
  const beforeRaw = fs.readFileSync(file);
  const beforeStat = fs.statSync(file);
  const r2 = l.reserve('tenant-rl', 3);
  assert.equal(r2.code, 'RATE_LIMITED');
  assert.ok(beforeRaw.equals(fs.readFileSync(file)), '限流后账本内容须逐字节不变');
  assert.equal(fs.statSync(file).mtimeMs, beforeStat.mtimeMs, '限流后 mtime 须不变');
  l.settle('tenant-rl', r1.reservation, { calls: 1, tokens: 3 });
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.providers.thirdparty.calls, 1, '成功结算仍正常落账');
});

// 4. 损坏账本 fail-closed：坏 JSON / 坏形状 ⇒ BrokenLedger，预检 / 预占全拒
check('账本损坏 / 形状非法 ⇒ LEDGER_BROKEN 拒放行，不回落内存态', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{not-json');
  let l = openLedger({ S1A_GATE_TP_QUOTA_LEDGER: file }, { quotaCfg: cfgOver() });
  assert.ok(l instanceof BrokenLedger);
  assert.equal(l.reserve('x', 1).code, 'LEDGER_BROKEN');
  assert.equal(l.check('x').code, 'LEDGER_BROKEN');
  assert.equal(l.snapshot().broken, true);

  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: 'nope' }));
  l = openLedger({ S1A_GATE_TP_QUOTA_LEDGER: file }, { quotaCfg: cfgOver() });
  assert.ok(l instanceof BrokenLedger);
  assert.equal(l.reserve('x', 1).code, 'LEDGER_BROKEN');
});

// 5. 未设路径 ⇒ 复用既有进程内单例（与 M4 旧版等价；跨调用共享，不新建 Tracker）
check('未设 S1A_GATE_TP_QUOTA_LEDGER ⇒ 复用 quota.singleton，跨调用共享', () => {
  quota.singleton._reset();
  const l = openLedger({}, { quotaCfg: cfgOver() });
  assert.ok(!(l instanceof BrokenLedger));
  assert.equal(l, quota.singleton, '未设路径须返回共享单例，不新建内存 Tracker');
  const r = l.reserve('tenant-m', 2);
  assert.equal(r.ok, true);
  l.settle('tenant-m', r.reservation, { calls: 1, tokens: 2 });
  assert.equal(l.snapshot().persisted, undefined);
  // 再次 openLedger 仍取同一实例，计数共享
  const l2 = openLedger({});
  assert.equal(l2, quota.singleton);
  assert.equal(l2.snapshot().calls, 1);
  quota.singleton._reset();
});

// 5b. 陈旧锁回收：持锁 PID 已退出 ⇒ 原子抢占回收，后续预占不被阻塞
check('陈旧锁（持锁 PID 已退出）⇒ 回收后预占放行', () => {
  const file = tmpFile();
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  // 陈旧 owner：不存在的 PID + 旧 token（M9 · O-2 原子锁格式）
  fs.writeFileSync(l.lockFile, JSON.stringify({ pid: 999999999, token: 'stale-old', createdAt: 1, startedAt: 1 }));
  const r = l.reserve('tenant-stale', 1);
  assert.equal(r.ok, true);
  l.settle('tenant-stale', r.reservation, { calls: 1, tokens: 1 });
  assert.ok(!fs.existsSync(l.lockFile), '用毕锁文件应释放');
});

// 5c. 不可写目录 fail-closed（M9 · O-1）：写 / 锁失败收口 LEDGER_BROKEN，不抛泛化异常、
// 不静默清零、旧计数不变、不回落内存态
check('账本目录不可写 ⇒ LEDGER_BROKEN，不静默落账、旧计数不变', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m9-ro-'));
  const roFile = path.join(dir, 'quota.json');
  const l = FileLedger.open(roFile, cfgOver(), 'thirdparty');
  const r0 = l.reserve('tenant-ro', 4);
  assert.equal(r0.ok, true);
  l.settle('tenant-ro', r0.reservation, { calls: 1, tokens: 4 });
  fs.chmodSync(dir, 0o500);
  let threw = false;
  let r;
  try { r = l.reserve('tenant-ro', 1); } catch { threw = true; }
  fs.chmodSync(dir, 0o700);
  assert.equal(threw, false, '不可写目录不得抛泛化异常');
  assert.equal(r.code, 'LEDGER_BROKEN');
  const onDisk = JSON.parse(fs.readFileSync(roFile, 'utf8'));
  const pv = onDisk.providers.thirdparty;
  assert.equal(pv.calls, 1, '旧计数不得被静默清零 / 覆盖');
  assert.equal(pv.tokens, 4);
  assert.equal(l.snapshot().broken, true);
});

// 6. 落盘状态不含凭据 / 密钥字段，也不回显 secret 串
check('账本落盘 JSON 不含 key / secret 字段与凭据值', () => {
  const file = tmpFile();
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r = l.reserve('tenant-s', 4);
  l.settle('tenant-s', r.reservation, { calls: 1, tokens: 7 });
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  const serialized = JSON.stringify(parsed);
  for (const banned of ['api_key', 'apiKey', 'secret', 'password', 'authorization', 'Bearer']) {
    assert.ok(!serialized.toLowerCase().includes(banned), `落盘不得含 ${banned}`);
  }
  // `tokens` 为合法预算计数字段，不在凭据禁含列
  assert.ok('tokens' in parsed.providers.thirdparty);
  assert.ok(Number.isInteger(parsed.providers.thirdparty.calls));
});

// 7. provider 维度隔离：不同 provider 窗口 / 计数互不串账
check('provider 维度隔离：A 限流不影响 B', () => {
  const file = tmpFile();
  const la = FileLedger.open(file, cfgOver({ rateMax: 1 }), 'provider-a');
  const lb = FileLedger.open(file, cfgOver({ rateMax: 1 }), 'provider-b');
  assert.equal(la.reserve('tenant-z', 1).ok, true);
  assert.equal(la.reserve('tenant-z', 1).code, 'RATE_LIMITED');
  assert.equal(lb.reserve('tenant-z', 1).ok, true);
});

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
