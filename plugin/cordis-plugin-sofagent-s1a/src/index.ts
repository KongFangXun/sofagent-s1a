// cordis-plugin-sofagent-s1a · src/index.ts（五 seam 接线 · 纯 JS 子集 · 零依赖）
import { evaluate, shouldSteer } from './lifecycle.js'
import { decide } from './fallback.js'

const PLUGIN_NAME = 'sofagent-s1a'

const textOf = (v) => {
  try { return typeof v === 'string' ? v : JSON.stringify(v ?? null) } catch { return '' }
}

// 工具执行前：block 否决；abstain 转 ask；其余放行。
async function preExecute(exec, next) {
  const verdict = await evaluate('tools/pre-execute', {
    task_id: exec?.task_id || exec?.taskId || exec?.arguments?.task_id || exec?.arguments?.taskId,
    session: exec?.agent?.sessionId,
    user: exec?.agent?.id,
    action: exec?.name,
    args: exec?.arguments,
    input: `${exec?.name || ''} ${textOf(exec?.arguments)}`,
    actionRef: exec?.actionRef || exec?.action_ref,
    context: exec?.context,
  })
  const d = decide(verdict)
  if (d.blocked) return { kind: 'deny', reason: `sofagent s1a 门禁否决：${verdict.reason || '命中门控面'}` }
  if (verdict.verdict === 'abstain') return { kind: 'ask', reason: `sofagent s1a 待人工：${verdict.reason || '判定弃权'}` }
  return await next()
}

// 写面意图：block 时抛错中止写盘。
// L1 实测：本机后端不消费约定 deny 对象；宿主支持的拒绝途径为抛错——写工具
// execute 在 writeText 之前 await 本事件链，抛错即不落盘。
async function writeIntent(target, actor, next) {
  const content = target?.content ?? target?.text ?? target?.input
  const input = `${target?.displayPath || target?.targetKey || ''} ${textOf(content ?? '')}`.trim()
  const verdict = await evaluate('fs/write-intent', {
    task_id: target?.task_id || target?.taskId,
    user: actor?.id,
    action: 'write',
    args: target,
    input: input || 'write',
    actionRef: target?.actionRef || target?.action_ref,
    context: target?.context,
  })
  const d = decide(verdict)
  if (d.blocked) {
    throw new Error(`sofagent s1a 写面拦截：${verdict.reason || '命中写面门控'}`)
  }
  return typeof next === 'function' ? await next() : undefined
}

// 编辑意图：block 时抛错中止编辑（同写面口径）。
async function editIntent(target, actor, next) {
  const content = target?.content ?? target?.text ?? target?.input
  const input = `${target?.displayPath || target?.targetKey || ''} ${textOf(content ?? '')}`.trim()
  const verdict = await evaluate('fs/edit-intent', {
    task_id: target?.task_id || target?.taskId,
    user: actor?.id,
    action: 'edit',
    args: target,
    input: input || 'edit',
    actionRef: target?.actionRef || target?.action_ref,
    context: target?.context,
  })
  const d = decide(verdict)
  if (d.blocked) {
    throw new Error(`sofagent s1a 编辑意图拦截：${verdict.reason || '命中编辑面门控'}`)
  }
  return typeof next === 'function' ? await next() : undefined
}

// 收尾续跑：返回值不参与停止判定；续跑只能经 agent.steer 送一条消息，每 turn 至多一次。
async function turnStopping(payload) {
  const agent = payload?.agent
  const turn = payload?.turn
  const verdict = await evaluate('agent/turn-stopping', {
    action: 'turn-stop',
    task_id: payload?.task_id || payload?.taskId,
    input: `turn ${turn ?? ''}`,
  })
  if (verdict.verdict === 'unavailable') return
  if (verdict.verdict === 'block' && shouldSteer(agent, turn)) {
    const msg = verdict.reason ? `[sofagent-s1a] 门控要求续跑：${verdict.reason}` : '[sofagent-s1a] 门控要求续跑'
    try { agent.steer(msg) } catch (e) {
      console.error(`[${PLUGIN_NAME}] steer 失败：${String((e && e.message) || e)}（未审）`)
    }
  }
}

// 会话开始：观测型——block 记错误日志（不抛、不 steer），其余静默放行。
async function sessionStart(payload) {
  const verdict = await evaluate('agent/session-start', {
    task_id: payload?.task_id || payload?.taskId,
    session: payload?.sessionId || payload?.agent?.sessionId,
    user: payload?.agent?.id,
    action: 'session-start',
    input: `session ${payload?.sessionId ?? ''}`,
  })
  const d = decide(verdict)
  if (d.blocked) {
    console.error(`[${PLUGIN_NAME}] 会话开始被拦：${verdict.reason || '命中会话面门控'}（观测型，未阻会话）`)
  }
}

export const pluginMeta = {
  id: PLUGIN_NAME,
  version: '1.0.0',
  description: 's1a 门控五 seam 转发（seam: tools/pre-execute + fs/write-intent + agent/turn-stopping + fs/edit-intent + agent/session-start）',
  seam: 'tools/pre-execute + fs/write-intent + agent/turn-stopping + fs/edit-intent + agent/session-start',
}

export default {
  name: PLUGIN_NAME,
  apply(ctx) {
    const disposers = []
    if (ctx && typeof ctx.on === 'function') {
      disposers.push(ctx.on('tools/pre-execute', preExecute))
      disposers.push(ctx.on('fs/write-intent', writeIntent))
      disposers.push(ctx.on('agent/turn-stopping', turnStopping))
      disposers.push(ctx.on('fs/edit-intent', editIntent))
      disposers.push(ctx.on('agent/session-start', sessionStart))
    }
    return () => disposers.forEach((d) => typeof d === 'function' && d())
  },
}
