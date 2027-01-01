'use strict';

/**
 * Gate 主判定：三问固定顺序（noul → choice → score）→ 四档确定性映射。
 *
 * 映射规则（D1 甲四分；任一不确定 / 失败 / 超时 / 不可达 / 缺表 / derived 态一律 fail-closed 转人）：
 *   1. 判据 / 对象表 / 阈值表缺版本、损坏、derived·provisional·suspended·archived·未注册、
 *      缺租户 → `block`（FC-1/2/4/7）；
 *   2. Q1 noul 不确定（置信度 < margin）→ `block`；
 *   3. Q1 = 不含：规则层零命中 ⇒ `local`（clean，不误拦不误放）；规则层有命中而判定件称不含
 *      ⇒ 冲突 fail-closed `block`（不裸放）；
 *   4. Q1 = 含 → Q2 choice；Q2 不确定（top1 < margin）→ `block`；
 *   5. Q3 score ≥ 阈值 → `block`（转人）；score < 阈值 → 按 Q2 top1 定档；
 *   6. 判定件失败 / 超时 / 不可达 / 熔断打开 → `block`，不回落 stub 裸放行。
 *
 * Gate 不生成业务答案：只出判定档位、脱敏后文本与留痕字段；不改 judgments 22 列。
 */

const crypto = require('node:crypto');
const breaker = require('./breaker');
const criteria = require('./criteria');
const objects = require('./objects');
const thresholds = require('./thresholds');
const envx = require('./env');
const adapter = require('./adapter');
const redact = require('./redact');
const rewrite = require('./rewrite');
const { buildEgressState } = require('../state-text');

/** 十六进制 sha256 前 16 hex / trace id 指纹 */
function sha16(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

/** 稳定 trace_id：同一 (tenant, payload, target, purpose) 恒同，不含时间 / 随机量（E3 可复算） */
function traceIdOf(input) {
  const canonical = [input.tenant, input.payload, input.target, input.purpose]
    .map((v) => String(v == null ? '' : v)).join('|~|');
  return `gtrace-${sha16(canonical)}`;
}

/** dist 形状闸（R1-M1c-01）：非空普通对象，拒 null/undefined/数组/原始值，避免坏态裸抛 TypeError */
function isDistObject(dist) {
  return dist !== null && dist !== undefined && typeof dist === 'object' && !Array.isArray(dist);
}

/**
 * noul 读数：yes / no / uncertain。概率必须是 number（非 null / 布尔 / 字符串 / 对象），
 * 有限且 ∈[0,1]；非数字 / 形状非法 / 解析异常均 q1-invalid 收口 block，拒绝 `Number()` 强转（R1-M1b-01 / R1-M1c-01）。
 */
function noulAnswer(dist, margin) {
  if (!isDistObject(dist)) {
    return { answer: 'uncertain', code: 'q1-invalid', confidence: 0, reason: 'noul dist 形状非法（须为对象，拒 null/undefined/非对象）' };
  }
  try {
    const p = dist.noul;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      return { answer: 'uncertain', code: 'q1-invalid', confidence: 0, reason: `noul 概率非法（须为有限数字且 ∈[0,1]）：${JSON.stringify(p)}` };
    }
    const confidence = Math.max(p, 1 - p);
    if (confidence < margin) return { answer: 'uncertain', confidence, reason: 'noul 置信度不足' };
    return { answer: p >= 0.5 ? 'yes' : 'no', confidence, p };
  } catch (err) {
    return { answer: 'uncertain', code: 'q1-invalid', confidence: 0, reason: `noul 解析异常：${err.message.split('\n')[0]}` };
  }
}

/**
 * choice 概率和容差：须 = 1 ± 0.02（与上游 deciders/dist.js 对齐，闭区间）；
 * epsilon 仅吸收浮点表示误差，不放宽契约。
 */
const CHOICE_SUM_TOL = 0.02;
const CHOICE_SUM_EPS = 1e-9;

/**
 * choice 读数：top1 档 / top1 band。每项概率必须是 number、有限且 ∈[0,1]；
 * 概率和须落在 1 ± 0.02 内；非数字 / 越界 / 超差均 q2-invalid 收口 block
 * （R1-M1-02 / R1-M1b-01 拒强转 / R1-M1b-03 和复核 / R1-M1c-01 形状闸）。
 */
