'use strict';

/**
 * 编排：① 切分 → ② 自答 → ③ 压缩 → ④ egress → ⑤ 前门控 → ⑥ twohop → ⑦ 路由 → ⑧ 后置门（postgate）。
 * Pipeline order matters: pre-gate before the executor, never after.
 */

const { openDb } = require('../migrate');
const { setCompressionDigest, transition, recordEvent } = require('../task-writer');
const loader = require('./loader');
const { split } = require('./split');
const decider = require('./decider');
const bands = require('./bands');
const { resolveAction } = require('./resolve-action');
const { finish } = require('./finish');
const { dispatch } = require('./dispatch');
const { toUnits } = require('./compress/units');
const { loadParams } = require('./compress/params');
const { classify } = require('./compress/whitelist');
const compressState = require('./compress/state');
const { pregate } = require('./pregate');
const { postgate } = require('./postgate');
const egress = require('./egress');
const twohop = require('./twohop');
const chain = require('./deciders/chain');
const { signalLine } = require('./deciders/signals');
const flags = require('./flags');

/**
 * 状态-动作白名单：只有这三态的任务可被派发。
 * 九态里 awaiting_human / awaiting_decision 是等人裁，done / failed / cancelled 是终态，
 * delegated 是预留——派发它们等于绕过人闸或复活死任务。读到任务先查这张表，再走任何路由。
 * Status-action allowlist: only these three statuses may be dispatched.
 * Awaiting a human, terminal, or reserved statuses never reach any route.
 */
const DISPATCHABLE = new Set(['pending', 'running', 'blocked']);

/** 直通路径的伪判定值：动作恒 local（不出域、不落判定），只供 preDispatch 的出域面读 action。
 * The pass-through stand-in: the action is always local, feeds only the egress face, and is never persisted. */
const PASS_THROUGH = Object.freeze({ action: 'local', verdict: 'pass' });

/** 原语不支持十档读表（score）：置 blocked 转人，不降级成 pass，也不算 not-measured */
function blockUnsupported(db, task, env) {
  if (task.status === 'blocked') return;
  transition(task.id, 'blocked', { env, reason: 'primitive-unsupported' });
}

/** 一组读数的保守聚合：空集回落 null（不下 Infinity 读数）；任一 not-measured ⇒ null */
function aggregate(values) {
  if (values.length === 0) return null;
  return values.some((value) => value === null) ? null : Math.min(...values);
}

/** ③ 压缩：逐单元双判定 → 四态 → 装配 / run compression over every unit */
function runCompression(env, history, db, tenantId) {
  const units = toUnits(history);
  const params = loadParams(db, tenantId);
  const whitelist = classify(units);
  const base = {
    criterionId: 'compress', criterionVersion: '1', primitive: 'noul',
    question: 'compress', match: [], thresholdRef: '',
  };
  const decisions = {};
  const aValues = [];
  const bValues = [];
  for (const unit of units) {
    const noulA = decider.decide({ ...base, question: `A:${unit.index}` }, env, 'compress.A').dist.noul;
    const noulB = decider.decide({ ...base, question: `B:${unit.index}` }, env, 'compress.B').dist.noul;
    aValues.push(noulA);
    bValues.push(noulB);
    decisions[unit.index] = compressState.decideUnit({
      whiteReason: whitelist.get(unit.index), noulA, noulB, params,
    });
  }
  const assembled = compressState.assemble(units, decisions, params.N);
  return { units, decisions, assembled, params, noulA: aggregate(aValues), noulB: aggregate(bValues) };
}

/** 保留 3 位小数的读数 / three-decimal reading */
function num(value) {
  return value === null || value === undefined ? 'null' : Number(value).toFixed(3);
}

