#!/usr/bin/env node
'use strict';
/**
 * RP-26 W1 · E5 扫描器「行号快路径 + 锚点兜底」机制单测（node:test + node:assert/strict，
 * 零第三方依赖）。
 *
 * 用例：
 *  A 行号漂走但锚点在 → 锚点兜底仍记已登记；
 *  B 锚点文本消失 → 该行 UNREGISTERED 且对应登记键成为死键（stale）；
 *  C 同一文件两行同锚点 → 两键按声明序各消费一次、0 死键（daemon 272/551 场景）；
 *  D 一键不可消费两次 → 两行同文本一轮只消费一键，第二行落 UNREGISTERED；
 *  E 现况扫描 `node tools/egress-wiring-scan.js` → rc=0、命中数==已登记数、未登记 0、死键 0、命中数在 [3, 23]
 *    （随在场兄弟仓数变：本仓 CI 只扫本仓 3 点，六仓同在的本地 23 点；不钉死总数，见 E 段注释）；
 *  F 防回归：REGISTERED/ANCHORS 键集一致（23 键），每 anchor ≥8 字符；漂移容忍不变量——
 *    锚点为在场仓文件内某行原文子串（不绑定声明行号，行号漂移不假红），且同一
 *    (repo/path, anchor) 对应键数 ≤ 该文件中包含该 anchor 的行数（防多键共锚塌缩）。
 */
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const { matchHits, REGISTERED, ANCHORS } = require('./egress-wiring-scan.js');

const SIX = ['sofagent', 'sofagent-fdeing', 'sofagent-ratchet', 'sofagent-s1a', 'sofagent-s1m', 'sofagent-seal'];
const repoDir = (repo) => (repo === 'sofagent-s1a' ? ROOT : path.join(ROOT, '..', repo));

test('A: 行号漂走但锚点在 → 锚点兜底仍记已登记', () => {
  const key = 'sofagent/apps/channel-dsh/src/ledger-bridge.mjs:2422';
  const anchor = ANCHORS[key];
  assert.ok(anchor);
  const hits = [{
    repo: 'sofagent',
    path: 'apps/channel-dsh/src/ledger-bridge.mjs',
    line: 999, // 行号漂走（与登记行号不同）
    text: `    const res = await fetch(\`\${baseUrlSafe}/v1/card\`, {`,
  }];
  const { results, staleKeys, unregisteredCount } = matchHits(hits, { missingRepos: [] });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'REGISTERED');
  assert.equal(results[0].key, key);
  assert.equal(unregisteredCount, 0);
  assert.ok(!staleKeys.includes(key), '兜底命中的键不应判死键');
  assert.equal(staleKeys.length, Object.keys(REGISTERED).length - 1);
});

test('B: 锚点文本消失 → 该行 UNREGISTERED 且登记键成为死键', () => {
  const key = 'sofagent/apps/channel-dsh/src/ledger-bridge.mjs:2422';
  const hits = [{
    repo: 'sofagent',
    path: 'apps/channel-dsh/src/ledger-bridge.mjs',
    line: 2422,
    text: '    const spawn = require(\'node:child_process\'); // 非出域行，anchor 已消失',
  }];
  const { results, staleKeys, unregisteredCount } = matchHits(hits, { missingRepos: [] });
  assert.equal(results[0].status, 'UNREGISTERED');
  assert.equal(results[0].key, 'sofagent/apps/channel-dsh/src/ledger-bridge.mjs:2422');
  assert.equal(unregisteredCount, 1);
  assert.ok(staleKeys.includes(key));
});

test('C: 同文件两行同锚点 → 两键按声明序各消费一次、0 死键', () => {
  const k1 = 'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:272';
  const k2 = 'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:551';
  const text = '      const res = await fetch(push.url, {';
  const hits = [
    { repo: 'sofagent', path: 'apps/channel-dsh/station/context-collector/daemon.mjs', line: 272, text },
    { repo: 'sofagent', path: 'apps/channel-dsh/station/context-collector/daemon.mjs', line: 551, text },
  ];
  const { results, staleKeys, unregisteredCount, registeredCount } = matchHits(hits, { missingRepos: [] });
  assert.equal(results[0].key, k1);
  assert.equal(results[1].key, k2);
  assert.equal(registeredCount, 2);
  assert.equal(unregisteredCount, 0);
  assert.ok(!staleKeys.includes(k1));
  assert.ok(!staleKeys.includes(k2));
  assert.equal(staleKeys.length, Object.keys(REGISTERED).length - 2);
});

test('D: 一键不可消费两次 → 第二行落 UNREGISTERED', () => {
  const registered = { 'sofagent-x/foo.js:10': '受控通道（夹具）' };
  const anchors = { 'sofagent-x/foo.js:10': 'fetch(foo.url, {' };
  const text = '  const res = await fetch(foo.url, {';
  const hits = [
    { repo: 'sofagent-x', path: 'foo.js', line: 10, text },
    { repo: 'sofagent-x', path: 'foo.js', line: 22, text },
  ];
  const { results, staleKeys, unregisteredCount } = matchHits(hits, { registered, anchors, missingRepos: [] });
  assert.equal(results[0].status, 'REGISTERED');
  assert.equal(results[1].status, 'UNREGISTERED');
  assert.equal(unregisteredCount, 1);
  assert.deepEqual(staleKeys, []);
});