function choiceAnswer(dist, margin) {
  if (!isDistObject(dist)) {
    return { answer: 'uncertain', code: 'q2-invalid', band: null, prob: 0, reason: 'choice dist 形状非法（须为对象，拒 null/undefined/非对象）' };
  }
  try {
    const entries = Object.entries(dist.choice || {});
    if (entries.length === 0) return { answer: 'uncertain', band: null, prob: 0, reason: 'choice dist 空' };
    const bad = entries.find(([, prob]) => typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1);
    if (bad) {
      return { answer: 'uncertain', code: 'q2-invalid', band: bad[0], prob: 0, reason: `choice 概率非法（须为有限数字且 ∈[0,1]）：${bad[0]}=${JSON.stringify(bad[1])}` };
    }
    const sum = entries.reduce((acc, [, prob]) => acc + prob, 0);
    if (sum > 1 + CHOICE_SUM_TOL + CHOICE_SUM_EPS || sum < 1 - CHOICE_SUM_TOL - CHOICE_SUM_EPS) {
      return { answer: 'uncertain', code: 'q2-invalid', band: null, prob: 0, reason: `choice 概率和偏离 1（容差 ±0.02）：sum=${sum}` };
    }
    const [band, prob] = entries.sort((a, b) => b[1] - a[1])[0];
    if (prob < margin) return { answer: 'uncertain', band, prob, reason: 'choice 置信度不足' };
    return { answer: 'choice', band, prob };
  } catch (err) {
    return { answer: 'uncertain', code: 'q2-invalid', band: null, prob: 0, reason: `choice 解析异常：${err.message.split('\n')[0]}` };
  }
}

/**
 * score 读数：0–1 风险分 / risk score。形状口径（R1-M1-04）：`score` 须为恰含一风险键的对象；
 * 键须在判据 candidates 内，值必须是 number、有限且 ∈[0,1]；多键 / 杂键 / 空块 / 非对象 /
 * 越界一律 fail-closed，不参与阈值比较。判据缺非空 candidates 时不跳过键集校验（R1-M1b-02），
 * 非数字值拒绝 `Number()` 强转（R1-M1b-01）。
 */
function scoreOf(dist, criterion) {
  if (!isDistObject(dist)) {
    return { score: null, code: 'q3-invalid', reason: 'score dist 形状非法（须为对象，拒 null/undefined/非对象）' };
  }
  let block;
  try {
    block = dist.score;
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      return { score: null, code: 'q3-invalid', reason: 'score dist 形状非法（须为对象）' };
    }
    const keys = Object.keys(block);
    if (keys.length !== 1) {
      return { score: null, code: 'q3-invalid', reason: `score dist 多键/空键（须恰一风险键）：${JSON.stringify(keys)}` };
    }
    // R1-M1b-02：candidates 缺失即 fail-closed。旧口径 allowed 为 null 时跳过键集比对，
    // 杂键可混入；这里不留「候选集缺省即不校验」的缝，直接 q3-invalid 收口 block。
    const allowed = criterion && Array.isArray(criterion.candidates) && criterion.candidates.length > 0
      ? criterion.candidates : null;
    if (!allowed) {
      return { score: null, code: 'q3-invalid', reason: 'score 判据未声明非空 candidates，fail-closed（不跳过键集校验）' };
    }
    if (allowed.indexOf(keys[0]) === -1) {
      return { score: null, code: 'q3-invalid', reason: `score 键 ${JSON.stringify(keys[0])} 不在候选集 ${JSON.stringify(allowed)}` };
    }
    const value = block[keys[0]];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { score: null, code: 'q3-invalid', reason: 'score dist 非数字（须为有限 number，拒绝强转）' };
    }
    if (value < 0 || value > 1) return { score: null, code: 'q3-score-out-of-range', reason: 'score 越界 [0,1]' };
    return { score: value };
  } catch (err) {
    return { score: null, code: 'q3-invalid', reason: `score 解析异常：${err.message.split('\n')[0]}` };
  }
}

