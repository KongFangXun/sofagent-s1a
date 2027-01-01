#!/usr/bin/env node
'use strict';

/**
 * loader.open() 的 is_current 语义行为锁（RV7 OWN-2 · 所有者裁「甲」：无行为改动，只补锁）。
 * Behaviour lock for the is_current semantics in loader.open() (no behaviour change, lock only).
 * 锁两条：① derived 且 is_current=1 缺阈值 → 进 unavailable + dropped（回捞判 ask，不从直通放行）；
 * ② derived 且 is_current=0（纯候选）缺阈值 → 不进 unavailable / dropped，仍留 candidate 走 pick 灰度桶。
 * 纯本地 mkdtemp 库，零网络；末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const loader = require(path.join(ROOT, 'src', 'gate', 'loader'));
const { openDb, migrate } = require(path.join(ROOT, 'src', 'migrate'));

const TENANT = 't-lock-cur';
const CRIT = 'lock.own2';
const REF = `${CRIT}.v1.bootstrap`;
const tmp = [];
let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 建一个已迁移的 home + 一条 derived 判据文件 / migrated home with one derived criterion file */
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-loader-cur-'));
  tmp.push(dir);
  const env = { S1A_HOME: dir, S1A_CRITERIA_DIR: path.join(dir, 'criteria') };
  fs.mkdirSync(env.S1A_CRITERIA_DIR);
  fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'lock.json'), JSON.stringify({
    criterion_id: CRIT, criterion_version: '1', primitive: 'noul', question: '问题39该谁批',
    match: ['问题39'], threshold_ref: REF,
  }));
  const db = openDb(env);
  // 静音迁移日志：锁只看 loader 读数，不让 14 行 v0→v14 淹没断言输出 / mute migration chatter
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try { migrate({ db, env }); } finally { process.stdout.write = write; db.close(); }
  return env;
}

/** 写 criteria_state 行：is_current 由调用方指定（经 openDb 带 writer permit）/ one state row */
function stateRow(env, version, isCurrent, thresholdState) {
  const db = openDb(env);
  try {
    db.prepare(`INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run(CRIT, version, thresholdState || 'derived', isCurrent, '2026-01-01T00:00:00.000Z');
  } finally { db.close(); }
}

function open(env) { return loader.open(env, TENANT); }

function main() {
  check('① derived+is_current=1 缺阈值：unavailable 含 criteria-unavailable:<id>@<ver>，dropped 含该键', () => {
    const env = home();
    stateRow(env, '1', 1);
    const snap = open(env);
    const key = `${CRIT}:1`;
    assert.ok(snap.unavailable.includes(`criteria-unavailable:${CRIT}@1`), `unavailable=${JSON.stringify(snap.unavailable)}`);
    assert.ok(snap.dropped.has(key), 'dropped 应含该键（供 request 回捞判 ask）');
    assert.ok(!snap.current.has(CRIT) && !snap.candidate.has(CRIT), '被摘项不得留在 current / candidate');
  });

  check('② derived+is_current=0（纯候选）缺阈值：不进 unavailable / dropped，仍在 candidate', () => {
    const env = home();
    stateRow(env, '1', 0);
    const snap = open(env);
    const key = `${CRIT}:1`;
    assert.deepEqual(snap.unavailable, [], `纯候选缺阈值不得进 unavailable：${JSON.stringify(snap.unavailable)}`);
    assert.ok(!snap.dropped.has(key), '纯候选缺阈值不得进 dropped');
    assert.equal(snap.candidate.get(CRIT), key, '应仍在 candidate 走 pick 灰度桶');
    assert.ok(!snap.current.has(CRIT), '纯候选不得当 current');
  });

  check('③ 同判据 v1 current 缺阈值 + v2 候选：只摘 v1，v2 不受牵连（键控 id:version）', () => {
    const env = home();
    stateRow(env, '1', 1);
    stateRow(env, '2', 0);
    const snap = open(env);
    assert.ok(snap.unavailable.includes(`criteria-unavailable:${CRIT}@1`), 'v1 应被摘');
    assert.ok(!snap.unavailable.some((u) => u.endsWith('@2')), 'v2 不得被摘');
    assert.ok(snap.dropped.has(`${CRIT}:1`) && !snap.dropped.has(`${CRIT}:2`), 'dropped 只含 v1');
    // v2 没有判据文件：byKey 不含它，装载即跳过；且「无行装回」后门只看 byKey，不会把 v2 装回。
    // v2 has no criterion file: byKey lacks it so it is skipped, and the no-row back door only walks byKey.
    assert.ok(!snap.candidate.has(CRIT) && !snap.current.has(CRIT), 'v1 被摘后不得从后门装回 current；v2 无文件不得凭 state 行进 candidate');
  });

  check('④ 有阈值时 is_current=1 正常进 current，不进 unavailable（对照：锁的不是「一律摘」）', () => {
    const env = home();
    stateRow(env, '1', 1);
    const db = openDb(env);
    try {
      db.prepare('INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id) VALUES (?, ?, ?, ?, ?)')
        .run(REF, 1, JSON.stringify({ band_9: 'local' }), '2026-01-01T00:00:00.000Z', TENANT);
    } finally { db.close(); }
    const snap = open(env);
    assert.deepEqual(snap.unavailable, []);
    assert.equal(snap.current.get(CRIT), `${CRIT}:1`);
    assert.equal(snap.dropped.size, 0);
  });
}

main();
for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
console.log(`\ngate-loader-current test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
