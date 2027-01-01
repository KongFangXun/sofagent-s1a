#!/usr/bin/env node
'use strict';

/**
 * RP26-K03 · createDraftFromBlocked 契约锁（卡 §⑧ B 节 B1–B9）：正常建草 / payload 六键 / 反例拒落库 /
 * 裸连接撞 permit 触发器 / maxPerTask / maxPerHour / LIMITS 冻结 / 同毫秒序号 / 七门不改。
 * 临时 S1A_HOME + 真实 openDb() 迁移；零网络。末行 N passed, M failed。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { openDb, migrate } = require('../src/migrate');
const draft = require('../src/workshop/draft');
const gates = require('../src/workshop/gates');
const { createDraftFromBlocked, AUTO_DRAFT_LIMITS } = require('../src/workshop/auto-draft');

let pass = 0;
let fail = 0;
const tmpDirs = [];

function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 临时 S1A_HOME + 真实迁移 + permit 连接 */
function makeDb() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-draft-test-'));
  tmpDirs.push(home);
  const env = { S1A_HOME: home };
  const db = openDb(env);
  const realWrite = process.stdout.write;
  process.stdout.write = () => true;
  try { migrate({ db }); } finally { process.stdout.write = realWrite; }
  return { home, env, db, file: path.join(home, 's1a.db') };
}

function input(over = {}) {
  return {
    task_id: 't1', ticket_id: 'tk1', criterion_id: 'unassigned', reason_code: 'ci_fail', reason_text: 'CI red',
    evidence_json: JSON.stringify({ evidence: 'pytest 3 failed in tests/test_x.py' }), source: 'runtime-blocked', ...over,
  };
}

const countRows = (db) => db.prepare('SELECT count(*) n FROM criteria_draft').get().n;

