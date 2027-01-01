#!/usr/bin/env node
'use strict';
/**
 * RP-17 M7 · E7 常驻 seal 通道复验（零第三方依赖，synthetic/dev-pass）：
 *  - serve 常驻正常落链：seq 递增、与纯 CLI 同链可 verify；
 *  - 通道级失败（子进程崩溃 / 坏回执 / 超时）⇒ 回退纯 CLI 一次性留痕，仍 fail-closed；
 *  - S1A_GATE_SEAL_SERVE=0 强制纯 CLI；env 白名单不透传业务钥。
 * 夹具 synthetic/dev-pass；mock 桩仅用于通道故障注入，不冒充 site-pass/真链。末行 N passed, M failed。
 * 注：seal 链 ≥2 条记录才判 chain=ok；单条为 insufficient（既有口径，不放宽）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');
const seal = require(path.join(GATE, 'seal'));
const serve = require(path.join(GATE, 'seal-serve'));

const TENANT = 'synthetic-tenant';
let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n').join('\n      ')}`); });
}

function trailDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m7-seal-')); }
function baseEnv(over = {}) {
  return { SEAL_HMAC_KEY: 'test-key-m7', S1A_GATE_SEAL_BIN: SEAL_BIN, ...over };
}
function gateResult(traceId, band = 'local') {
  return {
    trace_id: traceId, band, criteriaVersion: 'v1', objectsVersion: 'v1', provider: 'local',
    probabilities: {}, threshold: 0.5, evidence: { level: 'unspecified' }, reasons: [],
  };
}
const input = { tenant: TENANT, target: 'dev', purpose: 'dev-pass' };

/** 真链 verify：调真实 seal CLI trail --verify，返回 header {chain, records} */
function verify(trailCwd) {
  const r = spawnSync(process.execPath, [SEAL_BIN, 'trail', '--verify', '--json'], {
    cwd: trailCwd, encoding: 'utf8', env: { ...process.env, SEAL_HMAC_KEY: 'test-key-m7' },
  });
  return { rc: r.status, header: JSON.parse(r.stdout.split('\n')[0]) };
}

