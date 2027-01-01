-- sofagent-s1a schema v1
-- 六表（列名逐字冻结，禁增删）/ Six tables, column names frozen verbatim.
-- 判据正文表不建：判据 schema 正本不在本仓。/ No criteria table: its schema lives outside this repo.
-- 连接级 pragma 在 migrate.js 里设，DDL 保持纯建表。/ Connection pragmas live in migrate.js.

-- ① tasks：任务即账本单位，19 列 / Task = unit of account, 19 columns
CREATE TABLE IF NOT EXISTS tasks (
  id                 TEXT    PRIMARY KEY NOT NULL,   -- ULID，时间有序 / time-ordered
  tenant_id          TEXT    NOT NULL,               -- 租户埋点 / tenant scoping
  idempotency_key    TEXT    NOT NULL,
  status             TEXT    NOT NULL CHECK (status IN (
                       'pending','running','awaiting_human','awaiting_decision',
                       'blocked','done','failed','cancelled','delegated')),
  domain             TEXT    NOT NULL,
  owner              TEXT    NOT NULL,
  assignee           TEXT,                           -- ai_node_registry.id 或 human open_id
  hops               INTEGER NOT NULL DEFAULT 0,     -- 转派层数，只随转派增 / transfer depth
  parent_id          TEXT,
  blocked_by         TEXT,                           -- JSON 数组 / JSON array
  acceptance_when    TEXT    NOT NULL,               -- 机器可判完成条件 / machine-checkable done
  payload_digest     TEXT    NOT NULL,               -- sha256(原始请求) / sha256(raw request)
  trigger_id         TEXT    NOT NULL,
  object_ref         TEXT,                           -- Ontology 对象 ID / ontology object id
  deadline           TEXT,
  result             TEXT,                           -- 结构化结果 JSON / JSON result
  compression_digest TEXT,
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  CONSTRAINT ux_tasks_idem UNIQUE (tenant_id, owner, idempotency_key)
);

-- ② judgments：判定记录，只追加不改，22 列 / Append-only judgment records, 22 columns
CREATE TABLE IF NOT EXISTS judgments (
  id                      TEXT    PRIMARY KEY NOT NULL,
  ts                      TEXT    NOT NULL,
  tenant_id               TEXT    NOT NULL,
  task_id                 TEXT    NOT NULL,
  session_id              TEXT,
  criterion_id            TEXT    NOT NULL,
  criterion_version       TEXT    NOT NULL,
  primitive               TEXT,                       -- noul / choice / score
  probability             TEXT,                       -- dist JSON
  action                  TEXT    NOT NULL CHECK (action IN ('self_answer','local','escalate','ask')),
  verdict                 TEXT    NOT NULL CHECK (verdict IN ('pass','abstain')),
  threshold_state         TEXT,
  threshold_table_version INTEGER,                    -- provisional 期可 NULL / nullable
  weights_sha             TEXT,
  evidence_digest         TEXT,
  outcome_label           TEXT,
  outcome_at              TEXT,
  object_ref              TEXT,
  action_ref              TEXT,                       -- 业务动作 ID，非路由四值 / business action
  provider                TEXT,
  compression             TEXT,
  escalation_outcome      TEXT,
  -- abstain ⟺ ask：verdict='abstain' 当且仅当 action='ask'（H8' 只加 CHECK，不加列）
  CHECK ((action = 'ask') = (verdict = 'abstain'))
);

-- ③ ai_node_registry：执行体注册表，8 列 / Executor registry, 8 columns
CREATE TABLE IF NOT EXISTS ai_node_registry (
  id                TEXT    PRIMARY KEY NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN ('ai','human')),
  provider          TEXT,
  endpoint          TEXT,
  capability_vector TEXT,                             -- JSON
  max_concurrency   INTEGER,
  healthy           INTEGER,
  last_seen         TEXT
);

-- ④ task_event：状态机留痕，只追加，7 列 / Status transition log, append-only, 7 columns
CREATE TABLE IF NOT EXISTS task_event (
  id          TEXT PRIMARY KEY NOT NULL,
  task_id     TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT,
  reason      TEXT,
  ts          TEXT NOT NULL
);

-- ⑤ thresholds：十档 → 动作映射，7 列 / Ten-band to action map, 7 columns
CREATE TABLE IF NOT EXISTS thresholds (
  id          TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  value       TEXT    NOT NULL,                       -- {band_0..band_9: action}
  reviewed_at TEXT,
  rejected_at TEXT,
  retired_at  TEXT,
  tenant_id   TEXT    NOT NULL,
  PRIMARY KEY (id, version),
  CHECK (reviewed_at IS NULL OR rejected_at IS NULL)
);

