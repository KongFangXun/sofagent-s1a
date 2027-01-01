'use strict';

/**
 * B 组的阈值生命周期锁 B41（经 `dist-locks.js` 的 spread 链登记进 B 组）。
 * The B-group threshold lifecycle lock B41, wired into group B through dist-locks.js.
 *
 * 锁义：`resolveAction` 读不到阈值表时不回落放行——derived 态表退役（或从未复核），
 * `provisional` / `suspended` / 未注册三态不可复算，同一路径 fail-closed 转人
 * （`ask` → `awaiting_human`），不派发、不按 `local` 放行。
 * Lock: resolveAction never falls back to a pass on a missing table. A derived table that
 * retired (or was never reviewed), and the provisional/suspended/unregistered non-replayable
 * states, all fail closed to ask, which routes to a human and dispatches nothing.
 */

const f = require('./fixtures');

// 与 `fixtures.criterion` 的默认 match（`问题39`）对得上，确保走判据路径而非直通
// Matches the default fixture criterion so the run takes the criteria path, not pass-through.
const INPUT = '问题39该谁批';

/** derived 态判据 + 开关，阈值表可选 / a derived criterion with flags, band table optional */
function rigged(bands, on, extra = {}) {
  const env = f.mkHome();
  f.criterion(env, extra.criterion || {});
  if (!extra.noState) f.state(env, { state: extra.state || 'derived' });
  if (bands) f.threshold(env, f.REF, f.bandTable(bands, extra.fill || 'local'), extra);
  f.flags(env, on);
  return env;
}

/**
 * B41 阈值退役 fail-closed：derived 无表 ⇒ ask/abstain + awaiting_human + 不派发；
 * provisional 无表 ⇒ 同样 ask/abstain；退役告警行照打。
 * B41 retired thresholds fail closed: derived without a table asks and waits for a human,
 * provisional without a table asks and abstains too, and the retired warning still prints.
 */
function b41(check) {
  // ① derived 但没有阈值表（退役或从未复核）
  const retired = rigged(null, ['gate.self_answer']);
  // ② provisional 且无表：不可复算，fail-closed 转 ask/abstain
  const boot = rigged(null, ['gate.self_answer'], { state: 'provisional' });
  try {
    const idR = f.task(retired);
    const runR = f.gate(retired, idR, INPUT);
    const jR = f.lastJudgment(retired, idR);
    const statusR = f.readDb(retired, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(idR).status);
    const warnR = runR.lines.find((l) => l.startsWith('warn: threshold retired')) || '(no warn line)';
    const routeR = runR.lines.find((l) => l.startsWith('route:')) || '(no route line)';

    const idB = f.task(boot);
    const runB = f.gate(boot, idB, INPUT);
    const jB = f.lastJudgment(boot, idB);

    const reading = `derived-no-table action=${jR.action} verdict=${jR.verdict} status=${statusR} · `
      + `provisional-no-table action=${jB.action} verdict=${jB.verdict}`;
    const ok = jR.action === 'ask' && jR.verdict === 'abstain' && statusR === 'awaiting_human'
      && routeR.startsWith('route: ask→awaiting_human')
      && warnR !== '(no warn line)'
      && runR.code === 0
      && jB.action === 'ask' && jB.verdict === 'abstain';
    return check.finish(ok ? reading : `${reading} (derived: ask/abstain/awaiting_human + warn; provisional: ask/abstain) · route=${routeR} warn=${warnR}`, ok);
  } finally {
    f.rmHome(retired);
    f.rmHome(boot);
  }
}

/**
 * B42 shadow 落账：`S1A_GATE_SHADOW=1` 把 ask 降成 local 真派发时，必须留一条
 * `shadow-override:ask→local` 事件；判定值不改（仍是 ask/abstain），执行了要能被对出来。
 * B42 shadow mode leaves a trace: when S1A_GATE_SHADOW=1 downgrades ask to a real local
 * dispatch, one `shadow-override:ask→local` event is written. The judgment keeps its
 * original value, so "judged ask, executed local" can be reconciled from the ledger.
 *
 * 此前 shadow 只打一行 stdout 就 dispatch，账本上零痕迹：判定说「转人了」，执行档却跑了，
 * 事后拿 judgments 对账会得出「从未执行」的错误结论。
 * Shadow used to print one line and dispatch with nothing in the ledger, so a later
 * reconciliation against judgments would wrongly conclude nothing was executed.
 */
function b42(check) {
  const env = f.mkHome();
  try {
    f.criterion(env, {});
    f.state(env, {});
    // band_9=ask：stub dist 的 top1 落高档，判定值是 ask
    f.threshold(env, f.REF, f.bandTable({ band_9: 'ask' }, 'local'));
    f.flags(env, ['gate.self_answer']);
    const id = f.task(env);
    // shadow 读的是传入的 env 对象（f.mkHome 的返回值），不是 process.env
    // Shadow is read from the env object runRequest receives, not from process.env.
    env.S1A_GATE_SHADOW = '1';
    const run = f.gate(env, id, INPUT);
    const j = f.lastJudgment(env, id);
    const shadowEvents = f.readDb(env, (db) => db.prepare("SELECT count(*) AS n FROM task_event WHERE task_id = ? AND reason LIKE 'shadow-override:%'").get(id).n);
    const status = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status);
    const route = run.lines.find((l) => l.startsWith('route:')) || '';
    const reading = `judged=${j && j.action}/${j && j.verdict} · shadow_events=${shadowEvents} · status=${status} · route=${route}`;
    const ok = j && j.action === 'ask' && j.verdict === 'abstain'
      && shadowEvents === 1 && route === 'route: shadow→local';
    return check.finish(ok ? reading : `${reading} (expected ask/abstain kept + 1 shadow-override event + shadow→local route)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [{ id: 'B41', run: b41 }, { id: 'B42', run: b42 }];
