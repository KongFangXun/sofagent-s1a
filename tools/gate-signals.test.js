#!/usr/bin/env node
'use strict';

/**
 * RP-16 M1 甲线 · 双信号只读侧复验（零第三方依赖，除仓已有 better-sqlite3）。
 * RP-16 M1 line-A signals: optional energy/preview parsing, fail-closed validation,
 * read-only signal line, and the not-wired energy-only tightening pure function.
 *
 * 覆盖：① parseSignals 合法/未测/坏输入 fail-closed（含空数组、重复 candidate、项内多余键、weight 非降序）；
 * ② 未知顶层多余字段静默忽略（同 normalizeDist 口径）；③ signalLine 成行与双未测省略、energy=0 与 null 可区分；
 * ④ tightenByEnergy 方向矩阵（只加严、不放宽、不抵消 dist 档位、阈值无默认、0/0 边界）；
 * ⑤ resolveAction 只读边界：动作/verdict 不随 energy 改变，未调用只加严纯函数（静态 + 签名复核）。
 * 夹具 synthetic/dev-pass；桩回包不冒充 site-pass；末行 N passed, M failed。
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const signals = require(path.join(ROOT, 'src', 'gate', 'deciders', 'signals'));
const { resolveAction, tightenByEnergy } = require(path.join(ROOT, 'src', 'gate', 'resolve-action'));

let pass = 0;
let fail = 0;

function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 坏输入必须抛（fail-closed），不得静默当未测 / a bad reply must throw, never go unmeasured */
function rejects(name, raw) {
  check(name, () => assert.throws(() => signals.parseSignals(raw), /fail-closed|须|闭集/));
}

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE thresholds (id TEXT, version INTEGER, value TEXT, reviewed_at TEXT,
      retired_at TEXT, tenant_id TEXT);
    CREATE TABLE criteria_state (criterion_id TEXT, version TEXT, threshold_state TEXT,
      is_current INTEGER);
  `);
  const value = JSON.stringify({ band_9: 'local', band_8: 'ask' });
  db.prepare('INSERT INTO thresholds VALUES (?,?,?,?,?,?)')
    .run('r1', 1, value, '2026-01-01', null, 't');
  db.prepare('INSERT INTO criteria_state VALUES (?,?,?,?)')
    .run('c1', '1', 'derived', 1);
  return db;
}

function main() {
  // 1. parseSignals：缺失 = 未测 / missing reads as unmeasured
  check('缺失 energy/preview → 双未测（null）', () => {
    const s = signals.parseSignals({ dist: { noul: 0.5 }, model: 'x' });
    assert.deepEqual(s, { energy: null, preview: null });
  });
  check('显式 null → 未测（不抛）', () => {
    const s = signals.parseSignals({ energy: null, preview: null });
    assert.deepEqual(s, { energy: null, preview: null });
  });
  check('合法 energy + preview 解析通过', () => {
    const s = signals.parseSignals({
      energy: 0.42, preview: [{ candidate: 'a', weight: 0.6 }, { candidate: 'b', weight: 0.4 }],
    });
    assert.equal(s.energy, 0.42);
    assert.deepEqual(s.preview, [{ candidate: 'a', weight: 0.6 }, { candidate: 'b', weight: 0.4 }]);
  });
  check('preview 相等权重允许（非递增边界）', () => {
    const s = signals.parseSignals({
      preview: [{ candidate: 'a', weight: 0.5 }, { candidate: 'b', weight: 0.5 }],
    });
    assert.deepEqual(s.preview, [{ candidate: 'a', weight: 0.5 }, { candidate: 'b', weight: 0.5 }]);
  });
  check('O-3：energy=0 解析为 0（非 null），与未测区分', () => {
    const s0 = signals.parseSignals({ energy: 0 });
    assert.equal(s0.energy, 0);
    assert.notEqual(s0.energy, null);
    const sNull = signals.parseSignals({ energy: null });
    assert.equal(sNull.energy, null);
    const sMissing = signals.parseSignals({});
    assert.equal(sMissing.energy, null);
  });
  check('O-3：energy=0 成行 0.000，未测成行 unmeasured，二者可区分', () => {
    assert.equal(signals.signalLine({ energy: 0, preview: null }),
      'signal: energy=0.000 preview=unmeasured');
    assert.equal(signals.signalLine({ energy: null, preview: null }), null);
    assert.equal(signals.signalLine({ energy: 0.3, preview: [{ candidate: 'a', weight: 0.6 }] }),
      'signal: energy=0.300 preview=a:0.60');
  });

  // 2. 坏输入 fail-closed：energy 非数 / 越界 / NaN / Infinity
  rejects('energy 字符串 → 拒', { energy: '0.5' });
  rejects('energy NaN → 拒', { energy: NaN });
  rejects('energy Infinity → 拒', { energy: Infinity });
  rejects('energy 越界 -0.1 → 拒', { energy: -0.1 });
  rejects('energy 越界 1.2 → 拒', { energy: 1.2 });
  rejects('energy 对象 → 拒', { energy: { v: 0.5 } });

  // 3. 坏输入 fail-closed：preview 形状 / 取值
  rejects('preview 非数组 → 拒', { preview: 'x' });
  rejects('preview 超 3 项 → 拒', {
    preview: [{ candidate: 'a', weight: 0.3 }, { candidate: 'b', weight: 0.3 },
      { candidate: 'c', weight: 0.2 }, { candidate: 'd', weight: 0.2 }],
  });
  rejects('preview 项非对象 → 拒', { preview: ['a'] });
  rejects('preview 项缺 candidate → 拒', { preview: [{ weight: 0.5 }] });
  rejects('preview candidate 空串 → 拒', { preview: [{ candidate: '  ', weight: 0.5 }] });
  rejects('preview weight 字符串 → 拒', { preview: [{ candidate: 'a', weight: '0.5' }] });
  rejects('preview weight NaN → 拒', { preview: [{ candidate: 'a', weight: NaN }] });
  rejects('preview weight 越界 → 拒', { preview: [{ candidate: 'a', weight: 1.2 }] });
  rejects('preview 显式空数组 [] → 拒（坏回包，非未测）', { preview: [] });
  rejects('preview 重复 candidate → 拒（对齐 dist 重复键口径）', {
    preview: [{ candidate: 'a', weight: 0.5 }, { candidate: 'a', weight: 0.3 }],
  });
  rejects('preview 项内未知多余键 → 拒（对齐 dist stray-key 口径）', {
    preview: [{ candidate: 'a', weight: 0.5, score: 9 }],
  });
  rejects('preview 反序（weight 递增）→ 拒（须概率降序，不悄悄排序）', {
    preview: [{ candidate: 'a', weight: 0.3 }, { candidate: 'b', weight: 0.6 }],
  });
  rejects('preview 乱序（后项跳升）→ 拒', {
    preview: [{ candidate: 'a', weight: 0.6 }, { candidate: 'b', weight: 0.4 }, { candidate: 'c', weight: 0.5 }],
  });

  // 4. 未知顶层多余字段静默忽略（normalizeDist 现行口径不夹带顶层校验）
  check('未知顶层多余字段静默忽略，不抛', () => {
    const s = signals.parseSignals({ foo: 1, bar: [1, 2], energy: 0.3 });
    assert.equal(s.energy, 0.3);
    assert.equal(s.preview, null);
  });

  // 5. signalLine：双未测省略；单行成行格式定型
  check('双未测 → 无 signal 行（null）', () => {
    assert.equal(signals.signalLine({ energy: null, preview: null }), null);
  });
  check('仅 energy → 成行 preview=unmeasured', () => {
    assert.equal(signals.signalLine({ energy: 0.42, preview: null }),
      'signal: energy=0.420 preview=unmeasured');
  });
  check('仅 preview → 成行 energy=unmeasured', () => {
    const line = signals.signalLine({ energy: null, preview: [{ candidate: 'a', weight: 0.6 }, { candidate: 'b', weight: 0.4 }] });
    assert.equal(line, 'signal: energy=unmeasured preview=a:0.60,b:0.40');
  });
  check('双信号成行 → 两项都在', () => {
    const line = signals.signalLine({ energy: 0.75, preview: [{ candidate: 'a', weight: 0.6 }] });
    assert.equal(line, 'signal: energy=0.750 preview=a:0.60');
  });

  // 6. tightenByEnergy：只加严方向矩阵（未接线纯函数；阈值显式传入、无默认值）
  check('local + 高 energy ≥ 阈值 → 加严 escalate', () => {
    assert.equal(tightenByEnergy('local', 0.9, 0.5), 'escalate');
  });
  check('self_answer + 高 energy → 加严 escalate', () => {
    assert.equal(tightenByEnergy('self_answer', 0.9, 0.5), 'escalate');
  });
  check('local + 低 energy < 阈值 → 保持 local', () => {
    assert.equal(tightenByEnergy('local', 0.2, 0.5), 'local');
  });
  check('边界 energy = 阈值 → 加严', () => {
    assert.equal(tightenByEnergy('local', 0.5, 0.5), 'escalate');
  });
  check('O-3：边界 energy=0、threshold=0，0 ≥ 0 → 加严 escalate', () => {
    assert.equal(tightenByEnergy('local', 0, 0), 'escalate');
    assert.equal(tightenByEnergy('self_answer', 0, 0), 'escalate');
  });
  check('ask + 高 energy → 不放宽，保持 ask', () => {
    assert.equal(tightenByEnergy('ask', 0.9, 0.5), 'ask');
  });
  check('escalate + 高 energy → 保持 escalate（不抵消）', () => {
    assert.equal(tightenByEnergy('escalate', 0.9, 0.5), 'escalate');
  });
  check('energy 未测 → 原动作不变', () => {
    assert.equal(tightenByEnergy('local', null, 0.5), 'local');
    assert.equal(tightenByEnergy('ask', null, 0.5), 'ask');
  });
  check('阈值缺省 → 抛（无拍脑袋默认值）', () => {
    assert.throws(() => tightenByEnergy('local', 0.9), /threshold/);
    assert.throws(() => tightenByEnergy('local', 0.9, undefined), /threshold/);
  });
  check('阈值非法 → 抛', () => {
    assert.throws(() => tightenByEnergy('local', 0.9, 1.5), /threshold/);
    assert.throws(() => tightenByEnergy('local', 0.9, '0.5'), /threshold/);
  });
  check('energy 越界 → 抛（不放宽）', () => {
    assert.throws(() => tightenByEnergy('local', 1.2, 0.5), /energy/);
  });
  check('闭集外动作 → 抛', () => {
    assert.throws(() => tightenByEnergy('pass', 0.9, 0.5), /闭集/);
  });

  // 7. resolveAction 只读边界：energy 不进 action 落判（J-3 只读未接线）
  const db = makeDb();
  const criterion = { criterionId: 'c1', criterionVersion: '1', thresholdRef: 'r1', primitive: 'noul' };
  const dist = { noul: 0.95 };
  check('resolveAction 动作/verdict 稳定，不随 energy 改变（只读未接线）', () => {
    const a = resolveAction(db, criterion, dist, 't');
    const b = resolveAction(db, criterion, dist, 't');
    assert.equal(a.action, b.action);
    assert.equal(a.verdict, b.verdict);
    assert.equal(a.action, 'local');
    assert.equal(a.verdict, 'pass');
  });
  check('resolveAction 签名仍为 (db, criterion, dist, tenantId)，不接收 energy', () => {
    assert.equal(resolveAction.length, 4);
  });
  check('resolve-action.js 未调用只加严纯函数（仅导出，未接线）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'gate', 'resolve-action.js'), 'utf8');
    // 仅 require 绑定与 module.exports 两处出现；函数体不得出现 tightenByEnergy( 调用。
    const calls = src.match(/tightenByEnergy\s*\(/g) || [];
    assert.equal(calls.length, 0, 'resolveAction 体内不得调用 tightenByEnergy');
  });
  check('fail-closed 态：provisional 仍转 ask，不被 energy 放行', () => {
    db.prepare('UPDATE criteria_state SET threshold_state = ? WHERE criterion_id = ?')
      .run('provisional', 'c1');
    const r = resolveAction(db, criterion, dist, 't');
    assert.equal(r.action, 'ask');
    assert.equal(r.verdict, 'abstain');
  });
}

main();
console.log(`\ngate-signals test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
