'use strict';

/**
 * C 组 · M3 自研档行为锁 C1–C6（见 `AGENTS.md` §2 目录职责子节 `src/selftest/` 行）。
 * Group C: the six M3 self-hosted tier behaviour locks.
 * 四条 not-measured 为固定集，不许自行增减；C5 在无 SEAL 时记 not-measured。
 * Four not-measured locks are a fixed set; C5 is not-measured when no SEAL exists.
 */

const fs = require('node:fs');
const path = require('node:path');
const f = require('./fixtures');
const bench = require('../gate/bench');
const release = require('../audit/release');
const { probe } = require('../audit/seal-probe');

/** 一行是否含某字样 / does any line carry a token */
function has(lines, token) {
  return lines.some((l) => l.includes(token));
}

/** C1 27B 调用下降率：需真 27B 流量 */
function c1() {
  return '需真 27B 流量（本仓无 27B 调用计数载体）';
}

/** C2 四项指标齐：ECE 有 · 弃权率可算 · 降幅 nm · p95 无载体 ⇒ partial */
function c2(check) {
  const env = f.mkHome();
  try {
    f.criterion(env, {});
    f.state(env, {});
    f.threshold(env, f.REF, f.bandTable({ band_9: 'ask' }, 'local'));
    f.flags(env, ['gate.self_answer']);
    const questions = path.join(env.S1A_HOME, 'bench.jsonl');
    // 题集须带 `label`：无真值的题进不了 ECE 分母（A48），全缺只会得 not-measured，ECE 就量不到。
    // Every item carries a label: unlabeled ones leave the ECE denominator, and an all-unlabeled
    // set reads not-measured, so C2 could never observe an ECE.
    fs.writeFileSync(questions, ['bar', '问题39该谁批', 'q1'].map((q, i) => JSON.stringify({ question: q, label: i % 2 ? 'no' : 'yes' })).join('\n'));
    const benchLine = f.readDb(env, (db) => bench.run(db, { providers: ['stub'], questions, env }))[0];
    const ece = Number(benchLine.split('|')[2]);
    const id = f.task(env);
    const run = f.gate(env, id, '问题39该谁批');
    const rows = f.readDb(env, (db) => db.prepare('SELECT verdict, threshold_state FROM judgments').all());
    const derived = rows.filter((r) => r.threshold_state === 'derived');
    const abstain = derived.filter((r) => r.verdict === 'abstain').length;
    const releaseLines = f.readDb(env, (db) => release.run(db, { env }).lines);
    const reading = `ECE=${ece.toFixed(4)} · 弃权率 ${abstain}/${derived.length} derived`
      + ' · 降幅 not-measured(=C1) · p95 无载体 · doctor --release 无降幅/p95 行';
    const ok = run.code === 0 && ece >= 0 && derived.length >= 1
      && !has(releaseLines, '降幅') && !has(releaseLines, 'p95');
    // partial 也要落一次真断言：自称 partial 却零断言的锁，runner 判 FAIL。
    // A partial reading still records one real assertion; a zero-assertion "partial" is a FAIL.
    if (!check('result', ok)) return check.finish(`${reading} (ECE or abstain missing)`, false);
    return { state: 'partial', reading };
  } finally {
    f.rmHome(env);
  }
}

/** C3 判据变更翻转率 tier-A ≤2pp：跨仓，尺子住兄弟仓 sofagent-s1m */
function c3() {
  return '跨仓（尺子住 sofagent-s1m 兄弟仓，本仓无回放载体）';
}

/** C4 两档并跑：需 moark */
function c4() {
  return '两档并跑需 moark（本仓无授权环境）';
}

/** C5 三件套签名校验：有 SEAL 时按 `probe()` 实际契约机械判，无 SEAL 时 not-measured（例外四） */
function c5(check) {
  const cli = String(process.env.S1A_SEAL_CLI || '').trim();
  if (cli === '' || !fs.existsSync(cli)) {
    return '无 SEAL（audit probe ⇒ seal=absent）';
  }
  // `probe()` 的契约：`--version` 读到即 `seal=<版本>` 行，`trail --verify` 只读 rc 不写链。
  // 此前断言 `code≠0 且含 schema_version`——契约里根本没有这两样，锁永远红。
  // The probe contract: a `seal=<version>` line once `--version` answers, and the
  // `trail --verify` rc read-only. The old assertion named fields the contract never had.
  const result = probe();
  const versionLine = result.lines.find((l) => /^seal=\S+/.test(l)) || '';
  const trailLine = result.lines.find((l) => /^trail_verify=rc:-?\d+$/.test(l)) || '';
  const ok = result.code === 0 && versionLine !== '' && trailLine !== '';
  const reading = `${versionLine} · ${trailLine} · rc=${result.code}`;
  return check.finish(ok ? reading : `${reading} (expected seal=<version> + trail_verify=rc:<n>, rc=0)`, ok);
}

/** C6 阈值派生批处理 ≥300 触发派生插行：派生批处理未实现 */
function c6() {
  return '派生批处理未实现，changelog §4 明示不做';
}

module.exports = [
  { id: 'C1', run: c1 }, { id: 'C2', run: c2 }, { id: 'C3', run: c3 },
  { id: 'C4', run: c4 }, { id: 'C5', run: c5 }, { id: 'C6', run: c6 },
];
