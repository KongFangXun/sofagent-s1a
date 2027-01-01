'use strict';

/**
 * B 组的 dist / 原语锁 B15–B18（登记在 `groupB.js` 的 ids 里，实现单独一份以免单文件过 300 行）。
 * The B-group dist and primitive locks B15–B18, registered in groupB.js but implemented
 * here so neither file crosses the 300-line line.
 * B15–B17 直打 `dist` 归一器：数组形态通过 · 和越界判红 · 长度不等判红；
 * B18 走真门控：score 原语进门控 ⇒ 读表报明确原因并转人。
 * B15–B17 hit the distributor; B18 runs the real gate with a score primitive.
 */

const fs = require('node:fs');
const path = require('node:path');
const { normalizeDist } = require('../gate/deciders/dist');
const f = require('./fixtures');
const { runGate } = require('../cli/gate');
const criteriaLoader = require('../gate/criteria');

/** 判据夹具：三候选 choice / a three-candidate choice criterion */
const DIST_CRIT = { criterionId: 'toy-001', primitive: 'choice', candidates: ['总经理', '董事长', '事后备案'] };

/** 判据夹具：两候选 choice / a two-candidate choice criterion */
const SPEC_CRIT = { criterionId: 'spec-01', primitive: 'choice', candidates: ['a', 'b'] };

/** 取抛出的错误信息；不抛返回 `no throw` / the thrown message, or `no throw` */
function thrown(fn) {
  try {
    fn();
    return 'no throw';
  } catch (err) {
    return err.message;
  }
}

/** B15 数组形态通过：`[0.7,0.2,0.1]` 按候选映射成 `{choice:{…}}`，和不改 */
function b15(check) {
  const got = normalizeDist([0.7, 0.2, 0.1], DIST_CRIT);
  const keys = Object.keys(got.choice || {}).join(',');
  const sum = Object.values(got.choice || {}).reduce((acc, v) => acc + v, 0);
  const reading = `keys=${keys} · sum=${sum.toFixed(2)}`;
  // 和按浮点比（0.7+0.2+0.1 不精确等于 1）/ compare with a float epsilon
  const ok = keys === '总经理,董事长,事后备案' && Math.abs(sum - 1) < 1e-9;
  return check.finish(ok ? reading : `${reading} (expected three mapped keys, sum 1)`, ok);
}

/** B16 和 1.2 判红：choice 的和越 1±0.02 即抛，不夹到 1 */
function b16(check) {
  const msg = thrown(() => normalizeDist([0.8, 0.4, 0], DIST_CRIT));
  const reading = `sum=1.20 ⇒ ${msg}`;
  const ok = msg.includes('dist sum out of 1±0.02');
  return check.finish(ok ? reading : `${reading} (expected sum out of 1±0.02)`, ok);
}

/** B17 长度不等判红：两值对三候选即抛，不补位不截断 */
function b17(check) {
  const msg = thrown(() => normalizeDist([0.6, 0.4], DIST_CRIT));
  const reading = `len 2 vs 3 ⇒ ${msg}`;
  const ok = msg.includes('dist length mismatch: got 2, want 3');
  return check.finish(ok ? reading : `${reading} (expected length mismatch 2 vs 3)`, ok);
}

/**
 * B18 score 原语进门控：十档读表只认 choice / noul，score 报明确原因并转人（置 blocked）；
 * 不许落成 `choice dist is empty`，也不许降级成 pass 或记 not-measured。
 * A score criterion reaching the gate must say why the band table cannot read it and hand
 * the task to a human — never blame an empty choice dist, never pass, never read as missing.
 */