// E 计数口径：命中数随在场兄弟仓数变（本仓 CI 只 clone seal，5 兄弟仓缺席 → 只扫本仓 3 点；
// 六仓同在的本地 → 23 点）。不钉死总数，改判「自洽 + 有下限」：
//   ① 命中数 == 已登记数 ② 未登记 0 ③ 命中数 ≥ 本仓键数 3（本仓文件必在场，少即扫描器瞎）
//   ④ 命中数 ≤ REGISTERED 键数 23（多即有未登记键被误计为已登记）。
// 防回归「23 键全在场时全命中」由 F 的键集断言 + 锚点逐键在场检查承担，不靠 E 钉死。
const OWN_KEYS_MIN = 3;
const ALL_KEYS_MAX = 23;
test('E: 现况扫描 → rc=0、命中数==已登记数、未登记 0、死键 0、命中数在 [3, 23]', () => {
  const script = path.join(ROOT, 'tools', 'egress-wiring-scan.js');
  const proc = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(proc.status, 0, `scan stderr: ${proc.stderr}`);
  const out = `${proc.stdout}\n${proc.stderr}`;
  const m = out.match(/命中 (\d+) 点；已登记 (\d+)；未登记 (\d+)。/);
  assert.ok(m, `找不到「命中 N 点；已登记 N；未登记 N。」汇总行：\n${out.slice(-600)}`);
  const [, hits, registered, unregistered] = m.map(Number);
  assert.equal(unregistered, 0, `未登记 ${unregistered}：\n${out}`);
  assert.equal(hits, registered, `命中 ${hits} ≠ 已登记 ${registered}`);
  assert.ok(hits >= OWN_KEYS_MIN, `命中 ${hits} < 本仓键数下限 ${OWN_KEYS_MIN}（扫描器未扫到本仓文件）`);
  assert.ok(hits <= ALL_KEYS_MAX, `命中 ${hits} > 登记表键数 ${ALL_KEYS_MAX}`);
  assert.equal((out.match(/✗ 死键未命中/g) || []).length, 0);
  // 兄弟仓全在场：「E5 复核通过：无未登记旁路。」；缺席时：「E5 复核通过（仅已扫在场仓，缺席 N 仓未扫）：…」
  assert.match(out, /E5 复核通过/);
});

test('F: 键集一致（23 键）、anchor ≥8 字符；漂移容忍不变量：锚点在文件内某行出现，共锚键数 ≤ 含锚行数', () => {
  const regKeys = Object.keys(REGISTERED);
  const anchorKeys = Object.keys(ANCHORS);
  assert.equal(regKeys.length, 23);
  assert.deepEqual([...anchorKeys].sort(), [...regKeys].sort());

  // 逐键：锚点为在场仓文件内某行原文子串（行号漂移容忍，不绑定声明行号）；
  // 同时按 (repo/path, anchor) 聚合键数，供防塌缩断言。
  const groups = new Map(); // `${repo}\u0000${rel}` → Map(anchor → 键数)
  for (const key of regKeys) {
    const anchor = ANCHORS[key];
    assert.ok(anchor, `anchor 缺失：${key}`);
    assert.ok(anchor.length >= 8, `anchor 短于 8 字符：${key}`);
    const repo = key.slice(0, key.indexOf('/'));
    const rest = key.slice(key.indexOf('/') + 1);
    const rel = rest.slice(0, rest.lastIndexOf(':'));
    const file = path.join(repoDir(repo), rel);
    if (!fs.existsSync(file)) continue; // 缺席仓跳过
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    assert.ok(lines.some((l) => l.includes(anchor)), `${key} 的 anchor 在文件内任一行原文均未出现：${anchor}`);
    const gk = `${repo}\u0000${rel}`;
    let byAnchor = groups.get(gk);
    if (!byAnchor) { byAnchor = new Map(); groups.set(gk, byAnchor); }
    byAnchor.set(anchor, (byAnchor.get(anchor) || 0) + 1);
  }

  // 防塌缩：同一 (repo/path, anchor) 键数 ≤ 该文件中包含该 anchor 的行数
  // （防多键共锚却只剩一行、把未登记点吸成已登记）。
  for (const [gk, byAnchor] of groups) {
    const [repo, rel] = gk.split('\u0000');
    const file = path.join(repoDir(repo), rel);
    if (!fs.existsSync(file)) continue; // 缺席仓跳过
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const [anchor, size] of byAnchor) {
      const hitLines = lines.filter((l) => l.includes(anchor)).length;
      assert.ok(size <= hitLines, `共锚键数 ${size} > 含锚行数 ${hitLines}：${repo}/${rel} anchor=${anchor}`);
    }
  }
});
