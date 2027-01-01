'use strict';

/**
 * 功能开关：读 `$S1A_HOME/flags.json`，缺省全 false。
 * Feature flags from `$S1A_HOME/flags.json`; every gate defaults to off.
 * 关闭只影响「该职能是否生效」，判定与 judgments 仍照常落行 —— 记录真实判定。
 * Off means the capability does not act; the judgment itself is still recorded as decided.
 */

const fs = require('node:fs');
const path = require('node:path');
const { dbHome } = require('../migrate');

const KNOWN = ['gate.self_answer', 'gate.compress', 'gate.pregate', 'gate.postgate', 'gate.egress'];

/** 开关文件 / flags file */
function flagsFile(env) {
  return path.join(dbHome(env), 'flags.json');
}

/** 读全部开关：文件缺失或非法即全 false，不报错 / read all flags, default off */
function all(env = process.env) {
  const result = {};
  for (const name of KNOWN) result[name] = false;
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(flagsFile(env), 'utf8'));
  } catch {
    return result;
  }
  if (!raw || typeof raw !== 'object') return result;
  for (const name of KNOWN) result[name] = raw[name] === true;
  return result;
}

/** 单个开关 / one flag */
function get(env, name) {
  return all(env)[name] === true;
}

module.exports = { all, get, KNOWN, flagsFile };
