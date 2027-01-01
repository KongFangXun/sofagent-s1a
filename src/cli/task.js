'use strict';

/**
 * `s1a task` 子命令：`transition`（状态迁移）与 `ensure`（幂等建任务）。
 * `s1a task` subcommands: transition (status move) and ensure (idempotent create).
 * 两者都只经 task-writer 写出口：transition 走 `transition()`，ensure 走 `createTask()`，
 * 事件与行同事务。时间戳由写出口自己打：CLI 不接受 `--ts`，硬塞即报 TS_NOT_WRITABLE（rc=2），不落行。
 * Both go through the task-writer only: transition() and createTask() respectively, event and
 * row in one transaction. The stamp belongs to the writer: the CLI does not accept `--ts`;
 * passing it fails with TS_NOT_WRITABLE and writes nothing.
 */

const { createHash } = require('node:crypto');
const { transition, createTask } = require('../task-writer');
const { parse, helpToken, versionToken, VERSION } = require('./flags');

function say(text) {
  process.stdout.write(`${text}\n`);
}

const TRANSITION_DESC = { flags: ['--ts'], bool: ['--ts'], positional: 2 };
const TRANSITION_USAGE = 'usage: s1a task transition <id> <to_status>';

/** ensure 的旗标面：四必填 + 五可选；`--ts` / `--id` 只登记不收，用于显式拒 rc=2 / the ensure flag surface */
const ENSURE_DESC = {
  flags: ['--tenant', '--owner', '--idempotency-key', '--domain', '--acceptance-when', '--payload-digest',
    '--trigger-id', '--status', '--actor', '--json', '--ts', '--id'],
  bool: ['--json', '--ts', '--id'],
  required: ['--tenant', '--owner', '--idempotency-key', '--domain'],
  positional: 0,
};

const ENSURE_USAGE = [
  'usage: s1a task ensure --tenant <id> --owner <id> --idempotency-key <key> --domain <id>',
  '                 [--acceptance-when <text>] [--payload-digest <sha256:hex>] [--trigger-id <id>]',
  '                 [--status pending] [--actor <ref>] [--json]',
  '--payload-digest 缺省为 sha256(tenant|owner|key)；显式给出须为 sha256: + 64 位 hex / must be sha256: plus 64 hex',
  '幂等：同 (tenant, owner, idempotency_key) 已存在 → 返回原 id，inserted=false，不写事件',
  '      不存在 → 经 task-writer.createTask 建行（事件先于行，同事务），inserted=true',
  '退出码：0 成功（含幂等命中）· 1 用法错/缺必填（含 --payload-digest 非 sha256:<64 hex>）· 2 写入失败（CHECK 违例等）',
  '输出：--json 单行 {"id":"<ulid>","inserted":bool}；非 json 一行 "<id> created" 或 "<id> exists"',
  '不接受 --ts / --id（写出口自管，塞即 rc=2 TS_NOT_WRITABLE 同 transition 口径）',
].join('\n');

/** `--payload-digest` 缺省：sha256(tenant|owner|key)，CLI 层算，不调外部 / default digest from the idempotency triple */
function defaultDigest(tenant, owner, key) {
  return `sha256:${createHash('sha256').update(`${tenant}|${owner}|${key}`).digest('hex')}`;
}

/** `--ts` / `--id` 既有显式拒重优先于通用用法错：rc=2，不落行 / refuse caller-supplied ts/id before usage errors */
function refuseWritable(parsed, label) {
  if (parsed.values.has('--ts')) {
    say(`task ${label} failed: ts 不可由调用方指定（TS_NOT_WRITABLE），不要用 --ts`);
    return true;
  }
  if (parsed.values.has('--id')) {
    say(`task ${label} failed: id 不可由调用方指定（ID_NOT_WRITABLE），不要用 --id`);
    return true;
  }
  return false;
}