/** 故障注入 fake bin：serve 按模式崩溃/吐坏回执/挂起/错位 id/迟到回执；--event 转发真 CLI（模式固化进脚本） */
function writeFakeBin(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m7-fake-'));
  const bin = path.join(dir, 'fake-seal.js');
  const real = SEAL_BIN;
  const script = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--serve')) {
  const mode = ${JSON.stringify(mode)};
  if (mode === 'crash') process.exit(1);
  if (mode === 'garbage') { process.stdout.write('not-json\\n'); setInterval(() => {}, 1000); }
  if (mode === 'hang') { setInterval(() => {}, 1000); }
  if (mode === 'mismatch' || mode === 'late') {
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const reqs = [];
    rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      let req; try { req = JSON.parse(t); } catch { return; }
      reqs.push(req);
      if (mode === 'mismatch') {
        if (reqs.length === 2) {
          const [a, b] = reqs;
          // 先把第二条的 id 错配给第一条（错位回执），再给第二条自身回执
          process.stdout.write(JSON.stringify({ id: b.id, ok: true, seq: 99 }) + '\\n');
          process.stdout.write(JSON.stringify({ id: b.id, ok: true, seq: 98 }) + '\\n');
        }
      } else if (mode === 'late') {
        if (reqs.length === 1) {
          setTimeout(() => process.stdout.write(JSON.stringify({ id: req.id, ok: true, seq: 7 }) + '\\n'), 1600);
        } else {
          process.stdout.write(JSON.stringify({ id: req.id, ok: true, seq: 8 }) + '\\n');
        }
      }
    });
    return;
  }
  process.exit(1);
}
const r = spawnSync(process.execPath, [${JSON.stringify(real)}, ...args], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

async function main() {
  // 1. serve 常驻正常：两条事件 seq 递增，真链 verify ok/2
  await check('serve 常驻正常：两条事件 seq=1/2，trail --verify chain=ok records=2', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const env = baseEnv({ S1A_GATE_SEAL_CWD: cwd });
    const a = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-a') });
    const b = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-b') });
    assert.equal(a.recorded, true); assert.equal(b.recorded, true);
    assert.equal(a.seq, 1); assert.equal(b.seq, 2);
    seal.closeServe();
    const v = verify(cwd);
    assert.equal(v.rc, 0); assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 2. 强制纯 CLI（S1A_GATE_SEAL_SERVE=0）：两条 recorded=true，链路 verify ok/2
  await check('S1A_GATE_SEAL_SERVE=0 走纯 CLI：两条 recorded=true，chain=ok records=2', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const env = baseEnv({ S1A_GATE_SEAL_CWD: cwd, S1A_GATE_SEAL_SERVE: '0' });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-cli1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-cli2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    const v = verify(cwd);
    assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 3. serve 与纯 CLI 混写同一 trail：链连续可 verify（等价性）
  await check('serve 事件 + 纯 CLI 事件混写同一 trail：chain=ok records=2', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const env = baseEnv({ S1A_GATE_SEAL_CWD: cwd });
    const served = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-mix1') });
    assert.equal(served.recorded, true);
    const cli = seal.recordGateEvent({ env, input, result: gateResult('gtrace-m7-mix2') });
    assert.equal(cli.recorded, true);
    seal.closeServe();
    const v = verify(cwd);
    assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 4. 通道崩溃：serve 子进程退出 1 ⇒ 回退纯 CLI，两条 recorded=true
  await check('serve 子进程崩溃 ⇒ 回退纯 CLI，两条 recorded=true', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const fake = writeFakeBin('crash');
    const env = baseEnv({ S1A_GATE_SEAL_BIN: fake, S1A_GATE_SEAL_CWD: cwd });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-crash1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-crash2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    const v = verify(cwd);
    assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 5. 坏回执：serve 吐不可解析行 ⇒ 回退纯 CLI
  await check('serve 坏回执 ⇒ 回退纯 CLI，两条 recorded=true', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const fake = writeFakeBin('garbage');
    const env = baseEnv({ S1A_GATE_SEAL_BIN: fake, S1A_GATE_SEAL_CWD: cwd });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-gar1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-gar2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    const v = verify(cwd);
    assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 6. 超时：serve 不响应 ⇒ 超时回退纯 CLI（超时取 seal 超时闸；fake 挂起不回执，serve 定时必触发；
  //    阈值 1000ms 与错位用例对齐：回退纯 CLI 冷启动在全量负载调度下须留足冷启预算，短阈值会被
  //    spawnSync 自身 ETIMEDOUT 误杀；断言与回退语义不变）
  await check('serve 超时 ⇒ 回退纯 CLI，两条 recorded=true', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const fake = writeFakeBin('hang');
    const env = baseEnv({
      S1A_GATE_SEAL_BIN: fake, S1A_GATE_SEAL_CWD: cwd, S1A_GATE_SEAL_TIMEOUT_MS: '1000',
    });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-to1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-to2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    const v = verify(cwd);
    assert.equal(v.header.chain, 'ok'); assert.equal(v.header.records, 2);
  });

  // 7. 错位回执：id 配对下错配回执丢弃，不落到前一条；前一条超时回退纯 CLI
  await check('错位 id 回执按 id 丢弃：前一条回退 CLI，后一条按自身 id 兑现', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const fake = writeFakeBin('mismatch');
    const env = baseEnv({
      S1A_GATE_SEAL_BIN: fake, S1A_GATE_SEAL_CWD: cwd, S1A_GATE_SEAL_TIMEOUT_MS: '1000',
    });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-pair1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-pair2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    // y 按自身 id 兑现（fake seq 99）；x 未拿到错配回执，超时回退纯 CLI（真链 seq 1）
    assert.equal(y.seq, 99);
    assert.notEqual(x.seq, 99);
    const v = verify(cwd);
    // 仅 x 回退纯 CLI 落一条真链（y 走 fake 回执不写链）；单条为 insufficient（既有口径，不放宽）
    assert.equal(v.header.records, 1);
  });

  // 8. 超时摘除后迟到回执：孤儿 id 丢弃，不误配在途 / 后续请求（阈值 1000ms 与用例 6/7 对齐：
  //    回退纯 CLI 冷启动在全量负载调度下须留足冷启预算，短阈值会被 spawnSync 自身 ETIMEDOUT 误杀；
  //    fake 迟到回执 1600ms 晚于超时，孤儿摘除路径不变；断言与回退语义不变）
  await check('超时后迟到回执按孤儿 id 丢弃：不串号，两条均 fail-closed 落链', async () => {
    seal.closeServe();
    const cwd = trailDir();
    const fake = writeFakeBin('late');
    const env = baseEnv({
      S1A_GATE_SEAL_BIN: fake, S1A_GATE_SEAL_CWD: cwd, S1A_GATE_SEAL_TIMEOUT_MS: '1000',
    });
    const x = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-late1') });
    const y = await seal.recordGateEventAsync({ env, input, result: gateResult('gtrace-m7-late2') });
    assert.equal(x.recorded, true); assert.equal(y.recorded, true);
    // y 按自身 id 即时兑现（fake seq 8）；x 超时回退纯 CLI，迟到回执（seq 7）不落给任何在途请求
    assert.equal(y.seq, 8);
    assert.notEqual(x.seq, 7);
    const v = verify(cwd);
    // 仅 x 回退纯 CLI 落一条真链（y 走 fake 回执不写链）；单条为 insufficient（既有口径，不放宽）
    assert.equal(v.header.records, 1);
  });

  // 9. closeServe 收口：残留 pending 被 rejectAll 并清 timer，不悬挂定时器 / 句柄（R1-M7-02）
  await check('closeServe 收口：残留 pending 通道级 reject，timer 已清，无悬空句柄', async () => {
    seal.closeServe();
    const fake = writeFakeBin('hang');
    const cwd = trailDir();
    const childEnv = { ...process.env, SEAL_HMAC_KEY: 'test-key-m7' };
    const event = { surface: 'network', action: 'check', subject: 'gtrace-m7-close', verdict: 'blocked', detail: '{}', ruleId: 'gate:egress', actor: 'gate-service' };
    let rejected = null;
    const p = serve.recordServe(event, { bin: fake, cwd, childEnv, timeoutMs: 3000 })
      .catch((e) => { rejected = e; });
    serve.closeServe(); // 收口：先 rejectAll 清 pending/timer，再 kill 子进程
    await p.catch(() => {});
    assert.ok(rejected instanceof serve.ChannelError, `残留 pending 应被通道级错误 reject，实际 ${String(rejected)}`);
    seal.closeServe();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
