#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · M8-S2-02 thirdparty 账本接线复验（零第三方依赖，dev 夹具）：
 *  - 持久化模式：不经外部 tracker，走 callThirdparty 主路径，reserve/settle 落同一 provider 桶，
 *    reservedCalls 对账归零，default 桶不串账；
 *  - 未设 ledger env：复用 quota.singleton 同一实例，计数跨调用累积（不新建 Tracker）。
 * mock transport 离线，不触网；夹具 synthetic，不冒充 site-pass。末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const { thirdparty, quota, objects } = require(GATE);
const ledger = require(path.join(GATE, 'quota-ledger'));

const TENANT = 'synthetic-tenant';
const SAFE_TEXT = '一份脱敏后的项目纪要，请整理成三条待办，注明责任人与截止时间。';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}
function sealCwd() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-wire-')); }
function baseEnv(over = {}, cwd) {
  return {
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd || sealCwd(), ...over,
  };
}
function tpEnv(over = {}, cwd) {
  return baseEnv({
    S1A_GATE_TP_ENABLED: '1', S1A_GATE_TP_AUTHORIZED: '1', S1A_GATE_TP_API_KEY: 'dev-mock-key-local-9f3c',
    S1A_GATE_TP_BASE_URL: 'https://example.invalid/v1/chat/completions', S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev',
    S1A_GATE_TP_MODEL: 'mock-thirdparty', ...over,
  }, cwd);
}
function okTransport(tokens = 20) {
  return async () => ({
    status: 200,
    body: JSON.stringify({ model: 'mock-thirdparty', choices: [{ message: { content: '接线摘要：两条待办见占位记录。' } }], usage: { prompt_tokens: 6, completion_tokens: tokens - 6, total_tokens: tokens } }),
  });
}
function callArgs(env, trace, text, table, transport) {
  return { env, input: { tenant: TENANT, trace_id: trace }, result: { band: 'summarize', trace_id: trace }, text, table, transport };
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;

  await check('持久化账本：同桶对账，reservedCalls 归零，default 桶不串账', async () => {
    const ledgerFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-wire-')), 'quota.json');
    const env = tpEnv({ S1A_GATE_TP_PROVIDER_ADAPTER: 'moark', S1A_GATE_TP_QUOTA_LEDGER: ledgerFile, S1A_GATE_TP_CALL_BUDGET: '2', S1A_GATE_TP_TOKEN_BUDGET: '100' });
    const r1 = await thirdparty.callThirdparty(callArgs(env, 'gtrace-w1', SAFE_TEXT, table, okTransport(20)));
    const r2 = await thirdparty.callThirdparty(callArgs(env, 'gtrace-w2', SAFE_TEXT, table, okTransport(20)));
    assert.equal(r1.delivered, true);
    assert.equal(r2.delivered, true);
    const state = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    const moark = state.providers.moark;
    assert.ok(moark, '记账须落在 cfg.provider=moark 桶');
    assert.equal(moark.calls, 2);
    assert.equal(moark.tokens, 40);
    assert.equal(moark.reservedCalls, 0, '结算后预留调用数须归零');
    assert.equal(moark.reservedTokens, 0);
    assert.ok(!state.providers.default, 'default 桶不得串账');
  });

  await check('未设账本 env：复用共享单例，计数跨调用累积', async () => {
    quota.singleton._reset();
    const env = tpEnv({});
    const r1 = await thirdparty.callThirdparty(callArgs(env, 'gtrace-w3', SAFE_TEXT, table, okTransport(10)));
    const r2 = await thirdparty.callThirdparty(callArgs(env, 'gtrace-w4', SAFE_TEXT, table, okTransport(10)));
    assert.equal(r1.delivered, true);
    assert.equal(r2.delivered, true);
    assert.equal(quota.singleton.snapshot().calls, 2);
    assert.equal(ledger.openLedger(env, { quotaCfg: thirdparty.quotaConfig(env) }), quota.singleton);
    quota.singleton._reset();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
