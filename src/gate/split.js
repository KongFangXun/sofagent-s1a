'use strict';

/**
 * 切分：输入命任一条判据的 `match[]` 即命中；零命中 ⇒ 空问题集，直通路由。
 * Split: any `match[]` keyword hit wins; zero hits mean an empty question set
 * that bypasses the gate straight to the local executor.
 * 不判「该不该做」——切分只回答「这条请求落在哪条判据上」。
 * Split never decides whether to act; it only picks the criterion a request lands on.
 */

/**
 * 命中第一条判据（列表已按文件名排序，顺序即优先级）。
 * Return the first matching criterion; the list order is the priority order.
 */
function split(input, criteria) {
  const text = String(input == null ? '' : input);
  for (const criterion of criteria) {
    if (criterion.match.some((keyword) => text.includes(keyword))) return criterion;
  }
  return null;
}

module.exports = { split };