function main() {
  check('B1 正常建草：criteria_draft 新增 1 行，source/stage/criterion 固定，draft_id 形 ad-<task>-<ms>，返回 {ok:true,draft_id}', () => {
    const { db } = makeDb();
    const r = createDraftFromBlocked(db, input());
    assert.deepEqual(Object.keys(r).sort(), ['draft_id', 'ok']);
    assert.equal(r.ok, true);
    assert.match(r.draft_id, /^ad-t1-\d+(-\d+)?$/);
    const rows = draft.list(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'runtime-blocked');
    assert.equal(rows[0].stage, 'draft');
    assert.equal(rows[0].criterion_id, 'unassigned');
    assert.equal(rows[0].criterion_version, '0');
    assert.equal(rows[0].draft_id, r.draft_id);
    db.close();
  });

  check('B2 payload 恰 6 键 {kind,task_id,ticket_id,reason_code,reason_text,evidence}，无 question/candidates/threshold，evidence 字串 ≤2000', () => {
    const { db } = makeDb();
    createDraftFromBlocked(db, input());
    const p = JSON.parse(draft.list(db)[0].payload);
    assert.deepEqual(Object.keys(p).sort(), ['evidence', 'kind', 'reason_code', 'reason_text', 'task_id', 'ticket_id']);
    assert.equal(p.kind, 'runtime-blocked-evidence');
    assert.equal(p.task_id, 't1');
    assert.equal(p.ticket_id, 'tk1');
    assert.equal(p.reason_code, 'ci_fail');
    assert.equal(p.reason_text, 'CI red');
    assert.equal(typeof p.evidence, 'string');
    assert.ok(p.evidence.length <= 2000);
    for (const k of ['question', 'candidates', 'threshold']) assert.equal(k in p, false);
    db.close();
  });

  check('B3 反例：evidence_json 含 question / candidates / threshold 任一键 → {ok:false,code:INVALID_ARG}，行数不变', () => {
    const { db } = makeDb();
    for (const key of ['question', 'candidates', 'threshold']) {
      const bad = JSON.stringify({ evidence: 'x', [key]: { nested: { candidates: ['a'] } } });
      const before = countRows(db);
      const r = createDraftFromBlocked(db, input({ evidence_json: bad }));
      assert.deepEqual(r, { ok: false, code: 'INVALID_ARG' }, `key=${key}`);
      assert.equal(countRows(db), before, `key=${key} 不得落库`);
    }
    const extra = { ...input(), question: '机器不该问' };
    assert.deepEqual(createDraftFromBlocked(db, extra), { ok: false, code: 'INVALID_ARG' }, '入参多出 question 键');
    assert.equal(countRows(db), 0);
    db.close();
  });

  check('B4 裸 new Database 连接调建草 → 落库被写出口闸拦截抛错（permit 不可绕），行数 0', () => {
    const { db, file } = makeDb();
    db.close();
    const raw = new Database(file);
    try {
      // 裸连接无 s1a_writer_permit()：SQLite 在触发器 WHEN 求值即报 no such function（先于 RAISE 文案）；两者皆证 INSERT 被闸拦下。
      assert.throws(() => createDraftFromBlocked(raw, input()), /criteria_draft rows may only be inserted through the s1a writer|no such function: s1a_writer_permit/);
      assert.equal(countRows(raw), 0);
    } finally { raw.close(); }
  });

  check('B5 同 task_id 冷却窗内连打 4 次 → 第 4 次 RATE_LIMITED，表只 3 行', () => {
    const { db } = makeDb();
    for (let i = 1; i <= 3; i += 1) assert.equal(createDraftFromBlocked(db, input()).ok, true, `第 ${i} 次应成功`);
    const r4 = createDraftFromBlocked(db, input());
    assert.deepEqual(r4, { ok: false, code: 'RATE_LIMITED' });
    assert.equal(countRows(db), 3);
    const other = createDraftFromBlocked(db, input({ task_id: 't2' }));
    assert.equal(other.ok, true, '不同 task_id 不受同 task 限流影响');
    db.close();
  });

  check('B6 全表近 1 小时 runtime-blocked 已 20 行（20 个不同 task_id）→ 第 21 次 RATE_LIMITED', () => {
    const { db } = makeDb();
    for (let i = 1; i <= AUTO_DRAFT_LIMITS.maxPerHour; i += 1) {
      const r = createDraftFromBlocked(db, input({ task_id: `h${i}` }));
      assert.equal(r.ok, true, `预埋第 ${i} 行应成功`);
    }
    assert.equal(countRows(db), 20);
    assert.deepEqual(createDraftFromBlocked(db, input({ task_id: 'h21' })), { ok: false, code: 'RATE_LIMITED' });
    assert.equal(countRows(db), 20);
    db.close();
  });

  check('B7 AUTO_DRAFT_LIMITS 冻结且逐字 {"maxPerTask":3,"maxPerHour":20,"cooldownMs":600000}', () => {
    assert.equal(Object.isFrozen(AUTO_DRAFT_LIMITS), true);
    assert.equal(JSON.stringify(AUTO_DRAFT_LIMITS), '{"maxPerTask":3,"maxPerHour":20,"cooldownMs":600000}');
  });

  check('B8 同 task_id 同毫秒两次 → 第二个 draft_id 末尾 -2 序号，两 id 不等', () => {
    const { db } = makeDb();
    const fixed = 1760000000000;
    const realNow = Date.now;
    Date.now = () => fixed;
    try {
      const a = createDraftFromBlocked(db, input());
      const b = createDraftFromBlocked(db, input());
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.equal(a.draft_id, `ad-t1-${fixed}`);
      assert.match(b.draft_id, /^ad-t1-\d+-\d+$/);
      assert.notEqual(a.draft_id, b.draft_id);
      assert.equal(countRows(db), 2);
    } finally { Date.now = realNow; }
    db.close();
  });

  check('B9 七门不改：gates.ORDER / REJECTED 与基线逐字相等，建草后 check 恒 ok、advance 只经现有门序', () => {
    assert.deepEqual(gates.ORDER, ['draft', 'mechanical', 'crafted', 'labeled', 'regressed', 'gray', 'signed']);
    assert.equal(gates.REJECTED, 'rejected');
    const { db } = makeDb();
    const r = createDraftFromBlocked(db, input());
    assert.deepEqual(gates.check(db, r.draft_id), { ok: true });
    const adv = gates.advance(db, { id: r.draft_id, to: 'mechanical' });
    assert.deepEqual(adv, { stage: 'mechanical', rejectReason: null });
    assert.throws(() => gates.advance(db, { id: r.draft_id, to: 'signed' }), /stage must advance one step/);
    db.close();
  });

  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  console.log(`auto-draft test: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
