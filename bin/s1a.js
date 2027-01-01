#!/usr/bin/env node
'use strict';

/**
 * s1a CLI 壳：16 个子命令 + `--version` / `-v`（migrate / seed / doctor / trigger / task / gate /
 * sanitize / workshop / instance / bench / export·import / replay / audit / test / memory-rank；
 * `export` 与 `import` 共用 `runExport`），`s1a --help` 列全。
 * s1a CLI shell: 16 subcommands plus `--version` / `-v`; `s1a --help` lists them all.
 * 输出一律走 fs.writeSync，配合 process.exit 保证管道下不被截断。
 * All output goes through fs.writeSync so process.exit never truncates a pipe.
 */

const fs = require('node:fs');
const pkg = require('../package.json');
const { migrate } = require('../src/migrate');
const { doctor } = require('../src/doctor');
const { runTrigger } = require('../src/cli/trigger');
const { runTask } = require('../src/cli/task');
const { runAudit } = require('../src/cli/audit');
const { runGate } = require('../src/cli/gate');
const { runSanitize } = require('../src/cli/sanitize');
const { runWorkshop } = require('../src/cli/workshop');
const { runInstance } = require('../src/cli/instance');
const { runExport } = require('../src/cli/export');
const { runReplay } = require('../src/cli/replay');
const { runBench } = require('../src/cli/bench');
const { runSeed } = require('../src/cli/seed');
const { runTest } = require('../src/cli/test');
const { runMemoryRank } = require('../src/memory-rank');
const { parse, helpToken, versionToken, VERSION } = require('../src/cli/flags');

function usage() {
  fs.writeSync(1, [
    's1a — 任务账本与门控骨架 / task ledger and gate skeleton',
    '',
    'usage:',
    '  s1a migrate                            建库/升级到最新版，幂等 / migrate, idempotent',
    '  s1a seed                               临时库灌 fixture，打出库路径 / seed a temp db',
    '  s1a doctor                             自检十一表与约束 / self-check',
    '  s1a trigger list                       列出触发器 / list triggers',
    '  s1a trigger tick --at <ISO>            按时刻（UTC）求值并建任务 / fire due triggers (UTC)',
    '  s1a trigger scan                       扫文件监听目录 / scan watched dirs',
    '  s1a task transition <id> <to>          迁移任务状态 / transition a task',
    '  s1a task ensure --tenant --owner --idempotency-key --domain   幂等建任务 / create if missing',
    '  s1a gate probe                         探判定件与 dist / probe provider and dist',
    '  s1a gate run --task <id> --input <t>   跑一次门控 / run the gate once',
    '  s1a sanitize                           stdin 脱敏，输出 JSON / sanitise stdin',
    '  s1a sanitize --reverse <map_id>        反查本机映射 / reverse a local map',
    '  s1a workshop draft add|list            草案产物 / draft artefacts',
    '  s1a workshop gate advance              发布门位一步 / advance one gate stage',
    '  s1a workshop set-version               判据集版本 hash / criteria set version',
    '  s1a workshop pin --criterion --to-version   指针翻转 / flip the pointer',
    '  s1a instance add|heartbeat|list|pick   实例与粘性 / instances and stickiness',
    '  s1a export --tenant <id> --to <dir>    导出结构与判定 / export a bundle',
    '  s1a import --from <dir>                导入并校验 sha256 / restore a bundle',
    '  s1a replay --judgment <id> | --all     复算判定 / replay decisions',
    '  s1a memory-rank --bot <id> --tenant <id> --skills-path <file> --task-key "<A> · <T> · <S>" --tau <f>  语义路精排 / semantic ranking',
    '  s1a doctor --release                   发布读数四项 / release readings',
    '  s1a bench --provider a --provider b    两档横评并落读数 / bench two tiers',
    '  s1a audit probe                        探测 SEAL / probe SEAL',
    '  s1a test --group A|B|C|D|all           行为尺：跑 `src/selftest/` 行为锁 / behaviour locks',
    '  s1a --version                          版本号 / print version',
    '',
  ].join('\n'));
}

