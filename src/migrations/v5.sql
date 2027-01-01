-- v4 → v5：只加一张标定读数表，六表列名与列数不变。
-- v4 to v5: one calibration-readings table; the six spec tables stay untouched.
-- 禁写 BEGIN / COMMIT / PRAGMA user_version：事务与版本号由 migrate.js 统一包。

CREATE TABLE IF NOT EXISTS provider_bench (
  bench_id    TEXT NOT NULL PRIMARY KEY,
  provider    TEXT NOT NULL,
  n           INTEGER NOT NULL,
  ece         REAL NOT NULL,
  agreement   REAL NOT NULL,
  bands       TEXT NOT NULL,
  weights_sha TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_provider_bench_provider ON provider_bench (provider, created_at);
