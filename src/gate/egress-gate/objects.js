'use strict';

/**
 * 敏感对象表（V-1）：版本化 / 留档可复算 / 本机规则判定。
 *
 * 表契约对齐 INPUT-VARIABLES §2.1：`table_version`（整数 ≥1 单调递增）/ `effective_at` /
 * `source`（fde|owner|import）/ `signoff`（站点签核前 null）/ `entries[]`
 * （`{class, clue, placeholder, default_band}`）/ `archived_versions[]`（旧版全量留档）。
 * 缺表 / 空表 / 缺版本 / 损坏 / 旧版不可复算一律 fail-closed（FC-1 / FC-2），不按 local 放行。
 *
 * clue 为本机可判规则，不做语义模型推断：
 *   - `{type:'builtin', detect:'five-types'}` 五类证件号，交 `sanitize/types.js` 识别；
 *   - `{type:'keyword', words:[...]}` 关键词子串（大小写不敏感）；
 *   - `{type:'regex', pattern:'…', flags:'g'}` 正则。
 */

const fs = require('node:fs');
const path = require('node:path');
const { BANDS } = require('./env');

const SOURCES = new Set(['fde', 'owner', 'import']);

/** 闭合结果：统一形状 `{ ok:false, reason }`，judge 收口为 block */
function closed(reason) {
  return { ok: false, reason };
}

/** 校验单条 entry；返回归一 entry 或抛错 / validate one entry */
function normalizeEntry(raw, index) {
  if (!raw || typeof raw !== 'object') throw new Error(`entries[${index}] 不是对象`);
  for (const key of ['class', 'clue', 'placeholder', 'default_band']) {
    if (raw[key] === undefined || raw[key] === null || String(raw[key]).trim() === '') {
      throw new Error(`entries[${index}] 缺 ${key}`);
    }
  }
  const defaultBand = String(raw.default_band);
  if (!BANDS.includes(defaultBand)) {
    throw new Error(`entries[${index}] default_band=${defaultBand} 不在 ${BANDS.join('/')}`);
  }
  const clue = raw.clue;
  if (!clue || typeof clue !== 'object') throw new Error(`entries[${index}].clue 不是对象`);
  if (clue.type === 'regex') {
    if (typeof clue.pattern !== 'string' || clue.pattern.trim() === '') {
      throw new Error(`entries[${index}].clue.regex 缺 pattern`);
    }
    new RegExp(clue.pattern, clue.flags || 'g'); // 编译即校验，坏正则装载期拒
  } else if (clue.type === 'keyword') {
    if (!Array.isArray(clue.words) || clue.words.length === 0) {
      throw new Error(`entries[${index}].clue.keyword 缺 words`);
    }
  } else if (clue.type !== 'builtin') {
    throw new Error(`entries[${index}].clue.type=${clue.type} 未接`);
  }
  return {
    class: String(raw.class),
    clue,
    placeholder: String(raw.placeholder),
    defaultBand,
  };
}

/** 校验整张表（含 archived_versions 留档项可复算性）/ validate a full table snapshot */
function normalizeTable(raw, label = 'objects') {
  if (!raw || typeof raw !== 'object') throw new Error(`${label} 不是对象`);
  if (!Number.isInteger(raw.table_version) || raw.table_version < 1) {
    throw new Error(`${label} 缺版本或 table_version 非法（整数 ≥1）`);
  }
  if (typeof raw.effective_at !== 'string' || raw.effective_at.trim() === '') {
    throw new Error(`${label} 缺 effective_at`);
  }
  if (!SOURCES.has(raw.source)) throw new Error(`${label} source=${raw.source} 未接`);
  if (!Array.isArray(raw.entries)) throw new Error(`${label} entries 非数组`);
  const entries = raw.entries.map((e, i) => normalizeEntry(e, i));
  if (entries.length === 0) throw new Error(`${label} 空表（FC-1：空表不可复算，fail-closed）`);
  const archived = Array.isArray(raw.archived_versions) ? raw.archived_versions : [];
  for (const snap of archived) normalizeTable(snap, `${label}@v${snap.table_version}`);
  return {
    tableVersion: raw.table_version,
    effectiveAt: raw.effective_at,
    source: raw.source,
    signoff: raw.signoff === undefined ? null : raw.signoff,
    entries,
    archivedVersions: archived,
  };
}

