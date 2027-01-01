'use strict';

/**
 * provider 解析与对外唯一入口。两档同一形状：`{provider, dist, weightsSha}`。
 * Provider resolution; both tiers return the same shape so the gate never branches.
 */

const self = require('./self');
const remote = require('./remote');

const REMOTE = new Set(['moark', 'deepseek', 'remote', 'qwen']);

/** 该 provider 是不是第三方档 / is this a third-party provider */
function isRemote(name) {
  return REMOTE.has(name) || name.startsWith('moark') || name.startsWith('deepseek');
}

/** 按名字出一次判定 / decide with one named provider */
function decide(criterion, env = process.env, options = {}) {
  const name = (options.provider || env.S1A_GATE_PROVIDER || 'self').trim();
  // 链上的兜底条目是「换一个 CLI 的 self 档」：实现同 self，名字保留条目名。
  // A fallback entry is the self tier pointed at another CLI; the name stays the entry's.
  if (options.cli) {
    // 显式指了 CLI 的 self 档同样清掉全局 CMD：否则整串 CMD 优先于这里指定的脚本。
    // A CLI-named self tier also clears the global CMD; the whole-argv CMD must not win over it.
    return { ...self.decide(criterion, { ...env, S1A_DECIDER_CLI: options.cli, S1A_DECIDER_CMD: '' }), provider: name };
  }
  if (name === 'stub') {
    // 桩档回到 decider 就地把算（延迟 require，避免模块环）/ the stub stays in decider
    const stub = require('../decider');
    const result = stub.decide(criterion, { ...env, S1A_GATE_PROVIDER: 'stub' }, options.role);
    return { ...result, provider: 'stub' };
  }
  if (name === 'self') return self.decide(criterion, env);
  if (isRemote(name)) return remote.decide(criterion, { ...env, S1A_GATE_PROVIDER: name }, options);
  throw new Error(`provider ${name} 未接`);
}

module.exports = { decide, isRemote, REMOTE };
