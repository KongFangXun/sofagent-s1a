'use strict';

/**
 * B 组 · M2 全模块行为锁 B1–B14（见 `AGENTS.md` §2 目录职责子节 `src/selftest/` 行）。
 * Group B: the fourteen M2 full-module behaviour locks.
 * 三条 not-measured 为固定集（B7 / B10 / B14），不许自行增减。
 * Three not-measured locks are a fixed set (B7 / B10 / B14).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const f = require('./fixtures');
const loader = require('../gate/loader');
const { split } = require('../gate/split');
const report = require('../replay/report');
const bundle = require('../export/bundle');
const restore = require('../export/restore');
const instance = require('../gate/instance');
const { openDb, migrate } = require('../migrate');
const distLocks = require('./dist-locks');

const INPUT = '问题39该谁批';

/** 一套可派发的基础夹具：判据 + derived 态 + 阈值表 + 开关 / a dispatchable base fixture */
function rigged(bands, on, extra = {}) {
  const env = f.mkHome();
  f.criterion(env, extra.criterion || {});
  f.state(env, {});
  if (bands) f.threshold(env, f.REF, f.bandTable(bands, extra.fill || 'local'));
  f.flags(env, on);
  return env;
}

/** 取一行 / pick one output line by prefix */
function pick(lines, prefix) {
  return lines.find((l) => l.startsWith(prefix)) || '';
}

/** 历史夹具：三类单元各一 / a history with one unit of each of three kinds */
const history = () => [
  { kind: 'message', text: '帮我报销差旅' }, { kind: 'tool_result', text: '报销单已生成' },
  { kind: 'heartbeat', text: 'ping' },
];

/** 空机库：新建 home + 迁移 / a fresh empty db on a new home */
function freshDb() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-empty-'));
  const env = { S1A_HOME: home };
  const db = openDb(env);
  f.muted(() => migrate({ db, env }));
  return { db, env, home };
}

