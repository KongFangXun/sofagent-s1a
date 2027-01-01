'use strict';

/**
 * 行为尺夹具原语：每条 case 自建 `mkdtemp` 的 `S1A_HOME`，跑完 `rm -rf`，
 * 一句 `gate run` 一律显式传 `env`，绝不碰用户库。
 * Self-test fixtures: every case builds its own mkdtemp S1A_HOME and removes it
 * afterwards; every gate run passes env explicitly and never touches a user db.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, migrate, SCHEMA_VERSION, currentVersion } = require('../migrate');
const { createTask } = require('../task-writer');
const { runRequest } = require('../gate/request');

const TENANT = 't-selftest';
const REVIEWED_AT = '2026-01-01T00:00:00.000Z';
/** 判据 id 与阈值 ref 的命名规约：replay 按 `<id>.v<ver>.bootstrap` 回查 */
const CRIT = 'lock.fix-07';
const REF = `${CRIT}.v1.bootstrap`;

/** 十档阈值表：键写 `band_9`（或纯数字），未指定的档填 `fill` / ten-band table; keys are
 *  `band_9` or bare numbers, and every unspecified band takes fill */
function bandTable(bands, fill) {
  const table = {};
  for (let band = 0; band <= 9; band += 1) {
    table[`band_${band}`] = bands[`band_${band}`] || bands[band] || fill;
  }
  return JSON.stringify(table);
}

/** 静音跑一段：产品 CLI 用 fs.writeSync(1) 直写，夹具只收结果 / run with fd-1 output muted */
function muted(fn) {
  const sync = fs.writeSync;
  const write = process.stdout.write;
  fs.writeSync = (fd, ...rest) => (fd === 1
    ? Buffer.byteLength(String(rest[0]))
    : sync.call(fs, fd, ...rest));
  process.stdout.write = () => true;
  try {
    return fn();
  } finally {
    fs.writeSync = sync;
    process.stdout.write = write;
  }
}

/** 建临时 home + 迁到最新版，返回 env / temp home, migrated, return env */
function mkHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-'));
  const env = { S1A_HOME: home, S1A_CRITERIA_DIR: path.join(home, 'criteria') };
  fs.mkdirSync(env.S1A_CRITERIA_DIR);
  // RP-17 M2：Gate 夹具定档（dev-pass synthetic）。判据 / 对象表 / 阈值表走 egress-gate
  // bundled fixtures；桩回包由 S1A_GATE_STUB_ANSWERS 确定性给出（测试缝，生产不设）。
  // 阈值表按租户精确匹配：夹具行 tenant 与本夹具 TENANT 对齐（合成 0.6 占位，非站点校准值）。
  const gateFix = path.join(__dirname, '..', 'gate', 'egress-gate', 'fixtures');
  const thresholdFile = path.join(home, 'gate-thresholds.json');
  fs.writeFileSync(thresholdFile, JSON.stringify({
    _meta: { level: 'dev-pass', source: 'synthetic', note: 'RP-17 M2 selftest 夹具阈值表；非站点签核值' },
    table_version: 1,
    effective_at: '2026-01-01T00:00:00.000Z',
    source: 'fde',
    signoff: null,
    lifecycle: 'reviewed',
    entries: [{
      tenant_id: TENANT, version: 1, reviewed_at: '2026-01-01T00:00:00.000Z',
      retired_at: null, max_score: 0.6,
    }],
    archived_versions: [],
  }));
  env.S1A_GATE_JUDGE = 'stub';
  env.S1A_GATE_CRITERIA = path.join(gateFix, 'criteria');
  env.S1A_GATE_OBJECTS = path.join(gateFix, 'objects', 'objects-v1.json');
  env.S1A_GATE_THRESHOLDS = thresholdFile;
  env.S1A_GATE_STUB_ANSWERS = JSON.stringify({
    noul: { noul: 0.9 },
    choice: { choice: { local: 0.1, strip: 0.8, summarize: 0.05, block: 0.05 } },
    score: { score: { risk: 0.2 } },
  });
  // RP-17 M2 S1d：进程内 escalate 链路同口径接真实 seal CLI 留痕（dev 临时 trail，无 HMAC 降级链）。
  // trail 目录落在临时 home（rmHome 随夹具清理）；seal 未配 / 失败同样 fail-closed 收口 block，
  // 既有锁断言未弱化：桩回包档位与 M2 基线一致，留痕成功才保持原档。
  const sealBin = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.join(__dirname, '..', '..', '..', 'sofagent-seal', 'dist', 'cli.js');
  env.S1A_GATE_SEAL_BIN = sealBin;
  env.S1A_GATE_SEAL_CWD = home;
  const db = openDb(env);
  try {
    muted(() => migrate({ db, env }));
    if (currentVersion(db) !== SCHEMA_VERSION) throw new Error('fixture db not at latest schema');
  } finally {
    db.close();
  }
  return env;
}

/** 删临时 home / remove the temp home */
function rmHome(env) {
  fs.rmSync(env.S1A_HOME, { recursive: true, force: true });
}

