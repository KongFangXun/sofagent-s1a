-- v7 → v8：judgments 的行存在即拒写，封掉 REPLACE / INSERT OR REPLACE 旁路。
-- v7 to v8: close the REPLACE / INSERT OR REPLACE bypass on judgments by rejecting
-- any insert whose primary key already exists.
-- 背景：v1 只挂了 UPDATE/DELETE 两个 trigger，REPLACE 走「删旧行 + 插新行」且默认
-- 不触发 DELETE 触发器，一条 REPLACE 就能把分歧判定改写成一致，replay 从 50 洗成 100。
-- Why: v1 only guarded UPDATE and DELETE; REPLACE deletes without firing the DELETE
-- trigger, so one statement rewrote a diverged judgment into a consistent one.
-- BEFORE INSERT 在冲突消解之前触发，旧行仍在，因此能同时挡住 REPLACE / INSERT OR
-- REPLACE / INSERT OR IGNORE 三种覆盖路径；合法的新 id 追加不受影响。
-- BEFORE INSERT fires before conflict resolution, so the existing row is still visible
-- and all three overwrite paths are stopped; appending a brand-new id still works.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TRIGGER trg_judgments_no_overwrite
BEFORE INSERT ON judgments
WHEN EXISTS (SELECT 1 FROM judgments WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'judgments are append-only: row exists');
END;
