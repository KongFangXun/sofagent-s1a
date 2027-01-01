'use strict';

/**
 * Gate 本机服务进程（RP-17 M2）：node:http 窄接口，只监听 127.0.0.1。
 *
 * 契约（入参 / 出参）：
 *   POST /egress
 *   入参 `{ tenant: string, payload: string, target: string, purpose: string }`
 *   出参 `{ band: local|strip|summarize|block, text: string, trace_id: string,
 *            criteriaVersion, objectsVersion, probabilities, provider, evidence,
 *            reasons, threshold, seal: {recorded, code, seq} }`
 *
 * Fail-closed 硬线：
 *  - 端口缺失 / 非法 ⇒ 拒启动（不回落默认端口、不绑 0.0.0.0）；
 *  - 非 POST / 非 `/egress` 路径 ⇒ 404；
 *  - 缺字段 / 坏 JSON / 体过大 ⇒ 400，回 block 语义；
 *  - 判定异常 / 留痕失败 / 留痕未配置 ⇒ block（不静默放行、不写本地日志冒充真链）；
 *  - 服务不生成业务答案：只出档位、脱敏后文本与留痕字段。
 */

const http = require('node:http');
const fs = require('node:fs');
const { judge, traceIdOf } = require('./judge');
const { recordGateEventAsync } = require('./seal');
const { BANDS } = require('./env');
const objects = require('./objects');
const rewrite = require('./rewrite');
const escalate = require('./escalate');
const quota = require('./quota');

/** 仅回环监听；绝不绑 0.0.0.0 / :: */
const LISTEN_HOST = '127.0.0.1';
/** 入参体上限 1 MiB（业务 payload 走本地环回，不接大上传） */
const MAX_BODY_BYTES = 1024 * 1024;
const ROUTE = '/egress';

/** 解析端口：严格十进制正整数（拒 `0x10` / `1e3` / `8080.0` / 小数），范围 1..65535，否则抛错拒启动 */
function resolvePort(env = process.env) {
  const raw = String(env.S1A_GATE_PORT || '').trim();
  if (raw === '') {
    throw Object.assign(new Error('S1A_GATE_PORT 未设置（服务端口缺失即拒启动 fail-closed）'), { code: 'E_GATE_PORT_MISSING' });
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw Object.assign(new Error(`S1A_GATE_PORT 非法（须为 1..65535 十进制整数）：${JSON.stringify(raw)}`), { code: 'E_GATE_PORT_INVALID' });
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
    throw Object.assign(new Error(`S1A_GATE_PORT 非法（须为 1..65535 整数）：${JSON.stringify(raw)}`), { code: 'E_GATE_PORT_INVALID' });
  }
  return n;
}

/** 入参校验：四字段均须非空字符串；返回错误列表（空数组即通过） */
function validateInput(body) {
  const errs = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return ['请求体须为 JSON 对象'];
  }
  for (const key of ['tenant', 'payload', 'target', 'purpose']) {
    const v = body[key];
    if (typeof v !== 'string' || v.trim() === '') errs.push(`缺字段或非法：${key}（须为非空字符串）`);
  }
  return errs;
}

