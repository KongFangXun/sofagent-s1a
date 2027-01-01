#!/usr/bin/env node
'use strict';
/**
 * RP-17 M4 · 云端升级链路复验（零第三方依赖）：默认关闭不升级；不可解触发且残留=0；
 * 可解不升级；残留>0 拒进链；限流/超时/成本超限回退；未授权/非 https 拒绝；trace 贯通；
 * 失败不留成功痕；回流残留硬闸；坏响应回退。夹具 synthetic/dev-pass；mock 回环，不冒充真链。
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
const { redact, objects, escalate, quota } = require(GATE);

const TENANT = 'synthetic-tenant';
const TRACE = 'gtrace-m4-test-0001';
const INPUT = { tenant: TENANT, payload: '升级链样本', target: 'dev', purpose: 'dev-pass' };
const SAFE_TEXT = '一份脱敏后的项目纪要，请整理成三条待办，注明责任人与截止时间。';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function sealCwd() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m4-escalate-')); }

function baseEnv(over = {}, cwd) {
  return {
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd || sealCwd(), ...over,
  };
}

function escEnv(port, mode, over = {}, cwd) {
  return baseEnv({
    S1A_GATE_ESCALATE: '1', S1A_M3_AUTHORIZED: '1',
    S1A_GATE_ESCALATE_KEY: 'dev-mock-key-local',
    S1A_GATE_ESCALATE_URL: `http://127.0.0.1:${port}/v1/${mode}`,
    S1A_GATE_ESCALATE_MODEL: 'mock-cloud', ...over,
  }, cwd);
}

function reply(content, model = 'mock-cloud') {
  return { model, choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: content.length } };
}

/** 单 mock 服务：模式由路径段区分；slow 段延时 500ms */
function mockServer() {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls += 1;
      const mode = (req.url.split('/').filter(Boolean)[1]) || 'ok';
      const send = () => {
        if (mode === 'status') { res.writeHead(502); res.end('boom'); return; }
        if (mode === 'badjson') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not-json'); return; }
        if (mode === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply('   '))); return; }
        if (mode === 'nomodel') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: '摘要。' } }] })); return; }
        if (mode === 'residual') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply('摘要：电话 13812345678。'))); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply('云端摘要：三条待办见占位记录。')));
      };
      if (mode === 'slow') setTimeout(send, 500); else send();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, port: server.address().port, calls: () => calls })));
}

function resultFor(band, rewrite, text, reasons = []) {
  return { band, text, trace_id: TRACE, rewrite, reasons, evidence: { level: 'dev-pass' }, provider: 'stub' };
}

function planOnce(env, band, rewrite, text, table, tracker) {
  return escalate.plan({ input: INPUT, env, result: resultFor(band, rewrite, text), text, table, tracker });
}

