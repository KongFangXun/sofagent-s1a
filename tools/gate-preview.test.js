#!/usr/bin/env node
'use strict';

/**
 * `gate run --preview` 隔离预览行为锁（RV7 OWN-4 + R1 建议 #3a / #4b / #4c）。
 * Behaviour lock for the --preview isolated preview: allowlist copy, broken-ledger pre-check,
 * friendly copy errors, and no temp leftovers from a read-only home.
 * 每例自建 mkdtemp home，跑完清理；零网络；末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 's1a.js');
const { migrate } = require(path.join(ROOT, 'src', 'migrate'));
const { createTask } = require(path.join(ROOT, 'src', 'task-writer'));
const tmp = [];
let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 建一个已迁移、带 seed-task-1 与判据的 home / a migrated home with one task and one criterion */
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-preview-lock-'));
  tmp.push(dir);
  const env = { S1A_HOME: dir, S1A_CRITERIA_DIR: path.join(dir, 'criteria') };
  fs.mkdirSync(env.S1A_CRITERIA_DIR);
  fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'seed.json'), JSON.stringify({
    criterion_id: 'lock.seed', criterion_version: '1', primitive: 'noul', question: '问题39该谁批',
    match: ['seed'], threshold_ref: 'lock.seed.v1.bootstrap',
  }));
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    migrate({ env });
    // 一条可派发任务（经 createTask 正门：事件先于行；与 `s1a seed` 的 seed-task-1 同 id）
    // One dispatchable task through createTask (event before row), same id as the seed fixture.
    createTask({ env, id: 'seed-task-1', tenantId: 't-seed', idempotencyKey: 'k-preview-lock', status: 'pending',
      domain: 'd', owner: 'u-seed', payloadDigest: `sha256:${'0'.repeat(64)}`, triggerId: 'manual' });
  } finally { process.stdout.write = write; }
  return env;
}

/** 递归补 u+w（测试自身收尾用）/ make a tree writable again (test teardown only) */
function unwritableOk(dir) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isDirectory()) unwritableOk(p);
    else { try { fs.chmodSync(p, 0o644); } catch { /* 已可写 */ } }
  }
  try { fs.chmodSync(dir, 0o755); } catch { /* 已可写 */ }
}

/** 跑一次 CLI / run the CLI once */
function run(env, args = []) {
  const p = spawnSync(process.execPath, [BIN, 'gate', 'run', '--preview', '--task=seed-task-1', '--input=seed: hi', ...args], {
    env: { ...env, PATH: process.env.PATH }, encoding: 'utf8', cwd: ROOT,
  });
  return { rc: p.status, out: `${p.stdout}\n${p.stderr}` };
}

/** os.tmpdir() 下的预览残留数（mkdtemp 真实落点，macOS 不是 /tmp）/ preview leftovers under os.tmpdir() */
function leftovers() {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('s1a-gate-preview-')).length;
}

