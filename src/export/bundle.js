'use strict';

/**
 * 导出打包：六张结构表 + 判据引用清单 + manifest。
 * Bundle six structural tables, a criteria reference list and a manifest.
 * 不含 `raw/` 原文层、不含判据正文、不含任何凭据 —— 只带「可复算」的部分；
 * 但含 `sanitize_map.original` 这张本机可逆映射表，导出件须按同等敏感度保管。
 * No raw layer, no criteria bodies, no credentials: only what makes a decision replayable —
 * except `sanitize_map.original`, the locally reversible map, which must be guarded the same way.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadCriteria } = require('../gate/criteria');
const { signManifest, keyState } = require('./signature');

/**
 * 六张表的导出与排序口径。`key` 是各表主键：导入时按它 `SELECT 1` 跳过已存在行
 * （不覆盖、不重复），所以键列名必须与 schema 的 PRIMARY KEY 逐字一致。
 * The six tables, their dump order and their primary keys; restore skips rows whose key
 * already exists, so every `key` here must match the schema's PRIMARY KEY verbatim.
 */
const TABLES = [
  // 状态机留痕排在 tasks 之前：导入必须「先事件、后任务行」，`trg_tasks_created_via_event`
  // 才放行；排序键带 id，保证两次导出逐字节相同。
  // The event log is restored before tasks: the creation gate needs the event first.
  // `task_event` 无 tenant 列（列名冻结不能加），`tenant: null` 曾让 `--tenant A` 导出全库事件——
  // 租户过滤经 `tasks` 自身关联：`tenantVia` = { 关联表, 关联列, 本表外键列 }。
  // task_event has no tenant column (column names are frozen), so tenant filtering joins
  // through tasks: tenantVia = { joined table, its column, this table's foreign key }.
  {
    name: 'task_event', file: 'task_event.jsonl', order: 'task_id, ts, id', tenant: null,
    tenantVia: { table: 'tasks', column: 'id', as: 'task_id' }, key: ['id'],
  },
  { name: 'tasks', file: 'tasks.json', asArray: true, order: 'id', tenant: 'tenant_id', key: ['id'] },
  { name: 'judgments', file: 'judgments.jsonl', order: 'id', tenant: 'tenant_id', key: ['id'] },
  {
    name: 'thresholds', file: 'thresholds.jsonl', order: 'id, version', tenant: 'tenant_id', key: ['id', 'version'],
  },
  // `criteria_state` 无租户列（列名冻结不能加），归属经 `thresholds` 关联：判据正文的
  // `threshold_ref` 对应 `thresholds.id` 且 `thresholds.tenant_id` = 导出租户；
  // 关联不上的判据态不进包（fail-closed，不回落全表）。
  // No tenant column (frozen): attribution joins thresholds on threshold_ref = thresholds.id
  // and thresholds.tenant_id = the exporting tenant; unattributable state rows are excluded.
  {
    name: 'criteria_state',
    file: 'criteria_state.jsonl',
    order: 'criterion_id, version',
    tenant: null,
    tenantViaThreshold: true,
    key: ['criterion_id', 'version'],
  },
  {
    name: 'sanitize_map',
    file: 'sanitize_map.jsonl',
    order: 'map_id, placeholder',
    tenant: 'tenant_id',
    key: ['map_id', 'placeholder'],
  },
];

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 装载判据，失败即抛错点名 `S1A_CRITERIA_DIR`——此前两处都 `catch {}` 吞成空集，
 * 目录不存在照常导出 rc=0，`attribution` 报 `owned:[]` 与「本租户不持任何判据」同形。
 * Load criteria or throw naming the dir: both call sites used to swallow the error as an
 * empty set, so a missing dir exported rc=0 with an attribution identical to "owns nothing".
 */
function loadCriteriaOrThrow(env) {
  try {
    return loadCriteria(env);
  } catch (err) {
    throw new Error(`export 判据装载失败：S1A_CRITERIA_DIR=${env.S1A_CRITERIA_DIR || '(unset)'}（${err.message}）`);
  }
}

/**
 * 判据归属：严格按 `(threshold id, version, tenant)` 可证伪且唯一。
 * 归属判据（任一不过即 fail-closed，state 行与 refs 都不进包，并记 unavailable 痕迹）：
 *  1. 本租户存在该 ref 的阈值行；
 *  2. 其中已复核（`reviewed_at` 非空）、未退役（`retired_at` 为空）的活跃行恰为一行
 *     （多活跃版本 ⇒ 归属歧义，拒）；
 *  3. 没有任何他租户持同一 ref（跨租户同 id ⇒ 引用不可溯源到本租户，拒）；
 *  4. 命中行的 `(id, version)` 全局唯一（无他租户重复键行，拒）。
 * 判据装载失败 ⇒ 抛错拒导出（rc≠0），不与「无归属」混为一谈：目录缺失 / 读不动是配置坏，
 * 不是「本租户一条判据都不持有」，静默导出空归属包等于把坏配置洗成合法读数。
 * Attribution is strict on `(threshold id, version, tenant)`: the owner must be a single
 * reviewed, non-retired row of this tenant; no other tenant may hold the same ref, and the
 * matched `(id, version)` must be globally unique. A criteria load failure refuses the
 * export outright — a broken dir is a broken config, never an empty attribution.
 */