-- ⑥ criteria_state：判据生命周期，7 列 / Criterion lifecycle, 7 columns
CREATE TABLE IF NOT EXISTS criteria_state (
  criterion_id   TEXT    NOT NULL,
  version        TEXT    NOT NULL,                    -- 可为 1.1 形态 / may be "1.1"
  threshold_state TEXT   NOT NULL CHECK (threshold_state IN (
                    'provisional','derived','suspended','archived')),
  is_current     INTEGER NOT NULL,                    -- 1 = 当前指针行 / current pointer row
  count_reset_at TEXT,
  cooldown_until TEXT,
  updated_at     TEXT    NOT NULL,
  PRIMARY KEY (criterion_id, version)
);

-- 四个索引 / Four indexes
CREATE INDEX IF NOT EXISTS ix_tasks_status_updated ON tasks (status, updated_at);
CREATE INDEX IF NOT EXISTS ix_task_event_task_ts   ON task_event (task_id, ts);
CREATE INDEX IF NOT EXISTS ix_judgments_task_ts    ON judgments (task_id, ts);
-- 同一判据至多一行 is_current=1，靠局部唯一索引硬保证 / at most one current row
CREATE UNIQUE INDEX IF NOT EXISTS ux_criteria_current ON criteria_state (criterion_id)
  WHERE is_current = 1;

-- 约束①：状态迁移只走 task_event（同事务内，事件时间须落在新旧 updated_at 之间）
-- Constraint 1: status changes only via task_event written in the same transaction.
CREATE TRIGGER IF NOT EXISTS trg_tasks_status_via_event
BEFORE UPDATE OF status ON tasks
WHEN NOT EXISTS (
  SELECT 1 FROM task_event
   WHERE task_id     = OLD.id
     AND from_status = OLD.status
     AND to_status   = NEW.status
     AND strftime('%Y-%m-%dT%H:%M:%fZ', ts) >  strftime('%Y-%m-%dT%H:%M:%fZ', OLD.updated_at)
     AND strftime('%Y-%m-%dT%H:%M:%fZ', ts) <= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at)
)
BEGIN
  SELECT RAISE(ABORT, 'tasks.status change requires a task_event row in the same transaction');
END;

-- 约束①补口：updated_at 单调不倒拨。状态闸只守 `UPDATE OF status`——status 不动、单独把 updated_at 往回写
-- 不触发它（S2 j-L1 实测：有 permit 的连接 `UPDATE tasks SET updated_at=<过去>` 裸过）。
-- updated_at 是事件窗口的右端点：它被倒拨，之后所有「事件落在 (OLD, NEW] 窗口」的判定都建立在被改写的锚点上。
-- 本闸只要求 NEW >= OLD（允许相等：同毫秒多次非状态写入合法）；前进方向不限、与业务时间无关。
-- 比较用 `julianday()` 数值比：updated_at 是 strftime 文本，跨月长度不等时字典序 ≠ 时序
-- （`25-12-31t23:59:59.999z` > `26-01-01t00:00:00.000z` 按字典序为真），字符串比较会把合法前进误拒。
-- 非 ISO 串 `julianday()` 解析得 NULL，NULL 比较为 NULL ⇒ WHEN 假 ⇒ 不拒；故 NULL 本身入析取集，
-- 解不出的时间戳一律拒写（fail-closed），不给「写个怪格式绕过单调闸」留门。
-- Constraint 1b: updated_at never moves backwards; the status gate only fires on UPDATE OF status.
-- A timestamp julianday() cannot parse is NULL, and NULL comparisons never reject, so NULL
-- itself is a reject reason.
CREATE TRIGGER IF NOT EXISTS trg_tasks_updated_at_monotonic
BEFORE UPDATE OF updated_at ON tasks
WHEN julianday(NEW.updated_at) IS NULL OR julianday(OLD.updated_at) IS NULL
  OR julianday(NEW.updated_at) < julianday(OLD.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'tasks.updated_at must not move backwards');
END;

