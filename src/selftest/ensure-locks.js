'use strict';

/**
 * B 组的 `task ensure` 幂等建任务五锁 B48–B52（经 `dist-locks.js` 的 spread 链登记进 B 组）。
 * The B-group idempotent `task ensure` locks B48–B52, wired into group B through dist-locks.js.
 *
 * 为什么单独一份：五锁连同子进程夹具约 170 行，塞进 `cli-locks.js` 会过 300 行硬线；
 * 按 `gate-locks.js` / `concurrency-locks.js` 先例各占一份。
 * Why its own file: the five locks plus the subprocess fixtures run ~170 lines, which would
 * push cli-locks.js past the 300-line limit; it follows gate-locks.js / concurrency-locks.js.
 *
 * 契约：缺即建、在即返同一 id；幂等键是 (tenant, owner, idempotency_key) 三元组；建行只经
 * task-writer.createTask（事件先于行）；`--ts` / `--id` 显式拒 rc=2；`--payload-digest` 须为 sha256:<64 hex>。
 * Contract: create when missing, return the same id when present; the key is the
 * (tenant, owner, idempotency_key) triple; rows go through task-writer.createTask (event before row);
 * --ts / --id exit 2; --payload-digest must be sha256:<64 hex>.
 *
 * 为什么用子进程：`bin/s1a.js` 末尾 `process.exit` 不导出，进程内拿不到 rc；这条锁量的就是
 * 「用户敲命令拿到的退出码」，与 `cli-locks.js` B40 同口径。
 * Why a subprocess: bin/s1a.js exits without exporting, so the exit code a user gets is the only reading.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const f = require('./fixtures');

const BIN = path.join(__dirname, '..', '..', 'bin', 's1a.js');

/** 在指定家目录跑一次 CLI，回 rc / stdout / stderr / run once in a home, return rc and both streams */
function runIn(home, args) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', env: { ...process.env, S1A_HOME: home },
  });
  if (r.error) throw r.error;
  return { rc: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/** 建一个已迁移的临时家目录 / a migrated temp home for the ensure locks */
function ensureHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-selftest-ensure-'));
  const r = runIn(home, ['migrate']);
  if (r.rc !== 0) {
    fs.rmSync(home, { recursive: true, force: true });
    throw new Error(`ensure fixture migrate failed: rc=${r.rc}`);
  }
  return home;
}

/** ensure 的公共旗标前缀 / the common flag prefix for one ensure call */
const ENSURE = ['task', 'ensure'];
/** 把一次 ensure 的 --json 输出解析成 { id, inserted } / parse one --json ensure line */
function ensureJson(home, ...flags) {
  const r = runIn(home, [...ENSURE, ...flags, '--json']);
  let parsed = null;
  try { parsed = JSON.parse(r.out.trim().split('\n').at(-1)); } catch { parsed = null; }
  return { ...r, parsed };
}

/** 合规 digest 夹具值（B52 之前 B48/B49 用 `sha256:aaa`，形状校验落地后须给满 64 hex）/ a valid digest fixture */
const GOOD_DIGEST = `sha256:${'c'.repeat(64)}`;

/**
 * B48 ensure 幂等：首次 inserted=true 且 id 为 26 位 ULID；原样再跑 inserted=false 且 id 完全相同。
 * B48 ensure is idempotent: first call inserts a 26-char ULID id, the same call again returns that id.
 */
