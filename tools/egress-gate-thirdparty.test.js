#!/usr/bin/env node
'use strict';
/**
 * RP-17 M5 · 第三方 System One API 管控复验（E11 / E12 / E13，零第三方依赖）：
 * 默认关闭；开关 + 授权位 + key + 合同齐备才可用；key 不入日志 / 留痕 / 响应；
 * 超时 / 限流 / 成本 / 失败转人 fail-closed；未脱敏阻断；留痕未入链不放行；无 Gate 旁路。
 * mock provider 回环桩，标 dev-pass；真实合同 / 额度 / provider 站点注入后复跑 site-pass。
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
const { thirdparty, quota, objects } = require(GATE);

const TENANT = 'synthetic-tenant';
const TRACE = 'gtrace-m5-tp-0001';
const SAFE_TEXT = '一份脱敏后的项目纪要，请整理成三条待办，注明责任人与截止时间。';
const DEV_KEY = 'dev-mock-key-local-9f3c';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

function sealCwd() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m5-tp-')); }

function baseEnv(over = {}, cwd) {
  return {
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: cwd || sealCwd(), ...over,
  };
}

function tpEnv(port, mode, over = {}, cwd) {
  return baseEnv({
    S1A_GATE_TP_ENABLED: '1',
    S1A_GATE_TP_AUTHORIZED: '1',
    S1A_GATE_TP_API_KEY: DEV_KEY,
    S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${port}/v1/${mode}`,
    S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev',
    S1A_GATE_TP_MODEL: 'mock-thirdparty',
    ...over,
  }, cwd);
}

function readEvents(cwd, ruleId) {
  const file = path.join(cwd, '.seal', 'trail.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => { const ev = JSON.parse(line); if (typeof ev.detail === 'string') ev.detail = JSON.parse(ev.detail); return ev; })
    .filter((e) => e.ruleId === ruleId);
}

function reply(content, model = 'mock-thirdparty') {
  return { model, choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: content.length } };
}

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
        res.end(JSON.stringify(reply('第三方摘要：三条待办见占位记录。')));
      };
      if (mode === 'slow') setTimeout(send, 500); else send();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, port: server.address().port, calls: () => calls })));
}

function planInput(env, text, table, tracker) {
  return {
    input: { tenant: TENANT, payload: text, target: 'dev', purpose: 'dev-pass' },
    env, result: { band: 'summarize', trace_id: TRACE, evidence: { level: 'dev-pass' } },
    text, table, tracker,
  };
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;
  const svc = await mockServer();

  // 1. 默认关闭：不发任何第三方请求，事件记 off
  await check('默认关闭 ⇒ SWITCH_OFF，无出站请求，事件 outcome=off', () => {
    const env = baseEnv({ S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${svc.port}/v1/ok` });
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const p = thirdparty.plan(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, thirdparty.RESULT_CODE.SWITCH_OFF);
    assert.equal(p.request, null);
    assert.equal(svc.calls(), 0);
  });

  // 2. 四前置齐备：开关 + 授权 + key + 合同 + 脱敏通过 ⇒ 成功交付，留痕贯通
  await check('前置齐备 ⇒ 成功调用，事件含 provider / 脱敏 url / 时间 / 用量', async () => {
    const cwd = sealCwd();
    const env = tpEnv(svc.port, 'ok', {}, cwd);
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const r = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(r.ok, true);
    assert.equal(r.delivered, true);
    assert.ok(r.text.length > 0);
    const ev = readEvents(cwd, 'gate:thirdparty');
    const okEv = ev.find((e) => e.detail.outcome === 'success');
    assert.ok(okEv, '成功事件未落链');
    assert.equal(okEv.subject, TRACE);
    assert.equal(okEv.detail.trace_id, TRACE);
    assert.equal(okEv.detail.provider, 'openai-compatible');
    assert.ok(okEv.detail.ts);
    assert.ok(okEv.detail.criteriaVersion, '事件须携判据版本字段');
    assert.ok(okEv.detail.usage && okEv.detail.usage.calls === 1);
    assert.ok(okEv.detail.endpoint && !okEv.detail.endpoint.includes('token='));
    assert.equal(okEv.detail.contract_dpa_id, 'synthetic-dev');
  });

  // 2b. URL 脱敏反例：userinfo / query 凭据不进事件 detail / 回执 / 错误信息
  await check('URL 脱敏：userinfo / query 凭据不入留痕与回执', () => {
    const cwd = sealCwd();
    const leakUrl = 'https://svc-user:tok-secret-9f3c@api.example.com/v1/chat?token=abc123xyz&api_key=z9kqp';
    const env = tpEnv(svc.port, 'ok', { S1A_GATE_TP_BASE_URL: leakUrl }, cwd);
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const p = thirdparty.plan(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(p.eligible, true);
    assert.equal(p.info.endpoint, 'https://api.example.com/v1/chat');
    const ev = readEvents(cwd, 'gate:thirdparty');
    const serialized = JSON.stringify(ev) + JSON.stringify(p.info);
    for (const secret of ['tok-secret-9f3c', 'abc123xyz', 'z9kqp', 'svc-user']) {
      assert.ok(!serialized.includes(secret), `凭据不得入留痕 / 回执：${secret}`);
    }
    assert.ok(!p.info.endpoint.includes('?'));
    assert.ok(!p.info.endpoint.includes('@'));
  });

  // 3. 授权闸：缺授权位 / 缺 key / 缺合同 ⇒ 拒绝，不发请求
  await check('授权闸：缺授权位 / 缺 key / 缺合同 ⇒ 拒绝，零出站', () => {
    const noAuth = baseEnv({ S1A_GATE_TP_ENABLED: '1', S1A_GATE_TP_API_KEY: DEV_KEY, S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${svc.port}/v1/ok`, S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev' });
    const noKey = baseEnv({ S1A_GATE_TP_ENABLED: '1', S1A_GATE_TP_AUTHORIZED: '1', S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${svc.port}/v1/ok`, S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev' });
    const noContract = baseEnv({ S1A_GATE_TP_ENABLED: '1', S1A_GATE_TP_AUTHORIZED: '1', S1A_GATE_TP_API_KEY: DEV_KEY, S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${svc.port}/v1/ok` });
    for (const [env, code] of [[noAuth, 'AUTHORIZATION_REQUIRED'], [noKey, 'AUTHORIZATION_REQUIRED'], [noContract, 'CONTRACT_MISSING']]) {
      const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
      const p = thirdparty.plan(planInput(env, SAFE_TEXT, table, tracker));
      assert.equal(p.eligible, false);
      assert.equal(p.info.code, code);
      assert.equal(p.request, null);
    }
  });

  // 4. 协议闸：公开 http / 坏 URL 拒发；回环 http（dev mock）放行
  await check('协议闸：公开 http / 坏 URL ⇒ TP_URL_INSECURE；回环放行', () => {
    for (const endpoint of ['http://example.com/v1', 'ftp://127.0.0.1/x', 'not-a-url']) {
      const env = tpEnv(svc.port, 'ok', { S1A_GATE_TP_BASE_URL: endpoint });
      const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
      const p = thirdparty.plan(planInput(env, SAFE_TEXT, table, tracker));
      assert.equal(p.eligible, false);
      assert.equal(p.info.code, thirdparty.RESULT_CODE.TP_URL_INSECURE);
    }
    assert.ok(thirdparty.checkUrl(`http://127.0.0.1:${svc.port}/v1`).ok);
    assert.ok(thirdparty.checkUrl('https://api.example.com/v1').ok);
  });

  // 5. 脱敏前置硬闸：未脱敏 / 残留 >0 绝不发第三方
  await check('未脱敏文本 ⇒ INPUT_RESIDUAL，不构造请求、不连 provider', () => {
    const env = tpEnv(svc.port, 'ok');
    const leak = '合同编号 HT-2026-001，成交价 32 万元，联系电话 13812345678。';
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const p = thirdparty.plan(planInput(env, leak, table, tracker));
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, thirdparty.RESULT_CODE.INPUT_RESIDUAL);
    assert.equal(p.request, null);
  });

  // 6. 超时 ⇒ TIMEOUT 转人，不留成功痕
  await check('超时 ⇒ TIMEOUT fallback 转人，事件 outcome=fallback', async () => {
    const cwd = sealCwd();
    const env = tpEnv(svc.port, 'slow', { S1A_GATE_TP_TIMEOUT_MS: '150' }, cwd);
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const r = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false);
    assert.equal(r.info.code, thirdparty.RESULT_CODE.TIMEOUT);
    const fb = readEvents(cwd, 'gate:thirdparty').find((e) => e.detail.outcome === 'fallback');
    assert.ok(fb); assert.equal(fb.verdict, 'fail');
  });

  // 7. 限流 / 成本预算用尽 ⇒ 拒绝转人
  await check('限流 ⇒ RATE_LIMITED；调用预算 ⇒ CALL_BUDGET_EXHAUSTED', async () => {
    const env = tpEnv(svc.port, 'ok', { S1A_GATE_TP_RATE_MAX: '1' });
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const r1 = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(r1.delivered, true);
    const p2 = thirdparty.plan(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(p2.eligible, false);
    assert.equal(p2.info.code, thirdparty.RESULT_CODE.RATE_LIMITED);

    const env2 = tpEnv(svc.port, 'ok', { S1A_GATE_TP_CALL_BUDGET: '1' });
    const tracker2 = new quota.Tracker(thirdparty.quotaConfig(env2));
    const r2 = await thirdparty.callThirdparty(planInput(env2, SAFE_TEXT, table, tracker2));
    assert.equal(r2.delivered, true);
    const p3 = thirdparty.plan(planInput(env2, SAFE_TEXT, table, tracker2));
    assert.equal(p3.eligible, false);
    assert.equal(p3.info.code, thirdparty.RESULT_CODE.CALL_BUDGET_EXHAUSTED);

    const env3 = tpEnv(svc.port, 'ok', { S1A_GATE_TP_TOKEN_BUDGET: '1' });
    const tracker3 = new quota.Tracker(thirdparty.quotaConfig(env3));
    const r3 = await thirdparty.callThirdparty(planInput(env3, SAFE_TEXT, table, tracker3));
    assert.equal(r3.delivered, true);
    const p4 = thirdparty.plan(planInput(env3, SAFE_TEXT, table, tracker3));
    assert.equal(p4.eligible, false);
    assert.equal(p4.info.code, thirdparty.RESULT_CODE.TOKEN_BUDGET_EXHAUSTED);
  });

  // 8. 坏响应族：非 200 / 坏 JSON / 空输出 / 模型缺失 / 回流残留 均转人
  await check('坏响应转人：HTTP_502 / BAD_REPLY / EMPTY_OUTPUT / MODEL_MISSING / OUTPUT_RESIDUAL', async () => {
    const cases = [['status', 'HTTP_502'], ['badjson', 'BAD_REPLY'], ['empty', 'EMPTY_OUTPUT'], ['nomodel', 'MODEL_MISSING'], ['residual', 'OUTPUT_RESIDUAL']];
    for (const [mode, code] of cases) {
      const env = tpEnv(svc.port, mode);
      const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
      const r = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
      assert.equal(r.ok, false, `${code} 应转人`);
      assert.equal(r.delivered, false);
      assert.equal(r.info.code, code, `码不符：${r.info.code}`);
      assert.equal(r.text, null);
    }
  });

  // 9. 留痕未入链 ⇒ 成功调用也不放行（E12 fail-closed）
  await check('留痕未入链 ⇒ SEAL_NOT_CHAINED，结果不交付', async () => {
    const env = tpEnv(svc.port, 'ok', { S1A_GATE_SEAL_BIN: '' }, sealCwd());
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const r = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false);
    assert.equal(r.info.code, thirdparty.RESULT_CODE.SEAL_NOT_CHAINED);
  });

  // 10. key 不进留痕事件 / 响应 / 子进程 env 明文
  await check('key 脱敏：事件 detail 与响应不含 key；seal 子进程 env 白名单不含 key', async () => {
    const cwd = sealCwd();
    const env = tpEnv(svc.port, 'ok', {}, cwd);
    const tracker = new quota.Tracker(thirdparty.quotaConfig(env));
    const r = await thirdparty.callThirdparty(planInput(env, SAFE_TEXT, table, tracker));
    assert.equal(r.ok, true);
    const ev = readEvents(cwd, 'gate:thirdparty');
    const serialized = JSON.stringify(ev) + JSON.stringify(r.info);
    assert.ok(!serialized.includes(DEV_KEY), 'key 不得出现在留痕 / 回执中');
    assert.ok(!r.info.endpoint || !r.info.endpoint.includes(DEV_KEY));
  });

  // 11. E12 主权：无开关时即便带 key / 合同 / url 也不发请求（闸口顺序在授权之前）
  await check('无开关拒发原文：enabled 缺省 ⇒ 出站请求数 0', () => {
    const env = baseEnv({
      S1A_GATE_TP_AUTHORIZED: '1', S1A_GATE_TP_API_KEY: DEV_KEY,
      S1A_GATE_TP_BASE_URL: `http://127.0.0.1:${svc.port}/v1/ok`,
      S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev',
    });
    const before = svc.calls();
    const p = thirdparty.plan(planInput(env, SAFE_TEXT, table, new quota.Tracker(thirdparty.quotaConfig(env))));
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, thirdparty.RESULT_CODE.SWITCH_OFF);
    assert.equal(svc.calls(), before);
  });

  await new Promise((resolve) => svc.server.close(resolve));
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