/** 写一条判据 / write one criterion json */
function criterion(env, options = {}) {
  const spec = {
    criterion_id: options.id || CRIT,
    criterion_version: options.version || '1',
    // 原语与候选可配：choice 判据要能进真门控（dist 落键与候选表对得上）。
    // Primitive and candidates are configurable so a choice criterion can run the real gate.
    primitive: options.primitive || 'noul',
    question: options.question || '问题39该谁批',
    match: options.match || ['问题39'],
    ...(options.candidates ? { candidates: options.candidates } : {}),
    threshold_ref: options.ref || REF,
  };
  const file = path.join(env.S1A_CRITERIA_DIR, `${options.file || 'lock'}.json`);
  fs.writeFileSync(file, JSON.stringify(spec));
  return spec;
}

/** 写一条已复核阈值行；value 可给对象或已序列化串 / insert one reviewed threshold row */
function threshold(env, id, value, options = {}) {
  const db = openDb(env);
  try {
    const stored = typeof value === 'string' ? value : JSON.stringify(value);
    return db.prepare(
      `INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id) VALUES (?, ?, ?, ?, ?)`,
    ).run(id, options.version || 1, stored, options.reviewedAt || REVIEWED_AT, TENANT);
  } finally {
    db.close();
  }
}

/** 写一行 criteria_state（派生态要让 gate 真读表）/ mark one criterion state */
function state(env, options = {}) {
  const db = openDb(env);
  try {
    return db.prepare(
      `INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at)
       VALUES (?, ?, ?, 1, ?)`,
    ).run(options.id || CRIT, options.version || '1', options.state || 'derived', REVIEWED_AT);
  } finally {
    db.close();
  }
}

/** 写 flags.json / write flags.json */
function flags(env, on = []) {
  const all = {};
  for (const name of ['gate.self_answer', 'gate.compress', 'gate.pregate', 'gate.postgate', 'gate.egress']) {
    all[name] = on.includes(name);
  }
  fs.writeFileSync(path.join(env.S1A_HOME, 'flags.json'), JSON.stringify(all));
}

/** 写一条动作声明 / write one action declaration */
function action(env, ref, options = {}) {
  const dir = path.join(env.S1A_HOME, 'actions');
  fs.mkdirSync(dir, { recursive: true });
  env.S1A_ACTIONS_DIR = dir;
  fs.writeFileSync(path.join(dir, `${ref}.json`), JSON.stringify({
    action_ref: ref, when: options.when || 'always',
    reversible: options.reversible !== false, approvers: options.approvers || [],
  }));
}

/** 建任务，返回 id / create a task, return its id */
function task(env, extra = {}) {
  const result = createTask({
    env, tenantId: TENANT, idempotencyKey: extra.key || `k-${Math.random()}`,
    domain: 'selftest', owner: extra.owner || 'u-staff', payloadDigest: 'd', triggerId: 't',
  });
  if (!result.inserted) throw new Error('fixture task not inserted');
  return result.id;
}

/** 投一次任务，返回 { id, inserted }（幂等命中不抛）/ insert once, return { id, inserted } */
function taskOnce(env, key) {
  return createTask({
    env, tenantId: TENANT, idempotencyKey: key, domain: 'selftest', owner: 'u-staff',
    payloadDigest: 'd', triggerId: 't',
  });
}

/** 跑一次 gate run，返回 { code, lines } / run the gate once, return code and lines */
function gate(env, taskId, input, extra = {}) {
  const out = runRequest({
    env, taskId, input, sessionId: extra.session, history: extra.history,
    actionRef: extra.action, actor: extra.actor, context: extra.context || {},
  });
  return { code: out.code, lines: out.lines };
}

/** 读库：传 fn 在句柄上查，自动开关 / read the db: fn runs on the handle, opened and closed */
function readDb(env, fn) {
  const db = openDb(env);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 读 executor.log 行数（执行档被调用的唯一证据）/ executor.log line count */
function executorLines(env) {
  const file = path.join(env.S1A_HOME, 'executor.log');
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').length;
}

/** 一条判定的最近一行 / latest judgment row of a task */
function lastJudgment(env, taskId) {
  return readDb(env, (db) => db.prepare(
    'SELECT * FROM judgments WHERE task_id = ? ORDER BY ts DESC, id DESC LIMIT 1',
  ).get(taskId));
}

/**
 * 一个任务的三种留痕计数：真迁移（from≠to）到 awaiting_human 几条 · veto 事件几条 · 判定几行。
 * 前门控 veto 的契约一次看全：拦下要留痕、但不许伪造判定。
 * Three counts for one task: real handovers, veto events and judgment rows — a veto must
 * leave a trace and must not invent a judgment.
 */
function vetoCounts(env, taskId) {
  return readDb(env, (db) => db.prepare(
    `SELECT sum(from_status <> to_status AND to_status = 'awaiting_human') AS handover,
            sum(reason LIKE 'pregate-veto:%') AS veto,
            (SELECT count(*) FROM judgments WHERE task_id = :id) AS judged
       FROM task_event WHERE task_id = :id`,
  ).get({ id: taskId }));
}

module.exports = {
  TENANT, REVIEWED_AT, CRIT, REF, bandTable, muted, mkHome, rmHome, criterion, threshold, state,
  flags, action, task, taskOnce, gate, readDb, executorLines, lastJudgment, vetoCounts,
};