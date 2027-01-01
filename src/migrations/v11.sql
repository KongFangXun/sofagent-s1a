-- v10 → v11：给老库补 tasks.updated_at 单调闸、状态迁移前进闸，以及 thresholds 三面写出口闸。
-- 新库在 v1（schema.sql）已建全部 trigger，本步对它是空操作（CREATE TRIGGER IF NOT EXISTS）。
-- 缺口①：状态闸只守 `UPDATE OF status`，status 不动、单独把 updated_at 往回写不触发它——
--        有 permit 的连接可把「最后更新时间」任意回写，事后事件窗口的右端点是被改写过的锚。
-- 缺口②：thresholds 只有内容闸（只追加 / 不可删 / 行列冻结），没有写出口闸——裸连接 INSERT 一行
--        全新 (id, version) 可复活退役阈值版本，事后 doctor 对 thresholds 三闸全绿。

-- 缺口①补口（a）：updated_at 单调不倒拨。允许相等（同毫秒多次非状态写入合法）。
CREATE TRIGGER IF NOT EXISTS trg_tasks_updated_at_monotonic
BEFORE UPDATE OF updated_at ON tasks
WHEN NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'tasks.updated_at must not move backwards');
END;

-- 缺口①补口（b）：状态迁移必须推进 updated_at——否则事件窗口为空、状态闸空转。
CREATE TRIGGER IF NOT EXISTS trg_tasks_status_advances_updated_at
BEFORE UPDATE OF status ON tasks
WHEN NEW.updated_at <= OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'tasks.status change must advance updated_at');
END;

-- 缺口②补口：thresholds 三面写出口闸，与 task_event / criteria_state 同式。seed / fixtures 经 openDb，有 permit。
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
