#!/usr/bin/env node
'use strict';

/**
 * s1a 门控外部判定「上下文 + 风险极性」修复复验（纯本地桩，零真实网络/模型调用）。
 * Gate external decider context + risk-noul polarity checks (local stubs only, no real network).
 * 覆盖：buildBody / guardEgress fail-closed / chain→index→remote 全链路脱敏 state /
 * resolveAction 的 t2-nonself-cert-* 极性与旧 ref 兼容 / EGRESS judge 第 4 参脱敏上下文 / 行数红线。
 * Fixtures synthetic/dev-pass; last line N passed, M failed.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const remote = require(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'));
const { buildActionState, buildEgressState } = require(path.join(ROOT, 'src', 'gate', 'state-text'));
const { resolveAction } = require(path.join(ROOT, 'src', 'gate', 'resolve-action'));
const { judge, breaker } = require(path.join(ROOT, 'src', 'gate', 'egress-gate'));
const { migrate, openDb } = require(path.join(ROOT, 'src', 'migrate'));
const types = require(path.join(ROOT, 'src', 'gate', 'sanitize', 'types'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

// 合成敏感样例分段拼接（避免源码内出现完整号码字面量）/ synthetic secrets assembled from parts
const PHONE = ['138', '00138', '000'].join('');
const ID_BASE = '11010119900307001';
function makeId(body17) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(body17[i]) * w[i];
  return body17 + codes[sum % 11];
}
const IDCARD = makeId(ID_BASE);

const NOUL_ASK = { criterionId: 'c.ctx', criterionVersion: '1', primitive: 'noul',
  candidates: ['yes', 'no'], question: '是否满足非自证风险条件？', thresholdRef: 't2-nonself-cert-submit' };
const FIXTURE_REPLY = { model: 'mock-remote',
  answers: { q0: { type: 'noul', noul: 0.88, probabilities: { yes: 0.88, no: 0.12 } } } };

/** 桩拦 node:child_process 后重载 remote/index/chain，零真实子进程与网络 / stub spawnSync via Module._load */
function loadStubbed() {
  const calls = [];
  const Module = require('node:module');
  const origLoad = Module._load;
  const paths = ['src/gate/deciders/remote', 'src/gate/deciders/index', 'src/gate/deciders/chain']
    .map((p) => require.resolve(path.join(ROOT, p)));
  Module._load = function (request, ...rest) {
    if (request === 'node:child_process') {
      return { spawnSync: (...args) => {
        calls.push(args);
        return { status: 0, stdout: JSON.stringify(FIXTURE_REPLY), stderr: '' };
      } };
    }
    return origLoad.call(this, request, ...rest);
  };
  try {
    for (const p of paths) delete require.cache[p];
    const r = require(paths[0]);
    const idx = require(paths[1]);
    const ch = require(paths[2]);
    return { remote: r, index: idx, chain: ch, calls };
  } finally {
    Module._load = origLoad;
  }
}

function chainEnv(home) {
  return {
    S1A_HOME: home,
    S1A_DECIDER_CHAIN: 'moark',
    S1A_GATE_PROVIDER: 'moark',
    S1A_M3_AUTHORIZED: '1',
    S1A_DECIDER_KEY: 'fixture-key-xxxx',
    S1A_DECIDER_URL: 'https://moark.invalid/v1/systemone',
    S1A_GATE_STATE_ENABLED: '1',
  };
}

