'use strict';

/**
 * 自研档：spawn 本地判定件 CLI，stdin 送问句、stdout 读 dist。
 * Self-hosted tier: spawn the local decider CLI, send the question on stdin and read
 * the distribution from stdout. 不引入任何推理库，超时即算一次失败。
 * No inference library is involved; a timeout counts as one failure.
 * 命令来源两级：`S1A_DECIDER_CMD`（整串 argv，不经 shell，优先）> `S1A_DECIDER_CLI`（node 跑脚本）。
 * Command resolution: S1A_DECIDER_CMD (a whole argv string, never via a shell) wins over
 * S1A_DECIDER_CLI (node runs the script), which stays for backward compatibility.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { normalizeDist, candidatesOf } = require('./dist');
const { parseSignals } = require('./signals');

const TIMEOUT_MS = 2000;
const TIMEOUT_MIN = 1;
const TIMEOUT_MAX = 600000;

/** 家族口径：退出码 3 = 配额 / 窗口耗尽（可重试），收口到链失败 → 置 blocked 转人，不裸抛成崩溃。
 * Exit 3 means quota/window exhausted (retryable); it converges to the chain-failure
 * blocked handover instead of escaping as a bare crash. */
const DECIDER_BLOCKED_EXIT = 3;

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 权重 hash：文件字节 / weights hash from the file bytes */
function weightsSha(env) {
  const file = (env.S1A_DECIDER_WEIGHTS || '').trim();
  if (!file) return sha256('self:no-weights');
  return sha256(fs.readFileSync(file));
}

/**
 * 超时时长：`S1A_DECIDER_TIMEOUT_MS`，缺省 2000，合法 1..600000；
 * 非数字或越界按缺省并 stderr 提醒一行（配置错不改判法，也不能静默降级）。
 * Timeout: S1A_DECIDER_TIMEOUT_MS, default 2000, valid 1..600000; a non-number or an
 * out-of-range value falls back to the default with one warning line, never silently.
 */
function timeoutMs(env) {
  const raw = (env.S1A_DECIDER_TIMEOUT_MS || '').trim();
  if (raw === '') return TIMEOUT_MS;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= TIMEOUT_MIN && value <= TIMEOUT_MAX) return value;
  process.stderr.write(`S1A_DECIDER_TIMEOUT_MS=${raw} 非法（1..${TIMEOUT_MAX} 整数），按缺省 ${TIMEOUT_MS}\n`);
  return TIMEOUT_MS;
}

/**
 * 命令 argv：`S1A_DECIDER_CMD` 按空白切分成整串 argv（不经 shell，故不经注入面）；
 * 未设则回落到 `S1A_DECIDER_CLI` 的 `node <cli>`。
 * `script === null` 即「来自 CMD」——两者互相蕴含，不另设标记位。
 * The argv: S1A_DECIDER_CMD is split on whitespace into a whole argv (no shell involved);
 * without it we fall back to `node <cli>` from S1A_DECIDER_CLI.
 * `script === null` means "came from CMD"; the two imply each other, so no extra flag.
 */
function command(env) {
  const whole = (env.S1A_DECIDER_CMD || '').trim();
  if (whole) return { argv: whole.split(/\s+/), script: null };
  const cli = (env.S1A_DECIDER_CLI || '').trim();
  if (!cli) return null;
  return { argv: [process.execPath, cli], script: cli };
}

/** 非 JSON 回包的提示：CMD 那条是按空白切的，路径带空格会被切碎 / the CMD split hint */
const CMD_SPLIT_HINT = '（S1A_DECIDER_CMD 按空白切分；路径含空格请改用 S1A_DECIDER_CLI，'
  + '或把脚本放到无空格路径）';

/** 跑一次 CLI / run the CLI once */
function runCli(target, payload, env) {
  const out = spawnSync(target.argv[0], target.argv.slice(1), {
    input: payload, timeout: timeoutMs(env), encoding: 'utf8',
  });
  if (out.error && out.error.code === 'ETIMEDOUT') throw new Error('decider timeout');
  if (out.error) throw new Error(`decider spawn failed: ${out.error.message}`);
  if (out.status !== 0) {
    const err = new Error(`decider exit ${out.status}`);
    // 退出码 3 带收口码：链失败路径据此置 blocked 转人（rc=2），其余退出码维持原失败语义。
    if (out.status === DECIDER_BLOCKED_EXIT) err.code = 'E_DECIDER_BLOCKED';
    throw err;
  }
  try {
    return JSON.parse(out.stdout);
  } catch {
    // 真因常常是命令被切碎（路径含空格），提示跟在原文案后面，不改原判词。
    // The usual cause is a split command, so the hint trails the original wording.
    throw new Error(`decider returned non-json${target.script === null ? CMD_SPLIT_HINT : ''}`);
  }
}

/** 自研档判定 / decide with the self-hosted tier */
function decide(criterion, env = process.env) {
  const target = command(env);
  if (!target) throw new Error('decider cli not configured');
  if (target.script && !fs.existsSync(target.script)) {
    throw new Error(`decider cli not found: ${target.script}`);
  }
  const payload = JSON.stringify({
    criterion_id: criterion.criterionId,
    question: criterion.question,
    candidates: candidatesOf(criterion),
    primitive: criterion.primitive,
  });
  const parsed = runCli(target, payload, env);
  try {
    // 双信号（RP-16 M1 甲线，只读侧）：可选顶层 energy/preview 经 signals 模块校验；
    // 非法形状 fail-closed 抛出（走既有判定失败口），缺失=未测。energy 阈值未签前不参与 action。
    // Two optional signals are validated here; an illegal shape fails closed; missing = unmeasured.
    const signals = parseSignals(parsed);
    return {
      provider: 'self',
      dist: normalizeDist(parsed.dist, criterion),
      weightsSha: weightsSha(env),
      model: parsed.model || null,
      energy: signals.energy,
      preview: signals.preview,
    };
  } catch (err) {
    // 错误信息带判据 id：一次坏回包要能指认是哪条判据
    // Ids the criterion in the error so one bad reply points at one criterion.
    throw new Error(`${criterion.criterionId}: ${err.message}`);
  }
}

module.exports = { decide, timeoutMs, command, TIMEOUT_MS };