/** transition <id> <to_status>（不接受 --ts）/ transition a task; caller-supplied ts is refused */
function runTransition(argv) {
  if (helpToken(argv, TRANSITION_DESC)) {
    say(TRANSITION_USAGE);
    return 0;
  }
  // 版本令牌与 help 同口径值位感知：独立位打印版本 rc=0；值位不当 version，交守卫拒 rc=1。
  if (versionToken(argv, TRANSITION_DESC)) {
    return VERSION;
  }
  const [, id, toStatus] = argv;
  if (!id || !toStatus) {
    say(TRANSITION_USAGE);
    return 1;
  }
  const parsed = parse(argv.slice(1), TRANSITION_DESC);
  if (parsed.help) {
    say(TRANSITION_USAGE);
    return 0;
  }
  if (refuseWritable(parsed, 'transition')) return 2;
  if (parsed.error) {
    say(TRANSITION_USAGE);
    return 1;
  }
  const [taskId, status] = parsed.positionals;
  try {
    const result = transition(taskId, status);
    say(`${result.id} ${result.from} → ${result.to} @ ${result.ts}`);
    return 0;
  } catch (err) {
    say(`task transition failed: ${err.message}`);
    return 2;
  }
}

/** `--payload-digest` 形状：`sha256:` + 64 位 hex；缺省值本就合规 / digest shape: sha256: plus 64 hex; the default already fits */
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** 把解析结果拼成 createTask 入参；digest 形状不合抛 USAGE（rc=1 不落行）/ assemble input; a bad digest throws USAGE */
function ensureInput(parsed) {
  const get = (name) => parsed.values.get(name)?.value;
  const [tenantId, owner, idempotencyKey] = ['--tenant', '--owner', '--idempotency-key'].map(get);
  const payloadDigest = get('--payload-digest') || defaultDigest(tenantId, owner, idempotencyKey);
  if (!DIGEST_RE.test(payloadDigest)) {
    throw Object.assign(new Error('--payload-digest 须为 sha256:<64 hex>'), { code: 'USAGE' });
  }
  return {
    tenantId, owner, idempotencyKey, domain: get('--domain'),
    acceptanceWhen: get('--acceptance-when') || 'manual',
    payloadDigest,
    triggerId: get('--trigger-id') || 'manual', status: get('--status') || 'pending',
    actor: get('--actor') || 'process:system',
  };
}

/** ensure：缺即建、在即返同一 id（幂等）/ create-if-missing, return the same id when present */
function runEnsure(argv) {
  if (helpToken(argv, ENSURE_DESC)) {
    say(ENSURE_USAGE);
    return 0;
  }
  if (versionToken(argv, ENSURE_DESC)) {
    return VERSION;
  }
  const parsed = parse(argv.slice(1), ENSURE_DESC);
  if (parsed.help) {
    say(ENSURE_USAGE);
    return 0;
  }
  // 显式拒优先于通用用法错：`--ts` / `--id` 先于缺必填判，rc=2 不落行。
  if (refuseWritable(parsed, 'ensure')) return 2;
  if (parsed.error) {
    say(parsed.error);
    say(ENSURE_USAGE);
    return 1;
  }
  try {
    const result = createTask(ensureInput(parsed));
    const asJson = parsed.values.has('--json');
    say(asJson ? JSON.stringify({ id: result.id, inserted: result.inserted })
      : `${result.id} ${result.inserted ? 'created' : 'exists'}`);
    return 0;
  } catch (err) {
    // 用法错（digest 形状不合）rc=1 与缺必填同口径；写入失败（CHECK 违例等）rc=2。两者都不落行。
    // A usage error (bad digest shape) exits 1 like a missing flag; a write failure exits 2. Neither lands a row.
    say(`task ensure failed: ${err.message}`);
    return err.code === 'USAGE' ? 1 : 2;
  }
}

/** 只做分发：按子动词转给 transition / ensure，其余打 usage rc=1 / dispatch only */
function runTask(argv) {
  const [sub] = argv;
  if (sub === 'transition') return runTransition(argv);
  if (sub === 'ensure') return runEnsure(argv);
  // 子动词缺席时的 help / version 与既有口径一致：独立位 rc=0 / --help and --version at the top level exit 0
  const TOP_DESC = { flags: [...TRANSITION_DESC.flags, ...ENSURE_DESC.flags], bool: [...TRANSITION_DESC.bool, ...ENSURE_DESC.bool] };
  if (helpToken(argv, TOP_DESC)) {
    say(TRANSITION_USAGE);
    say(ENSURE_USAGE);
    return 0;
  }
  if (versionToken(argv, TOP_DESC)) return VERSION;
  say(TRANSITION_USAGE);
  say(ENSURE_USAGE);
  return 1;
}

module.exports = { runTask };
