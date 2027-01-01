'use strict';

/**
 * 判定之后的收尾：带位行 → 路由 → 后置门 → 落 judgment。
 * Finishing a decided request: band lines, routing, post gates, then the judgment.
 * 路由报错时**仍先落 judgment 再返回该码**：泄漏发生在放行之后，判定结论不改。
 * An error code still gets its judgment persisted first; the verdict itself is unchanged.
 */

const { route } = require('./route');
const { postgate } = require('./postgate');
const { insertJudgment } = require('../task-writer');
const decider = require('./decider');
const flags = require('./flags');

/** 压缩留痕八字段 / the eight compression fields kept on the judgment */
function compressionRecord(result) {
  return {
    state: result.assembled.state,
    noul_A: result.noulA,
    noul_B: result.noulB,
    len_before: result.assembled.lenBefore,
    len_after: result.assembled.lenAfter,
    digest_sha256: result.assembled.digestSha,
    downstream_ok: null,
    dropped_reason: result.assembled.droppedReason,
  };
}

/** 落一条 judgment / persist one judgment */
function persist(options) {
  const { task, hit, decision, resolved, compression, sessionId, evidenceText, actionRef, env } = options;
  return insertJudgment({
    env,
    tenantId: task.tenant_id,
    taskId: task.id,
    sessionId: sessionId || null,
    criterionId: hit.criterionId,
    criterionVersion: hit.criterionVersion,
    primitive: hit.primitive,
    probability: decision.dist,
    action: resolved.action,
    verdict: resolved.verdict,
    thresholdState: resolved.stateName,
    thresholdTableVersion: resolved.version,
    weightsSha: decision.weightsSha,
    evidenceDigest: decider.sha256(String(evidenceText)),
    provider: decision.provider,
    actionRef: actionRef || null,
    compression: compression ? compressionRecord(compression) : null,
  });
}

/** ⑦ 路由 + ⑧ 后置门 / route then post gates */
function routeAndPost(options) {
  const routed = route(options);
  const lines = [routed.line];
  if (routed.warn) lines.push(routed.warn);
  if (routed.code !== 0) return { lines, code: routed.code };
  if (routed.executed && flags.get(options.env, 'gate.postgate')) {
    lines.push(postgate({
      env: options.env, taskId: options.taskId, status: options.status,
      retry: () => require('./dispatch').dispatch(options),
    }).line);
  } else if (routed.executed) {
    lines.push('postgate: skipped(flag off)');
  }
  return { lines, code: 0 };
}

/** 判定之后的收尾 / finish one request */
function finish(options, ctx) {
  const { task, hit, decision, resolved, compression, staged, lines, db, env } = ctx;
  lines.push(`top1=${resolved.top1.toFixed(4)} band=${resolved.band}`);
  lines.push(`action=${resolved.action} verdict=${resolved.verdict}`
    + ` threshold_version=${resolved.version === null ? 'NULL' : resolved.version}`
    + ` state=${resolved.stateName}`);
  // 出域开关只改路由，不改已判定的 action。/ egress flag reroutes only.
  const routeAction = staged.reroute && resolved.action === 'escalate' ? 'local' : resolved.action;
  const routed = routeAndPost({
    db, task, taskId: task.id, action: routeAction, env, status: task.status,
    tenantId: task.tenant_id, sessionId: options.sessionId,
    source: task.trigger_id || 'manual',
  });
  lines.push(...routed.lines);
  // b：路由失败也要留判定；泄漏只改 result，不改 verdict。
  // b: persist even when routing failed; a leak changes result, never the verdict.
  lines.push(`judgment: ${persist({
    task, hit, decision, resolved, compression, actionRef: options.actionRef,
    sessionId: options.sessionId, env, evidenceText: staged.evidenceText,
  })}`);
  return { lines, code: routed.code };
}

module.exports = { finish, persist, compressionRecord, routeAndPost };