function main() {
  check('A 健康库预览：rc=0 · 首行 preview: · 真实库 sha 不变 · 零残留', () => {
    const env = home();
    const db = path.join(env.S1A_HOME, 's1a.db');
    const before = fs.readFileSync(db);
    const r = run(env);
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out.split('\n')[0], /^preview: 只读预览/);
    assert.ok(before.equals(fs.readFileSync(db)), '真实库被改动');
    assert.equal(leftovers(), 0);
  });

  check('B OWN-4 白名单拷贝：home 下无关大目录不进副本（放 2MB 垃圾目录，预览仍不读它）', () => {
    const env = home();
    const junk = path.join(env.S1A_HOME, 'backups');
    fs.mkdirSync(junk);
    fs.writeFileSync(path.join(junk, 'old.sqlite'), Buffer.alloc(2 * 1024 * 1024, 7));
    const r = run(env);
    assert.equal(r.rc, 0, r.out);
    // 副本已清理；用源码静态核白名单形态——cpSync(recursive 整 home) 不得回归。
    const src = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'gate.js'), 'utf8');
    assert.ok(!/cpSync\(/.test(src), '整 home cpSync 回归');
    assert.match(src, /PREVIEW_FILES = \['s1a\.db', 's1a\.db-wal', 's1a\.db-shm', 'flags\.json', 'breaker\.json', 'ratelimit\.json'\]/);
    fs.rmSync(junk, { recursive: true, force: true });
  });

  check('C #3a 坏库·0 字节：rc=2 · 含 s1a migrate · 不含 no such table / lstat · 零残留', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-preview-lock-'));
    tmp.push(dir);
    fs.writeFileSync(path.join(dir, 's1a.db'), '');
    const r = run({ S1A_HOME: dir });
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /s1a migrate/);
    assert.doesNotMatch(r.out, /no such table|lstat/);
    assert.equal(leftovers(), 0);
  });

  check('D #3a 坏库·目录当库：rc=2 · 含 s1a migrate · 不含 unable to open / 零残留', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-preview-lock-'));
    tmp.push(dir);
    fs.mkdirSync(path.join(dir, 's1a.db'));
    const r = run({ S1A_HOME: dir });
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /s1a migrate/);
    assert.doesNotMatch(r.out, /unable to open|lstat/);
    assert.equal(leftovers(), 0);
  });

  check('E #3a 坏库·旧 schema（空库无 tasks 表）：rc=2 · 含 s1a migrate · 不含 no such table', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-preview-lock-'));
    tmp.push(dir);
    const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    const db = new Database(path.join(dir, 's1a.db'));
    db.exec('CREATE TABLE other (x INTEGER)'); db.close();
    const r = run({ S1A_HOME: dir });
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /s1a migrate/);
    assert.doesNotMatch(r.out, /no such table/);
    assert.equal(leftovers(), 0);
  });

  check('F #3a 未建库·目录不存在 / 空目录：rc=2 · 含 s1a migrate · 零残留（原 A3.1/A3.2 口径保持）', () => {
    const nx = path.join(os.tmpdir(), 's1a-preview-lock-nonexist-xyz');
    const r1 = run({ S1A_HOME: nx });
    assert.equal(r1.rc, 2, r1.out);
    assert.match(r1.out, /s1a migrate/);
    assert.ok(!fs.existsSync(nx), '预检不得在原路径建目录');
    const ed = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-preview-lock-'));
    tmp.push(ed);
    const r2 = run({ S1A_HOME: ed });
    assert.equal(r2.rc, 2, r2.out);
    assert.match(r2.out, /s1a migrate/);
    assert.doesNotMatch(r2.out, /no such table/);
    assert.equal(leftovers(), 0);
  });

  check('G #4b home 含 chmod 000 子目录：预览不受阻 rc=0（白名单不碰它）· 零残留', () => {
    const env = home();
    const locked = path.join(env.S1A_HOME, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'x'), 'x');
    fs.chmodSync(locked, 0o000);
    try {
      const r = run(env);
      assert.equal(r.rc, 0, r.out);
      assert.doesNotMatch(r.out, /EACCES/);
      assert.equal(leftovers(), 0);
    } finally { fs.chmodSync(locked, 0o700); }
  });

  check('H #4b 库文件本身不可读（chmod 000 s1a.db）：rc=2 · 友好文案 · 不裸抛 EACCES · 零残留', () => {
    const env = home();
    const db = path.join(env.S1A_HOME, 's1a.db');
    fs.chmodSync(db, 0o000);
    try {
      const r = run(env);
      assert.equal(r.rc, 2, r.out);
      assert.match(r.out, /s1a migrate|读权限/);
      assert.doesNotMatch(r.out, /EACCES: permission denied/);
      assert.equal(leftovers(), 0);
    } finally { fs.chmodSync(db, 0o600); }
  });

  check('I #4c 只读 home（chmod -R a-w）预览：rc=0 · 首行 preview: · 零残留（rmSync 清得掉 ro 副本）', () => {
    if (process.getuid && process.getuid() === 0) return; // root 无 ro 语义
    const env = home();
    fs.chmodSync(env.S1A_HOME, 0o555);
    for (const n of fs.readdirSync(env.S1A_HOME)) {
      const p = path.join(env.S1A_HOME, n);
      if (fs.statSync(p).isDirectory()) fs.chmodSync(p, 0o555);
      else fs.chmodSync(p, 0o444);
    }
    try {
      // 判据目录在原 home 下只读读（与 seed 布局同形：S1A_CRITERIA_DIR=$S1A_HOME/criteria）
      const r = run({ ...env, S1A_CRITERIA_DIR: path.join(env.S1A_HOME, 'criteria') });
      assert.equal(r.rc, 0, r.out);
      assert.match(r.out.split('\n')[0], /^preview: 只读预览/);
      assert.equal(leftovers(), 0, `残留 ${leftovers()} 个`);
    } finally { fs.chmodSync(env.S1A_HOME, 0o700); }
  });
}

main();
for (const d of tmp) {
  unwritableOk(d);
  fs.rmSync(d, { recursive: true, force: true });
}
console.log(`\ngate-preview test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
