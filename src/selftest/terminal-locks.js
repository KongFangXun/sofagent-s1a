'use strict';

/**
 * A 组的终态锁 A15（登记在 `groupA.js` 的 ids 里，实现单独一份以免单文件过 300 行）。
 * The A-group terminal-state lock A15, registered in groupA.js but implemented here so
 * neither file crosses 300 lines.
 *
 * 为什么要有这条锁：`transition()` 此前只拒「同值」，`done → pending`、`failed → running`
 * 这类「结算完又活过来」的迁移完全合法 —— 账本上留一行自洽的事件，审计链看不出来，
 * 但一个已结算的任务被悄悄拉回队列是账本级的洗历史。
 * Why: transition() used to reject only same-value writes, so `done → pending` was legal
 * and left a self-consistent event row. That is a settled task being quietly re-queued.
 *
 * 终态集合按代码事实定，不按状态名猜：`done` / `failed` / `cancelled` 三者在调用图里
 * 没有任何出边（产品路径全部从活态迁出）。`delegated` 是中间态（委派后等对方结果），
 * 不算终态 —— 封了它委派回流就断。
 * The terminal set comes from the call graph, not from the names: done / failed / cancelled
 * have no outgoing edge. `delegated` is a mid-state (waiting on the delegate), not terminal.
 */

const { transition, TERMINAL_STATUSES } = require('../task-writer');
const f = require('./fixtures');

// 引同一常量而非抄一份：清单漂移时本锁与产品同时变，不会出现「测试过的不是跑的」
// Cite the same constant instead of copying it, so a drifted list fails both sides alike.
const TERMINAL = [...TERMINAL_STATUSES];
if (TERMINAL.length !== 3) throw new Error(`terminal set drifted: expected 3, got ${TERMINAL.length}`);

/**
 * A15 终态只进不出：三种结算态迁出必拒且不留事件；`delegated` 不在终态集，迁出仍通。
 * A15 terminal states are one-way: leaving done/failed/cancelled is rejected with no event row,
 * while `delegated` (not terminal) can still move on.
 */
function a15(check) {
  const env = f.mkHome();
  try {
    const tryMove = (id, to) => {
      try { transition(id, to, { env }); return 'ACCEPTED'; } catch (err) { return err.code || err.message; }
    };
    const results = [];
    for (const term of TERMINAL) {
      const id = f.task(env);
      transition(id, 'running', { env });
      transition(id, term, { env });
      const out = tryMove(id, 'pending');
      // 读数口径：to_status='pending' 的事件数。建任务自带 1 条诞生事件（from_status IS NULL），
      // 所以「迁移被拒且不留痕」的期望值是 1 而不是 0 —— 多出来的每一条都是泄漏的 X→pending。
      // Count of events to pending: creation leaves one (from_status IS NULL), so a clean
      // rejection reads 1, not 0. Anything above that is a leaked transition event.
      const leaked = f.readDb(env, (db) => db.prepare("SELECT count(*) AS n FROM task_event WHERE task_id = ? AND to_status = 'pending' AND from_status IS NOT NULL").get(id).n);
      const still = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status);
      results.push({ term, out, leaked, still });
    }
    // `delegated` 不是终态：迁出必须仍然通
    const delId = f.task(env);
    transition(delId, 'running', { env });
    transition(delId, 'delegated', { env });
    const delOut = tryMove(delId, 'pending');
    const delStill = f.readDb(env, (db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(delId).status);

    const reading = results.map((r) => `${r.term}→pending=${r.out.slice(0, 20)}/leak=${r.leaked}/still=${r.still}`).join(' · ')
      + ` · delegated→pending=${delOut}/now=${delStill}`;
    const ok = results.every((r) => r.out === 'TERMINAL_STATUS' && r.leaked === 0 && r.still === r.term)
      && delOut === 'ACCEPTED' && delStill === 'pending';
    return check.finish(ok ? reading : `${reading} (expected 3× TERMINAL_STATUS + 0 leaked events + delegated free)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [{ id: 'A15', run: a15 }];
