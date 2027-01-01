#!/usr/bin/env node
'use strict';

/**
 * cordis-plugin-sofagent-s1a · client.ts 回退重试行为锁（RV7 OWN-3 · 所有者裁「甲」）。
 * Behaviour lock for the plugin gate client's fallback retry: an old tree that rejects --preview
 * or is unreachable must fail over to the next candidate root instead of silently fail-opening.
 * 做法：把 src/*.ts 拷进临时 dist（与 scripts/build.mjs 同口径，纯拷贝），在临时目录伪造
 * 「旧树 s1a」（rc=1 + usage）与「真仓」（回环到本仓 bin/s1a.js），按候选序验证回退。
 * 末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugin', 'cordis-plugin-sofagent-s1a');
const tmp = [];
let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 与 scripts/build.mjs 同口径：src/*.ts 纯拷贝为 dist/*.js / copy src to a temp dist, no tsc */
function buildTo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(path.join(PLUGIN, 'src'))) {
    if (/\.ts$/.test(f)) fs.copyFileSync(path.join(PLUGIN, 'src', f), path.join(dir, f.replace(/\.ts$/, '.js')));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
}

/** 伪造一棵 s1a 树：bin/s1a.js 由调用方给脚本正文 / a fake s1a tree with a scripted bin */
function fakeTree(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-plugin-lock-'));
  tmp.push(dir);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 's1a.js'), script);
  return dir;
}

/** 旧树 CLI：不认 --preview，打 usage rc=1 / a legacy CLI that rejects --preview with usage and rc=1 */
const OLD_CLI = '#!/usr/bin/env node\nprocess.stdout.write("usage: s1a gate run --task <id> --input <text>\\n"); process.exit(1);\n';

/** 载入临时 dist 的 client.js，候选根钉为 [first, fallback] / load the temp client with pinned roots */
async function load(first, fallback) {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-plugin-dist-'));
  tmp.push(dist);
  buildTo(dist);
  process.env.S1A_GATE_REPO_ROOT = first;
  process.env.S1A_GATE_FALLBACK_ROOT = fallback;
  return import(pathToFileURL(path.join(dist, 'client.js')).href);
}

/** 自建一个已迁移、带 seed-task-1 与判据的 home，并把 S1A_HOME / S1A_CRITERIA_DIR 钉到进程 env
 *  （插件 buildEnv 透传 S1A_* 前缀，所以走进程 env 即可）/ a migrated home with one task, pinned to process env */
