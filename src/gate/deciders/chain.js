'use strict';

/**
 * 有序 fallback 链：逐档试、连续 2 次失败熔断 60 s、切档写 assignee（hops 随之 +1）、
 * 整链失败置 blocked。
 * Ordered fallback chain: two consecutive failures break a tier for 60 s, a switch
 * rewrites `tasks.assignee` (growing `hops`), and an exhausted chain blocks the task.
 * 熔断状态落本机 `$S1A_HOME/breaker.json`：CLI 每次是新进程，进程内 Map 存不住。
 * The breaker table lives in `$S1A_HOME/breaker.json` because every CLI run is a new
 * process, so an in-memory map could never carry the 60 s window across runs.
 */

const fs = require('node:fs');
const path = require('node:path');
const deciders = require('./index');
const filelock = require('../filelock');
const { dbHome } = require('../../migrate');
const { transition, transferAssignee } = require('../../task-writer');
const { buildActionState } = require('../state-text');

const BREAK_AFTER = 2;
const COOLDOWN_MS = 60000;

/** 熔断表文件 / breaker state file */
function stateFile(env) {
  return path.join(dbHome(env), 'breaker.json');
}

/**
 * 读熔断表。不存在（ENOENT）= 首启，返 `{}`；其他错误（JSON 损坏 / 权限 / EISDIR）带文件名 throw——
 * 此前一律吞成 `{}`，配置损坏静默变空配置，熔断记录全丢却不留痕。
 * Read the breaker table. ENOENT is a legitimate first start and reads as `{}`; anything
 * else (broken JSON, permissions, a directory) throws with the file name. It used to
 * swallow every error as an empty table, silently discarding the breaker state.
 */
function load(env) {
  let text;
  try {
    text = fs.readFileSync(stateFile(env), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`breaker state unreadable: ${stateFile(env)} (${err.message})`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`breaker state malformed: ${stateFile(env)} (${err.message})`);
  }
}

/**
 * 写熔断表：先写 `.tmp` 再 rename——崩溃留的是旧文件或完整新文件，不是半截 JSON。
 * Persist atomically: write a `.tmp` sibling, then rename.
 */
function save(env, state) {
  fs.mkdirSync(dbHome(env), { recursive: true });
  const target = stateFile(env);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, target);
}

/** 熔断表锁：读-改-写全程持一把 O_EXCL 锁，并发进程不互相覆盖计数。
 * The breaker lock: the whole read-modify-write runs under one O_EXCL lock. */
function locked(env, fn) {
  fs.mkdirSync(dbHome(env), { recursive: true });
  return filelock.withLock(path.join(dbHome(env), 'breaker.lock'), fn, 'breaker');
}

/**
 * 记一次失败并落盘，**在锁内重读**：此前只在链头读一次表，两进程各记 1 次后互相覆盖，
 * 两次连续失败永远凑不到 2，熔断形同虚设。返回该档是否刚刚熔断。
 * Record one failure under the lock with a fresh read: reading once at the chain head
 * let two processes overwrite each other at count=1, so the breaker never tripped.
 */
function failAndSave(env, key, now) {
  return locked(env, () => {
    const state = load(env);
    const broke = failOnce(state, key, now);
    save(env, state);
    return broke;
  });
}

/** 记一次成功并落盘（锁内重读，不清掉别的档刚记的失败）/ record a success under the lock */
function clearAndSave(env, key) {
  return locked(env, () => {
    const state = load(env);
    delete state[key];
    save(env, state);
    return state;
  });
}

/**
 * 链条解析：绝对路径或 .js 结尾的条目视作 fallback 档，`name` 带序号唯一——
 * `tasks.assignee` 落的是 `name`，多档同名时 `transferAssignee` 判「同名不算转派」，
 * 第二次切档 hops 不加、审计看不出换了哪一档。
 * Parse the chain spec: a path entry is a fallback tier with an indexed unique name,
 * because `tasks.assignee` stores the name and same-named tiers would never count as transfers.
 */
function parseChain(spec) {
  let fallback = 0;
  return String(spec || 'self').split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => (entry.startsWith('/') || entry.endsWith('.js')
      ? { name: `fallback#${fallback += 1}`, cli: entry, key: entry }
      : { name: entry, cli: null, key: entry }));
}

/** 缺省链条跟当前 provider 走：没配置时仍是 stub（既有验收依赖） */
function chainSpec(env) {
  const explicit = (env.S1A_DECIDER_CHAIN || '').trim();
  if (explicit !== '') return explicit;
  return (env.S1A_GATE_PROVIDER || '').trim() || 'stub';
}

