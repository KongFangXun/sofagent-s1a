#!/usr/bin/env node
'use strict';

/**
 * FIX-02 G1-d：memory-rank 落库复验（零第三方依赖，除仓已有 better-sqlite3）。
 *
 * 自建 mkdtemp 的 S1A_HOME（用后清理，不碰默认 ./.s1a）：migrate 建库 → 写临时
 * SKILL.md 判据行 + 临时 corpus 文件 + 假 decider（回 {"dist":[0.9,0.1]}）→
 * `bin/s1a.js memory-rank --object-ref obj-r2` 直调 → 打开 s1a.db 只读校验 judgments
 * 落库字段（provider/object_ref/action_ref/session/task/criterion/version/action/
 * verdict/threshold_state/probability/weights_sha/evidence_digest）。
 *
 * 退出码：0 全过 · 1 有红。末行：memory-rank test: N passed, 0 failed。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 's1a.js');
const { migrate } = require(path.join(ROOT, 'src', 'migrate'));
const { lineSha12 } = require(path.join(ROOT, 'src', 'memory-rank-sha12'));
const { childEnvWhitelist } = require(path.join(ROOT, 'src', 'memory-rank'));
const { doctor } = require(path.join(ROOT, 'src', 'doctor'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

const SKILL_LINES = [
  '- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-01-05',
  '- [RV002] 须补 审批人职务与权限说明 · approval_id=APR-002 · 2026-01-06',
];

function runMemoryRank(env, { withObjectRef }) {
  const argv = [
    BIN, 'memory-rank',
    '--bot', 'bot-r2',
    '--tenant', 'tenant-r2',
    '--skills-path', path.join(env.S1A_HOME, 'SKILL.md'),
    '--task-key', 'submit · tech-dev · assigned',
    '--tau', '0.5',
    '--session', 'sess-r2',
  ];
  if (withObjectRef) argv.push('--object-ref', 'obj-r2');
  return spawnSync(process.execPath, argv, {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-memory-rank-'));
  const env = { S1A_HOME: home };
  const dbFile = path.join(home, 's1a.db');
  try {
    migrate({ env });

    // 临时判据件：两行合法 LINE_RE 判据行。
    fs.writeFileSync(path.join(home, 'SKILL.md'), SKILL_LINES.join('\n') + '\n');
    // 临时 corpus：至少一行合法 JSON 对象。
    const corpus = path.join(home, 'corpus.jsonl');
    fs.writeFileSync(corpus, JSON.stringify({ bot: 'bot-r2', note: 'seed corpus' }) + '\n');
    // 假 decider：读 stdin question，回 dist 两档。
    // 注意：memory-rank 按空白拆分 decider 命令串；本环境 execPath 含空格
    // （Application Support），故在临时 home 内建无空格符号链接指向 node 再入命令。
    const nodeLink = path.join(home, 'node');
    fs.symlinkSync(process.execPath, nodeLink);
    const decider = path.join(home, 'decider.js');
    // 假 decider：先把自身 env 快照写到 S1A_HOME 下临时文件（不依赖 env 透传），再回 dist 两档。
    const envDump = path.join(home, 'decider-env.json');
    fs.writeFileSync(decider, [
      'let raw = "";',
      'process.stdin.on("data", (d) => { raw += d; });',
      'process.stdin.on("end", () => {',
      '  require("fs").writeFileSync(require("path").join(__dirname, "decider-env.json"), JSON.stringify(process.env));',
      '  process.stdout.write(JSON.stringify({ dist: [0.9, 0.1] }));',
      '});',
      '',
    ].join('\n'));
    env.S1A_DECIDER_CMD_MEMORY = `${nodeLink} ${decider} --corpus ${corpus}`;
    // 哨兵：父进程显式注入 SOFAGENT_*/S1A_* 前缀键，断言子进程 env 不透传。
    env.SOFAGENT_TOKEN_SECRET = 'leak-sentinel';
    env.S1A_DECIDER_CMD = 'leak-sentinel';

    // ① 带 --object-ref 直调。
    const r1 = runMemoryRank(env, { withObjectRef: true });
    check('memory-rank 直调 rc=0（带 --object-ref）', () => {
      assert.equal(r1.status, 0, `rc=${r1.status} stderr=${r1.stderr} stdout=${r1.stdout}`);
      // env 防泄漏断言：子进程 env 不含任何 SOFAGENT_/S1A_ 前缀键，仍保留 PATH 等白名单必要键。
      const dump = JSON.parse(fs.readFileSync(envDump, 'utf8'));
      const leaked = Object.keys(dump).filter((k) => /^SOFAGENT_/.test(k) || /^S1A_/.test(k));
      assert.deepEqual(leaked, [], `子进程 env 泄漏前缀键：${leaked.join(', ')}`);
      assert.ok(dump.PATH, '子进程 env 仍含 PATH 必要键');
      assert.ok(Object.prototype.hasOwnProperty.call(dump, 'HOME'), '子进程 env 仍按白名单含 HOME 键');
    });

    const db = new Database(dbFile, { readonly: true });
    try {
      const rows = db.prepare("SELECT * FROM judgments WHERE provider = 'memory'").all();
      check('judgments 至少 1 行且 provider=memory', () => {
        assert.ok(rows.length >= 1, `实得 ${rows.length} 行`);
      });

      const expectedCriterionIds = new Set(SKILL_LINES.map((l) => `memory-rank/${lineSha12(l)}`));
      const versionRe = /^[0-9a-f]{8}$/;
      const sha64Re = /^[0-9a-f]{64}$/;

      for (const row of rows) {
        check(`落库字段对齐（task=${row.task_id}）`, () => {
          assert.equal(row.object_ref, 'obj-r2');
          assert.ok(row.object_ref && row.object_ref.length > 0, 'object_ref 非空');
          assert.equal(row.action_ref, 'submit');
          assert.equal(row.session_id, 'sess-r2');
          assert.match(row.task_id, /^memory-rank\//);
          assert.match(row.criterion_id, /^memory-rank\//);
          assert.ok(expectedCriterionIds.has(row.criterion_id), `criterion_id 对齐判据行：${row.criterion_id}`);
          assert.match(row.criterion_version, versionRe, 'criterion_version 为 8 位 hex');
          assert.equal(row.action, 'local');
          assert.equal(row.verdict, 'pass');
          assert.equal(row.threshold_state, 'tau=0.5');
          // probability 合法 JSON 且含数值 noul
          const prob = JSON.parse(row.probability);
          assert.equal(typeof prob.noul, 'number', 'probability.noul 为数值');
          assert.ok(Number.isFinite(prob.noul), 'noul 有限');
          assert.match(row.weights_sha, sha64Re, 'weights_sha 为 64 位 hex');
          // evidence_digest = <rankId>:<questionSha>，questionSha 前 8 位即 criterion_version
          const [, suffix] = String(row.evidence_digest).split(':');
          assert.ok(suffix, 'evidence_digest 含冒号分段');
          assert.ok(suffix.startsWith(row.criterion_version), 'evidence_digest 后缀与 criterion_version 前缀对齐');
          assert.ok(row.evidence_digest.includes(`:${row.criterion_version}`), 'evidence_digest 含 :criterion_version 对齐');
        });
      }

      // ② 未传 --object-ref：object_ref 落 NULL（可选复验）。
      const r2 = runMemoryRank(env, { withObjectRef: false });
      check('未传 --object-ref 直调 rc=0', () => {
        assert.equal(r2.status, 0, `rc=${r2.status} stderr=${r2.stderr} stdout=${r2.stdout}`);
      });
      const nullRows = db.prepare('SELECT COUNT(*) AS n FROM judgments WHERE object_ref IS NULL').get();
      check('未传 --object-ref 的行 object_ref IS NULL', () => {
        assert.ok(nullRows.n >= 1, `实得 ${nullRows.n} 行 NULL`);
      });

      // ③ FIX-08：白名单 helper 单测——S1A_/SOFAGENT_ 前缀键不透，基键保留。
      check('env 白名单：S1A_/SOFAGENT_ 前缀键不透传，基键保留', () => {
        const parent = {
          PATH: '/usr/bin', HOME: '/home/x', TMPDIR: '/tmp', LANG: 'en_US', LC_ALL: 'en_US',
          PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
          S1A_CANARY_LEAK: 'x', SOFAGENT_TOKEN_SECRET: 'y', S1A_DECIDER_CMD: 'z',
        };
        const w = childEnvWhitelist(parent);
        assert.ok(!('S1A_CANARY_LEAK' in w), 'S1A_CANARY_LEAK 不应透传');
        assert.ok(!('SOFAGENT_TOKEN_SECRET' in w), 'SOFAGENT_TOKEN_SECRET 不应透传');
        assert.ok(!('S1A_DECIDER_CMD' in w), 'S1A_DECIDER_CMD 不应透传');
        assert.equal(w.PATH, '/usr/bin');
        assert.equal(w.HOME, '/home/x');
      });

      // ④ FIX-08：doctor 探活子进程 env 白名单隔离——真实 doctor spawn 对拍（stub 落 env sidecar）。
      const probeStub = path.join(home, 'doctor-probe-stub.js');
      const probeDump = path.join(home, 'doctor-probe-env.json');
      fs.writeFileSync(probeStub, [
        'const fs=require("fs"),p=require("path");',
        'fs.writeFileSync(p.join(p.dirname(process.argv[1]),"doctor-probe-env.json"),JSON.stringify(process.env));',
        '',
      ].join('\n'));
      const probeEnv = { ...process.env, S1A_HOME: home, S1A_CRITERIA_DIR: path.join(home, 'criteria') };
      probeEnv.S1A_DECIDER_CMD_MEMORY = `${nodeLink} ${probeStub} --corpus ${corpus}`;
      probeEnv.S1A_CANARY_LEAK = 's1a-leak-canary';
      probeEnv.SOFAGENT_TOKEN_SECRET = 'sofagent-leak-canary';
      const probeRc = doctor({ env: probeEnv });
      check('doctor 探活档 rc=0', () => {
        assert.equal(probeRc, 0, `rc=${probeRc}`);
      });
      check('探活子进程 env sidecar 已落盘', () => {
        assert.ok(fs.existsSync(probeDump), 'sidecar 应存在');
      });
      check('doctor 探活子进程不透传 S1A_/SOFAGENT_ 前缀哨兵键', () => {
        const childEnv = JSON.parse(fs.readFileSync(probeDump, 'utf8'));
        const keys = Object.keys(childEnv);
        const leaked = keys.filter((k) => k.startsWith('S1A_') || k.startsWith('SOFAGENT_'));
        assert.deepEqual(leaked, [], `泄漏前缀键：${leaked.join(', ')}`);
        assert.ok(!keys.includes('S1A_CANARY_LEAK'), 'S1A_CANARY_LEAK 不应透传');
        assert.ok(!keys.includes('SOFAGENT_TOKEN_SECRET'), 'SOFAGENT_TOKEN_SECRET 不应透传');
        assert.ok(Object.prototype.hasOwnProperty.call(childEnv, 'PATH'), 'PATH 基键应保留');
      });
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main();
console.log(`\nmemory-rank test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
