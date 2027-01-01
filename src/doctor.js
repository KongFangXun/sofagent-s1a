'use strict';

// s1a doctor：结构自检 + 约束负样本（多字面值）+ INSERT 侧闸 + 裸连接伪造/改写/删除被拒；探针 SAVEPOINT 内回滚。
// Exit code: 0 = all green, 2 = structure/constraint broken or release verdict not-ready (never 1).
// 库打不开（不是 SQLite 文件 / 损坏）同样收口 rc=2，带结构化文案，不裸抛 SqliteError 栈。
// An unopenable database (not a SQLite file, corrupt) also exits 2 with a structured line, never a bare stack.

const fs = require('node:fs');
const Database = require('better-sqlite3');
const { SCHEMA_VERSION, MIGRATIONS, dbFile, openDb, currentVersion } = require('./migrate');
const { TRIGGERS, triggerShapeProblems, sourceShapeProblems } = require('./trigger-shapes');
const { probeRawWriter, probeRawMutations } = require('./doctor-probes');
const { checkMemoryRank } = require('./doctor-env');

/** 十一表列名，逐字冻结 / eleven tables, column names frozen verbatim */
const TABLES = {
  tasks: [
    'id', 'tenant_id', 'idempotency_key', 'status', 'domain', 'owner', 'assignee',
    'hops', 'parent_id', 'blocked_by', 'acceptance_when', 'payload_digest', 'trigger_id',
    'object_ref', 'deadline', 'result', 'compression_digest', 'created_at', 'updated_at',
  ],
  judgments: [
    'id', 'ts', 'tenant_id', 'task_id', 'session_id', 'criterion_id', 'criterion_version',
    'primitive', 'probability', 'action', 'verdict', 'threshold_state',
    'threshold_table_version', 'weights_sha', 'evidence_digest', 'outcome_label',
    'outcome_at', 'object_ref', 'action_ref', 'provider', 'compression', 'escalation_outcome',
  ],
  ai_node_registry: [
    'id', 'kind', 'provider', 'endpoint', 'capability_vector', 'max_concurrency',
    'healthy', 'last_seen',
  ],
  task_event: ['id', 'task_id', 'from_status', 'to_status', 'actor', 'reason', 'ts'],
  thresholds: ['id', 'version', 'value', 'reviewed_at', 'rejected_at', 'retired_at', 'tenant_id'],
  criteria_state: [
    'criterion_id', 'version', 'threshold_state', 'is_current', 'count_reset_at',
    'cooldown_until', 'updated_at',
  ],
  sanitize_map: ['map_id', 'placeholder', 'original', 'tenant_id', 'created_at'],
  criteria_draft: [
    'draft_id', 'criterion_id', 'criterion_version', 'source', 'stage', 'payload',
    'reject_reason', 'approver', 'created_at', 'updated_at',
  ],
  criteria_set_pointer: ['criteria_set_version', 'effective_at'],
  instance: ['instance_id', 'host', 'slot', 'capacity', 'healthy', 'last_seen'],
  provider_bench: ['bench_id', 'provider', 'n', 'ece', 'agreement', 'bands', 'weights_sha', 'created_at'],
};

const UNIQUE_KEY = ['tenant_id', 'owner', 'idempotency_key'];
const PROBE_AT = '1970-01-01T00:00:00.000Z';
/** tasks 探针行的列与取值（INSERT 侧闸用）/ probe row columns and values for the INSERT gates */
const TASK_COLS = `(id, tenant_id, idempotency_key, status, domain, owner, assignee, hops,
   acceptance_when, payload_digest, trigger_id, created_at, updated_at)`;
const taskVals = (id, status, hops) => `VALUES ('${id}', 't-doctor', 'k-${id}', '${status}',
   'doctor', 'u-doctor', NULL, ${hops}, 'probe', 'probe', 'doctor', '${PROBE_AT}', '${PROBE_AT}')`;
const EVC = '(id, task_id, from_status, to_status, actor, reason, ts)';
// 事件 ts 取 500ms：状态闸要求 ts 落在 (OLD.updated_at, NEW.updated_at] 之间。
const EV = (id, task, from, to) => `VALUES ('${id}', '${task}', ${from}, '${to}', 'process:doctor', 'probe', '1970-01-01T00:00:00.500Z')`;
const JC = '(id, ts, tenant_id, task_id, criterion_id, criterion_version, action, verdict)';
const J = (id, action, verdict) => `VALUES ('${id}', '${PROBE_AT}', 't-doctor', 'doctor-probe-task', 'doctor', '1', '${action}', '${verdict}')`;
const THC = '(id, version, value, reviewed_at, tenant_id)';
const TH = (id, value) => `VALUES ('${id}', 1, '${value}', '${PROBE_AT}', 't-probe')`;

