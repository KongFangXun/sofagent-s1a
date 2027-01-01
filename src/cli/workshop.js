'use strict';

/**
 * `s1a workshop`：草案产物与发布门位。
 * `s1a workshop`: draft artefacts and the publish-gate state machine.
 * 本命令组不生成草案正文，也不跑真实尺子。
 */

const fs = require('node:fs');
const { openDb } = require('../migrate');
const draft = require('../workshop/draft');
const gates = require('../workshop/gates');
const { createDraftFromBlocked } = require('../workshop/auto-draft');
const { setVersion, pin } = require('../gate/criteria-set');
const { parse, valueOf, helpToken, versionToken, VERSION } = require('./flags');

function say(text) {
  process.stdout.write(`${text}\n`);
}

const DRAFT_USAGE = 'usage: s1a workshop draft <add|list>';
// `draft add` 五个必填旗标逐个列出：无参时 rc=2 并点名缺项，不再只给一句 `<add|list>`。
// `draft add` lists all five required flags; with no args it exits 2 naming the missing one.
const ADD_USAGE = 'usage: s1a workshop draft add --id <id> --criterion <id> --version <n> '
  + '--source <text> --payload <file>';
const GATE_USAGE = 'usage: s1a workshop gate <advance|set-version|pin> | advance --draft <id> --to <stage> [--approver a] '
  + '[--fail] (non --fail needs --to; --reason refused rc=2) | pin --criterion <id> --to-version <v>';

const DRAFT_DESCRIPTORS = {
  add: {
    flags: ['--payload', '--id', '--criterion', '--version', '--source'],
    required: ['--id', '--criterion', '--version', '--source', '--payload'],
    positional: 0,
  },
  list: { flags: [], positional: 0 },
};

const GATE_DESCRIPTORS = {
  advance: {
    flags: ['--draft', '--to', '--approver', '--fail', '--reason'],
    bool: ['--fail'],
    required: ['--draft'],
    positional: 0,
  },
  'set-version': { flags: [], positional: 0 },
  pin: { flags: ['--criterion', '--to-version'], required: ['--criterion', '--to-version'], positional: 0 },
};

