'use strict';

/**
 * A 组 · M1 骨架行为锁 A1–A14（见 `AGENTS.md` §2 目录职责子节 `src/selftest/` 行）；Group A: the M1 skeleton behaviour locks.
 * 每 case 自建临时库，返回 `{ state, reading }` 或直接返回 not-measured 原因串。
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const f = require('./fixtures');
const { runTrigger } = require('../cli/trigger');
const { TRIGGERS } = require('../trigger-list');
const { doctor } = require('../doctor');
const { transition } = require('../task-writer');
const timeLocks = require('./time-locks');
const terminalLocks = require('./terminal-locks');
const auditLocks = require('./audit-locks'); // A16 · A17 · A18 留痕 ts 不可回填 / audit ts not caller-writable
const INPUT = '问题39该谁批';
/** 一套可派发的基础夹具：判据 + derived 态 + 阈值表 + 开关；`noState` / 无阈值留给冷启动
 *  A dispatchable base fixture; noState or a null bands leaves the cold-start shape */
function rigged(bands, on, extra = {}) {
  const env = f.mkHome();
  f.criterion(env, extra.criterion || {});
  if (!extra.noState) f.state(env, {});
  if (bands) f.threshold(env, f.REF, f.bandTable(bands, extra.fill || 'local'), extra);
  f.flags(env, on);
  return env;
}

/** 取一行 / pick one output line by prefix */
function pick(lines, prefix) {
  return lines.find((l) => l.startsWith(prefix)) || '';
}