/** 一条检查结果 / one check result */
function pass(ok, text) {
  return { ok, text: ok ? `${text} ok` : `${text} FAIL` };
}
/** 逐表查存在性与列名 / table presence and column names */
function checkTables(db) {
  return Object.entries(TABLES).map(([table, columns]) => {
    const info = db.prepare(`PRAGMA table_info(${table})`).all();
    if (info.length === 0) return { ok: false, text: `table ${table} MISSING` };
    const names = info.map((c) => c.name);
    const same = names.length === columns.length && names.every((n, i) => n === columns[i]);
    return pass(same, `table ${table} ${names.length}/${columns.length}`);
  });
}
// trigger 名单齐且定义体结构对：WHEN 多一个合取项就是收窄降级。
function checkTriggers(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
  const found = new Map(rows.map((r) => [r.name, r.sql || '']));
  return TRIGGERS.map((name) => {
    if (!found.has(name)) return pass(false, `trigger ${name}`);
    const problems = triggerShapeProblems(name, found.get(name));
    return pass(problems.length === 0,
      `trigger ${name}${problems.length ? ` 定义体降级：${problems.join(' / ')}` : ''}`);
  });
}

/** 复合唯一键三列：只认 origin='u' 的约束索引（pk autoindex 不参与）/ composite key via index_info */
function checkUniqueKey(db) {
  const uniques = db.prepare('PRAGMA index_list(tasks)').all()
    .filter((i) => i.unique === 1 && i.origin === 'u');
  for (const idx of uniques) {
    const cols = db.prepare(`PRAGMA index_info(${idx.name})`).all().map((c) => c.name);
    if (cols.length === UNIQUE_KEY.length && cols.every((c, i) => c === UNIQUE_KEY[i])) {
      return [pass(true, `index_unique ${idx.name}(${UNIQUE_KEY.join(',')})`)];
    }
  }
  return [pass(false, `index_unique tasks(${UNIQUE_KEY.join(',')})`)];
}
/** 局部唯一索引 ux_criteria_current / partial unique index on criteria_state */
function checkCriteriaCurrent(db) {
  const rows = db.prepare('PRAGMA index_list(criteria_state)').all();
  return [pass(rows.some((i) => i.name === 'ux_criteria_current'), 'index ux_criteria_current')];
}

/** 探针种子行（整体回滚）：事件先落、任务行后落 / probe rows */
function seedProbe(db) {
  db.exec(`INSERT INTO task_event ${EVC} ${EV('doctor-probe-created', 'doctor-probe-task', 'NULL', 'pending')}`);
  db.exec(`INSERT INTO tasks ${TASK_COLS} ${taskVals('doctor-probe-task', 'pending', 0)}`);
  // 单调闸专用探针任务：诞生事件 + 一条 pending→done 事件（ts=+500ms，供 tasks_status_no_advance 用）
  db.exec(`INSERT INTO task_event ${EVC} ${EV('doctor-monotonic-created', 'doctor-monotonic-task', 'NULL', 'pending')}`);
  db.exec(`INSERT INTO tasks ${TASK_COLS} ${taskVals('doctor-monotonic-task', 'pending', 0)}`);
  db.exec(`INSERT INTO task_event ${EVC} ${EV('doctor-monotonic-event', 'doctor-monotonic-task', "'pending'", 'done')}`);
  db.exec(`INSERT INTO judgments ${JC}
    VALUES ('doctor-probe-judgment', '${PROBE_AT}', 't-doctor', 'doctor-probe-task', 'doctor', '1', 'self_answer', 'pass'),
           ('doctor-probe-judgment2', '${PROBE_AT}', 't-doctor', 'doctor-probe-task', 'doctor', '1', 'ask', 'abstain')`);
  db.exec(`INSERT INTO thresholds ${THC}
    VALUES ('doctor-probe-th', 1, '{"band_0":"local"}', '${PROBE_AT}', 't-probe'),
           ('doctor-probe-th2', 1, '{"band_0":"ask"}', '${PROBE_AT}', 't-probe')`);
}

