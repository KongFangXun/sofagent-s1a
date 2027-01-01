// cordis-plugin-sofagent-s1a · src/client.ts（仓内 gate 子进程薄封装 · 零依赖）
// 现行 CLI 输出为行式文本 + 退出码（无 JSON 信封）：按行解析 verdict / event，
// 退出码映射到信封 { v:1, verdict, code, reason, retryable, trace?, version }。
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { unavailableEnvelope } from './fallback.js'

const TIMEOUT_MS = 500 // P0 实测 p95=53.6ms · clamp(ceil(p95×3),500,5000)=500

// bin/s1a.js 所在仓根候选表（按优先级）：
//  ① 显式 S1A_GATE_REPO_ROOT；
//  ② 从本模块目录向上有限层查找含 bin/s1a.js 的目录；
//  ③ S1A_GATE_FALLBACK_ROOT 列表（冒号 / 逗号分隔）——dist 被装到仓外（如 /opt/sofagent-s1a）时指回真仓；
//  ④ 旧三层上跳兼容路径，不盲信固定安装深度。
// gateRun 按表顺序尝试：某根跑不出结果（ENOENT / 非零退出）且有下一候选即重试，用尽才出信封。
// Candidate repo roots in priority order: explicit env, upward search, S1A_GATE_FALLBACK_ROOT list,
// then the legacy three-level hop. gateRun tries them in turn and only gives up after the last one.
function splitRoots(raw) {
  return String(raw || '').split(/[:,]/).map((s) => s.trim()).filter(Boolean)
}

export function candidateRoots(env = process.env, here = dirname(fileURLToPath(import.meta.url))) {
  const envRoot = (env.S1A_GATE_REPO_ROOT || '').trim()
  const out = []
  const push = (dir) => { if (dir && !out.includes(dir)) out.push(dir) }
  if (envRoot) push(resolve(envRoot))
  let dir = here
  for (let i = 0; i < 8 && !existsSync(join(dir, 'bin', 's1a.js')); i++) {
    const up = join(dir, '..')
    if (up === dir) break
    dir = up
  }
  if (existsSync(join(dir, 'bin', 's1a.js'))) push(dir)
  for (const r of splitRoots(env.S1A_GATE_FALLBACK_ROOT)) push(resolve(r))
  push(join(here, '..', '..', '..'))
  return out
}

// 模块加载时解析一次候选表 / resolve the candidate list once at load.
const ROOTS = candidateRoots()

// 子进程 env 白名单最小集：仅基础运行时变量 + 本仓前缀变量，不透传全量 process.env。
const ENV_BASE = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'NODE_OPTIONS']
const ENV_PREFIXES = ['SOFAGENT_', 'S1A_', 'SEAL_']

function buildEnv() {
  const env = {}
  for (const k of ENV_BASE) if (process.env[k] !== undefined) env[k] = process.env[k]
  for (const k of Object.keys(process.env)) {
    if (ENV_PREFIXES.some((p) => k.startsWith(p))) env[k] = process.env[k]
  }
  return env
}

// verdict 枚举闭集（现取自 s1a CLI `gate run` 行式输出面，不凭印象列词）：
//  - src/gate/bands.js `verdictOf(action)`：action=ask → abstain，其余 → pass；
//  - src/gate/finish.js:75：`action=… verdict=${resolved.verdict}` 写入 gate run stdout；
//  - src/schema.sql:44：judgments.verdict CHECK (verdict IN ('pass','abstain'))；
//  - plugin SKILL.md:20：CLI 输出 `verdict=pass / abstain`。
// `block` / `unavailable` 是插件信封内部判定值（由本文件 code=2 与 fallback 直接置位，
// 不从 CLI stdout 解析）；`veto`/`record` 为事件概念，不是 verdict 词。
const CLI_VERDICTS = new Set(['pass', 'abstain'])

