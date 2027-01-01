'use strict';

/**
 * 第三方档：只在显式授权后发一次请求；协议为系统一（System One）真实形态（Bearer 鉴权）。
 * Third-party tier: one request after explicit authorisation, speaking the real System One protocol.
 * 请求头 `Authorization: Bearer <key>`；体 `{model, state, questions:{q0}}`：state 默认 `''`，仅 `S1A_GATE_STATE_ENABLED==='1'` 时取 `options.state` 截断 ≤800 经 `guardEgress` 后外发；
 * 回包 `answers.q0`（noul/choice/score），旧 `{dist}` 兼容。纯函数前置闸（fail-closed）：buildBody 拒缺/空 question 与 choice 候选 <2；
 * parseReply 拒非字符串 model（空/缺回落请求模型）；noul 的 q0.noul 与 probabilities.yes 差 >0.02 或 yes+no 偏离 1±0.02 抛，
 * probabilities.no 非数字同归「含非有限数」抛；choice 声明外键（c0..cN 外，confidence/choice 豁免）抛；score 的 q0 只收 score 单标量（声明外兄弟键拒），标量须 ∈[0,1] 有限；
 * requireAuthority 的 key 须可见 ASCII `/^[\x21-\x7E]+$/`（拒空白/控制/NUL/非 ASCII），文案固定不回显原值；
 * call() 错误文案经 redact 剥 key（子进程 stderr 与回包 error 都可能回显 Bearer），回包 JSON null 不漏原生 TypeError；门控同步、每次请求一个子进程（synchronous gate, one child process per request）。
 */
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { normalizeDist, candidatesOf } = require('./dist');
const { parseSignals } = require('./signals');
const types = require('../sanitize/types');

const DEFAULT_URL = 'https://moark.invalid/v1/systemone';
const DEFAULT_MODEL = 'Intern-Decision-4B';
const TIMEOUT_MS = 5000;

/**
 * 受控通道本地规则闸（RP-17 M2）：第三方判定件请求体只允许带判据问题与候选，
 * 上行前先过本地规则层扫描——五类证件号 / 疑似片段命中即拒发请求（fail-closed）；
 * 外层出域定档由 Gate（egress.js 面）收口，本闸防止规则层命中的原文进入第三方请求体。
 * Controlled-channel local rule guard: block any rule-layer hit before the request leaves.
 */
function guardEgress(criterion, state = '') {
  const scanned = `${criterion.question || ''}\n${(candidatesOf(criterion) || []).join('\n')}\n${String(state || '')}`;
  const detected = types.detect(scanned);
  const suspects = types.findSuspects(scanned, detected.claimed, detected.suspects);
  if (detected.hits.length > 0 || suspects.length > 0) {
    throw Object.assign(new Error('第三方判定件请求体含规则层敏感片段，fail-closed 拒发'), { code: 'EGRESS_BLOCKED' });
  }
}

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 授权闸：授权变量与 Key 都要有；key 须可见 ASCII（S-3），失败文案固定不回显原值 / authorisation gate */
function requireAuthority(name, env) {
  if ((env.S1A_M3_AUTHORIZED || '') !== '1') throw new Error(`provider ${name} 需所有者授权与 Key`);
  const key = (env.S1A_DECIDER_KEY || '').trim();
  if (!key) throw new Error('provider 需所有者授权与 Key：S1A_DECIDER_KEY 为空');
  if (!/^[\x21-\x7E]+$/.test(key)) throw new Error('provider 需所有者授权与 Key：S1A_DECIDER_KEY 形态非法（须为可见 ASCII，不含空白/控制字符）');
  return key;
}

/** 子进程里跑一次请求并回打 JSON / one request inside a child process */
const RUNNER = `
const url = process.env.S1A_TARGET_URL;
const body = process.env.S1A_TARGET_BODY;
const key = process.env.S1A_TARGET_KEY;
const parsedUrl = new URL(url);
const lib = parsedUrl.protocol === 'https:' ? require('node:https') : require('node:http');
const req = lib.request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + key },
}, (res) => {
  let raw = '';
  res.on('data', (chunk) => { raw += chunk; });
  res.on('end', () => { process.stdout.write(raw); });
});
req.on('error', (err) => { process.stderr.write(err.message); process.exit(1); });
req.write(body);
req.end();
`;

