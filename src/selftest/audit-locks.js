'use strict';

/**
 * A 组的留痕时间锁 A16 / A17（登记在 `groupA.js` 的 ids 里，实现单独一份以免单文件过 300 行）。
 * The A-group audit-timestamp locks A16/A17, registered in groupA.js but implemented here so
 * neither file crosses 300 lines.
 *
 * 为什么要有这两条锁：`insertJudgment` 与 `recordEvent` 此前都接受调用方传入的 `ts`
 * （`judgment.ts || now` / `options.ts || now`），且表上只有「不可 UPDATE / DELETE」闸。
 * 裸传 `ts: '2020-01-01'` 就能把一条判定回填进 append-only 账本 —— 写进去之后闸不让改也不让删，
 * 历史被伪造且**不可纠正**。生产三个调用点（`gate/finish.js` · `gate/route.js` · `gate/twohop.js`
 * · `gate/request.js`）无一传 ts，这个入参只服务于夹具。
 * Why: both writers used to take a caller-supplied ts, and the tables are append-only
 * (no UPDATE, no DELETE). A caller could back-date a row into history and nothing could
 * ever correct it. No production call site passes ts, so the parameter only served fixtures.
 *
 * 口径：时间戳由写出口自己打（与 `createTask` / `transition` 的 `nextStamp` 同向），调用方传 ts 即拒，
 * 错误码 `TS_NOT_WRITABLE`，且不留行。
 * The stamp is the writer's to set; a caller-supplied ts is rejected as TS_NOT_WRITABLE with no row.
 */

const { insertJudgment, recordEvent, transition } = require('../task-writer');
const f = require('./fixtures');

/** 取抛出错误的代码；不抛返回 `no throw` / the thrown error code, or `no throw` */
function thrownCode(fn) {
  try {
    fn();
    return 'no throw';
  } catch (err) {
    return err.code || err.message;
  }
}

/**
 * A16 `insertJudgment` 不接受调用方 ts：回填 2020 的判定被拒且 `judgments` 零行；
 * 不传 ts 的正常写入照常落一行且 ts 落在「现在」附近。
 * A16 insertJudgment refuses a caller-supplied ts (no row lands) while a normal write still lands.
 */
function a16(check) {
  const env = f.mkHome();
  try {
    const id = f.task(env);
    const base = {
      env, tenantId: f.TENANT, taskId: id, criterionId: 'seed-crit.v1.bootstrap', criterionVersion: '1',
      primitive: 'noul', probability: { noul: 0.9 }, action: 'local', verdict: 'pass',
    };
    const before = Date.now();
    const backfillCode = thrownCode(() => insertJudgment({ ...base, ts: '2020-01-01T00:00:00.000Z' }));
    const rowsAfterReject = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM judgments').get().n);
    const futureCode = thrownCode(() => insertJudgment({ ...base, ts: '2999-01-01T00:00:00.000Z' }));
    insertJudgment(base);
    const row = f.readDb(env, (db) => db.prepare('SELECT ts FROM judgments').get());
    const stamped = Date.parse(row.ts);
    const nearNow = Number.isFinite(stamped) && stamped >= before - 1000 && stamped <= Date.now() + 1000;

    const reading = `backfill=${backfillCode}/rows=${rowsAfterReject}/future=${futureCode}/rows_end=1/normal_ts_near_now=${nearNow}`;
    const ok = backfillCode === 'TS_NOT_WRITABLE' && rowsAfterReject === 0
      && futureCode === 'TS_NOT_WRITABLE' && nearNow;
    return check.finish(ok ? reading : `${reading} (expected TS_NOT_WRITABLE ×2, 0 rows, normal write near now)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * A17 `recordEvent` 同口径：传 ts 的留痕被拒（错误码同名），不传 ts 的留痕落行且时间在「现在」附近。
 * A17 recordEvent follows the same rule: caller ts is refused, a normal trace still lands.
 */
function a17(check) {
  const env = f.mkHome();
  try {
    const id = f.task(env);
    const before = Date.now();
    const backfillCode = thrownCode(() => recordEvent(id, { env, reason: 'probe', ts: '2020-01-01T00:00:00.000Z' }));
    const traces = f.readDb(env, (db) => db.prepare("SELECT count(*) AS n FROM task_event WHERE task_id = ? AND reason = 'probe'").get(id).n);
    recordEvent(id, { env, reason: 'probe' });
    const row = f.readDb(env, (db) => db.prepare("SELECT ts FROM task_event WHERE task_id = ? AND reason = 'probe'").get(id));
    const stamped = Date.parse(row.ts);
    const nearNow = Number.isFinite(stamped) && stamped >= before - 1000 && stamped <= Date.now() + 1000;

    const reading = `backfill=${backfillCode}/traces_after_reject=${traces}/normal_ts_near_now=${nearNow}`;
    const ok = backfillCode === 'TS_NOT_WRITABLE' && traces === 0 && nearNow;
    return check.finish(ok ? reading : `${reading} (expected TS_NOT_WRITABLE, 0 traces, normal trace near now)`, ok);
  } finally {
    f.rmHome(env);
  }
}

/**
 * A18 `transition` 同口径：传 ts 的迁移被拒（错误码同名），不传 ts 的迁移落行且时间在「现在」附近。
 * A18 transition follows the same rule: caller ts is refused, a normal transition still lands.
 */
function a18(check) {
  const env = f.mkHome();
  try {
    const id = f.task(env);
    const before = Date.now();
    const backfillCode = thrownCode(() => transition(id, 'running', { env, ts: '2020-01-01T00:00:00.000Z' }));
    const traces = f.readDb(env, (db) => db.prepare(
      "SELECT count(*) AS n FROM task_event WHERE task_id = ? AND to_status = 'running'",
    ).get(id).n);
    const futureCode = thrownCode(() => transition(id, 'running', { env, ts: '2999-01-01T00:00:00.000Z' }));
    transition(id, 'running', { env });
    const row = f.readDb(env, (db) => db.prepare(
      "SELECT ts FROM task_event WHERE task_id = ? AND to_status = 'running'",
    ).get(id));
    const stamped = Date.parse(row.ts);
    const nearNow = Number.isFinite(stamped) && stamped >= before - 1000 && stamped <= Date.now() + 1000;

    const reading = `backfill=${backfillCode}/traces_after_reject=${traces}/future=${futureCode}/normal_ts_near_now=${nearNow}`;
    const ok = backfillCode === 'TS_NOT_WRITABLE' && traces === 0
      && futureCode === 'TS_NOT_WRITABLE' && nearNow;
    return check.finish(ok ? reading : `${reading} (expected TS_NOT_WRITABLE ×2, 0 traces, normal transition near now)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [{ id: 'A16', run: a16 }, { id: 'A17', run: a17 }, { id: 'A18', run: a18 }];