/** 跑一条 SQL，按 mustThrow 判定 / run one statement, judge against the expectation */
function probe(db, label, sql, mustThrow) {
  let threw = false;
  try {
    db.exec(sql);
  } catch {
    threw = true;
  }
  return pass(threw === mustThrow, `constraint ${label} ${mustThrow ? 'reject' : 'allow'}`);
}
// 负样本表：[标签, SQL, 必须被拒?]。每条 trigger 至少一条；硬线多字面值。
const NEGATIVES = [
  ['judgments_no_update[verdict=pass]', "UPDATE judgments SET verdict='pass'", 1],
  ['judgments_no_update[verdict=abstain]', "UPDATE judgments SET verdict='abstain'", 1],
  ['judgments_no_update[action=ask]', "UPDATE judgments SET action='ask'", 1],
  ['judgments_no_delete[all]', 'DELETE FROM judgments', 1],
  ['judgments_no_delete[abstain]', "DELETE FROM judgments WHERE verdict='abstain'", 1],
  // H8' 后 local/abstain 先被 CHECK 拒、到不了 no_overwrite 闸（假绿）：换合法对 local/pass 打重复 ID 闸；另补 CHECK 负样本。
  ['judgments_no_overwrite[insert]', `INSERT INTO judgments ${JC} ${J('doctor-probe-judgment', 'local', 'pass')}`, 1],
  ['judgments_abstain_xor_ask[local+abstain]', `INSERT INTO judgments ${JC} ${J('doctor-probe-judgment3', 'local', 'abstain')}`, 1],
  ['judgments_no_overwrite[replace]', `REPLACE INTO judgments ${JC} ${J('doctor-probe-judgment2', 'local', 'pass')}`, 1],
  ['hops_on_transfer[1]', "UPDATE tasks SET hops=1 WHERE id='doctor-probe-task'", 1],
  ['hops_on_transfer[7]', "UPDATE tasks SET hops=7 WHERE id='doctor-probe-task'", 1],
  ['hops_on_transfer[99]', "UPDATE tasks SET hops=99 WHERE id='doctor-probe-task'", 1],
  ['hops_on_transfer[allow]', "UPDATE tasks SET hops=1, assignee='u-doctor-2' WHERE id='doctor-probe-task'", 0],
  ['hops_on_transfer[decrease]', "UPDATE tasks SET hops=-1 WHERE id='doctor-probe-task'", 1],
  ...['done', 'cancelled', 'failed', 'blocked', 'delegated'].map((st) => [`status_via_event[${st}]`, `UPDATE tasks SET status='${st}' WHERE id='doctor-probe-task'`, 1]),
  ['task_event_insertable', `INSERT INTO task_event ${EVC} ${EV('doctor-probe-event', 'doctor-probe-task', "'pending'", 'done')}`, 0],
  ['status_with_event', "UPDATE tasks SET status='done', updated_at='1970-01-01T00:00:01.000Z' WHERE id='doctor-probe-task'", 0],
  // updated_at 单调闸与状态前进闸：用独立探针任务 doctor-monotonic-task（pending，updated_at=PROBE_AT），
  // 与主探针解耦——主探针此时已被 status_with_event 推到 +1s，在它身上写「相等」实际是倒拨。
  // 状态闸只守 UPDATE OF status：status 不动、单独倒拨此前可绕过。
  ['tasks_updated_at_backwards', "UPDATE tasks SET updated_at='1969-12-31T23:59:59.000Z' WHERE id='doctor-monotonic-task'", 1],
  ['tasks_updated_at_same_instant', "UPDATE tasks SET updated_at='1970-01-01T00:00:00.000Z' WHERE id='doctor-monotonic-task'", 0],
  // 状态迁移前进闸（须排在 forwards 之前：事件 ts=+500ms 只在 OLD=0 时才落窗口，此时拒因才唯一是「不前进」）
  ['tasks_status_no_advance', "UPDATE tasks SET status='done', updated_at='1970-01-01T00:00:00.000Z' WHERE id='doctor-monotonic-task'", 1],
  ['tasks_updated_at_forwards', "UPDATE tasks SET updated_at='1970-01-01T00:00:02.000Z' WHERE id='doctor-monotonic-task'", 0],
  ['tasks_no_overwrite[done]', `REPLACE INTO tasks ${TASK_COLS} ${taskVals('doctor-probe-task', 'done', 0)}`, 1],
  ['tasks_no_overwrite[failed]', `REPLACE INTO tasks ${TASK_COLS} ${taskVals('doctor-probe-task', 'failed', 1)}`, 1],
  ['tasks_no_overwrite[composite]', `REPLACE INTO tasks ${TASK_COLS} VALUES ('doctor-attacker', 't-doctor', 'k-doctor-probe-task', 'done', 'doctor', 'u-doctor', NULL, 0, 'probe', 'probe', 'doctor', '${PROBE_AT}', '${PROBE_AT}')`, 1],
  ['tasks_hops_on_insert', `REPLACE INTO tasks ${TASK_COLS} ${taskVals('doctor-probe-task', 'pending', 0)}`, 1],
  ['tasks_immutable_freeze[tenant_id]', "UPDATE tasks SET tenant_id='t-other' WHERE id='doctor-probe-task'", 1],
  ['tasks_immutable_freeze[payload_digest]', "UPDATE tasks SET payload_digest='y' WHERE id='doctor-probe-task'", 1],
  ['tasks_result_writable', "UPDATE tasks SET result='{\"ok\":1}' WHERE id='doctor-probe-task'", 0],
  ['tasks_created_via_event[done]', `INSERT INTO tasks ${TASK_COLS} ${taskVals('doctor-ghost', 'done', 7)}`, 1],
  ['tasks_created_via_event[pending]', `INSERT INTO tasks ${TASK_COLS} ${taskVals('doctor-ghost2', 'pending', 0)}`, 1],
  ['tasks_creation_event_first', `INSERT INTO task_event ${EVC} ${EV('doctor-ghost-created', 'doctor-ghost', 'NULL', 'pending')}`, 0],
  ['tasks_insert_after_event', `INSERT INTO tasks ${TASK_COLS} ${taskVals('doctor-ghost', 'pending', 0)}`, 0],
  ['tasks_no_delete[probe]', "DELETE FROM tasks WHERE id='doctor-probe-task'", 1],
  ['tasks_no_delete[ghost]', "DELETE FROM tasks WHERE id='doctor-ghost'", 1],
  ['is_current_out_of_range', `INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at) VALUES ('doctor-probe-c', '1', 'derived', 7, '${PROBE_AT}')`, 1],
  ['is_current_bool', `INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at) VALUES ('doctor-probe-c', '1', 'derived', 1, '${PROBE_AT}')`, 0],
  ['threshold_version_immutable', "UPDATE thresholds SET version=99 WHERE id='doctor-probe-th' AND version=1", 1],
  ['threshold_id_immutable', "UPDATE thresholds SET id='doctor-probe-th9' WHERE id='doctor-probe-th'", 1],
  ['threshold_value_immutable', `UPDATE thresholds SET value='{"band_0":"ask"}' WHERE id='doctor-probe-th'`, 1],
  ['threshold_tenant_immutable', "UPDATE thresholds SET tenant_id='t-other' WHERE id='doctor-probe-th'", 1],
  ['threshold_no_overwrite[th]', `REPLACE INTO thresholds ${THC} ${TH('doctor-probe-th', '{"band_0":"ask"}')}`, 1],
  ['threshold_no_overwrite[th2]', `REPLACE INTO thresholds ${THC} ${TH('doctor-probe-th2', '{"band_0":"local"}')}`, 1],
  ['threshold_no_delete[th]', "DELETE FROM thresholds WHERE id='doctor-probe-th'", 1],
  ['threshold_no_delete[th2]', "DELETE FROM thresholds WHERE id='doctor-probe-th2'", 1],
  ['threshold_retired_at_writable', `UPDATE thresholds SET retired_at='1970-01-01T00:00:01.000Z' WHERE id='doctor-probe-th'`, 0],
];

