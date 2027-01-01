'use strict';

/**
 * trigger 判据（doctor 用）：形状判据 + 源文件定义一致性。比的是**语义结构**而非只核名字在不在；
 * 每条 trigger 断言：事件与表对、OF 列含被守护列、**RAISE 无条件**（不得被 CASE/IIF/WHEN 包裹，
 * 无 bodyOr 的 trigger 不得多出 WHERE）、WHEN 顶层合取/析取项**集合**相同（多一项收窄、少一项放宽；
 * 集合比较无序，括号与空白差异在规范化里消掉）。Shape judgement: structure, not names — RAISE unconditional.
 */

const fs = require('node:fs');
const path = require('node:path');
const { TRIGGERS, SCHEMA_OWNED } = require('./trigger-list');
const { v13Shapes } = require('./trigger-shapes-v13');

const TS = "strftime('%y-%m-%dt%h:%m:%fz',ts)";
const TRIGGER_SHAPES = {
  trg_tasks_status_via_event: {
    event: 'update', table: 'tasks', col: 'status',
    when: {
      not: true, from: 'task_event',
      preds: ['task_id=old.id', 'from_status=old.status', 'to_status=new.status',
        `${TS}>strftime('%y-%m-%dt%h:%m:%fz',old.updated_at)`,
        `${TS}<=strftime('%y-%m-%dt%h:%m:%fz',new.updated_at)`],
    },
  },
  // 两条 updated_at 闸：v12 改 julianday 数值比（字符串比跨月长度不等时字典序 ≠ 时序）。
  // 非 ISO 串 julianday() 为 NULL，NULL 比较不拒（fail-open），故 NULL 本身入析取集（fail-closed）。
  // The two updated_at gates compare by julianday; an unparseable (NULL) stamp is itself rejected.
  ...Object.fromEntries([
    ['trg_tasks_updated_at_monotonic', 'updated_at', '<'],
    ['trg_tasks_status_advances_updated_at', 'status', '<='],
  ].map(([name, col, op]) => [name, {
    event: 'update', table: 'tasks', col,
    when: {
      or: ['julianday(new.updated_at) is null', 'julianday(old.updated_at) is null',
        `julianday(new.updated_at)${op}julianday(old.updated_at)`],
    },
  }])),
  trg_judgments_no_update: { event: 'update', table: 'judgments', when: null },
  trg_judgments_no_delete: { event: 'delete', table: 'judgments', when: null },
  trg_judgments_no_overwrite: {
    event: 'insert', table: 'judgments', when: { from: 'judgments', preds: ['id=new.id'] },
  },
  trg_tasks_hops_on_transfer: {
    event: 'update', table: 'tasks', col: 'hops',
    when: { or: ['new.hops<old.hops', '(new.hops>old.hops and new.assignee is old.assignee)'] },
  },
  trg_tasks_no_overwrite: {
    event: 'insert', table: 'tasks',
    when: { or: [
      'exists(select 1 from tasks where id=new.id)',
      'exists(select 1 from tasks where tenant_id=new.tenant_id and owner=new.owner and idempotency_key=new.idempotency_key)',
    ]},
  },
  trg_tasks_hops_on_insert: {
    event: 'insert', table: 'tasks',
    when: {
      from: 'tasks',
      preds: ['id=new.id', '(new.hops<tasks.hops or(new.hops>tasks.hops and new.assignee is tasks.assignee))'],
    },
  },
  trg_tasks_created_via_event: {
    event: 'insert', table: 'tasks',
    when: { not: true, from: 'task_event', preds: ['task_id=new.id', 'from_status is null'] },
  },
  trg_tasks_no_delete: { event: 'delete', table: 'tasks', when: null },
  trg_task_event_writer_guard: {
    event: 'insert', table: 'task_event', when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' },
  },
  // v10 五面闸：与 v9 的 INSERT 闸同形，只差 event / table（表驱动，免抄五遍）
  // The five v10 gates share the v9 shape; only event and table differ
  ...Object.fromEntries([
    ['trg_task_event_writer_guard_update', 'update', 'task_event'],
    ['trg_task_event_writer_guard_delete', 'delete', 'task_event'],
    ['trg_criteria_state_writer_guard_insert', 'insert', 'criteria_state'],
    ['trg_criteria_state_writer_guard_update', 'update', 'criteria_state'],
    ['trg_criteria_state_writer_guard_delete', 'delete', 'criteria_state'],
  ].map(([name, event, table]) => [name, { event, table, when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' } }])),
  // 阈值表三面写出口闸：与 v10 五面闸同形
  ...Object.fromEntries([
    ['trg_thresholds_writer_guard_insert', 'insert', 'thresholds'],
    ['trg_thresholds_writer_guard_update', 'update', 'thresholds'],
    ['trg_thresholds_writer_guard_delete', 'delete', 'thresholds'],
  ].map(([name, event, table]) => [name, { event, table, when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' } }])),
  // v12：tasks 附属六表 × 三面写出口闸，与 v10 / v11 同形（表驱动，免抄十八遍）
  // v12: the six auxiliary tables, three faces each, same shape as v10 / v11.
  ...Object.fromEntries([
    'ai_node_registry', 'sanitize_map', 'criteria_draft', 'criteria_set_pointer', 'instance', 'provider_bench',
  ].flatMap((table) => ['insert', 'update', 'delete'].map((event) => [
    `trg_${table}_writer_guard_${event}`, { event, table, when: { fn: 's1a_writer_permit()', op: '<>', rhs: '1' } },
  ]))),
  trg_thresholds_immutable: {
    event: 'update', table: 'thresholds', when: null,
    bodyOr: ['new.id is not old.id', 'new.version is not old.version',
      'new.value is not old.value', 'new.tenant_id is not old.tenant_id'],
  },
  trg_thresholds_no_delete: { event: 'delete', table: 'thresholds', when: null },
  trg_thresholds_no_overwrite: {
    event: 'insert', table: 'thresholds',
    when: { from: 'thresholds', preds: ['id=new.id', 'version=new.version'] },
  },
};

Object.assign(TRIGGER_SHAPES, v13Shapes);

/** 规范化：去注释、压空白、去运算符与括号内侧空格、小写 / strip comments, squash, lowercase */
function squash(sql) {
  return String(sql || '')
    .replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*([=<>]+)\s*/g, '$1')
    .replace(/\s*,\s*/g, ',').replace(/\s+\(/g, '(').replace(/\(\s*/g, '(').replace(/\s*\)/g, ')')
    .trim().toLowerCase();
}

const isWord = (c) => /[a-z0-9_.]/.test(c || '');

/** 词边界找关键字（不依赖两侧空格）/ find a keyword on word boundaries */
function kwAt(text, kw, from = 0) {
  for (let i = text.indexOf(kw, from); i >= 0; i = text.indexOf(kw, i + 1)) {
    if (!isWord(text[i - 1]) && !isWord(text[i + kw.length])) return i;
  }
  return -1;
}

/** 剥掉整串外层的多余括号 / strip redundant outer parentheses */
function unwrap(text) {
  let s = String(text).trim();
  for (;;) {
    if (s[0] !== '(' || s[s.length - 1] !== ')') return s;
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') {
        depth -= 1;
        if (depth === 0 && i < s.length - 1) { wraps = false; break; }
      }
    }
    if (!wraps) return s;
    s = s.slice(1, -1).trim();
  }
}

/** 按顶层关键字切（括号深度 0 且两侧非词字符）/ split on a whole-word keyword at depth 0 */
function splitTop(text, kw) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && text.startsWith(kw, i)
      && !isWord(text[i - 1]) && !isWord(text[i + kw.length])) {
      out.push(buf);
      buf = '';
      i += kw.length - 1;
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out.map((s) => unwrap(s)).filter((s) => s !== '');
}

/** 两个集合是否逐字相同（顺序无关、括号无关）/ same set, order- and paren-insensitive */
function sameSet(actual, expected) {
  const a = actual.map(unwrap);
  const b = expected.map(unwrap);
  return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * 一条 trigger 定义体的结构问题清单；空数组 = 通过。
 * Structural problems of one trigger body; an empty array means it passed.
 */
function triggerShapeProblems(name, rawSql) {
  const spec = TRIGGER_SHAPES[name];
  if (!spec) return ['无形状判据'];
  const sql = squash(rawSql);
  const atBegin = kwAt(sql, 'begin');
  const atWhen = kwAt(sql, 'when');
  const hasWhen = atWhen >= 0 && (atBegin < 0 || atWhen < atBegin);
  const head = sql.slice(0, hasWhen ? atWhen : (atBegin < 0 ? sql.length : atBegin)).trim();
  const body = atBegin < 0 ? '' : sql.slice(atBegin + 5).replace(/[\s;]*end[\s;]*$/, '');
  const bare = body.replace(/'[^']*'/g, "''"); // 剥字面量，免得消息里的词误判
  const out = [];
  if (!new RegExp(`before\\s+${spec.event}\\b`).test(head)) out.push(`事件不是 before ${spec.event}`);
  if (!new RegExp(`\\bon\\s+${spec.table}$`).test(head)) out.push(`表不是 ${spec.table}`);
  const ofAt = kwAt(head, 'of');
  if (spec.col && ofAt >= 0
    && !head.slice(ofAt + 2, head.lastIndexOf(' on ')).split(',').map((s) => s.trim()).includes(spec.col)) {
    out.push(`OF 列不含 ${spec.col}`);
  }
  // RAISE 必须无条件：顶层 `select raise(abort`，不得被 case/iif/when 包裹。
  if (!bare.includes('raise(abort')) out.push('定义体缺 RAISE(ABORT)');
  else if (!bare.trimStart().startsWith('select raise(abort')) out.push('RAISE 非无条件顶层投影（被条件表达式包裹）');
  if (/\b(case|iif|when)\b/.test(bare)) out.push('定义体含条件表达式（RAISE 须无条件）');
  const bodyWhere = kwAt(bare, 'where');
  if (spec.bodyOr) {
    if (bodyWhere < 0 || !sameSet(splitTop(bare.slice(bodyWhere + 5), 'or'), spec.bodyOr)) {
      out.push('定义体冻结列比较被改');
    }
  } else if (bodyWhere >= 0) {
    out.push('定义体多出 WHERE 收窄');
  }
  const when = hasWhen ? unwrap(sql.slice(atWhen + 4, atBegin < 0 ? sql.length : atBegin)) : null;
  if (!spec.when) {
    if (when) out.push(`多出 WHEN 收窄：${when}`);
  } else if (when === null) {
    out.push('缺 WHEN 条件');
  } else if (spec.when.fn) {
    // 引用判定在剥掉字符串字面量后的文本上做：`'s1a_writer_permit()'` 只作字面量不算调用。
    const whenBare = when.replace(/'[^']*'/g, "''");
    if (spec.when.op) {
      const at = whenBare.indexOf(`${spec.when.fn}${spec.when.op}`);
      const tail = at < 0 ? '' : whenBare.slice(at + spec.when.fn.length + spec.when.op.length);
      const rhs = (/^\s*([^\s,)]*)/.exec(tail) || [])[1];
      if (rhs !== spec.when.rhs) out.push(`WHEN 比较式被改：须 ${spec.when.fn} ${spec.when.op} ${spec.when.rhs}`);
    }
    if (!whenBare.includes(spec.when.fn)) out.push(`WHEN 未引用 ${spec.when.fn}`);
    if (splitTop(when, 'and').length !== 1 || splitTop(when, 'or').length !== 1) {
      out.push(`WHEN 被改写：${when}`);
    }
  } else if (spec.when.or) {
    if (!sameSet(splitTop(when, 'or'), spec.when.or)) out.push(`WHEN 析取项被改：${when}`);
  } else {
    const hit = /^(not\s+)?exists\(([\s\S]*)\)$/.exec(when); if (spec.when.not !== undefined && (hit ? hit[1] !== undefined : null) !== spec.when.not) out.push(spec.when.not ? 'WHEN 极性被改：须 NOT EXISTS' : 'WHEN 极性被改：须 EXISTS');
    const inner = hit ? unwrap(hit[2]) : '';
    const at = kwAt(inner, 'where');
    const sel = at < 0 ? inner : inner.slice(0, at);
    if (!hit || at < 0 || !new RegExp(`from\\s+${spec.when.from}\\b`).test(sel) || sel.includes(',')) {
      out.push(`WHEN 结构/来源被改：${when}`);
    } else if (!sameSet(splitTop(inner.slice(at + 5), 'and'), spec.when.preds)) {
      out.push(`子查询条件被收窄或放宽：${inner.slice(at + 5)}`);
    }
  }
  return out;
}

/** 一个源文件里所有 CREATE TRIGGER 的定义体 / every trigger definition in one file */
function definitionsOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  const re = /create\s+trigger\s+(?:if\s+not\s+exists\s+)?([a-z0-9_]+)/gi;
  let hit = re.exec(text);
  while (hit !== null) {
    const tail = text.slice(hit.index);
    const endAt = tail.search(/\bend\s*;/i);
    const sql = endAt < 0 ? tail : tail.slice(0, endAt + 4);
    out.push({ file: path.basename(file), name: hit[1].toLowerCase(), sql });
    hit = re.exec(text);
  }
  return out;
}

/**
 * 源文件一致性：库里建出来的 trigger 完整，不代表 `src/schema.sql` 没被削——v9 的
 * `IF NOT EXISTS` 会把 v1 缺的那条补回来，门禁于是对 schema.sql 失明。
 * 这里直接核源文件。同名 trigger 多处定义时核两处：**迁移链最后一处**（决定老库最终落库形态——
 * 后步 DROP+CREATE 覆盖前步，历史迁移件里的旧定义不是最终形态，核它等于禁止「改 WHEN」类迁移）
 * 与 **schema.sql 的定义**（新库 v1 建出的中间形态也须正确）；`SCHEMA_OWNED` 必须真的写在 schema.sql 里。
 * Source-level consistency, so a gutted schema.sql is caught. For a trigger defined in several
 * files the chain's last definition (what an old database ends up with) and the schema.sql
 * definition (what a fresh database is born with) are both checked; historical definitions that
 * a later DROP + CREATE supersedes are not.
 */
function sourceShapeProblems(files) {
  const byName = new Map();
  for (const file of files) {
    for (const def of definitionsOf(file)) {
      if (!byName.has(def.name)) byName.set(def.name, []);
      byName.get(def.name).push(def);
    }
  }
  const out = [];
  for (const name of TRIGGERS) {
    const defs = byName.get(name) || [];
    if (defs.length === 0) {
      out.push(`源文件缺 ${name} 的 CREATE TRIGGER 定义`);
      continue;
    }
    const final = defs[defs.length - 1];
    const born = defs.filter((d) => d.file === 'schema.sql');
    for (const def of new Set([...born, final])) {
      const problems = triggerShapeProblems(name, def.sql);
      if (problems.length > 0) out.push(`${final.file} 的 ${name} 定义不一致：${def.file} ${problems.join(' / ')}`);
    }
  }
  for (const name of SCHEMA_OWNED) {
    if (!(byName.get(name) || []).some((d) => d.file === 'schema.sql')) {
      out.push(`schema.sql 缺 ${name} 的 CREATE TRIGGER 定义（整条被删）`);
    }
  }
  return out;
}

module.exports = {
  TRIGGERS, SCHEMA_OWNED, TRIGGER_SHAPES, triggerShapeProblems, sourceShapeProblems,
};