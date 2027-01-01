#!/usr/bin/env node
'use strict';
/**
 * RP-17 M9 · O-1 持久化账本运行期 I/O 故障收口（fail-closed，零第三方依赖）。
 *  - 运行期目录消失 / 坏 JSON / 读失败 / 写失败 ⇒ LEDGER_BROKEN，不抛泛化异常；
 *  - 粘性 broken：后续决策 / 记账调用不再触盘，连续拒绝；snapshot 不抛且标 broken；
 *  - settle / release / record 故障变 no-op，不静默清零、不回落内存态。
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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m9-broken-')); }
function cfgOver(over = {}) {
  return quota.configFromEnv({
    S1A_GATE_ESCALATE_RATE_MAX: over.rateMax,
    S1A_GATE_ESCALATE_RATE_WINDOW_MS: over.windowMs,
    S1A_GATE_ESCALATE_CALL_BUDGET: over.callBudget,
    S1A_GATE_ESCALATE_TOKEN_BUDGET: over.tokenBudget,
  });
}

// 1. 运行期账本父目录被删 ⇒ 后续 reserve/check 收口 LEDGER_BROKEN，不外抛
check('运行期目录消失 ⇒ LEDGER_BROKEN，不抛泛化异常', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-vanish', 3);
  assert.equal(r0.ok, true);
  l.settle('t-vanish', r0.reservation, { calls: 1, tokens: 3 });
  fs.rmSync(dir, { recursive: true, force: true });
  let threw = false;
  let r;
  try { r = l.reserve('t-vanish', 1); } catch { threw = true; }
  assert.equal(threw, false);
  assert.equal(r.code, 'LEDGER_BROKEN');
  assert.ok(/vanished|lock-io|access|disk/i.test(String(r.reason)), `reason 应短明：${r.reason}`);
});

// 2. 运行期账本被外部改成坏 JSON ⇒ LEDGER_BROKEN，不静默沿用旧内存态
check('运行期坏 JSON ⇒ LEDGER_BROKEN，不沿用旧态', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-json', 2);
  assert.equal(r0.ok, true);
  l.settle('t-json', r0.reservation, { calls: 1, tokens: 2 });
  fs.writeFileSync(file, '{not-json');
  let threw = false;
  let r;
  try { r = l.reserve('t-json', 1); } catch { threw = true; }
  assert.equal(threw, false);
  assert.equal(r.code, 'LEDGER_BROKEN');
});

// 3. 坏账形状（运行期被改成非法计数）⇒ LEDGER_BROKEN
check('运行期状态非法 ⇒ LEDGER_BROKEN', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  l.reserve('t-shape', 2);
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { thirdparty: { calls: -5 } } }));
  const r = l.reserve('t-shape', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
});

// 4. 粘性 broken：连续三次决策调用全拒，不再触盘；snapshot 不抛且标 broken
check('粘性 broken：连续拒绝、snapshot 不抛、不再触盘', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-sticky', 2);
  assert.equal(r0.ok, true);
  l.settle('t-sticky', r0.reservation, { calls: 1, tokens: 2 });
  fs.rmSync(dir, { recursive: true, force: true });
  for (let i = 0; i < 3; i += 1) {
    const a = l.reserve('t-sticky', 1);
    const b = l.check('t-sticky');
    assert.equal(a.code, 'LEDGER_BROKEN');
    assert.equal(b.code, 'LEDGER_BROKEN');
  }
  let snap;
  let threw = false;
  try { snap = l.snapshot(); } catch { threw = true; }
  assert.equal(threw, false);
  assert.equal(snap.persisted, false);
  assert.equal(snap.broken, true);
});

// 5. settle / release / record 故障时 no-op 不抛错
check('settle / release / record 故障 no-op，不外抛', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-noop', 2);
  l.settle('t-noop', r0.reservation, { calls: 1, tokens: 2 });
  fs.rmSync(dir, { recursive: true, force: true });
  let threw = false;
  try {
    l.settle('t-noop', r0.reservation, { calls: 1, tokens: 1 });
    l.release('t-noop', r0.reservation);
    l.record('t-noop', { calls: 1, tokens: 1 });
  } catch { threw = true; }
  assert.equal(threw, false);
  assert.equal(l.broken, true);
});

// 6. openLedger 装载期坏件仍是 BrokenLedger；消费方读 res.ok/code 路径不变
check('装载期坏件 ⇒ BrokenLedger，兼容既有消费方', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, '{bad');
  const l = openLedger({ S1A_GATE_TP_QUOTA_LEDGER: file }, { quotaCfg: cfgOver() });
  assert.equal(l.reserve('x', 1).ok, false);
  assert.equal(l.reserve('x', 1).code, 'LEDGER_BROKEN');
  assert.equal(l.snapshot().broken, true);
});

// 7. 写失败变体：`.tmp` 被预先建成目录 ⇒ writeFileSync 失败收口 LEDGER_BROKEN，不抛、旧计数不变
check('写失败（tmp 占位为目录）⇒ LEDGER_BROKEN，不抛、旧计数不变', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-tmpdir', 2);
  assert.equal(r0.ok, true);
  l.settle('t-tmpdir', r0.reservation, { calls: 1, tokens: 2 });
  fs.mkdirSync(`${file}.tmp`); // 占位 tmp 为目录：写落盘被 EISDIR 拒绝
  let threw = false;
  let r;
  try { r = l.reserve('t-tmpdir', 1); } catch { threw = true; }
  assert.equal(threw, false);
  assert.equal(r.code, 'LEDGER_BROKEN');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pv = onDisk.providers.thirdparty;
  assert.equal(pv.calls, 1, '旧计数不得被覆盖');
  assert.equal(pv.tokens, 2);
  assert.equal(l.snapshot().broken, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 8. 写失败变体：账本父目录只读后 ⇒ reserve 收口 LEDGER_BROKEN，不抛、旧计数不变、snapshot broken；
//    try/finally 恢复权限并清理临时目录（S-1 独立夹具；旧套件 5c 为同路径旁证）
check('账本父目录只读 ⇒ LEDGER_BROKEN，不抛、旧计数不变、权限可恢复', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-ro', 3);
  assert.equal(r0.ok, true);
  l.settle('t-ro', r0.reservation, { calls: 1, tokens: 3 });
  let r;
  try {
    fs.chmodSync(dir, 0o500);
    let threw = false;
    try { r = l.reserve('t-ro', 1); } catch { threw = true; }
    assert.equal(threw, false, '只读目录不得抛泛化异常');
    assert.equal(r.code, 'LEDGER_BROKEN');
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(l.snapshot().broken, true);
});

// 9. 装载期坏 windows 槽位形状（M10 · A3）：null / 数字 / count 负 / pending 非整数 / until 非有限 /
//    缺 until / until 负 / count 负数字符串 ⇒ openLedger 返 BrokenLedger，预检 / 预占全拒
const badSlotCases = [
  ['null 槽位', { windows: { t: null } }],
  ['数字槽位', { windows: { t: 5 } }],
  ['count 负数', { windows: { t: { count: -1, pending: 0, until: 1000 } } }],
  ['pending 非整数', { windows: { t: { count: 0, pending: 'x', until: 1000 } } }],
  ['until 非有限', { windows: { t: { count: 0, pending: 0, until: NaN } } }],
  ['缺 until 字段', { windows: { t: { count: 0, pending: 0 } } }],
  ['until 负数', { windows: { t: { count: 0, pending: 0, until: -1 } } }],
  ['count 负数字符串', { windows: { t: { count: '-1', pending: 0, until: 1000 } } }],
];
for (const [name, slotPart] of badSlotCases) {
  check(`装载期坏槽位（${name}）⇒ BrokenLedger`, () => {
    const dir = tmpDir();
    const file = path.join(dir, 'bad-slot.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1, providers: { thirdparty: { calls: 1, tokens: 2, reservedCalls: 0, reservedTokens: 0, ...slotPart } },
    }));
    const l = openLedger({ S1A_GATE_TP_QUOTA_LEDGER: file }, { quotaCfg: cfgOver() });
    assert.ok(l instanceof BrokenLedger, `${name} 应装载失败`);
    assert.equal(l.reserve('x', 1).code, 'LEDGER_BROKEN');
  });
}

// 10. 运行期外部改坏 windows 槽位 ⇒ reserve 收口 LEDGER_BROKEN（不沿用旧内存态）
check('运行期坏槽位 ⇒ LEDGER_BROKEN', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'quota.json');
  const l = FileLedger.open(file, cfgOver(), 'thirdparty');
  const r0 = l.reserve('t-slot', 2);
  assert.equal(r0.ok, true);
  l.settle('t-slot', r0.reservation, { calls: 1, tokens: 2 });
  fs.writeFileSync(file, JSON.stringify({
    version: 1, providers: { thirdparty: {
      calls: 1, tokens: 2, reservedCalls: 0, reservedTokens: 0,
      windows: { t: { count: -3, pending: 0, until: 1000 } },
    } },
  }));
  const r = l.reserve('t-slot', 1);
  assert.equal(r.code, 'LEDGER_BROKEN');
});

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
