#!/usr/bin/env node
'use strict';

/**
 * RP-3 · remote 档双信号接入复验（零第三方依赖，纯函数直测，不联网、不落真实 key）。
 * RP-3 remote-tier signals: top-level energy/preview parsed with the shared signals module,
 * same contract as the self tier; bad shapes fail closed; missing/null reads as unmeasured.
 *
 * 覆盖：① System One noul / choice / score 与旧 `{dist}` 形态带合法 energy + preview →
 *  `parseReply` 透传正确 `energy/preview`，`signalLine(decision)` 成行；
 *  ② 缺键 / 显式 null → 双未测 null，signal 行省略（既有行为不变）；
 *  ③ 非法 energy（非数 / 越界 / NaN / Infinity / 对象）与非法 preview（非数组 / 空数组 /
 *  超 3 项 / 重复 candidate / 项内多余键 / weight 非法 / 反序 / 项非对象）→ fail-closed 抛错；
 *  ④ 既有 `{dist, model}` 必填语义与既有 remote 错误路径不回归；
 *  ⑤ 顶层未知多余键静默忽略；
 *  ⑥ energy=0 有效边界（0 与 null 可区分）；decide() 六键形状桩环境直测；授权闸 / https 闸 /
 *  guardEgress 三闸直测；legacy `{dist}` 坏包 fail-closed（桩拦子进程，.invalid 端点，无真实网络）。
 * Fixtures synthetic/dev-pass; stubbed reply does not impersonate a site-pass; last line N passed, M failed.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const remote = require(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'));
const { signalLine } = require(path.join(ROOT, 'src', 'gate', 'deciders', 'signals'));

let pass = 0;
let fail = 0;

function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 坏回包必须抛（fail-closed），不得静默当未测 / a bad reply must throw, never go unmeasured */
function rejects(name, reply, criterion) {
  check(name, () => assert.throws(
    () => remote.parseReply(reply, criterion, 'fb-model'),
    /fail-closed|须|闭集|残缺|矛盾|非数字|越界|非有限/,
  ));
}

// synthetic 判据夹具（synthetic/dev-pass，非站点签核判据）
const NOUL = { criterionId: 'c.noul', primitive: 'noul', candidates: ['yes', 'no'] };
const CHOICE = { criterionId: 'c.choice', primitive: 'choice', candidates: ['local', 'strip'] };
const SCORE = { criterionId: 'c.score', primitive: 'score', candidates: ['甲'] };

// synthetic System One 回包夹具：noul / choice / score 三原语 + 旧 `{dist}` 形态
function noulReply(over = {}) {
  return {
    model: 'mock-remote',
    energy: 0.42,
    preview: [{ candidate: 'local', weight: 0.6 }, { candidate: 'strip', weight: 0.4 }],
    answers: { q0: { type: 'noul', noul: 0.5, probabilities: { yes: 0.5, no: 0.5 } } },
    ...over,
  };
}
function choiceReply(over = {}) {
  return {
    model: 'mock-remote', energy: 0.7,
    preview: [{ candidate: 'local', weight: 0.8 }],
    answers: { q0: { probabilities: { c0: 0.6, c1: 0.4 } } },
    ...over,
  };
}
function scoreReply(over = {}) {
  return {
    model: 'mock-remote', energy: 0.55,
    preview: [{ candidate: '甲', weight: 0.9 }],
    answers: { q0: { score: 0.8 } },
    ...over,
  };
}
function legacyReply(over = {}) {
  return {
    dist: { noul: 0.5 }, model: 'mock-remote', energy: 0.3,
    preview: [{ candidate: 'strip', weight: 0.7 }],
    ...over,
  };
}

// 带 question 的 noul 判据（buildBody 要求非空 question）；fixture 回包 / 桩环境（.invalid 端点，key 占位）
const NOUL_ASK = { criterionId: 'c.noul', primitive: 'noul', candidates: ['yes', 'no'], question: '是否由本地处理？' };
const FIXTURE_REPLY = { model: 'mock-remote', energy: 0.42,
  preview: [{ candidate: 'local', weight: 0.6 }, { candidate: 'strip', weight: 0.4 }],
  answers: { q0: { type: 'noul', noul: 0.5, probabilities: { yes: 0.5, no: 0.5 } } } };
