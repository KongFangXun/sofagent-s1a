-- v3 → v4：只加三张新表 + 两个索引，六表列名与列数不变。
-- v3 to v4: three new tables and two indexes; the six spec tables stay untouched.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TABLE IF NOT EXISTS criteria_draft (
  draft_id          TEXT NOT NULL PRIMARY KEY,
  criterion_id      TEXT NOT NULL,
  criterion_version TEXT NOT NULL,
  source            TEXT NOT NULL,
  stage             TEXT NOT NULL CHECK (stage IN (
                      'draft','mechanical','crafted','labeled','regressed','gray','signed','rejected')),
  payload           TEXT NOT NULL,
  reject_reason     TEXT,
  approver          TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS criteria_set_pointer (
  criteria_set_version TEXT NOT NULL PRIMARY KEY,
  effective_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instance (
  instance_id TEXT NOT NULL PRIMARY KEY,
  host        TEXT,
  slot        TEXT,
  capacity    INTEGER NOT NULL,
  healthy     INTEGER NOT NULL,
  last_seen   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_criteria_draft_stage ON criteria_draft (stage, criterion_id);
CREATE INDEX IF NOT EXISTS ix_instance_healthy ON instance (healthy, instance_id);
