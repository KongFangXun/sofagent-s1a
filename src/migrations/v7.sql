-- v6 → v7：阈值行的「主键 + value」整体不可变，替换 v6 里只锁 value 的窄版。
-- v6 to v7: freeze the whole key/value tuple of a threshold row, replacing the narrow
-- v6 trigger that only guarded `value`.
-- 背景：窄版只拦 `UPDATE OF value`，把 version 挪走再插一行原主键即可洗白 replay。
-- Why: the narrow trigger only watched `value`; moving `version` aside and re-inserting
-- the old primary key rewrote history. 一条 UPDATE 改完四列即拒，改阈值只能插新版本。
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

DROP TRIGGER IF EXISTS trg_thresholds_value_immutable;

CREATE TRIGGER trg_thresholds_immutable
BEFORE UPDATE ON thresholds
BEGIN
  SELECT RAISE(ABORT, 'thresholds key/value immutable: insert a new version')
  WHERE NEW.id IS NOT OLD.id
     OR NEW.version IS NOT OLD.version
     OR NEW.value IS NOT OLD.value
     OR NEW.tenant_id IS NOT OLD.tenant_id;
END;
-- reviewed_at / rejected_at / retired_at 不在上面的比较里：复核与退役仍可改。
-- The three lifecycle columns stay writable on purpose.
-- trg_thresholds_no_delete（v6）与 trg_thresholds_no_overwrite（v6）保留：
-- REPLACE 走「删旧行 + 插新行」且不必然触发 DELETE 触发器，没有它 REPLACE 仍能覆盖。
-- Both v6 guards stay: REPLACE deletes without firing DELETE triggers, so the INSERT
-- guard is what actually stops an overwrite.
