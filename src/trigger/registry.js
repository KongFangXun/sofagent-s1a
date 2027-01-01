'use strict';

/**
 * 触发器注册表：按 id 索引、按 enabled 过滤、按四段行输出。
 * Trigger registry: index by id, filter by enabled, render one four-field row each.
 */

/** 归一为注册项 / normalize one entry */
function normalize(trigger) {
  return {
    id: trigger.id,
    type: trigger.type,
    enabled: trigger.enabled !== false,
    spec: trigger.spec,
  };
}

/** 全部注册项；传 enabledOnly 只留启用项 / all entries; enabledOnly keeps the enabled ones */
function list(config, options = {}) {
  const rows = config.triggers.map(normalize);
  return options.enabledOnly ? rows.filter((row) => row.enabled) : rows;
}

/** 按 id 建索引 / index by id */
function byId(config) {
  const map = new Map();
  list(config).forEach((row) => map.set(row.id, row));
  return map;
}

/** 四段行：id|type|enabled|spec / four fields per line */
function render(rows) {
  return rows.map((row) => `${row.id}|${row.type}|${row.enabled ? 'true' : 'false'}|${row.spec}`);
}

module.exports = { list, byId, render };
