'use strict';

/**
 * 游标与幂等键：同一 cron 同一分钟、同一文件同一版本，只建一个任务。
 * Cursors and idempotency keys: one task per (trigger, minute) and per (file, version).
 * 所有写库统一经 task-writer.createTask —— 触发面不自己拼 INSERT。
 * Every write goes through task-writer.createTask; the trigger plane never builds INSERTs.
 */

const crypto = require('node:crypto');
const { createTask } = require('../task-writer');

/** sha256 十六进制小写 / lowercase hex sha256 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 分钟粒度时间锚 YYYY-MM-DDTHH:MMZ / minute-granular time anchor */
function stampMinute(atIso) {
  const date = new Date(atIso);
  if (Number.isNaN(date.getTime())) throw new Error(`bad --at value: ${atIso}`);
  return `${date.toISOString().slice(0, 16)}Z`;
}

/** cron 幂等键：trigger_id ‖ at:分钟 / cron key: trigger id plus minute anchor */
function cronKey(triggerId, atIso) {
  return sha256(`${triggerId}\nat:${stampMinute(atIso)}`);
}

/** 文件幂等键：trigger_id ‖ 绝对路径 ‖ 内容 digest（mtime+size 同毫秒会撞键）/ file key */
function fileKey(triggerId, entry) {
  return sha256(`${triggerId}\n${entry.path}\n${entry.digest}`);
}

/** 由 cron 建任务 / create a task from a cron hit */
function createFromCron(config, trigger, atIso) {
  return createTask({
    tenantId: config.tenant_id,
    idempotencyKey: cronKey(trigger.id, atIso),
    domain: 'trigger',
    owner: 'process:trigger',
    acceptanceWhen: 'manual',
    payloadDigest: sha256(trigger.spec),
    triggerId: trigger.id,
  });
}

/** 由文件建任务 / create a task from one watched file */
function createFromFile(config, trigger, entry) {
  return createTask({
    tenantId: config.tenant_id,
    idempotencyKey: fileKey(trigger.id, entry),
    domain: 'trigger',
    owner: 'process:trigger',
    acceptanceWhen: 'manual',
    payloadDigest: entry.digest,
    triggerId: trigger.id,
  });
}

module.exports = { cronKey, fileKey, stampMinute, createFromCron, createFromFile };
