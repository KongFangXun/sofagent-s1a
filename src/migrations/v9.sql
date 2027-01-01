-- v8 → v9：给已装 v8 的老库补 tasks 的 INSERT 侧四道闸、DELETE 闸与事件写出口闸。
-- v8 to v9: back-fill the INSERT-side gates, the DELETE gate and the event writer guard.
-- 背景：这四条 trigger 同时写在 `src/schema.sql`（v1 步）里，新装库 v1 就有；但已装 v8 的
-- 老库跑 `migrate` 不会重跑 v1，于是「老用户升级后没有保护」——同仓两套保护强度。
-- Why: the same four triggers live in schema.sql for fresh databases, but an existing v8
-- database never re-runs v1, so upgraded installs would stay unguarded.
-- 全部 `IF NOT EXISTS`：新装库在 v1 已建过这五条，v9 对它们是空操作（本件恰建 5 道 trigger）。
-- All five are `IF NOT EXISTS`: on a fresh database v1 already made them, so v9 is a no-op.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

-- REPLACE 走「删旧行 + 插新行」，默认不触发 DELETE 触发器，也不触发 `BEFORE UPDATE OF status`，
-- v1 的两条 UPDATE 闸对 REPLACE 完全失效：一条 REPLACE 就能无事件改 status、把 hops 清零。
CREATE TRIGGER IF NOT EXISTS trg_tasks_no_overwrite
BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM tasks WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'tasks rows are not overwritable: row exists, REPLACE rejected');
END;

-- hops 的「只随转派增」在 INSERT 侧同样成立；旧行在冲突消解之前仍可见。
CREATE TRIGGER IF NOT EXISTS trg_tasks_hops_on_insert
BEFORE INSERT ON tasks
WHEN EXISTS (
  SELECT 1 FROM tasks
   WHERE id = NEW.id
     AND (NEW.hops < tasks.hops
          OR (NEW.hops > tasks.hops AND NEW.assignee IS tasks.assignee))
)
BEGIN
  SELECT RAISE(ABORT, 'tasks.hops may only grow together with an assignee change');
END;

-- 任务行不得无事件诞生：建任务与导入都是「先事件、后任务行」。
-- 不比 `to_status = NEW.status`：导入的是已经迁移过的任务行，当前状态早已不是诞生态。
CREATE TRIGGER IF NOT EXISTS trg_tasks_created_via_event
BEFORE INSERT ON tasks
WHEN NOT EXISTS (
  SELECT 1 FROM task_event
   WHERE task_id = NEW.id AND from_status IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'tasks row requires a creation task_event row in the same transaction');
END;

-- 约束①补口（删除路径）：tasks 行不可删。judgments / thresholds 早有 no_delete，tasks 没有，
-- 于是「裸 DELETE + 重插一行 done」可以整行换血。正常路径从不删任务行（建任务只增）。
-- Tasks rows are not deletable: judgments and thresholds already had a no_delete gate, so a
-- bare DELETE plus a re-insert could swap a whole row. No legitimate path deletes a task.
CREATE TRIGGER IF NOT EXISTS trg_tasks_no_delete
BEFORE DELETE ON tasks
BEGIN
  SELECT RAISE(ABORT, 'tasks rows are not deletable: DELETE rejected');
END;

-- 事件行的写出口闸：状态闸只验「有没有匹配的 task_event 行」，不验那行是谁写的。
-- 只有经 openDb() 打开的连接才注册 `s1a_writer_permit()`；裸连接调不到该函数，本 trigger 直接报错。
CREATE TRIGGER IF NOT EXISTS trg_task_event_writer_guard
BEFORE INSERT ON task_event
WHEN s1a_writer_permit() <> 1
BEGIN
  SELECT RAISE(ABORT, 'task_event rows may only be written through the s1a writer');
END;
