-- v5 → v6：阈值行只追加，value 冻结；六表列数列名零改动。
-- v5 to v6: threshold rows are append-only and their value is frozen; the six
-- spec tables keep their columns untouched.
-- 背景：判定记 local 而阈值表 band_9=self_answer 时，一行 UPDATE 就能把 replay
-- 洗成 100%；改阈值必须发新版本行，旧行连 value 带 DELETE 一起锁死。
-- Why: a single UPDATE could rewrite history and turn replay green; changing a
-- table means inserting a new version, never editing or deleting the old row.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TRIGGER trg_thresholds_value_immutable
BEFORE UPDATE OF value ON thresholds
BEGIN
  SELECT RAISE(ABORT, 'thresholds.value is immutable: insert a new version');
END;

CREATE TRIGGER trg_thresholds_no_delete
BEFORE DELETE ON thresholds
BEGIN
  SELECT RAISE(ABORT, 'thresholds are append-only: DELETE rejected');
END;

-- REPLACE 走「删旧行 + 插新行」，BEFORE INSERT 在冲突消解之前触发，旧行仍在，
-- 因此这一条能同时挡住 REPLACE / INSERT OR REPLACE / INSERT OR IGNORE 的覆盖路径。
-- REPLACE deletes then inserts, but BEFORE INSERT fires before conflict resolution,
-- so the old row is still visible here and all three overwrite paths are stopped.
CREATE TRIGGER trg_thresholds_no_overwrite
BEFORE INSERT ON thresholds
WHEN EXISTS (SELECT 1 FROM thresholds WHERE id = NEW.id AND version = NEW.version)
BEGIN
  SELECT RAISE(ABORT, 'thresholds are append-only: row exists, insert a new version');
END;
