'use strict';

/**
 * 运行链建草唯一路径（RP26-K03 §3.1）：桥 `blocked` 事件 → `createDraftFromBlocked(db, input)`。
 * 复用 `draft.add`，`db` 须经 `openDb()` 打开（裸连接撞 `trg_criteria_draft_writer_guard_insert`）。
 * 不新建表、不改触发器、不绕 permit、不直写 SQL；机器不在 payload 内生成问句 / 候选标签 / 阈值。
 * The single runtime drafting path: reuses draft.add, enforces rate limits and the R1/R2/R3 red lines.
 */

const draft = require('./draft');

const AUTO_DRAFT_LIMITS = Object.freeze({ maxPerTask: 3, maxPerHour: 20, cooldownMs: 600000 });
const SOURCE = 'runtime-blocked';
const INPUT_KEYS = ['task_id', 'ticket_id', 'criterion_id', 'reason_code', 'reason_text', 'evidence_json', 'source'];
const FORBIDDEN_KEYS = ['question', 'candidates', 'threshold'];
const HOUR_MS = 3600000;

/** 递归扫描对象内是否含禁用键（R1/R2/R3：机器不生成问句 / 候选 / 阈值） */
function hasForbiddenKey(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return false;
  const keys = Object.keys(value);
  if (keys.some((k) => FORBIDDEN_KEYS.includes(k))) return true;
  return keys.some((k) => hasForbiddenKey(value[k], depth + 1));
}

/** 入参校验：7 键齐、source 恒 runtime-blocked、evidence_json 为 JSON 对象且 evidence 字串 ≤2000 */
function validate(input) {
  if (!input || typeof input !== 'object') return 'INVALID_ARG';
  const keys = Object.keys(input);
  if (keys.length !== INPUT_KEYS.length || !INPUT_KEYS.every((k) => keys.includes(k))) return 'INVALID_ARG';
  if (input.source !== SOURCE) return 'INVALID_ARG';
  if (typeof input.task_id !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(input.task_id)) return 'INVALID_ARG';
  if (typeof input.ticket_id !== 'string' || input.ticket_id === '' || input.ticket_id.length > 128) return 'INVALID_ARG';
  if (input.criterion_id !== 'unassigned') return 'INVALID_ARG';
  if (typeof input.reason_code !== 'string' || input.reason_code === '' || input.reason_code.length > 64) return 'INVALID_ARG';
  if (typeof input.reason_text !== 'string' || input.reason_text.length > 2000) return 'INVALID_ARG';
  if (hasForbiddenKey({ ...input, evidence_json: undefined })) return 'INVALID_ARG';
  let ev;
  try { ev = JSON.parse(input.evidence_json); } catch { return 'INVALID_ARG'; }
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return 'INVALID_ARG';
  if (hasForbiddenKey(ev)) return 'INVALID_ARG';
  if (ev.evidence !== undefined && (typeof ev.evidence !== 'string' || ev.evidence.length > 2000)) return 'INVALID_ARG';
  return null;
}

/** 限流：同 task_id 冷却窗内 ≥ maxPerTask，或全表近 1 小时 ≥ maxPerHour → RATE_LIMITED（JS 侧按 payload.task_id 过滤） */
function rateLimited(rows, taskId, now) {
  const since = now - AUTO_DRAFT_LIMITS.cooldownMs;
  const hourAgo = now - HOUR_MS;
  let perTask = 0;
  let perHour = 0;
  for (const row of rows) {
    if (row.source !== SOURCE) continue;
    const ts = Date.parse(row.created_at);
    if (Number.isFinite(ts) && ts > hourAgo) perHour += 1;
    if (Number.isFinite(ts) && ts > since) {
      try { if (JSON.parse(row.payload).task_id === taskId) perTask += 1; } catch { /* 坏 payload 不计入 */ }
    }
  }
  return perHour >= AUTO_DRAFT_LIMITS.maxPerHour || perTask >= AUTO_DRAFT_LIMITS.maxPerTask;
}

/** `'ad-' + task_id + '-' + 毫秒时间戳`；同 task_id 同毫秒重复时追加 `-<序号>`，不随机 */
function nextDraftId(rows, taskId, now) {
  const base = `ad-${taskId}-${now}`;
  const taken = new Set(rows.map((r) => r.draft_id));
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}-${seq}`)) seq += 1;
  return `${base}-${seq}`;
}

/**
 * 从 blocked 事件建草。`input` 精确 7 键 `{ task_id, ticket_id, criterion_id, reason_code, reason_text, evidence_json, source }`。
 * 成功 `{ ok:true, draft_id }`；入参不合法 `{ ok:false, code:'INVALID_ARG' }`；超限 `{ ok:false, code:'RATE_LIMITED' }`，均不落库。
 */
function createDraftFromBlocked(db, input) {
  const invalid = validate(input);
  if (invalid) return { ok: false, code: invalid };
  const rows = draft.list(db);
  const now = Date.now();
  if (rateLimited(rows, input.task_id, now)) return { ok: false, code: 'RATE_LIMITED' };
  let ev;
  try { ev = JSON.parse(input.evidence_json); } catch { return { ok: false, code: 'INVALID_ARG' }; }
  const payload = JSON.stringify({
    kind: 'runtime-blocked-evidence',
    task_id: input.task_id,
    ticket_id: input.ticket_id,
    reason_code: input.reason_code,
    reason_text: input.reason_text,
    evidence: typeof ev.evidence === 'string' ? ev.evidence : '',
  });
  const row = draft.add(db, {
    id: nextDraftId(rows, input.task_id, now),
    criterionId: input.criterion_id,
    criterionVersion: '0',
    source: SOURCE,
    payload,
  });
  return { ok: true, draft_id: row.draft_id };
}

module.exports = { createDraftFromBlocked, AUTO_DRAFT_LIMITS };