const FIXTURE_ENV = { S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: 'fixture-key-xxxx',
  S1A_DECIDER_URL: 'https://fixture.invalid/v1/systemone', S1A_GATE_PROVIDER: 'moark',
  S1A_DECIDER_MODEL: 'fixture-model' };

/** 桩装 spawnSync 后重载 remote；返回新实例与子进程调用记录（无真实子进程 / 网络）。
 *  Stub spawnSync via Module._load, reload remote; no real child process / network. */
function stubbedRemote() {
  const calls = [];
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'node:child_process') return { spawnSync: (...args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify(FIXTURE_REPLY), stderr: '' };
    } };
    return origLoad.call(this, request, ...rest);
  };
  const remotePath = require.resolve(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'));
  delete require.cache[remotePath];
  const fresh = require(remotePath);
  Module._load = origLoad;
  return { fresh, calls };
}

function main() {
  // 1. 合法双信号：System One noul / choice / score 透传正确
  check('noul 形态：合法 energy + preview 透传，dist/model 不变', () => {
    const r = remote.parseReply(noulReply(), NOUL, 'fb-model');
    assert.equal(r.model, 'mock-remote');
    assert.deepEqual(r.dist, { noul: 0.5 });
    assert.equal(r.energy, 0.42);
    assert.deepEqual(r.preview, [{ candidate: 'local', weight: 0.6 }, { candidate: 'strip', weight: 0.4 }]);
    assert.equal(signalLine(r), 'signal: energy=0.420 preview=local:0.60,strip:0.40');
  });
  check('choice 形态：合法双信号透传，signal 行成行', () => {
    const r = remote.parseReply(choiceReply(), CHOICE, 'fb-model');
    assert.equal(r.energy, 0.7);
    assert.deepEqual(r.preview, [{ candidate: 'local', weight: 0.8 }]);
    assert.equal(r.dist.choice.local, 0.6);
    assert.equal(r.dist.choice.strip, 0.4);
    assert.equal(signalLine(r), 'signal: energy=0.700 preview=local:0.80');
  });
  check('score 形态：合法双信号透传，dist.score 不变', () => {
    const r = remote.parseReply(scoreReply(), SCORE, 'fb-model');
    assert.equal(r.energy, 0.55);
    assert.deepEqual(r.preview, [{ candidate: '甲', weight: 0.9 }]);
    assert.equal(r.dist.score.甲, 0.8);
    assert.equal(signalLine(r), 'signal: energy=0.550 preview=甲:0.90');
  });
  check('旧 `{dist}` 形态：合法双信号同样透传', () => {
    const r = remote.parseReply(legacyReply(), NOUL, 'fb-model');
    assert.equal(r.model, 'mock-remote');
    assert.deepEqual(r.dist, { noul: 0.5 });
    assert.equal(r.energy, 0.3);
    assert.deepEqual(r.preview, [{ candidate: 'strip', weight: 0.7 }]);
    assert.equal(signalLine(r), 'signal: energy=0.300 preview=strip:0.70');
  });

  // 2. 缺键 / 显式 null = 未测（null），signal 行省略；既有行为不变
  check('System One 形态缺 energy/preview → 双未测 null，signalLine 返回 null', () => {
    const r = remote.parseReply(noulReply({ energy: undefined, preview: undefined }), NOUL, 'fb-model');
    assert.equal(r.energy, null);
    assert.equal(r.preview, null);
    assert.equal(signalLine(r), null);
  });
  check('旧 `{dist}` 形态缺 energy/preview → 双未测 null', () => {
    const r = remote.parseReply(legacyReply({ energy: undefined, preview: undefined }), NOUL, 'fb-model');
    assert.equal(r.energy, null);
    assert.equal(r.preview, null);
    assert.equal(signalLine(r), null);
  });
  check('显式 null → 未测（不抛）', () => {
    const r = remote.parseReply(legacyReply({ energy: null, preview: null }), NOUL, 'fb-model');
    assert.deepEqual(r, { dist: { noul: 0.5 }, model: 'mock-remote', energy: null, preview: null });
    assert.equal(signalLine(r), null);
  });
  check('顶层未知多余键静默忽略，不抛', () => {
    const r = remote.parseReply(legacyReply({ foo: 1, bar: [1, 2] }), NOUL, 'fb-model');
    assert.equal(r.energy, 0.3);
    assert.deepEqual(r.preview, [{ candidate: 'strip', weight: 0.7 }]);
  });

  // 3. 非法 energy fail-closed（不得当未测）
  rejects('energy 字符串 → 拒', legacyReply({ energy: '0.5' }), NOUL);
  rejects('energy NaN → 拒', legacyReply({ energy: NaN }), NOUL);
  rejects('energy Infinity → 拒', legacyReply({ energy: Infinity }), NOUL);
  rejects('energy 越界 -0.1 → 拒', legacyReply({ energy: -0.1 }), NOUL);
  rejects('energy 越界 1.2 → 拒', legacyReply({ energy: 1.2 }), NOUL);
  rejects('energy 对象 → 拒', legacyReply({ energy: { v: 0.5 } }), NOUL);

  // 4. 非法 preview fail-closed（不得当未测）
  rejects('preview 非数组 → 拒', legacyReply({ preview: 'x' }), NOUL);
  rejects('preview 显式空数组 [] → 拒（坏回包，非未测）', legacyReply({ preview: [] }), NOUL);
  rejects('preview 超 3 项 → 拒', legacyReply({
    preview: [{ candidate: 'a', weight: 0.3 }, { candidate: 'b', weight: 0.3 },
      { candidate: 'c', weight: 0.2 }, { candidate: 'd', weight: 0.2 }],
  }), NOUL);
  rejects('preview 项非对象 → 拒', legacyReply({ preview: ['a'] }), NOUL);
  rejects('preview 项缺 candidate → 拒', legacyReply({ preview: [{ weight: 0.5 }] }), NOUL);
  rejects('preview candidate 空串 → 拒', legacyReply({ preview: [{ candidate: '  ', weight: 0.5 }] }), NOUL);
  rejects('preview weight 字符串 → 拒', legacyReply({ preview: [{ candidate: 'a', weight: '0.5' }] }), NOUL);
  rejects('preview weight 越界 → 拒', legacyReply({ preview: [{ candidate: 'a', weight: 1.2 }] }), NOUL);
  rejects('preview 重复 candidate → 拒', legacyReply({
    preview: [{ candidate: 'a', weight: 0.5 }, { candidate: 'a', weight: 0.3 }],
  }), NOUL);
  rejects('preview 项内未知多余键 → 拒', legacyReply({ preview: [{ candidate: 'a', weight: 0.5, score: 9 }] }), NOUL);
  rejects('preview 反序（weight 递增）→ 拒', legacyReply({
    preview: [{ candidate: 'a', weight: 0.3 }, { candidate: 'b', weight: 0.6 }],
  }), NOUL);
  rejects('preview 乱序（后项跳升）→ 拒', legacyReply({
    preview: [{ candidate: 'a', weight: 0.6 }, { candidate: 'b', weight: 0.4 }, { candidate: 'c', weight: 0.5 }],
  }), NOUL);

  // 5. 既有 {dist, model} 必填与既有错误路径不回归
  check('缺 answers.q0 与 dist → 抛「回包残缺」', () => {
    assert.throws(() => remote.parseReply({ model: 'x', energy: 0.3 }, NOUL, 'fb-model'), /残缺/);
  });
  check('回包 model 非字符串 → 抛 fail-closed（既有闸不回归）', () => {
    assert.throws(
      () => remote.parseReply(noulReply({ model: 123 }), NOUL, 'fb-model'),
      /model 非字符串/,
    );
  });
  check('noul probabilities 自相矛盾 → 抛（既有闸不回归）', () => {
    assert.throws(
      () => remote.parseReply(
        noulReply({ answers: { q0: { type: 'noul', noul: 0.5, probabilities: { yes: 0.5, no: 0.4 } } } }),
        NOUL, 'fb-model',
      ),
      /自相矛盾/,
    );
  });
  check('decision 形状对齐 self 档：{ provider, dist, weightsSha, model, energy, preview } 字段齐备', () => {
    const r = remote.parseReply(noulReply(), NOUL, 'fb-model');
    for (const key of ['dist', 'model', 'energy', 'preview']) {
      assert.ok(Object.prototype.hasOwnProperty.call(r, key), `parseReply 须返回 ${key}`);
    }
  });

  // 6. energy=0 有效边界：0 与未测 null 可区分（两形态各 1 例）
  check('energy=0（System One 形态）：0 不等于 null，signal 行渲染 0.000', () => {
    const r = remote.parseReply(noulReply({ energy: 0 }), NOUL, 'fb-model');
    assert.notEqual(r.energy, null); assert.equal(r.energy, 0);
    assert.equal(signalLine(r), 'signal: energy=0.000 preview=local:0.60,strip:0.40');
  });
  check('energy=0（旧 `{dist}` 形态）：0 不等于 null，signal 行渲染 0.000', () => {
    const r = remote.parseReply(legacyReply({ energy: 0 }), NOUL, 'fb-model');
    assert.notEqual(r.energy, null); assert.equal(r.energy, 0);
    assert.equal(signalLine(r), 'signal: energy=0.000 preview=strip:0.70');
  });

  // 7. decide() 完整形状直测：桩拦子进程，.invalid 端点，无真实网络 / DNS
  check('decide() 形状直测：六键齐全，provider/dist/weightsSha/model/energy/preview 透传正确', () => {
    const { fresh, calls } = stubbedRemote();
    const d = fresh.decide(NOUL_ASK, FIXTURE_ENV);
    assert.deepEqual(Object.keys(d).sort(), ['dist', 'energy', 'model', 'preview', 'provider', 'weightsSha']);
    assert.equal(d.provider, 'moark');
    assert.equal(d.model, 'mock-remote');
    assert.equal(d.energy, 0.42);
    assert.deepEqual(d.preview, [{ candidate: 'local', weight: 0.6 }, { candidate: 'strip', weight: 0.4 }]);
    assert.deepEqual(d.dist, { noul: 0.5 });
    assert.equal(d.weightsSha, crypto.createHash('sha256').update('moark:mock-remote').digest('hex'));
    assert.ok(/^[0-9a-f]{64}$/.test(d.weightsSha));
    assert.equal(calls.length, 1); // 桩被调一次；端点 fixture https；未触真实 DNS / 网络
    assert.ok(calls[0][2].env.S1A_TARGET_URL.startsWith('https://fixture.invalid/'));
  });

  // 8. 三闸直测（纯函数 / 桩，不触网络）
  check('授权闸：未授权（无 S1A_M3_AUTHORIZED=1）→ 抛需所有者授权与 Key', () => {
    assert.throws(() => remote.requireAuthority('moark', {}), /需所有者授权与 Key/);
  });
  check('授权闸：授权位在但 Key 为空 → 抛 Key 为空', () => {
    assert.throws(() => remote.requireAuthority('moark', { S1A_M3_AUTHORIZED: '1' }), /KEY 为空/);
  });
  check('授权闸：Key 含空白 / 非 ASCII → 抛形态非法，文案不回显原值', () => {
    for (const bad of ['abc def', 'këy']) {
      assert.throws(() => {
        try { remote.requireAuthority('moark', { S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: bad }); }
        catch (e) { assert.ok(!e.message.includes(bad)); throw e; }
      }, /形态非法/);
    }
  });
  check('https 闸：http 端点 → 抛 DECIDER_URL_INSECURE，桩未被调用', () => {
    const { fresh, calls } = stubbedRemote();
    const env = { ...FIXTURE_ENV, S1A_DECIDER_URL: 'http://fixture.invalid/x' };
    assert.throws(() => fresh.decide(NOUL_ASK, env), (e) => e.code === 'DECIDER_URL_INSECURE');
    assert.equal(calls.length, 0);
  });
  check('guardEgress：判据含 synthetic 手机号 → 抛 EGRESS_BLOCKED，桩未被调用', () => {
    const { fresh, calls } = stubbedRemote();
    const crit = { ...NOUL_ASK, question: '请核对手机号 13800138000 归属' };
    assert.throws(() => fresh.decide(crit, FIXTURE_ENV), (e) => e.code === 'EGRESS_BLOCKED');
    assert.equal(calls.length, 0);
  });

  // 9. legacy `{dist}` 坏包：fail-closed 抛，不得静默通过
  check('legacy {dist} 坏包：noul 越界 1.2 → parseReply fail-closed 抛', () => {
    assert.throws(
      () => remote.parseReply(legacyReply({ dist: { noul: 1.2 } }), NOUL, 'fb-model'),
      /dist out of \[0,1\]/,
    );
  });
  check('legacy {dist} 坏包：dist 非对象（字符串）→ parseReply fail-closed 抛', () => {
    assert.throws(() => remote.parseReply(legacyReply({ dist: '0.5' }), NOUL, 'fb-model'), /no dist/);
  });
}

main();
console.log(`\ngate-remote-signals test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