-- 约束①补口：状态闸的事件窗口右端点不得是倒拨后的值。状态迁移合法时 updated_at 必须前进——
-- 同一次 UPDATE 里 `NEW.updated_at <= OLD.updated_at` 即拒（事件 ts 无法落在空窗口）。同用 julianday 数值比，
-- 解不出（NULL）同样拒。
-- Constraint 1c: a status change must advance updated_at; an unparseable stamp is refused too.
CREATE TRIGGER IF NOT EXISTS trg_tasks_status_advances_updated_at
BEFORE UPDATE OF status ON tasks
WHEN julianday(NEW.updated_at) IS NULL OR julianday(OLD.updated_at) IS NULL
  OR julianday(NEW.updated_at) <= julianday(OLD.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'tasks.status change must advance updated_at');
END;

-- 约束②：judgments 只追加不改（UPDATE + DELETE 各一个 trigger 对象）
-- Constraint 2: judgments are append-only（one trigger for UPDATE, one for DELETE）.
CREATE TRIGGER IF NOT EXISTS trg_judgments_no_update
BEFORE UPDATE ON judgments
BEGIN
  SELECT RAISE(ABORT, 'judgments is append-only: UPDATE rejected');
END;

CREATE TRIGGER IF NOT EXISTS trg_judgments_no_delete
BEFORE DELETE ON judgments
BEGIN
  SELECT RAISE(ABORT, 'judgments is append-only: DELETE rejected');
END;

-- 判定行写出口闸（INSERT 面）：no_update / no_delete / no_overwrite 只管改旧行与撞主键，
-- 裸连接插一条全新 id 此前放行。与 task_event / thresholds 同式：无 permit 的连接落不了判定行。
-- Writer guard on the INSERT face: a raw connection cannot append a brand-new judgment row.
CREATE TRIGGER IF NOT EXISTS trg_judgments_writer_guard_insert
BEFORE INSERT ON judgments
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'judgments rows may only be inserted through the s1a writer');
END;

-- 约束③：hops 只随转派增（同 assignee 不许加 hops，也不许减）
-- Constraint 3: hops only grows together with a transfer (assignee change).
CREATE TRIGGER IF NOT EXISTS trg_tasks_hops_on_transfer
BEFORE UPDATE OF hops ON tasks
WHEN NEW.hops < OLD.hops
  OR (NEW.hops > OLD.hops AND NEW.assignee IS OLD.assignee)
BEGIN
  SELECT RAISE(ABORT, 'tasks.hops may only grow together with an assignee change');
END;

-- 约束①补口（INSERT 路径）：`REPLACE` / `INSERT OR REPLACE` 走「删旧行 + 插新行」，
-- 默认不触发 DELETE 触发器，也不触发 `BEFORE UPDATE OF status`，于是 v1 这两条 UPDATE 闸
-- 对 REPLACE 完全失效：一条 REPLACE 就能无事件把 status 改成 done、把 hops 清零。
-- v6/v8 给 thresholds / judgments 补的正是同款「行存在即拒写」，tasks 一直没补。
-- 唯一键换血：除同 id 外，撞 `UNIQUE(tenant_id, owner, idempotency_key)` 也算行已存在——
-- 用新 id 撞复合键会把已 done 的旧行整行删掉、落一条 pending/hops=0 新行，两道 INSERT
-- 闸只按 `id = NEW.id` 查时漏这一面。BEFORE INSERT 在冲突消解前触发，旧行仍可见。
-- The INSERT-side gap: REPLACE deletes then inserts; the composite unique key, not just the
-- primary id, identifies an existing row — a new id colliding on (tenant_id, owner,
-- idempotency_key) must be rejected the same way.
CREATE TRIGGER IF NOT EXISTS trg_tasks_no_overwrite
BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM tasks WHERE id = NEW.id)
   OR EXISTS (SELECT 1 FROM tasks
     WHERE tenant_id = NEW.tenant_id AND owner = NEW.owner AND idempotency_key = NEW.idempotency_key)
BEGIN
  SELECT RAISE(ABORT, 'tasks rows are not overwritable: row exists, REPLACE rejected');
END;

-- 约束③补口（INSERT 路径）：hops 的「只随转派增」在 INSERT 侧同样成立。
-- 旧行在冲突消解之前仍然可见，所以 REPLACE 的 hops 变小 / 同 assignee 变大在此被拒。
-- The hops rule on the INSERT path too; the old row is still visible before conflict
-- resolution, so a REPLACE that shrinks hops or grows them under one assignee is rejected.
CREATE TRIGGER IF NOT EXISTS trg_tasks_hops_on_insert
BEFORE INSERT ON tasks
WHEN EXISTS (
  SELECT 1 FROM tasks
   WHERE id = NEW.id
     AND (NEW.hops < tasks.hops
          OR (NEW.hops > tasks.hops AND NEW.assignee IS tasks.assignee))
)
BEGIN
  SELECT RAISE(ABORT, 'tasks.hops may only grow together with an assignee change');