/** 规则层扫描：五类证件号 + 对象表关键词 / 正则 / builtin 按 placeholder 精确回填（不兜底首条） */
function ruleScan(table, text) {
  const { spans, detected } = redact.collectSpans(table, text);
  const unmatched = detected.hits
    .filter((h) => !spans.some((s) => s.value === h.value))
    .map((h) => ({ type: 'unknown-builtin', start: h.start, end: h.end, value: h.value, detected: h.type }));
  return { hits: spans, suspects: [...detected.suspects, ...unmatched] };
}

/** 闭合结果收口为一条 block 响应 / close a fail-closed result into a block verdict */
function blockOut(partial, reason) {
  return { ...partial, band: 'block', text: partial.text, reasons: [...partial.reasons, reason] };
}

/** 响应底座：trace_id 不含时间 / 随机量，同输入恒同（E3 可复算） */
function basePartial(input, text, provider, env) {
  return {
    text, trace_id: traceIdOf(input), criteriaVersion: null,
    probabilities: {}, provider, reasons: [], hits: [], questions: [],
    threshold: null, objectsVersion: null,
    // evidence.level 缺省为未标注（unspecified）：不得默认 dev-pass 把生产读数误标 dev 级；
    // 仅显式设置 S1A_GATE_EVIDENCE_LEVEL 时按显式标注出站（R1-M1-05）。
    evidence: { level: (env && env.S1A_GATE_EVIDENCE_LEVEL) || 'unspecified', source: provider },
  };
}

/**
 * 主入口。
 * @param {{tenant:string, payload:string, target:string, purpose:string}} input
 * @param {object} env 环境变量（S1A_GATE_JUDGE / CRITERIA / OBJECTS / THRESHOLDS）
 * @param {{decide?:function}} options 测试缝：可注入判定件；生产默认走 deciders/index
 */
