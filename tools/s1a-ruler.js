#!/usr/bin/env node
'use strict';

/**
 * s1a 门禁面量具 — ratchet 外尺，输出一行 JSON（键 = plan.dims[].id）。
 * s1a gate-face ruler — external ratchet ruler; prints one line of JSON keyed by plan dims.
 *
 * **为什么是纯静态检查**：ratchet 量分两步都在「基线树副本」里跑（`git archive` 到 tmp），
 * 那份副本既无 `node_modules`（`doctor` 起不来）也无口径文件目录（维护侧规范校验工具取不到）。
 * 因此四维只取「读树即可算」的量——代价是门禁语义退到语法与接线层，不跑真 gate。
 * Static-tree only: ratchet measures inside an extracted base tree without node_modules or the
 * ruleset dir, so every dim must be computable from the tree alone.
 *
 * 四维口径（改任一维都算换尺子，须所有者批 / changing any dim re-freezes the ruler）：
 *   gate_pass      两门：① `node --check` 全 .js/.mjs/.cjs 语法通过
 *                        ② `package.json` 的 test 脚本**真的调用** `bin/s1a.js test`（`echo` 不算）  0..2 ↑
 *   docs_fail      已跟踪 *.md 里 >120 码点的行数；**代码块不再豁免**（围栏可藏超长正文），
 *                  只豁免真表格（连续 ≥2 行 `|` 开头且含 ≥2 格分隔行）的行                       ↓
 *   loc_violation  仓内（排除 node_modules/.git/dist/build/coverage）>300 行的
 *                  .js/.mjs/.cjs/.ts 件数（红线 4）                                              ↓
 *   deps           package.json dependencies + devDependencies + optionalDependencies +
 *                  peerDependencies 四类键数（红线 3）                                           ↓
 *
 * 固有边界（务必读）：`LIMIT_LOC` / `LIMIT_COL` 两个阈值常量就写在**被测树里**，
 * 同一次提交可以把常量和被测件一起改，于是「真违规 + 抬阈值」能一起变绿。
 * 本尺子的保证是「读树即可算、读数可复算」，**不是**防恶意同批改；防同批改靠 review 与
 * 「换尺子须所有者批」这条纪律，不靠本文件。
 * Known limit: the two thresholds live inside the measured tree, so one commit can raise a
 * threshold and add a real violation together. This ruler guarantees a recomputable reading
 * from the tree alone, not protection against a same-commit edit of its own constants.
 *
 * 纪律 / Discipline
 *  - 只读：不写仓内任何文件、不建库、不联网、不引第三方依赖。
 *  - 不依赖 git：工作目录由脚本自身位置推出（ratchet 会注入 GIT_* 并换 cwd）。
 *  - 任一维测不出即抛错 rc≠0，**不许**用 0 或 1 顶替——顶替出来的读数比没有更坏。
 */

const { execFileSync } = require('node:child_process');
const { readFileSync, readdirSync, statSync, existsSync } = require('node:fs');
const { join, dirname, extname } = require('node:path');

const ROOT = dirname(__dirname); // tools/ 的上一级 / parent of tools/
const LIMIT_LOC = 300;
const LIMIT_COL = 120;
/** 语法门只认 node 能 `--check` 的三种；LOC 另算 .ts（本仓未来可能引入） */
const SYNTAX_EXT = ['.js', '.mjs', '.cjs'];
const LOC_EXT = ['.js', '.mjs', '.cjs', '.ts'];
/** 生成物与依赖目录：显式排除，免得把 dist/ 算成源码违规 */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git']);
/** 只打印不执行的命令：出现在这些命令里的 `bin/s1a.js` 不算接线 */
const NON_CALL = new Set(['echo', 'printf', 'true', 'false', ':', 'test', '#']);

/** 递归列文件，按扩展名回调 / list files recursively */
function walk(dir, onFile) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { walk(p, onFile); continue; }
    onFile(p, name);
  }
}

/** 语法门：node --check 全 .js/.mjs/.cjs，返回坏件清单 / syntax gate */
function syntaxOk() {
  const files = [];
  walk(ROOT, (p, n) => { if (SYNTAX_EXT.includes(extname(n))) files.push(p); });
  if (files.length === 0) throw new Error('语法门无输入：仓内未找到 .js/.mjs/.cjs');
  const bad = files.filter((f) => {
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: ['ignore', 'ignore', 'pipe'] });
      return false;
    } catch {
      return true;
    }
  });
  if (bad.length > 0) process.stderr.write(`syntax gate: ${bad.length} 件不过：${bad.join(', ')}\n`);
  return bad.length === 0;
}

