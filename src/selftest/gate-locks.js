'use strict';

/**
 * B 组的端到端锁 B23–B26：一次真门控跑完，落库读数是判据。
 * B23 stub 落键按候选 · B24 判定件回外键 ⇒ 转人 · B25 score 派发前拦（数组 / 对象同判词）·
 * B26 score 判据下判定件压根不该被调用。
 * The B-group end-to-end locks run the real gate once and read the ledger: the stub keys
 * by candidates, a stray key blocks the task, a score primitive is refused before the
 * decider is dispatched, and that dispatch provably never happens.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const f = require('./fixtures');
const { probe } = require('../gate/request');
const { runGate } = require('../cli/gate');

/** 写一个假判定件：回固定 dist；给了 marker 就先记一次调用 / a fake decider */
function fakeDecider(file, dist, marker) {
  const call = marker ? `require('fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n');` : '';
  fs.writeFileSync(file, `let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  ${call}
  process.stdout.write(JSON.stringify(${JSON.stringify({ model: 'fake', dist })}));
});
`);
  return `node ${file}`;
}

/** 一次门控跑完后的账本三读：status · judgment 条数 · 事件 reason 集 */
function ledgerOf(env, id) {
  return f.readDb(env, (db) => ({
    status: db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status,
    judged: db.prepare('SELECT count(*) AS n FROM judgments WHERE task_id = ?').get(id).n,
    reasons: db.prepare('SELECT reason FROM task_event WHERE task_id = ? AND reason IS NOT NULL')
      .all(id).map((r) => r.reason),
  }));
}

/**
 * B23 stub 落键按候选：判据 choice(candidates=["甲","乙"]) + provider=stub ⇒ 落库
 * `probability.choice` 的键集就是候选、和为 1，且不含 `yes` / `no`（今天实测是 yes/no）。
 * The stub must key its distribution by the criterion's candidates, never by yes/no.
 */