/** 压缩块的输出行 / compression output lines */
function compressionLines(result) {
  const lines = [
    `compression: units=${result.units.length} state=${result.assembled.state}`
    + ` noul_A=${num(result.noulA)} noul_B=${num(result.noulB)}`
    + ` len_before=${result.assembled.lenBefore} len_after=${result.assembled.lenAfter}`,
  ];
  for (const unit of result.units) {
    const decided = result.decisions[unit.index];
    const reason = decided.reason ? ` dropped_reason=${decided.reason}` : '';
    lines.push(`unit ${unit.index} ${unit.kind} ${decided.state}${reason}`);
  }
  if (!result.params.calibrated) lines.push('warn: compression params uncalibrated');
  if (Object.values(result.decisions).some((decided) => decided.notMeasured)) {
    lines.push('warn: compression not-measured');
  }
  return lines;
}

/** ③ 压缩：算完落到输出行与 compression_digest / run compression and record it */
function compressInto(options) {
  const { history, env, db, taskId, lines } = options;
  if (!history) return null;
  // 开关关掉时不做压缩，但判定与落行照旧。/ compression off means no work, not no record.
  if (!flags.get(env, 'gate.compress')) {
    lines.push('compression: skipped(flag off)');
    return null;
  }
  const compression = runCompression(env, history, db, options.tenantId);
  lines.push(...compressionLines(compression));
  if (compression.assembled.state === 'digest') {
    setCompressionDigest(taskId, compression.assembled.digestSha, { env });
  }
  return compression;
}

/**
 * 派发前三道：出域面 → ⑤ 执行前门控 → 二跳闸。任一道拦下即返回其退出码。
 * Three stages before dispatch: egress, the pre-gate and the two-hop counter.
 */
function preDispatch(options) {
  const { env, task, resolved, input, db, actionRef, actor, context } = options;
  const lines = [];
  const egressOn = flags.get(env, 'gate.egress');
  // 出域开关关掉 ⇒ escalate 不出域、路由降 local，但记录值仍是判定值。
  // Egress off keeps the recorded action and only reroutes it to local.
  const outbound = egressOn
    ? egress.run({ env, action: resolved.action, payload: input, db, tenantId: task.tenant_id })
    : { line: 'egress: skipped(flag off)', text: input, sent: false, blocked: false, reroute: true };
  lines.push(outbound.line);
  if (outbound.sent) lines.push(`egress_text: ${outbound.text}`);
  if (outbound.error) {
    lines.push(outbound.error);
    return { lines, code: 2, evidenceText: input };
  }
  // 出域只改路由、不改已判定的 action：被拦的 escalate 记录值仍是 escalate，
  // 不洗成 local/pass。路由按既有口径降 local（见 finish.routeAction），记录保留原判。
  // Egress reroutes only; the judged action is never rewritten here. A blocked escalate
  // keeps its recorded verdict while the route drops to local.
  const reroute = outbound.reroute === true || outbound.blocked === true;
  const gate = flags.get(env, 'gate.pregate')
    ? pregate({ env, actionRef, actor, context: context || {}, taskId: task.id, status: task.status })
    : { veto: false, line: 'pregate: skipped(flag off)' };
  lines.push(gate.line);
  // veto = 拦下：判定不产生（不写 judgments），但必须留一条事件，并给拦截码。
  // A veto blocks: no judgment is written, one event records it, and the code is 2.
  if (gate.veto) {
    const reason = `pregate-veto:${gate.reason || 'unknown'}`;
    try {
      recordEvent(task.id, { env, reason, actor: actor || 'process:pregate' });
      lines.push(`event: ${reason}`);
    } catch (err) {
      // 留痕失败也照样拦：拦是主责，缺痕不让它变放行。
      lines.push(`event: write failed (${err.message})`);
    }
    return { lines, code: 2, evidenceText: input };
  }
  const two = twohop.gate({ db, taskId: task.id, hops: task.hops, status: task.status, env });
  lines.push(...two.lines);
  // 二跳拦下与 pregate veto 同族：不派发、不写 judgments，`twohop.gate` 已留一条
  // `twohop-blocked:` 事件，退出码同口径给 2 —— 拦下了却报 0，脚本就把拦截当成功。
  // A two-hop block is the veto family: nothing dispatched, no judgment, one
  // `twohop-blocked:` event already recorded by the gate, and exit code 2.
  if (two.blocked) return { lines, code: 2, evidenceText: input };
  return {
    lines, code: 0, evidenceText: outbound.sent ? outbound.text : input,
    pass: true, reroute,
  };
}