/** draft add / draft list */
function draftCmd(db, argv) {
  const sub = argv[0];
  // help 先于身份守卫：`workshop draft list --help` 打印帮助 rc=0；
  // 值位上的 help（`draft add --id --help`）不当 help，交 parse 拒 rc=1。
  if (helpToken(argv, DRAFT_DESCRIPTORS[sub])) {
    say(sub === 'add' ? ADD_USAGE : DRAFT_USAGE);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位（`add --id -v`）不当 version，交 parse 拒 rc=1。
  if (versionToken(argv, DRAFT_DESCRIPTORS[sub])) {
    return VERSION;
  }
  const desc = DRAFT_DESCRIPTORS[sub];
  if (!desc) {
    say(DRAFT_USAGE);
    return 1;
  }
  const parsed = parse(argv.slice(1), desc);
  if (parsed.help) {
    say(sub === 'add' ? ADD_USAGE : DRAFT_USAGE);
    return 0;
  }
  if (parsed.error) {
    say(sub === 'add' ? ADD_USAGE : DRAFT_USAGE);
    // `draft add` 缺必填旗标按业务失败 rc=2 并点名缺项（完整 usage 已在上行列出五必填）；
    // 未知/重复/位置参数等形态错仍是守卫层 rc=1。
    // A missing required flag on `draft add` exits 2 naming it (the line above lists all five);
    // unknown/duplicate/positional shape errors stay guard-level rc=1.
    if (sub === 'add' && require('./flags').missingRequired(parsed.error)) { // 必填档判定收拢到 flags 一处 / required-flag band from flags only
      say(`workshop: ${parsed.error}`);
      return 2;
    }
    return 1;
  }
  if (sub === 'list') {
    for (const row of draft.list(db)) say(`${row.draft_id}|${row.stage}|${row.source}|${row.criterion_id}:${row.criterion_version}`);
    return 0;
  }
  const payloadFile = valueOf(parsed, '--payload');
  const row = draft.add(db, {
    id: valueOf(parsed, '--id'),
    criterionId: valueOf(parsed, '--criterion'),
    criterionVersion: valueOf(parsed, '--version'),
    source: valueOf(parsed, '--source'),
    payload: payloadFile ? fs.readFileSync(payloadFile, 'utf8') : '',
  });
  say(`draft ${row.draft_id} stage=${row.stage}`);
  return 0;
}

/** gate advance / set-version / pin */
function gateCmd(db, argv) {
  const sub = argv[0];
  // help 先于身份守卫：`workshop gate advance --help` 打印帮助 rc=0；
  // 值位上的 help（`advance --draft --help` / `pin --criterion --help`）不当 help，交 parse 拒 rc=1。
  if (helpToken(argv, GATE_DESCRIPTORS[sub])) {
    say(GATE_USAGE);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位（`pin --criterion -v`）不当 version，交 parse 拒 rc=1。
  if (versionToken(argv, GATE_DESCRIPTORS[sub])) {
    return VERSION;
  }
  const desc = GATE_DESCRIPTORS[sub];
  if (!desc) {
    say(GATE_USAGE);
    return 1;
  }
  const parsed = parse(argv.slice(1), desc);
  if (parsed.help) {
    say(GATE_USAGE);
    return 0;
  }
  if (parsed.error) {
    say(GATE_USAGE);
    return 1;
  }
  if (sub === 'advance') {
    const fail = parsed.values.has('--fail');
    const to = valueOf(parsed, '--to');
    // 非驳回路径必须给目标门位；缺 `--to` 属用法错 rc=1（`--fail` 豁免，走驳回终态）。
    if (!fail && !to) {
      say(GATE_USAGE);
      return 1;
    }
    // `--reason` 已声明但状态机不消费（`reject_reason` 恒记当前门名）：接受即丢弃等于造假，按业务失败 rc=2 点名。
    // `--reason` is declared but never consumed (reject_reason is always the gate name):
    // silently dropping it would be a lie, so refuse it by name with rc=2.
    if (parsed.values.has('--reason')) {
      say('workshop: --reason 未被状态机消费（reject_reason 恒记当前门名），请去掉该旗标');
      return 2;
    }
    const result = gates.advance(db, {
      id: valueOf(parsed, '--draft'),
      to,
      approver: valueOf(parsed, '--approver'),
      fail,
    });
    say(`stage=${result.stage}${result.rejectReason ? ` reject_reason=${result.rejectReason}` : ''}`);
    return 0;
  }
  if (sub === 'set-version') {
    say(setVersion(db));
    return 0;
  }
  if (sub === 'pin') {
    say(pin(db, { criterionId: valueOf(parsed, '--criterion'), toVersion: valueOf(parsed, '--to-version') }));
    return 0;
  }
  say(GATE_USAGE);
  return 1;
}

const WORKSHOP_USAGE = 'usage: s1a workshop <draft|gate|set-version|pin>';
const AUTO_DRAFT_DESCRIPTOR = { flags: ['--task', '--ticket', '--reason-code', '--reason-text', '--evidence'], required: ['--task', '--ticket', '--reason-code', '--reason-text', '--evidence'], positional: 0 };
const AUTO_DRAFT_USAGE = 'usage: s1a workshop auto-draft --task <id> --ticket <id> --reason-code <code> --reason-text <text> --evidence <file>';

/** RP26-K03：运行链建草唯一入口，必经 createDraftFromBlocked（限流与 R1/R2/R3 校验不可旁路）；ok→0 stdout 一行 JSON，拒→3 stderr 一行 JSON */
function autoDraftCmd(db, argv) {
  const parsed = parse(argv, AUTO_DRAFT_DESCRIPTOR);
  // 内层同口径：缺必填 rc=2，形态错 rc=1（与 runWorkshop 外层预检逐字一致）。
  // Inner path, same band as the outer pre-check: missing required → 2, shape error → 1.
  if (parsed.error) { say(AUTO_DRAFT_USAGE); say(`workshop: ${parsed.error}`); return require('./flags').missingRequired(parsed.error) ? 2 : 1; } // 必填档判定收拢到 flags 一处 / required-flag band from flags only
  let evidenceJson = '';
  try { evidenceJson = fs.readFileSync(valueOf(parsed, '--evidence'), 'utf8'); } catch { /* 读不到按空串交 createDraftFromBlocked 判 INVALID_ARG */ }
  const result = createDraftFromBlocked(db, { task_id: valueOf(parsed, '--task'), ticket_id: valueOf(parsed, '--ticket'), criterion_id: 'unassigned',
    reason_code: valueOf(parsed, '--reason-code'), reason_text: valueOf(parsed, '--reason-text'), evidence_json: evidenceJson, source: 'runtime-blocked' });
  if (result.ok) { say(JSON.stringify(result)); return 0; }
  process.stderr.write(`${JSON.stringify(result)}\n`);
  return 3;
}

/** 子命令分发 / dispatch */
function runWorkshop(argv) {
  // help 先于 openDb，且不吞 draft / gate 内层各自 usage；值位 help 交内层 parse 原口径拒。
  const verb = argv[0];
  if (verb === 'draft' && helpToken(argv.slice(1), DRAFT_DESCRIPTORS[argv[1]])) {
    say(argv[1] === 'add' ? ADD_USAGE : DRAFT_USAGE);
    return 0;
  }
  if (verb === 'gate' && helpToken(argv.slice(1), GATE_DESCRIPTORS[argv[1]])) {
    say(GATE_USAGE);
    return 0;
  }
  if ((verb === 'set-version' || verb === 'pin') && helpToken(argv, GATE_DESCRIPTORS[verb])) {
    say(GATE_USAGE);
    return 0;
  }
  if (verb === 'auto-draft' && helpToken(argv.slice(1), AUTO_DRAFT_DESCRIPTOR)) {
    say(AUTO_DRAFT_USAGE);
    return 0;
  }
  if (helpToken(argv, {})) {
    say(WORKSHOP_USAGE);
    return 0;
  }
  // 纯参数 / 版本守卫先于 openDb（与 draftCmd / gateCmd 内层口径逐字一致，不改动开库后业务判定）。
  if (verb === 'draft') {
    const sub = argv[1];
    const desc = DRAFT_DESCRIPTORS[sub];
    if (versionToken(argv.slice(1), desc)) return VERSION;
    if (!desc) { say(DRAFT_USAGE); return 1; }
    const pre = parse(argv.slice(2), desc);
    if (pre.help) { say(sub === 'add' ? ADD_USAGE : DRAFT_USAGE); return 0; }
    if (pre.error) {
      say(sub === 'add' ? ADD_USAGE : DRAFT_USAGE);
      if (sub === 'add' && require('./flags').missingRequired(pre.error)) { say(`workshop: ${pre.error}`); return 2; } // 同上：必填档判定收拢到 flags 一处 / same flags-only required band
      return 1;
    }
  } else if (verb === 'gate' || verb === 'set-version' || verb === 'pin') {
    const rest = verb === 'gate' ? argv.slice(1) : argv;
    const desc = GATE_DESCRIPTORS[rest[0]];
    if (versionToken(rest, desc)) return VERSION;
    if (!desc) { say(GATE_USAGE); return 1; }
    const pre = parse(rest.slice(1), desc);
    if (pre.help) { say(GATE_USAGE); return 0; }
    if (pre.error) { say(GATE_USAGE); return 1; }
  } else if (verb === 'auto-draft') {
    if (versionToken(argv.slice(1), AUTO_DRAFT_DESCRIPTOR)) return VERSION;
    const pre = parse(argv.slice(1), AUTO_DRAFT_DESCRIPTOR);
    if (pre.help) { say(AUTO_DRAFT_USAGE); return 0; }
    if (pre.error) {
      say(AUTO_DRAFT_USAGE);
      // 缺必填与 `draft add` 同档 rc=2（建草同族命令同一分档，R1 #5c 收拢）；未知 / 重复 / 位置参数等形态错仍守卫层 rc=1。
      // A missing required flag shares the `draft add` rc=2 band; shape errors stay guard-level rc=1.
      say(`workshop: ${pre.error}`);
      return require('./flags').missingRequired(pre.error) ? 2 : 1; // 必填档判定收拢到 flags 一处 / required-flag band from flags only
    }
  } else {
    if (versionToken(argv, {})) return VERSION;
    say(WORKSHOP_USAGE);
    return 1;
  }
  const db = openDb();
  try {
    const verb = argv[0];
    // 已知动词交内层带描述符预检：子命令内本地旗标（含草案 `--version`）不被外层盲扫吞掉。
    if (verb === 'draft') return draftCmd(db, argv.slice(1));
    if (verb === 'gate') return gateCmd(db, argv.slice(1));
    if (verb === 'auto-draft') return autoDraftCmd(db, argv.slice(1));
    // `set-version` / `pin` 也接受直连写法 / direct forms are accepted too
    if (verb === 'set-version' || verb === 'pin') return gateCmd(db, argv);
    // 未知动词位：help / version 对称识别，独立位先于身份守卫打印帮助或版本 rc=0；
    // 盲描述符只作用于未知动词位，不碰已知动词内层的本地旗标。
    if (helpToken(argv, {})) {
      say(WORKSHOP_USAGE);
      return 0;
    }
    if (versionToken(argv, {})) {
      return VERSION;
    }
  } catch (err) {
    say(`workshop: ${err.message}`);
    return 2;
  } finally {
    db.close();
  }
  say(WORKSHOP_USAGE);
  return 1;
}

module.exports = { runWorkshop };
