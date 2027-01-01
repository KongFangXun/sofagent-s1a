'use strict';

/**
 * 出域面：只有 `escalate` 带位出域；出域前必过 Gate 定档与脱敏；被拦则不上行、带位改 local。
 *
 * RP-17 M2 口径：
 *  - 上行前先经 Gate（`egress-gate` 三问四档）定档；`block` / `local` / 判定不可用 / 缺表 /
 *    不确定 / 未接 provider 一律 fail-closed ⇒ 降 local、原文不出本机；
 *  - `strip` / `summarize` 才进既有脱敏管道（映射落库、占位符回填）；管道再拦同样降 local；
 *  - `S1A_SANITIZE=off` 且需出域 ⇒ 报错（管道未就位，第三方档不可开）；
 *  - Gate 不生成业务答案；本面只回既有上行/拦截语义。
 *
 * Egress face: only the escalate band leaves the machine, after the Gate bands it and the
 * local pipeline redacts it. Block / local / unavailable / uncertain all close to local;
 * the original text never leaves when the Gate does not release it.
 */

const { sanitize } = require('./sanitize/pipeline');
const gate = require('./egress-gate');
const redact = require('./egress-gate/redact');
const { recordGateEvent } = require('./egress-gate/seal');

const LOCAL = 'local';

/**
 * 留痕收口（与 HTTP 服务链路同事件契约，E13 两链路贯通）：
 * 每次判定（出域 / 拦截）经真实 seal CLI 落 `record --event`；
 * 留痕未配 / 缺失 / 失败 / 超时 / 坏回执 ⇒ 收口 block（fail-closed，不静默放行、不写本地日志冒充真链）。
 */
function closeSealed(result, input, env) {
  // S2d-M3-01：先把同步面纯规则边界标注并入 rewrite 信息，再调 recordGateEvent 留痕，
  // 保证事件 detail.rewrite.boundary=rule-only-sync 与 code 同时入链；标注仅补 boundary，
  // 不改写 outcome / enabled / ready 等既有如实字段，不冒充已执行 run 段。
  if (result && result.rewrite) {
    result = { ...result, rewrite: { ...result.rewrite, boundary: 'rule-only-sync' } };
  }
  let seal;
  try {
    seal = recordGateEvent({ env, input, result });
  } catch (err) {
    seal = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err).split('\n')[0] };
  }
  if (!seal.recorded) {
    result = {
      ...result,
      band: 'block',
      seal,
      reasons: [...(result.reasons || []), `seal-unavailable: ${seal.code}（留痕未入链，fail-closed）`],
    };
  } else {
    result = { ...result, seal };
  }
  return result;
}

/**
 * 调一次 Gate 定档；异常也收口为 block（fail-closed，不裸出）。
 * 测试缝：`S1A_GATE_STUB_ANSWERS` 为 JSON 确定性桩回包（dev 夹具专用，生产不设）；
 * 键为 noul / choice / score，值即对应 dist；不设则走 adapter 既有 provider 链。
 */
function consultGate(input, env) {
  const options = {};
  const rawAnswers = String(env.S1A_GATE_STUB_ANSWERS || '').trim();
  let result;
  if (rawAnswers !== '') {
    let answers;
    try {
      answers = JSON.parse(rawAnswers);
    } catch (err) {
      return closeSealed(
        { band: 'block', text: input.payload, trace_id: null, reasons: [`gate-stub-answers-invalid: ${err.message.split('\n')[0]}`] },
        input, env,
      );
    }
    options.decide = (criterion) => ({ provider: 'stub', dist: answers[criterion.primitive], weightsSha: 'fixture' });
  }
  try {
    result = gate.judge(input, env, options);
  } catch (err) {
    result = {
      band: 'block',
      text: input.payload,
      trace_id: null,
      reasons: [`gate-error: ${String(err && err.message || err).split('\n')[0]}`],
    };
  }
  return closeSealed(result, input, env);
}

/**
 * 出域判定（同步面）：Gate 定档 → 对象表 → 规则管道 → 残留硬闸。
 *
 * 改写层口径（S2-M3-01 等效统一）：plan 段由 judge 经同一 `rewrite.plan` 闸定；
 * 本机模型 run 段由异步服务边界（`service.js` → `rewrite.run`）执行。本同步 CLI/进程内
 * 面不阻塞在本机模型传输，eligible 请求在此显式标注 `boundary='rule-only-sync'`，交付
 * 纯规则脱敏文本；plan/回退口径与服务路径一致，不裸出原文。
 */
function run(options) {
  const { action, payload, env, db, tenantId } = options;
  const original = String(payload == null ? '' : payload);
  if (action !== 'escalate') {
    return { line: 'egress: skipped(no egress)', text: original, sent: false, blocked: false };
  }
  if ((env.S1A_SANITIZE || '').trim() === 'off') throw new Error('sanitize pipeline absent');

  // ① Gate 定档（fail-closed：block / local / 不可用 / 不确定一律降 local）
  const decision = consultGate(
    { tenant: tenantId, payload: original, target: action, purpose: 'escalate' },
    env,
  );
  const held = decision.band === 'block' || decision.band === 'local' || !gate.BANDS.includes(decision.band);
  if (held) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      band: decision.band, reasons: decision.reasons,
    };
  }

  // ② 对象表装载：缺表 / 损坏 fail-closed，不放行裸出（FC-1）
  const objectsLoaded = gate.objects.loadObjectTable(env);
  if (!objectsLoaded.ok) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      reasons: [`objects-unavailable: ${objectsLoaded.reason}`], band: decision.band,
    };
  }

  // ③ 既有脱敏管道：映射落库、占位符回填；管道再拦同样降 local
  const report = sanitize(original, { db, tenantId });
  if (report.error) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      error: report.error, band: decision.band,
    };
  }
  if (report.blocked) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      band: decision.band,
    };
  }
  // ④ M3 规则管道：对象表关键词 / 正则在出站文本真替换；残留硬闸 >0 降 local 不裸出
  const red = redact.redactText(report.text, objectsLoaded.table);
  if (red.suspects.length > 0) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      band: decision.band, reasons: ['sanitize-suspect: 管道检出疑似片段，转人'],
    };
  }
  const residual = redact.residualScan(red.text, objectsLoaded.table);
  if (residual.count > 0) {
    return {
      line: 'egress: blocked→local', text: original, sent: false, blocked: true, action: LOCAL,
      band: decision.band, reasons: [`residual: 出站文本检出 ${residual.count} 处残留`],
    };
  }

  // ⑤ M3 改写层：plan 闸已在 judge 完成；本同步面不执行本机模型 run 段（归异步服务边界）。
  //    rewrite 信息已在 closeSealed 阶段并入 rule-only-sync 边界标注（与留痕口径一致），
  //    交付纯规则文本；与服务路径回退口径一致。
  const rewriteInfo = decision.rewrite || null;
  return {
    line: 'egress: allow', text: red.text, sent: true, blocked: false,
    mapId: report.mapId, band: decision.band, traceId: decision.trace_id,
    rewrite: rewriteInfo,
  };
}

module.exports = { run, LOCAL };