/** 全量负样本，跑在 SAVEPOINT 内整体回滚 / every negative sample, rolled back as a whole */
function probeConstraints(db) {
  db.exec('SAVEPOINT doctor_probe');
  try {
    seedProbe(db);
    const dup = db.prepare(
      'SELECT count(*) AS n FROM (SELECT id, version FROM thresholds GROUP BY id, version HAVING count(*) > 1)',
    ).get().n;
    return [
      ...NEGATIVES.map(([label, sql, mustThrow]) => probe(db, label, sql, Boolean(mustThrow))),
      pass(dup === 0, `constraint threshold_unique_key ${dup} 组重键`),
    ];
  } finally {
    db.exec('ROLLBACK TO doctor_probe; RELEASE doctor_probe');
  }
}

// 源文件一致性：IF NOT EXISTS 会把被削的 schema.sql 补回来，库看不出。
function checkSources() {
  const problems = sourceShapeProblems(MIGRATIONS.map((step) => step.file));
  if (problems.length === 0) return [pass(true, 'source trigger 定义一致性')];
  return problems.map((text) => ({ ok: false, text: `source ${text} FAIL` }));
}

// 已知边界（显式测出，不是修复失效）：同进程可自注册 s1a_writer_permit()；写出口凭据是防误用，非隔离边界。
function probeKnownBoundary(env) {
  const raw = new Database(dbFile(env));
  let wrote = false;
  try {
    raw.function('s1a_writer_permit', () => 1);
    raw.exec('BEGIN');
    raw.exec(`INSERT INTO task_event ${EVC} ${EV('doctor-boundary-event', 'doctor-probe-task', "'pending'", 'done')}`);
    wrote = true;
  } catch { wrote = false; }
  finally { try { raw.exec('ROLLBACK'); } catch { /* 已回滚 */ } raw.close(); }
  return { ok: true, text: `known-boundary 同进程自注册 s1a_writer_permit() 后写事件=${wrote ? 'ACCEPTED' : 'REJECTED'}（已知边界：防误用，非隔离边界）` };
}

