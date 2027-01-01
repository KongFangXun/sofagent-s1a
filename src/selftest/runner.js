'use strict';

/**
 * 行为尺 runner：注册 case → 逐个跑 → 四态汇总 → rc 判定。
 * Self-test runner: register cases, run them, tally four states, decide rc.
 * 四态：ok / partial / not-measured / FAIL；rc = fail>0 **或** 外部锚点对账不过。
 * Four states: ok / partial / not-measured / FAIL; rc is 1 on any FAIL or any anchor problem.
 * 只数 `count('FAIL')` 时，删一条锁、把一条锁降级成 not-measured、把断言改成恒 true 都是绿的，
 * 所以另有两道闸：① `vacuousReasons` 静态抓恒真断言，`run()` 返回 undefined 或零断言一律 FAIL；
 * ② `runAll` 传 `anchor`（`src/selftest-keys.js`）时做键集合与态的对账，缺哪条锁直接点名。
 * Counting FAIL rows alone lets a deleted lock, a downgrade to not-measured or a constant-true
 * assertion stay green, hence the two extra gates.
 * `S1A_TEST_BREAK=<id>` 是唯一故障注入开关：只翻该 case 的最后一个断言，
 * 未命中 id 静默并附 `break: <id> (no such case)`，逗号多值取第一个，production 不生效但必附尾注。
 * S1A_TEST_BREAK flips only the last assertion of that one case; an unknown id is
 * silently ignored, a comma list keeps the first, and production mutes it but says so.
 */

const STATES = ['ok', 'partial', 'not-measured', 'FAIL'];

/** 读故障注入 id；production 或未设 ⇒ null / read the break id, null when off */
function breakId(env = process.env) {
  if (env.NODE_ENV === 'production') return null;
  const raw = (env.S1A_TEST_BREAK || '').trim();
  return raw === '' ? null : raw.split(',')[0].trim();
}

/**
 * production 把 `S1A_TEST_BREAK` 静默关掉时必须出声：开关被关这件事要在输出里看得见。
 * 未知 id 都有 `break: X (no such case)`，production 此前一个字都没有 —— 比未知 id 更难发现。
 * A muted switch must be visible: production still refuses to inject faults, but says so.
 */
function breakMuted(env = process.env) {
  const raw = (env.S1A_TEST_BREAK || '').trim();
  if (env.NODE_ENV !== 'production' || raw === '') return null;
  const id = raw.split(',')[0].trim();
  return `break: S1A_TEST_BREAK=${id} 因 NODE_ENV=production 未生效（自检开关已关，尺子不会变红）`;
}

/**
 * 单条 case 的断言器：记每条检查；`finish(reading, ok)` 落最后一次断言（可被 BREAK 翻转）。
 * Per-case assert helper; finish(reading, ok) records the last assertion, which BREAK flips.
 */
function checker(broken) {
  const checks = [];
  let finished = false;
  const check = (label, ok) => {
    checks.push({ label, ok: Boolean(ok) });
    return Boolean(ok);
  };
  check.finish = (reading, ok) => {
    finished = true;
    check('result', ok !== false);
    if (broken) check('S1A_TEST_BREAK', false);
    return { state: checks.every((c) => c.ok) ? 'ok' : 'FAIL', reading };
  };
  /** 真的跑过几次断言 / how many assertions actually ran */
  check.count = () => checks.length;
  /** 走过 finish() 没有 / whether finish() ran */
  check.finished = () => finished;
  /** 没过的那几条断言的标签 / labels of the assertions that failed */
  check.failed = () => checks.filter((c) => !c.ok).map((c) => c.label);
  return check;
}

/** 括号配对扫描：返回 `(` 之后的参数原文，字符串与模板字面量整体跳过 */
function argText(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

/** 按顶层逗号切参数 / split arguments on top-level commas */
function splitArgs(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let at = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(at, i)); at = i + 1; }
  }
  parts.push(text.slice(at));
  return parts;
}

/**
 * 恒真断言的静态形状：`finish(…, true)` / `check(…, true)` / `ok = true`。
 * 断言写成常量时，锁的读数与计数都不变，`count('FAIL')` 永远抓不到 —— 只能在跑之前看形状。
 * A constant-true assertion leaves every count untouched, so only the shape can catch it.
 */
