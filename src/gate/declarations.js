'use strict';

/**
 * 动作声明表：读 `$S1A_ACTIONS_DIR/*.json`。
 * Action declarations read from `$S1A_ACTIONS_DIR/*.json`.
 * 字段：`action_ref` · `when` · `reversible` · `approvers[]`；缺目录按空表处理，
 * 于是任何未声明的动作都会被 ⑤ 判 `undeclared`（fail-closed）。
 * A missing directory yields an empty table, so every action becomes undeclared.
 */

const fs = require('node:fs');
const path = require('node:path');

/** 声明目录（可为空）/ declarations directory, may be absent */
function actionsDir(env = process.env) {
  const dir = (env.S1A_ACTIONS_DIR || '').trim();
  return dir === '' ? null : path.resolve(dir);
}

/** 单条声明的字段形态 / validate one declaration */
function normalize(raw, file) {
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: not an object`);
  if (!raw.action_ref) throw new Error(`${file}: missing action_ref`);
  if (typeof raw.when !== 'string' || raw.when === '') throw new Error(`${file}: missing when`);
  if (typeof raw.reversible !== 'boolean') throw new Error(`${file}: reversible must be boolean`);
  if (!Array.isArray(raw.approvers)) throw new Error(`${file}: approvers must be an array`);
  return {
    actionRef: String(raw.action_ref),
    when: raw.when,
    reversible: raw.reversible,
    approvers: raw.approvers.map(String),
  };
}

/** 读全部声明，按 action_ref 索引 / load every declaration keyed by action_ref */
function loadDeclarations(env = process.env) {
  const dir = actionsDir(env);
  const map = new Map();
  if (!dir || !fs.existsSync(dir)) return map;
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const decl = normalize(raw, file);
    map.set(decl.actionRef, decl);
  }
  return map;
}

module.exports = { loadDeclarations, actionsDir };