/** A1 cron 触发 → 建任务 → 派执行档 → 结果落库 → 事件留痕 */
function a1(check) {
  const env = f.mkHome();
  try {
    fs.writeFileSync(path.join(env.S1A_HOME, 'triggers.json'), JSON.stringify({
      tenant_id: f.TENANT, triggers: [{ id: 'c1', type: 'cron', spec: '0 9 * * *' }],
    }));
    const saved = process.env.S1A_HOME;
    process.env.S1A_HOME = env.S1A_HOME;
    let rc;
    try {
      rc = f.muted(() => runTrigger(['tick', '--at', '2026-05-05T09:00:00Z']));
    } finally {
      process.env.S1A_HOME = saved;
    }
    f.criterion(env, {});
    f.state(env, {});
    f.threshold(env, f.REF, f.bandTable({}, 'local'));
    f.flags(env, ['gate.self_answer']);
    const rows = f.readDb(env, (db) => db.prepare('SELECT id FROM tasks').all());
    const run = f.gate(env, rows[0].id, INPUT);
    const result = f.readDb(env, (db) => db.prepare('SELECT result FROM tasks WHERE id = ?').get(rows[0].id).result);
    const events = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM task_event').get().n);
    const reading = `tasks=${rows.length} · events=${events} · executor=${f.executorLines(env)} · rc=${run.code}`;
    const ok = rc === 0 && rows.length === 1 && Boolean(result) && events >= 1 && f.executorLines(env) === 1;
    return check.finish(ok ? reading : `${reading} (expected tasks=1 result set events>=1 executor=1)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A2 自答 ⇒ 不调执行档 */
function a2(check) {
  const env = rigged({ band_9: 'self_answer' }, ['gate.self_answer']);
  try {
    const id = f.task(env);
    const run = f.gate(env, id, INPUT);
    const before = f.executorLines(env);
    const action = f.lastJudgment(env, id).action;
    const reading = `${pick(run.lines, 'top1=')} · action=${action} · executor=${before}`;
    const ok = run.code === 0 && before === 0 && action === 'self_answer';
    return check.finish(ok ? reading : `${reading} (expected self_answer and executor=0)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A3 冷启动：无阈值表且 provisional ⇒ 不可 replay 故不可自动通过，fail-closed 转 ask/abstain（D6① 重基线 2026-12-16 所有者授权） */
function a3(check) {
  const env = rigged(null, ['gate.self_answer'], { noState: true });
  try {
    const id = f.task(env);
    const run = f.gate(env, id, INPUT);
    const j = f.lastJudgment(env, id);
    const hasError = run.lines.some((l) => /error/i.test(l));
    const uncal = run.lines.some((l) => l.includes('uncalibrated'));
    const reading = `action=${j.action} verdict=${j.verdict} state=${j.threshold_state} · rc=${run.code} · uncalibrated=${uncal}`;
    const ok = run.code === 0 && j.action === 'ask' && j.verdict === 'abstain' && j.threshold_state === 'provisional' && !hasError;
    return check.finish(ok ? reading : `${reading} (expected ask/abstain/provisional, no error)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * A4 doctor 审计链校验：十一表 + 44 trigger 全 ok。对齐 `trigger-list.js` 的 TRIGGERS 具名清单做集合相等（缺闸 / 多闸都 FAIL），
 * 不只数个数；定义体结构由 doctor 的 triggerShapeProblems 逐闸核，rc=0 即未降级。
 */
function a4(check) {
  const env = f.mkHome();
  try {
    f.task(env);
    const rc = f.muted(() => doctor({ env }));
    const actual = f.readDb(env, (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name));
    const actualSet = new Set(actual);
    const missing = TRIGGERS.filter((n) => !actualSet.has(n));
    const extra = actual.filter((n) => !TRIGGERS.includes(n));
    const ok = rc === 0 && missing.length === 0 && extra.length === 0;
    const reading = `rc=${rc} · triggers=${actual.length} · expect=${TRIGGERS.length} · missing=${missing.length} · extra=${extra.length}`;
    return check.finish(ok ? reading : `${reading} (named set: 缺 ${missing.join(',')} 多 ${extra.join(',')})`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A5 幂等锁：同 idempotency_key 投两次 */
function a5(check) {
  const env = f.mkHome();
  try {
    const first = f.taskOnce(env, 'same-key');
    const again = f.taskOnce(env, 'same-key');
    const count = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
    const reading = `tasks=${count} · second inserted=${again.inserted}`;
    const ok = count === 1 && again.inserted === false && again.id === first.id;
    return check.finish(ok ? reading : `${reading} (expected 1 task, second insert skipped)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A6 状态机：裸 UPDATE 被拒；transition 留事件 */
function a6(check) {
  const env = f.mkHome();
  try {
    const id = f.task(env);
    let code = null;
    try {
      f.readDb(env, (db) => db.exec(`UPDATE tasks SET status = 'done' WHERE id = '${id}'`));
    } catch (err) {
      code = err.code || err.message;
    }
    transition(id, 'running', { env });
    const events = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM task_event WHERE task_id = ? AND to_status = ?').get(id, 'running').n);
    const status = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status);
    const reading = `raw=${code} · transition events=${events} · status=${status}`;
    const ok = code === 'SQLITE_CONSTRAINT_TRIGGER' && events === 1 && status === 'running';
    return check.finish(ok ? reading : `${reading} (expected SQLITE_CONSTRAINT_TRIGGER, 1 event)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A7 canary 隔离：别家标记 ⇒ canary leak · rc=2 */
function a7(check) {
  const env = rigged({}, ['gate.self_answer']);
  try {
    env.NODE_ENV = 'test';
    env.S1A_CANARY_FAKE = 'deadbeef';
    const id = f.task(env);
    const run = f.gate(env, id, INPUT, { session: 's-a' });
    const leak = pick(run.lines, 'canary leak:');
    const reading = `${leak || 'no leak line'} · rc=${run.code}`;
    const ok = run.code === 2 && leak === 'canary leak: deadbeef';
    return check.finish(ok ? reading : `${reading} (expected canary leak: deadbeef rc=2)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A8 第三方档接线：需 moark Key，本仓无授权环境 */
function a8() {
  return '需 moark Key（本仓无授权环境）';
}

/** A9 出域脱敏：上行只含占位符，映射落库，原文不出现在上行 */
function a9(check) {
  const env = rigged({}, ['gate.self_answer', 'gate.egress'], { fill: 'escalate' });
  try {
    const phone = '13812345678';
    const id = f.task(env);
    const run = f.gate(env, id, `问题39 手机号${phone} 请处理`);
    const sent = pick(run.lines, 'egress_text:');
    const maps = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM sanitize_map').get().n);
    const reading = `${sent.includes('<PHONE_1>') ? '<PHONE_1>' : 'no placeholder'} · sanitize_map=${maps} · raw_leaked=${sent.includes(phone)}`;
    const ok = run.code === 0 && sent.includes('<PHONE_1>') && maps === 1 && !sent.includes(phone);
    return check.finish(ok ? reading : `${reading} (expected <PHONE_1>, map +1, no raw phone)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A10 直通频控：per_minute=3 连打 5 ⇒ 执行 3 · 拦 2 · rate-limited 事件 ≥1 */
function a10(check) {
  const env = rigged({}, ['gate.self_answer']);
  try {
    f.threshold(env, 'sys.ratelimit.v1', { per_minute: 3 });
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(f.task(env));
    const runs = ids.map((id) => f.gate(env, id, INPUT));
    const limited = runs.filter((r) => r.lines.includes('route: rate-limited')).length;
    const events = f.readDb(env, (db) => db.prepare("SELECT count(*) AS n FROM task_event WHERE reason = 'rate-limited'").get().n);
    const reading = `executor=${f.executorLines(env)} · blocked=${limited} · rate-limited events=${events}`;
    const ok = f.executorLines(env) === 3 && limited === 2 && events >= 1;
    return check.finish(ok ? reading : `${reading} (expected executor=3 blocked=2 events>=1)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A11 feature flag 默认态：无 flags.json ⇒ 判定照记，路由降 local */
function a11(check) {
  const env = rigged({ band_9: 'self_answer' }, []);
  try {
    fs.rmSync(path.join(env.S1A_HOME, 'flags.json'));
    const id = f.task(env);
    const run = f.gate(env, id, INPUT);
    const action = f.lastJudgment(env, id).action;
    const reading = `${pick(run.lines, 'action=')} · ${pick(run.lines, 'route:')} · executor=${f.executorLines(env)}`;
    const ok = run.code === 0 && action === 'self_answer' && run.lines.includes('route: local') && f.executorLines(env) === 1;
    return check.finish(ok ? reading : `${reading} (expected self_answer recorded, route local, executor=1)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * A12 五字段 cron 按 UTC 求值：`0 9 * * *` 只在 09:00Z 触发，01:00Z 不触发。
 * A five-field cron is evaluated in UTC, so the same expression fires at 09:00Z only.
 */
function a12(check) {
  const env = f.mkHome();
  try {
    fs.writeFileSync(path.join(env.S1A_HOME, 'triggers.json'), JSON.stringify({
      tenant_id: f.TENANT, triggers: [{ id: 'c9', type: 'cron', spec: '0 9 * * *' }],
    }));
    const saved = process.env.S1A_HOME;
    process.env.S1A_HOME = env.S1A_HOME;
    const count = () => f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
    let early;
    let onTime;
    try {
      f.muted(() => runTrigger(['tick', '--at', '2026-05-05T01:00:00Z']));
      early = count();
      f.muted(() => runTrigger(['tick', '--at', '2026-05-05T09:00:00Z']));
      onTime = count();
    } finally {
      process.env.S1A_HOME = saved;
    }
    const reading = `01:00Z⇒tasks=${early} · 09:00Z⇒tasks=${onTime}`;
    const ok = early === 0 && onTime === 1;
    return check.finish(ok ? reading : `${reading} (expected 0 tasks at 01:00Z, 1 at 09:00Z)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/** A14 写出口闸：REPLACE 覆盖 / 无事件诞生 / 裸连接伪造事件三者皆拒，正常建任务仍绿。
 * The writer gates: REPLACE, an event-less birth and a forged event all fail; create still lands. */
function a14(check) {
  const env = f.mkHome();
  const cols = `(id, tenant_id, idempotency_key, status, domain, owner, hops, acceptance_when,
     payload_digest, trigger_id, created_at, updated_at)`;
  const vals = (id, key, status) => `VALUES ('${id}', '${f.TENANT}', '${key}', '${status}',
     'selftest', 'u-staff', 0, 'manual', 'd', 't', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
  const tryExec = (fn) => { try { fn(); return 'no throw'; } catch (err) { return err.message; } };
  try {
    const id = f.task(env);
    const replace = tryExec(() => f.readDb(env, (db) => db.exec(`REPLACE INTO tasks ${cols} ${vals(id, 'k-a14', 'done')}`)));
    const ghost = tryExec(() => f.readDb(env, (db) => db.exec(`INSERT INTO tasks ${cols} ${vals('a14-ghost', 'k-ghost', 'done')}`)));
    const forged = tryExec(() => {
      const raw = new Database(path.join(env.S1A_HOME, 's1a.db'));
      try {
        raw.exec(`INSERT INTO task_event (id, task_id, from_status, to_status, actor, reason, ts)
          VALUES ('a14-forged', '${id}', 'pending', 'cancelled', 'u-attacker', 'forged', '2027-01-01T00:00:00.000Z')`);
      } finally { raw.close(); }
    });
    const status = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status);
    const reading = `replace=${replace.slice(0, 24)} · ghost=${ghost.slice(0, 24)} · forged=${forged.slice(0, 24)} · status=${status}`;
    const ok = replace.includes('not overwritable') && ghost.includes('creation task_event')
      && forged.includes('s1a_writer_permit') && status === 'pending';
    return check.finish(ok ? reading : `${reading} (expected all three rejected, status pending)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [
  { id: 'A1', run: a1 }, { id: 'A2', run: a2 }, { id: 'A3', run: a3 }, { id: 'A4', run: a4 },
  { id: 'A5', run: a5 }, { id: 'A6', run: a6 }, { id: 'A7', run: a7 }, { id: 'A8', run: a8 },
  { id: 'A9', run: a9 }, { id: 'A10', run: a10 }, { id: 'A11', run: a11 }, { id: 'A12', run: a12 },
  { id: 'A14', run: a14 },
  ...timeLocks,
  ...terminalLocks,
  ...auditLocks,
];