/** 单请求超时毫秒：未设/空串回落 5000；合法整数 1..600000 采用；非整数或越界回落 5000 */
function timeoutMs(env) {
  const raw = env && env.S1A_DECIDER_TIMEOUT_MS !== undefined ? String(env.S1A_DECIDER_TIMEOUT_MS).trim() : '';
  if (!raw) return TIMEOUT_MS;
  const n = Number(raw);
  return /^\d+$/.test(raw) && n >= 1 && n <= 600000 ? n : TIMEOUT_MS;
}

/** 子进程最小环境白名单：基础运行变量（存在才拷）+ S1A_TARGET_* 三键，不透传宿主密钥与其它 S1A_* */
function childEnv(url, body, key) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return { ...env, S1A_TARGET_URL: url, S1A_TARGET_BODY: body, S1A_TARGET_KEY: key };
}

/**
 * 组装 System One 请求体（纯函数，不联网）：noul / choice / score 三原语，state 缺省空串、上限 800 字符，
 * 未知原语一律抛错（fail-closed）。score 标签为数值数组 [0,1]，回包取 q0.score 单标量。
 * Build the System One body (pure): noul / choice / score; optional state capped at 800 chars;
 * unknown primitives throw (fail-closed).
 */
function buildBody(criterion, model, state = '') {
  const primitive = criterion && criterion.primitive;
  const question = criterion && criterion.question;
  if (typeof question !== 'string' || question.trim() === '') {
    throw new Error('第三方档判据缺 question（须为非空字符串，fail-closed）');
  }
  let q0;
  if (primitive === 'noul') {
    q0 = { type: 'noul', instructions: question, criteria: { yes: '满足', no: '不满足' } };
  } else if (primitive === 'choice') {
    const cands = criterion && criterion.candidates;
    if (!Array.isArray(cands) || cands.length < 2) {
      throw new Error('第三方档 choice 判据缺 candidates（须为至少 2 项的数组，fail-closed）');
    }
    const criteria = {};
    cands.forEach((cand, i) => { criteria[`c${i}`] = cand; });
    q0 = { type: 'choice', instructions: question, criteria };
  } else if (primitive === 'score') {
    // System One score：criteria 为数值标签数组（0/1）；回包取 q0.score 单标量（见 parseReply）。
    // 标签集合固定 0/1，与判据候选表的映射在解析侧完成；不放宽候选键集校验。
    q0 = { type: 'score', instructions: question, criteria: [0, 1] };
  } else {
    throw new Error(`第三方档不支持 ${String(primitive)} 原语（fail-closed）`);
  }
  const name = (typeof model === 'string' && model.trim()) || DEFAULT_MODEL;
  return { model: name.trim(), state: String(state == null ? '' : state).slice(0, 800), questions: { q0 } };
}

/** choice 回包 probabilities 的元字段白名单（非概率键）/ meta keys allowed beside c0..cN */
const PROB_META_KEYS = new Set(['confidence', 'choice']);

/** 回包 model 归一：非字符串即抛；空/缺回落 fallbackModel，再无则 `unknown` / resolve reply model */
function resolveModel(parsed, fallbackModel) {
  if (parsed && typeof parsed === 'object' && parsed.model !== undefined && parsed.model !== null) {
    if (typeof parsed.model !== 'string') {
      throw new Error('第三方判定件回包 model 非字符串（fail-closed）');
    }
    if (parsed.model.trim() !== '') return parsed.model.trim();
  }
  const fb = typeof fallbackModel === 'string' ? fallbackModel.trim() : '';
  return fb || 'unknown';
}

/**
 * 解析回包（纯函数）：优先 System One `answers.q0`（noul 取 `q0.noul`，否则 `probabilities.yes`；
 * choice 按 candidates 顺序取 `probabilities.c0..cN` 成数组），再交 `normalizeDist` 统一复核；
 * 兼容旧占位 `{dist}`；两者皆缺即抛（回包残缺）。前置闸：`model` 非字符串抛；noul 的 `noul` 与
 * `probabilities.yes` 差 > 0.02 或 `yes+no` 偏离 1±0.02 抛「回包自相矛盾」；choice 的 `probabilities`
 * 出现声明外键（`c0..cN` 之外，`confidence` / `choice` 豁免）抛。
 * Parse a reply (pure): System One `answers.q0` first, then the legacy `{dist}` shape; both go
 * through normalizeDist so one validator guards both. Anything else throws.
 */