/** B1 三段带三条路：self_answer / local / escalate 各命中一次 */
function b1(check) {
  const env = rigged({ band_9: 'self_answer', band_8: 'escalate', band_5: 'local' }, ['gate.self_answer', 'gate.egress']);
  try {
    const seen = [];
    for (const [p, expected] of [[0.95, 'self_answer'], [0.85, 'escalate'], [0.55, 'local']]) {
      env.S1A_STUB_DIST = JSON.stringify({ noul: p });
      const id = f.task(env);
      const run = f.gate(env, id, INPUT);
      seen.push({ action: f.lastJudgment(env, id).action, route: pick(run.lines, 'route:'), code: run.code, expected });
    }
    const reading = seen.map((s) => `${s.action}→${s.route.replace('route: ', '')}`).join(' · ');
    const ok = seen.every((s) => s.code === 0 && s.action === s.expected);
    return check.finish(ok ? reading : `${reading} (expected self_answer/escalate/local)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B2 压缩四态可复现：同 history 跑两次，行与 digest 全同 */
function b2(check) {
  const env = rigged({}, ['gate.self_answer', 'gate.compress']);
  try {
    const id = f.task(env);
    const first = f.gate(env, id, INPUT, { history: history() });
    const second = f.gate(env, id, INPUT, { history: history() });
    const digest = f.readDb(env, (db) => db.prepare('SELECT compression_digest FROM tasks WHERE id = ?').get(id).compression_digest);
    const comp = (run) => run.lines.filter((l) => /^(compression:|unit )/.test(l));
    const sameLines = JSON.stringify(comp(first)) === JSON.stringify(comp(second));
    const state = pick(first.lines, 'compression:').split(' ')[2].replace('state=', '');
    const reading = `state=${state} · lines identical=${sameLines} · digest=${digest ? digest.slice(0, 12) : 'null'}`;
    const ok = first.code === 0 && second.code === 0 && sameLines && Boolean(digest);
    return check.finish(ok ? reading : `${reading} (expected identical compression lines and digest)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B3 后置三门：rel 不过 ⇒ 重试 1 次 ⇒ 仍不过 ⇒ 升档；compliance 不过 ⇒ 降级转人 */
function b3(check) {
  const env = rigged({}, ['gate.self_answer', 'gate.postgate']);
  try {
    env.NODE_ENV = 'test'; env.S1A_STUB_MAP = JSON.stringify({ 'post.rel': { noul: 0.1 } }); // 开桩映射测试缝 / open the gated seam
    const first = f.task(env);
    const run1 = f.gate(env, first, INPUT);
    const execAfterRetry = f.executorLines(env);
    env.S1A_STUB_MAP = JSON.stringify({ 'post.rel': { noul: 0.9 }, 'post.compliance': { noul: 0.1 } });
    const second = f.task(env);
    const run2 = f.gate(env, second, INPUT);
    const status = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(second).status);
    const retry = pick(run1.lines, 'postgate:');
    const degrade = pick(run2.lines, 'postgate:');
    const reading = `retry(executor=${execAfterRetry}) → ${retry} → ${degrade}(${status})`;
    const ok = run1.code === 0 && execAfterRetry === 2 && retry === 'postgate: retry=1 → escalate'
      && run2.code === 0 && degrade === 'postgate: degrade→awaiting_human' && status === 'awaiting_human';
    return check.finish(ok ? reading : `${reading} (expected retry then escalate, then degrade)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B4 不可逆动作：非审批人 ⇒ veto(irreversible) ⇒ rc=2、转人、出 veto 事件、不落判定（契约变更） */
function b4(check) {
  const env = rigged({}, ['gate.self_answer', 'gate.pregate']);
  try {
    f.action(env, 'order.ship', { reversible: false, approvers: ['u-boss'] });
    const id = f.task(env);
    const run = f.gate(env, id, INPUT, { action: 'order.ship', actor: 'u-staff' });
    const seen = f.vetoCounts(env, id);
    const reading = `${pick(run.lines, 'pregate:')} · rc=${run.code} · handover=${seen.handover} · veto=${seen.veto} · judgments=${seen.judged} · executor=${f.executorLines(env)}`;
    const ok = run.code === 2 && pick(run.lines, 'pregate:') === 'pregate: veto(irreversible)' && seen.handover === 1 && seen.veto === 1 && seen.judged === 0 && f.executorLines(env) === 0;
    return check.finish(ok ? reading : `${reading} (expected veto rc=2, 1 handover + 1 veto, 0 judgments)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B5 出域拦截（网络层断言）：egress 关 ⇒ escalate 不出域、降 local、无映射 */
function b5(check) {
  const env = rigged({}, ['gate.self_answer'], { fill: 'escalate' });
  try {
    const id = f.task(env);
    const run = f.gate(env, id, `问题39 手机号13812345678 请处理`);
    const maps = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM sanitize_map').get().n);
    const reading = `${pick(run.lines, 'egress:')} · ${pick(run.lines, 'route:')} · sanitize_map=${maps}`;
    const ok = run.code === 0 && pick(run.lines, 'egress:') === 'egress: skipped(flag off)'
      && run.lines.includes('route: local') && maps === 0;
    return check.finish(ok ? reading : `${reading} (expected egress skipped, route local, 0 maps)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B6 影子模式可开：self_answer 关 ⇒ 判定照记、路由降 local、执行档 +1 */
function b6(check) {
  const env = rigged({ band_9: 'self_answer' }, []);
  try {
    const id = f.task(env);
    const run = f.gate(env, id, INPUT);
    const action = f.lastJudgment(env, id).action;
    const reading = `judgment=${action} · ${pick(run.lines, 'route:')} · executor=${f.executorLines(env)}`;
    const ok = run.code === 0 && action === 'self_answer' && run.lines.includes('route: local') && f.executorLines(env) === 1;
    return check.finish(ok ? reading : `${reading} (expected self_answer recorded, route local, executor=1)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B7 二跳拦截：二跳拦截率的语义判据口径未立 */
function b7() {
  return '二跳语义判据口径未立（需「指令是谁想的」语义判定）';
}

/** B8 脱敏 fail-closed：校验位坏的身份证 ⇒ 拦上行、降 local、原文不出现在任何行 */
function b8(check) {
  const env = rigged({}, ['gate.self_answer', 'gate.egress'], { fill: 'escalate' });
  try {
    const bad = '110101199001011234';
    const id = f.task(env);
    const run = f.gate(env, id, `问题39 身份证${bad} 请处理`);
    const leaked = run.lines.some((l) => l.includes(bad));
    const reading = `${pick(run.lines, 'egress:')} · judgment=${f.lastJudgment(env, id).action} · raw_in_lines=${leaked}`;
    const ok = run.code === 0 && pick(run.lines, 'egress:') === 'egress: blocked→local'
      && f.lastJudgment(env, id).action === 'escalate' && !leaked;
    return check.finish(ok ? reading : `${reading} (expected blocked→local route, judgment escalate, no raw id)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B9 判据不热加载：快照内改文件不生效；重新 open() 才生效 */
function b9(check) {
  const env = rigged({}, ['gate.self_answer'], { criterion: { match: ['alpha'], file: 'a' } });
  try {
    const who = { tenant: f.TENANT, user: 'u-staff' };
    const hit = (snap, word) => {
      const found = split(word, loader.effective(snap, who));
      return found ? found.match.join(',') : 'none';
    };
    let snap = loader.open(env);
    const before = `${hit(snap, 'alpha')}/${hit(snap, 'beta')}`;
    const spec = JSON.parse(fs.readFileSync(path.join(env.S1A_CRITERIA_DIR, 'a.json'), 'utf8'));
    fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'a.json'), JSON.stringify({ ...spec, match: ['beta'] }));
    const stale = `${hit(snap, 'alpha')}/${hit(snap, 'beta')}`;
    snap = loader.open(env);
    const fresh = `${hit(snap, 'alpha')}/${hit(snap, 'beta')}`;
    const reading = `open: ${before} → after edit: ${stale} → reopen: ${fresh}`;
    const ok = before === 'alpha/none' && stale === 'alpha/none' && fresh === 'none/beta';
    return check.finish(ok ? reading : `${reading} (expected alpha→beta only after reopen)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B10 车间影子期四项 + 跨仓盲注：尺子住兄弟仓 sofagent-s1m */
function b10() {
  return '跨仓盲注（尺子住 sofagent-s1m 兄弟仓，本仓无载体）';
}

/** B11 replay --judgment：权重不变时一致 */
function b11(check) {
  const env = rigged({}, ['gate.self_answer']);
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    const lines = f.readDb(env, (db) => report.one(db, f.lastJudgment(env, id).id, env));
    const reading = `${pick(lines, 'recorded')} · ${pick(lines, 'replay:')}`;
    const ok = lines.includes('replay: consistent');
    return check.finish(ok ? reading : `${reading} (expected replay: consistent)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B12 export → 空机 import → replay 一致；篡改一件 ⇒ manifest mismatch */
function b12(check) {
  const env = rigged({}, ['gate.self_answer']);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-bundle-'));
  const target = freshDb();
  // 新口径：未配验签钥默认拒未签名包；本机自导自演用例显式带豁免，对账防篡改照旧断言。
  const waiver = { ...env, S1A_EXPORT_ALLOW_UNSIGNED: '1' };
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    const manifest = f.readDb(env, (db) => bundle.run({ db, env, outDir, tenant: null }));
    const applied = restore.run({ db: target.db, from: outDir, env: waiver });
    const rate = report.all(target.db, env).rate;
    const restoredRows = Object.values(applied.applied).reduce((sum, n) => sum + n, 0);
    fs.appendFileSync(path.join(outDir, 'judgments.jsonl'), '{"id":"tampered"}\n');
    let tamper = 'no throw';
    const again = freshDb();
    try {
      restore.run({ db: again.db, from: outDir, env: waiver });
    } catch (err) {
      tamper = err.message;
    } finally {
      again.db.close();
      fs.rmSync(again.home, { recursive: true, force: true });
    }
    const reading = `files=${manifest.files.length} · restored rows=${restoredRows} · rate=${rate.toFixed(2)} · tamper⇒${tamper}`;
    const ok = manifest.files.length === 7 && rate === 100 && tamper.includes('manifest mismatch');
    return check.finish(ok ? reading : `${reading} (expected 7 files, rate 100, tamper rejected)`, ok);
  } finally {
    target.db.close();
    fs.rmSync(target.home, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    f.rmHome(env);
  }
}

/** B13 单实例迁多实例：原任务全在，粘性按 (tenant,user) 稳定 */
function b13(check) {
  const env = rigged({}, ['gate.self_answer']);
  try {
    const id = f.task(env);
    f.gate(env, id, INPUT);
    f.readDb(env, (db) => {
      instance.add(db, { id: 'i1', capacity: 1 });
      instance.add(db, { id: 'i2', capacity: 1 });
    });
    const pickFor = (user) => [1, 2, 3].map(() => f.readDb(env, (db) => instance.pick(db, { tenant: f.TENANT, user })).instanceId);
    const a = pickFor('u1');
    const b = pickFor('u2');
    const sticky = (list) => list.length === 3 && new Set(list).size === 1;
    const kept = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
    const reading = `tasks kept=${kept} · u1→${a.join('')} · u2→${b.join('')}`;
    const ok = kept === 1 && sticky(a) && sticky(b) && a[0] !== b[0];
    return check.finish(ok ? reading : `${reading} (expected sticky per user, distinct across users)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** B14 车间断供降级：需时间推进 */
function b14() {
  return '车间断供需时间推进（无时钟注入面）';
}

module.exports = [
  { id: 'B1', run: b1 }, { id: 'B2', run: b2 }, { id: 'B3', run: b3 }, { id: 'B4', run: b4 },
  { id: 'B5', run: b5 }, { id: 'B6', run: b6 }, { id: 'B7', run: b7 }, { id: 'B8', run: b8 },
  { id: 'B9', run: b9 }, { id: 'B10', run: b10 }, { id: 'B11', run: b11 }, { id: 'B12', run: b12 },
  { id: 'B13', run: b13 }, { id: 'B14', run: b14 },
  // B15–B17 的实现在 `dist-locks.js`：单文件 300 行线 / B15–B17 live in dist-locks.js
  ...distLocks,
];
