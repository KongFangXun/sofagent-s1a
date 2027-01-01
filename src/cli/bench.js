'use strict';

/**
 * `s1a bench --provider a --provider b --n 20`：两档横评并落读数。
 * Runs the bench over the item set in `S1A_BENCH_QUESTIONS` and stores readings.
 */

const { openDb } = require('../migrate');
const bench = require('../gate/bench');
const { parse, valueOf, versionToken, VERSION } = require('./flags');

const USAGE = 'usage: s1a bench --provider <a> [--provider <b>] [--n 20]'
  + '\n  题集：S1A_BENCH_QUESTIONS=<JSONL 路径>（必设，每行 {question, label?, primitive?, candidates?}）'
  + '\n  --n：取前 N 题，须为 ≥1 的整数';

/** 收集重复出现的 `--provider`（空格 / 等号两形态）/ collect repeated provider flags */
function providersOf(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--provider' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      out.push(argv[i + 1]);
    } else if (token.startsWith('--provider=')) {
      out.push(token.slice('--provider='.length));
    }
  }
  return out;
}

/**
 * `--n` 口径：未设取全集；设了须为 ≥1 的整数——此前 `0` / `abc` 被 `limit ? … : …` 的假值
 * 分支静默当成「全集」，`-1` 让 `slice(0,-1)` 切掉最后一题，三种坏值三种静默结果。
 * The `--n` contract: unset means the whole set; otherwise a positive integer.
 * 直接扫 argv 取值（与 `providersOf` 同式）：`--n -1` 空格形态下 `-1` 形似旗标，`parse` 会按
 * 缺值报 rc=1；计数约束是业务口径（≥1 整数），按业务失败收口 rc=2，不归守卫层。
 * The value is read straight from argv: `--n -1` looks like a flag to `parse`, and a count
 * constraint is a business rule (rc=2), not a guard-layer usage error.
 */
function limitOf(argv) {
  let raw;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--n' && argv[i + 1] !== undefined) raw = argv[i + 1];
    else if (token.startsWith('--n=')) raw = token.slice('--n='.length);
  }
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(String(raw)) || Number(raw) < 1) {
    throw new Error(`--n 须为 ≥1 的整数（收到 ${JSON.stringify(raw)}）`);
  }
  return Number(raw);
}

/** 入口 / entry point */
function runBench(argv) {
  const desc = { flags: ['--provider', '--n'], repeat: ['--provider'], positional: 0 };
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--provider -v`）不当 version，按缺值拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  const parsed = parse(argv, desc);
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // `--n -1` 的 `-1` 形似旗标，parse 报「缺值」；计数是业务口径，先于守卫层按业务失败 rc=2。
  // `--n -1` reads as a flag to parse; the count rule is business-level and answers rc=2 first.
  let limit;
  try {
    limit = limitOf(argv);
  } catch (err) {
    process.stdout.write(`bench: ${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (parsed.error) {
    process.stdout.write(`${USAGE}\n`);
    return 1;
  }
  const providers = providersOf(argv);
  if (providers.length === 0) {
    process.stdout.write(`${USAGE}\n`);
    return 1;
  }
  const db = openDb();
  try {
    const lines = bench.run(db, {
      providers,
      questions: process.env.S1A_BENCH_QUESTIONS,
      n: limit,
      env: process.env,
    });
    lines.forEach((line) => process.stdout.write(`${line}\n`));
    return 0;
  } catch (err) {
    process.stdout.write(`bench: ${err.message}\n`);
    return 2;
  } finally {
    db.close();
  }
}

module.exports = { runBench };
