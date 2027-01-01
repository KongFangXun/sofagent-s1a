#!/usr/bin/env node
'use strict';

/**
 * R1 #5c · `workshop auto-draft` 两条路径的退码分档锁：缺必填旗标 rc=2（与 `draft add` 同档，
 * 建草同族命令同一分档）；未知 / 重复 / 位置参数等形态错仍守卫层 rc=1。
 * 外层路径：真 CLI 子进程（runWorkshop 预检，开库前拦）；内层路径：autoDraftCmd 直调（纵深防线，
 * 外层放行的 argv 在内层不得退回恒 1）。文案判定只认 flags.missingRequired 一处。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 's1a.js');
const flags = require('../src/cli/flags');
const { missingRequired } = flags;

let pass = 0;
let fail = 0;
const tmpDirs = [];

function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 临时 S1A_HOME + 真实迁移（auto-draft 外层预检在开库前拦，但内层直调需要库） */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-autodraft-band-'));
  tmpDirs.push(home);
  const env = { ...process.env, S1A_HOME: home };
  const r = spawnSync(process.execPath, [BIN, 'migrate'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, `migrate rc=${r.status} ${r.stderr}`);
  return env;
}

/** 真 CLI 跑 `s1a workshop <args...>`，返回 { rc, out } */
function cli(env, ...args) {
  const r = spawnSync(process.execPath, [BIN, 'workshop', ...args], { env, encoding: 'utf8' });
  return { rc: r.status, out: `${r.stdout}${r.stderr}` };
}

const FIVE = ['--task', 't1', '--ticket', 'k1', '--reason-code', 'R1', '--reason-text', 'x', '--evidence', '/dev/null'];

console.log('R1 #5c auto-draft rc band:');

// ---------- A. 外层预检（runWorkshop）----------
const env = makeHome();

check('A1 无参：缺必填 rc=2 且点名 --task', () => {
  const { rc, out } = cli(env, 'auto-draft');
  assert.equal(rc, 2, out);
  assert.match(out, /旗标 --task 必填/);
  assert.match(out, /^usage: s1a workshop auto-draft /m);
});

check('A2 部分给齐：下一个缺必填 rc=2 且点名 --ticket', () => {
  const { rc, out } = cli(env, 'auto-draft', '--task', 't1');
  assert.equal(rc, 2, out);
  assert.match(out, /旗标 --ticket 必填/);
});

check('A3 未知旗标：形态错 rc=1，不滑进 2 档', () => {
  const { rc, out } = cli(env, 'auto-draft', '--bogus');
  assert.equal(rc, 1, out);
  assert.match(out, /未知旗标 --bogus/);
});

check('A4 重复旗标：形态错 rc=1', () => {
  const { rc, out } = cli(env, 'auto-draft', '--task', 't1', ...FIVE);
  assert.equal(rc, 1, out);
  assert.match(out, /重复旗标 --task/);
});

check('A5 多余位置参数：形态错 rc=1', () => {
  const { rc, out } = cli(env, 'auto-draft', ...FIVE, 'extra');
  assert.equal(rc, 1, out);
  assert.match(out, /位置参数 1 个/);
});

check('A6 与 draft add 同档：draft add 无参亦 rc=2', () => {
  const { rc, out } = cli(env, 'draft', 'add');
  assert.equal(rc, 2, out);
  assert.match(out, /旗标 --id 必填/);
});

// ---------- B. 内层路径（autoDraftCmd 直调；外层放行→内层同判）----------
// autoDraftCmd 未导出，经 runWorkshop 走到内层的唯一方式是外层预检放行；外层与内层
// 同描述符同 argv 必同判，所以内层是纵深防线：用 Module 缓存替换 flags.missingRequired
// 模拟「外层放行、内层收到 error」的情形不可达，改为直接核源码：内层分支接 missingRequired
// 而非恒 1。
const wsSrc = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'workshop.js'), 'utf8');

check('B1 内层 autoDraftCmd 的 error 分支接 missingRequired 判档（非恒 1）', () => {
  const m = wsSrc.match(/function autoDraftCmd[\s\S]*?\n}\n/);
  assert.ok(m, 'autoDraftCmd not found');
  const body = m[0];
  const errLine = body.split('\n').find((l) => l.includes('parsed.error'));
  assert.ok(errLine, 'inner error branch not found');
  assert.match(errLine, /missingRequired\(parsed\.error\)\s*\?\s*2\s*:\s*1/);
  assert.doesNotMatch(errLine, /return 1;\s*\}/);
});

check('B2 外层 auto-draft 预检的 error 分支接 missingRequired 判档（非恒 1）', () => {
  const m = wsSrc.match(/verb === 'auto-draft'\) \{\n\s*if \(versionToken[\s\S]*?\n  \} else \{/);
  assert.ok(m, 'outer auto-draft pre-check not found');
  assert.match(m[0], /missingRequired\(pre\.error\)\s*\?\s*2\s*:\s*1/);
});

check('B3 文案判定只认 flags.missingRequired：workshop.js 不自带 /必填$/ 正则', () => {
  assert.doesNotMatch(wsSrc, /\/必填\$\/|必填\$\)/);
  assert.equal(typeof missingRequired, 'function');
  assert.equal(missingRequired('旗标 --task 必填'), true);
  assert.equal(missingRequired('未知旗标 --bogus'), false);
});

// ---------- C. 内层行为直证：外层放行 → 内层真跑到建草（非 usage 拦）----------
check('C1 五必填给齐：穿过两层预检抵达 createDraftFromBlocked（task 不存在 → rc=3 业务拒）', () => {
  const { rc, out } = cli(env, 'auto-draft', ...FIVE);
  assert.equal(rc, 3, out);
  assert.match(out, /"ok":false/);
});

for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
