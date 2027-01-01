'use strict';

/**
 * 任务写入的唯一出口。/ The single write path for tasks.
 *
 * 三条纪律：
 *  1. 状态迁移只能经 `transition()`：event 行与 tasks 的 UPDATE 在同一事务内，
 *     trigger 拒 UPDATE 时事务回滚，事件行不残留。
 *  2. `judgments` 只经 `insertJudgment()` 追加，永不更新或删除。
 *  3. 对外只导出 createTask / insertJudgment / setCompressionDigest / setResult / transition /
 *     recordEvent / transferAssignee，不暴露裸 updateStatus。
 *
 * Rules: status changes go through transition() only (event + UPDATE in one transaction, so a
 * rejected UPDATE leaves no event row); judgments are append-only via insertJudgment(); non-transition
 * traces go through recordEvent(); assignee changes go through transferAssignee() (the only place `hops` grows).
 */

const crypto = require('node:crypto');
const { openDb } = require('./migrate');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 时间有序 ID（48 位毫秒 + 80 位随机），仿 ULID / time-ordered id, ULID-like */
function ulid(now = Date.now()) {
  let time = '';
  let rest = now;
  for (let i = 0; i < 10; i += 1) {
    time = CROCKFORD[rest % 32] + time;
    rest = Math.floor(rest / 32);
  }
  let tail = '';
  for (let i = 0; i < 16; i += 1) tail += CROCKFORD[crypto.randomInt(32)];
  return time + tail;
}

/** 严格单调时间戳：t = max(now, OLD.updated_at + 1ms)，同一毫秒连做两次迁移仍满足 trigger 的 ts > OLD.updated_at。
 * Strictly monotonic stamp so back-to-back transitions never trip the trigger. */
function nextStamp(updatedAt, now = Date.now()) {
  const old = Date.parse(updatedAt);
  const floor = Number.isNaN(old) ? now : old + 1;
  return new Date(Math.max(now, floor)).toISOString();
}

/**
 * 建任务（幂等：撞 UNIQUE 视为已存在）/ create a task; a UNIQUE hit means "already there".
 *
 * 两种「没插进去」必须分开（`INSERT OR IGNORE` 会把两者都吞成 changes=0）：
 *   幂等命中 = UNIQUE(tenant_id, owner, idempotency_key) 撞键 → 返回 {id: 原行 id, inserted: false}
 *   参数非法 = CHECK 违例（status 不在九态枚举等）→ SQLite 抛 SqliteError，本函数不 catch，向上抛
 * Two ways to "not insert" must not share one false: a UNIQUE hit is idempotent and
 * returns the existing id; a CHECK violation is a caller bug and throws.
 */