function parseReply(parsed, criterion, fallbackModel) {
  // 双信号（RP-3 接入，与 self 档同口径）：顶层 energy/preview 经 signals 模块校验；
  // 两种回包形态（System One answers.q0 与旧 {dist}）都取顶层双信号；非法形状 fail-closed
  // 抛出（走既有判定失败口），缺失/null=未测；顶层未知多余键静默忽略。energy 只读不参与 action。
  // Two optional signals parsed from the top-level reply in both shapes; bad shapes fail closed.
  const signals = parseSignals(parsed);
  if (parsed && typeof parsed === 'object' && parsed.answers && parsed.answers.q0) {
    const q0 = parsed.answers.q0;
    const model = resolveModel(parsed, fallbackModel);
    const primitive = criterion && criterion.primitive;
    if (primitive === 'noul') {
      const probs = q0.probabilities && typeof q0.probabilities === 'object' ? q0.probabilities : null;
      const pYes = probs && typeof probs.yes === 'number' ? probs.yes : undefined;
      // `no` 的原始值单独取：非数字（字符串/null/对象）时下方 `pNo` 为 undefined 会静默跳过 `yes+no` 校验，
      // 须与 NaN/Infinity 同归「含非有限数」抛——否则端点只要把 no 写成字符串就能绕开和校验。
      const noRaw = probs ? probs.no : undefined;
      const pNo = typeof noRaw === 'number' ? noRaw : undefined;
      if ((pYes !== undefined && !Number.isFinite(pYes)) || (pNo !== undefined && !Number.isFinite(pNo))
        || (probs && 'no' in probs && typeof noRaw !== 'number')) {
        throw new Error('第三方判定件回包自相矛盾：answers.q0.probabilities 含非有限数');
      }
      const raw = typeof q0.noul === 'number' ? q0.noul : pYes;
      if (typeof raw !== 'number') throw new Error('第三方判定件回包残缺：answers.q0 缺 noul / probabilities.yes');
      if (typeof q0.noul === 'number' && pYes !== undefined && Math.abs(q0.noul - pYes) > 0.02) {
        throw new Error('第三方判定件回包自相矛盾：answers.q0.noul 与 probabilities.yes 不一致');
      }
      if (pYes !== undefined && pNo !== undefined && Math.abs((pYes + pNo) - 1) > 0.02) {
        throw new Error('第三方判定件回包自相矛盾：answers.q0.probabilities.yes + no 偏离 1±0.02');
      }
      return { dist: normalizeDist({ noul: raw }, criterion), model, energy: signals.energy, preview: signals.preview };
    }
    if (primitive === 'choice') {
      const probs = q0.probabilities;
      if (!probs || typeof probs !== 'object') throw new Error('第三方判定件回包残缺：answers.q0 缺 probabilities');
      const cands = candidatesOf(criterion);
      const stray = Object.keys(probs).filter((k) => {
        if (PROB_META_KEYS.has(k)) return false;
        const m = /^c(\d+)$/.exec(k);
        return !m || Number(m[1]) >= cands.length;
      });
      if (stray.length > 0) {
        throw new Error(`第三方判定件回包自相矛盾：answers.q0.probabilities 含声明外键 ${stray.join(',')}`);
      }
      const values = cands.map((_, i) => probs[`c${i}`]);
      if (values.length === 0 || values.some((v) => typeof v !== 'number')) {
        throw new Error('第三方判定件回包残缺：answers.q0.probabilities 缺 c0..cN');
      }
      return { dist: normalizeDist(values, criterion), model, energy: signals.energy, preview: signals.preview };
    }
    if (primitive === 'score') {
      // q0 键集白名单：只收 score 单标量；声明外兄弟键（type/probabilities/extra 等）fail-closed 拒，
      // 与 choice 的 stray-key 闸对齐；标量过闸后下游 judge.scoreOf 再做恰一风险键复核（双闸兜底）。
      const stray = Object.keys(q0).filter((k) => k !== 'score');
      if (stray.length > 0) {
        throw new Error(`第三方判定件回包自相矛盾：answers.q0 含声明外键 ${stray.join(',')}`);
      }
      const raw = typeof q0.score === 'number' ? q0.score : undefined;
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
        throw new Error('第三方判定件回包残缺：answers.q0.score 须为 ∈[0,1] 的有限标量');
      }
      const cands = candidatesOf(criterion);
      if (cands.length === 0) throw new Error('score 判据未声明候选键，fail-closed');
      const block = Object.create(null);
      block[cands[0]] = raw;
      return { dist: normalizeDist({ score: block }, criterion), model,
        energy: signals.energy, preview: signals.preview };
    }
    throw new Error('第三方判定件回包残缺：不支持的判据原语（fail-closed）');
  }
  if (parsed && typeof parsed === 'object' && 'dist' in parsed) {
    return { dist: normalizeDist(parsed.dist, criterion), model: resolveModel(parsed, fallbackModel),
      energy: signals.energy, preview: signals.preview };
  }
  throw new Error('第三方判定件回包残缺：缺 answers.q0 与 dist');
}