END;

-- 约束①补口（诞生路径）：任务行不得无事件诞生——建任务必须同事务先落一条
-- `from_status IS NULL` 的 created 事件，否则一条裸 INSERT 就能凭空造一条 done 任务。
-- 正常路径（task-writer.createTask）与导入（export/restore）都是「先事件、后任务行」。
-- 不比 `to_status = NEW.status`：导入的是**已经迁移过**的任务行，当前状态早已不是诞生态。
-- A task row may not be born event-less; the creation event lands first, then the row.
CREATE TRIGGER IF NOT EXISTS trg_tasks_created_via_event
BEFORE INSERT ON tasks
WHEN NOT EXISTS (
  SELECT 1 FROM task_event
   WHERE task_id = NEW.id AND from_status IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'tasks row requires a creation task_event row in the same transaction');
END;

-- 约束①补口（删除路径）：tasks 行不可删。judgments / thresholds 早有 no_delete，tasks 没有，
-- 于是「裸 DELETE + 重插一行 done」可以整行换血。正常路径从不删任务行（建任务只增）。
-- Tasks rows are not deletable: judgments and thresholds already had a no_delete gate, so a
-- bare DELETE plus a re-insert could swap a whole row. No legitimate path deletes a task.
CREATE TRIGGER IF NOT EXISTS trg_tasks_no_delete
BEFORE DELETE ON tasks
BEGIN
  SELECT RAISE(ABORT, 'tasks rows are not deletable: DELETE rejected');
END;

-- 写出口闸（UPDATE 面）：tasks 此前只有 status / updated_at / hops 三道列闸，非状态列
-- （tenant_id / assignee / result / payload_digest …）裸连接可直接 UPDATE。本闸与附属
-- 六表十八道闸同式：只有经 openDb() 打开、注册了 `s1a_writer_permit()` 的连接能改 tasks 行。
-- Writer guard on the UPDATE face: raw connections have no s1a_writer_permit(), so a bare
-- UPDATE to any non-status column is aborted before it touches the row.
CREATE TRIGGER IF NOT EXISTS trg_tasks_writer_guard_update
BEFORE UPDATE ON tasks
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'tasks rows may only be updated through the s1a writer');
END;

-- 诞生列冻结：身份 / 绑定列落库后不可改。写出口方法只动 status / updated_at / assignee /
-- hops / result / compression_digest；其余列在 INSERT 时定型，后续 UPDATE 一律拒。
-- OF 列举冻结列，body 的 WHERE 逐列比 OLD/NEW（NULL 安全 `IS NOT`），任一被改即拒。
-- Birth-column freeze: identity and binding columns are fixed at insert; the writer methods
-- only touch status, updated_at, assignee, hops, result and compression_digest.
CREATE TRIGGER IF NOT EXISTS trg_tasks_immutable_freeze
BEFORE UPDATE OF tenant_id, owner, idempotency_key, domain, acceptance_when,
  payload_digest, trigger_id, object_ref, deadline, parent_id, blocked_by, created_at ON tasks
BEGIN
  SELECT RAISE(ABORT, 'tasks birth columns are immutable after insert')
  WHERE NEW.tenant_id IS NOT OLD.tenant_id
     OR NEW.owner IS NOT OLD.owner
     OR NEW.idempotency_key IS NOT OLD.idempotency_key
     OR NEW.domain IS NOT OLD.domain
     OR NEW.acceptance_when IS NOT OLD.acceptance_when
     OR NEW.payload_digest IS NOT OLD.payload_digest
     OR NEW.trigger_id IS NOT OLD.trigger_id
     OR NEW.object_ref IS NOT OLD.object_ref
     OR NEW.deadline IS NOT OLD.deadline
     OR NEW.parent_id IS NOT OLD.parent_id
     OR NEW.blocked_by IS NOT OLD.blocked_by
     OR NEW.created_at IS NOT OLD.created_at;
END;

