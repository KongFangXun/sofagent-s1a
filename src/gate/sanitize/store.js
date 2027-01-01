'use strict';

/**
 * 本机可逆映射：`sanitize_map` 读写与反查。映射不出本机，多机之间不可逆。
 * Local reversible map over `sanitize_map`; it never leaves this machine.
 * 反查 fail-closed：没有 tenantId 即读不到（不回落到全表）。`sanitize_map.original` 是脱敏前原值，
 * 「不带租户反解」等于拿到全机所有租户的原值——此前 falsy 即全量。
 * Reverse lookup is fail-closed without a tenant: `original` holds pre-redaction values,
 * and a tenant-less lookup used to return every tenant's.
 */

/** 租户实参合法性：非空字符串才算 / a tenant is usable only as a non-empty string */
function hasTenant(tenantId) {
  return typeof tenantId === 'string' && tenantId.trim() !== '';
}

/**
 * 行键：长度前缀 `<tenantId.length>:<tenantId>:<map_id>`。`sanitize_map` 主键是
 * `(map_id, placeholder)` 不含 tenant_id，两租户同 map_id 同 placeholder 时 `INSERT OR IGNORE`
 * 会把后一家的原值静默吞掉。把租户拼进行键，两家各占一行；前缀带租户长度后，即使
 * tenantId / mapId 自身含 `:`（如 `a`+`b:c` 与 `a:b`+`c`）也不再撞出同一个行键。
 * Row key with a length prefix: the PK is (map_id, placeholder) without the tenant, so two
 * tenants on one map_id + placeholder would collapse into one row. The length prefix keeps
 * ids that contain `:` themselves unambiguous.
 */
function rowKey(mapId, tenantId) {
  return `${tenantId.length}:${tenantId}:${mapId}`;
}

/** 拆回 `{ tenantId, mapId }`；不是带长度前缀的行键回 null / decode a prefixed key, null if not one */
function parseRowKey(key) {
  const m = /^(\d+):/.exec(key);
  if (!m) return null;
  const len = Number(m[1]);
  const rest = key.slice(m[0].length);
  if (rest.length < len + 1 || rest[len] !== ':') return null;
  return { tenantId: rest.slice(0, len), mapId: rest.slice(len + 1) };
}

/** LIKE 通配转义 / escape LIKE wildcards in a literal */
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 写映射，重复跑不造第二份 / persist the map, idempotent per (tenant-prefixed map_id, placeholder) */
function writeMap(db, options) {
  if (!hasTenant(options.tenantId)) throw new Error('sanitize map write requires a tenant');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO sanitize_map (map_id, placeholder, original, tenant_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const key = rowKey(options.mapId, options.tenantId);
  const now = new Date().toISOString();
  db.transaction(() => {
    for (const entry of options.entries) {
      insert.run(key, entry.placeholder, entry.original, options.tenantId, now);
    }
  })();
  return options.entries.length;
}

/**
 * 反查：placeholder → 原值。必须带 tenantId，无租户即读不到（fail-closed）。
 * 读本租户的 `<tenantId.length>:<tenantId>:<map_id>` 行；显式 `includeLegacy` 时额外带上两类历史行：
 * 无前缀的裸 `map_id`（加前缀之前写的）与 `t-default:<map_id>`（CLI 未强制租户时的缺省落点）。
 * 两者都只在已有一个合法租户的前提下才被带上，不会单独放开全表。
 * 同 placeholder 并存时的优先序显式写死：本租户前缀行 > `t-default` 前缀行 > 裸旧行（`CASE` 排序），
 * 不靠 `ORDER BY placeholder` 的未定义次序。
 * Reverse lookup. A tenant is mandatory. It reads the tenant-prefixed rows; with
 * `includeLegacy` it also adds the pre-prefix bare map_id rows and the `t-default` ones,
 * never on their own. Precedence is explicit: own prefixed row > t-default prefixed > bare legacy.
 */
function readMap(db, mapId, tenantId, options = {}) {
  if (!hasTenant(tenantId)) return {};
  const keys = [rowKey(mapId, tenantId)];
  const tenants = [tenantId];
  if (options.includeLegacy) {
    keys.push(rowKey(mapId, 't-default'), mapId);
    tenants.push('t-default');
  }
  const secondKey = keys[1] || '';
  const rows = db.prepare(
    `SELECT placeholder, original FROM sanitize_map
      WHERE map_id IN (${keys.map(() => '?').join(', ')}) AND tenant_id IN (${tenants.map(() => '?').join(', ')})
      ORDER BY CASE WHEN map_id = ? THEN 0 WHEN map_id = ? THEN 1 ELSE 2 END, placeholder`,
  ).all(...keys, ...tenants, keys[0], secondKey);
  const map = {};
  for (const row of rows) if (map[row.placeholder] === undefined) map[row.placeholder] = row.original;
  return map;
}

/** 该 map_id 在租户内的行数（无租户计全机：含前缀行与无前缀历史行）/ row count for one map_id, per tenant when given */
function countMap(db, mapId, tenantId) {
  if (hasTenant(tenantId)) {
    return db.prepare('SELECT count(*) AS n FROM sanitize_map WHERE map_id = ? AND tenant_id = ?').get(rowKey(mapId, tenantId), tenantId).n;
  }
  const rows = db.prepare("SELECT map_id FROM sanitize_map WHERE map_id = ? OR map_id LIKE ? ESCAPE '\\'").all(mapId, `%:${escapeLike(mapId)}`);
  return rows.filter((row) => {
    if (row.map_id === mapId) return true;
    const parsed = parseRowKey(row.map_id);
    return parsed !== null && parsed.mapId === mapId;
  }).length;
}

module.exports = { writeMap, readMap, countMap, hasTenant };