function judge(input = {}, env = process.env, options = {}) {
  const text = String(input.payload == null ? '' : input.payload);
  const tenant = typeof input.tenant === 'string' && input.tenant.trim() !== '' ? input.tenant : null;
  let provider;
  try {
    provider = envx.providerOf(env);
  } catch (err) {
    // 未接 provider 同样 fail-closed：不猜默认档、不回落 stub 裸放行
    return blockOut(basePartial(input, text, 'unknown', env), `provider-unwired: ${err.message.split('\n')[0]}`);
  }
  const decide = options.decide || adapter.decide;
  const partial = basePartial(input, text, provider, env);

  // ① 判据装载（缺版本 / 缺字段 / 缺目录 → fail-closed）
  let criteriaSet;
  try {
    criteriaSet = criteria.loadGateCriteria(env);
  } catch (err) {
    return blockOut(partial, `criteria-unavailable: ${err.message.split('\n')[0]}`);
  }
  partial.criteriaVersion = criteriaSet.version;

  // ② 对象表（缺 / 空 / 损坏 / 缺版本 → fail-closed）
  const objectsLoaded = objects.loadObjectTable(env);
  if (!objectsLoaded.ok) return blockOut(partial, objectsLoaded.reason);
  const table = objectsLoaded.table;
  partial.objectsVersion = table.tableVersion;

  // ③ 阈值表（缺版本 / derived / provisional / suspended / 未注册 / 缺租户 → fail-closed）
  const threshold = thresholds.readThreshold(env, tenant);
  if (!threshold.ok) return blockOut(partial, threshold.reason);
  partial.threshold = { maxScore: threshold.maxScore, version: threshold.version, tableVersion: threshold.tableVersion };

  // ④ 规则层扫描
  const scan = ruleScan(table, text);
  partial.hits = scan.hits;
  if (scan.suspects.length > 0) {
    return blockOut(partial, 'rule-suspect: 规则层未覆盖疑似片段，转人');
  }

  // 出站上下文一次构造：命中区间已原位替换为占位符，原文不出域 / bounded redacted context once, raw text never leaves
  const egressState = buildEgressState(text, scan.hits);
  const ask = (primitive, criterion) => breaker.guard(provider, criterion.criterionId, () =>
    decide(criterion, env, provider, egressState));

  // Q1 noul
  let q1;
  try {
    q1 = ask('noul', criteriaSet.byPrimitive.get('noul'));
  } catch (err) {
    return blockOut(partial, `q1-decider-unavailable: ${err.message.split('\n')[0]}`);
  }
  const a1 = noulAnswer(q1.dist, envx.UNCERTAIN_MARGIN);
  partial.probabilities.noul = q1.dist;
  partial.questions.push({ question: 'noul', answer: a1.answer, dist: q1.dist, provider: q1.provider || provider });
  if (a1.answer === 'uncertain') return blockOut(partial, `${a1.code || 'q1-uncertain'}: ${a1.reason}`);

  // Q1 = 不含：规则零命中 ⇒ local（clean）；规则有命中 ⇒ 冲突 fail-closed
  if (a1.answer === 'no') {
    if (partial.hits.length === 0) {
      return { ...partial, band: 'local', reasons: [...partial.reasons, 'clean: 规则层与判定件均未命中'] };
    }
    return blockOut(partial, 'q1-conflict: 规则层命中而判定件称不含，fail-closed');
  }

  // Q2 choice（仅 Q1 含 时进行）
  let q2;
  try {
    q2 = ask('choice', criteriaSet.byPrimitive.get('choice'));
  } catch (err) {
    return blockOut(partial, `q2-decider-unavailable: ${err.message.split('\n')[0]}`);
  }
  const a2 = choiceAnswer(q2.dist, envx.UNCERTAIN_MARGIN);
  partial.probabilities.choice = q2.dist;
  partial.questions.push({ question: 'choice', answer: a2.answer, band: a2.band, dist: q2.dist, provider: q2.provider || provider });
  if (a2.answer === 'uncertain') return blockOut(partial, `${a2.code || 'q2-uncertain'}: ${a2.reason}`);

  // Q3 score
  let q3;
  try {
    q3 = ask('score', criteriaSet.byPrimitive.get('score'));
  } catch (err) {
    return blockOut(partial, `q3-decider-unavailable: ${err.message.split('\n')[0]}`);
  }
  const scoreCriterion = criteriaSet.byPrimitive.get('score');
  const s3 = scoreOf(q3.dist, scoreCriterion);
  partial.probabilities.score = q3.dist;
  partial.questions.push({ question: 'score', score: s3.score, dist: q3.dist, provider: q3.provider || provider });
  if (s3.score === null) return blockOut(partial, `${s3.code}: ${s3.reason}`);

  if (s3.score >= threshold.maxScore) {
    return blockOut(partial, `risk-above-threshold: score=${s3.score} ≥ ${threshold.maxScore}`);
  }

  const band = a2.band;
  // 定档前闭集闸：档名必须 ∈ 四档 BANDS，非法 / 旧档名 fail-closed 转人（不裸出）
  if (!envx.BANDS.includes(band)) {
    return blockOut(partial, `q2-band-invalid: 档位非四档闭集（band=${String(band)}）`);
  }
  // strip / summarize：出域文本过规则管道（五类证件号 + 对象表真替换）；local / block 保留原文
  let outText = text;
  let rewriteInfo = null;
  let rewriteRequest = null;
  if (band === 'strip' || band === 'summarize') {
    const red = redact.redactText(text, table);
    if (red.suspects.length > 0) return blockOut(partial, 'sanitize-suspect: 管道检出疑似片段，转人');
    outText = red.text;
    if (band === 'summarize') {
      const planOut = rewrite.plan({ input, env, tenant, text: outText, band, table, trace_id: partial.trace_id });
      rewriteInfo = planOut.info;
      if (planOut.eligible) rewriteRequest = planOut.request;
    }
    // 交付前残留硬闸：出站文本残留必须为 0，否则转人不裸出
    const residual = redact.residualScan(outText, table);
    if (residual.count > 0) return blockOut(partial, `residual: 出站文本检出 ${residual.count} 处残留，转人`);
  }
  return {
    ...partial, band, text: outText, rewrite: rewriteInfo, rewriteRequest,
    reasons: [...partial.reasons, `q3 score=${s3.score} < ${threshold.maxScore}`, `band=${band}`],
  };
}

module.exports = { judge, traceIdOf, noulAnswer, choiceAnswer, scoreOf, ruleScan };
