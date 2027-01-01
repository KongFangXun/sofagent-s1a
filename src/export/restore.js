'use strict';

/**
 * 导入：先校 `schema_version` 与全量 sha256，再逐行分流——新主键插入、同主键**全列一致**跳过、
 * 同主键内容不同报冲突，**包内缺目标表的一列同样报冲突**（新旧主键一视同仁，空机也不放过）。
 * 任一校验不过 ⇒ 抛错，一个字节都不落库；有冲突 ⇒ 一行不落、rc=2。
 * Restore validates the schema version and every hash first, then sorts rows three ways:
 * a new key is inserted, an identical row is skipped, and a same-key row with different
 * content is a conflict — and a row missing a column of the target table is a conflict too,
 * whoever its key. Any failed check throws before a single row lands; conflicts land
 * nothing and exit 2.
 * 版本只比对不迁移 / versions are compared, never migrated.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { TABLES } = require('./bundle');
const { verifyManifest, keyState, allowUnsigned } = require('./signature');

/** 十六进制 sha256 / lowercase hex sha256 */
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 读 manifest / read the manifest */
function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) throw new Error(`manifest not found: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}


/** 导入将读入的包内文件全集（manifest 自身除外）/ the full set of files restore reads */
const EXPECTED_FILES = [...TABLES.map((spec) => spec.file), 'criteria.json'];
const EXPECTED_SET = new Set(EXPECTED_FILES);

/**
 * 边界核验并解析包内文件：路径必须是纯文件名（禁 `/`、`..` 段、绝对路径），
 * `lstat` 判非软链、非目录，realpath 后仍落在包根内。越界即 throw，fail-closed，
 * 不跟随软链读出包外。
 * Boundary check and resolve an in-bundle file: plain filename only, no symlink, no dir,
 * realpath inside the bundle root. Out-of-bounds throws; never follows a link outside.
 */
function resolveSafe(root, entryPath) {
  if (typeof entryPath !== 'string' || entryPath === '') {
    throw new Error('manifest mismatch: 空路径');
  }
  const parts = entryPath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`manifest mismatch: ${entryPath}`);
  }
  const abs = path.join(root, entryPath);
  let stat;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    throw new Error(`manifest mismatch: ${entryPath}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`manifest mismatch: ${entryPath}（软链）`);
  if (!stat.isFile()) throw new Error(`manifest mismatch: ${entryPath}`);
  const real = fs.realpathSync(abs);
  if (real !== path.join(root, entryPath)) throw new Error(`manifest mismatch: ${entryPath}`);
  return real;
}

/**
 * 版本、全集双向对账与逐件 hash 全过：缺件、多件、软链、`..` 穿越、哈希不符均拒。
 * Verify version, full-set reconciliation and every hash: missing/extra files, symlinks,
 * `..` traversal and hash mismatches are all refused before a single row lands.
 */
function verify(dir, manifest, db) {
  const version = db.pragma('user_version', { simple: true });
  if (Number(manifest.schema_version) !== Number(version)) {
    throw new Error(`schema mismatch: ${manifest.schema_version} != ${version}`);
  }
  const root = fs.realpathSync(dir);
  const registered = new Map();
  for (const entry of manifest.files) {
    if (registered.has(entry.path)) throw new Error(`manifest mismatch: 重复条目 ${entry.path}`);
    if (!EXPECTED_SET.has(entry.path)) throw new Error(`manifest mismatch: 未登记件 ${entry.path}`);
    registered.set(entry.path, entry);
  }
  // 正向：每个将读入的件都须登记、是普通文件且哈希一致；缺件即拒。
  for (const name of EXPECTED_FILES) {
    const entry = registered.get(name);
    if (!entry) throw new Error(`manifest mismatch: 缺件 ${name}`);
    const file = resolveSafe(root, entry.path);
    if (sha256(fs.readFileSync(file)) !== entry.sha256) {
      throw new Error(`manifest mismatch: ${name}`);
    }
  }
  // 反向：盘上不得有未登记数据文件（多件即拒）。manifest.sig 是签名件，与 manifest.json 同列豁免。
  for (const entry of fs.readdirSync(dir)) {
    if (entry === 'manifest.json' || entry === 'manifest.sig') continue;
    if (!registered.has(entry)) throw new Error(`manifest mismatch: 未登记件 ${entry}`);
  }
}

/**
 * 签名验签三分口径：(a) 已设非空 ⇒ 严格验签；(b) 空/纯空白 ⇒ 配置损坏，不回落；
 * (c) 未设 ⇒ 默认拒未签名包，仅字符串字面 `S1A_EXPORT_ALLOW_UNSIGNED='1'` 回到包内自洽校验（0/其他值/非字符串未开启）。
 * Verify modes: strict when configured; blank = config corruption; absent refuses unsigned
 * bundles unless the string-literal `S1A_EXPORT_ALLOW_UNSIGNED='1'` waiver is on.
 */