/** shell 有限状态机词法扫描：仅在 unquoted 识别 ASCII 空白与分隔符；引号未闭合或悬空反斜杠返回 null */
function lexShell(src) {
  const out = [];
  let st = 'u', buf = '', i = 0;
  while (i < src.length) {
    const c = src[i];
    if (st === 'u') {
      if (c === '\\') { if (i + 1 >= src.length) return null; buf += c + src[i + 1]; i += 2; continue; }
      if (c === "'") { st = 'sq'; buf += c; i += 1; continue; }
      if (c === '"') { st = 'dq'; buf += c; i += 1; continue; }
      if (c === ' ' || c === '\t' || c === '\r') {
        if (buf !== '') { out.push({ sep: ' ', w: buf }); buf = ''; }
        i += 1; continue;
      }
      if (c === '\n' || c === ';' || c === '|' || c === '&') {
        const sep = (c === '|' || c === '&') && src[i + 1] === c ? c + c : c;
        out.push({ sep, w: buf }); buf = ''; i += sep.length; continue;
      }
      if (c === '#' && buf === '') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
      buf += c; i += 1; continue;
    }
    if (st === 'sq') {
      if (c === "'") st = 'u';
      buf += c; i += 1; continue;
    }
    if (c === '\\') { if (i + 1 >= src.length) return null; buf += c + src[i + 1]; i += 2; continue; }
    if (c === '"') st = 'u';
    buf += c; i += 1;
  }
  if (st !== 'u') return null;
  out.push({ sep: '', w: buf });
  return out;
}

/** 剥段首连续环境赋值与透明 env 包装：env 后仅剥赋值、--、-i/--ignore-environment；其它旗标留词 fail-closed */
function stripEnvTokens(words) {
  const isAssign = (w) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) return false;
    const unq = w.replace(/"([^"\\]|\\.)*"|'[^']*'/g, '');
    return !/[\u00A0\uFEFF]/.test(unq);
  };
  const isEnvOpt = (w) => w === '--' || w === '-i' || w === '--ignore-environment';
  let i = 0;
  while (i < words.length) {
    while (i < words.length && isAssign(words[i])) i += 1;
    if (words[i] === 'env') {
      i += 1;
      while (i < words.length && (isAssign(words[i]) || isEnvOpt(words[i]))) i += 1;
      continue;
    }
    break;
  }
  return words.slice(i);
}

/** 词法切 token → 按段聚合记分隔符 → 剥段首前缀；剔除 || 两侧段与后随 exit/true 洗码尾段候选 */
function scriptCommands(script) {
  const toks = lexShell(String(script));
  if (!toks) return [];
  const segs = [];
  let cur = [];
  let prev = '';
  for (const t of toks) {
    if (t.w !== '') cur.push(t.w);
    if (t.sep !== ' ') {
      segs.push({ prev, sep: t.sep, words: cur });
      prev = t.sep;
      cur = [];
    }
  }
  const out = [];
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i].prev === '||' || segs[i].sep === '||') continue;
    const rest = stripEnvTokens(segs[i].words);
    if (rest.length === 0) continue;
    const washed = segs.slice(i + 1).some((s) => {
      if (s.prev !== ';' && s.prev !== '\n') return false;
      const tail = stripEnvTokens(s.words).join(' ');
      return tail === 'true' || /^exit(?:\s+0)?$/.test(tail);
    });
    if (!washed) out.push(rest.join(' '));
  }
  return out;
}

/** 归一命令首词：去命令词前导转义反斜杠、取 basename / normalize first command word */
function cmdWord(part) {
  const tok = String(part).split(/\s+/)[0].replace(/^\\+/, '');
  return tok.slice(tok.lastIndexOf('/') + 1);
}

/**
 * 接线门：test 脚本里必须有一条**真的执行** `bin/s1a.js test` 的命令。
 * `echo bin/s1a.js && true` 这类「提一句就算接上」的写法在这里是红的。
 * Wiring gate: the test script must really invoke `bin/s1a.js test`; an `echo` mention is not wiring.
 */
