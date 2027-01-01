#!/usr/bin/env node
'use strict';
/**
 * RP-17 M4 · 云端升级链服务端到端复验（S2-M4-01，零第三方依赖）：
 * 经 Gate 服务 `/egress` 主流程触发升级 —— 不可解 ⇒ 升级成功（出域=脱敏云端文本、
 * 残留=0、gate:escalate 入链、trace 贯通）；升级失败 / 限流 ⇒ 回退纯规则文本不裸出；
 * 本地可解 / 默认关闭 ⇒ 不发云端请求。夹具 synthetic/dev-pass；回环 mock provider，
 * 不冒充真链 / site-pass。末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const { runServer, ROUTE, LISTEN_HOST } = require(path.join(GATE, 'service'));
const redact = require(path.join(GATE, 'redact'));
const objects = require(path.join(GATE, 'objects'));
const quota = require(path.join(GATE, 'quota'));
const { breaker } = require(GATE);

const TENANT = 'synthetic-tenant';
const INPUT = { tenant: TENANT, payload: '请整理本周会议纪要，列出待办事项与责任人。', target: 'dev', purpose: 'dev-pass' };
const ANS_SUMMARIZE = { noul: { noul: 0.9 }, choice: { choice: { local: 0.05, strip: 0.1, summarize: 0.8, block: 0.05 } }, score: { score: { risk: 0.2 } } };
const ANS_LOCAL = { noul: { noul: 0.12 }, choice: { choice: { local: 0.7, strip: 0.1, summarize: 0.1, block: 0.1 } }, score: { score: { risk: 0.1 } } };
const CLOUD_TEXT = '云端摘要：三条待办与责任人见占位记录。';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function baseEnv(over = {}) {
  return { S1A_GATE_JUDGE: 'stub', S1A_GATE_CRITERIA: path.join(FIX, 'criteria'), S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'), S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'), ...over };
}
function decideFrom(answers) {
  return (criterion) => ({ provider: 'stub', dist: answers[criterion.primitive], weightsSha: 'test' });
}
function trailOf(dir) {
  return fs.readFileSync(path.join(dir, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}
function makeTrail() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m4-svc-')); }

/** 回环 mock provider：mode=ok 回成功回执；mode=status 回 502；calls 计数供不升级断言 */
function cloudStub(mode) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      calls += 1;
      if (mode === 'status') { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('boom'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock-cloud', choices: [{ message: { content: CLOUD_TEXT } }], usage: { prompt_tokens: 4, completion_tokens: 18 } }));
    });
  });
  return new Promise((r) => server.listen(0, LISTEN_HOST, () => r({ server, port: server.address().port, calls: () => calls })));
}

function escEnv(port, cwd, over = {}) {
  return baseEnv({
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd,
    S1A_GATE_ESCALATE: '1', S1A_M3_AUTHORIZED: '1',
    S1A_GATE_ESCALATE_KEY: 'dev-mock-key-local',
    S1A_GATE_ESCALATE_URL: `http://127.0.0.1:${port}/v1/chat/completions`,
    S1A_GATE_ESCALATE_MODEL: 'mock-cloud', ...over,
  });
}

