-- v9 → v10：给老库补 task_event 的 UPDATE / DELETE 写出口闸与 criteria_state 三面闸。
-- 新库在 v1（schema.sql）已建全部 trigger，本步对它是空操作（CREATE TRIGGER IF NOT EXISTS）。
-- 缺口：v9 只守 task_event INSERT，裸连接可改旧行 from/to/ts 或整行 DELETE——前者洗历史、后者抹审计痕迹。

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

-- criteria_state 被裸 DELETE 后，判据变「未注册」，门控 fail-closed 转 `ask`（不按 local/pass 放行）。
-- 指针翻转（criteria-set.pin）与 import 均经 openDb，有 permit，不受影响。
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
