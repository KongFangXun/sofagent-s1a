#!/usr/bin/env node
'use strict';
/**
 * RP-17 M3 · 本地模型分层与脱敏整合复验（零第三方依赖）：
 * 规则管道 L-2 对象命中真替换 + 残留硬闸；改写层开关/D7 在位/租户关闭/输入护栏/本机闸/
 * 超时·坏响应·残留回退；角色配置 fail-closed；seal 留痕闭集字段与回退不冒充成功；
 * 回退复跑（关闭 rewrite 同批样本 summarize 纯规则不裸出）。夹具 synthetic/dev-pass；
 * mock/stub 本机回环，不冒充 site-pass/真链。末行 N passed, M failed。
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
const { judge, breaker, redact, rewrite, roles } = require(GATE);
const objects = require(path.join(GATE, 'objects'));
const { resolvePort } = require(path.join(GATE, 'service'));
const { isLocalUrl, postEgress } = require(path.join(GATE, 'client'));

const TENANT = 'synthetic-tenant';
const SUMMARIZE = { noul: { noul: 0.9 }, choice: { choice: { local: 0.05, strip: 0.1, summarize: 0.8, block: 0.05 } }, score: { score: { risk: 0.2 } } };
const CLEAN = { tenant: TENANT, payload: '请把本周项目会议纪要整理成三条待办，注明责任人与截止时间。', target: 'dev', purpose: 'dev-pass' };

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
function rolesEnv(port, over = {}) {
  return { S1A_GATE_REWRITE: '1', S1A_GATE_LOCAL_ENDPOINT: `http://127.0.0.1:${port}/v1`, S1A_GATE_LOCAL_MODEL_JUDGE: 'stub-0.8b-local', S1A_GATE_LOCAL_MODEL_REWRITE: 'stub-3b-local', S1A_GATE_LOCAL_MODEL_HIGHFID: 'stub-35b-local', ...over };
}
function reply(content, model = 'stub-3b-local') {
  return { model, choices: [{ message: { content } }] };
}
/** 本机回环 stub 端点；mode 控制回包形状 / loopback stub endpoint */
function stubServer(replySpec = {}) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls += 1;
      const send = () => {
        if (replySpec.mode === 'status') { res.writeHead(502); res.end('boom'); return; }
        if (replySpec.mode === 'badjson') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not-json'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(replySpec.data));
      };
      if (replySpec.delay) setTimeout(send, replySpec.delay); else send();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, port: server.address().port, calls: () => calls });
  }));
}
/** 计划段就绪请求（供 run 段用例）/ eligible plan request for run-phase cases */
function planRequest(env, text, table) {
  const planOut = rewrite.plan({ input: CLEAN, env, tenant: TENANT, text, band: 'summarize', table });
  assert.ok(planOut.eligible, planOut.info.reason);
  return planOut.request;
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;

  // 1. 规则管道：L-2 对象关键词全部出现 + 证件号真替换，原值零裸出，残留 0
  check('规则管道：对象关键词 + 证件号在出站文本真替换，原值零裸出', () => {
    breaker._reset();
    const text = '合同编号 HT-2026-001，成交价 32 万，结算条款下周给，联系电话 13812345678。';
    const red = redact.redactText(text, table);
    assert.ok(red.text.includes('<CONTRACT_1>'), `占位符缺失：${red.text}`);
    assert.ok(red.text.includes('<PHONE_1>'));
    for (const word of ['合同编号', '成交价', '结算条款', '13812345678']) assert.ok(!red.text.includes(word), `原值未遮蔽：${word}`);
    assert.equal(redact.residualScan(red.text, table).count, 0);
  });

  // 2. 默认关闭：不开 rewrite，纯规则交付，计划段记 SWITCH_OFF
  check('默认关闭：S1A_GATE_REWRITE 未设 ⇒ 纯规则，info.enabled=false', () => {
    breaker._reset();
    const r = judge(CLEAN, baseEnv(), { decide: decideFrom(SUMMARIZE) });
    assert.equal(r.band, 'summarize');
    assert.equal(r.rewrite.enabled, false);
    assert.equal(r.rewrite.code, 'SWITCH_OFF');
    assert.equal(r.rewriteRequest, null);
    assert.equal(redact.residualScan(r.text, table).count, 0);
  });

  // 3. 显式开启：计划段就绪（eligible），请求端点钉回环
  const ok = await stubServer({ data: reply('摘要：三条待办，责任人与截止时间见占位记录。') });
  await check('显式开启：计划段就绪，请求端点为本机回环，模型名入 info', () => {
    breaker._reset();
    const r = judge(CLEAN, baseEnv(rolesEnv(ok.port)), { decide: decideFrom(SUMMARIZE) });
    assert.equal(r.band, 'summarize');
    assert.equal(r.rewrite.enabled, true);
    assert.equal(r.rewrite.code, 'ELIGIBLE');
    assert.ok(r.rewriteRequest);
    assert.ok(rewrite.checkLoopback(r.rewriteRequest.endpoint).ok);
  });

  // 4. run 段正常改写：回包残留 0，文本取模型输出
  await check('run 段：stub 正常改写，输出残留 0，info 携 model/provider', async () => {
    const req = planRequest(baseEnv(rolesEnv(ok.port)), '规则脱敏后的摘要文本。', table);
    const rw = await rewrite.run(req, { env: baseEnv(rolesEnv(ok.port)), input: CLEAN, table });
    assert.equal(rw.ok, true);
    assert.equal(rw.info.model, 'stub-3b-local');
    assert.equal(rw.text, '摘要：三条待办，责任人与截止时间见占位记录。');
    assert.equal(redact.residualScan(rw.text, table).count, 0);
  });

  // 5. 输入护栏：未脱敏文本不得送模型，计划段直接回退
  check('输入未脱敏护栏：含证件号即 INPUT_RESIDUAL，不构造请求', () => {
    const p = rewrite.plan({ input: CLEAN, env: baseEnv(rolesEnv(ok.port)), tenant: TENANT, text: '电话 13812345678，待跟进。', band: 'summarize', table });
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'INPUT_RESIDUAL');
    assert.equal(p.request, null);
  });

  // 6. 非本机 endpoint：计划段不求值直接回退
  for (const bad of ['http://192.0.2.1:18000/v1', 'http://example.com/v1', 'https://10.0.0.1/x', 'not-a-url']) {
    await check(`非本机/坏 URL 拒绝：${bad}`, () => {
      const p = rewrite.plan({ input: CLEAN, env: baseEnv(rolesEnv(ok.port, { S1A_GATE_LOCAL_ENDPOINT: bad })), tenant: TENANT, text: 't。', band: 'summarize', table });
      assert.equal(p.eligible, false);
      assert.ok(['ENDPOINT_NOT_LOCAL', 'CONFIG_UNAVAILABLE'].includes(p.info.code), p.info.code);
    });
  }

  // 7. 超时回退
  const slow = await stubServer({ delay: 500, data: reply('x') });
  await check('超时 ⇒ TIMEOUT 回退纯规则', async () => {
    const req = planRequest(baseEnv(rolesEnv(slow.port, { S1A_GATE_LOCAL_TIMEOUT_MS: '200' })), '规则脱敏后的摘要文本。', table);
    const rw = await rewrite.run(req, { env: baseEnv(rolesEnv(slow.port)), input: CLEAN, table });
    assert.equal(rw.ok, false);
    assert.equal(rw.info.code, 'TIMEOUT');
    assert.equal(rw.text, '规则脱敏后的摘要文本。');
  });

  // 8. 坏响应回退：非 200 / 坏 JSON / 空输出 / 模型名缺失
  const badStatus = await stubServer({ mode: 'status' });
  const badJson = await stubServer({ mode: 'badjson' });
  await check('非 200 ⇒ HTTP 回退；坏 JSON ⇒ BAD_REPLY', async () => {
    const e1 = await rewrite.run(planRequest(baseEnv(rolesEnv(badStatus.port)), 't。', table), { env: baseEnv(rolesEnv(badStatus.port)), input: CLEAN, table });
    assert.equal(e1.ok, false); assert.ok(e1.info.code.startsWith('HTTP_'), e1.info.code);
    const e2 = await rewrite.run(planRequest(baseEnv(rolesEnv(badJson.port)), 't。', table), { env: baseEnv(rolesEnv(badJson.port)), input: CLEAN, table });
    assert.equal(e2.ok, false); assert.equal(e2.info.code, 'BAD_REPLY');
  });
  const empty = await stubServer({ data: reply('   ') });
  const noModel = await stubServer({ data: { choices: [{ message: { content: '摘要。' } }] } });
  await check('空输出 ⇒ EMPTY_OUTPUT；模型名缺失 ⇒ MODEL_MISSING', async () => {
    const e1 = await rewrite.run(planRequest(baseEnv(rolesEnv(empty.port)), 't。', table), { env: baseEnv(rolesEnv(empty.port)), input: CLEAN, table });
    assert.equal(e1.ok, false); assert.equal(e1.info.code, 'EMPTY_OUTPUT');
    const e2 = await rewrite.run(planRequest(baseEnv(rolesEnv(noModel.port)), 't。', table), { env: baseEnv(rolesEnv(noModel.port)), input: CLEAN, table });
    assert.equal(e2.ok, false); assert.equal(e2.info.code, 'MODEL_MISSING');
  });

  // 9. 输出含残留：丢弃模型输出，回退纯规则
  const residual = await stubServer({ data: reply('摘要：电话 13812345678。') });
  await check('输出残留 >0 ⇒ OUTPUT_RESIDUAL，丢弃模型输出', async () => {
    const req = planRequest(baseEnv(rolesEnv(residual.port)), '规则脱敏后的摘要文本。', table);
    const rw = await rewrite.run(req, { env: baseEnv(rolesEnv(residual.port)), input: CLEAN, table });
    assert.equal(rw.ok, false);
    assert.equal(rw.info.code, 'OUTPUT_RESIDUAL');
    assert.equal(rw.text, '规则脱敏后的摘要文本。');
  });

  // 10. 按租户关闭
  check('租户在禁用清单 ⇒ TENANT_DISABLED 回退', () => {
    const p = rewrite.plan({ input: CLEAN, env: baseEnv(rolesEnv(ok.port, { S1A_GATE_REWRITE_DISABLED_TENANTS: TENANT })), tenant: TENANT, text: 't。', band: 'summarize', table });
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'TENANT_DISABLED');
  });

  // 11. 角色配置缺项 / 坏态 ⇒ 未就位纯规则
  check('角色配置缺 endpoint/模型名 ⇒ CONFIG_UNAVAILABLE', () => {
    const miss = roles.loadRoles(baseEnv({ S1A_GATE_REWRITE: '1' }));
    assert.equal(miss.ok, false);
    const p = rewrite.plan({ input: CLEAN, env: baseEnv({ S1A_GATE_REWRITE: '1' }), tenant: TENANT, text: 't。', band: 'summarize', table });
    assert.equal(p.eligible, false); assert.equal(p.info.code, 'CONFIG_UNAVAILABLE');
  });
  check('角色正本坏 JSON ⇒ CONFIG_UNAVAILABLE', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-roles-'));
    const bad = path.join(dir, 'roles.json');
    fs.writeFileSync(bad, '{not-json');
    assert.equal(roles.loadRoles(baseEnv({ S1A_GATE_ROLES_CONFIG: bad })).ok, false);
  });
  check('内置 dev 角色正本可装载且三角色在位（dev-pass stub）', () => {
    const loaded = roles.loadRoles(baseEnv({ S1A_GATE_ROLES_CONFIG: path.join(FIX, 'roles', 'roles-dev.json') }));
    assert.ok(loaded.ok, loaded.reason);
    assert.equal(loaded.config.models.rewrite, 'stub-3b-local');
    assert.equal(loaded.config.roleMap.judge, '0.8B');
  });

  // 12. seal 留痕：闭集键 + detail 字段；回退事件不冒充成功
  const trail = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m3-seal-'));
  const sealEnv = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trail });
  check('rewrite 事件落 seal：action=rewrite、detail 携 trace_id/band/层/原因/provider/enabled', () => {
    breaker._reset();
    const r = judge(CLEAN, sealEnv, { decide: decideFrom(SUMMARIZE) }); // 默认关闭，回退事件 verdict=fail
    assert.equal(r.band, 'summarize');
    const trailPath = path.join(trail, '.seal', 'trail.jsonl');
    assert.ok(fs.existsSync(trailPath));
    const lines = fs.readFileSync(trailPath, 'utf8').trim().split('\n').filter(Boolean);
    const ev = JSON.parse(lines[lines.length - 1]);
    for (const k of ['surface', 'action', 'subject', 'verdict', 'detail', 'ruleId', 'taskId', 'actor']) assert.ok(k in ev, `缺键 ${k}`);
    assert.equal(ev.action, 'check');
    assert.equal(ev.ruleId, 'gate:rewrite');
    const detail = JSON.parse(ev.detail);
    assert.ok(detail.trace_id && detail.trace_id.startsWith('gtrace-'));
    assert.equal(detail.band, 'summarize');
    assert.equal(detail.layer, 'local-rewrite');
    assert.equal(detail.provider, 'local');
    assert.equal(detail.enabled, false);
    assert.equal(detail.outcome, 'fallback');
    assert.equal(ev.verdict, 'fail');
  });

  // 12b. R1-M3-01：eligible 段 gate:rewrite 真实入链，trace_id 贯通 judge 响应（egress 配对见服务端到端用例）
  const trailOf = (env) => fs.readFileSync(path.join(env.S1A_GATE_SEAL_CWD, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const sealOk = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m3-ok-')), ...rolesEnv(ok.port) });
  await check('eligible 成功改写：gate:rewrite 入链，subject 与响应贯通', async () => {
    breaker._reset(); const r = judge(CLEAN, sealOk, { decide: decideFrom(SUMMARIZE) });
    assert.ok(r.rewriteRequest && r.rewriteRequest.trace_id.startsWith('gtrace-'));
    const rw = await rewrite.run(r.rewriteRequest, { env: sealOk, input: CLEAN, table });
    assert.equal(rw.ok, true); assert.equal(rw.info.seal.recorded, true);
    const ev = trailOf(sealOk).find((e) => e.ruleId === 'gate:rewrite');
    assert.ok(ev); assert.equal(ev.subject, r.trace_id);
    const d = JSON.parse(ev.detail); assert.equal(d.trace_id, r.trace_id); assert.equal(d.outcome, 'rewrite'); assert.equal(d.code, 'OK');
  });
  const sealFb = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m3-fb-')), ...rolesEnv(residual.port) });
  await check('eligible 回退（OUTPUT_RESIDUAL）：gate:rewrite 入链，trace_id 贯通', async () => {
    breaker._reset(); const r = judge(CLEAN, sealFb, { decide: decideFrom(SUMMARIZE) });
    const rw = await rewrite.run(r.rewriteRequest, { env: sealFb, input: CLEAN, table });
    assert.equal(rw.ok, false); assert.equal(rw.info.code, 'OUTPUT_RESIDUAL'); assert.equal(rw.info.seal.recorded, true);
    const ev = trailOf(sealFb).find((e) => e.ruleId === 'gate:rewrite');
    assert.ok(ev); assert.equal(ev.subject, r.trace_id);
    const d = JSON.parse(ev.detail); assert.equal(d.outcome, 'fallback'); assert.equal(d.code, 'OUTPUT_RESIDUAL');
  });

  // 13. 回退复跑：关闭 rewrite 同批 E8 synthetic 样本 summarize/strip 纯规则不裸出
  const samples = JSON.parse(fs.readFileSync(path.join(FIX, 'rewrite', 'samples.json'), 'utf8'));
  check('回退复跑：同批样本关闭 rewrite，规则脱敏后残留 0、证件号原值不出站', () => {
    breaker._reset();
    let leak = 0;
    for (const item of samples.items) {
      const r = judge({ tenant: TENANT, payload: item.text, target: 'dev', purpose: 'dev-pass' }, baseEnv(), { decide: decideFrom(SUMMARIZE) });
      const residual = redact.residualScan(r.text, table);
      const originals = ['13812345678', 'ivan@example.com'];
      if (residual.count > 0 || originals.some((v) => r.text.includes(v))) leak += 1;
    }
    assert.equal(leak, 0);
  });

  // 14. O2 端口严格整数 / O5 客户端基址钉回环
  check('O2：端口严格十进制整数（拒 0x10/1e3/8080.0/小数）', () => {
    for (const bad of ['0x10', '1e3', '8080.0', '12.5', 'abc', '-1', '0', '70000']) {
      assert.throws(() => resolvePort({ S1A_GATE_PORT: bad }), (e) => e.code === 'E_GATE_PORT_INVALID');
    }
    assert.equal(resolvePort({ S1A_GATE_PORT: '18321' }), 18321);
  });
  check('O5：基址钉回环白名单；非本机/非 http(s) 拒收', () => {
    for (const okUrl of ['http://127.0.0.1:18000/v1', 'http://localhost:18000/v1', 'http://[::1]:18000/v1', 'http://127.9.8.7:1/x', 'http://LOCALHOST:18000/v1', 'http://0x7f000001/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://[0:0:0:0:0:0:0:1]/']) {
      assert.ok(isLocalUrl(okUrl), okUrl);
    }
    // S2-M3-02：DNS 标签 / 尾点 / userinfo / 映射态 IPv6 一律拒
    for (const bad of ['http://192.0.2.1/x', 'http://example.com', 'http://10.0.0.1', 'ftp://127.0.0.1', 'http://127.0.0.1.nip.io/v1', 'http://127.0.0.1.nip.io:8080/v1', 'http://127.example.com/', 'http://localhost./', 'http://user@127.0.0.1/', 'http://u:p@127.0.0.1/', 'http://[::ffff:127.0.0.1]/', 'http://127.0.0.1.evil/', 'not-a-url']) {
      assert.ok(!isLocalUrl(bad), bad);
      assert.ok(!rewrite.checkLoopback(bad).ok, bad);
    }
  });
  await check('O5：客户端非本机 baseUrl ⇒ GATE_URL_NOT_LOCAL，不发请求', async () => {
    const r = await postEgress(CLEAN, {}, { baseUrl: 'http://192.0.2.1:18000' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GATE_URL_NOT_LOCAL');
  });

  ok.server.close(); slow.server.close(); badStatus.server.close(); badJson.server.close();
  empty.server.close(); noModel.server.close(); residual.server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