function printVersion() {
  fs.writeSync(1, `${pkg.version}\n`);
}

function main(argv) {
  const [cmd] = argv;
  // 顶层裸版本令牌：`s1a -v` / `s1a --version` 打印版本 rc=0。子命令内的版本令牌由各分发器
  // 按值位感知预检（flags.versionToken）：落在带值旗标值位的版本不当 version，交守卫 rc=1。
  if (cmd === '--version' || cmd === '-v') {
    printVersion();
    return 0;
  }
  if (cmd === 'migrate') {
    const desc = { flags: [], positional: 0 };
    if (versionToken(argv.slice(1), desc)) { printVersion(); return 0; }
    const parsed = parse(argv.slice(1), desc);
    if (parsed.help) { usage(); return 0; }
    if (parsed.error) { usage(); return 1; }
    try {
      migrate();
      return 0;
    } catch (err) {
      fs.writeSync(1, `s1a migrate: ${err.message}\n`);
      return 2;
    }
  }
  if (cmd === 'seed') {
    const desc = { flags: [], positional: 0 };
    if (versionToken(argv.slice(1), desc)) { printVersion(); return 0; }
    const parsed = parse(argv.slice(1), desc);
    if (parsed.help) { usage(); return 0; }
    if (parsed.error) { usage(); return 1; }
    return runSeed();
  }
  if (cmd === 'doctor') {
    const desc = { flags: ['--release'], bool: ['--release'], positional: 0 };
    if (versionToken(argv.slice(1), desc)) { printVersion(); return 0; }
    const parsed = parse(argv.slice(1), desc);
    if (parsed.help || parsed.error) { usage(); return parsed.help ? 0 : 1; }
    return doctor({ release: parsed.values.has('--release') });
  }
  let code;
  if (cmd === 'trigger') code = runTrigger(argv.slice(1));
  else if (cmd === 'task') code = runTask(argv.slice(1));
  else if (cmd === 'audit') code = runAudit(argv.slice(1));
  else if (cmd === 'gate') code = runGate(argv.slice(1));
  else if (cmd === 'sanitize') code = runSanitize(argv.slice(1));
  else if (cmd === 'workshop') code = runWorkshop(argv.slice(1));
  else if (cmd === 'instance') code = runInstance(argv.slice(1));
  else if (cmd === 'bench') code = runBench(argv.slice(1));
  else if (cmd === 'export' || cmd === 'import') code = runExport(argv);
  else if (cmd === 'replay') code = runReplay(argv.slice(1));
  else if (cmd === 'test') code = runTest(argv.slice(1));
  else if (cmd === 'memory-rank') code = runMemoryRank(argv.slice(1));
  else code = null;
  // 分发器命中版本哨兵：打印版本 rc=0，先于未知命令 / 位置位守卫。
  if (code === VERSION) {
    printVersion();
    return 0;
  }
  // 未知命令位：help / version 令牌对称识别，独立位先于身份守卫打印 usage 或版本 rc=0。
  if (code === null && helpToken(argv)) {
    usage();
    return 0;
  }
  if (code === null && versionToken(argv, {})) {
    printVersion();
    return 0;
  }
  // 帮助不是错误：问「怎么用」显式 rc=0，与 `--version` 同口径；空参 / 未知命令才是 rc=1。
  // Asking how to use the tool is not an error: --help exits 0 like --version,
  // while no argument and an unknown command still exit 1.
  if (cmd === '--help' || cmd === '-h') {
    usage();
    return 0;
  }
  // 正常分发不再追加全量手册：用法错由各分发器自打印 usage；仅未知命令回全量 usage rc=1。
  if (code === null) {
    usage();
    return 1;
  }
  return code;
}

process.exit(main(process.argv.slice(2)));