function egEnv() {
  const fix = path.join(ROOT, 'src', 'gate', 'egress-gate', 'fixtures');
  return {
    S1A_GATE_JUDGE: 'stub',
    S1A_GATE_CRITERIA: path.join(fix, 'criteria'),
    S1A_GATE_OBJECTS: path.join(fix, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(fix, 'thresholds', 'thresholds-v1.json'),
  };
}

function main() {
  // 1. buildBody 第 3 参 / buildBody optional state
  check('buildBody：显式 state 透传，未传仍为 ""，超长截断 ≤800', () => {
    assert.equal(remote.buildBody(NOUL_ASK, 'm', '业务上下文').state, '业务上下文');
    assert.equal(remote.buildBody(NOUL_ASK, 'm').state, '');
    assert.equal(remote.buildBody(NOUL_ASK, 'm', null).state, '');
    assert.equal(remote.buildBody(NOUL_ASK, 'm', 'x'.repeat(1200)).state.length, 800);
  });

  // 2. guardEgress 覆盖 state：命中手机号/身份证即拒发 / state sensitive spans block before spawn
  check('guardEgress：state 含合成手机号或身份证 → EGRESS_BLOCKED 且子进程零调用', () => {
    for (const secret of [PHONE, IDCARD]) {
      const { remote: fresh, calls } = loadStubbed();
      const env = chainEnv('/tmp/unused-egress-blocked');
      assert.throws(() => fresh.decide(NOUL_ASK, env, { state: `上下文手机号 ${secret} 备注` }),
        (e) => e.code === 'EGRESS_BLOCKED');
      assert.equal(calls.length, 0);
    }
  });

  // 2b. buildActionState 纯函数：脱敏五类与疑似、去控制字符、截断与循环 context 安全
  check('buildActionState：命中+疑似全脱敏、控制字符剥除、循环 context 与超长截断安全', () => {
    const cyc = { note: '正常备注' };
    cyc.self = cyc;
    const s = buildActionState(`订单已签收，联系电话 ${PHONE}，卡号 ${IDCARD}\u0000\u0007`, { ...cyc, extra: 'y'.repeat(900) });
    assert.ok(s.includes('订单已签收'));
    assert.ok(s.includes('[脱敏]'));
    assert.ok(!s.includes(PHONE) && !s.includes(IDCARD));
    assert.ok(!/[\x00-\x08]/.test(s) && s.length <= 800);
    assert.equal(buildActionState('业务'.repeat(50), { a: 1 }, 50).length, 50);
  });

  // 3. chain.decide → index.decide → remote.decide 全链路携带脱敏 state
  check('全链路 chain→remote：S1A_TARGET_BODY.state 含业务词、不含敏感号码、长度 ≤800', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-ctx-chain-'));
    try {
      const { chain, calls } = loadStubbed();
      const env = chainEnv(home);
      const out = chain.decide({
        criterion: NOUL_ASK, env, taskId: 't-ctx-1', db: null,
        input: `订单投诉处理单 ${PHONE} 跟进`,
        context: { tenantHint: 'tenant-alpha', idCard: IDCARD },
      });
      assert.equal(out.exhausted, undefined);
      assert.equal(out.dist.noul, 0.88);
      assert.equal(calls.length, 1);
      const body = JSON.parse(calls[0][2].env.S1A_TARGET_BODY);
      assert.equal(calls[0][2].env.S1A_TARGET_URL, 'https://moark.invalid/v1/systemone');
      assert.ok(body.state.length > 0 && body.state.length <= 800);
      assert.ok(body.state.includes('订单投诉处理单') && body.state.includes('tenant-alpha'));
      assert.ok(!body.state.includes(PHONE) && !body.state.includes(IDCARD));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // 3b. 默认关总开关：未设/'0' 时 body.state 恒 ''，塞敏感串也不触发 state EGRESS_BLOCKED
  check('开关默认关：remote.decide 未开 S1A_GATE_STATE_ENABLED 时 state 恒空且敏感串不误拦', () => {
    for (const flag of [undefined, '0']) {
      const { remote: fresh, calls } = loadStubbed();
      const env = { ...chainEnv('/tmp/unused-flag-off'), S1A_GATE_STATE_ENABLED: flag };
      if (flag === undefined) delete env.S1A_GATE_STATE_ENABLED;
      fresh.decide(NOUL_ASK, env, { state: `未脱敏手机号 ${PHONE} 与身份证 ${IDCARD}` });
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(calls[0][2].env.S1A_TARGET_BODY).state, '');
    }
  });

  // 3c. S2 P1 回归：两条 PoC + 3200 条确定性 fuzz，buildActionState 输出对 guardEgress 零误触
  check('S2 P1：PoC 不触发 EGRESS_BLOCKED，3200 fuzz 输出均零 hit 零 suspect，空 context 不拼噪声', () => {
    const pocs = ['工号abcdefgh' + PHONE, '手机号 138\x001234567', '手机号 138\x000138000'];
    const { remote: fresh, calls } = loadStubbed();
    for (const raw of pocs) {
      const s = buildActionState(raw);
      assert.ok(!s.includes(PHONE));
      assert.doesNotThrow(() => fresh.decide(NOUL_ASK, chainEnv('/tmp/unused-poc'), { state: s }), 'PoC 不得 EGRESS_BLOCKED');
    }
    assert.ok(calls.length === pocs.length);
    let seed = 20261230;
    const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    const alphabet = 'abcdefghijkmnopqrstuvwxyz0123456789';
    const prefixes = ['工号', '账号', '手机号', '身份证', '电话:', 'hello ', '备注 '];
    const ctrls = ['\x00', '\x1b', '\r', ''];
    let nonEmpty = 0; let fallbackEmpty = 0;
    for (let i = 0; i < 3200; i += 1) {
      let body = '';
      const len = 6 + rnd(15);
      for (let j = 0; j < len; j += 1) {
        body += (rnd(4) === 0 ? String(rnd(10)) : alphabet[rnd(alphabet.length)]) + ctrls[rnd(ctrls.length)];
      }
      const input = prefixes[rnd(prefixes.length)] + (rnd(2) ? '' : 'abcdefgh') + body;
      const s = buildActionState(input, i % 3 === 0 ? { v: body } : undefined);
      const d = types.detect(s);
      const sus = types.findSuspects(s, d.claimed, d.suspects);
      assert.ok(d.hits.length === 0 && sus.length === 0, `fuzz #${i} 仍含敏感片段`);
      if (s.length > 0) nonEmpty += 1; else fallbackEmpty += 1;
    }
    assert.ok(buildActionState('hello').includes('hello'));
    assert.ok(!buildActionState('hello', {}).includes('上下文'));
    assert.ok(buildActionState('hello', { orderId: 'A100' }).includes('A100'));
    console.log(`  · fuzz 3200: 非空 ${nonEmpty} 条，安全降级空串 ${fallbackEmpty} 条，guardEgress 误触 0 次`);
  });

  // 4. resolveAction：C3 风险阈值 ref 取 dist.noul 保极性，旧 t1 行为 100% 不变
  check('resolveAction：t2-nonself-cert-* 0.9→band9 / 0.05→band0；旧 t1 的 0.05 仍 top1=0.95', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-ctx-db-'));
    try {
      const env = { S1A_HOME: home };
      migrate({ env });
      const db = openDb(env);
      try {
        db.prepare(`INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at)
          VALUES (?, ?, 'derived', 1, ?)`).run('c.ctx', '1', '2026-01-01T00:00:00Z');
        const table = {};
        for (let i = 0; i < 10; i += 1) table[`band_${i}`] = i >= 5 ? 'ask' : 'local';
        const ins = db.prepare(`INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id)
          VALUES (?, 1, ?, '2026-01-01T00:00:00Z', 't-tenant')`);
        ins.run('t2-nonself-cert-submit', JSON.stringify(table));
        ins.run('t1', JSON.stringify(table));
        const crit = (ref) => ({ ...NOUL_ASK, criterionId: 'c.ctx', thresholdRef: ref });
        const hi = resolveAction(db, crit('t2-nonself-cert-submit'), { noul: 0.9 }, 't-tenant');
        assert.equal(hi.top1, 0.9);
        assert.equal(hi.band, 9);
        assert.equal(hi.action, 'ask');
        const lo = resolveAction(db, crit('t2-nonself-cert-submit'), { noul: 0.05 }, 't-tenant');
        assert.equal(lo.top1, 0.05);
        assert.equal(lo.band, 0);
        assert.equal(lo.action, 'local');
        const legacy = resolveAction(db, crit('t1'), { noul: 0.05 }, 't-tenant');
        assert.equal(legacy.top1, 0.95);
        assert.equal(legacy.band, 9);
        assert.throws(() => resolveAction(db, crit('t2-nonself-cert-submit'), { noul: 1.2 }, 't-tenant'),
          /noul dist is not numeric/);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // 5. EGRESS judge：第 4 参 state 脱敏可读；clean 与命中路径行为不回归
  check('EGRESS judge：stub decide 第 4 参 state 含业务上下文、不含原敏感串，clean/hit 档位不回归', () => {
    breaker._reset();
    const seenStates = [];
    const payload = `客户反馈结算异常需复核，手机号 ${PHONE} 为联系人电话`;
    const answers = {
      noul: { noul: 0.9 },
      choice: { choice: { local: 0.05, strip: 0.8, summarize: 0.1, block: 0.05 } },
      score: { score: { risk: 0.2 } },
    };
    const decide = (c, e, provider, state) => {
      seenStates.push(state);
      assert.equal(typeof provider, 'string');
      return { provider, dist: answers[c.primitive], weightsSha: 'test' };
    };
    const rHit = judge({ tenant: 'synthetic-tenant', payload, target: 'dev', purpose: 'dev-pass' },
      egEnv(), { decide });
    assert.equal(rHit.band, 'strip');
    assert.ok(seenStates.length >= 1);
    for (const s of seenStates) {
      assert.ok(typeof s === 'string' && s.length > 0 && s.length <= 800);
      assert.ok(s.includes('客户反馈结算异常需复核'));
      assert.ok(!s.includes(PHONE));
    }
    breaker._reset();
    const cleanText = '请整理本周会议纪要，列出待办事项与责任人。';
    const rClean = judge({ tenant: 'synthetic-tenant', payload: cleanText, target: 'dev', purpose: 'dev-pass' },
      egEnv(), { decide: (c, e, p, state) => {
        assert.ok(state.includes('会议纪要'));
        return { provider: p, dist: { noul: 0.12 }, weightsSha: 't' };
      } });
    assert.equal(rClean.band, 'local');
    const es = buildEgressState(`联系 ${PHONE} 处理`, [{ start: 3, end: 3 + PHONE.length, placeholder: 'PHONE' }]);
    assert.ok(es.includes('PHONE') && !es.includes(PHONE));
  });

  // 6. 行数自检：全部改动/新增源码文件与测试件本身 ≤300（state-text ≤120）
  check('行数红线：全部改动/新增源码与测试件 ≤300 行（state-text ≤120）', () => {
    const files = [
      ['src/gate/state-text.js', 120],
      ['src/gate/deciders/remote.js', 300],
      ['src/gate/deciders/index.js', 300],
      ['src/gate/deciders/chain.js', 300],
      ['src/gate/request.js', 300],
      ['src/gate/resolve-action.js', 300],
      ['src/gate/egress-gate/adapter.js', 300],
      ['src/gate/egress-gate/judge.js', 300],
      ['tools/gate-state-context.test.js', 300],
    ];
    for (const [rel, max] of files) {
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length - 1;
      assert.ok(lines <= max, `${rel} 行数 ${lines} 超过 ${max}`);
    }
  });
}

main();
console.log(`\ngate-state-context test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