function b48(check) {
  const home = ensureHome();
  try {
    const flags = ['--tenant', 't1', '--owner', 'o1', '--idempotency-key', 'k1', '--domain', 'd1',
      '--acceptance-when', 'manual', '--payload-digest', GOOD_DIGEST, '--trigger-id', 'tr1'];
    const first = ensureJson(home, ...flags);
    const second = ensureJson(home, ...flags);
    const id = first.parsed && first.parsed.id;
    const ok = first.rc === 0 && second.rc === 0 && first.parsed && second.parsed
      && first.parsed.inserted === true && second.parsed.inserted === false
      && typeof id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) && second.parsed.id === id;
    const reading = `rc ${first.rc}/${second.rc} · inserted ${first.parsed && first.parsed.inserted}/${second.parsed && second.parsed.inserted} · same id=${second.parsed && second.parsed.id === id} · ulid26=${typeof id === 'string' && id.length === 26}`;
    return check.finish(ok ? reading : `${reading} (expected rc 0/0, inserted true/false, identical 26-char ULID)`, ok);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * B49 幂等键是三元组：换 owner 同 key ⇒ 新行 inserted=true；缺 --idempotency-key ⇒ rc=1、文案点名旗标、行数不变。
 * B49 the key is a triple: a different owner with the same key inserts; a missing
 * --idempotency-key exits 1, names the flag, and leaves the row count unchanged.
 */
function b49(check) {
  const home = ensureHome();
  const count = () => f.readDb({ S1A_HOME: home }, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
  try {
    const base = ['--tenant', 't1', '--idempotency-key', 'k1', '--domain', 'd1', '--payload-digest', GOOD_DIGEST];
    const a = ensureJson(home, ...base, '--owner', 'o1');
    const b = ensureJson(home, ...base, '--owner', 'o2');
    const before = count();
    const missing = runIn(home, [...ENSURE, '--tenant', 't1', '--owner', 'o1', '--domain', 'd1']);
    const after = count();
    const ok = a.rc === 0 && b.rc === 0 && a.parsed && b.parsed && a.parsed.inserted === true
      && b.parsed.inserted === true && a.parsed.id !== b.parsed.id
      && missing.rc === 1 && (missing.out + missing.err).includes('--idempotency-key') && before === 2 && after === 2;
    const reading = `owner o1/o2 inserted ${a.parsed && a.parsed.inserted}/${b.parsed && b.parsed.inserted} · distinct=${a.parsed && b.parsed && a.parsed.id !== b.parsed.id} · 缺 key rc=${missing.rc} 点名=${(missing.out + missing.err).includes('--idempotency-key')} · rows ${before}→${after}`;
    return check.finish(ok ? reading : `${reading} (expected two inserts with distinct ids, missing key rc=1 naming the flag, rows unchanged)`, ok);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * B50 事件先于行 + 缺省值：两任务恰两行 created 事件（trg_tasks_created_via_event 闸满足）；
 * 缺省 digest = sha256(tenant|owner|key)、trigger_id=manual、status=pending、actor=process:system。
 * B50 event before row plus defaults: two tasks have exactly two created events; the default
 * digest is sha256(tenant|owner|key), trigger_id manual, status pending, actor process:system.
 */
function b50(check) {
  const home = ensureHome();
  try {
    ensureJson(home, '--tenant', 't1', '--owner', 'o1', '--idempotency-key', 'k1', '--domain', 'd1');
    ensureJson(home, '--tenant', 't1', '--owner', 'o2', '--idempotency-key', 'k1', '--domain', 'd1');
    const row = f.readDb({ S1A_HOME: home }, (db) => ({
      tasks: db.prepare('SELECT count(*) AS n FROM tasks').get().n,
      created: db.prepare(`SELECT count(*) AS n FROM task_event WHERE reason = 'created'`).get().n,
      ...db.prepare(`SELECT t.status, t.trigger_id, t.acceptance_when, t.payload_digest, e.actor
                      FROM tasks t JOIN task_event e ON e.task_id = t.id WHERE t.owner = 'o1'`).get(),
    }));
    const expect = `sha256:${crypto.createHash('sha256').update('t1|o1|k1').digest('hex')}`;
    const ok = row.tasks === 2 && row.created === 2 && row.payload_digest === expect
      && row.trigger_id === 'manual' && row.status === 'pending' && row.actor === 'process:system';
    const reading = `tasks=${row.tasks} created=${row.created} · digest=${row.payload_digest === expect ? 'sha256(t|o|k)' : 'mismatch'} · trigger=${row.trigger_id} status=${row.status} actor=${row.actor}`;
    return check.finish(ok ? reading : `${reading} (expected 2 tasks, 2 created events, computed digest, manual/pending/process:system)`, ok);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * B51 写出口自管：`--ts` / `--id` 显式拒 rc=2（TS_NOT_WRITABLE / ID_NOT_WRITABLE），不落行；
 * `--status bogus` 走 createTask 的 CHECK 违例 ⇒ rc=2 不落行；非 json 输出 `<id> created` / `<id> exists`。
 * B51 the writer owns ts and id: --ts and --id exit 2 with no row, an unknown --status hits the
 * CHECK constraint and exits 2 with no row, and plain output reads `<id> created` / `<id> exists`.
 */
function b51(check) {
  const home = ensureHome();
  const rows = () => f.readDb({ S1A_HOME: home }, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
  try {
    const base = ['--tenant', 't1', '--owner', 'o1', '--idempotency-key', 'k1', '--domain', 'd1'];
    const ts = runIn(home, [...ENSURE, ...base, '--ts', '2020-01-01T00:00:00.000Z']);
    const withId = runIn(home, [...ENSURE, ...base, '--id', '01MAPCH00000000000000000000']);
    const bad = runIn(home, [...ENSURE, ...base, '--status', 'bogus']);
    const zero = rows();
    const plain = runIn(home, [...ENSURE, ...base]);
    const again = runIn(home, [...ENSURE, ...base]);
    const ok = ts.rc === 2 && ts.out.includes('TS_NOT_WRITABLE') && withId.rc === 2 && withId.out.includes('ID_NOT_WRITABLE')
      && bad.rc === 2 && zero === 0 && plain.rc === 0 && /^[0-9A-Z]{26} created\n$/.test(plain.out)
      && again.rc === 0 && again.out.trim().endsWith(' exists') && again.out.split(' ')[0] === plain.out.split(' ')[0];
    const reading = `--ts rc=${ts.rc} · --id rc=${withId.rc} · --status bogus rc=${bad.rc} rows=${zero} · plain="${plain.out.trim()}" · again="${again.out.trim()}"`;
    return check.finish(ok ? reading : `${reading} (expected rc 2/2/2 with 0 rows, then "<id> created" and "<id> exists")`, ok);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * B52 `--payload-digest` 形状校验（S2 S-3）：非 `sha256:` + 64 hex ⇒ rc=1、文案点名旗标、不落行；
 * 四种坏形态（md5 前缀 / 63 位 / 大写 / 无前缀）全拒；合规值与缺省值照常落行。
 * B52 digest shape check: anything but sha256: plus 64 lowercase hex exits 1, names the flag,
 * and lands no row; a valid value or the default still lands.
 */
function b52(check) {
  const home = ensureHome();
  const rows = () => f.readDb({ S1A_HOME: home }, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);
  try {
    const base = ['--tenant', 't1', '--owner', 'o1', '--domain', 'd1'];
    const bad = ['md5:abc', 'sha256:abc', `sha256:${'a'.repeat(63)}`, `sha256:${'A'.repeat(64)}`, 'a'.repeat(64)];
    const results = bad.map((digest, i) => runIn(home, [...ENSURE, ...base, '--idempotency-key', `bad-${i}`, '--payload-digest', digest]));
    const afterBad = rows();
    const good = ensureJson(home, ...base, '--idempotency-key', 'good', '--payload-digest', GOOD_DIGEST);
    const dflt = ensureJson(home, ...base, '--idempotency-key', 'dflt');
    const stored = f.readDb({ S1A_HOME: home }, (db) => db.prepare(`SELECT payload_digest AS d FROM tasks WHERE idempotency_key = 'good'`).get().d);
    const allRejected = results.every((r) => r.rc === 1 && r.out.includes('--payload-digest 须为 sha256:<64 hex>'));
    const ok = allRejected && afterBad === 0 && good.rc === 0 && good.parsed && good.parsed.inserted === true
      && stored === GOOD_DIGEST && dflt.rc === 0 && dflt.parsed && dflt.parsed.inserted === true;
    const reading = `坏形态 rc=${results.map((r) => r.rc).join('/')} rows=${afterBad} · 合规 rc=${good.rc} stored=${stored === GOOD_DIGEST} · 缺省 rc=${dflt.rc}`;
    return check.finish(ok ? reading : `${reading} (expected five rc=1 with 0 rows, then valid and default both insert)`, ok);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = [
  { id: 'B48', run: b48 }, { id: 'B49', run: b49 }, { id: 'B50', run: b50 },
  { id: 'B51', run: b51 }, { id: 'B52', run: b52 },
];
