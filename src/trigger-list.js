'use strict';

/**
 * trigger 名单（纯数据，无判法）：doctor 的存在性检查与源文件一致性都从此取。
 * 名单与形状判据分住两件：名单会随 migration 增长，判法相对稳定——分住免得判法件撞行数线。
 * Trigger names only: existence checks and source consistency both read from here.
 */

/** 全部具名 trigger（doctor 的存在性检查用；条数以本数组实数为准，不另写死）/ every named trigger */
const TRIGGERS = [
  'trg_tasks_status_via_event',
  'trg_tasks_updated_at_monotonic',
  'trg_tasks_status_advances_updated_at',
  'trg_judgments_no_update',
  'trg_judgments_no_delete',
  'trg_judgments_no_overwrite',
  'trg_tasks_hops_on_transfer',
  'trg_tasks_no_overwrite',
  'trg_tasks_hops_on_insert',
  'trg_tasks_created_via_event',
  'trg_tasks_no_delete',
  'trg_task_event_writer_guard',
  'trg_task_event_writer_guard_update',
  'trg_task_event_writer_guard_delete',
  'trg_criteria_state_writer_guard_insert',
  'trg_criteria_state_writer_guard_update',
  'trg_criteria_state_writer_guard_delete',
  'trg_thresholds_immutable',
  'trg_thresholds_no_delete',
  'trg_thresholds_no_overwrite',
  'trg_thresholds_writer_guard_insert',
  'trg_thresholds_writer_guard_update',
  'trg_thresholds_writer_guard_delete',
  // v12：tasks 附属六表的写出口闸（六表 × insert / update / delete 三面 = 十八闸）
  // v12: writer guards for the six auxiliary tables, three faces each.
  'trg_ai_node_registry_writer_guard_insert',
  'trg_ai_node_registry_writer_guard_update',
  'trg_ai_node_registry_writer_guard_delete',
  'trg_sanitize_map_writer_guard_insert',
  'trg_sanitize_map_writer_guard_update',
  'trg_sanitize_map_writer_guard_delete',
  'trg_criteria_draft_writer_guard_insert',
  'trg_criteria_draft_writer_guard_update',
  'trg_criteria_draft_writer_guard_delete',
  'trg_criteria_set_pointer_writer_guard_insert',
  'trg_criteria_set_pointer_writer_guard_update',
  'trg_criteria_set_pointer_writer_guard_delete',
  'trg_instance_writer_guard_insert',
  'trg_instance_writer_guard_update',
  'trg_instance_writer_guard_delete',
  'trg_provider_bench_writer_guard_insert',
  'trg_provider_bench_writer_guard_update',
  'trg_provider_bench_writer_guard_delete',
  // v13：tasks UPDATE 写出口闸 + 诞生列冻结 + judgments INSERT 写出口闸
  // v13: tasks UPDATE writer guard, birth-column freeze, judgments INSERT writer guard.
  'trg_tasks_writer_guard_update',
  'trg_tasks_immutable_freeze',
  'trg_judgments_writer_guard_insert',
];

/**
 * 住迁移文件、不要求出现在 schema.sql 的条目：v6 / v7 / v8 四条，以及 v12 的五表十五闸——
 * `sanitize_map` · `criteria_draft` · `criteria_set_pointer` · `instance` · `provider_bench` 由 v3 / v4 / v5 建，
 * v1 DDL 引用尚未建的表会让新库 v0→v1 失败，故这十五闸只住 v12.sql（新库走到 v12 时 `IF NOT EXISTS` 补建）。
 * 其余 TRIGGERS 全部须在 v1 DDL 里；v9–v12 其余闸在 schema.sql 与迁移件**双写**。
 * Triggers that live only in migration files: the four from v6 / v7 / v8 plus the fifteen v12
 * gates on tables that do not exist until v3 / v4 / v5. Every other entry must be in v1 DDL.
 */
const MIGRATION_ONLY = new Set([
  'trg_judgments_no_overwrite',
  'trg_thresholds_immutable', 'trg_thresholds_no_delete', 'trg_thresholds_no_overwrite',
  ...[
    'sanitize_map', 'criteria_draft', 'criteria_set_pointer', 'instance', 'provider_bench',
  ].flatMap((table) => ['insert', 'update', 'delete'].map((event) => `trg_${table}_writer_guard_${event}`)),
]);
/** v1 自带 = TRIGGERS 去掉迁移件；从名单派生，不再手抄第二份 / v1-owned = TRIGGERS minus migration-only */
const SCHEMA_OWNED = TRIGGERS.filter((name) => !MIGRATION_ONLY.has(name));

module.exports = { TRIGGERS, MIGRATION_ONLY, SCHEMA_OWNED };