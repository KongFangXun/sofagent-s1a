'use strict';

/**
 * Gate（出域闸门）M1 核心判定模块（D2 甲：s1a 新模块）。
 *
 * 对外窄接口：`judge({tenant, payload, target, purpose}, env)` →
 * `{band, text, trace_id, criteriaVersion, probabilities, provider, ...}`。
 * M2 服务化直接复用本入口；本批不启进程、不改 judgments 22 列、不生成业务答案。
 */

const { judge } = require('./judge');
const envx = require('./env');

module.exports = {
  judge,
  BANDS: envx.BANDS,
  QUESTION_ORDER: envx.QUESTION_ORDER,
  // 供测试 / M2 复用的内部件
  breaker: require('./breaker'),
  objects: require('./objects'),
  thresholds: require('./thresholds'),
  redact: require('./redact'),
  rewrite: require('./rewrite'),
  roles: require('./roles'),
  escalate: require('./escalate'),
  quota: require('./quota'),
  envelope: require('./envelope'),
  inbound: require('./inbound'),
  thirdparty: require('./thirdparty'),
};
