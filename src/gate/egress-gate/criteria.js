'use strict';

/**
 * Gate 三问判据装载：复用 `gate/criteria.js` 的判据口径（PRIMITIVES / REQUIRED 校验、
 * 缺版本 / 缺字段 fail-closed），不改既有 criteria.js 语义。
 *
 * 既有 criteria.js 读 `S1A_CRITERIA_DIR`；本模块 env 为 `S1A_GATE_CRITERIA`，
 * 这里拼一份视图 env 把 Gate 目录映射过去，校验与归一仍走那一份正本。
 * Reuse the shared criteria loader caliber through a view env; no second validator copy.
 */

const path = require('node:path');
const shared = require('../criteria');
const { criteriaDir, QUESTION_ORDER } = require('./env');

/** 装载并按三问固定顺序归一 / load and order by the fixed Q1→Q2→Q3 sequence */
function loadGateCriteria(env = process.env) {
  const dir = criteriaDir(env);
  const view = { ...env, S1A_CRITERIA_DIR: dir };
  const all = shared.loadCriteria(view);
  const byPrimitive = new Map();
  for (const criterion of all) {
    if (byPrimitive.has(criterion.primitive)) {
      throw new Error(`Gate 判据原语重复：${criterion.primitive}（${criterion.criterionId}）`);
    }
    byPrimitive.set(criterion.primitive, criterion);
  }
  const missing = QUESTION_ORDER.filter((p) => !byPrimitive.has(p));
  if (missing.length > 0) {
    throw new Error(`Gate 判据缺原语：${missing.join(', ')}（缺版本 / 缺文件 fail-closed）`);
  }
  const ordered = QUESTION_ORDER.map((p) => byPrimitive.get(p));
  return {
    list: ordered,
    byPrimitive,
    /** 判据版本指纹：id:version 字典序拼合后取前 16 hex，供留痕与复算对账 */
    version: versionOf(ordered),
  };
}

/** 判据集版本指纹 / criteria-set fingerprint */
function versionOf(list) {
  const crypto = require('node:crypto');
  const parts = list.map((c) => `${c.criterionId}:${c.criterionVersion}`).sort();
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/** 夹具判据目录绝对路径（dev-pass 默认位）/ bundled fixture criteria dir */
function fixtureCriteriaDir() {
  return path.join(__dirname, 'fixtures', 'criteria');
}

module.exports = { loadGateCriteria, fixtureCriteriaDir };