/** 两次失败即熔断，返回是否刚刚熔断 / two failures break the tier */
function failOnce(state, key, now) {
  const slot = state[key] || { count: 0, until: 0 };
  slot.count += 1;
  let broke = false;
  if (slot.count >= BREAK_AFTER) {
    slot.until = now + COOLDOWN_MS;
    slot.count = 0;
    broke = true;
  }
  state[key] = slot;
  return broke;
}

/**
 * 切档：写 assignee（不是状态列，不进 task_event），并让 `hops` 随转派 +1。
 * Switch tier: rewrite assignee (not a status column, so no task_event) and let `hops`
 * grow with the transfer. 写出口只有 `task-writer.transferAssignee` —— 裸 UPDATE
 * 不加 hops，二跳闸就永远等不到样本（守卫变死码）。
 * The write goes through task-writer.transferAssignee only: a bare UPDATE that skips
 * `hops` would leave the two-hop gate without any sample.
 */
function markSwitch(db, taskId, name, env) {
  return transferAssignee(taskId, name, { db, env });
}

/**
 * 置 blocked：已在 blocked 就不重复迁移（同值迁移会被 trigger 拒）。
 * 并发两进程整链同败时，后者撞上前者未提交的写锁会抛 `SQLITE_BUSY`——两者迁的是同一目标态，
 * 读回已是 blocked 即视为成功，不把 SQLite 的锁竞争裸抛成契约外的崩溃。
 * Block once; when two concurrent processes exhaust the same chain the second one hits
 * the first's write lock. Since both aim at the same target, reading `blocked` back is success.
 */
function blockTask(db, taskId, env, reason = 'decider-chain-exhausted') {
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
  if (!row || row.status === 'blocked') return;
  try {
    transition(taskId, 'blocked', { env, reason });
  } catch (err) {
    if (!/locked|busy/i.test(err.message)) throw err;
    const after = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
    if (!after || after.status !== 'blocked') throw err;
  }
}

/** 链失败收口码：判定件退出码 3（配额 / 窗口耗尽）带此码，置 blocked 转人。
 * Tier failures carrying this code converge to a blocked handover. */
const BLOCKED_CODE = 'E_DECIDER_BLOCKED';

/** 走链，返回判定或 `exhausted` / walk the chain */
function decide(options) {
  const { criterion, env, taskId, db } = options;
  const entries = parseChain(chainSpec(env));
  // 熔断表的「跳档」判定读链头快照；计数写入走 `failAndSave` 在锁内重读，不被并发覆盖。
  // The skip check reads the chain-head snapshot; counts are written under the lock.
  const state = load(env);
  const lines = [];
  const now = Date.now();
  let blocked = false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const slot = state[entry.key];
    if (slot && slot.until && now < slot.until) {
      lines.push(`chain: skip ${entry.name}(open)`);
      continue;
    }
    // 回退档显式指 CLI 脚本时，全局 `S1A_DECIDER_CMD` 一并清掉：否则 self.command 仍按
    // CMD 整串优先，链上这一档被全局命令劫持，CLI 脚本根本不执行。
    // When a fallback entry names a CLI script, the global CMD is cleared too; otherwise
    // self.command keeps preferring the whole CMD argv and the chain entry is hijacked.
    const scoped = entry.cli ? { ...env, S1A_DECIDER_CLI: entry.cli, S1A_DECIDER_CMD: '' } : env;
    try {
      const caseState = options.state !== undefined ? options.state : buildActionState(options.input, options.context);
      const result = deciders.decide(criterion, scoped, { provider: entry.name, cli: entry.cli, state: caseState });
      clearAndSave(env, entry.key);
      return { ...result, lines };
    } catch (err) {
      if (err.code === BLOCKED_CODE) blocked = true;
      lines.push(`chain: ${entry.name} failed: ${err.message}`);
      // 单次失败即试下一档；连续两次失败才熔断该档 60 s（计数在锁内累加，跨进程不丢）。
      // One failure already falls through; the second consecutive one breaks the tier.
      failAndSave(env, entry.key, now);
      const next = entries[i + 1];
      if (!next) break;
      lines.push(`chain: switch ${entry.name}→${next.name}`);
      const moved = markSwitch(db, taskId, next.name, env);
      if (moved.transferred) lines.push(`chain: transfer hops=${moved.hops}`);
    }
  }
  blockTask(db, taskId, env, blocked ? 'decider-chain-blocked' : 'decider-chain-exhausted');
  lines.push('chain: exhausted');
  return { exhausted: true, failed: true, blocked, lines };
}

module.exports = { decide, parseChain, load, save, BREAK_AFTER, COOLDOWN_MS };