function verifySignature(dir, env) {
  const cfg = env || process.env;
  const state = keyState(cfg, 'S1A_EXPORT_VERIFY_KEY');
  if (state.mode === 'blank') {
    throw new Error('import 配置损坏：S1A_EXPORT_VERIFY_KEY 为空/纯空白（须配置有效 SPKI PEM，或整体移除该变量）');
  }
  if (state.mode === 'configured') {
    const sigFile = path.join(dir, 'manifest.sig');
    if (!fs.existsSync(sigFile)) throw new Error('manifest signature missing: manifest.sig');
    let sig;
    try {
      sig = JSON.parse(fs.readFileSync(sigFile, 'utf8'));
    } catch {
      throw new Error('manifest signature invalid: manifest.sig');
    }
    verifyManifest(fs.readFileSync(path.join(dir, 'manifest.json')), sig, state.key);
    return;
  }
  // 未配验签钥即无信任锚：包内签名也无法核验，默认拒入；豁免显式开启才放行。
  if (!allowUnsigned(cfg)) {
    throw new Error('import 拒绝：未配置 S1A_EXPORT_VERIFY_KEY，包内签名无法核验（缺验签钥）；如需导入未签名包，显式设置 S1A_EXPORT_ALLOW_UNSIGNED=1');
  }
}

/**
 * 读一个导出件为行数组。缺件 / 越界即 throw：此前返 `[]`，bundle 被抽走一个 jsonl（manifest 也被改掉登记）
 * 后 restore 静默成功、该表数据全失——「空表」与「丢件」在输出上必须可分。
 * 读入后复算哈希与 manifest 比对：verify 与取数之间存在 TOCTOU 窗口，硬链包外篡改件不被
 * lstat 识别，取数这一步必须再核一次哈希，不能只信 verify 时读过的那份。
 * Read one artefact into rows. A missing file throws: it used to read as `[]`, so a
 * bundle with one jsonl removed restored "successfully" with that table empty. The hash is
 * recomputed after reading: hardlink swaps between verify and read are invisible to lstat,
 * so the take-up step must recheck against the manifest rather than trust verify's snapshot.
 */
function rowsOfFile(dir, name, entry) {
  const root = fs.realpathSync(dir);
  const file = resolveSafe(root, name);
  const buffer = fs.readFileSync(file);
  if (entry && sha256(buffer) !== entry.sha256) {
    throw new Error(`manifest mismatch: ${name}`);
  }
  const text = buffer.toString('utf8').trim();
  if (text === '') return [];
  if (name.endsWith('.json')) return JSON.parse(text);
  return text.split('\n').map((line) => JSON.parse(line));
}

/** 主键的展示串 / human-readable primary key */
function keyText(spec, row) {
  return spec.key.map((column) => `${column}=${row[column]}`).join(';');
}

/**
 * 目标库的表结构列：比对基准取库里的全列，不是包内行键。
 * 包内少一列（删键而非改值）时，若按行键比对，丢掉的那列根本不在比较范围里，
 * 一行被截断的包也会被当成「全列一致」跳过。
 * Columns come from the target schema, never from the bundle's own row keys: a package
 * with a deleted key would otherwise compare only the surviving keys and pass as identical.
 */
function tableColumns(db, spec) {
  return db.prepare(`PRAGMA table_info(${spec.name})`).all()
    // INTEGER PRIMARY KEY 是 rowid 别名（库自增），取包值时无从比对，跳过；
    // 六表目前没有这类列，留这条口径免得将来加表时把它误报成冲突。
    // An INTEGER PRIMARY KEY is a rowid alias filled by the db; the six tables have none.
    .filter((column) => !(column.pk === 1 && String(column.type).toUpperCase() === 'INTEGER'))
    .map((column) => column.name);
}

/** 值相等（NULL 与缺列同视，其余按串比）/ equal values, NULL and absent treated alike */
function sameValue(left, right) {
  const leftNull = left === null || left === undefined;
  const rightNull = right === null || right === undefined;
  if (leftNull || rightNull) return leftNull && rightNull;
  return String(left) === String(right);
}

/** 差异列：同主键已存在行与包内行逐列比 / columns that differ from the existing row */
function diffColumns(existing, row, columns) {
  return columns.filter((column) => !sameValue(existing[column], row[column]));
}

/** 读同主键的已存在行（全列；没有则 undefined）/ the existing same-key row, all columns */
function existingRow(db, spec, row) {
  return db.prepare(
    `SELECT * FROM ${spec.name} WHERE ${spec.key.map((key) => `${key} = ?`).join(' AND ')}`,
  ).get(...spec.key.map((key) => row[key]));
}

