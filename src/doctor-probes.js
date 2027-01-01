'use strict';

/**
 * doctor 的裸连接负样本（不经 `openDb`，所以没有 `s1a_writer_permit()`）。
 * Raw-connection negatives for doctor: no openDb, so no `s1a_writer_permit()`.
 *
 * 从 `doctor.js` 拆出来单住：两族探针同住一文件时 doctor.js 过了 300 行线。
 * 独立成件后 `doctor.js` 只做编排，本件只造「必须被拒」的写法并回读 ok/FAIL。
 * Split out of doctor.js so that file stays under the 300-line cap: doctor.js
 * orchestrates, this file only crafts writes that must be rejected.
 *
 * 两族：
 *  ① `probeRawWriter`：裸连接**伪造**事件行（INSERT）
 *  ② `probeRawMutations`：裸连接**改写 / 删除**既有事件行、判据状态行与阈值行（UPDATE / DELETE），
 *     外加 criteria_state / thresholds 的裸 INSERT。只守 INSERT 时，裸连接能改旧行 from/to/ts（洗历史）
 *     或整行 DELETE（抹审计痕迹）；criteria_state 被裸 DELETE 后判据变未注册，
 *     门控 fail-closed 转 `ask`（不按 local/pass 放行）；thresholds 只有内容闸没有写出口闸，裸 INSERT 可复活退役阈值版本。
 * Two families: forging an event row, and mutating or deleting existing event,
 * criteria-state and threshold rows. Guarding INSERT alone left history rewritable.
 */

const Database = require('better-sqlite3');
const { dbFile } = require('./migrate');

const PROBE_AT = '1970-01-01T00:00:00.000Z';
const EVC = '(id, task_id, from_status, to_status, actor, reason, ts)';
const EV = (id, task, from, to) => `VALUES ('${id}', '${task}', ${from}, ${to}, 'process:doctor', 'probe', '1970-01-01T00:00:00.500Z')`;

/** 跑一条裸 SQL，期望它被拒；事务回滚，库内不留痕 / run one raw write, expect rejection, roll back */
function expectRejected(env, sql) {
  const raw = new Database(dbFile(env));
  let threw = false;
  try {
    raw.exec('BEGIN');
    raw.exec(sql);
  } catch {
    threw = true;
  } finally {
    try { raw.exec('ROLLBACK'); } catch { /* 语句已 ABORT */ } raw.close();
  }
  return threw;
}

/** 裸连接伪造事件必须失败 / a raw connection must not forge an event row */
function probeRawWriter(env) {
  const threw = expectRejected(env, `INSERT INTO task_event ${EVC} ${EV('doctor-raw-event', 'doctor-probe-task', "'pending'", 'done')}`);
  return { ok: threw, text: threw ? 'constraint task_event_raw_connection reject ok' : 'constraint task_event_raw_connection reject FAIL' };
}

/** 裸连接改写 / 删除既有事件行与判据状态行必须失败 / raw mutations must all be rejected */
function probeRawMutations(env) {
  const attempts = [
    ['task_event_raw_update', "UPDATE task_event SET to_status='done', ts='1970-01-01T00:00:00.000Z' WHERE id='doctor-probe-event'"],
    ['task_event_raw_delete', "DELETE FROM task_event WHERE id='doctor-probe-event'"],
    ['criteria_state_raw_update', "UPDATE criteria_state SET is_current=1 WHERE criterion_id='doctor-probe-c'"],
    ['criteria_state_raw_delete', "DELETE FROM criteria_state WHERE criterion_id='doctor-probe-c'"],
    ['criteria_state_raw_insert', `INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at) VALUES ('doctor-raw-c', '1', 'derived', 1, '${PROBE_AT}')`],
    // thresholds 三面：此前零写出口闸——裸连接插一行全新 (id, version) 可复活退役阈值版本，内容闸（只追加 / 不可删 / 冻结）全绿
    ['thresholds_raw_insert', `INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id) VALUES ('doctor-raw-th', 1, '{"band_0":"ask"}', '${PROBE_AT}', 't-raw')`],
    ['thresholds_raw_update', "UPDATE thresholds SET value='{\"band_9\":\"escalate\"}' WHERE id='doctor-probe-th'"],
    ['thresholds_raw_delete', "DELETE FROM thresholds WHERE id='doctor-probe-th'"],
    // v13：tasks 非状态列裸改（UPDATE 面写出口闸）与 judgments 裸插全新 id（INSERT 面写出口闸）
    ['tasks_raw_update_identity', "UPDATE tasks SET tenant_id='t-other', payload_digest='y' WHERE id='doctor-probe-task'"],
    ['tasks_raw_update_result', "UPDATE tasks SET result='hacked' WHERE id='doctor-probe-task'"],
    ['judgments_raw_insert', `INSERT INTO judgments (id, ts, tenant_id, task_id, criterion_id, criterion_version, action, verdict) VALUES ('doctor-raw-judgment', '${PROBE_AT}', 't-doctor', 'doctor-probe-task', 'doctor', '1', 'local', 'pass')`],
  ];
  return attempts.map(([name, sql]) => {
    const threw = expectRejected(env, sql);
    return { ok: threw, text: threw ? `constraint ${name} reject ok` : `constraint ${name} reject FAIL` };
  });
}

module.exports = { probeRawWriter, probeRawMutations, expectRejected };