// 自检主流程，返回退出码。
function doctor(options = {}) {
  try {
    return doctorInner(options);
  } catch (err) {
    // 库打不开（`file is not a database` / 损坏）或自检内部抛错，收口成结构化文案 rc=2，
    // 不让 SqliteError 裸栈从 bin 冒出去——契约是 never 1，裸栈的 rc 恰是 1。
    // An unopenable database or an internal probe error becomes one structured line and rc=2;
    // a bare SqliteError would exit 1 and break the never-1 contract.
    fs.writeSync(1, `s1a doctor: ${dbFile(options.env)} (${err.message})\n`);
    return 2;
  }
}

/** 自检主体：读库 / 判版本 / 跑结构检查与探针 / the self-check body */
function doctorInner(options = {}) {
  const file = dbFile(options.env);
  const lines = [];
  // `--release` 档：只报四项读数，与结构自检分离。/ the release tier reads four numbers.
  if (options.release) {
    if (!fs.existsSync(file)) {
      fs.writeSync(1, `s1a doctor: database not found at ${file}\n`);
      return 2;
    }
    const db = openDb(options.env);
    try {
      // 判据目录随调用方的 env 走，不读 process.env 的偶然值 / the caller's env, never a stray process.env.
      const result = require('./audit/release').run(db, { env: options.env });
      fs.writeSync(1, `${result.lines.join('\n')}\n`);
      return result.code;
    } finally {
      db.close();
    }
  }
  if (!fs.existsSync(file)) {
    fs.writeSync(1, `s1a doctor: database not found at ${file}\n`);
    return 2;
  }
  const db = openDb(options.env);
  try {
    const version = currentVersion(db);
    lines.push(`s1a doctor · db=${file} · schema=v${version}`);
    // 环境体检：灰度比例非法（NaN / 出 [0,100]）→ FAIL；doctor 不经 open()，不核就漏。
    const env = options.env ?? process.env; // bin 不传 env 时与 dbFile 同回落 process.env
    if (env.S1A_GRAY_PCT !== undefined) {
      try { require('./gate/loader').readGrayPct(env); lines.push('S1A_GRAY_PCT ok'); }
      catch (e) { lines.push(`S1A_GRAY_PCT=${env.S1A_GRAY_PCT} 非法（须 0–100 的数） FAIL`); }
    }
    const structural = [
      ...checkTables(db), ...checkTriggers(db), ...checkUniqueKey(db), ...checkCriteriaCurrent(db),
      ...checkSources(), ...checkMemoryRank(env),
    ];
    const broken = structural.filter((l) => !l.ok);
    lines.push(...structural.map((l) => l.text));
    if (version > SCHEMA_VERSION) {
      lines.push(`schema_version v${version} > v${SCHEMA_VERSION} FAIL`);
    } else if (version < SCHEMA_VERSION) {
      lines.push(`schema_version v${version} < v${SCHEMA_VERSION} FAIL`);
    } else if (broken.length === 0) {
      lines.push(...probeConstraints(db).map((l) => l.text));
      lines.push(probeRawWriter(options.env).text);
      lines.push(...probeRawMutations(options.env).map((l) => l.text));
      lines.push(probeKnownBoundary(options.env).text);
    }
    fs.writeSync(1, `${lines.join('\n')}\n`);
    return lines.some((l) => l.endsWith('FAIL') || l.includes('MISSING')) ? 2 : 0;
  } finally {
    db.close();
  }
}

module.exports = { doctor, TABLES, TRIGGERS, UNIQUE_KEY };