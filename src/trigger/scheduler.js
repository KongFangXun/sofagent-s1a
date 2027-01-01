'use strict';

/**
 * 五字段 cron（分 时 日 月 周）解析与求值，时间一律按 UTC。
 * Five-field cron (min hour dom month dow), evaluated in UTC.
 * 支持 `*` · `a` · `a-b` · `a,b` · `* / n` 四种写法；周日可写 0 或 7。
 * Supports wildcards, lists, ranges and steps; Sunday is 0 or 7.
 */

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** 单字段解析，返回集合；`*` 返回 null 表示「任意」/ one field; null means "any" */
function parseField(expr, min, max) {
  if (expr === '*') return null;
  const values = new Set();
  for (const part of expr.split(',')) {
    const [base, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    let lo;
    let hi;
    if (base === '*') {
      lo = min;
      hi = max;
    } else if (base.includes('-')) {
      [lo, hi] = base.split('-').map(Number);
    } else {
      lo = Number(base);
      hi = stepText === undefined ? lo : max;
    }
    const bad = !Number.isInteger(lo) || !Number.isInteger(hi) || !Number.isInteger(step)
      || step < 1 || lo < min || hi > max || lo > hi;
    if (bad) throw new Error(`bad cron field: ${expr}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

/** 编译整条表达式 / compile a whole expression */
function compile(spec) {
  const parts = String(spec).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields: ${spec}`);
  const sets = parts.map((part, i) => parseField(part, RANGES[i][0], RANGES[i][1]));
  if (sets[4]) {
    if (sets[4].has(7)) sets[4].add(0);
  }
  return sets;
}

/** 判断某时刻是否命中 / does the timestamp match */
function matches(sets, date) {
  const hit = (index, value) => sets[index] === null || sets[index].has(value);
  if (!hit(0, date.getUTCMinutes()) || !hit(1, date.getUTCHours())) return false;
  if (!hit(3, date.getUTCMonth() + 1)) return false;
  const domAny = sets[2] === null;
  const dowAny = sets[4] === null;
  const dom = hit(2, date.getUTCDate());
  const dow = hit(4, date.getUTCDay());
  if (domAny && dowAny) return true;
  if (domAny) return dow;
  if (dowAny) return dom;
  return dom || dow; // 日与周都限定时取「或」，与 Vixie cron 同义 / same as Vixie cron
}

/** `--at` 必带时区：`Z` 或 `±HH:MM` / an instant must carry an explicit zone */
const ZONE_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** 严格 ISO 日期时间：`YYYY-MM-DDTHH:MM[:SS[.sss]]` + 时区，数字段逐位定长。
 * Strict ISO shape: fixed-width date and time fields plus a zone. */
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * 日历回比：`new Date('2026-02-30T…')` 不报错，悄悄进位成 3 月 2 日——
 * 原文写的日历值与 Date 实际落的 UTC 字段不一致即拒，幻影触发不许发生。
 * Round-trip check: JS silently carries 02-30 into March 2nd; any mismatch between
 * the written calendar fields and the parsed UTC fields is refused.
 */
function calendarMismatch(text, date) {
  const m = ISO_RE.exec(text);
  if (!m) return '形态须为 YYYY-MM-DDTHH:MM[:SS] 且带时区';
  const [, y, mo, d, h, mi, s] = m;
  const zone = m[7];
  // 偏移时区：先按 UTC 原文比较，偏移换算交给 Date；这里只核日历字段本身是否被进位。
  // For an offset zone the field comparison runs on the written wall-clock digits,
  // by shifting back to what the Date would print in that offset.
  let shiftMin = 0;
  if (zone.toUpperCase() !== 'Z') {
    const zDigits = zone.replace(':', '');
    shiftMin = (Number(zDigits.slice(1, 3)) * 60 + Number(zDigits.slice(3, 5))) * (zone[0] === '-' ? -1 : 1);
  }
  const local = new Date(date.getTime() + shiftMin * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  const got = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`
    + `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
  const want = `${y}-${mo}-${d}T${h}:${mi}`;
  return got === want ? null : `日历值不存在（原文 ${want}，解析得 ${got}）`;
}

/** 该时刻到期的 cron 触发器 / cron triggers due at that instant */
function dueAt(triggers, atIso) {
  const text = String(atIso == null ? '' : atIso).trim();
  // 不带时区时 JS 按本机本地时解析，却对外宣称按 UTC 求值——两种口径不许并存，一律拒。
  // Without a zone JS parses in local time while the docs promise UTC; fail closed instead.
  if (!ZONE_RE.test(text)) throw new Error(`--at 须带时区（Z 或 ±HH:MM）：${atIso}`);
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`bad --at value: ${atIso}`);
  const bad = calendarMismatch(text, date);
  if (bad) throw new Error(`bad --at value: ${atIso}（${bad}）`);
  return triggers.filter((trigger) => trigger.enabled !== false
    && trigger.type === 'cron'
    && matches(compile(trigger.spec), date));
}

module.exports = { compile, matches, dueAt };
