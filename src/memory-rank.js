'use strict';

// H5 读出路子命令 memory-rank：粗筛去重 → 串行精排 → judgments 落行 + H6 stderr 一行 JSON。
// 只认 S1A_DECIDER_CMD_MEMORY（不回落门控 env）；noul := dist[0]，绝不读 dist.noul；
// 真失败落 ask/abstain 行 + 整体空序 rule-only；分数不进返回体。用法错 rc=2，业务失败 rc=0。
// 直跑本文件（末尾 require.main）与 `s1a memory-rank` 同一套退出码（README 2027-01-01 精简下放）。
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { insertJudgment } = require('./task-writer');
const { parse, valueOf, helpToken, versionToken, VERSION } = require('./cli/flags');
const { lineSha12 } = require('./memory-rank-sha12');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DEFAULT_N = 10;
const DEFAULT_TIMEOUT_MS = 2000;
const TIMEOUT_MIN = 1;
const TIMEOUT_MAX = 600000;
// 判据行格式（与主仓 memory.mjs 同一 LINE_RE）
const LINE_RE = /^- \[([A-Z0-9_]+)\] 须补 (.+?) · approval_id=(\S+) · (\d{4}-\d{2}-\d{2})$/;
const DESC = {
  flags: ['--bot', '--tenant', '--skills-path', '--task-key', '--tau', '--n', '--session',
    '--object-ref', '--dry-run'],
  bool: ['--dry-run'],
  required: ['--bot', '--tenant', '--skills-path', '--task-key', '--tau'],
  positional: 0,
};
const USAGE = 'usage: s1a memory-rank --bot <id> --tenant <id> --skills-path <file> '
  + '--task-key "<A> · <T> · <S>" --tau <f> [--n 10] [--session <id>] [--object-ref <ref>] [--dry-run]';

// 子进程 env 白名单基键（与 console→s1a 口径一致）：仅父进程存在字符串值且非空才放入；其余父进程变量（含 S1A_*/SOFAGENT_*）不透传。
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'PYTHONUTF8', 'PYTHONIOENCODING'];
const childEnvWhitelist = (parentEnv) => Object.fromEntries(
  CHILD_ENV_KEYS.filter((k) => typeof parentEnv[k] === 'string' && parentEnv[k] !== '').map((k) => [k, parentEnv[k]]),
);

// 时间有序 ID（48 位毫秒 + 80 位随机），仿 ULID；task-writer 的 ulid 未导出，本件复制同一实现。
function ulid(now = Date.now()) {
  let time = '';
  let rest = now;
  for (let i = 0; i < 10; i += 1) { time = CROCKFORD[rest % 32] + time; rest = Math.floor(rest / 32); }
  let tail = '';
  for (let i = 0; i < 16; i += 1) tail += CROCKFORD[crypto.randomInt(32)];
  return time + tail;
}

// question_sha256：渲染完成 question 的 UTF-8 原字节（不含尾换行、不 trim、不归一化）。
function questionSha256(question) {
  return crypto.createHash('sha256').update(question, 'utf8').digest('hex');
}

// 单条超时：S1A_DECIDER_TIMEOUT_MEMORY_MS，缺省同 S1A_DECIDER_TIMEOUT_MS；非法回落缺省。
function memoryTimeoutMs(env) {
  const pick = (raw) => {
    const v = Number(raw);
    return Number.isInteger(v) && v >= TIMEOUT_MIN && v <= TIMEOUT_MAX ? v : null;
  };
  const mem = pick((env.S1A_DECIDER_TIMEOUT_MEMORY_MS || '').trim());
  if (mem !== null) return mem;
  return pick((env.S1A_DECIDER_TIMEOUT_MS || '').trim()) || DEFAULT_TIMEOUT_MS;
}

// 从整串 argv 取 --corpus <path> / --corpus=<path>，多次取末次。
function extractCorpus(argv) {
  let corpus = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--corpus') { corpus = argv[i + 1] || corpus; i += 1; }
    else if (argv[i].startsWith('--corpus=')) corpus = argv[i].slice('--corpus='.length);
  }
  return corpus;
}

