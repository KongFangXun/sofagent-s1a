'use strict';

/**
 * `s1a export` / `s1a import`：一个目录带走结构与判定，空机导入后可复算。
 * `s1a export` writes a directory; `s1a import` restores it into a fresh database.
 */

const { openDb } = require('../migrate');
const bundle = require('../export/bundle');
const restore = require('../export/restore');
const { parse, valueOf, versionToken, VERSION } = require('./flags');

const EXPORT_USAGE = 'usage: s1a export --tenant <id> --to <dir>';
const IMPORT_USAGE = 'usage: s1a import --from <dir>';

function say(text) {
  process.stdout.write(`${text}\n`);
}

/** export --tenant <id> --to <dir> */
function exportCmd(db, argv) {
  const desc = { flags: ['--tenant', '--to'], required: ['--to'], positional: 0 };
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--tenant --version`）不当 version，按缺值拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  const parsed = parse(argv, desc);
  if (parsed.help) {
    say(EXPORT_USAGE);
    return 0;
  }
  if (parsed.error) {
    say(EXPORT_USAGE);
    return 1;
  }
  const to = valueOf(parsed, '--to');
  const tenant = valueOf(parsed, '--tenant');
  if (tenant === undefined) {
    // 全量导出是合法行为，但不能悄悄发生：警示走 stderr，不混进 stdout 的机器可读行。
    // A whole-ledger export is legitimate but never silent; the warning goes to stderr.
    process.stderr.write('export: 未指定 --tenant，导出全库\n');
  }
  const manifest = bundle.run({
    db, env: process.env, outDir: to, tenant: tenant === undefined ? null : tenant,
  });
  say(`export: files=${manifest.files.length} schema_version=${manifest.schema_version}`);
  return 0;
}

/**
 * import --from <dir>：新行插入、同主键全列一致跳过、不一致报冲突（rc=2，一行不落）。
 * New rows land, identical same-key rows are skipped, and a differing same-key row is a
 * conflict: rc=2 with nothing written.
 */
function importCmd(db, argv) {
  const desc = { flags: ['--from'], required: ['--from'], positional: 0 };
  // 版本令牌值位感知：独立位打印版本 rc=0；值位（`--from -v`）不当 version，按缺值拒 rc=1。
  if (versionToken(argv, desc)) {
    return VERSION;
  }
  const parsed = parse(argv, desc);
  if (parsed.help) {
    say(IMPORT_USAGE);
    return 0;
  }
  if (parsed.error) {
    say(IMPORT_USAGE);
    return 1;
  }
  const from = valueOf(parsed, '--from');
  const { applied, skipped, conflicts } = restore.run({ db, from });
  const parts = Object.keys(applied).map((table) => `${table}=${applied[table]}`);
  say(`import: ${parts.join(' ')} skipped=${skipped} conflicts=${conflicts.length}`);
  // 末行逐条列冲突：表名 · 主键 · 差异列，读者不必再翻库。
  // One line per conflict: table, primary key and the columns that differ.
  for (const conflict of conflicts) {
    const tail = conflict.missing ? ' missing' : '';
    say(`detail.conflicts: ${conflict.table}(${conflict.key}) ${conflict.columns.join(',')}${tail}`);
  }
  return conflicts.length > 0 ? 2 : 0;
}

/**
 * 子命令分发 / dispatch。按调用方显式给出的动词（`argv[0]`）判，不按 flag 猜：
 * `import --from X --to Y` 的动词是 import，带 `--to` 不改其语义。
 * Dispatch on the explicit verb in `argv[0]`, never on flags.
 */
function runExport(argv) {
  const sub = argv[0];
  // help / version / 参数形态守卫均先于 openDb：全新 S1A_HOME 下不建目录与空库。
  if (sub === 'export' || sub === 'import') {
    const rest = argv.slice(1);
    const desc = sub === 'export'
      ? { flags: ['--tenant', '--to'], required: ['--to'], positional: 0 }
      : { flags: ['--from'], required: ['--from'], positional: 0 };
    const usage = sub === 'export' ? EXPORT_USAGE : IMPORT_USAGE;
    if (versionToken(rest, desc)) return VERSION;
    const pre = parse(rest, desc);
    if (pre.help) { say(usage); return 0; }
    if (pre.error) { say(usage); return 1; }
  }
  const db = openDb();
  try {
    if (sub === 'export') return exportCmd(db, argv.slice(1));
    if (sub === 'import') return importCmd(db, argv.slice(1));
  } catch (err) {
    say(`${sub}: ${err.message}`);
    return 2;
  } finally {
    db.close();
  }
  say('usage: s1a export --tenant <id> --to <dir> | s1a import --from <dir>');
  return 1;
}

module.exports = { runExport };