-- 事件行的写出口闸：状态闸只验「有没有匹配的 task_event 行」，不验那行是谁写的，
-- 于是「伪造一条事件 + 裸 UPDATE」就能改状态。只有经 openDb() 打开的连接才注册
-- `s1a_writer_permit()`；裸连接调不到该函数，本 trigger 直接报错，伪造事件落不了库。
-- The event log is writable only through the s1a writer: a raw connection has no
-- `s1a_writer_permit()`, so a forged event row cannot be planted at all.
-- 只守 INSERT 不够：裸连接能改旧行的 from/to/ts（洗历史）或整行 DELETE（抹审计痕迹），
-- 后者还让状态闸因「无匹配事件」误拒合法迁移。INSERT / UPDATE / DELETE 三面同闸。
-- Guard INSERT, UPDATE and DELETE alike: editing or deleting an existing row
-- rewrites or erases audit history just as effectively as planting one.
CREATE TRIGGER IF NOT EXISTS trg_task_event_writer_guard
BEFORE INSERT ON task_event
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'task_event rows may only be written through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_task_event_writer_guard_update
BEFORE UPDATE ON task_event
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'task_event rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_task_event_writer_guard_delete
BEFORE DELETE ON task_event
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'task_event rows may only be deleted through the s1a writer');
END;

-- 判据状态表的写出口闸：`criteria_state` 被裸 DELETE 后，已注册的 derived 判据变「未注册」，
-- 门控 fail-closed 转 `ask`——旧口径会把 ask 洗成 pass。指针翻转（criteria-set.pin）经 openDb，不受影响。
-- Criteria state rows are writer-only: a raw DELETE unregisters a derived criterion and
-- the gate fails closed to ask; the old local/pass path would have washed ask into pass.
-- Pin flips go through openDb.
CREATE TRIGGER IF NOT EXISTS trg_criteria_state_writer_guard_insert
BEFORE INSERT ON criteria_state
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_state rows may only be written through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_state_writer_guard_update
BEFORE UPDATE ON criteria_state
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_state rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_state_writer_guard_delete
BEFORE DELETE ON criteria_state
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_state rows may only be deleted through the s1a writer');
END;

-- 阈值表写出口闸：v6/v7 的三道内容闸（只追加 / 不可删 / 行列冻结）只管「已有行怎么改」，
-- 不管「谁能插新行」——裸连接 INSERT 一行全新 (id, version) 就能复活一条已退役的阈值版本，
-- 事后 doctor 对 thresholds 三闸全绿（它们没被碰）。门控读阈值取最新 version，退役版本复活即改门控行为。
-- INSERT / UPDATE / DELETE 三面同闸，与 task_event / criteria_state 同式；seed / fixtures 经 openDb，有 permit。
-- Threshold rows are writer-only on all three faces, same shape as task_event / criteria_state:
-- a raw INSERT of a brand-new (id, version) could otherwise resurrect a retired threshold undetected.
CREATE TRIGGER IF NOT EXISTS trg_thresholds_writer_guard_insert
BEFORE INSERT ON thresholds
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'thresholds rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_thresholds_writer_guard_update
BEFORE UPDATE ON thresholds
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'thresholds rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_thresholds_writer_guard_delete
BEFORE DELETE ON thresholds
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'thresholds rows may only be deleted through the s1a writer');
END;

-- tasks 附属表的写出口闸：此前只守 tasks / judgments / task_event / criteria_state / thresholds，
-- `ai_node_registry` 零触发器——裸连接可 INSERT / UPDATE / DELETE。v1 只建本表，故本闸住 v1 DDL；
-- `sanitize_map` · `criteria_draft` · `criteria_set_pointer` · `instance` · `provider_bench` 五表分别由
-- v3 / v4 / v5 建，它们的十五道同式闸住 `migrations/v12.sql`（v1 DDL 引用尚未建的表会让新库 v0→v1 失败）。
-- `sanitize_map` 是本机可逆映射：改它等于改脱敏还原结果，属产品行为，同样须 permit。三面同闸，与 v10/v11 同式。
-- Writer-only gates for the auxiliary tables, three faces each, same shape as v10 / v11.
-- Only ai_node_registry exists at v1; the other five tables arrive in v3 / v4 / v5 and their
-- gates live in migrations/v12.sql.
CREATE TRIGGER IF NOT EXISTS trg_ai_node_registry_writer_guard_insert
BEFORE INSERT ON ai_node_registry
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'ai_node_registry rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_ai_node_registry_writer_guard_update
BEFORE UPDATE ON ai_node_registry
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'ai_node_registry rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_ai_node_registry_writer_guard_delete
BEFORE DELETE ON ai_node_registry
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'ai_node_registry rows may only be deleted through the s1a writer');
END;