/** 跑一次请求，返回输出行 / run one request and return its output lines */
function runRequest(options) {
  const env = options.env || process.env;
  const db = openDb(env);
  try {
    const task = db.prepare('SELECT id, tenant_id, owner, status, hops, trigger_id FROM tasks WHERE id = ?').get(options.taskId);
    if (!task) throw new Error(`task not found: ${options.taskId}`);
    // 状态-动作白名单先于一切路由（直通与判据链共用这一道）：等人裁的任务不能被机器派发。
    // The status allowlist precedes both the pass-through and the criteria path.
    if (!DISPATCHABLE.has(task.status)) {
      throw new Error(`task ${task.id} status ${task.status} not dispatchable`);
    }
    // 判据经 loader 快照取用，快照内不重载；按任务租户开——阈值退役的 derived 判据装载期即摘。
    // Criteria come from one snapshot, opened for the task's tenant so a derived criterion
    // whose threshold is retired is dropped at load time.
    const snapshot = loader.open(env, task.tenant_id);
    const who = { tenant: task.tenant_id, user: task.owner };
    let hit = split(options.input, loader.effective(snapshot, who));
    // 装载期被摘的判据（阈值退役的 derived）若本该命中这条输入，不能从直通放行——
    // split 看不见它，不补这一道，「读表 fail-closed 转 ask」就被洗成「无判据直通 local」。
    // 这里把它接回判据路径：判定照跑、`resolveAction` 读不到本租户阈值 ⇒ ask（与 B41 同一条路）。
    // An input that would have matched a dropped criterion re-enters the criteria path:
    // the decider runs, resolveAction finds no tenant threshold and asks — the same
    // fail-closed road as before, never an unguarded pass-through.
    if (!hit && snapshot.dropped.size > 0) hit = split(options.input, [...snapshot.dropped.values()]) || null;
    const lines = [`split: ${hit ? hit.criterionId : '(empty)'}`];
    for (const trace of snapshot.unavailable) lines.push(`note: ${trace}`);
    // 直通同样经 preDispatch：出域面按开关生效、pregate veto 拦下即 rc=2 并留事件——
    // 零命中不是「免检通行证」，它只是没有判定，不是没有门。频控 / canary / result 仍走同一个 dispatch。
    // Pass-through goes through preDispatch too: egress honours the flag and a pregate
    // veto stops it with rc=2 and one event. Zero hits means no judgment, never no gate.
    if (!hit) {
      // 直通没有判定动作，路由恒 local；`resolved` 只供出域面读 action，不落判定。
      // Pass-through has no judged action; the route is always local and `resolved`
      // only feeds the egress face — nothing is persisted as a judgment.
      const staged = preDispatch({
        env, task, resolved: PASS_THROUGH, input: options.input, db,
        actionRef: options.actionRef, actor: options.actor, context: options.context,
      });
      lines.push(...staged.lines);
      if (!staged.pass) return { lines, code: staged.code };
      const out = dispatch({
        db, task, env, sessionId: options.sessionId, source: task.trigger_id || 'manual',
      });
      lines.push(out.line === 'route: local' ? 'route: pass-through local' : out.line);
      if (out.warn) lines.push(out.warn);
      return { lines, code: out.code };
    }
    // score 原语在派发判定件**之前**就拦：真因是「十档读表没有 score 口径」，
    // 不是「回包形状不对」。先调判定件会让 `dist length mismatch` 之类的形状错误盖住真因，
    // 并把事件 reason 落成 `decider-chain-exhausted`。
    // A score primitive is refused before the decider is called: the root cause is the
    // missing band-table reading, not the reply shape, so no shape error may mask it.
    if (hit.primitive === 'score') {
      blockUnsupported(db, task, env);
      lines.push(`gate: ${bands.UNSUPPORTED_SCORE}`);
      lines.push('route: blocked→human');
      return { lines, code: 2 };
    }
    // 判定走有序链，整链失败已把任务置 blocked。/ the chain blocks on exhaustion.
    const decision = chain.decide({ criterion: hit, env, taskId: task.id, db, input: options.input, context: options.context });
    lines.push(...decision.lines);
    // RP-16 M1 只读侧：双信号仅成行上 stdout `lines`，不落 judgments 列 / 新表；未测省略该行。
    // The two signals only reach the read-only stdout line; they never touch a judgment column.
    const signal = signalLine(decision);
    if (signal) lines.push(signal);
    if (decision.exhausted || decision.failed) {
      return { lines, code: 2 };
    }
    let resolved;
    try {
      resolved = resolveAction(db, hit, decision.dist, task.tenant_id);
    } catch (err) {
      // 原语不支持十档读表：按失败处理并转人（置 blocked）；不降级成 pass，不记 not-measured。
      // An unsupported primitive fails and goes to a human; it is never a pass or a
      // not-measured reading.
      if (err.code !== 'E_PRIMITIVE_UNSUPPORTED') throw err;
      blockUnsupported(db, task, env);
      lines.push(`gate: ${err.message}`);
      lines.push('route: blocked→human');
      return { lines, code: 2 };
    }
    if (resolved.unregistered) lines.push(`note: criterion unregistered: ${hit.criterionId}`);
    // 阈值退役的告警此前算出来却没输出，这里补一次（只此一处）。
    // The retired-threshold warning was computed but never printed.
    if (resolved.warn) lines.push(`warn: ${resolved.warn}`);
    const compression = compressInto({
      history: options.history, env, db, taskId: task.id, tenantId: task.tenant_id, lines,
    });
    const staged = preDispatch({
      env, task, resolved, input: options.input, db,
      actionRef: options.actionRef, actor: options.actor, context: options.context,
    });
    lines.push(...staged.lines);
    if (!staged.pass) return { lines, code: staged.code };
    return finish(options, { task, hit, decision, resolved, compression, staged, lines, db, env });
  } finally {
    db.close();
  }
}