// 卷预检：取不到 / 不存在 / 0 行 / 任一行非 dict ⇒ invalid；过则返文件字节 sha256。
function preflightCorpus(path) {
  const bad = { ok: false, reason: 'memory-fallback:corpus-invalid' };
  if (!path || !fs.existsSync(path)) return bad;
  let raw;
  try { raw = fs.readFileSync(path); } catch { return bad; }
  const lines = raw.toString('utf8').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return bad;
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { return bad; }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return bad;
  }
  return { ok: true, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

// 粗筛：LINE_RE 判据行 → sha12 去重（同 sha12 留首行）→ 文件序前 N；无关键词匹配。
function coarseLines(skillsPath, n) {
  const items = [];
  const seen = new Set();
  let dup = 0;
  if (fs.existsSync(skillsPath)) {
    for (const rawLine of fs.readFileSync(skillsPath, 'utf8').split('\n')) {
      const line = rawLine.trim();
      const m = LINE_RE.exec(line);
      if (!m) continue;
      const sha12 = lineSha12(line);
      if (seen.has(sha12)) { dup += 1; continue; }
      seen.add(sha12);
      items.push({ sha12, code: m[1], requirement: m[2], approvalId: m[3], date: m[4] });
    }
  }
  return { items: items.slice(0, n), dup };
}

// question 渲染（模板逐字）；要求段先截到首个 " · approval_id=" 之前。
function renderQuestion(taskKey, item) {
  const [actionId, objectType, state] = taskKey.split(' · ');
  const requirement = item.requirement.replace(/ · approval_id=.*$/, '');
  return `任务 ${actionId} · ${objectType} · ${state}\n判据 [${item.code}] 须补 ${requirement}`
    + `（approval_id=${item.approvalId}，${item.date}）\n对上面这个任务有用吗\n判据：true 当该判据的要求直接补这个动作在此状态下缺的材料；false 当仅 action_id 相同但 state 不同、或仅字段名相似而所指材料不同`;
}

// 回包分类：norow=rc=3 跳过不落行；hit=rc=0 且 dist 长度 2，noul=dist[0]；其余真失败。
function classify(out) {
  if (out.error) return { kind: out.error.code === 'ETIMEDOUT' || out.error.killed ? 'timeout' : 'spawn-error' };
  if (out.status === 3) return { kind: 'norow' };
  if (out.status !== 0) return { kind: 'exit-nonzero' };
  const lastLine = String(out.stdout || '').trim().split('\n').filter(Boolean).pop();
  let parsed;
  try { parsed = JSON.parse(lastLine); } catch { return { kind: 'non-json' }; }
  const dist = parsed && parsed.dist;
  if (!Array.isArray(dist) || dist.length !== 2) return { kind: 'bad-dist' };
  const noul = dist[0];
  // 概率须在 [0,1]：只核 finite 会把桩回的 1.5 落成 probability 行 / probability must lie in [0,1], not merely be finite
  if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) return { kind: 'bad-dist' };
  return { kind: 'hit', noul };
}

// 落一条 judgments（经 insertJudgment；不传 ts / id，由写出口缺省）。
function writeRow(ctx, item, question, questionSha, verdict, noul) {
  insertJudgment({
    env: ctx.env,
    tenantId: ctx.tenant,
    taskId: ctx.dryRun ? `memory-rank-dry/${ctx.rankId}` : `memory-rank/${ctx.rankId}`,
    criterionId: `memory-rank/${item.sha12}`,
    criterionVersion: questionSha.slice(0, 8),
    primitive: 'noul',
    probability: verdict === 'pass' ? { noul } : null,
    action: verdict === 'pass' ? 'local' : 'ask',
    verdict,
    provider: 'memory',
    objectRef: ctx.objectRef || null,
    actionRef: ctx.actionId,
    weightsSha: ctx.weightsSha,
    evidenceDigest: `${ctx.rankId}:${questionSha}`,
    sessionId: ctx.session || null,
    thresholdState: `tau=${ctx.tau}`,
    thresholdTableVersion: null,
  });
}