/**
 * 逐行分流：新主键待插、同主键全列一致跳过、同主键不一致记冲突。
 * 不能靠 `INSERT OR IGNORE`：v8 的 `trg_judgments_no_overwrite` 在冲突消解**之前**触发，
 * 已存在的 judgments 行会让整条导入 ABORT（rc=2）；只比主键又会把被篡改 / 跨机分叉的行
 * 静默当成「已导入」。所以先全列比对。
 * Split rows three ways. `INSERT OR IGNORE` is not usable (v8's `trg_judgments_no_overwrite`
 * fires before conflict resolution), and a key-only check would silently swallow a tampered
 * or forked row — hence the full-column comparison.
 */
function planRows(db, spec, rows) {
  const columns = tableColumns(db, spec);
  const known = new Set(columns);
  const insert = [];
  let skipped = 0;
  const conflicts = [];
  for (const row of rows) {
    // 包内多出的列：库里没有这一列，插不进也谈不上一致 ⇒ 直接报未知列。
    // A key the table does not have cannot be inserted and is not an identity: unknown column.
    const unknown = Object.keys(row).filter((column) => !known.has(column));
    if (unknown.length > 0) {
      conflicts.push({ table: spec.name, key: keyText(spec, row), columns: unknown });
      continue;
    }
    const missingKey = spec.key.filter((key) => !Object.prototype.hasOwnProperty.call(row, key));
    if (missingKey.length > 0) {
      conflicts.push({ table: spec.name, key: keyText(spec, row), columns: missingKey });
      continue;
    }
    // 缺列判定在落库之前，且与「已有行」分支共用同一份目标表列集：
    // 空机上没有已存在行可比，漏掉的列会静默落 NULL（可空列）或撞裸 NOT NULL 报错，
    // 一条缺列的包因此被当成「导入成功」——这正是导入必须响亮失败的那种包。
    // The missing-column check runs before anything can land and shares the target schema's
    // column list with the existing-row branch: on an empty machine there is no row to diff
    // against, so a dropped column would otherwise land as NULL or blow up as a bare
    // `NOT NULL constraint failed` — a truncated package must be a reported conflict.
    const missing = columns.filter(
      (column) => !Object.prototype.hasOwnProperty.call(row, column),
    );
    if (missing.length > 0) {
      conflicts.push({
        table: spec.name, key: keyText(spec, row), columns: missing, missing: true,
      });
      continue;
    }
    const existing = existingRow(db, spec, row);
    if (!existing) {
      insert.push(row);
      continue;
    }
    // 走到这里行已是全列（缺列在上面已判冲突），逐列比即可；丢列不再借 NULL 混过比对。
    // Reaching here the row is complete, so a straight column-by-column diff suffices.
    const differing = diffColumns(existing, row, columns);
    if (differing.length === 0) {
      skipped += 1;
      continue;
    }
    conflicts.push({ table: spec.name, key: keyText(spec, row), columns: differing });
  }
  return { insert, skipped, conflicts };
}

/** 批量插入（列取自首行），返回新增行数 / insert rows, columns taken from the first row */
function insertAll(db, spec, rows) {
  if (rows.length === 0) return 0;
  const columns = Object.keys(rows[0]);
  const insert = db.prepare(
    `INSERT INTO ${spec.name} (${columns.join(', ')})
     VALUES (${columns.map(() => '?').join(', ')})`,
  );
  // 事务由调用方统一开：嵌套 transaction 在 better-sqlite3 里会抛错。
  // The caller owns the transaction; nesting one here would throw.
  for (const row of rows) insert.run(columns.map((column) => row[column]));
  return rows.length;
}

/**
 * 导入主流程：返回 `{ applied, skipped, conflicts }`。
 * 有冲突即一行不落（fail-closed）：半截导入比拒绝更难查。
 * Restore entry point. Any conflict lands nothing — a half import is harder to audit than a refusal.
 */
function run(options) {
  const { db, from, env } = options;
  const manifest = readManifest(from);
  verify(from, manifest, db);
  verifySignature(from, env || process.env);
  const entries = new Map(manifest.files.map((file) => [file.path, file]));
  const planned = {};
  const conflicts = [];
  let skipped = 0;
  for (const spec of TABLES) {
    const plan = planRows(db, spec, rowsOfFile(from, spec.file, entries.get(spec.file)));
    planned[spec.name] = plan.insert;
    skipped += plan.skipped;
    conflicts.push(...plan.conflicts);
  }
  const applied = {};
  for (const spec of TABLES) applied[spec.name] = 0;
  if (conflicts.length === 0) {
    db.transaction(() => {
      for (const spec of TABLES) applied[spec.name] = insertAll(db, spec, planned[spec.name]);
    })();
  }
  return { applied, skipped, conflicts };
}

module.exports = { run, readManifest, verify };