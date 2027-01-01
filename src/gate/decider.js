'use strict';

/**
 * 判定客户端 + provider 抽象。桩档就地算；其余 provider 转发 `deciders/index`。
 * Decision client and provider abstraction: the stub is computed here, every other
 * provider is forwarded to `deciders/index`.
 * 未接的 provider 值由 `deciders/index` 报「未接」并 rc≠0，绝不静默回落、绝不静默出网。
 * An unwired provider is reported as not wired and exits non-zero — no silent fallback.
 * 校验只有一份：`deciders/dist` 的 `normalizeDist`。本件只负责「生成候选上的分布」，
 * 不另存校验逻辑——两份正本必然漂。
 * There is exactly one validator: `normalizeDist` in `deciders/dist`. This file only
 * generates distributions on the candidates; a second copy of the checks would drift.
 */

const crypto = require('node:crypto');
const { normalizeDist, candidatesOf } = require('./deciders/dist');

const STUB_WEIGHTS = 'stub:1';

/** sha256 十六进制小写 / lowercase hex sha256 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 当前 provider 名，缺省 stub / provider name, defaults to stub */
function providerName(env = process.env) {
  const name = (env.S1A_GATE_PROVIDER || '').trim();
  return name === '' ? 'stub' : name;
}

/**
 * 显式给定的 dist（`S1A_STUB_DIST`）：只生成/解析，校验一律走 `deciders/dist` 那一份。
 * An explicit dist from S1A_STUB_DIST is parsed here and validated by the one shared checker.
 */
function explicitDist(criterion, rawText) {
  return normalizeDist(JSON.parse(rawText), criterion);
}

/**
 * 缺省 dist：question 的 sha256 前 4 位映射到 [0,1] 两位小数。
 * 同 question 恒同 dist —— 判定可复算，且不掺随机与时间。
 * 键必须是判据的候选：首位拿 p，其余均分 1−p（末位吃舍入余量，和恰为 1）。
 * Default dist: the first four hex digits of sha256(question) mapped to two decimals,
 * so the same question always yields the same distribution. Keys are the criterion's
 * candidates — the head takes p and the rest split 1−p — so the ledger never stores
 * `yes`/`no` for a criterion that has real candidates.
 */
function hashDist(criterion) {
  const bucket = parseInt(sha256(criterion.question).slice(0, 4), 16) / 0xffff;
  const p = Number(bucket.toFixed(2));
  if (criterion.primitive === 'noul') return { noul: p };
  const cands = candidatesOf(criterion);
  // 候选不足两个就不该有「分布」可出（单候选恒 1 会变成假绿）：交回空块，
  // 由 `normalizeDist` 报「必须显式声明 / 至少 2 个」。
  // Fewer than two candidates cannot form a distribution; hand back an empty block and
  // let the validator speak instead of emitting a fake `{[c0]: 1}`.
  if (cands.length < 2) return { choice: {} };
  const rest = cands.slice(1);
  const each = rest.length === 0 ? 0 : Number(((1 - p) / rest.length).toFixed(2));
  const out = { [cands[0]]: p };
  rest.forEach((cand, i) => {
    out[cand] = i === rest.length - 1 ? Number((1 - p - each * (rest.length - 1)).toFixed(2)) : each;
  });
  return { choice: out };
}

/**
 * 命名 role 的桩标称值：压缩两条与后置三门各有一个确定读数，
 * 保证同一输入恒同处置（可用 S1A_STUB_MAP 覆盖）。
 * Nominal stub readings per role, so the same input always yields the same disposal;
 * S1A_STUB_MAP overrides any of them.
 */
const ROLE_DEFAULTS = Object.freeze({
  'compress.A': 0.9,
  'compress.B': 0.8,
  'post.rel': 0.9,
  'post.qual': 0.9,
  'post.compliance': 0.9,
});

/**
 * 桩映射 `S1A_STUB_MAP` 只在 `NODE_ENV=test` 下生效，与 README「test seams only」及 `S1A_CANARY_FAKE` 同闸
 * （`dispatch.js`）。此前无闸：线上误设该变量即可把后置三门 / 压缩读数钉成恒真或恒假。
 * S1A_STUB_MAP is honoured under NODE_ENV=test only, same gate as S1A_CANARY_FAKE (dispatch.js):
 * a stray env var must never pin a post-gate or compression reading in production.
 */
function stubMap(env) {
  if (env.NODE_ENV !== 'test') return '';
  return (env.S1A_STUB_MAP || '').trim();
}

/**
 * 按 role 取桩读数。带 role 的通道只认 S1A_STUB_MAP 与 role 标称值，
 * 不读 S1A_STUB_DIST——后者是主判定的全局值，混进后置门会把路由读数当质量分。
 * Role channels read S1A_STUB_MAP and the role default only; S1A_STUB_DIST is the
 * global value for the routing decision and must not bleed into the post gates.
 */
function distFor(criterion, env, role) {
  if (role) {
    const rawMap = stubMap(env);
    if (rawMap !== '') {
      const map = JSON.parse(rawMap);
      // 参数序：(raw, criterion) —— 与 `deciders/dist` 同一份签名，别写反。
      // Argument order is (raw, criterion), matching the one shared signature.
      if (map[role]) return normalizeDist(map[role], criterion);
    }
    if (ROLE_DEFAULTS[role] !== undefined) return { noul: ROLE_DEFAULTS[role] };
    return hashDist(criterion);
  }
  const raw = (env.S1A_STUB_DIST || '').trim();
  return raw === '' ? hashDist(criterion) : explicitDist(criterion, raw);
}

/**
 * 出一次判定：provider 名 · dist · 权重 hash。
 * `weights_sha` 现算，禁手写常量。
 * 桩档就地算；其余档转发 `deciders/index`（两档同形状，门控层不分支）。
 * The stub is computed here; every other tier is forwarded to `deciders/index`,
 * which returns the same shape so the gate never branches on the tier.
 */
function decide(criterion, env = process.env, role) {
  const name = providerName(env);
  if (name === 'stub') {
    // 桩的产物同样过唯一校验器：`hashDist` / `ROLE_DEFAULTS` / `S1A_STUB_DIST` 都不许
    // 绕过和与键集检查（实测旧路径能让和 0.75 落账）。
    // The stub's output goes through the one validator too — no path may skip the sum and
    // key-set checks just because it was generated in-process.
    return {
      provider: name,
      dist: normalizeDist(distFor(criterion, env, role), criterion),
      weightsSha: sha256(STUB_WEIGHTS),
    };
  }
  return require('./deciders').decide(criterion, env, { provider: name, role });
}

module.exports = { decide, providerName, sha256, STUB_WEIGHTS, stubMap };