function attributeOwnership(db, env, tenant) {
  const owned = new Map();
  const unavailable = [];
  const criteria = loadCriteriaOrThrow(env);
  for (const criterion of criteria) {
    const rows = db.prepare(
      `SELECT version, tenant_id, reviewed_at, retired_at FROM thresholds WHERE id = :ref`,
    ).all({ ref: criterion.thresholdRef });
    const mine = rows.filter((row) => row.tenant_id === tenant);
    const active = mine.filter((row) => row.reviewed_at !== null && row.retired_at === null);
    let reason = null;
    if (mine.length === 0) reason = 'threshold not owned by tenant';
    else if (active.length === 0) reason = 'threshold unreviewed or retired';
    else if (active.length > 1) reason = 'ambiguous active threshold versions for id+tenant';
    else if (rows.some((row) => row.tenant_id !== tenant)) reason = 'cross-tenant threshold id collision';
    else if (rows.filter((row) => row.version === active[0].version).length > 1) {
      reason = 'duplicate threshold (id, version) across tenants';
    }
    if (reason) {
      unavailable.push({ criterion_id: criterion.criterionId, threshold_ref: criterion.thresholdRef, reason });
      continue;
    }
    owned.set(criterion.criterionId, criterion);
  }
  return { owned, unavailable };
}

/**
 * 按表口径取行：有租户时按租户过滤——直过滤（`spec.tenant`）、经关联表（`spec.tenantVia`），
 * 或经 thresholds 归属（`spec.tenantViaThreshold`）；无租户参数全量（CLI 层负责打警示）。
 * Read rows in a stable order, tenant-filtered directly, through the joined table, or via
 * thresholds attribution. No tenant argument dumps the whole ledger; the CLI warns then.
 */
function rowsOf(db, spec, tenant, owned) {
  if (spec.tenant && tenant) {
    return db.prepare(`SELECT * FROM ${spec.name} WHERE ${spec.tenant} = ? ORDER BY ${spec.order}`).all(tenant);
  }
  if (spec.tenantVia && tenant) {
    const via = spec.tenantVia;
    return db.prepare(`SELECT * FROM ${spec.name} WHERE ${via.as} IN (SELECT ${via.column} FROM ${via.table} WHERE tenant_id = ?) ORDER BY ${spec.order}`)
      .all(tenant);
  }
  if (spec.tenantViaThreshold && tenant) {
    const ownedIds = [...owned.keys()];
    if (ownedIds.length === 0) return [];
    const placeholders = ownedIds.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM ${spec.name} WHERE criterion_id IN (${placeholders}) ORDER BY ${spec.order}`)
      .all(...ownedIds);
  }
  return db.prepare(`SELECT * FROM ${spec.name} ORDER BY ${spec.order}`).all();
}

/** 写一件并登记 / write one artefact and record it */
function writeArtefact(outDir, name, text) {
  const buffer = Buffer.from(text, 'utf8');
  fs.writeFileSync(path.join(outDir, name), buffer);
  return { path: name, sha256: sha256(buffer), bytes: buffer.length };
}

/** 判据引用清单：只给已归属判据的 id/version/正文 hash，不给正文 / owned references only */
function criteriaRefs(owned) {
  return [...owned.values()].map((criterion) => ({
    criterion_id: criterion.criterionId,
    criterion_version: criterion.criterionVersion,
    sha256: sha256(JSON.stringify(criterion)),
  }));
}

/** 写签名件 / write the signature artefact */
function writeSignature(outDir, manifestText, signKey) {
  const sig = signManifest(manifestText, signKey);
  writeArtefact(outDir, 'manifest.sig', `${JSON.stringify(sig, null, 1)}\n`);
}

/** 打一个包，返回 manifest / build the bundle, return the manifest */
function run(options) {
  const { db, env, outDir, tenant } = options;
  fs.mkdirSync(outDir, { recursive: true });
  // 无租户参数 ⇒ 全量导出（既有行为）：归属不裁剪，refs 与 state 全表带出；判据装载同样不许静默。
  // No tenant argument: whole-ledger export keeps its existing behaviour — no attribution cut,
  // but a criteria load failure still refuses instead of shipping a bundle with empty refs.
  let owned = new Map();
  let unavailable = [];
  if (tenant) {
    ({ owned, unavailable } = attributeOwnership(db, env, tenant));
  } else {
    for (const criterion of loadCriteriaOrThrow(env)) owned.set(criterion.criterionId, criterion);
  }
  const files = [];
  for (const spec of TABLES) {
    const rows = rowsOf(db, spec, tenant, owned);
    const text = spec.asArray
      ? `${JSON.stringify(rows, null, 1)}\n`
      : rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
    files.push(writeArtefact(outDir, spec.file, text));
  }
  files.push(writeArtefact(outDir, 'criteria.json', `${JSON.stringify(criteriaRefs(owned), null, 1)}\n`));
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = {
    schema_version: db.pragma('user_version', { simple: true }),
    files,
  };
  if (tenant) {
    manifest.attribution = {
      tenant,
      owned: [...owned.keys()],
      unavailable,
    };
  }
  // 签发钥三态：未设 ⇒ 不产 manifest.sig（仍允许导出，由导入侧默认口径拦截）；
  // 设了但空/纯空白 ⇒ 配置损坏，拒导出，不回落未配置态；非法 PEM 由 signature 层抛错。
  // Sign-key state: absent ⇒ no manifest.sig (export still allowed, the import side refuses);
  // blank ⇒ configuration corruption, refuse; an invalid PEM throws at the signature layer.
  const signState = keyState(env, 'S1A_EXPORT_SIGN_KEY');
  if (signState.mode === 'blank') {
    throw new Error('export 配置损坏：S1A_EXPORT_SIGN_KEY 为空/纯空白（须配置有效 PKCS8 PEM，或整体移除该变量）');
  }
  const signKey = signState.key;
  if (signKey) manifest.signed = true;
  const manifestText = `${JSON.stringify(manifest, null, 1)}\n`;
  if (signKey) writeSignature(outDir, manifestText, signKey);
  writeArtefact(outDir, 'manifest.json', manifestText);
  return manifest;
}

module.exports = { run, TABLES, sha256 };