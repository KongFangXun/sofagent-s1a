// cordis-plugin-sofagent-s1a · src/fallback.ts（fail-open 降级决定 + 可见日志）
// 判定源不可用一律放行并标「未审」；不伪造成功，不把不可达记为 pass。

const PLUGIN_NAME = 'sofagent-s1a'

// 不可达信封：v=1 · verdict=unavailable · retryable=true · 无判定结论。
export function unavailableEnvelope(code, reason) {
  return {
    v: 1,
    verdict: 'unavailable',
    code: code || 'DOWNSTREAM_UNAVAILABLE',
    reason: String(reason || '').slice(0, 500),
    retryable: true,
    trace: null,
    version: null,
  }
}

// 降级决定：unavailable → 放行 + 日志；block / code=2 → 拦截；其余放行。
export function decide(verdict) {
  if (!verdict || verdict.verdict === 'unavailable') {
    const code = verdict ? verdict.code : 'DOWNSTREAM_UNAVAILABLE'
    const reason = verdict ? verdict.reason : ''
    console.error(`[${PLUGIN_NAME}] 判定源不可用（${code}）：${reason}（未审，降级放行）`)
    return { open: true, blocked: false, unavailable: true }
  }
  const blocked = verdict.verdict === 'block' || verdict.code === 2
  return { open: true, blocked, unavailable: false }
}
