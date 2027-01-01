'use strict';

/**
 * 档位阈值表（R2，不进权重）：与 `gate/bands.js` 同构的读表单值——
 * 只认「已复核且未退役」的本租户最新一行；按 tenant 过滤，缺租户即读不到（FC-4）。
 * 生命周期口径对齐 `resolve-action.js`：白名单制（仅 reviewed/active 可读），
 * provisional / suspended / archived / 未注册 / derived 及任何未枚举态一律
 * fail-closed 转人（block），不得按 local 放行（FC-2 / E4 / R1-M1-01）。
 *
 * 表契约（站点注入 JSON，对齐 INPUT-VARIABLES §2.1 版本化口径）：
 * `table_version` / `effective_at` / `source` / `signoff` / `lifecycle` /
 * `entries[]`：`{tenant_id, version, reviewed_at, retired_at, max_score}`。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 可用生命周期态白名单：仅明确复核通过的态可读；未枚举新态 / 拼写错误一律默认闭合
 *  Open whitelist: only explicitly reviewed/active states are readable; any unknown or
 *  misspelled lifecycle fails closed by default (FC-2 / R1-M1-01). */
const OPEN_LIFECYCLES = new Set(['reviewed', 'active']);

function closed(reason) {
  return { ok: false, reason };
}

/** 校验整张阈值表 / validate the threshold table snapshot */
function normalizeTable(raw, label = 'thresholds') {
  if (!raw || typeof raw !== 'object') throw new Error(`${label} 不是对象`);
  if (!Number.isInteger(raw.table_version) || raw.table_version < 1) {
    throw new Error(`${label} 缺版本或 table_version 非法（整数 ≥1）`);
  }
  if (typeof raw.effective_at !== 'string' || raw.effective_at.trim() === '') {
    throw new Error(`${label} 缺 effective_at`);
  }
  const lifecycle = String(raw.lifecycle || '').trim();
  if (lifecycle === '') throw new Error(`${label} 缺 lifecycle`);
  if (!Array.isArray(raw.entries)) throw new Error(`${label} entries 非数组`);
  const entries = raw.entries.map((e, i) => {
    if (!e || typeof e !== 'object') throw new Error(`${label} entries[${i}] 不是对象`);
    if (typeof e.tenant_id !== 'string' || e.tenant_id.trim() === '') {
      throw new Error(`${label} entries[${i}] 缺 tenant_id`);
    }
    if (!Number.isFinite(e.max_score) || e.max_score < 0 || e.max_score > 1) {
      throw new Error(`${label} entries[${i}] max_score 须为 [0,1] 数值`);
    }
    if (e.version == null || !Number.isInteger(e.version) || e.version < 1) {
      // 缺 / 非整数 / 小数 / <1 一律坏态拒装，不做静默归一（R1-M1-03，与表级 version 口径对齐）
      throw new Error(`${label} entries[${i}] version 须为整数 ≥1（got ${JSON.stringify(e.version)}）`);
    }
    return {
      tenantId: e.tenant_id,
      version: e.version,
      reviewedAt: e.reviewed_at == null ? null : String(e.reviewed_at),
      retiredAt: e.retired_at == null ? null : String(e.retired_at),
      maxScore: Number(e.max_score),
    };
  });
  return { tableVersion: raw.table_version, effectiveAt: raw.effective_at, lifecycle, entries };
}

/** 读表主入口：缺租户 / 缺行 / 坏态 → closed。tenant 为非空字符串才算 / read one value */
function readThreshold(env = process.env, tenantId) {
  const tenant = typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId : null;
  if (tenant === null) return closed('缺租户（FC-4：不得读到别家阈值表）');
  const file = String((env.S1A_GATE_THRESHOLDS || '').trim());
  if (file === '') return closed('S1A_GATE_THRESHOLDS 未设置（阈值表缺省 fail-closed）');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return closed(`阈值表不可读/损坏：${err.message.split('\n')[0]}`);
  }
  let table;
  try {
    table = normalizeTable(raw, 'thresholds');
  } catch (err) {
    return closed(`阈值表 ${err.message.split('\n')[0]}`);
  }
  if (!OPEN_LIFECYCLES.has(table.lifecycle)) {
    // 白名单闸：provisional/suspended/archived/unregistered/derived 及任何未枚举态一律闭合
    return closed(`阈值表 lifecycle=${table.lifecycle} 不在可用白名单（未知态默认闭合，FC-2，转人）`);
  }
  const rows = table.entries
    .filter((e) => e.tenantId === tenant)
    .filter((e) => e.reviewedAt !== null && e.retiredAt === null)
    .sort((a, b) => b.version - a.version);
  const row = rows[0];
  if (!row) {
    // derived / reviewed 态读不到本租户表 = 退役 / 从未复核 / 不属本租户：fail-closed
    return closed(`阈值表无本租户已复核未退役行（lifecycle=${table.lifecycle}，FC-2/FC-4）`);
  }
  return {
    ok: true, maxScore: row.maxScore, version: row.version,
    tableVersion: table.tableVersion, lifecycle: table.lifecycle, tenant,
  };
}

/** 夹具阈值表路径 / bundled fixture threshold path */
function fixtureThresholds(name) {
  return path.join(__dirname, 'fixtures', 'thresholds', name || 'thresholds-v1.json');
}

module.exports = { readThreshold, normalizeTable, closed, fixtureThresholds, OPEN_LIFECYCLES };
