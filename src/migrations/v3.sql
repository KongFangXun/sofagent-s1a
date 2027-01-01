-- v2 → v3：只加一张本机可逆映射表，六表列名与列数不变。
-- v2 to v3: add one local reversible mapping table; the six spec tables are untouched.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TABLE IF NOT EXISTS sanitize_map (
  map_id      TEXT NOT NULL,
  placeholder TEXT NOT NULL,
  original    TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (map_id, placeholder)
);

CREATE INDEX IF NOT EXISTS ix_sanitize_map_tenant ON sanitize_map (map_id, tenant_id);
