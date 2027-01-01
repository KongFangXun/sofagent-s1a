'use strict';

/**
 * 分层角色配置正本（RP-17 M3 · D7 / V-3）。
 *
 * 三分工（D7 已裁 0137 · 0138 纠正落点）：0.8B 判定位（judge）· 3B 默认本地摘要/改写
 * （rewrite）· 35B 可选高保真（highfid）；统一经本地 OpenAI-compatible endpoint 配置注入。
 * 权重型号 / 硬件基线为站点部署注入变量，站点注入时实测登记 + 签核；dev 级以 mock/stub
 * 配置替代并标 dev-pass，本件不预写未取证权重 / 硬件读数。
 *
 * 启用前置（D10 / E8）：改写层须 E8 通过（site-pass）+ D7 配置在位；dev 夹具以 mock/stub
 * 标 dev-pass。站点未注入前缺省 fail-closed：配置缺项 → 未就位，走纯规则 summarize，不出站模型。
 *
 * 配置来源：`S1A_GATE_ROLES_CONFIG` 指向正本 JSON；未设时由 env 变量派生（见下）。
 * 校验缺项 / 坏 JSON / 坏态一律 `{ ok:false, reason }`，由调用方回退纯规则。
 */

const fs = require('node:fs');

/** 三角色闭集 / frozen role set */
const ROLES = Object.freeze(['judge', 'rewrite', 'highfid']);

/** 角色 → 模型档位（D7 口径，仅登记分工，不含权重 / 硬件读数） */
const ROLE_TIERS = Object.freeze({ judge: '0.8B', rewrite: '3B', highfid: '35B' });

/** 解析逗号分隔清单 / parse a comma-separated list */
function parseList(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter((s) => s !== '');
}

/** 校验归一配置；坏态抛错（由 loadRoles 收口为 closed）/ validate and normalize */
function normalize(raw, label, env = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} 不是对象`);
  const models = raw.models;
  if (!models || typeof models !== 'object' || Array.isArray(models)) {
    throw new Error(`${label} 缺 models 段`);
  }
  for (const role of ROLES) {
    if (typeof models[role] !== 'string' || models[role].trim() === '') {
      throw new Error(`${label} 缺 models.${role}（D7 三角色模型名须在位）`);
    }
  }
  const endpoint = String(raw.endpoint_url || '').trim();
  if (endpoint === '') throw new Error(`${label} 缺 endpoint_url（本地 OpenAI-compatible 端点）`);
  const roleMap = raw.role_map && typeof raw.role_map === 'object' && !Array.isArray(raw.role_map)
    ? raw.role_map : {};
  const disabledTenants = Array.isArray(raw.disabled_tenants) ? raw.disabled_tenants.map(String) : [];
  let timeoutMs = Number(raw.timeout_ms ?? envTimeout(env));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 2000;
  return {
    endpoint,
    models: { judge: models.judge.trim(), rewrite: models.rewrite.trim(), highfid: models.highfid.trim() },
    roleMap: Object.fromEntries(ROLES.map((r) => [r, roleMap[r] || ROLE_TIERS[r]])),
    disabledTenants,
    timeoutMs: Math.min(Math.round(timeoutMs), 30000),
    hardwareBaseline: raw.hardware_baseline == null ? null : raw.hardware_baseline,
    meta: raw._meta == null ? null : raw._meta,
  };
}

/** env 派生缺省超时（仅作兜底，不覆盖正本）/ env-derived timeout fallback */
function envTimeout(env) {
  return Number((env && env.S1A_GATE_LOCAL_TIMEOUT_MS) ?? 2000);
}

/**
 * 装载角色配置正本。
 * @param {object} env 环境变量
 * @returns {{ok:true, config:object} | {ok:false, reason:string}}
 */
function loadRoles(env = process.env) {
  const file = String(env.S1A_GATE_ROLES_CONFIG || '').trim();
  let raw;
  try {
    if (file !== '') {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } else {
      // 未挂正本文件：由 env 变量派生（V-3 注入位）；缺项在校验期收口未就位
      raw = {
        endpoint_url: env.S1A_GATE_LOCAL_ENDPOINT,
        models: {
          judge: env.S1A_GATE_LOCAL_MODEL_JUDGE,
          rewrite: env.S1A_GATE_LOCAL_MODEL_REWRITE,
          highfid: env.S1A_GATE_LOCAL_MODEL_HIGHFID,
        },
        disabled_tenants: parseList(env.S1A_GATE_REWRITE_DISABLED_TENANTS),
        timeout_ms: env.S1A_GATE_LOCAL_TIMEOUT_MS,
      };
    }
    return { ok: true, config: normalize(raw, 'roles', env) };
  } catch (err) {
    return { ok: false, reason: `roles-config: ${String(err && err.message || err).split('\n')[0]}` };
  }
}

/** 租户是否在禁用清单内（按租户关闭，D10）/ tenant disabled list check */
function isTenantDisabled(config, tenant) {
  return typeof tenant === 'string' && config.disabledTenants.includes(tenant);
}

module.exports = { loadRoles, isTenantDisabled, ROLES, ROLE_TIERS, parseList };