async function post(port, body) {
  const res = await fetch(`http://${LISTEN_HOST}:${port}${ROUTE}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) };
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;

  // 1. 不可解 ⇒ 升级成功：出站=脱敏云端文本、残留=0，gate:escalate 入链、trace 贯通
  const cOk = await cloudStub('ok');
  const tOk = makeTrail();
  const envOk = escEnv(cOk.port, tOk, { S1A_GATE_PORT: '18326' });
  const svcOk = await runServer(envOk, { decide: decideFrom(ANS_SUMMARIZE), tracker: new quota.Tracker() });
  await check('不可解 ⇒ 升级成功：云端脱敏文本入出站、残留=0，事件入链、trace 贯通', async () => {
    breaker._reset();
    const r = await post(svcOk.port, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'summarize');
    assert.equal(r.json.text, CLOUD_TEXT);
    assert.equal(redact.residualScan(r.json.text, table).count, 0);
    assert.equal(r.json.escalate.outcome, 'success'); assert.equal(r.json.escalate.code, 'OK');
    const [eg, ev] = ['gate:egress', 'gate:escalate'].map((k) => trailOf(tOk).find((e) => e.ruleId === k));
    assert.ok(eg && ev); assert.equal(ev.subject, eg.subject); assert.equal(ev.subject, r.json.trace_id);
    assert.equal(ev.verdict, 'warn');
    assert.equal(JSON.parse(ev.detail).outcome, 'success');
  });

  // 2. 升级失败（502）⇒ 回退纯规则文本不裸出，gate:escalate fallback 落链
  const cFb = await cloudStub('status');
  const tFb = makeTrail();
  const envFb = escEnv(cFb.port, tFb, { S1A_GATE_PORT: '18327' });
  const svcFb = await runServer(envFb, { decide: decideFrom(ANS_SUMMARIZE), tracker: new quota.Tracker() });
  await check('升级失败（502）⇒ 回退纯规则文本不裸出，fallback 事件落链', async () => {
    breaker._reset();
    const r = await post(svcFb.port, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'summarize');
    assert.ok(!r.json.text.includes('云端摘要'));
    assert.equal(redact.residualScan(r.json.text, table).count, 0);
    assert.equal(r.json.escalate.outcome, 'fallback'); assert.equal(r.json.escalate.code, 'HTTP_502');
    const ev = trailOf(tFb).find((e) => e.ruleId === 'gate:escalate');
    assert.ok(ev); assert.equal(ev.verdict, 'fail');
    assert.equal(JSON.parse(ev.detail).code, 'HTTP_502');
  });

  // 3. 限流：窗口内第二次 ⇒ RATE_LIMITED 拒绝回退，不裸出
  const cRl = await cloudStub('ok');
  const tRl = makeTrail();
  const envRl = escEnv(cRl.port, tRl, { S1A_GATE_PORT: '18328', S1A_GATE_ESCALATE_RATE_MAX: '1' });
  const svcRl = await runServer(envRl, { decide: decideFrom(ANS_SUMMARIZE), tracker: new quota.Tracker(quota.configFromEnv(envRl)) });
  await check('限流：窗口内第二次 ⇒ RATE_LIMITED 拒绝回退，不裸出', async () => {
    breaker._reset();
    const r1 = await post(svcRl.port, INPUT);
    assert.equal(r1.json.escalate.outcome, 'success');
    const r2 = await post(svcRl.port, INPUT);
    assert.equal(r2.json.escalate.outcome, 'rejected');
    assert.equal(r2.json.escalate.code, 'RATE_LIMITED');
    assert.ok(!r2.json.text.includes('云端摘要'));
  });

  // 4. 本地可解 ⇒ 不升级：无云端调用，不留成功升级事件
  const tLocal = makeTrail();
  const envLocal = escEnv(cRl.port, tLocal, { S1A_GATE_PORT: '18329' });
  const svcLocal = await runServer(envLocal, { decide: decideFrom(ANS_LOCAL), tracker: new quota.Tracker() });
  await check('本地可解 ⇒ 不升级：无云端调用，不留成功升级事件', async () => {
    breaker._reset();
    const before = cRl.calls();
    const r = await post(svcLocal.port, INPUT);
    assert.equal(r.json.band, 'local');
    assert.equal(cRl.calls(), before);
    const ev = trailOf(tLocal).find((e) => e.ruleId === 'gate:escalate' && JSON.parse(e.detail).outcome === 'success');
    assert.ok(!ev, '本地可解不应产生成功升级事件');
  });

  // 5. 默认关闭 ⇒ 不升级：off / SWITCH_OFF，不发云端请求
  const cOff = await cloudStub('ok');
  const tOff = makeTrail();
  const envOff = baseEnv({ S1A_GATE_PORT: '18330', S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: tOff });
  const svcOff = await runServer(envOff, { decide: decideFrom(ANS_SUMMARIZE), tracker: new quota.Tracker() });
  await check('默认关闭 ⇒ 不升级：off/SWITCH_OFF，无云端调用', async () => {
    breaker._reset();
    const before = cOff.calls();
    const r = await post(svcOff.port, INPUT);
    assert.equal(cOff.calls(), before);
    assert.equal(r.json.escalate.outcome, 'off');
    assert.equal(r.json.escalate.code, 'SWITCH_OFF');
  });

  cOk.server.close(); cFb.server.close(); cRl.server.close(); cOff.server.close();
  svcOk.server.close(); svcFb.server.close(); svcRl.server.close(); svcLocal.server.close(); svcOff.server.close();
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
