-- v1 → v2：criteria_state 加 CHECK (is_current IN (0,1))，列数与列名逐字不变。
-- v1 to v2: add CHECK (is_current IN (0,1)) on criteria_state; columns stay verbatim.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。
-- No BEGIN/COMMIT/PRAGMA here: migrate.js owns the transaction and the version cursor.

CREATE TABLE criteria_state_v2 (
  criterion_id    TEXT    NOT NULL,
  version         TEXT    NOT NULL,
  threshold_state TEXT    NOT NULL CHECK (threshold_state IN (
                            'provisional','derived','suspended','archived')),
  is_current      INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  count_reset_at  TEXT,
  cooldown_until  TEXT,
  updated_at      TEXT    NOT NULL,
  PRIMARY KEY (criterion_id, version)
);

-- 存量行若违反新 CHECK，此句直接失败 ⇒ 整个事务回滚，版本停在 v1，数据不改写。
-- If an existing row violates the new CHECK this statement fails, the whole
-- transaction rolls back, the version stays at v1 and no data is rewritten.
INSERT INTO criteria_state_v2
  (criterion_id, version, threshold_state, is_current, count_reset_at, cooldown_until, updated_at)
SELECT criterion_id, version, threshold_state, is_current, count_reset_at, cooldown_until, updated_at
  FROM criteria_state;

DROP TABLE criteria_state;
ALTER TABLE criteria_state_v2 RENAME TO criteria_state;

-- 局部唯一索引随旧表被删，这里重建。
-- The partial unique index went away with the old table; recreate it.
CREATE UNIQUE INDEX ux_criteria_current ON criteria_state (criterion_id)
  WHERE is_current = 1;