/** 探针：provider 位 + 确定性 dist / probe the provider slot and the deterministic dist */
function probe(env = process.env, providerOverride) {
  const local = providerOverride
    ? { ...env, S1A_GATE_PROVIDER: providerOverride }
    : env;
  // 探针只看真会生效的桩映射（stubMap 自带 NODE_ENV=test 闸），免得被生产不生效的 S1A_STUB_MAP 误判成 choice。
  // The probe reads only the map that will actually apply (stubMap gates on NODE_ENV=test).
  const seen = `${env.S1A_STUB_DIST || ''}${decider.stubMap(env)}`;
  const choice = seen.includes('choice');
  // 探针的判据是进程内构造的：choice 也显式带上候选名（历史键 yes/no），
  // 免得「choice 必须声明 candidates」这条口径把探针打死。
  // The probe builds its criterion in-process, so it declares candidates for choice too.
  const criterion = {
    criterionId: 'probe', criterionVersion: '0',
    primitive: choice ? 'choice' : 'noul',
    question: 'gate probe', match: [], thresholdRef: 'probe',
    candidates: choice ? ['yes', 'no'] : undefined,
  };
  const decision = decider.decide(criterion, local);
  return [
    `provider=${decision.provider}`,
    `dist=${JSON.stringify(decision.dist)}`,
    `weights_sha=${decision.weightsSha}`,
  ];
}

module.exports = { runRequest, probe, resolveAction, runCompression };