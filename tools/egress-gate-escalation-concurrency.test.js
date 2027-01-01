#!/usr/bin/env node
'use strict';
/**
 * RP-17 M4 · R1-M4-01 并发竞态回归（零第三方依赖）：plan 段同步预占槽位后，
 * 并发 N 路在 rateMax=1 / callBudget=1 / tokenBudget 限额下只放行限额内数量，
 * 其余拒绝回退且不留成功痕；调用数 / token 总额不越界。
 * 夹具 synthetic/dev-pass；注入回环桩传输，不冒充真链 / site-pass。末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const { redact, objects, escalate, quota } = require(GATE);

const TENANT = 'synthetic-tenant';
const TRACE = 'gtrace-m4-conc-0001';
const INPUT = { tenant: TENANT, payload: '升级链并发样本', target: 'dev', purpose: 'dev-pass' };
const SAFE_TEXT = '一份脱敏后的项目纪要，请整理成三条待办，注明责任人与截止时间。';
const SHORT_TEXT = '整理纪要。';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function sealCwd() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m4-conc-')); }

function baseEnv(over = {}, cwd) {
  return {
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd || sealCwd(), ...over,
  };
}

function escEnv(portPlaceholder, over = {}, cwd) {
  return baseEnv({
    S1A_GATE_ESCALATE: '1', S1A_M3_AUTHORIZED: '1',
    S1A_GATE_ESCALATE_KEY: 'dev-mock-key-local',
    S1A_GATE_ESCALATE_URL: 'http://127.0.0.1:1/v1/chat/completions',
    S1A_GATE_ESCALATE_MODEL: 'mock-cloud', ...over,
  }, cwd);
}

function resultFor(band, rewrite, text) {
  return { band, text, trace_id: TRACE, rewrite, reasons: [], evidence: { level: 'dev-pass' }, provider: 'stub' };
}

function planOnce(env, table, text, tracker) {
  return escalate.plan({
    input: INPUT, env, result: resultFor('summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT', enabled: true }, text),
    text, table, tracker,
  });
}

/** 注入桩传输：记录出站请求，回 200 成功回执；usage 可注入小用量以锁定 token 预算 */
function stubTransport(captured, replyBody) {
  return async () => {
    captured.push(1);
    return { status: 200, body: JSON.stringify(replyBody || {
      model: 'mock-cloud', choices: [{ message: { content: '云端摘要：三条待办见占位记录。' } }],
      usage: { prompt_tokens: 3, completion_tokens: 15 },
    }) };
  };
}

/** 并发两段式：plan 同步预占 → run 经桩传输回包；未过 plan 闸的直接返回计划件 */
function concurrentOnce(env, table, text, tracker, captured, replyBody) {
  const p = planOnce(env, table, text, tracker);
  if (!p.eligible) return Promise.resolve(p);
  return escalate.run(p.request, { env, input: INPUT, table, tracker, transport: stubTransport(captured, replyBody) });
}

/** 一组并发回归：限额配置 / 拒绝码 / 文本 / 回执用量 / 期望放行数 */
const CASES = [
  {
    label: 'rateMax=1', over: { S1A_GATE_ESCALATE_RATE_MAX: '1' }, code: 'RATE_LIMITED',
    text: SAFE_TEXT, reply: null, expectTokens: Infinity,
  },
  {
    label: 'callBudget=1', over: { S1A_GATE_ESCALATE_CALL_BUDGET: '1' }, code: 'CALL_BUDGET_EXHAUSTED',
    text: SAFE_TEXT, reply: null, expectTokens: Infinity,
  },
  {
    label: 'tokenBudget=5', over: { S1A_GATE_ESCALATE_TOKEN_BUDGET: '5' }, code: 'TOKEN_BUDGET_EXHAUSTED',
    text: SHORT_TEXT,
    reply: { model: 'mock-cloud', choices: [{ message: { content: '摘要。' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } },
    expectTokens: 5,
  },
];

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;
  const N = 5;

  for (const c of CASES) {
    await check(`并发竞态：${c.label} 并发 ${N} 路 ⇒ 仅 1 路放行，余 ${c.code}，计数不越界`, async () => {
      const env = escEnv(0, c.over);
      const tracker = new quota.Tracker(quota.configFromEnv(env));
      const captured = [];
      const cs = await Promise.all(Array.from({ length: N }, () => concurrentOnce(env, table, c.text, tracker, captured, c.reply)));
      const ok = cs.filter((r) => r && r.escalated).length;
      assert.equal(ok, 1, `放行数应为 1，实测 ${ok}`);
      assert.equal(captured.length, 1, '桩收到请求数应为 1');
      assert.equal(tracker.calls, 1, '调用计数应为 1');
      assert.ok(tracker.tokens <= c.expectTokens, `token 总额 ${tracker.tokens} 越界（限额 ${c.expectTokens}）`);
      const rejected = cs.filter((r) => !r.escalated);
      assert.equal(rejected.length, N - 1, '拒绝路数应为 4');
      assert.ok(rejected.every((r) => r.info.code === c.code), `拒绝码不符：${rejected.map((r) => r.info.code).join(',')}`);
    });
  }

  // 失败回退不消耗预留：并发失败路释放预留，同窗口其余路仍受三档限额约束（多退少补口径）
  await check('失败回退释放预留：并发 5 路全 502 ⇒ 调用计数 5、token 0，不留成功痕', async () => {
    const env = escEnv(0, { S1A_GATE_ESCALATE_RATE_MAX: '5', S1A_GATE_ESCALATE_CALL_BUDGET: '5' });
    const tracker = new quota.Tracker(quota.configFromEnv(env));
    const badTransport = async () => ({ status: 502, body: 'boom' });
    const cs = await Promise.all(Array.from({ length: 5 }, () => {
      const p = planOnce(env, table, SAFE_TEXT, tracker);
      if (!p.eligible) return Promise.resolve(p);
      return escalate.run(p.request, { env, input: INPUT, table, tracker, transport: badTransport });
    }));
    assert.equal(cs.filter((r) => r && r.escalated).length, 0);
    assert.equal(tracker.calls, 5);
    assert.equal(tracker.tokens, 0);
    assert.equal(tracker.reservedCalls, 0, '预留槽位应全部释放');
    assert.equal(tracker.reservedTokens, 0, '预留 token 应全部释放');
  });

  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
