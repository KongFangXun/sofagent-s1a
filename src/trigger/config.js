'use strict';

/**
 * 触发器配置：读 `$S1A_HOME/triggers.json` 并校验。
 * Trigger config: read and validate `$S1A_HOME/triggers.json`.
 * 缺失项一律抛错并指名 —— CLI 打印后以非 0 退出，不静默降级。
 * Missing fields throw with the field name; the CLI reports and exits non-zero.
 */

const fs = require('node:fs');
const path = require('node:path');
const { dbHome } = require('../migrate');

const TYPES = new Set(['cron', 'file_watch']);

/** 配置文件绝对路径 / absolute path of the config file */
function configFile(env = process.env) {
  return path.join(dbHome(env), 'triggers.json');
}

/** 单条触发器校验 / validate one trigger entry */
function checkTrigger(trigger, index) {
  const where = `triggers[${index}]`;
  if (!trigger || typeof trigger !== 'object') throw new Error(`${where}: not an object`);
  if (!trigger.id) throw new Error(`${where}: missing id`);
  if (!TYPES.has(trigger.type)) {
    throw new Error(`${where} ${trigger.id}: type must be cron or file_watch`);
  }
  if (typeof trigger.spec !== 'string' || trigger.spec.trim() === '') {
    throw new Error(`${where} ${trigger.id}: missing spec`);
  }
  if (trigger.type === 'file_watch' && !path.isAbsolute(trigger.spec)) {
    throw new Error(`${where} ${trigger.id}: file_watch spec must be an absolute directory`);
  }
}

/** 整份配置校验 / validate the whole config */
function checkConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('triggers.json: not an object');
  if (!config.tenant_id || typeof config.tenant_id !== 'string') {
    throw new Error('triggers.json: missing tenant_id');
  }
  if (!Array.isArray(config.triggers)) throw new Error('triggers.json: triggers must be an array');
  config.triggers.forEach(checkTrigger);
  return config;
}

/** 读并校验配置 / read and validate the config file */
function loadConfig(env = process.env) {
  const file = configFile(env);
  if (!fs.existsSync(file)) throw new Error(`triggers.json not found: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`triggers.json is not valid JSON: ${err.message}`);
  }
  return checkConfig(parsed);
}

module.exports = { configFile, loadConfig, checkConfig };