function wiringOk() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const script = String((pkg.scripts || {}).test || '');
  const call = /^(?:node\s+)?(?:\.\/)?bin\/s1a\.js(?=\s|$)/;
  const callTest = /^(?:node\s+)?(?:\.\/)?bin\/s1a\.js\s+test(?=\s|$)/;
  const parts = scriptCommands(script).filter((part) => !NON_CALL.has(cmdWord(part)));
  return parts.some((part) => call.test(part)) && parts.some((part) => callTest.test(part));
}

/** 表格行与分隔行判定 / table row and delimiter row */
const isRow = (line) => line.trimStart().startsWith('|');
const isDelim = (line) => /^\s*\|(?:\s*:?-+:?\s*\|){2,}\s*$/.test(line);

/**
 * 真表格的行下标：连续 ≥2 行 `|` 开头，且其中有一行至少两列的分隔行（如 `|---|---|`）。
 * 单行 `|…` 只是「长得像表格」的一行，不给豁免——否则任何超长正文加个行首 `|` 就绿了。
 * Only genuine tables are exempt: a lone pipe-prefixed line gets no pass.
 */
function tableRows(lines) {
  const inTable = new Array(lines.length).fill(false);
  let i = 0;
  while (i < lines.length) {
    if (!isRow(lines[i])) { i += 1; continue; }
    let j = i;
    while (j < lines.length && isRow(lines[j])) j += 1;
    const run = lines.slice(i, j);
    if (run.length >= 2 && run.some(isDelim)) {
      for (let k = i; k < j; k += 1) inTable[k] = true;
    }
    i = j;
  }
  return inTable;
}

/**
 * docs_fail：超宽行计数。代码块**不再豁免**——围栏是文档自己的语法，
 * 「把超长正文塞进 ``` 」不是代码，是绕过；未闭合围栏更不许让后续所有行都算在代码块里。
 * Over-long lines; fenced blocks are no longer exempt, and an unclosed fence exempts nothing.
 */
function docsFail() {
  let bad = 0;
  walk(ROOT, (p, n) => {
    if (extname(n) !== '.md') return;
    const lines = readFileSync(p, 'utf8').split('\n');
    const inTable = tableRows(lines);
    lines.forEach((line, index) => {
      if (inTable[index]) return;
      if ([...line].length > LIMIT_COL) bad += 1;
    });
  });
  return bad;
}

/** loc_violation：>300 行的源码件数（全仓，不只 src/bin/tools）/ files over the line cap */
function locViolations() {
  let bad = 0;
  walk(ROOT, (p, n) => {
    if (!LOC_EXT.includes(extname(n))) return;
    if (readFileSync(p, 'utf8').split('\n').length - 1 > LIMIT_LOC) bad += 1;
  });
  return bad;
}

/** deps：四类依赖键数（挪进 optional/peer 也要计数）/ declared dependency count */
function deps() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .reduce((sum, key) => sum + Object.keys(pkg[key] || {}).length, 0);
}

function main() {
  if (process.argv.includes('--help')) {
    process.stdout.write('usage: node tools/s1a-ruler.js → {gate_pass,docs_fail,loc_violation,deps}（rc：任一维越线即 1）\n');
    return 0;
  }
  const out = {
    gate_pass: Number(syntaxOk()) + Number(wiringOk()),
    docs_fail: docsFail(),
    loc_violation: locViolations(),
    deps: deps(),
  };
  process.stdout.write(JSON.stringify(out) + '\n');
  // 退出码与读数同向：量具进了 `npm test` 链，读数红而 rc=0 等于门禁脱节（量具只看不拦）。
  // 四维口径不动，只把「越线」翻成非 0 rc：gate_pass 须满 2，docs_fail 与 loc_violation 为 0，deps 恒 1。
  // rc follows the reading: in the npm test chain a red reading with rc=0 is a disconnected gate.
  // The four dims are unchanged; crossing a line just turns into a non-zero rc.
  const crossed = out.gate_pass < 2 || out.docs_fail > 0 || out.loc_violation > 0 || out.deps !== 1;
  return crossed ? 1 : 0;
}

if (require.main === module) process.exit(main());
// 只导出纯函数供 s1a-runner 复用：两份 shell 词法必然漂，接线判据只能有一份正本。
// Only the pure lexer is exported for s1a-runner: two copies of a shell lexer always drift.
module.exports = { scriptCommands };
