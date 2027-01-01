-- v12 → v13：tasks 唯一键换血收口（no_overwrite 补复合键）+ tasks UPDATE 写出口闸与诞生列冻结
-- + judgments INSERT 写出口闸。
-- v12 to v13: close the composite-key REPLACE swap, add the tasks UPDATE writer guard and
-- birth-column freeze, and the judgments INSERT writer guard.
-- 本步只改触发器定义，不涉及任务 / 判定数据回填；禁写 BEGIN / COMMIT / PRAGMA user_version：
-- 事务与版本号由 migrate.js 统一包。

-- 缺口①：`trg_tasks_no_overwrite` 原只按 `id = NEW.id` 查，撞
-- `UNIQUE(tenant_id, owner, idempotency_key)` 的 REPLACE 会整行删掉已 done 的旧行、落一条
-- pending/hops=0 新行。BEFORE INSERT 在冲突消解前触发，旧行仍可见，复合键命中即拒。
-- 须 DROP 重建：`IF NOT EXISTS` 不会覆盖旧定义（与 v12 三条 tasks 闸同式）。
DROP TRIGGER IF EXISTS trg_tasks_no_overwrite;
CREATE TRIGGER IF NOT EXISTS trg_tasks_no_overwrite
BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM tasks WHERE id = NEW.id)
   OR EXISTS (SELECT 1 FROM tasks
     WHERE tenant_id = NEW.tenant_id AND owner = NEW.owner AND idempotency_key = NEW.idempotency_key)
BEGIN
  SELECT RAISE(ABORT, 'tasks rows are not overwritable: row exists, REPLACE rejected');
END;

-- 缺口②：tasks 的 UPDATE 面此前只有 status / updated_at / hops 三道列闸，非状态列裸连接可
-- 直接改。与附属六表十八道闸同式：无 `s1a_writer_permit()` 的连接改 tasks 行即被拒。
CREATE TRIGGER IF NOT EXISTS trg_tasks_writer_guard_update
BEFORE UPDATE ON tasks
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'tasks rows may only be updated through the s1a writer');
END;

-- 缺口②补口：诞生 / 绑定列落库后不可改。OF 列举冻结列，body WHERE 逐列比 OLD/NEW。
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

-- 缺口③：judgments 裸连接插全新 id 此前放行；no_update / no_delete / no_overwrite 不挡
-- 新行追加。与 task_event / thresholds 三面闸同式补 INSERT 面。
CREATE TRIGGER IF NOT EXISTS trg_judgments_writer_guard_insert
BEFORE INSERT ON judgments
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'judgments rows may only be inserted through the s1a writer');
END;