// 枚举校验：大小写归一后仍不在闭集内的值一律归 unavailable——fail-open 并记日志，
// 绝不把未知值（如 FAIL/fail/veto）原样透传成 { verdict:"fail", code:0 } 这类非法枚举。
function normalizeVerdict(raw) {
  const v = String(raw || '').toLowerCase()
  if (CLI_VERDICTS.has(v)) return v
  console.error(`[sofagent-s1a] 未知 verdict 值（${raw}）归 unavailable：fail-open，未透传非法枚举`)
  return 'unavailable'
}

// 行式输出解析（导出仅供离线桩测；运行面经 gateRun 消费）。
// verdict 令牌整体为一个词：捕获段后不得再接字母/数字/下划线（词尾锚定），
// 避免 PASS1 / abstain9 / pass_ok 这类带尾缀令牌被截断成 pass/abstain。
export function parseLines(lines) {
  let verdict = 'unavailable'
  let reason = ''
  for (const line of lines) {
    const v = line.match(/verdict=([A-Za-z]+)(?![A-Za-z0-9_])/i)
    if (v) verdict = normalizeVerdict(v[1])
    const ev = line.match(/^event:\s*(.+)$/)
    if (ev) reason = ev[1]
  }
  return { verdict, reason }
}

// 本体策略拦截标记（stdout 显式标记才算业务拦截；其余 rc=2 如 gate: 运行错按 fail-open 降级）。
const POLICY_BLOCK_RE = /^(?:pregate: veto\(|event: pregate-veto:|twohop: blocked\(|event: twohop-blocked:|canary leak:|route: blocked→human|map write failed$)/

// request: { v:1, seam, session, user, action, args_digest, task_id?, input, timeout_ms }
export function gateRun(request) {
  return new Promise((resolve) => {
    const taskId = String(request.task_id || process.env.S1A_GATE_TASK_ID || '').trim()
    if (!taskId) {
      resolve(unavailableEnvelope('TASK_ID_MISSING', 'gate: missing non-empty task_id; skipped gate run without default task'))
      return
    }
    const input = request.input || ''
    const argv = ['gate', 'run', '--preview', `--task=${taskId}`, `--input=${input}`]
    if (request.session) argv.push(`--session=${request.session}`)
    if (request.user) argv.push(`--actor=${request.user}`)
    const actionRef = request.actionRef || request.action_ref
    if (typeof actionRef === 'string' && actionRef.trim()) argv.push(`--action=${actionRef}`)
    if (request.context !== null && request.context !== undefined) {
      const ctxRaw = typeof request.context === 'string' ? request.context : JSON.stringify(request.context)
      if (typeof ctxRaw === 'string' && ctxRaw.trim()) argv.push(`--context=${ctxRaw}`)
    }
    // 候选根全部真跑一遍（不按 existsSync 预过滤）：不可达要留痕在 trace 里，预过滤会把
    // 「为什么回退」这件事抹掉。显式 S1A_GATE_REPO_ROOT 只是优先级最高，不可达照样回退——
    // 钉死「唯一」会让一次配错回到 fail-open 老路。
    // Every candidate is really executed; pre-filtering by existsSync would erase why we failed over.
    // An explicit S1A_GATE_REPO_ROOT is highest priority, not exclusive: a misconfigured root still fails over.
    const queue = ROOTS
    const attempts = []
    const next = (i) => {
      const root = queue[i]
      execOnce(root, argv).then((r) => {
        attempts.push(`${root} → ${r.envelope.code}`)
        // 换根条件：仅「这棵树本身不可用」——ENOENT / 旧 CLI 不认 --preview / 进程级异常。
        // 业务结果（pass / block / 运行错 / 超时）不换根：同一请求打到另一棵树只会翻倍时延。
        // Fail over only when the tree itself is unusable (ENOENT, a legacy CLI without --preview,
        // or a process-level error); business outcomes never trigger a retry on another root.
        const treeBad = r.envelope.code === 'ROOT_UNREACHABLE' || r.envelope.code === 'PREVIEW_UNSUPPORTED'
        if (treeBad && i + 1 < queue.length) {
          console.error(`[sofagent-s1a] gate 根不可用（${r.envelope.code}），回退下一候选：${root}`)
          next(i + 1)
          return
        }
        const env = r.envelope
        if (attempts.length > 1) env.trace = `${attempts.join(' | ')}${env.trace ? ` / ${env.trace}` : ''}`
        resolve(env)
      })
    }
    next(0)
  })
}

/** 在指定仓根跑一次 gate run，把进程级失败归成可换根的两类信封 / one run on one root */
function execOnce(root, argv) {
  return new Promise((resolve) => {
    const bin = join(root, 'bin', 's1a.js')
    let child
    try {
      child = execFile(process.execPath, [bin, ...argv], {
        cwd: root,
        timeout: TIMEOUT_MS,
        env: buildEnv(),
      })
    } catch (e) {
      resolve({ envelope: unavailableEnvelope('ROOT_UNREACHABLE', String((e && e.message) || e)) })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const done = (envelope) => { if (!settled) { settled = true; resolve({ envelope }) } }
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => done(unavailableEnvelope('ROOT_UNREACHABLE', String((e && e.message) || e))))
    child.on('close', (code) => {
      const lines = out.split('\n').map((s) => s.trim()).filter(Boolean)
      const parsed = parseLines(lines)
      const trace = lines.join(' / ') || null
      if (code === 0) {
        const passThrough = lines.some((l) => l.includes('route: pass-through local')) && !lines.some((l) => l.includes('verdict='))
        if (passThrough) {
          done({ v: 1, verdict: 'pass', code: 0, reason: 'route: pass-through local', retryable: false, trace, version: null })
        } else if (parsed.verdict === 'unavailable') {
          done(unavailableEnvelope('VERDICT_UNAVAILABLE', `未解析到 verdict 行：${trace || ''}`))
        } else {
          done({ v: 1, verdict: parsed.verdict, code: 0, reason: parsed.reason, retryable: false, trace, version: null })
        }
      } else if (code === 2) {
        const policyLine = !lines[0]?.startsWith('gate:') ? lines.find((l) => POLICY_BLOCK_RE.test(l)) : undefined
        if (policyLine !== undefined) {
          done({ v: 1, verdict: 'block', code: 2, reason: parsed.reason || policyLine, retryable: false, trace, version: null })
        } else {
          const cause = lines.find((l) => l.startsWith('gate:')) || lines[0] || err.trim() || 'gate run rc=2'
          const env = unavailableEnvelope('GATE_RUNTIME_ERROR', cause)
          env.trace = trace
          done(env)
        }
      } else if (code === null) {
        done(unavailableEnvelope('TIMEOUT', err.trim() || `gate run 超时 ${TIMEOUT_MS}ms`))
      } else {
        // 旧树 CLI 不认 --preview（未知旗标 rc=1）：这棵树跑不了只读预览，换根而不是去掉 --preview 真跑——
        // 只读意图不能被静默升级成写账本。
        // A legacy CLI rejects --preview as an unknown flag (rc=1). Fail over to the next root
        // instead of dropping --preview: a read-only intent must never become a real ledger write.
        const text = `${out}\n${err}`
        // bin/s1a.js 不存在时 node 本身起得来（process.execPath 在），以 rc=1 + Cannot find module 退出，
        // 不走 child.on('error')——按文案归到根不可达，让它换根。
        // A missing bin/s1a.js never fires 'error' (node itself spawns fine); it exits 1 with
        // "Cannot find module", so match the text and treat it as an unreachable root.
        const binMissing = code === 1 && /Cannot find module/.test(text)
        const previewRejected = code === 1 && /未知旗标|unknown flag|usage: s1a gate run/.test(text) && !/verdict=/.test(out)
        done(unavailableEnvelope(binMissing ? 'ROOT_UNREACHABLE' : previewRejected ? 'PREVIEW_UNSUPPORTED' : `EXIT_${code}`, (err.trim() || out.trim()).slice(0, 500)))
      }
    })
  })
}