function readEvents(cwd) {
  const file = path.join(cwd, '.seal', 'trail.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => { const ev = JSON.parse(line); if (typeof ev.detail === 'string') ev.detail = JSON.parse(ev.detail); return ev; })
    .filter((e) => e.ruleId === 'gate:escalate');
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;
  const fixture = JSON.parse(fs.readFileSync(path.join(FIX, 'escalation', 'samples.json'), 'utf8'));
  const svc = await mockServer();

  // 1. 默认关闭：不构造请求，事件记 off / SWITCH_OFF
  await check('默认关闭：未开 ⇒ 不升级、不发请求、事件 outcome=off', () => {
    const cwd = sealCwd();
    const env = baseEnv({ S1A_GATE_ESCALATE: '', S1A_M3_AUTHORIZED: '1', S1A_GATE_ESCALATE_KEY: 'dev-key' }, cwd);
    const p = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, new quota.Tracker());
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'SWITCH_OFF');
    assert.equal(p.request, null);
    assert.equal(svc.calls(), 0);
    const ev = readEvents(cwd);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].detail.outcome, 'off');
    assert.equal(ev[0].subject, TRACE);
  });

  // 2. 开启 + 本地不可解：触发升级，残留 0，成功留痕贯通
  await check('不可解 ⇒ 触发升级，出域文本残留=0，成功事件 trace 贯通', async () => {
    const cwd = sealCwd();
    const env = escEnv(svc.port, 'ok', {}, cwd);
    const tracker = new quota.Tracker(quota.configFromEnv(env));
    const text = redact.redactText(fixture.unsolvable[0].raw, table).text;
    assert.equal(redact.residualScan(text, table).count, 0);
    const p = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT', enabled: true }, text, table, tracker);
    assert.equal(p.eligible, true);
    assert.equal(p.info.trigger, escalate.TRIGGER.REWRITE_UNRESOLVED);
    const r = await escalate.run(p.request, { env, input: INPUT, table, tracker });
    assert.equal(r.ok, true);
    assert.equal(r.escalated, true);
    assert.equal(redact.residualScan(r.text, table).count, 0);
    assert.equal(tracker.calls, 1);
    const ev = readEvents(cwd);
    const okEv = ev.find((e) => e.detail.outcome === 'success');
    assert.ok(okEv, '成功事件未落链');
    assert.equal(okEv.subject, TRACE);
    assert.equal(okEv.detail.trace_id, TRACE);
    assert.equal(okEv.detail.provider, 'mock');
    assert.equal(okEv.detail.model, 'mock-cloud');
    assert.equal(okEv.detail.band, 'summarize');
    assert.ok(okEv.detail.usage && okEv.detail.usage.calls === 1);
  });

  // 3. 本地可解：本机改写已产出可用结果，不升级
  await check('本地可解（rewrite outcome=rewrite）⇒ REWRITE_LOCAL_OK，不发请求', () => {
    const env = escEnv(svc.port, 'ok');
    const p = planOnce(env, 'summarize', { outcome: 'rewrite', code: 'OK', enabled: true }, SAFE_TEXT, table, new quota.Tracker());
    assert.equal(p.eligible, false);
    assert.equal(p.info.trigger, escalate.TRIGGER.REWRITE_LOCAL_OK);
    assert.equal(p.request, null);
  });

  // 4. 档位收口：local 可解；block 转人，均不升级
  await check('band=local ⇒ CLEAN_LOCAL；band=block ⇒ BLOCK_HANDOVER，不发请求', () => {
    const env = escEnv(svc.port, 'ok');
    const t1 = planOnce(env, 'local', null, '普通会议纪要。', table, new quota.Tracker());
    const t2 = planOnce(env, 'block', null, '含案卷调查记录。', table, new quota.Tracker());
    assert.equal(t1.info.trigger, escalate.TRIGGER.CLEAN_LOCAL);
    assert.equal(t2.info.trigger, escalate.TRIGGER.BLOCK_HANDOVER);
    assert.equal(t1.eligible, false); assert.equal(t2.eligible, false);
  });

  // 5. 脱敏硬闸：残留 >0 绝不进升级链
  await check('未脱敏 / 残留>0 ⇒ INPUT_RESIDUAL，不构造请求、不连 provider', () => {
    const env = escEnv(svc.port, 'ok');
    const leak = fixture.reject_samples[0].text;
    assert.ok(redact.residualScan(leak, table).count > 0);
    const p = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, leak, table, new quota.Tracker());
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'INPUT_RESIDUAL');
    assert.equal(p.request, null);
  });

  // 6. 限流：窗口内超限 ⇒ RATE_LIMITED
  await check('限流：窗口内调用超限 ⇒ RATE_LIMITED，拒绝回退', async () => {
    const env = escEnv(svc.port, 'ok', { S1A_GATE_ESCALATE_RATE_MAX: '1', S1A_GATE_ESCALATE_RATE_WINDOW_MS: '60000' });
    const tracker = new quota.Tracker(quota.configFromEnv(env));
    const r1 = await escalate.tryEscalate({ input: INPUT, env, result: resultFor('summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT), text: SAFE_TEXT, table, tracker });
    assert.equal(r1.escalated, true);
    const p2 = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, tracker);
    assert.equal(p2.eligible, false);
    assert.equal(p2.info.code, 'RATE_LIMITED');
  });

  // 7. 超时：慢响应 ⇒ TIMEOUT 回退纯规则文本，不留成功痕
  await check('超时 ⇒ TIMEOUT 回退本地纯规则文本，事件 outcome=fallback', async () => {
    const cwd = sealCwd();
    const env = escEnv(svc.port, 'slow', { S1A_GATE_ESCALATE_TIMEOUT_MS: '150' }, cwd);
    const tracker = new quota.Tracker(quota.configFromEnv(env));
    const r = await escalate.tryEscalate({ input: INPUT, env, result: resultFor('summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT), text: SAFE_TEXT, table, tracker });
    assert.equal(r.ok, false);
    assert.equal(r.escalated, false);
    assert.equal(r.info.code, 'TIMEOUT');
    assert.equal(r.text, SAFE_TEXT);
    assert.equal(r.info.outcome, 'fallback');
    assert.equal(r.info.seal.recorded, true);
    const fb = readEvents(cwd).find((e) => e.detail.outcome === 'fallback');
    assert.ok(fb); assert.equal(fb.verdict, 'fail');
  });

  // 8. 成本预算：调用数 / token 预算用尽 ⇒ 回退
  await check('成本：调用预算 ⇒ CALL_BUDGET_EXHAUSTED；token 预算 ⇒ TOKEN_BUDGET_EXHAUSTED', async () => {
    const env = escEnv(svc.port, 'ok', { S1A_GATE_ESCALATE_CALL_BUDGET: '1' });
    const tracker = new quota.Tracker(quota.configFromEnv(env));
    const r1 = await escalate.tryEscalate({ input: INPUT, env, result: resultFor('summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT), text: SAFE_TEXT, table, tracker });
    assert.equal(r1.escalated, true);
    const p2 = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, tracker);
    assert.equal(p2.info.code, 'CALL_BUDGET_EXHAUSTED');
    const env2 = escEnv(svc.port, 'ok', { S1A_GATE_ESCALATE_TOKEN_BUDGET: '5' });
    const tracker2 = new quota.Tracker(quota.configFromEnv(env2));
    tracker2.record(TENANT, { calls: 0, tokens: 6 });
    const p3 = planOnce(env2, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, tracker2);
    assert.equal(p3.info.code, 'TOKEN_BUDGET_EXHAUSTED');
  });

  // 9. 授权闸：缺授权位 / 缺密钥 ⇒ AUTHORIZATION_REQUIRED
  await check('未授权：缺授权位或缺密钥 ⇒ AUTHORIZATION_REQUIRED，不发请求', () => {
    const noFlag = baseEnv({ S1A_GATE_ESCALATE: '1', S1A_GATE_ESCALATE_KEY: 'dev-key', S1A_GATE_ESCALATE_URL: `http://127.0.0.1:${svc.port}/v1` });
    const noKey = baseEnv({ S1A_GATE_ESCALATE: '1', S1A_M3_AUTHORIZED: '1', S1A_GATE_ESCALATE_URL: `http://127.0.0.1:${svc.port}/v1` });
    for (const env of [noFlag, noKey]) {
      const p = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, new quota.Tracker());
      assert.equal(p.eligible, false);
      assert.equal(p.info.code, 'AUTHORIZATION_REQUIRED');
      assert.equal(p.request, null);
    }
  });

  // 10. 协议闸：公开 http / 坏 URL 拒发；回环 http 与 https 放行
  await check('协议闸：公开 http / 坏 URL ⇒ ESCALATE_URL_INSECURE；回环 http 放行', () => {
    for (const endpoint of ['http://example.com/v1', 'ftp://127.0.0.1/x', 'not-a-url']) {
      const env = baseEnv({ S1A_GATE_ESCALATE: '1', S1A_M3_AUTHORIZED: '1', S1A_GATE_ESCALATE_KEY: 'dev-key', S1A_GATE_ESCALATE_URL: endpoint });
      const p = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT, table, new quota.Tracker());
      assert.equal(p.eligible, false);
      assert.equal(p.info.code, 'ESCALATE_URL_INSECURE');
    }
    assert.ok(escalate.checkUrl(`http://127.0.0.1:${svc.port}/v1`).ok);
    assert.ok(escalate.checkUrl('https://api.example.com/v1').ok);
  });

  // 11. 坏响应：非 200 / 坏 JSON / 空输出 / 模型缺失 / 回流残留 均回退
  await check('坏响应回退：HTTP_502 / BAD_REPLY / EMPTY_OUTPUT / MODEL_MISSING / OUTPUT_RESIDUAL', async () => {
    const cases = [['status', 'HTTP_502'], ['badjson', 'BAD_REPLY'], ['empty', 'EMPTY_OUTPUT'], ['nomodel', 'MODEL_MISSING'], ['residual', 'OUTPUT_RESIDUAL']];
    for (const [mode, code] of cases) {
      const env = escEnv(svc.port, mode);
      const tracker = new quota.Tracker(quota.configFromEnv(env));
      const r = await escalate.tryEscalate({ input: INPUT, env, result: resultFor('summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, SAFE_TEXT), text: SAFE_TEXT, table, tracker });
      assert.equal(r.ok, false, `${code} 应回退`);
      assert.equal(r.info.code, code, `码不符：${r.info.code}`);
      assert.equal(r.text, SAFE_TEXT, `${code} 应回退纯规则文本`);
    }
  });

  // 12. 夹具对照集：可解两件不升级；不可解三件 eligible，触发码与夹具归类一致
  const EXPECT_TRIGGER = {
    'esc-rewrite-fallback': escalate.TRIGGER.REWRITE_UNRESOLVED,
    'esc-beyond-capacity': escalate.TRIGGER.BEYOND_LOCAL_CAPACITY,
    'esc-beyond-length': escalate.TRIGGER.BEYOND_LOCAL_LENGTH,
  };
  await check('夹具对照集：可解集不升级；不可解集 eligible 且触发码一致', () => {
    const env = escEnv(svc.port, 'ok');
    for (const s of fixture.solvable) {
      const text = redact.redactText(s.raw, table).text;
      const rw = s.rewrite_outcome ? { outcome: s.rewrite_outcome, code: s.rewrite_outcome === 'rewrite' ? 'OK' : 'EMPTY_OUTPUT' } : null;
      const p = planOnce(env, s.band, rw, text, table, new quota.Tracker());
      assert.equal(p.eligible, false, `${s.fixture_id} 不应升级`);
    }
    for (const s of fixture.unsolvable) {
      const text = redact.redactText(s.raw, table).text;
      const rw = s.rewrite_outcome === 'unavailable' ? { outcome: 'unavailable', enabled: false, code: 'CONFIG_UNAVAILABLE' } : { outcome: 'fallback', code: 'EMPTY_OUTPUT' };
      const p = planOnce(env, s.band, rw, text, table, new quota.Tracker());
      assert.ok(p.eligible, `${s.fixture_id} 应 eligible（${p.info.code}）`);
      assert.equal(p.info.trigger, EXPECT_TRIGGER[s.fixture_id], `${s.fixture_id} 触发码不符`);
    }
  });

  // 13. S2-M4-02：BEYOND_LOCAL_LENGTH / BEYOND_LOCAL_CAPACITY 专属判定断言
  await check('超长样本 ⇒ BEYOND_LOCAL_LENGTH；本地分层未就位 ⇒ BEYOND_LOCAL_CAPACITY', () => {
    const env = escEnv(svc.port, 'ok');
    const long = fixture.unsolvable.find((x) => x.fixture_id === 'esc-beyond-length');
    const longText = redact.redactText(long.raw, table).text;
    assert.ok(longText.length > 2000, '夹具超长样本脱敏后应 >2000 字符');
    const pLen = planOnce(env, 'summarize', { outcome: 'fallback', code: 'EMPTY_OUTPUT' }, longText, table, new quota.Tracker());
    assert.equal(pLen.eligible, true);
    assert.equal(pLen.info.trigger, escalate.TRIGGER.BEYOND_LOCAL_LENGTH);

    const cap = fixture.unsolvable.find((x) => x.fixture_id === 'esc-beyond-capacity');
    const capText = redact.redactText(cap.raw, table).text;
    const pCap = planOnce(env, 'summarize', { outcome: 'unavailable', enabled: false, code: 'CONFIG_UNAVAILABLE' }, capText, table, new quota.Tracker());
    assert.equal(pCap.eligible, true);
    assert.equal(pCap.info.trigger, escalate.TRIGGER.BEYOND_LOCAL_CAPACITY);
  });

  await new Promise((resolve) => svc.server.close(resolve));
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
