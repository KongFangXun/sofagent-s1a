#!/usr/bin/env node
'use strict';
/**
 * RP-17 M5 · E13 全链审计贯通复验（零第三方依赖）：
 * 出域 / 升级 / 回流 / 第三方四类事件同一 trace_id 贯通；事件含 band / 判据版本 / provider /
 * 结果类别；seal 8 键闭集。本件为 mock / 本机 CLI 链路 dev-pass；生产真链以部署环境复核为准。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const seal = require(path.join(GATE, 'seal'));
const { recordEscalationEvent } = require(path.join(GATE, 'escalate-seal'));
const { recordInboundEvent } = require(path.join(GATE, 'inbound-seal'));
const { recordThirdpartyEvent } = require(path.join(GATE, 'thirdparty-seal'));

const TENANT = 'synthetic-tenant';
const TRACE = 'gtrace-m5-audit-0001';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function readTrail(cwd) {
  const file = path.join(cwd, '.seal', 'trail.jsonl');
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => { const ev = JSON.parse(line); if (typeof ev.detail === 'string') ev.detail = JSON.parse(ev.detail); return ev; });
}

async function main() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m5-audit-'));
  const env = { S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd };
  const input = { tenant: TENANT, payload: 'audit', target: 'dev', purpose: 'dev-pass' };

  // 四类事件各落一条，同一 trace_id
  seal.recordGateEvent({
    env, input,
    result: { trace_id: TRACE, band: 'strip', criteriaVersion: 'v1-dev', objectsVersion: 1, provider: 'stub', evidence: { level: 'dev-pass' } },
  });
  recordEscalationEvent({ env, input, info: { trace_id: TRACE, band: 'strip', outcome: 'success', code: 'OK', provider: 'mock', usage: { calls: 1, tokens: 8 } } });
  recordInboundEvent({ env, input, info: { trace_id: TRACE, tenant: TENANT, verdict: 'pass', outcome: 'pass', band: 'strip', criteriaVersion: 'v1-dev', safetyClass: 'clean', checks: [], provider: 'local-gate' } });
  recordThirdpartyEvent({ env, input, info: { trace_id: TRACE, band: 'strip', outcome: 'success', code: 'OK', criteriaVersion: 'v1-dev', provider: 'openai-compatible', endpoint: 'https://api.example.com/v1', contract: 'synthetic-dev', usage: { calls: 1, tokens: 8 } } });

  await check('四类事件齐备：gate:egress / escalate / inbound / thirdparty', () => {
    const ev = readTrail(cwd);
    const ids = ev.map((e) => e.ruleId).sort();
    assert.deepEqual(ids, ['gate:egress', 'gate:escalate', 'gate:inbound', 'gate:thirdparty']);
  });

  await check('trace_id 贯通：四类事件 subject 与 detail.trace_id 同一值', () => {
    for (const e of readTrail(cwd)) {
      assert.equal(e.subject, TRACE);
      assert.equal(e.detail.trace_id, TRACE);
    }
  });

  await check('事件字段齐备：band / 判据版本 / provider / 结果类别', () => {
    const ev = readTrail(cwd);
    const egress = ev.find((e) => e.ruleId === 'gate:egress');
    assert.ok(egress.detail.band);
    assert.ok(egress.detail.criteriaVersion);
    assert.ok(egress.detail.provider);
    const escal = ev.find((e) => e.ruleId === 'gate:escalate');
    assert.ok(escal.detail.band); assert.ok(escal.detail.provider); assert.ok(escal.detail.outcome);
    const inbound = ev.find((e) => e.ruleId === 'gate:inbound');
    assert.ok(inbound.detail.band);
    assert.ok(inbound.detail.criteriaVersion);
    assert.ok(inbound.detail.provider);
    assert.ok(inbound.detail.verdict);
    assert.ok(inbound.detail.outcome);
    const tp = ev.find((e) => e.ruleId === 'gate:thirdparty');
    assert.ok(tp.detail.band);
    assert.ok(tp.detail.criteriaVersion);
    assert.ok(tp.detail.provider); assert.ok(tp.detail.outcome); assert.ok(tp.detail.endpoint);
  });

  await check('8 键闭集：提交事件键均在 EVENT_KEYS 内，taskId=tenant（seal 落链追加键除外）', () => {
    const sealManaged = new Set(['ts', 'seq', 'prevHash', 'hashVersion', 'envFingerprint']);
    for (const e of readTrail(cwd)) {
      for (const key of Object.keys(e)) {
        if (sealManaged.has(key)) continue;
        assert.ok(seal.EVENT_KEYS.has(key), `越界键 ${key}`);
      }
      assert.equal(e.taskId, TENANT);
    }
  });

  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