function vacuousReasons(fn) {
  const src = String(fn);
  const reasons = [];
  const call = /\b(check\.finish|check)\s*\(/g;
  let hit = call.exec(src);
  while (hit !== null) {
    const text = argText(src, hit.index + hit[0].length - 1);
    if (text !== null) {
      const args = splitArgs(text);
      const last = args[args.length - 1].trim();
      if (last === 'true' || last === '!false' || last === 'Boolean(true)') {
        reasons.push(`${hit[1]}(…, ${last})`);
      }
    }
    hit = call.exec(src);
  }
  // `ok` 只被赋过 true（没有任何一次 `ok = false` / `ok = <实测>`）⇒ 恒真。
  // 累加器写法（`let ok = true; … if (坏) ok = false;`）有第二次赋值，不算。
  const assigns = (src.match(/\bok\s*=(?!=)/g) || []).length;
  const trueAssigns = (src.match(/\bok\s*=\s*true\b/g) || []).length;
  if (trueAssigns > 0 && trueAssigns === assigns) reasons.push('ok 只被赋 true');
  return reasons;
}

/**
 * 跑一条 case；异常归 FAIL，不中断整组 / run one case; a throw is FAIL, never a crash。
 * 四道「不许假绿」：
 *  1. 断言写成恒 true（静态形状）⇒ FAIL；
 *  2. `run()` 什么都不返回（undefined）⇒ FAIL，不再当成 `finish(String(undefined))` 的 ok；
 *  3. 自称 ok/partial/not-measured 却一次断言都没跑（零断言）⇒ FAIL，点名 case id；
 *  4. 自带 `state` 不得绕过 checker：有断言没过、或 BREAK 无处可翻 ⇒ FAIL。
 */
function runCase(entry, broken) {
  const id = entry.id;
  const shape = vacuousReasons(entry.run);
  if (shape.length > 0) {
    return { state: 'FAIL', reading: `恒真断言：${shape.join('；')}（断言必须由实测值算出）` };
  }
  const check = checker(broken);
  try {
    const outcome = entry.run(check);
    // 字符串 = 明示 not-measured（必带原因）：它不声称任何判定结果，态由外部锚点钉住。
    if (typeof outcome === 'string') return { state: 'not-measured', reading: outcome };
    if (outcome === undefined || outcome === null) {
      return { state: 'FAIL', reading: `${id} 零断言：run() 未返回结果（undefined 不算 ok）` };
    }
    if (outcome && STATES.includes(outcome.state)) {
      if (outcome.state === 'FAIL') return outcome; // 自称 FAIL 只会更红，不构成假绿
      if (check.count() === 0) {
        return { state: 'FAIL', reading: `${id} 零断言：自称 ${outcome.state} 但一次 check() 都没跑` };
      }
      // 自带 state 不得越过 checker：有断言没过、或 BREAK 无处可翻，一律 FAIL。
      const bad = check.failed();
      if (bad.length > 0) {
        return { state: 'FAIL', reading: `${id} 自称 ${outcome.state} 绕过 checker：断言 ${bad.join(',')} 未过` };
      }
      if (broken && !check.finished()) {
        return { state: 'FAIL', reading: `${id} 自称 ${outcome.state} 未经 finish()：S1A_TEST_BREAK 无处可翻` };
      }
      return outcome;
    }
    return { state: 'FAIL', reading: `run() 返回了非法结果：${String(outcome).slice(0, 60)}` };
  } catch (err) {
    return { state: 'FAIL', reading: `threw: ${err.message.split('\n')[0]}` };
  }
}

/** 判 not-measured 必带原因 / a not-measured line must carry a reason */
function finalize(id, result) {
  if (result.state === 'not-measured' && !(result.reading || '').trim()) {
    return { state: 'FAIL', reading: 'not-measured without a reason' };
  }
  if (result.state === 'partial' && !(result.reading || '').trim()) {
    return { state: 'FAIL', reading: 'partial without a reading' };
  }
  return { id, ...result };
}

/** 一行输出 / one output line */
function line(result) {
  return `${result.id} ${result.state} · ${result.reading}`;
}

/** 汇总行 / tally line */
function tally(label, results, extra) {
  const count = (state) => results.filter((r) => r.state === state).length;
  const rc = count('FAIL') > 0 ? 1 : 0;
  const parts = STATES.map((state) => `${state === 'FAIL' ? 'fail' : state} ${count(state)}`);
  return `${label}: ${parts.join(' · ')} · rc=${rc}${extra ? ` · ${extra}` : ''}`;
}

/** rc 规则（fail 部分）：fail>0 ⇒ 1，否则 0；锚点对账另加一道 / the rc rule plus the anchor audit */
function rcOf(results) {
  return results.some((r) => r.state === 'FAIL') ? 1 : 0;
}

/**
 * 跑一组 / run one group。
 * scopeIds：no-such-case 的判定范围——单组跑缺省为本组 ids；`all` 时传全域并集，
 * 否则 A6 命中 A 组、B/C 组各附「no such case」尾注，再被拼到 total 上。
 * BREAK 只翻有断言的 case：命中 not-measured / partial 时无断言可翻，追加一行明示，不静默。
 * scopeIds bounds the no-such-case check; all-runs pass the global id set.
 * BREAK flips only assertable cases; hitting nm/partial appends an explicit line.
 */
function runGroup(name, entries, env = process.env, scopeIds = null) {
  const target = breakId(env);
  const results = entries.map((entry) => finalize(entry.id, runCase(entry, target === entry.id)));
  // hit 独立成行，紧跟该 case 行（results 数组同序），不拼进组末行。
  // A hit is its own line right after the case line, never folded into the group tally.
  const hitLines = results
    .filter((r) => r.id === target && r.state !== 'FAIL' && r.state !== 'ok')
    .map((r) => `${r.id} break: hit (not-measurable, not flipped)`);
  const scope = scopeIds || entries.map((entry) => entry.id);
  // 单组跑：本组无此 id 即附尾注；all 跑：scopeIds 传入并集，尾注统一由 runAll 附在 total 行。
  // Single-group runs attach it here; all-runs hand the union in and let runAll own the note.
  const noCase = target && scopeIds === null && !scope.includes(target)
    ? `break: ${target} (no such case)` : null;
  // 单组跑：production 把开关关掉时尾注落在本组行；all 跑：统一由 runAll 附在 total 行。
  const extra = [scopeIds === null ? breakMuted(env) : null, noCase].filter(Boolean).join(' · ');
  return { results, hitLines, line: tally(`group ${name}`, results, extra || null) };
}

/**
 * 锚点对账：键集合相等（缺/多都红）+ 每条锁的态落在允许集内。
 * Anchor audit: the key set must match exactly (missing or extra both red) and every lock's
 * state must be one the anchor allows. 删锁、把一条锁降级成 not-measured 都在这里变红并点名。
 */
function audit(groups, results, anchor) {
  const problems = [];
  const groupOf = {};
  for (const [name, list] of Object.entries(groups)) {
    list.forEach((entry) => { groupOf[entry.id] = name; });
    const expect = anchor.GROUPS[name];
    if (!expect) { problems.push(`组 ${name} 不在外部锚点里`); continue; }
    const ids = list.map((entry) => entry.id);
    const want = Object.keys(expect.locks);
    const missing = want.filter((id) => !ids.includes(id));
    const extra = ids.filter((id) => !want.includes(id));
    if (missing.length > 0) problems.push(`组 ${name} 缺锁：${missing.join(', ')}`);
    if (extra.length > 0) problems.push(`组 ${name} 多锁：${extra.join(', ')}`);
    if (list.length !== expect.total) problems.push(`组 ${name} 条数 ${list.length} ≠ 锚点 ${expect.total}`);
  }
  for (const result of results) {
    const allowed = anchor.allowedStates(groupOf[result.id], result.id);
    if (allowed && !allowed.includes(result.state)) {
      problems.push(`${result.id} 态 ${result.state} 不在锚点允许集（${allowed.join('/')}）`);
    }
  }
  return problems;
}

/**
 * 跑若干组：逐组打印；多组（all）再补 total 行 / run groups; a multi-group run adds a total line。
 * 传了 `anchor`（`src/selftest-keys.js`）就再加一道对账：rc 不再只看 `count('FAIL')`。
 * With an anchor, rc is no longer a plain FAIL count: the key set and the states must match too.
 */
function runAll(groups, env = process.env, anchor = null) {
  const out = [];
  const all = [];
  const entries = Object.entries(groups);
  // 全域并集：多组时 no-such-case 只在所有组都没有该 id 时成立，且只附在 total 行；
  // 单组（entries.length===1，不打 total）尾注仍由 runGroup 附在组行。
  // Multi-group: the union bounds the check and the note goes on the total line;
  // single-group keeps it on the group line since no total line is printed.
  const multi = entries.length > 1;
  const scope = multi ? entries.flatMap(([, list]) => list.map((entry) => entry.id)) : null;
  const target = breakId(env);
  for (const [name, list] of entries) {
    const run = runGroup(name, list, env, scope);
    run.results.forEach((r, i) => {
      out.push(line(r));
      const hit = run.hitLines.find((h) => h.startsWith(`${r.id} `));
      if (hit) out.push(hit);
    });
    out.push(run.line);
    all.push(...run.results);
  }
  const noCase = multi && target && scope && !scope.includes(target) ? `break: ${target} (no such case)` : null;
  const extra = [multi ? breakMuted(env) : null, noCase].filter(Boolean).join(' · ');
  if (multi) out.push(tally('total', all, extra || null));
  const problems = anchor ? audit(groups, all, anchor) : [];
  problems.forEach((problem) => out.push(`anchor FAIL · ${problem}`));
  return { lines: out, results: all, rc: rcOf(all) || (problems.length > 0 ? 1 : 0), problems };
}

module.exports = { runGroup, runAll, breakId, breakMuted, tally, rcOf, line, audit, vacuousReasons };