function b18(check) {
  const env = f.mkHome();
  try {
    fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'score.json'), JSON.stringify({
      criterion_id: 'lock.score', criterion_version: '1', primitive: 'score',
      question: '这三件哪个最急？', match: ['最急'], threshold_ref: f.REF,
    }));
    f.flags(env, []);
    const id = f.task(env);
    const run = f.gate(env, id, '这三件哪个最急？');
    const status = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status);
    const reasons = f.readDb(env, (db) => db.prepare(
      'SELECT reason FROM task_event WHERE task_id = ? AND reason IS NOT NULL',
    ).all(id).map((r) => r.reason));
    const judged = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM judgments WHERE task_id = ?').get(id).n);
    const said = run.lines.find((l) => l.startsWith('gate: ')) || '';
    const reading = `rc=${run.code} · status=${status} · judged=${judged} · ${said}`;
    const ok = run.code === 2 && status === 'blocked' && judged === 0
      && said.includes('score 原语无十档读表口径')
      && !run.lines.some((l) => l.includes('choice dist is empty'))
      && reasons.includes('primitive-unsupported');
    return check.finish(ok ? reading : `${reading} (expected rc=2 blocked no-judgment score-unsupported)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B19 对象形态四段（三候选夹具）：和 1.8 判红 · 少键判红 · 外键判红 · 三候选正例必绿。
 * 对象与数组同一套校验，不许因为「是对象」就跳过和或键集；正例也要断言，防矫枉过正。
 * Object shape with a three-candidate fixture: bad sum, short key set and a stray key all
 * throw, while the well-formed object still passes — the positive case guards over-reach.
 */
function b19(check) {
  const [c1, c2, c3] = ['总经理', '董事长', '事后备案'];
  const sum = thrown(() => normalizeDist({ choice: { [c1]: 0.9, [c2]: 0.9, [c3]: 0 } }, DIST_CRIT));
  const short = thrown(() => normalizeDist({ choice: { [c1]: 0.5, [c2]: 0.5 } }, DIST_CRIT));
  const stray = thrown(() => normalizeDist({ choice: { [c1]: 0.5, [c2]: 0.4, zzz: 0.1 } }, DIST_CRIT));
  const good = normalizeDist({ choice: { [c1]: 0.6, [c2]: 0.3, [c3]: 0.1 } }, DIST_CRIT);
  const goodSum = Object.values(good.choice || {}).reduce((acc, v) => acc + v, 0);
  const reading = `和1.8 ⇒ ${sum} · 少键 ⇒ ${short} · 外键 ⇒ ${stray} · 正例 keys=${Object.keys(good.choice).join(',')}`;
  const ok = sum.includes('dist sum out of 1±0.02')
    && short.includes('dist length mismatch: got 2, want 3')
    && stray.includes('dist 键集不符')
    && Math.abs(goodSum - 1) < 1e-9;
  return check.finish(ok ? reading : `${reading} (expected three reds and one green)`, ok);
}

/**
 * B20 对象键集不符：未知键 `zzz` 与「同数量但换了名字」两种都拒；键集必须逐字等于 candidates。
 * An unknown key and a same-width-but-renamed key set are both rejected.
 */
function b20(check) {
  const stray = thrown(() => normalizeDist({ choice: { zzz: 0.99 } }, SPEC_CRIT));
  const renamed = thrown(() => normalizeDist({ choice: { a: 0.5, c: 0.5 } }, SPEC_CRIT));
  const reading = `zzz ⇒ ${stray} · a,c ⇒ ${renamed}`;
  const ok = stray.includes('dist length mismatch: got 1, want 2') && renamed.includes('dist 键集不符');
  return check.finish(ok ? reading : `${reading} (expected stray key rejected both ways)`, ok);
}

/**
 * B21 noul 三候选：`noul` 只有一对互补值，候选不是 2 个就没有 P(yes) 可读——
 * 数组与对象两形态都拒，不许把三值洗成 `{noul: 0.5}`。
 * `noul` needs exactly two candidates in both shapes; it must never fold three into one.
 */
function b21(check) {
  const crit = { primitive: 'noul', candidates: ['a', 'b', 'c'] };
  const arr = thrown(() => normalizeDist([0.5, 0.3, 0.2], crit));
  const obj = thrown(() => normalizeDist({ noul: 0.5 }, crit));
  const reading = `数组 ⇒ ${arr} · 对象 ⇒ ${obj}`;
  const ok = arr.includes('noul dist needs exactly 2 candidates: got 3')
    && obj.includes('noul dist needs exactly 2 candidates: got 3');
  return check.finish(ok ? reading : `${reading} (expected noul rejected with 3 candidates)`, ok);
}

/**
 * B22 类型先于区间：数字字符串 `"0.7"` 在区间内，真因是类型；不许报成越界。
 * A numeric string is inside [0,1]; the real cause is the type, so say that.
 */
function b22(check) {
  const msg = thrown(() => normalizeDist(['0.7', '0.3'], SPEC_CRIT));
  const reading = `["0.7","0.3"] ⇒ ${msg}`;
  const ok = msg.includes('dist 值非数字：第 1 项') && !msg.includes('dist out of [0,1]');
  return check.finish(ok ? reading : `${reading} (expected a type error, not a range error)`, ok);
}

/**
 * B27 noul 的「恰两」豁免只对未声明候选成立：`candidates: []` 不抛（探针 / 压缩位的
 * 合成判据就是这么用的）；给一个非空声明就照样硬判——防有人把豁免删掉又踩回探针崩，
 * 也防有人把豁免放大成「随便几个都行」。
 * The noul exemption covers the undeclared case only: `candidates: []` passes, a non-empty
 * declaration is still judged hard, and B21 keeps the three-candidate case red.
 */
function b27(check) {
  const empty = thrown(() => normalizeDist({ noul: 0.5 }, { primitive: 'noul', candidates: [] }));
  const missing = thrown(() => normalizeDist({ noul: 0.5 }, { primitive: 'noul', match: [] }));
  const got = normalizeDist({ noul: 0.5 }, { primitive: 'noul', candidates: [] });
  const reading = `candidates:[] ⇒ ${empty} · 缺字段 ⇒ ${missing} · 回包 ${JSON.stringify(got)}`;
  const ok = empty === 'no throw' && missing === 'no throw' && got.noul === 0.5;
  return check.finish(ok ? reading : `${reading} (expected the undeclared case to pass)`, ok);
}

/**
 * B28 旧 choice 判据（只有 `match`、无 candidates）：裁定 C 之后两形态都必须被拒，
 * 判词是「必须显式声明 candidates」，既不落 `want 0` 也不落 `length mismatch`；
 * 真门控跑一次同样 rc=2（装载处就拒，不是等判定件回包才炸）。
 * Under ruling C a choice criterion without `candidates` is refused in both shapes and at
 * load time, with wording that names the missing field rather than a reply-shape error.
 */
function b28(check) {
  const legacy = { primitive: 'choice', criterionId: 'lock.legacy', match: ['应由谁批准'] };
  const obj = thrown(() => normalizeDist({ choice: { 应由谁批准: 0.8, 其他: 0.2 } }, legacy));
  const arr = thrown(() => normalizeDist([0.8, 0.2], legacy));
  const env = f.mkHome();
  let loadMsg;
  let rc;
  const saved = process.env.S1A_HOME;
  const savedDir = process.env.S1A_CRITERIA_DIR;
  try {
    fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'legacy.json'), JSON.stringify({
      criterion_id: 'lock.legacy', criterion_version: '1', primitive: 'choice',
      question: '这笔支出应由谁批准？', match: ['应由谁批准'], threshold_ref: f.REF,
    }));
    f.flags(env, []);
    loadMsg = thrown(() => criteriaLoader.loadCriteria(env));
    const id = f.task(env);
    process.env.S1A_HOME = env.S1A_HOME;
    process.env.S1A_CRITERIA_DIR = env.S1A_CRITERIA_DIR;
    // CLI 壳会兜住装载错并退 2；门控本体直接抛，所以这里走壳来量 rc。
    // The CLI shell catches the load error and exits 2, so rc is measured through it.
    rc = f.muted(() => runGate(['run', '--task', id, '--input', '应由谁批准？']));
  } finally {
    process.env.S1A_HOME = saved;
    process.env.S1A_CRITERIA_DIR = savedDir;
    f.rmHome(env);
  }
  const reading = `rc=${rc} · ${loadMsg.slice(0, 40)}…`;
  const clean = (msg) => msg.includes('必须显式声明 candidates')
    && !msg.includes('want 0') && !msg.includes('length mismatch');
  const ok = clean(obj) && clean(arr) && clean(loadMsg) && rc === 2;
  return check.finish(ok ? reading : `${reading} (expected rc=2 and the wording to name candidates)`, ok);
}

/**
 * B33 和容差是闭区间：1.02 与 0.98 是边界内的合法值（浮点差 0.020000000000000018 不许当越界），
 * 1.0200001 / 0.979 必拒；数组与对象同一判法。
 * The ±0.02 tolerance is closed: the two boundary values pass, just outside fails, in both
 * shapes — float noise alone must never turn a legal boundary into a rejection.
 */
function b33(check) {
  const cases = [[[0.52, 0.5], true], [[0.5, 0.48], true], [[0.5200001, 0.5], false], [[0.5, 0.479], false]];
  const out = [];
  let ok = true;
  for (const [values, shouldPass] of cases) {
    const arr = thrown(() => normalizeDist(values, SPEC_CRIT));
    const obj = thrown(() => normalizeDist({ choice: { a: values[0], b: values[1] } }, SPEC_CRIT));
    const passed = arr === 'no throw' && obj === 'no throw';
    if (passed !== shouldPass) ok = false;
    out.push(`${values[0] + values[1]}:${passed ? '过' : '拒'}`);
  }
  const reading = out.join(' · ');
  return check.finish(ok ? reading : `${reading} (expected 1.02/0.98 pass, 1.0200001/0.979 fail)`, ok);
}

module.exports = [
  { id: 'B15', run: b15 }, { id: 'B16', run: b16 }, { id: 'B17', run: b17 }, { id: 'B18', run: b18 },
  { id: 'B19', run: b19 }, { id: 'B20', run: b20 }, { id: 'B21', run: b21 }, { id: 'B22', run: b22 },
  { id: 'B27', run: b27 }, { id: 'B28', run: b28 }, { id: 'B33', run: b33 },
  // B23–B26 跑真门控，单独一份免得本文件过 300 行 / the end-to-end locks live in their own file
  ...require('./gate-locks'),
  ...require('./criteria-locks'),
  ...require('./reserved-locks'),
  ...require('./cli-locks'), // B40 CLI 入口语义 / B46 · B47 未迁移库友好先 migrate / CLI entry semantics
  ...require('./threshold-locks'), // B41 阈值退役 fail-closed / retired threshold fails closed
  ...require('./concurrency-locks'), // B43 同幂等键并发建任务零 BUSY / concurrent create, no SQLITE_BUSY
  ...require('./egress-locks'), // B44 协议闸：回环 http/https 放行，非回环 http/ftp 拒 · B45 null 不放行 · B53–B55 System One 协议形状与静态守 / protocol locks
  ...require('./ensure-locks'), // B48–B52 task ensure 幂等建任务 / idempotent ensure CLI
];