/** 读 JSON 体；超限 / 解析失败回错 / read body with a hard size cap */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject(Object.assign(new Error('body too large'), { code: 'E_BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw === '' ? {} : JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('body 不是合法 JSON'), { code: 'E_BAD_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

/** 收口一条响应体 / assemble the response payload */
function responseOf(result, seal) {
  return {
    band: result.band,
    text: result.text,
    trace_id: result.trace_id,
    criteriaVersion: result.criteriaVersion,
    objectsVersion: result.objectsVersion,
    probabilities: result.probabilities,
    provider: result.provider,
    evidence: result.evidence,
    reasons: result.reasons,
    threshold: result.threshold,
    rewrite: result.rewrite || null,
    escalate: result.escalate || null,
    seal,
  };
}

/** 写一条 JSON 响应 / write a JSON response */
function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * 建服务实例。
 * @param {object} env 环境变量
 * @param {{decide?:function, record?:function}} options 测试缝：注入判定件 / 留痕
 */
function createServer(env = process.env, options = {}) {
  const record = options.record || recordGateEventAsync;
  const decide = options.decide;
  const judgeFn = options.judge || judge;
  const tracker = options.tracker || quota.singleton;

  return http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== ROUTE) {
      send(res, 404, { band: 'block', text: '', trace_id: null, reasons: ['route-not-found: 窄接口仅接受 POST /egress'], seal: { recorded: false, code: 'NO_ROUTE' } });
      return;
    }
    readBody(req).then(async (body) => {
      const errs = validateInput(body);
      if (errs.length > 0) {
        send(res, 400, { band: 'block', text: typeof body.payload === 'string' ? body.payload : '', trace_id: traceIdOf(body), reasons: errs, seal: { recorded: false, code: 'BAD_REQUEST' } });
        return;
      }
      let result;
      try {
        result = decide ? judgeFn(body, env, { decide }) : judgeFn(body, env);
      } catch (err) {
        send(res, 503, { band: 'block', text: String(body.payload || ''), trace_id: traceIdOf(body), reasons: [`judge-error: ${err.message.split('\n')[0]}`], seal: { recorded: false, code: 'JUDGE_ERROR' } });
        return;
      }

      // M3 summarize 档：异步本地改写层（计划段已过本机 / 输入残留闸）；失败回退纯规则文本
      let objectsLoaded = { ok: false, table: null };
      if (result.rewriteRequest) {
        try {
          objectsLoaded = objects.loadObjectTable(env);
          const rw = await rewrite.run(result.rewriteRequest, {
            // R1-M3-01：input 并入 trace_id，rewrite 事件 subject 留痕兜底贯通 judge 响应
            env, input: { ...body, trace_id: result.trace_id }, table: objectsLoaded.ok ? objectsLoaded.table : null,
          });
          result = { ...result, text: rw.text, rewrite: rw.info };
        } catch (err) {
          result = { ...result, reasons: [...(result.reasons || []), `rewrite-error: ${String(err && err.message || err).split('\n')[0]}`] };
        }
      }

      // M4 云端升级链（与 rewrite.run 同一边界、两段式：plan 闸 + 异步 run 段）：
      // 本机不可解（改写回退 / 本地分层未就位 / 超长）且 `S1A_GATE_ESCALATE=1` 才走升级链；
      // 默认关闭不升级（按既有 band 语义回退 / 转人）；升级输入为已脱敏文本，plan 段残留=0 复检；
      // 成功采用云端脱敏产物；失败 / 限流 / 预算超限 / 拒绝一律回退纯规则文本，不裸出；
      // 成功事件留痕未入链 ⇒ 不放行该升级结果（M2 口径 fail-closed）。
      try {
        const esc = await escalate.tryEscalate({
          input: { ...body, trace_id: result.trace_id },
          env, result, text: result.text,
          table: objectsLoaded.ok ? objectsLoaded.table : null, tracker,
        });
        if (esc.ok && esc.escalated) {
          if (esc.seal && esc.seal.recorded) {
            result = { ...result, text: esc.text, escalate: esc.info };
          } else {
            result = {
              ...result, escalate: esc.info,
              reasons: [...(result.reasons || []), `escalate-seal-unavailable: ${(esc.seal && esc.seal.code) || 'UNKNOWN'}（升级结果未入链，回退纯规则文本）`],
            };
          }
        } else {
          result = { ...result, escalate: esc.info };
        }
      } catch (err) {
        const reason = String(err && err.message || err).split('\n')[0];
        result = {
          ...result,
          reasons: [...(result.reasons || []), `escalate-error: ${reason}`],
          escalate: { outcome: 'fallback', code: 'REQUEST_FAILED', reason },
        };
      }

      // 每次判定（出域 / 拦截）都经真实 seal CLI 留痕；留痕失败 ⇒ 收口 block（fail-closed）
      let seal;
      try {
        seal = await record({ env, input: body, result });
      } catch (err) {
        seal = { recorded: false, code: 'SEAL_ERROR', reason: String(err && err.message || err) };
      }
      if (!seal.recorded) {
        result = { ...result, band: 'block', reasons: [...result.reasons, `seal-unavailable: ${seal.code}（留痕未入链，fail-closed）`] };
      }
      send(res, 200, responseOf(result, seal));
    }).catch((err) => {
      send(res, 400, { band: 'block', text: '', trace_id: null, reasons: [`${err.code || 'BAD_REQUEST'}: ${err.message.split('\n')[0]}`], seal: { recorded: false, code: 'BAD_REQUEST' } });
    });
  });
}

/** 起服务并返回 `{ server, port }`；端口非法 / 缺失抛错（拒启动） */
function runServer(env = process.env, options = {}) {
  const port = resolvePort(env);
  const server = createServer(env, options);
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.close(); reject(err); };
    server.once('error', onError);
    server.listen(port, LISTEN_HOST, () => {
      server.removeListener('error', onError);
      resolve({ server, port });
    });
  });
}

/** CLI 入口：`node service.js` 读 `S1A_GATE_PORT` 起服务；缺端口 / 非法 ⇒ 非零退出 */
function main(argv, env = process.env) {
  let port;
  try {
    port = resolvePort(env);
  } catch (err) {
    fs.writeSync(2, `gate-service: ${err.message}\n`);
    return 2;
  }
  const server = createServer(env);
  server.listen(port, LISTEN_HOST, () => {
    fs.writeSync(1, `gate-service: listening on ${LISTEN_HOST}:${port} (POST ${ROUTE})\n`);
  });
  server.on('error', (err) => {
    fs.writeSync(2, `gate-service: ${err.message}\n`);
    process.exit(2);
  });
  return 0;
}

module.exports = { createServer, runServer, resolvePort, validateInput, LISTEN_HOST, ROUTE, BANDS };

if (require.main === module) {
  process.exit(main(process.argv.slice(2), process.env));
}
