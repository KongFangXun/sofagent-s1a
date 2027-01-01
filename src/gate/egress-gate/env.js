'use strict';

/**
 * Gate（出域闸门）M1 · env 名定稿与常量口径。
 *
 * env 名为本批 M1 定稿（RELEASE-PLAN §1.2 / EGRESS-GATE-LEDGER §3.4；既有判定件 env
 * `S1A_DECIDER_*` / `S1A_GATE_PROVIDER` / `S1A_GATE_SHADOW` 仅作参照锚点，不复用其名）：
 *   - `S1A_GATE_JUDGE`      判定件 provider：`self` / `remote` / `stub`（任一，不硬绑自研 0.8B）；
 *                            缺省 `self`；`stub` 仅显式选择时使用。evidence 级别由
 *                            `S1A_GATE_EVIDENCE_LEVEL` 显式标注，缺省 `unspecified`（R1-M1-05）。
 *   - `S1A_GATE_CRITERIA`   Gate 三问判据目录（noul / choice / score 各一 JSON）。
 *   - `S1A_GATE_OBJECTS`     敏感对象表版本化 JSON 路径（V-1 站点注入变量）。
 *   - `S1A_GATE_THRESHOLDS` 档位阈值表 JSON 路径（按 tenant 过滤、读表单值）。
 * 预留（M2/M3 定稿，本批不读）：`S1A_GATE_PORT`（M2 服务端口）、`S1A_GATE_REWRITE`（M3 改写层开关，默认关闭）。
 */

/** 四档（D1 已裁甲：四分）/ four bands, frozen */
const BANDS = Object.freeze(['local', 'strip', 'summarize', 'block']);

/** 不确定判定边际：top1 / 互补置信度低于此值即「不确定」⇒ fail-closed 转人。
 *  Uncertainty margin: below this confidence the question is answered uncertain → block. */
const UNCERTAIN_MARGIN = 0.55;

/**
 * 熔断口径（与 `deciders/chain.js:20-21` 等价）：连续 2 次失败熔断 60s。
 * chain.js 依赖 dbHome / task-writer（任务态写库），Gate 判定位不挂任务账本；
 * 本模块在 `breaker.js` 内实现同参数等价熔断（进程内计数），不改 chain.js 语义。
 */
const BREAK_AFTER = 2;
const COOLDOWN_MS = 60000;

/** 判据原语固定顺序（R1 问句集固定，不进权重）/ fixed question order, R1 */
const QUESTION_ORDER = Object.freeze(['noul', 'choice', 'score']);

/** 从 env 取 provider 名；stub 仅显式选择 / provider selection, stub explicit-only */
function providerOf(env) {
  const name = String((env.S1A_GATE_JUDGE || '').trim() || 'self');
  if (name !== 'self' && name !== 'remote' && name !== 'stub') {
    throw Object.assign(new Error(`Gate provider ${name} 未接（self / remote / stub）`), {
      code: 'E_GATE_PROVIDER_UNWIRED',
    });
  }
  return name;
}

/** 判据目录：缺省即 fail-closed（装载处抛错，由 judge 收口为 block）/ criteria dir */
function criteriaDir(env) {
  const dir = String((env.S1A_GATE_CRITERIA || '').trim());
  if (dir === '') throw new Error('S1A_GATE_CRITERIA 未设置（判据目录缺省 fail-closed）');
  return dir;
}

module.exports = {
  BANDS, UNCERTAIN_MARGIN, BREAK_AFTER, COOLDOWN_MS, QUESTION_ORDER,
  providerOf, criteriaDir,
};