/**
 * 发请求并解析，只回解析后的 JSON。错误文案经 `redact` 剥 key：子进程 stderr（网络栈/端点回显）与
 * 回包 `error` 字段都可能被恶意端点塞回 `Authorization: Bearer <key>` 原文，直通即 key 进 s1a stdout
 * 与桥方 console.error。回包 JSON `null` 的 `error` 用 `?.` 守住（否则原生 TypeError 逃出）。
 * Send and parse; only the parsed reply is used. Error text passes through `redact` so a hostile
 * endpoint echoing the Bearer key via stderr or the reply's `error` field never leaks it.
 */
function call(criterion, env, key, model, state) {
  const redact = (s) => String(s).split(key).join('<redacted>');
  const url = (env.S1A_DECIDER_URL || '').trim() || DEFAULT_URL;
  // 协议闸在授权闸之后、发请求之前：Bearer 明文走 http 等于把 Key 交给路上任何一个中间人。
  // 用 WHATWG `new URL()` 解析：scheme 由解析器统一小写（`HTTPS://` 与 `https://` 同义），
  // 畸形/裸 scheme（如 `https:`）直接解析失败 → `DECIDER_URL_INSECURE`，不把内部堆栈漏出去。
  // Protocol gate after authorisation and before the request: a Bearer token must not travel in the clear.
  // Parsed with WHATWG URL: scheme is case-insensitive, malformed URLs are refused as DECIDER_URL_INSECURE.
  let target;
  try {
    target = new URL(url);
  } catch {
    throw Object.assign(new Error(`第三方判定件地址须为合法 https URL：${url.split('?')[0]}`), { code: 'DECIDER_URL_INSECURE' });
  }
  // 仅回环 http（127.0.0.1 / localhost / ::1）放行；非回环 http 拒 DECIDER_URL_INSECURE。
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  const loopbackHost = target.hostname.replace(/^\[|\]$/g, '');
  const loopbackHttp = target.protocol === 'http:' && loopbackHosts.has(loopbackHost);
  if (target.protocol !== 'https:' && !loopbackHttp) {
    throw Object.assign(new Error(`第三方判定件地址须为 https 或本机回环：${url.split('?')[0]}`), { code: 'DECIDER_URL_INSECURE' });
  }
  const body = JSON.stringify(buildBody(criterion, model, state));
  const out = spawnSync(process.execPath, ['-e', RUNNER], {
    encoding: 'utf8',
    timeout: timeoutMs(env),
    env: childEnv(url, body, key),
  });
  if (out.error && out.error.code === 'ETIMEDOUT') throw new Error('第三方判定件超时');
  if (out.status !== 0) throw new Error(`第三方判定件请求失败：${redact(String(out.stderr).trim())}`);
  let parsed;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    throw new Error('第三方判定件回包非 JSON');
  }
  if (parsed?.error) throw new Error(`第三方判定件报错：${redact(parsed.error)}`);
  return parsed;
}

/** 第三方档判定 / decide with the third-party tier */
function decide(criterion, env = process.env, options = {}) {
  const name = (env.S1A_GATE_PROVIDER || 'moark').trim() || 'moark';
  const key = requireAuthority(name, env);
  // 默认关总开关：非 '1' 时 state 恒为 ''，与基线请求体逐字节一致，guardEgress 也不因 state 拦截。
  const state = env.S1A_GATE_STATE_ENABLED === '1' && options && options.state != null ? String(options.state) : '';
  guardEgress(criterion, state);
  const requestedModel = (env.S1A_DECIDER_MODEL || '').trim() || DEFAULT_MODEL;
  const parsed = call(criterion, env, key, requestedModel, state);
  const { dist, model, energy, preview } = parseReply(parsed, criterion, requestedModel);
  return { provider: name, dist, weightsSha: sha256(`${name}:${model}`), model, energy, preview };
}

module.exports = { decide, requireAuthority, buildBody, parseReply, DEFAULT_URL, DEFAULT_MODEL };
