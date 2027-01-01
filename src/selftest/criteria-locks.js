'use strict';

/**
 * B 组的装载口径锁 B32 / B34 / B35：判据文件写进临时库，看 `loadCriteria` 与 CLI 壳怎么判。
 * B32 candidates 重复被拒 · B34 choice 未声明 candidates（对象形态也拒）· B35 choice 单候选被拒。
 * The load-time locks write a criterion into a temp home and check both the loader and the
 * CLI shell: duplicates, an undeclared candidate set and a single candidate are all refused.
 */

const fs = require('node:fs');
const path = require('node:path');
const f = require('./fixtures');
const criteriaLoader = require('../gate/criteria');
const { runGate } = require('../cli/gate');

/** 判据骨架：只看 candidates 与 primitive / a criterion skeleton for these locks */
function spec(extra) {
  return {
    criterion_id: 'lock.load',
    criterion_version: '1',
    primitive: 'choice',
    question: '这笔支出应由谁批准？',
    match: ['应由谁批准'],
    threshold_ref: f.REF,
    ...extra,
  };
}

/** 写一条判据、跑装载与 CLI 壳，返回两者的读数 / write one criterion, read loader + CLI */
function probeLoad(env, extra) {
  fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'load.json'), JSON.stringify(spec(extra)));
  let msg = 'no throw';
  try {
    criteriaLoader.loadCriteria(env);
  } catch (err) {
    msg = err.message;
  }
  const id = f.task(env);
  const saved = [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR];
  process.env.S1A_HOME = env.S1A_HOME;
  process.env.S1A_CRITERIA_DIR = env.S1A_CRITERIA_DIR;
  let rc;
  try {
    // CLI 壳兜住装载错并退 2；门控本体直接抛，所以 rc 只经壳量。
    // The shell catches the load error and exits 2, so rc is measured through it.
    rc = f.muted(() => runGate(['run', '--task', id, '--input', '这笔支出应由谁批准？']));
  } finally {
    [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR] = saved;
  }
  return { msg, rc };
}

/** B32 candidates 重复：落键会静默覆盖，装载即拒 / duplicate names are refused at load */
function b32(check) {
  const env = f.mkHome();
  try {
    const got = probeLoad(env, { candidates: ['a', 'a'] });
    const reading = `rc=${got.rc} · ${got.msg.slice(0, 42)}…`;
    const ok = got.rc === 2 && got.msg.includes('不得重复');
    return check.finish(ok ? reading : `${reading} (expected rc=2 and a duplicate-names refusal)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B34 choice 未声明 candidates：对象形态同样 rc=2（不是只有数组才拒）；
 * 同一时间 `gate probe` 仍 rc=0——进程内构造的判据没被这条口径打死。
 * A choice without candidates is refused in the object shape too, while the in-process
 * probe still runs.
 */
function b34(check) {
  const env = f.mkHome();
  try {
    const got = probeLoad(env, {});
    const probeRc = f.muted(() => runGate(['probe']));
    const reading = `rc=${got.rc} · probe=${probeRc} · ${got.msg.slice(0, 36)}…`;
    const ok = got.rc === 2 && got.msg.includes('必须显式声明 candidates') && probeRc === 0;
    return check.finish(ok ? reading : `${reading} (expected rc=2 for the criterion, probe rc=0)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B35 choice 单候选：一个候选不是分布（stub 下产物和 0.75），装载即拒并点名个数。
 * A single-candidate choice is not a distribution, so it is refused with the count.
 */
function b35(check) {
  const env = f.mkHome();
  try {
    const got = probeLoad(env, { candidates: ['a'] });
    const reading = `rc=${got.rc} · ${got.msg.slice(0, 44)}…`;
    const ok = got.rc === 2 && got.msg.includes('至少 2 个');
    return check.finish(ok ? reading : `${reading} (expected rc=2 and the ≥2 candidates wording)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B36 一条坏判据不拖死整目录的**可读性**：仍是 fail-closed（整目录不生效、rc=2），
 * 但坏件要一次报全、且不许把合法件算进坏件清单。
 * One bad file still voids the directory, but every bad file is named at once and the
 * valid file is provably not blamed.
 */
function b36(check) {
  const env = f.mkHome();
  try {
    const dir = env.S1A_CRITERIA_DIR;
    fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify({
      criterion_id: 'lock.good', criterion_version: '1', primitive: 'noul',
      question: '良品', match: ['良品'], threshold_ref: f.REF,
    }));
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(spec({ criterion_id: 'lock.old' })));
    fs.writeFileSync(path.join(dir, 'one.json'), JSON.stringify(spec({ criterion_id: 'lock.one', candidates: ['a'] })));
    let msg = 'no throw';
    try {
      criteriaLoader.loadCriteria(env);
    } catch (err) {
      msg = err.message;
    }
    const saved = [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR];
    process.env.S1A_HOME = env.S1A_HOME;
    process.env.S1A_CRITERIA_DIR = env.S1A_CRITERIA_DIR;
    let rc;
    try {
      const id = f.task(env);
      rc = f.muted(() => runGate(['run', '--task', id, '--input', '良品']));
    } finally {
      [process.env.S1A_HOME, process.env.S1A_CRITERIA_DIR] = saved;
    }
    const reading = `rc=${rc} · ${msg.slice(0, 52)}…`;
    // 两个坏件都要点名，合法件不许进清单 / both bad files named, the good one left alone.
    const ok = rc === 2 && msg.includes('2 件不合格') && msg.includes('old.json')
      && msg.includes('one.json') && !msg.includes('good.json');
    return check.finish(ok ? reading : `${reading} (expected rc=2, both bad files named, good.json clean)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [
  { id: 'B32', run: b32 }, { id: 'B34', run: b34 }, { id: 'B35', run: b35 }, { id: 'B36', run: b36 },
];
