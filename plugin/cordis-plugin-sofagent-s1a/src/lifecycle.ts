// cordis-plugin-sofagent-s1a · src/lifecycle.ts（请求构造 / 会话与 turn 去重）
import { gateRun } from './client.js'

const TIMEOUT_MS = 500

function fnv1a(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

function safeText(v) {
  return typeof v === 'string' ? v : JSON.stringify(v ?? null)
}

// 组装下游请求信封 { v:1, seam, session, user, action, args_digest, task_id?, timeout_ms, input }。
export function buildRequest(seam, extras = {}) {
  const args = extras.args === undefined ? null : extras.args
  return {
    v: 1,
    seam,
    session: extras.session || 'local',
    user: extras.user || 'agent',
    action: extras.action || '',
    args_digest: fnv1a(safeText(args)),
    task_id: extras.task_id || process.env.S1A_GATE_TASK_ID || undefined,
    timeout_ms: TIMEOUT_MS,
    input: extras.input || '',
    actionRef: extras.actionRef || extras.action_ref || undefined,
    context: extras.context,
  }
}

// 每个 (agent, turn) 至多续跑一次，防无限循环；无 steer 面直接放弃。
const steeredTurns = new WeakMap()

export function shouldSteer(agent, turn) {
  if (!agent || typeof agent.steer !== 'function') return false
  let seen = steeredTurns.get(agent)
  if (!seen) {
    seen = new Set()
    steeredTurns.set(agent, seen)
  }
  if (seen.has(turn)) return false
  seen.add(turn)
  return true
}

// 构造请求并调仓内 gate；返回下游信封（unavailable 由 fallback 统一收口）。
export async function evaluate(seam, extras) {
  const req = buildRequest(seam, extras)
  return gateRun(req)
}
