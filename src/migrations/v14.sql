-- v13 → v14：judgments 加 `abstain ⟺ ask` CHECK（H8'：只加 CHECK，不加列）。
-- v13 to v14: add the abstain ⟺ ask CHECK on judgments; no column is added.
-- SQLite 不能对既有表 ALTER 加 CHECK：按 v2 同式重建表（建新表 → 搬存量行 → 删旧表 → 改名），
-- 随旧表被删掉的索引与四条 trigger 一并重建。存量行若违反新 CHECK，搬存量行这句直接失败，
-- 整个事务回滚，版本停在 v13，数据不改写。
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TABLE judgments_v14 (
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
  CHECK ((action = 'ask') = (verdict = 'abstain'))
);

-- 存量行若违反新 CHECK，此句直接失败 ⇒ 整个事务回滚，版本停在 v13，数据不改写。
-- If an existing row violates the new CHECK this statement fails, the whole
-- transaction rolls back, the version stays at v13 and no data is rewritten.
INSERT INTO judgments_v14
  (id, ts, tenant_id, task_id, session_id, criterion_id, criterion_version, primitive,
   probability, action, verdict, threshold_state, threshold_table_version, weights_sha,
   evidence_digest, outcome_label, outcome_at, object_ref, action_ref, provider, compression,
   escalation_outcome)
SELECT id, ts, tenant_id, task_id, session_id, criterion_id, criterion_version, primitive,
   probability, action, verdict, threshold_state, threshold_table_version, weights_sha,
   evidence_digest, outcome_label, outcome_at, object_ref, action_ref, provider, compression,
   escalation_outcome
FROM judgments;

DROP TABLE judgments;
ALTER TABLE judgments_v14 RENAME TO judgments;

-- 随旧表被删的索引重建 / recreate the index that went away with the old table.
CREATE INDEX IF NOT EXISTS ix_judgments_task_ts ON judgments (task_id, ts);

-- 四条 judgments trigger 随旧表 DROP 一并消失，这里按原定义体重建（no_update / no_delete /
-- no_overwrite / INSERT 写出口闸）。/ recreate the four triggers attached to the old table.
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

CREATE TRIGGER IF NOT EXISTS trg_judgments_no_overwrite
BEFORE INSERT ON judgments
WHEN EXISTS (SELECT 1 FROM judgments WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'judgments are append-only: row exists');
END;

CREATE TRIGGER IF NOT EXISTS trg_judgments_writer_guard_insert
BEFORE INSERT ON judgments
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'judgments rows may only be inserted through the s1a writer');
END;