function b23(check) {
  const env = f.mkHome();
  try {
    f.criterion(env, { id: 'lock.stub', primitive: 'choice', match: ['报销'], candidates: ['甲', '乙'] });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    const id = f.task(env);
    const run = f.gate(env, id, '报销该谁批');
    const row = f.lastJudgment(env, id);
    const block = row ? JSON.parse(row.probability).choice || {} : {};
    const keys = Object.keys(block);
    const sum = Object.values(block).reduce((acc, v) => acc + v, 0);
    const want = ['甲', '乙'].slice().sort().join(',');
    const reading = `rc=${run.code} · keys=${keys.join(',')} · sum=${sum.toFixed(2)}`;
    const ok = run.code === 0 && keys.slice().sort().join(',') === want
      && Math.abs(sum - 1) < 1e-9 && !keys.includes('yes') && !keys.includes('no');
    return check.finish(ok ? reading : `${reading} (expected keys=甲,乙 sum=1 without yes/no)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B24 判定件回外键 `{choice:{zzz:0.99}}`、判据 candidates=[总经理,董事长] ⇒ rc=2 转人、
 * 该任务 0 条 judgment——今天实测会 `top1=0.9900 band=9 verdict=pass` 落账。
 * A stray key must fail closed and block the task, never land as a band-9 pass.
 */
function b24(check) {
  const env = f.mkHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-gate-lock-'));
  try {
    const cmd = fakeDecider(path.join(dir, 'foreign.js'), { choice: { zzz: 0.99 } });
    f.criterion(env, {
      id: 'lock.foreign', primitive: 'choice', match: ['报销'], candidates: ['总经理', '董事长'],
    });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    const id = f.task(env);
    env.S1A_GATE_PROVIDER = 'self';
    env.S1A_DECIDER_CMD = cmd;
    const run = f.gate(env, id, '报销该谁批');
    const ledger = ledgerOf(env, id);
    const said = run.lines.filter((l) => l.includes('dist ') || l.includes('chain:')).join(' · ');
    const reading = `rc=${run.code} · status=${ledger.status} · judged=${ledger.judged} · ${said}`;
    const ok = run.code === 2 && ledger.status === 'blocked' && ledger.judged === 0
      && !run.lines.some((l) => l.includes('verdict=pass'));
    return check.finish(ok ? reading : `${reading} (expected rc=2 blocked, no judgment, no pass)`, ok);
  } finally {
    f.rmHome(env);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * B25 score 派发前拦：判据 primitive=score 时，判定件回数组 `[3,2,1]`（候选 2）还是对象
 * `{score:{…}}`，都必须收敛到同一判词与同一事件 reason，且日志里不出现形状错误。
 * Both score reply shapes converge on the same wording and reason; no shape error is shown.
 */
function b25(check) {
  const env = f.mkHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-gate-lock-'));
  const runs = [];
  try {
    f.criterion(env, { id: 'lock.score', primitive: 'score', match: ['最急'], candidates: ['a', 'b'] });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    for (const [name, dist] of [['数组', [3, 2, 1]], ['对象', { score: { a: 1, b: 2 } }]]) {
      const cmd = fakeDecider(path.join(dir, `${name}.js`), dist);
      const id = f.task(env);
      env.S1A_GATE_PROVIDER = 'self';
      env.S1A_DECIDER_CMD = cmd;
      const run = f.gate(env, id, '这三件哪个最急');
      runs.push({ name, run, ledger: ledgerOf(env, id) });
    }
    const reading = runs.map((r) => `${r.name}: rc=${r.run.code} ${r.ledger.status}/${r.ledger.reasons.join('|')}`).join(' · ');
    const ok = runs.every((r) => r.run.code === 2
      && r.ledger.status === 'blocked'
      && r.ledger.judged === 0
      && r.ledger.reasons.includes('primitive-unsupported')
      && r.run.lines.some((l) => l.includes('score 原语无十档读表口径'))
      && !r.run.lines.some((l) => l.includes('dist length mismatch')));
    return check.finish(ok ? reading : `${reading} (expected both shapes → score reason, no shape error)`, ok);
  } finally {
    f.rmHome(env);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * B26 score 判据不调判定件：假判定件被调时会往 `$S1A_HOME/executor.log` 追加一行；
 * 该文件不存在即证明派发前就拦下了。
 * The fake decider appends to executor.log when called; the file staying absent proves the
 * refusal happens before dispatch.
 */
function b26(check) {
  const env = f.mkHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-gate-lock-'));
  try {
    const marker = path.join(env.S1A_HOME, 'executor.log');
    const cmd = fakeDecider(path.join(dir, 'score.js'), [3, 2, 1], marker);
    f.criterion(env, { id: 'lock.score', primitive: 'score', match: ['最急'], candidates: ['a', 'b'] });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    const id = f.task(env);
    env.S1A_GATE_PROVIDER = 'self';
    env.S1A_DECIDER_CMD = cmd;
    const run = f.gate(env, id, '这三件哪个最急');
    const called = fs.existsSync(marker);
    const reading = `rc=${run.code} · decider called=${called}`;
    const ok = run.code === 2 && called === false;
    return check.finish(ok ? reading : `${reading} (expected rc=2 and the decider never called)`, ok);
  } finally {
    f.rmHome(env);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * B29 合成判据不许被打死：「choice 必须声明 candidates」这条口径只拦**装载进来的**判据，
 * `gate probe` 与压缩位是进程内构造的——探针两态都要出读数，开了压缩开关的门控要 rc=0。
 * The candidates rule only guards loaded criteria: the in-process probe and the compression
 * path must still run, otherwise the guard has eaten the diagnostics.
 */
function b29(check) {
  const env = f.mkHome();
  try {
    const plain = probe(env);
    const asChoice = probe({ ...env, S1A_STUB_DIST: '{"choice":{"yes":0.6,"no":0.4}}' });
    f.criterion(env, {});
    f.state(env, {});
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, ['gate.compress']);
    const id = f.task(env);
    const run = f.gate(env, id, '问题39该谁批', { history: [{ kind: 'message', text: '问题39该谁批' }] });
    const compressed = run.lines.some((l) => l.startsWith('compression:'));
    const reading = `probe=${plain[0]} · probe(choice)=${asChoice[0]} · compress rc=${run.code} line=${compressed}`;
    const ok = plain[0].startsWith('provider=') && asChoice[0].startsWith('provider=')
      && run.code === 0 && compressed;
    return check.finish(ok ? reading : `${reading} (expected probe and compression untouched)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B30 显式声明的 choice 正例：`S1A_STUB_DIST` 给的分布落在候选键上 ⇒ rc=0 且 top1 就是它。
 * 防「必须声明 candidates」这条口径矫枉过正，把正常判据也拦下。
 * A well-formed choice criterion with explicit candidates still passes, top1 unchanged.
 */
function b30(check) {
  const env = f.mkHome();
  try {
    f.criterion(env, { id: 'lock.ok', primitive: 'choice', match: ['报销'], candidates: ['a', 'b'] });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    env.S1A_STUB_DIST = '{"choice":{"a":0.6,"b":0.4}}';
    const id = f.task(env);
    const run = f.gate(env, id, '报销该谁批');
    const row = f.lastJudgment(env, id);
    const block = row ? JSON.parse(row.probability).choice || {} : {};
    const top1Line = run.lines.find((l) => l.startsWith('top1=')) || '';
    const reading = `rc=${run.code} · ${top1Line} · keys=${Object.keys(block).join(',')}`;
    const ok = run.code === 0 && top1Line.startsWith('top1=0.6000')
      && Object.keys(block).sort().join(',') === ['a', 'b'].sort().join(',');
    return check.finish(ok ? reading : `${reading} (expected rc=0 top1=0.6000 keys=a,b)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B31 stub 出口同样过唯一校验器：`S1A_STUB_DIST` 给一份和 0.85 的分布（旧路径直接落账、
 * verdict=pass）现在必须 rc=2 且不落 judgment——桩不是校验的旁路。
 * The stub is not a bypass: a hand-fed dist with a bad sum must fail closed, not land.
 */
function b31(check) {
  const env = f.mkHome();
  try {
    f.criterion(env, { id: 'lock.stub', primitive: 'choice', match: ['报销'], candidates: ['甲', '乙'] });
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, []);
    env.S1A_STUB_DIST = '{"choice":{"甲":0.75,"乙":0.1}}';
    const id = f.task(env);
    const run = f.gate(env, id, '报销该谁批');
    const ledger = ledgerOf(env, id);
    const said = run.lines.find((l) => l.includes('dist sum out of')) || '';
    const reading = `rc=${run.code} · status=${ledger.status} · judged=${ledger.judged} · ${said}`;
    const ok = run.code === 2 && ledger.judged === 0 && said.includes('dist sum out of 1±0.02')
      && !run.lines.some((l) => l.includes('verdict=pass'));
    return check.finish(ok ? reading : `${reading} (expected rc=2, no judgment, no pass)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * B37 探针的连带收紧：`probe` 的合成判据候选固定 `yes` / `no`，`S1A_STUB_DIST` 用别的键
 * 会撞「键集不符」（rc=2），用 `yes`/`no` 才 rc=0——两支都锁，别只锁绿灯那半边。
 * The probe's synthetic candidates are fixed at yes/no: another key set fails closed.
 */
function b37(check) {
  const env = f.mkHome();
  const saved = process.env.S1A_STUB_DIST;
  try {
    process.env.S1A_STUB_DIST = '{"choice":{"a":0.6,"b":0.4}}';
    const wrong = f.muted(() => runGate(['probe']));
    process.env.S1A_STUB_DIST = '{"choice":{"yes":0.6,"no":0.4}}';
    const right = f.muted(() => runGate(['probe']));
    const reading = `a/b 键 ⇒ rc=${wrong} · yes/no 键 ⇒ rc=${right}`;
    const ok = wrong === 2 && right === 0;
    return check.finish(ok ? reading : `${reading} (expected a/b rejected, yes/no accepted)`, ok);
  } finally {
    if (saved === undefined) delete process.env.S1A_STUB_DIST;
    else process.env.S1A_STUB_DIST = saved;
    f.rmHome(env);
  }
}

module.exports = [
  { id: 'B23', run: b23 }, { id: 'B24', run: b24 }, { id: 'B25', run: b25 }, { id: 'B26', run: b26 },
  { id: 'B29', run: b29 }, { id: 'B30', run: b30 }, { id: 'B31', run: b31 }, { id: 'B37', run: b37 },
];
