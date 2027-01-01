'use strict';

/**
 * 判定件适配：统一经 `gate/deciders/index.js` 的 `decide`（self / remote / stub 任一），
 * 不硬绑自研 0.8B。provider 由 `S1A_GATE_JUDGE` 选择；remote 档授权闸 / https 闸 /
 * 超时口径仍走既有 `deciders/remote.js`，失败抛错由本模块熔断与 fail-closed 收口。
 */

const deciders = require('../deciders');

/** 出一次判定：透传 criterion 与 env，provider 显式传入 */
function decide(criterion, env, provider, state) {
  return deciders.decide(criterion, env, state === undefined ? { provider } : { provider, state });
}

module.exports = { decide };