/** 读文件；不存在 / 损坏 / 缺版本 → closed（不抛到主路径外）/ read and validate */
function loadFromObject(raw, label) {
  try {
    return { ok: true, table: normalizeTable(raw, label) };
  } catch (err) {
    return closed(`${label}: ${err.message.split('\n')[0]}`);
  }
}

/**
 * 装载敏感对象表。`options.version` 给定时复算旧版（E2 追加 3 类后旧版可重跑）；
 * 缺版本 / 旧版无留档 → closed。
 */
function loadObjectTable(env = process.env, options = {}) {
  const file = String((env.S1A_GATE_OBJECTS || '').trim());
  if (file === '') return closed('S1A_GATE_OBJECTS 未设置（对象表缺省 fail-closed）');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return closed(`对象表不可读：${err.message.split('\n')[0]}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return closed(`对象表损坏：${err.message.split('\n')[0]}`);
  }
  const loaded = loadFromObject(raw, 'objects');
  if (!loaded.ok) return loaded;
  if (options.version === undefined) return loaded;
  const want = Number(options.version);
  const snap = loaded.table.archivedVersions.find((s) => s.table_version === want);
  if (!snap) return closed(`对象表 v${want} 无留档（不可复算，FC-2）`);
  return loadFromObject(snap, `objects@v${want}`);
}

/** 单条 clue 在文本上的命中区间 / one clue match */
function matchClue(entry, text) {
  const { clue } = entry;
  if (clue.type === 'keyword') {
    const lower = text.toLowerCase();
    for (const word of clue.words) {
      const at = lower.indexOf(String(word).toLowerCase());
      if (at >= 0) {
        return { class: entry.class, placeholder: entry.placeholder, defaultBand: entry.defaultBand,
          value: text.slice(at, at + String(word).length), start: at, end: at + String(word).length };
      }
    }
    return null;
  }
  if (clue.type === 'regex') {
    const re = new RegExp(clue.pattern, clue.flags || 'g');
    const hit = re.exec(text);
    if (!hit) return null;
    return { class: entry.class, placeholder: entry.placeholder, defaultBand: entry.defaultBand,
      value: hit[0], start: hit.index, end: hit.index + hit[0].length };
  }
  return null; // builtin 五类由 judge 层经 types.js 识别后回填
}

/** 全表规则命中（不含 builtin 五类；builtin 标记另行返回）/ rule matches, builtin excluded */
function matchTable(table, text) {
  const hits = [];
  const builtin = [];
  for (const entry of table.entries) {
    if (entry.clue.type === 'builtin') {
      builtin.push(entry);
      continue;
    }
    const hit = matchClue(entry, text);
    if (hit) hits.push(hit);
  }
  return { hits, builtin };
}

/**
 * 改版：当前表全量入 archived_versions，版本号 +1（E2 留档口径）。
 * 供夹具构造与测试演示；站点写表归 FDE / 所有者，本函数不读不写站点正本。
 */
function revise(current, entries) {
  const next = {
    table_version: current.tableVersion + 1,
    effective_at: new Date().toISOString(),
    source: current.source,
    signoff: null,
    entries: entries.map((e) => ({
      class: e.class, clue: e.clue, placeholder: e.placeholder, default_band: e.defaultBand,
    })),
    archived_versions: [
      ...current.archivedVersions,
      {
        table_version: current.tableVersion,
        effective_at: current.effectiveAt,
        source: current.source,
        signoff: current.signoff,
        entries: current.entries.map((e) => ({
          class: e.class, clue: e.clue, placeholder: e.placeholder, default_band: e.defaultBand,
        })),
        archived_versions: [],
      },
    ],
  };
  return normalizeTable(next, 'objects-revised');
}

/** 夹具对象表路径 / bundled fixture object table path */
function fixtureObjectTable(version) {
  const name = version === 2 ? 'objects-v2.json' : 'objects-v1.json';
  return path.join(__dirname, 'fixtures', 'objects', name);
}

module.exports = {
  loadObjectTable, matchTable, revise, normalizeTable, closed, fixtureObjectTable,
};
