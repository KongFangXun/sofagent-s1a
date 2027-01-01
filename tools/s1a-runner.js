#!/usr/bin/env node
'use strict';

/** ratchet 的 runner：裸树（无 node_modules）零依赖静态自检（全 js 语法、npm test/bin 接线、selftest 形状），输出一行 JSON，rc=0 全绿 / 1 任一红。 */

const { execFileSync } = require('node:child_process');
const { readFileSync, readdirSync, existsSync } = require('node:fs');
const { join, resolve, relative } = require('node:path');

const ROOT = resolve(__dirname, '..');

/** 递归列出全部 .js，跳过 node_modules 与 .git / every .js, skipping vendored dirs */
function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** node --check 单文件 / syntax-check one file */
function syntaxOk(file) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** shell 词法切段复用 s1a-ruler 的唯一正本（两份 lexer 必漂）；只读其纯函数，不触发 ruler 的 main / share the one lexer */
const { scriptCommands } = require('./s1a-ruler');

/** npm test 须接 test --group all，bin 须分发 seed/doctor/replay/test/memory-rank；
 *  另核 tools/*.test.js 每件都是链上独立一段（C1 根因：孤儿测试不在链不在 CI）/ every tools test is its own chain segment */
function testWiring(pkg) {
  const script = String((pkg.scripts || {}).test || '');
  const parts = scriptCommands(script);
  const wired = parts
    .some((part) => /^(?:node\s+)?(?:\.\/)?bin\/s1a\.js\s+test\s+--group(?:\s+|=)all(?=\s|$)/.test(part));
  if (!wired) return { ok: false, why: 'test script lacks test --group all' };
  if (!existsSync(join(ROOT, 'bin/s1a.js'))) return { ok: false, why: 'bin/s1a.js missing' };
  const bin = readFileSync(join(ROOT, 'bin/s1a.js'), 'utf8');
  for (const cmd of ['seed', 'doctor', 'replay', 'test', 'memory-rank']) {
    if (!bin.includes(`'${cmd}'`)) return { ok: false, why: `bin lacks dispatch for ${cmd}` };
  }
  // 词法切段后逐件核「node tools/<name>」恰为一段：只 grep 串会被注释 / 子串 / || 右侧洗绿 / exact segment, not substring
  const toolsDir = join(ROOT, 'tools');
  if (!existsSync(toolsDir)) return { ok: false, why: 'tools dir missing' };
  const orphan = readdirSync(toolsDir)
    .filter((n) => n.endsWith('.test.js'))
    .filter((n) => !parts.some((part) => part === `node tools/${n}`));
  if (orphan.length) return { ok: false, why: `tools test not wired into scripts.test: ${orphan.join(',')}` };
  return { ok: true };
}

const SELFTEST_FILES = [
  'audit-locks', 'cli-locks', 'concurrency-locks', 'criteria-locks', 'dist-locks', 'egress-locks', 'ensure-locks', 'fixtures', 'gate-locks',
  'groupA', 'groupB', 'groupC', 'groupD',
  'reserved-locks', 'runner', 'terminal-locks', 'threshold-locks', 'time-locks',
];

function selftestShape() {
  const dir = join(ROOT, 'src/selftest');
  if (!existsSync(dir)) return { ok: false, why: 'selftest dir missing' };
  const have = readdirSync(dir).filter((n) => n.endsWith('.js')).map((n) => n.slice(0, -3));
  const missing = SELFTEST_FILES.filter((n) => !have.includes(n));
  if (missing.length) return { ok: false, why: `selftest missing: ${missing.join(',')}` };
  const extra = have.filter((n) => !SELFTEST_FILES.includes(n));
  if (extra.length) return { ok: false, why: `selftest unexpected: ${extra.join(',')}` };
  const runner = readFileSync(join(dir, 'runner.js'), 'utf8');
  for (const sym of ['runGroup', 'runAll', 'breakId', 'rcOf']) {
    if (!runner.includes(sym)) return { ok: false, why: `runner lacks ${sym}` };
  }
  // 四组锁必须真的被 `src/cli/test.js` 注册：件在但没接上，跑起来等于少一组。
  const cliPath = join(ROOT, 'src/cli/test.js');
  const cli = existsSync(cliPath) ? readFileSync(cliPath, 'utf8') : '';
  const unwired = ['groupA', 'groupB', 'groupC', 'groupD'].filter((n) => !cli.includes(`selftest/${n}`));
  if (unwired.length) return { ok: false, why: `cli/test.js lacks: ${unwired.join(',')}` };
  return { ok: true };
}

/** 计数散文一致性闸：README/README_CN/AGENTS/CI 总数与分组锁计数对齐锚点，trigger 数对齐 SCHEMA_OWNED */
const COUNT_TOKEN = '[零〇一二两三四五六七八九十百\\d]+';

function parseCount(token) {
  if (/^\d+$/.test(token)) return Number(token);
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0;
  let current = 0;
  for (const ch of token) {
    if (ch in digits) current = digits[ch];
    else if (ch === '十') { total += (current || 1) * 10; current = 0; }
    else if (ch === '百') { total += (current || 1) * 100; current = 0; }
    else return NaN;
  }
  return total + current;
}

function classifyLockCounts(text) {
  const total = [];
  const groups = { A: [], B: [], C: [], D: [] };
  const patterns = [
    new RegExp(`(?:([ABCD])\\s*组\\s*)?(${COUNT_TOKEN})\\s*条(?:行为)?锁`, 'g'),
    new RegExp(`(?:([ABCD])\\s+group\\s*)?(${COUNT_TOKEN})\\s+behaviou?r locks?`, 'g'),
    new RegExp(`(?:([ABCD])\\s+group\\s*)?(${COUNT_TOKEN})\\s+locks?`, 'g'),
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const n = parseCount(m[2]);
      if (m[1]) groups[m[1]].push(n);
      else total.push(n);
    }
  }
  return { total, groups };
}

function changelogFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) changelogFiles(full, out);
    else if (ent.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function proseCounts() {
  const anchor = require('../src/selftest-keys');
  const { SCHEMA_OWNED } = require('../src/trigger-list');
  const docs = ['README.md', 'README_CN.md', 'AGENTS.md', '.github/workflows/selfcheck.yml'];
  const totalHits = [];
  const groupHits = []; // { group, n }
  const triggerHits = [];
  const collectLocks = (text) => {
    const cls = classifyLockCounts(text);
    totalHits.push(...cls.total);
    for (const g of ['A', 'B', 'C', 'D']) {
      for (const n of cls.groups[g]) groupHits.push({ group: g, n });
    }
  };

  for (const rel of docs) {
    const file = join(ROOT, rel);
    if (!existsSync(file)) return { ok: false, why: `prose count doc missing: ${rel}` };
    const text = readFileSync(file, 'utf8');
    collectLocks(text);
    const triggerRe = new RegExp(`(${COUNT_TOKEN})\\s*个\\s*trigger`, 'g');
    for (const m of text.matchAll(triggerRe)) triggerHits.push(parseCount(m[1]));
  }

  // changelog：带分组拆分的历史快照句只验自洽；其余计数句并入当前对账。
  const snapBad = [];
  for (const file of changelogFiles(join(ROOT, 'changelog'))) {
    const text = readFileSync(file, 'utf8');
    const snapRe = /共\s*(\d+)\s*条\s*=\s*A(\d+)\s*\+\s*B(\d+)\s*\+\s*C(\d+)\s*\+\s*D(\d+)/g;
    for (const m of text.matchAll(snapRe)) {
      const stated = Number(m[1]);
      const sum = [m[2], m[3], m[4], m[5]].map(Number).reduce((a, b) => a + b, 0);
      if (stated !== sum) {
        snapBad.push(`共 ${stated} 条 ≠ A${m[2]}+B${m[3]}+C${m[4]}+D${m[5]}=${sum}`);
      }
    }
    collectLocks(text);
  }

  if (totalHits.length === 0) return { ok: false, why: 'docs 无行为锁条数散文可对账' };
  const badTotal = totalHits.filter((n) => n !== anchor.TOTAL);
  if (badTotal.length > 0) {
    return { ok: false, why: `锁条数散文 ${badTotal.join(',')} != 锚点 TOTAL ${anchor.TOTAL}` };
  }
  const badGroup = groupHits.filter(({ group, n }) => n !== anchor.GROUPS[group].total);
  if (badGroup.length > 0) {
    const detail = badGroup.map((h) => `${h.group}=${h.n}`).join(',');
    return { ok: false, why: `子组锁计数 ${detail} != 分组锚` };
  }
  if (snapBad.length > 0) return { ok: false, why: `changelog 历史快照不自洽：${snapBad.join('；')}` };
  const badTrig = triggerHits.filter((n) => n !== SCHEMA_OWNED.length);
  if (badTrig.length > 0) {
    return { ok: false, why: `trigger 散文 ${badTrig.join(',')} != SCHEMA_OWNED ${SCHEMA_OWNED.length}` };
  }
  return { ok: true, why: `locks=${anchor.TOTAL} triggers=${SCHEMA_OWNED.length}` };
}

/** FIX-02 G1-e sha12 夹具闸：python3 fixture 须 rc=0 且 mismatches=0 / python-vs-node */
function sha12Fixture() {
  const py = join(ROOT, 'src/memory-rank.sha12-fixture.py');
  if (!existsSync(py)) return { ok: false, why: 'sha12 fixture missing' };
  let out;
  try {
    out = execFileSync('python3', [py], { encoding: 'utf8', cwd: ROOT });
  } catch (e) {
    return { ok: false, why: `fixture 执行失败：${e.message}` };
  }
  if (!/mismatches=0/.test(out)) return { ok: false, why: `fixture 失配：${out.trim()}` };
  if (!/mode=python-vs-node/.test(out)) return { ok: false, why: `fixture 非 python-vs-node：${out.trim()}` };
  const m = out.match(/n=\d+ mismatches=0 mode=python-vs-node/);
  return { ok: true, why: `ok ${m ? m[0] : 'n=24 mismatches=0 mode=python-vs-node'}` };
}

/** 入口 / entry */
function main() {
  const files = walk(ROOT);
  const badSyntax = files.filter((f) => !syntaxOk(f));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const wiring = testWiring(pkg);
  const shape = selftestShape();
  const prose = proseCounts();
  const fixture = sha12Fixture();
  const result = {
    syntax_ok: files.length - badSyntax.length,
    syntax_total: files.length,
    syntax_fail: badSyntax.map((f) => relative(ROOT, f)),
    test_wiring: wiring.ok ? 'ok' : wiring.why,
    selftest_shape: shape.ok ? 'ok' : shape.why,
    prose_counts: prose.ok ? 'ok' : prose.why,
    sha12_fixture: fixture.why,
  };
  const rc = badSyntax.length === 0 && wiring.ok && shape.ok && prose.ok && fixture.ok ? 0 : 1;
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return rc;
}

if (require.main === module) process.exit(main());
module.exports = { main, walk, syntaxOk, testWiring, selftestShape };
