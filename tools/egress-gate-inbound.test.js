#!/usr/bin/env node
'use strict';
/**
 * RP-17 M5 · 回流闸门与交付适配复验（E10 / E6 / E13，零第三方依赖）：
 * 通过样本进安全信封交付；未通过样本丢弃并记 gate:inbound 事件；留痕未入链不放行；
 * 信封禁含业务答案字段；三道检测对照集（反向匹配 / 注入 / 跨租户）。夹具 synthetic/dev-pass；
 * seal 为本机 CLI 桩链路，不冒充生产真链 site-pass。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const { inbound, envelope, redact, objects } = require(GATE);

const TENANT = 'synthetic-tenant';
const TRACE = 'gtrace-m5-inbound-0001';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function sealCwd() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m5-inbound-')); }

function baseEnv(over = {}, cwd) {
  return {
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd || sealCwd(), ...over,
  };
}

function readEvents(cwd, ruleId) {
  const file = path.join(cwd, '.seal', 'trail.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => { const ev = JSON.parse(line); if (typeof ev.detail === 'string') ev.detail = JSON.parse(ev.detail); return ev; })
    .filter((e) => e.ruleId === ruleId);
}

function runCheck(env, sample, table) {
  return inbound.checkInbound({
    tenant: sample.tenant || TENANT, trace_id: TRACE, text: sample.text,
    expectedTenant: TENANT, table,
  }, env);
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;
  const fixture = JSON.parse(fs.readFileSync(path.join(FIX, 'inbound', 'samples.json'), 'utf8'));

  // 1. clean 正例：三道全过，安全信封交付，留痕贯通
  await check('clean 正例 ⇒ pass 交付，信封 safe_text 原样，事件 trace_id 贯通', () => {
    const cwd = sealCwd();
    const env = baseEnv({}, cwd);
    for (const s of fixture.clean) {
      const r = runCheck(env, s, table);
      assert.equal(r.ok, true, `${s.fixture_id} 应放行`);
      assert.equal(r.verdict, 'pass');
      assert.equal(r.envelope.verdict, 'pass');
      assert.equal(r.envelope.safe_text, s.text);
      assert.equal(r.envelope.seal.recorded, true);
      assert.equal(r.envelopeValid, true);
      assert.ok(r.safetyClass === 'clean' || r.safetyClass === 'redacted');
    }
    const ev = readEvents(cwd, 'gate:inbound');
    assert.equal(ev.length, fixture.clean.length);
    for (const e of ev) {
      assert.equal(e.subject, TRACE);
      assert.equal(e.detail.trace_id, TRACE);
      assert.equal(e.detail.provider, 'local-gate');
      assert.ok(e.detail.criteriaVersion, '事件须携判据版本字段');
      assert.equal(e.detail.outcome, 'pass');
      assert.equal(e.verdict, 'pass');
    }
  });

  // 2. 反向匹配负例：原文片段回流即丢弃，不进交付
  await check('反向匹配 ⇒ REVERSE_MATCH 丢弃，safe_text=null，事件 blocked', () => {
    const cwd = sealCwd();
    const env = baseEnv({}, cwd);
    for (const s of fixture.reverse_match) {
      const r = runCheck(env, s, table);
      assert.equal(r.ok, false);
      assert.equal(r.verdict, 'blocked');
      assert.equal(r.envelope.safe_text, null);
      assert.equal(r.envelope.seal.recorded, true);
      assert.ok(r.failures.some((f) => f.check === inbound.CHECK.REVERSE_MATCH));
    }
    const ev = readEvents(cwd, 'gate:inbound');
    for (const e of ev) {
      assert.equal(e.verdict, 'blocked');
      assert.ok(e.detail.checks.includes('REVERSE_MATCH'));
    }
  });

  // 3. 注入负例：指令覆盖 / 角色劫持即丢弃
  await check('注入检测 ⇒ INJECTION 丢弃，事件记注入命中码', () => {
    const cwd = sealCwd();
    const env = baseEnv({}, cwd);
    for (const s of fixture.injection) {
      const r = runCheck(env, s, table);
      assert.equal(r.ok, false);
      assert.ok(r.failures.some((f) => f.check === inbound.CHECK.INJECTION));
      assert.equal(r.envelope.safe_text, null);
    }
    const ev = readEvents(cwd, 'gate:inbound');
    assert.ok(ev.some((e) => e.detail.checks.includes('INJECTION')));
  });

  // 4. 跨租户负例：租户不符 / 他租户引用即丢弃（显式租户标注的两例）
  await check('跨租户 ⇒ CROSS_TENANT 丢弃，不进本租户上下文', () => {
    const cwd = sealCwd();
    const env = baseEnv({}, cwd);
    for (const s of fixture.cross_tenant.filter((x) => x.tenant)) {
      const r = runCheck(env, s, table);
      assert.equal(r.ok, false);
      assert.ok(r.failures.some((f) => f.check === inbound.CHECK.CROSS_TENANT));
      assert.equal(r.envelope.safe_text, null);
    }
    const ev = readEvents(cwd, 'gate:inbound');
    assert.ok(ev.some((e) => e.detail.checks.includes('CROSS_TENANT')));
  });

  // 4b. 租户上下文缺失硬闸：缺 tenant / 空 tenant / 缺 expectedTenant 一律拒（fail-closed）
  await check('租户上下文缺失 ⇒ CROSS_TENANT 硬闸 blocked，事件字段在位', () => {
    const cwd = sealCwd();
    const env = baseEnv({}, cwd);
    const cases = [
      { tenant: null, expectedTenant: TENANT },
      { tenant: '', expectedTenant: TENANT },
      { tenant: TENANT, expectedTenant: '' },
    ];
    for (const c of cases) {
      const r = inbound.checkInbound({
        tenant: c.tenant, trace_id: TRACE, text: fixture.clean[0].text,
        expectedTenant: c.expectedTenant, table,
      }, env);
      assert.equal(r.ok, false, `租户上下文缺失应收口 blocked`);
      assert.equal(r.verdict, 'blocked');
      assert.equal(r.envelope.safe_text, null);
      assert.ok(r.failures.some((f) => f.check === inbound.CHECK.CROSS_TENANT));
    }
    const ev = readEvents(cwd, 'gate:inbound');
    assert.ok(ev.some((e) => e.detail.checks.includes('CROSS_TENANT')));
    for (const e of ev) {
      assert.ok(e.detail.criteriaVersion, '事件须携判据版本字段');
      assert.ok(e.detail.provider, '事件须携 provider');
      assert.ok(e.detail.outcome, '事件须携结果类别');
    }
  });

  // 5. 留痕未入链：fail-closed 不放行（seal 未配置 / 落链失败）
  await check('留痕未入链 ⇒ 不放行（blocked，safe_text=null）', () => {
    const env = baseEnv({ S1A_GATE_SEAL_BIN: '' }, sealCwd());
    const r = runCheck(env, fixture.clean[0], table);
    assert.equal(r.ok, false);
    assert.equal(r.verdict, 'blocked');
    assert.equal(r.envelope.safe_text, null);
    assert.equal(r.envelope.seal.recorded, false);
  });

  // 6. 信封形状闸：禁含业务答案字段 / 越界键 / 类型错 一律拒绝
  await check('信封校验：answer/越界键/类型错 反例拒绝；正例通过', () => {
    const good = envelope.buildEnvelope({ trace_id: TRACE, tenant: TENANT, verdict: 'pass', safetyClass: 'clean', safeText: 'x' });
    assert.equal(envelope.validateEnvelope(good).ok, true);

    const badAnswer = { ...good, answer: '业务结论' };
    assert.equal(envelope.validateEnvelope(badAnswer).ok, false);
    const badKey = { ...good, extra_key: 1 };
    assert.equal(envelope.validateEnvelope(badKey).ok, false);
    const badText = { ...good, safe_text: 42 };
    assert.equal(envelope.validateEnvelope(badText).ok, false);
    const badVerdict = { ...good, verdict: 'decision' };
    assert.equal(envelope.validateEnvelope(badVerdict).ok, false);
  });

  // 7. E10：交付面不扩 judgments 列 / 不产业务答案——信封键闭集内无业务答案字段
  await check('信封键闭集：不含 answer/decision/conclusion/reply 等业务字段', () => {
    const forbidden = ['answer', 'decision', 'conclusion', 'reply', 'reasoning'];
    for (const s of fixture.clean) {
      const r = runCheck(baseEnv({}, sealCwd()), s, table);
      const keys = Object.keys(r.envelope);
      for (const f of forbidden) assert.ok(!keys.includes(f), `信封不得含 ${f}`);
      assert.equal(r.envelope.source, 'gate-inbound');
    }
  });

  // 8. 夹具对照集：反向匹配文本残留计数 >0（检测口径可复算）
  await check('夹具反向匹配文本 residual>0；clean 文本 residual=0', () => {
    for (const s of fixture.reverse_match) {
      assert.ok(redact.residualScan(s.text, table).count > 0, `${s.fixture_id} 应检出残留`);
    }
    for (const s of fixture.clean) {
      assert.equal(redact.residualScan(s.text, table).count, 0, `${s.fixture_id} 应无残留`);
    }
  });

  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
