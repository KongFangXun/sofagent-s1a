#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · M8-S2-01 stand-in 鉴权接线复验（零第三方依赖，dev 夹具）：
 *  - tryRewrite 透传注入的 transport；stand-in 下 Bearer 头经 `headers` 注入 transport；
 *  - key 不入回执 / 留痕事件 / 错误 message；开关缺省关闭 / http 端点仍 ENDPOINT_NOT_LOCAL。
 * 本件不触网；夹具 synthetic，不冒充 site-pass。末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const { rewrite, breaker, objects } = require(GATE);

const TENANT = 'synthetic-tenant';
const CLEAN = { tenant: TENANT, payload: '请把本周项目会议纪要整理成三条待办。', target: 'dev', purpose: 'dev-pass' };
const STANDIN_KEY = 'standin-probe-key-7f3c-not-real';

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}
function baseEnv(over = {}) {
  return {
    S1A_GATE_JUDGE: 'stub', S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'), ...over,
  };
}
function rolesEnv(over = {}) {
  return {
    S1A_GATE_REWRITE: '1', S1A_GATE_LOCAL_ENDPOINT: 'http://127.0.0.1:1/v1',
    S1A_GATE_LOCAL_MODEL_JUDGE: 'stub-0.8b-local', S1A_GATE_LOCAL_MODEL_REWRITE: 'stub-3b-local',
    S1A_GATE_LOCAL_MODEL_HIGHFID: 'stub-35b-local', ...over,
  };
}
function reply(content, model = 'standin-remote-model') {
  return { model, choices: [{ message: { content } }] };
}

async function main() {
  const table = objects.loadObjectTable(baseEnv()).table;
  const trail = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-si-'));
  const standinEnv = baseEnv(rolesEnv({
    S1A_GATE_REWRITE_STANDIN: '1',
    S1A_GATE_REWRITE_STANDIN_BASE_URL: 'https://127.0.0.1:1/v1',
    S1A_GATE_REWRITE_STANDIN_MODEL: 'standin-remote-model',
    S1A_GATE_REWRITE_STANDIN_KEY: STANDIN_KEY,
    S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trail,
  }));

  await check('stand-in：Bearer 头经 headers 透传 transport；key 不入回执 / 留痕', async () => {
    breaker._reset();
    const cap = { headers: null };
    const capTransport = async ({ headers }) => {
      cap.headers = headers || null;
      return { status: 200, body: JSON.stringify(reply('摘要：三条待办见占位记录。')) };
    };
    const rw = await rewrite.tryRewrite({ env: standinEnv, input: CLEAN, text: '规则脱敏后的摘要文本。', table, transport: capTransport });
    assert.equal(rw.ok, true);
    assert.equal(rw.info.provider, 'remote-standin');
    assert.equal(cap.headers.Authorization, `Bearer ${STANDIN_KEY}`);
    const trailFile = path.join(trail, '.seal', 'trail.jsonl');
    const trailText = fs.existsSync(trailFile) ? fs.readFileSync(trailFile, 'utf8') : '';
    assert.ok(!(JSON.stringify(rw.info) + trailText).includes(STANDIN_KEY), 'stand-in key 不得入回执 / 留痕');
  });

  await check('stand-in 缺省关闭：远程 https 端点仍 ENDPOINT_NOT_LOCAL 拒发', () => {
    const p = rewrite.plan({
      input: CLEAN, env: baseEnv(rolesEnv({ S1A_GATE_LOCAL_ENDPOINT: 'https://api.example.com/v1' })),
      tenant: TENANT, text: 't。', band: 'summarize', table,
    });
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'ENDPOINT_NOT_LOCAL');
  });

  await check('stand-in 开启但 http 端点 ⇒ ENDPOINT_NOT_LOCAL（不降级协议）', () => {
    const p = rewrite.plan({
      input: CLEAN, env: baseEnv({ ...standinEnv, S1A_GATE_REWRITE_STANDIN_BASE_URL: 'http://127.0.0.1:1/v1' }),
      tenant: TENANT, text: 't。', band: 'summarize', table,
    });
    assert.equal(p.eligible, false);
    assert.equal(p.info.code, 'ENDPOINT_NOT_LOCAL');
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