function runMemoryRank(argv) {
  const env = process.env;
  if (helpToken(argv, DESC)) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (versionToken(argv, DESC)) return VERSION;
  const parsed = parse(argv, DESC);
  if (parsed.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (parsed.error) { process.stderr.write(`memory-rank: ${parsed.error}\n`); return require('./cli/flags').missingRequired(parsed.error) ? 2 : 1; } // 必填档判定收拢到 flags 一处 / required-flag band from flags only

  const bot = valueOf(parsed, '--bot');
  const tenant = valueOf(parsed, '--tenant');
  const skillsPath = valueOf(parsed, '--skills-path');
  const taskKey = valueOf(parsed, '--task-key');
  const tauRaw = valueOf(parsed, '--tau');
  const nRaw = valueOf(parsed, '--n');
  const session = valueOf(parsed, '--session') || null;
  const objectRef = valueOf(parsed, '--object-ref') || null;
  const dryRun = parsed.values.has('--dry-run');

  const keyParts = String(taskKey).split(' · ');
  if (keyParts.length !== 3 || keyParts.some((s) => !s.trim())) {
    process.stderr.write('memory-rank: --task-key 须为 "<action_id> · <object_type> · <state>" 三段\n');
    return 2;
  }
  const tau = Number(tauRaw);
  if (!Number.isFinite(tau) || tau < 0 || tau > 1) {
    process.stderr.write('memory-rank: --tau 须为 [0,1] 内的数\n');
    return 2;
  }
  let n = DEFAULT_N;
  if (nRaw !== undefined) {
    if (!/^\d+$/.test(String(nRaw)) || Number(nRaw) < 1) {
      process.stderr.write('memory-rank: --n 须为 ≥1 的整数\n');
      return 2;
    }
    n = Number(nRaw);
  }
  const actionId = keyParts[0];

  const rankId = ulid();
  const t0 = Date.now();
  const singleTimeout = memoryTimeoutMs(env);
  const deadline = t0 + singleTimeout;
  let method = 'rule-only';
  let reason = null;
  let corpusPath = null;
  let weightsSha = null;
  let nCoarse = 0;
  let dup = 0;
  let requests = 0;
  let failures = 0;
  let ids = [];
  let deadlineHit = false;
  const ctx = { env, rankId, tenant, actionId, session, objectRef, tau, dryRun, weightsSha: null };

  const whole = (env.S1A_DECIDER_CMD_MEMORY || '').trim();
  if (!whole) {
    reason = 'memory-fallback:not-configured';
  } else {
    const cmdArgv = whole.split(/\s+/);
    corpusPath = extractCorpus(cmdArgv);
    const corpus = preflightCorpus(corpusPath);
    if (!corpus.ok) {
      reason = corpus.reason;
    } else {
      weightsSha = corpus.sha256;
      ctx.weightsSha = weightsSha;
      const coarse = coarseLines(skillsPath, n);
      dup = coarse.dup;
      const items = coarse.items;
      nCoarse = items.length;
      const kept = [];
      let fatalIdx = -1;
      let fatalQuestion = '';
      let fatalQSha = '';
      for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        const question = renderQuestion(taskKey, item);
        const qSha = questionSha256(question);
        const remaining = deadline - Date.now();
        if (remaining <= 0) { deadlineHit = true; fatalIdx = idx; fatalQuestion = question; fatalQSha = qSha; break; }
        requests += 1;
        const payload = JSON.stringify({
          criterion_id: `memory-rank/${item.sha12}`, question,
          candidates: ['有用', '无用'], primitive: 'noul',
        });
        let out;
        try {
          // env 整串 argv 已带 --corpus（<path> 或 =<path>）时不再重复追加；取不到才补一次。
          const childArgv = cmdArgv.slice(1);
          if (!extractCorpus(cmdArgv)) childArgv.push('--corpus', corpusPath);
          out = spawnSync(cmdArgv[0], childArgv, {
            input: payload, timeout: Math.min(singleTimeout, remaining), encoding: 'utf8',
            env: childEnvWhitelist(env),
          });
        } catch (err) { out = { error: err }; }
        const verdict = classify(out);
        if (verdict.kind === 'norow') continue;
        if (verdict.kind !== 'hit') {
          fatalIdx = idx; fatalQuestion = question; fatalQSha = qSha;
          if (verdict.kind === 'timeout') deadlineHit = true; // spawn 用尽剩余预算 ⇒ 整体 deadline 已到
          break;
        }
        if (verdict.noul < tau) continue; // R3：低于 τ 不进语义路，不补齐
        kept.push({ item, noul: verdict.noul, question, qSha });
      }
      // 真失败 ⇒ 整体空序：kept 的 pass 行不落（账本与 returned:0 一致），当前及其后未精排条目逐条落 abstain。
      // Real failure ⇒ no pass rows for `kept`; one abstain row per unranked item from the fatal one on.
      if (fatalIdx >= 0) {
        for (let j = fatalIdx; j < items.length; j += 1) {
          const q = j === fatalIdx ? fatalQuestion : renderQuestion(taskKey, items[j]);
          const qs = j === fatalIdx ? fatalQSha : questionSha256(q);
          writeRow(ctx, items[j], q, qs, 'abstain', null);
          failures += 1;
        }
        reason = deadlineHit ? 'memory-fallback:deadline' : `memory-fallback:${items[fatalIdx].sha12}`;
        ids = [];
        method = 'rule-only';
      } else {
        for (const k of kept) writeRow(ctx, k.item, k.question, k.qSha, 'pass', k.noul);
        kept.sort((a, b) => (b.noul - a.noul) || (a.item.sha12 < b.item.sha12 ? -1 : 1));
        ids = kept.map((k) => k.item.sha12);
        method = ids.length > 0 ? 'noul-rank' : 'rule-only';
      }
    }
  }

  const durationMs = Date.now() - t0;
  const body = { ids, rank_id: rankId, method, corpus: corpusPath, n_coarse: nCoarse, n_semantic: ids.length, dry_run: dryRun };
  if (reason) body.reason = reason;
  const h6 = {
    rank_id: rankId, bot, tenant, task_key: taskKey, method, corpus: corpusPath,
    candidates: nCoarse, requests, failures, returned: ids.length, duration_ms: durationMs,
    reason, dup_sha12: dup, deadline_hit: deadlineHit, dry_run: dryRun,
  };
  process.stdout.write(`${JSON.stringify(body)}\n`);
  process.stderr.write(`${JSON.stringify(h6)}\n`);
  return 0;
}

module.exports = {
  runMemoryRank, ulid, lineSha12, questionSha256, renderQuestion, classify, preflightCorpus,
  coarseLines, extractCorpus, memoryTimeoutMs, LINE_RE, childEnvWhitelist, CHILD_ENV_KEYS,
};

// 直跑本件与 bin 入口同一解析器：无参 ⇒ 必填缺失 rc=2，不再静默 rc=0。/ Direct run shares the bin parser: rc=2, never a silent 0.
if (require.main === module) process.exit(runMemoryRank(process.argv.slice(2)));