function createTask(input) {
  const db = openDb(input.env);
  const now = input.now || new Date().toISOString();
  const id = input.id || ulid(Date.parse(now) || Date.now());
  try {
    // 建任务与初始事件同一事务，顺序是「先事件、后任务行」：`trg_tasks_created_via_event` 要求
    // 诞生事件先在库里，否则一条裸 INSERT 就能凭空造一条 done 任务。
    // Task row and its initial event land in one transaction, event first: the creation
    // gate requires the event to exist before the row, so nothing appears event-less.
    // BEGIN IMMEDIATE 而非缺省 DEFERRED：幂等「先 SELECT 后 INSERT」，DEFERRED 下两连接各持读锁
    // 再同时升级写锁——读升写死锁型 BUSY 不受 busy_timeout 保护。一进门拿 RESERVED 锁，后到者在 BEGIN 排队。
    // BEGIN IMMEDIATE, not DEFERRED: concurrent read-to-write upgrades deadlock past busy_timeout;
    // taking RESERVED up front makes the later writer queue at BEGIN and see the committed row.
    const create = db.transaction(() => {
      // 幂等命中先查后写：同键已存在就返回原 id，不靠 OR IGNORE 的 changes=0 猜。
      // Idempotency is a lookup, not a guess from changes=0.
      const existing = db.prepare(
        `SELECT id FROM tasks WHERE tenant_id = ? AND owner = ? AND idempotency_key = ?`,
      ).get(input.tenantId, input.owner, input.idempotencyKey);
      if (existing) return { id: existing.id, inserted: false };
      db.prepare(
        `INSERT INTO task_event (id, task_id, from_status, to_status, actor, reason, ts)
         VALUES (?, ?, NULL, ?, ?, 'created', ?)`,
      ).run(ulid(Date.parse(now) || Date.now()), id, input.status || 'pending',
        input.actor || 'process:system', now);
      // 裸 INSERT：CHECK 违例由 SQLite 抛出，不吞；单行成功 `changes` 必为 1，失败不会走到下一行。
      // Bare INSERT so a CHECK violation throws instead of being swallowed; one row
      // either lands (changes === 1) or throws, so there is no third outcome to branch on.
      db.prepare(
        `INSERT INTO tasks (id, tenant_id, idempotency_key, status, domain, owner,
           hops, acceptance_when, payload_digest, trigger_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      ).run(
        id, input.tenantId, input.idempotencyKey, input.status || 'pending',
        input.domain, input.owner, input.acceptanceWhen || 'manual',
        input.payloadDigest, input.triggerId, now, now,
      );
      return { id, inserted: true };
    });
    return create.immediate();
  } finally {
    db.close();
  }
}

/** 追加一条判定 / append one judgment row
 *
 * 时间戳由写出口自己打：调用方传 `ts` 即拒（`TS_NOT_WRITABLE`），不落行。
 * 此前 `ts: judgment.ts || now` 接受回填——`judgments` 只有 NO_UPDATE / NO_DELETE 闸，
 * 一条 2020 的判定写进去之后闸不让改也不让删，历史被伪造且不可纠正。生产调用点无一传 ts。
 * The stamp belongs to the writer: a caller-supplied ts is refused with no row. */
function insertJudgment(judgment) {
  if (judgment.ts !== undefined) throw Object.assign(new Error('insertJudgment 不接受调用方 ts：时间戳由写出口打，回填账本被拒'), { code: 'TS_NOT_WRITABLE' });
  const db = openDb(judgment.env);
  const id = judgment.id || ulid();
  try {
    db.prepare(
      `INSERT INTO judgments (id, ts, tenant_id, task_id, session_id, criterion_id,
         criterion_version, primitive, probability, action, verdict, threshold_state,
         threshold_table_version, weights_sha, evidence_digest, object_ref, action_ref, provider,
         compression)
       VALUES (@id, @ts, @tenant_id, @task_id, @session_id, @criterion_id,
         @criterion_version, @primitive, @probability, @action, @verdict, @threshold_state,
         @threshold_table_version, @weights_sha, @evidence_digest, @object_ref, @action_ref,
         @provider, @compression)`,
    ).run({
      id,
      ts: new Date().toISOString(),
      tenant_id: judgment.tenantId,
      task_id: judgment.taskId,
      session_id: judgment.sessionId || null,
      criterion_id: judgment.criterionId,
      criterion_version: judgment.criterionVersion,
      primitive: judgment.primitive || null,
      probability: judgment.probability == null ? null : JSON.stringify(judgment.probability),
      action: judgment.action,
      verdict: judgment.verdict,
      threshold_state: judgment.thresholdState || null,
      threshold_table_version: judgment.thresholdTableVersion ?? null,
      weights_sha: judgment.weightsSha || null,
      evidence_digest: judgment.evidenceDigest || null,
      object_ref: judgment.objectRef || null,
      action_ref: judgment.actionRef || null,
      provider: judgment.provider || null,
      compression: judgment.compression == null ? null : JSON.stringify(judgment.compression),
    });
    return id;
  } finally {
    db.close();
  }
}

/**
 * 终态清单：进了就不出。/ Terminal statuses: once in, never out.
 *
 * 按调用图定，不按状态名猜：`done` / `failed` / `cancelled` 三者在产品路径上没有任何出边。
 * `delegated` 是中间态（委派后等对方结果），不在表里 —— 封了它委派回流就断。
 * Derived from the call graph, not the names: done / failed / cancelled have no outgoing
 * edge in product code. `delegated` is a mid-state waiting on the delegate, so it is not terminal.
 *
 * 此前 `transition()` 只拒「同值」，`done → pending` 完全合法且留一行自洽的事件 ——
 * 已结算的任务被悄悄拉回队列，审计链看不出来。
 * transition() used to reject only same-value writes, so a settled task could be re-queued
 * and leave a self-consistent event row behind.
 */
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);

/**
 * 状态迁移：插事件 + 改任务，同一事务；trigger 拒则整体回滚。
 * Status transition: insert the event and update the task in one transaction;
 * if the trigger rejects the UPDATE, everything rolls back and no event survives.
 * 时间戳由写出口打：传 `ts` 即拒（`TS_NOT_WRITABLE`），同 insertJudgment/recordEvent 口径，不留行。
 */
function transition(taskId, toStatus, options = {}) {
  if (options.ts !== undefined) throw Object.assign(new Error('transition 不接受调用方 ts：时间戳由写出口打，回填迁移被拒'), { code: 'TS_NOT_WRITABLE' });
  const db = openDb(options.env);
  try {
    return db.transaction(() => {
      const row = db.prepare('SELECT status, updated_at FROM tasks WHERE id = ?').get(taskId);
      if (!row) throw new Error(`task not found: ${taskId}`);
      // 同值不算迁移 —— 先短路，避免落一行 from=to 的假事件。
      // A same-status write is not a transition; short-circuit before any INSERT.
      if (row.status === toStatus) throw new Error(`same status: ${taskId} is already ${toStatus}`);
      // 终态只进不出：判在 INSERT 之前，被拒时不留任何事件行。
      // Terminal states are one-way: check before the INSERT so a rejection leaves no event row.
      if (TERMINAL_STATUSES.has(row.status)) {
        const err = new Error(`terminal status: ${taskId} is ${row.status} and cannot move to ${toStatus}`);
        err.code = 'TERMINAL_STATUS';
        throw err;
      }
      const ts = nextStamp(row.updated_at);
      db.prepare(
        `INSERT INTO task_event (id, task_id, from_status, to_status, actor, reason, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(ulid(), taskId, row.status, toStatus,
        options.actor || 'process:s1a', options.reason || null, ts);
      db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
        .run(toStatus, ts, taskId);
      return { id: taskId, from: row.status, to: toStatus, ts };
    })();
  } finally {
    db.close();
  }
}

/**
 * 写压缩摘要 hash：`compression_digest` 不是状态列，不进 `task_event`。
 * 只在 `digest` 态调用；`keep` / `ref` / `drop` 不写。
 * Store the compression digest. It is not a status column, so no task_event is written,
 * and it is only set in the digest state.
 */
function setCompressionDigest(taskId, digest, options = {}) {
  const db = openDb(options.env);
  try {
    const info = db.prepare('UPDATE tasks SET compression_digest = ? WHERE id = ?').run(digest, taskId);
    if (info.changes !== 1) throw new Error(`task not found: ${taskId}`);
    return digest;
  } finally {
    db.close();
  }
}

/**
 * 写结构化结果：`result` 不是状态列，不进 `task_event`，也不得裸写。
 * Store the structured result. It is not a status column, so no task_event is written.
 */
function setResult(taskId, result, options = {}) {
  const db = openDb(options.env);
  try {
    const payload = typeof result === 'string' ? result : JSON.stringify(result);
    const info = db.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(payload, taskId);
    if (info.changes !== 1) throw new Error(`task not found: ${taskId}`);
    return payload;
  } finally {
    db.close();
  }
}

/**
 * 转派：改 `assignee` 的**唯一**写出口，`hops` 同步 +1。
 * Transfer: the one write path for `assignee`; `hops` grows by one with it.
 *
 * `hops` 此前没有产品写口（只有 doctor 探针与 D 组夹具在 SAVEPOINT 里裸写），
 * 于是二跳闸 `hops >= max` 在产品路径上恒不成立 —— 守卫是死码。现在转派即计数：
 * 判据链切档（`gate/deciders/chain.js`）走这里，`hops` 才真的随转派增。
 * `hops` had no product write path at all, so the two-hop gate could never fire;
 * a transfer now counts, and the chain switch goes through here.
 *
 * 两条纪律：
 *  1. 同名不算转派：`assignee` 没变就不加 `hops`（否则 `trg_tasks_hops_on_transfer`
 *     会以「hops 增而 assignee 未变」拒掉整条写入）。
 *  2. 只改 `assignee` 与 `hops`：`assignee` 不是状态列，不进 `task_event`。
 * Same name is not a transfer, so `hops` stays put; only `assignee` and `hops` are written.
 */
function transferAssignee(taskId, assignee, options = {}) {
  const name = String(assignee === undefined || assignee === null ? '' : assignee).trim();
  if (name === '') throw new Error('transferAssignee needs an assignee');
  const db = options.db || openDb(options.env);
  const owns = !options.db;
  try {
    return db.transaction(() => {
      const row = db.prepare('SELECT assignee, hops FROM tasks WHERE id = ?').get(taskId);
      if (!row) throw new Error(`task not found: ${taskId}`);
      if (row.assignee === name) {
        return { id: taskId, from: row.assignee, to: name, hops: row.hops, transferred: false };
      }
      db.prepare('UPDATE tasks SET assignee = ?, hops = hops + 1 WHERE id = ?').run(name, taskId);
      return { id: taskId, from: row.assignee, to: name, hops: row.hops + 1, transferred: true };
    })();
  } finally {
    if (owns) db.close();
  }
}

/**
 * 非迁移留痕：状态不变，`from_status = to_status = 当前状态`，`reason` 必填。
 * 前门控 veto 属于「拦下但没搬状态」，`transition()` 会以「同值迁移」拒绝它——
 * 这一类事件只能走这里：既不留假迁移，也不让拦截变成无痕。
 * A non-transition trace: from = to = the current status, reason mandatory. A pre-gate veto
 * blocks without moving the task, which transition() rejects; this path keeps the veto visible.
 */
function recordEvent(taskId, options = {}) {
  if (options.ts !== undefined) throw Object.assign(new Error('recordEvent 不接受调用方 ts：时间戳由写出口打，回填留痕被拒'), { code: 'TS_NOT_WRITABLE' });
  const db = openDb(options.env);
  try {
    return db.transaction(() => {
      const reason = String(options.reason || '').trim();
      if (reason === '') throw new Error('recordEvent needs a reason');
      const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
      if (!row) throw new Error(`task not found: ${taskId}`);
      const id = ulid();
      db.prepare(
        `INSERT INTO task_event (id, task_id, from_status, to_status, actor, reason, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, taskId, row.status, row.status,
        options.actor || 'process:s1a', reason, new Date().toISOString());
      return id;
    })();
  } finally {
    db.close();
  }
}

module.exports = {
  createTask, insertJudgment, setCompressionDigest, setResult, transition, recordEvent, transferAssignee,
  // 终态清单只读导出：锁与文档引同一常量，不各抄一份 / read-only, so locks cite one source
  TERMINAL_STATUSES,
};
