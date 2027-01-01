-- v11 → v12：三条 tasks 闸改 WHEN 定义（须 DROP 重建，`IF NOT EXISTS` 不会覆盖旧定义）+ 附属六表十八道写出口闸。
-- v11 to v12: three tasks gates get a new WHEN (DROP + CREATE, since IF NOT EXISTS keeps the old
-- body) and the six auxiliary tables receive writer guards on all three faces.
-- 本步对 task_event / tasks 数据无影响（只改触发器定义），不涉及数据回填。
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

-- 缺口①原为状态闸补租户关联（EXISTS 子查询）。该子查询是重言式：外层已 `task_id = OLD.id`，
-- `t.id = task_event.task_id` ⇒ `t.id = OLD.id` ⇒ `t.tenant_id = OLD.tenant_id` 恒真，无判别力。
-- 本步对该触发器是 noop 重建：定义与 v11 落库形态逐字相同，DROP + CREATE 保留（v12 另承担十八闸）。
-- Gap 1 used to add a tenant-link EXISTS subquery. It was a tautology — the outer `task_id = OLD.id`
-- already forces `t.id = OLD.id` — so this trigger is rebuilt verbatim as in v11 (a no-op rebuild);
-- the DROP + CREATE stays because v12 also carries the eighteen writer guards.
DROP TRIGGER IF EXISTS trg_tasks_status_via_event;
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

-- 缺口②：updated_at 的两道闸按字符串比较——跨月长度不等时字典序 ≠ 时序，改 julianday 数值比。
DROP TRIGGER IF EXISTS trg_tasks_updated_at_monotonic;
CREATE TRIGGER IF NOT EXISTS trg_tasks_updated_at_monotonic
BEFORE UPDATE OF updated_at ON tasks
WHEN julianday(NEW.updated_at) IS NULL OR julianday(OLD.updated_at) IS NULL
  OR julianday(NEW.updated_at) < julianday(OLD.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'tasks.updated_at must not move backwards');
END;

DROP TRIGGER IF EXISTS trg_tasks_status_advances_updated_at;
CREATE TRIGGER IF NOT EXISTS trg_tasks_status_advances_updated_at
BEFORE UPDATE OF status ON tasks
WHEN julianday(NEW.updated_at) IS NULL OR julianday(OLD.updated_at) IS NULL
  OR julianday(NEW.updated_at) <= julianday(OLD.updated_at)
BEGIN
  SELECT RAISE(ABORT, 'tasks.status change must advance updated_at');
END;

-- 缺口③：附属六表零触发器，裸连接可 INSERT / UPDATE / DELETE。六表 × 三面 = 十八闸，与 v10 / v11 同式。
-- `ai_node_registry` 三闸在 schema.sql（v1）已建，本处对新库是空操作；其余五表由 v3 / v4 / v5 建、
-- v1 DDL 不能引用，故其十五闸只在本文件建（新库走到 v12 时首次落、老库迁移时补）。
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
CREATE TRIGGER IF NOT EXISTS trg_sanitize_map_writer_guard_insert
BEFORE INSERT ON sanitize_map
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'sanitize_map rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_sanitize_map_writer_guard_update
BEFORE UPDATE ON sanitize_map
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'sanitize_map rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_sanitize_map_writer_guard_delete
BEFORE DELETE ON sanitize_map
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'sanitize_map rows may only be deleted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_draft_writer_guard_insert
BEFORE INSERT ON criteria_draft
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_draft rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_draft_writer_guard_update
BEFORE UPDATE ON criteria_draft
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_draft rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_draft_writer_guard_delete
BEFORE DELETE ON criteria_draft
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_draft rows may only be deleted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_set_pointer_writer_guard_insert
BEFORE INSERT ON criteria_set_pointer
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_set_pointer rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_set_pointer_writer_guard_update
BEFORE UPDATE ON criteria_set_pointer
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_set_pointer rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_criteria_set_pointer_writer_guard_delete
BEFORE DELETE ON criteria_set_pointer
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'criteria_set_pointer rows may only be deleted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_instance_writer_guard_insert
BEFORE INSERT ON instance
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'instance rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_instance_writer_guard_update
BEFORE UPDATE ON instance
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'instance rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_instance_writer_guard_delete
BEFORE DELETE ON instance
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'instance rows may only be deleted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_provider_bench_writer_guard_insert
BEFORE INSERT ON provider_bench
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'provider_bench rows may only be inserted through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_provider_bench_writer_guard_update
BEFORE UPDATE ON provider_bench
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'provider_bench rows may only be updated through the s1a writer');
END;
CREATE TRIGGER IF NOT EXISTS trg_provider_bench_writer_guard_delete
BEFORE DELETE ON provider_bench
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'provider_bench rows may only be deleted through the s1a writer');
END;