function pinHome() {
  const { migrate } = require(path.join(ROOT, 'src', 'migrate'));
  const { createTask } = require(path.join(ROOT, 'src', 'task-writer'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-plugin-home-'));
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
    createTask({ env, id: 'seed-task-1', tenantId: 't-seed', idempotencyKey: 'k-plugin-lock', status: 'pending',
      domain: 'd', owner: 'u-seed', payloadDigest: `sha256:${'0'.repeat(64)}`, triggerId: 'manual' });
  } finally { process.stdout.write = write; }
  process.env.S1A_HOME = env.S1A_HOME;
  process.env.S1A_CRITERIA_DIR = env.S1A_CRITERIA_DIR;
}

const REQ = { task_id: 'seed-task-1', input: 'seed: hi' };

async function main() {
  pinHome();
  await check('A candidateRoots：显式根 → 向上根（本仓）→ FALLBACK 列表（冒号/逗号混用，重复去重）→ 旧三层（与向上根同，去重）', async () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-plugin-dist-'));
    tmp.push(dist);
    buildTo(dist);
    const mod = await import(pathToFileURL(path.join(dist, 'client.js')).href);
    // 向上 8 层从 ROOT/plugin/x/dist 起会在 ROOT 命中 bin/s1a.js；旧三层 = dist/../../.. = ROOT，已在前，去重。
    const roots = mod.candidateRoots({ S1A_GATE_REPO_ROOT: '/a', S1A_GATE_FALLBACK_ROOT: '/b:/c,/a' }, path.join(ROOT, 'plugin', 'x', 'dist'));
    assert.deepEqual(roots, ['/a', ROOT, '/b', '/c']);
    // 向上 8 层找不到时旧三层保留作末候选：dist/../../.. = h（i/j/dist 上三层）
    const far = mod.candidateRoots({ S1A_GATE_FALLBACK_ROOT: '/z' }, path.join(os.tmpdir(), 'nope', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'dist'));
    assert.deepEqual(far, ['/z', path.join(os.tmpdir(), 'nope', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h')]);
  });

  await check('B 旧树不认 --preview（rc=1 + usage）：回退到下一候选真仓拿到 verdict，trace 留 PREVIEW_UNSUPPORTED 痕迹', async () => {
    const old = fakeTree(OLD_CLI);
    const mod = await load(old, ROOT);
    const r = await mod.gateRun(REQ);
    assert.notEqual(r.verdict, 'unavailable', `verdict=${r.verdict} code=${r.code} reason=${r.reason}`);
    assert.match(String(r.trace), /PREVIEW_UNSUPPORTED/);
    assert.match(String(r.trace), /verdict=/);
  });

  await check('C 根不可达（ENOENT）：回退到下一候选真仓，不出 DOWNSTREAM_UNAVAILABLE fail-open', async () => {
    const nowhere = path.join(os.tmpdir(), 's1a-plugin-nowhere-xyz');
    const mod = await load(nowhere, ROOT);
    const r = await mod.gateRun(REQ);
    assert.notEqual(r.code, 'DOWNSTREAM_UNAVAILABLE', `code=${r.code}`);
    assert.notEqual(r.code, 'ROOT_UNREACHABLE', `code=${r.code}`);
    assert.match(String(r.trace), /ROOT_UNREACHABLE/);
  });

  await check('C2 cwd 在但 bin 缺（node 起得来、rc=1 + Cannot find module）：仍判不可达并回退', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-plugin-emptyroot-'));
    tmp.push(empty);
    const mod = await load(empty, ROOT);
    const r = await mod.gateRun(REQ);
    assert.notEqual(r.code, 'EXIT_1', 'bin 缺不得归成普通非零退出（那会 fail-open）');
    assert.match(String(r.trace), /ROOT_UNREACHABLE/);
    assert.notEqual(r.verdict, 'unavailable');
  });

  await check('D 业务结果不换根：首候选即真仓，trace 无回退痕迹', async () => {
    const mod = await load(ROOT, ROOT);
    const r = await mod.gateRun(REQ);
    assert.doesNotMatch(String(r.trace), /PREVIEW_UNSUPPORTED|ROOT_UNREACHABLE/);
  });

  await check('E 用尽候选仍失败：unavailable · retryable，trace 留每棵树的坏码，不伪造 pass', async () => {
    const a = fakeTree(OLD_CLI);
    const b = fakeTree(OLD_CLI);
    const mod = await load(a, b);
    const r = await mod.gateRun(REQ);
    assert.equal(r.verdict, 'unavailable');
    assert.equal(r.retryable, true);
    assert.match(String(r.code), /^(PREVIEW_UNSUPPORTED|ROOT_UNREACHABLE)$/);
    // 两棵旧树各留一条 PREVIEW_UNSUPPORTED（第三候选是临时 dist 的旧三层，不可达）
    assert.equal((String(r.trace).match(/PREVIEW_UNSUPPORTED/g) || []).length, 2);
  });
}

(async () => {
  const saved = { r: process.env.S1A_GATE_REPO_ROOT, f: process.env.S1A_GATE_FALLBACK_ROOT };
  await main();
  if (saved.r === undefined) delete process.env.S1A_GATE_REPO_ROOT; else process.env.S1A_GATE_REPO_ROOT = saved.r;
  if (saved.f === undefined) delete process.env.S1A_GATE_FALLBACK_ROOT; else process.env.S1A_GATE_FALLBACK_ROOT = saved.f;
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\nplugin-client-fallback test: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();
