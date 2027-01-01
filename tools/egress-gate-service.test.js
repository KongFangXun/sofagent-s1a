#!/usr/bin/env node
'use strict';
/**
 * RP-17 M2 · Gate 本机服务 / HTTP 客户端复验（零第三方依赖）：
 * 端口缺失/非法拒启动、窄接口路由、缺字段/坏 JSON/坏请求 fail-closed、
 * judge 异常 503、seal 未配/失败降级 block、trace_id 贯通请求-响应-事件、
 * 客户端未配置/不可达/坏回执 fail-closed。夹具 synthetic/dev-pass；
 * seal 用真实 CLI 写临时 trail（无 HMAC 降级链），不冒充 site-pass/真链。
 * S2 / R1-M2 建议回归。末行 N passed, M failed。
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
const { runServer, resolvePort, createServer, ROUTE, LISTEN_HOST } = require(path.join(GATE, 'service'));
const { postEgress, baseUrl } = require(path.join(GATE, 'client'));
const { breaker } = require(GATE);
const egress = require(path.join(ROOT, 'src', 'gate', 'egress'));
const redact = require(path.join(GATE, 'redact'));
const objects = require(path.join(GATE, 'objects'));
const { openDb, migrate } = require(path.join(ROOT, 'src', 'migrate'));

const TENANT = 'synthetic-tenant';
const INPUT = { tenant: TENANT, payload: '请整理本周会议纪要，列出待办事项与责任人。', target: 'dev', purpose: 'dev-pass' };
const ANS_STRIP = { noul: { noul: 0.9 }, choice: { choice: { local: 0.05, strip: 0.8, summarize: 0.1, block: 0.05 } }, score: { score: { risk: 0.2 } } };
const ANS_LOCAL = { noul: { noul: 0.12 }, choice: { choice: { local: 0.7, strip: 0.1, summarize: 0.1, block: 0.1 } }, score: { score: { risk: 0.1 } } };
const ANS_SUMMARIZE = { noul: { noul: 0.9 }, choice: { choice: { local: 0.05, strip: 0.1, summarize: 0.8, block: 0.05 } }, score: { score: { risk: 0.2 } } };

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
  return (criterion) => {
    const a = answers[criterion.primitive];
    if (!a) throw new Error(`no stub answer for ${criterion.primitive}`);
    return { provider: 'stub', dist: a, weightsSha: 'test' };
  };
}

function makeTempTrail() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m2-seal-'));
  return dir;
}

async function httpJson(base, method, route, body) {
  const res = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' || body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(3000) });
  const text = await res.text();
  let json = null;
  try { json = text === '' ? null : JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function main() {
  // 1. 端口解析：缺失 / 非法拒启动，合法整数放行
  check('S1A_GATE_PORT 缺失 ⇒ 抛错拒启动', () => {
    assert.throws(() => resolvePort({}), /E_GATE_PORT_MISSING|未设置/);
  });
  check('S1A_GATE_PORT 非法（0 / 70000 / 非整数）⇒ 抛错', () => {
    for (const bad of ['0', '70000', '12.5', 'abc', '-1']) {
      assert.throws(() => resolvePort({ S1A_GATE_PORT: bad }), /E_GATE_PORT_INVALID|非法/);
    }
  });
  check('S1A_GATE_PORT 合法 1..65535 ⇒ 整数放行', () => {
    assert.equal(resolvePort({ S1A_GATE_PORT: '18321' }), 18321);
  });

  // 2. 起真实服务：local 档放行 + 真实 seal CLI 落临时 trail
  const trailDir = makeTempTrail();
  const env = baseEnv({ S1A_GATE_PORT: '18321', S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trailDir });
  const { server, port } = await runServer(env, { decide: decideFrom(ANS_LOCAL) });
  assert.equal(LISTEN_HOST, '127.0.0.1');
  const base = `http://${LISTEN_HOST}:${port}`;

  await check('POST /egress 200：local 档，回包含 band/text/trace_id 及留痕字段', async () => {
    breaker._reset();
    const r = await httpJson(base, 'POST', ROUTE, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'local');
    assert.ok(typeof r.json.text === 'string'); assert.ok(r.json.trace_id.startsWith('gtrace-'));
    for (const k of ['criteriaVersion', 'objectsVersion', 'probabilities', 'provider', 'evidence', 'reasons', 'threshold', 'seal']) assert.ok(k in r.json, `缺字段 ${k}`);
    assert.equal(r.json.seal.recorded, true); assert.equal(r.json.seal.code, 'ok');
  });

  await check('trace_id 贯通请求-响应：同输入两次调用恒同', async () => {
    breaker._reset();
    const a = await httpJson(base, 'POST', ROUTE, INPUT);
    const b = await httpJson(base, 'POST', ROUTE, INPUT);
    assert.equal(a.json.trace_id, b.json.trace_id);
  });

  await check('真实 seal CLI 已在临时 trail 落一条 network/check 事件', async () => {
    breaker._reset();
    const r = await httpJson(base, 'POST', ROUTE, INPUT);
    assert.equal(r.json.seal.recorded, true);
    const trailPath = path.join(trailDir, '.seal', 'trail.jsonl');
    assert.ok(fs.existsSync(trailPath), 'trail 账本文件应存在');
    const content = fs.readFileSync(trailPath, 'utf8');
    assert.ok(content.includes('"surface":"network"') || content.includes('"surface": "network"'), '事件 surface=network');
    assert.ok(content.includes('gate:egress'), '事件 ruleId=gate:egress'); assert.ok(content.includes(r.json.trace_id), '事件 subject 携 trace_id');
  });

  // 3. 窄路由：非 POST / 非 /egress ⇒ 404 block
  await check('GET /egress ⇒ 404 block 语义', async () => {
    const r = await httpJson(base, 'GET', ROUTE, null);
    assert.equal(r.status, 404); assert.equal(r.json.band, 'block');
  });
  await check('POST /other ⇒ 404 block 语义', async () => {
    const r = await httpJson(base, 'POST', '/other', INPUT);
    assert.equal(r.status, 404); assert.equal(r.json.band, 'block');
  });

  // 4. 坏请求：坏 JSON / 缺字段 ⇒ 400 block
  await check('坏 JSON ⇒ 400 block', async () => {
    const res = await fetch(`${base}${ROUTE}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not-json', signal: AbortSignal.timeout(3000) });
    assert.equal(res.status, 400);
    const j = await res.json(); assert.equal(j.band, 'block');
  });
  await check('缺字段（tenant 空串）⇒ 400 block', async () => {
    const r = await httpJson(base, 'POST', ROUTE, { ...INPUT, tenant: '' });
    assert.equal(r.status, 400); assert.equal(r.json.band, 'block');
  });
  await check('非对象请求体（数组）⇒ 400 block', async () => {
    const r = await httpJson(base, 'POST', ROUTE, [1, 2, 3]);
    assert.equal(r.status, 400); assert.equal(r.json.band, 'block');
  });

  // 5. 判定异常 ⇒ 503 block（不抛到连接层）
  const throwEnv = baseEnv({ S1A_GATE_PORT: '18322' });
  const throwServer = createServer(throwEnv, { judge: () => { throw new Error('judge boom'); } });
  await new Promise((resolve) => throwServer.listen(18322, LISTEN_HOST, resolve));
  await check('judge 抛错 ⇒ 503 block 且不裸出', async () => {
    const r = await httpJson(`http://${LISTEN_HOST}:18322`, 'POST', ROUTE, INPUT);
    assert.equal(r.status, 503); assert.equal(r.json.band, 'block');
    assert.ok(r.json.reasons.some((x) => x.includes('judge-error')));
  });
  throwServer.close();

  // 6. 留痕未配置 ⇒ 降级 block（不静默放行、不冒充真链）
  const noSealEnv = baseEnv({ S1A_GATE_PORT: '18323' });
  const noSealServer = createServer(noSealEnv, { decide: decideFrom(ANS_LOCAL) });
  await new Promise((resolve) => noSealServer.listen(18323, LISTEN_HOST, resolve));
  await check('seal 未配置 ⇒ 200 收口 block，seal.recorded=false', async () => {
    breaker._reset();
    const r = await httpJson(`http://${LISTEN_HOST}:18323`, 'POST', ROUTE, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'block');
    assert.equal(r.json.seal.recorded, false); assert.equal(r.json.seal.code, 'SEAL_UNCONFIGURED');
    assert.ok(r.json.reasons.some((x) => x.includes('seal-unavailable')));
  });
  noSealServer.close();

  // 7. 客户端 fail-closed 收口
  await check('客户端未配置（无 URL / 无端口）⇒ block', async () => {
    const r = await postEgress(INPUT, {}, {});
    assert.equal(r.ok, false); assert.equal(r.band, 'block'); assert.equal(r.code, 'GATE_UNCONFIGURED');
  });
  await check('客户端不可达（闭端口）⇒ block GATE_UNREACHABLE', async () => {
    const r = await postEgress(INPUT, { S1A_GATE_PORT: '18999' }, {});
    assert.equal(r.ok, false); assert.equal(r.band, 'block'); assert.equal(r.code, 'GATE_UNREACHABLE');
  });
  await check('客户端坏回执（非 JSON）⇒ block GATE_BAD_REPLY', async () => {
    const bad = require('node:http').createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not-json'); });
    await new Promise((resolve) => bad.listen(18998, LISTEN_HOST, resolve));
    const r = await postEgress(INPUT, {}, { baseUrl: `http://${LISTEN_HOST}:18998` });
    assert.equal(r.ok, false); assert.equal(r.band, 'block'); assert.equal(r.code, 'GATE_BAD_REPLY');
    bad.close();
  });
  await check('客户端档位非法（回执无合法 band）⇒ block GATE_BAD_REPLY', async () => {
    const bad = require('node:http').createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ band: 'maybe', text: '' })); });
    await new Promise((resolve) => bad.listen(18997, LISTEN_HOST, resolve));
    const r = await postEgress(INPUT, {}, { baseUrl: `http://${LISTEN_HOST}:18997` });
    assert.equal(r.ok, false); assert.equal(r.band, 'block'); assert.equal(r.code, 'GATE_BAD_REPLY');
    bad.close();
  });
  await check('客户端接通真实服务 ⇒ ok，带 trace_id / seal', async () => {
    const r = await postEgress(INPUT, {}, { baseUrl: base });
    assert.equal(r.ok, true); assert.equal(r.band, 'local'); assert.ok(r.trace_id.startsWith('gtrace-')); assert.equal(r.seal.recorded, true);
  });

  // 8. 进程内 escalate 链路留痕（S2-M2-01）：与 HTTP 服务链路同事件契约落 seal 事件
  const internalTrail = makeTempTrail();
  const internalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m2-internal-'));
  const internalEnv = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: internalTrail, S1A_GATE_STUB_ANSWERS: JSON.stringify(ANS_STRIP) });
  const internalDb = openDb({ S1A_HOME: internalHome });
  migrate({ db: internalDb, env: { S1A_HOME: internalHome } });

  await check('进程内 escalate：judge 后经真实 seal CLI 落 network/check 事件，trace_id 贯通', () => {
    breaker._reset();
    const out = egress.run({ action: 'escalate', payload: INPUT.payload, env: internalEnv, db: internalDb, tenantId: TENANT });
    assert.equal(out.sent, true);
    assert.equal(out.band, 'strip');
    assert.ok(out.traceId.startsWith('gtrace-'));
    // S2-M3-01：默认关闭 / 非 summarize 档，同步面不挂改写边界，交付纯规则文本
    assert.equal(out.rewrite, null);
    const trailPath = path.join(internalTrail, '.seal', 'trail.jsonl');
    assert.ok(fs.existsSync(trailPath), 'trail 账本文件应存在');
    const content = fs.readFileSync(trailPath, 'utf8');
    assert.ok(content.includes('"surface":"network"') || content.includes('"surface": "network"'), '事件 surface=network');
    assert.ok(content.includes('gate:egress'), '事件 ruleId=gate:egress');
    assert.ok(content.includes(out.traceId), '事件 subject 携 trace_id');
  });

  // 8b. S2d-M3-01：eligible 同步面 boundary 标注先于留痕入链，detail.rewrite 非 null
  const eligibleTrail = makeTempTrail();
  const eligibleEnv = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: eligibleTrail, S1A_GATE_STUB_ANSWERS: JSON.stringify(ANS_SUMMARIZE), S1A_GATE_REWRITE: '1', S1A_GATE_ROLES_CONFIG: path.join(FIX, 'roles', 'roles-dev.json') });
  await check('进程内 summarize eligible：trail detail.rewrite.boundary=rule-only-sync、code=ELIGIBLE', () => {
    breaker._reset();
    const out = egress.run({ action: 'escalate', payload: INPUT.payload, env: eligibleEnv, db: internalDb, tenantId: TENANT });
    assert.equal(out.band, 'summarize');
    assert.equal(out.rewrite.boundary, 'rule-only-sync');
    assert.equal(out.rewrite.code, 'ELIGIBLE');
    assert.equal(out.rewrite.enabled, true); // 未冒充已改写：enabled 如实，无 rewritten 标记
    assert.ok(!('rewritten' in out.rewrite));
    const ev = fs.readFileSync(path.join(eligibleTrail, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find((e) => e.ruleId === 'gate:egress' && e.subject === out.traceId);
    assert.ok(ev, '应留一条 gate:egress 事件');
    const d = JSON.parse(ev.detail);
    assert.ok(d.rewrite, 'detail.rewrite 应入链');
    assert.equal(d.rewrite.boundary, 'rule-only-sync');
    assert.equal(d.rewrite.code, 'ELIGIBLE');
  });

  await check('进程内 escalate：seal 未配置 ⇒ fail-closed 收口 block，不静默放行', () => {
    breaker._reset();
    const noSealEnv = baseEnv({ S1A_GATE_STUB_ANSWERS: JSON.stringify(ANS_STRIP) });
    const out = egress.run({ action: 'escalate', payload: INPUT.payload, env: noSealEnv, db: internalDb, tenantId: TENANT });
    assert.equal(out.sent, false);
    assert.equal(out.blocked, true);
    assert.equal(out.band, 'block');
    assert.ok(out.reasons.some((x) => x.includes('seal-unavailable')));
  });
  internalDb.close();

  // 9. R1-M3-03：HTTP 服务 eligible 改写端到端活桩（回环 stub + 真实 seal CLI 临时 trail）
  const trailOf = (dir) => fs.readFileSync(path.join(dir, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const stubModel = (data) => {
    const s = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }); });
    return new Promise((r) => s.listen(0, LISTEN_HOST, () => r({ server: s, port: s.address().port })));
  };
  const models = { S1A_GATE_LOCAL_MODEL_JUDGE: 'stub-0.8b-local', S1A_GATE_LOCAL_MODEL_REWRITE: 'stub-3b-local', S1A_GATE_LOCAL_MODEL_HIGHFID: 'stub-35b-local' };
  const stubOk = await stubModel({ model: 'stub-3b-local', choices: [{ message: { content: '摘要：三条待办，责任人与截止时间见占位记录。' } }] });
  const trailOk = makeTempTrail();
  const envOk = baseEnv({ S1A_GATE_PORT: '18324', S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trailOk, S1A_GATE_REWRITE: '1', S1A_GATE_LOCAL_ENDPOINT: `http://127.0.0.1:${stubOk.port}/v1`, ...models });
  const svcOk = await runServer(envOk, { decide: decideFrom(ANS_SUMMARIZE) });
  const okTable = objects.loadObjectTable(envOk).table;
  await check('POST /egress eligible 改写端到端：模型输出入出站文本，双事件落链、trace 贯通', async () => {
    breaker._reset();
    const r = await httpJson(`http://${LISTEN_HOST}:${svcOk.port}`, 'POST', ROUTE, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'summarize'); assert.ok(r.json.trace_id.startsWith('gtrace-'));
    assert.equal(r.json.text, '摘要：三条待办，责任人与截止时间见占位记录。'); assert.equal(redact.residualScan(r.json.text, okTable).count, 0);
    assert.equal(r.json.seal.recorded, true);
    const [eg, ev] = ['gate:egress', 'gate:rewrite'].map((k) => trailOf(trailOk).find((e) => e.ruleId === k));
    assert.ok(eg && ev); assert.equal(ev.subject, eg.subject); assert.equal(ev.subject, r.json.trace_id);
    const d = JSON.parse(ev.detail); assert.equal(d.trace_id, r.json.trace_id); assert.equal(d.outcome, 'rewrite'); assert.equal(d.code, 'OK');
  });
  const stubFb = await stubModel({ model: 'stub-3b-local', choices: [{ message: { content: '摘要：电话 13812345678。' } }] });
  const trailFb = makeTempTrail();
  const envFb = baseEnv({ S1A_GATE_PORT: '18325', S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trailFb, S1A_GATE_REWRITE: '1', S1A_GATE_LOCAL_ENDPOINT: `http://127.0.0.1:${stubFb.port}/v1`, ...models });
  const svcFb = await runServer(envFb, { decide: decideFrom(ANS_SUMMARIZE) });
  await check('eligible 回退端到端：stub 回残留证件号 ⇒ 出站纯规则文本，gate:rewrite fallback 落链', async () => {
    breaker._reset();
    const r = await httpJson(`http://${LISTEN_HOST}:${svcFb.port}`, 'POST', ROUTE, INPUT);
    assert.equal(r.status, 200); assert.equal(r.json.band, 'summarize'); assert.ok(!r.json.text.includes('13812345678'));
    assert.equal(redact.residualScan(r.json.text, okTable).count, 0);
    const [eg, ev] = ['gate:egress', 'gate:rewrite'].map((k) => trailOf(trailFb).find((e) => e.ruleId === k));
    assert.ok(eg && ev); assert.equal(ev.subject, eg.subject); assert.equal(ev.subject, r.json.trace_id);
    const d = JSON.parse(ev.detail); assert.equal(d.outcome, 'fallback'); assert.equal(d.code, 'OUTPUT_RESIDUAL');
  });
  stubOk.server.close(); stubFb.server.close(); svcOk.server.close(); svcFb.server.close();

  server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
