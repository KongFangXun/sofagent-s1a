'use strict';

/**
 * CLI 旗标解析共享件：统一未知旗标 / 重复 / 缺值 / 空串 / 位置参数 / 帮助校验面。
 * 每个子命令用描述符声明：允许的旗标、布尔旗标（不带值）、可重复例外、位置参数个数。
 * Shared flag parsing: one guard surface for unknown flags, repeats, missing or empty
 * values, positional arguments, and help. Each subcommand declares a descriptor:
 * allowed flags, boolean (value-less) flags, repeat exceptions, and positional count.
 */

/** 全局已知短旗标 / globally known short flags */
const KNOWN_SHORT = ['-h', '-v'];

const HELP_TOKENS = new Set(['-h', '--help']);

/** 全局已知版本令牌 / globally known version tokens */
const VERSION_TOKENS = new Set(['-v', '--version']);

function looksFlag(token) {
  return typeof token === 'string' && token.startsWith('-') && token !== '-';
}

function flagName(token) {
  if (!token.startsWith('--')) return token;
  const eq = token.indexOf('=');
  return eq >= 0 ? token.slice(0, eq) : token;
}

/**
 * 解析描述符约定的 argv。
 * 描述符：`{ flags: string[], bool?: string[], repeat?: string[], required?: string[], positional?: number }`。
 * 返回 `{ help, values, positionals, error }`：
 * - `values`：旗标名 → `{ count, value, equal }`；
 * - `positionals`：非旗标令牌；
 * - `error`：首个违例的人话说明，合法为 null。
 *
 * 统一口径：
 * - 未知旗标（含单短横线 `-x`，`-h`/`-v`/`--help` 除外）→ error；
 * - 重复声明旗标（未登记 repeat 例外）→ error；
 * - 值旗标缺值 / 空串 / 空格形态下一个又是旗标 → error；
 * - `required` 中登记的必填旗标缺席 → error；
 * - 位置参数个数与 `positional` 不符 → error；
 * - `-h` / `--help` 置 `help=true`，由调用方打印子命令帮助并 rc=0。
 */
function parse(argv, desc = {}) {
  const flags = desc.flags || [];
  const bools = new Set(desc.bool || []);
  const repeats = new Set(desc.repeat || []);
  const required = new Set(desc.required || []);
  const expectedPos = desc.positional || 0;
  const allowed = new Set([...flags, ...KNOWN_SHORT]);

  const values = new Map();
  const positionals = [];
  let help = false;
  let error = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!looksFlag(token)) {
      positionals.push(token);
      continue;
    }
    if (HELP_TOKENS.has(token)) {
      help = true;
      continue;
    }
    const name = flagName(token);
    if (!allowed.has(name)) {
      error = `未知旗标 ${token}`;
      break;
    }
    const equal = token.includes('=');
    let value;
    if (bools.has(name)) {
      // 布尔旗标不带值：`--release=x` 等号赋值一律 usage rc=1，不静默按 true 处理。
      if (equal) {
        error = `布尔旗标 ${name} 不带值`;
        break;
      }
      value = undefined;
    } else if (equal) {
      value = token.slice(name.length + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || looksFlag(next)) {
        value = undefined;
        // 帮助令牌落在值位（`--task --help`）：按缺值消费，不再当 help 触发 rc=0。
        if (next !== undefined && HELP_TOKENS.has(next)) i += 1;
      } else {
        value = next;
        i += 1;
      }
    }
    const entry = values.get(name) || { count: 0, value: undefined, equal: false };
    entry.count += 1;
    if (value !== undefined) {
      entry.value = value;
      entry.equal = equal;
    }
    values.set(name, entry);
  }

  if (!error) {
    for (const [name, entry] of values) {
      if (entry.count > 1 && !repeats.has(name)) {
        error = `重复旗标 ${name}`;
        break;
      }
    }
  }
  if (!error) {
    for (const name of flags) {
      if (bools.has(name)) continue;
      const entry = values.get(name);
      if (entry && (entry.value === undefined || entry.value === '')) {
        error = `旗标 ${name} 缺值`;
        break;
      }
    }
  }
  if (!error) {
    for (const name of required) {
      const entry = values.get(name);
      if (!entry || entry.value === undefined) {
        error = `旗标 ${name} 必填`;
        break;
      }
    }
  }
  if (!error && positionals.length !== expectedPos) {
    error = `位置参数 ${positionals.length} 个，应为 ${expectedPos} 个`;
  }

  return { help, values, positionals, error };
}

/**
 * 逐 token 扫描：`targets` 中的令牌落在「独立旗标位」才返回命中令牌，否则 null。
 * 值位感知：带值旗标后的下一令牌（或 `--k=` 内）是值，不当 help/version；布尔旗标后的独立令牌仍触发。
 * 本地旗标优先：描述符已登记的本地旗标（含与全局版本同名的 `--version`）按本地旗标走值位，
 * 不当全局 help/version 令牌。用于早期身份 / 位置守卫之前的 help / version 预检：
 * 请求先于未知命令、位置位与身份守卫 rc=0。描述符约定同 `parse()`：`{ flags, bool }`。
 */
function scanToken(argv, targets, desc = {}) {
  const bools = new Set(desc.bool || []);
  const local = new Set(desc.flags || []);
  let pendingValue = false;
  for (const token of argv) {
    if (!looksFlag(token)) {
      pendingValue = false;
      continue;
    }
    const name = flagName(token);
    if (local.has(name)) {
      // 本地已登记旗标：同名全局令牌（本地 --version）不被全局预检吞掉，按本地旗标记值位。
      const equal = token.includes('=');
      pendingValue = !equal && !bools.has(name);
      continue;
    }
    if (targets.has(token)) {
      // 落在上一个带值旗标的值位：不是 help/version，交 parse 按缺值 / 形状错拒 rc=1。
      return pendingValue ? null : token;
    }
    break;
  }
  return null;
}

/** argv 中是否存在「独立旗标位」上的帮助令牌（`-h` / `--help`）；返回首个命中令牌，否则 null */
function helpToken(argv, desc = {}) {
  return scanToken(argv, HELP_TOKENS, desc);
}

/** argv 中是否存在「独立旗标位」上的版本令牌（`-v` / `--version`）；返回首个命中令牌，否则 null */
function versionToken(argv, desc = {}) {
  return scanToken(argv, VERSION_TOKENS, desc);
}

/** 取解析结果中某旗标的值；未出现返回 undefined / read a parsed flag value */
function valueOf(parsed, name) {
  const entry = parsed.values.get(name);
  return entry ? entry.value : undefined;
}

/**
 * 判定 parse 错误是否属「必填旗标缺席」（业务失败 rc=2 档）；文案正则只锚在本文件一处，
 * 调用方不再各写一份，改文案也不会静默把缺必填从 2 档滑成 1 档。
 * Tells whether a parse error is a missing required flag (the rc=2 band). The phrase regex
 * lives here only, so callers share one judgement instead of re-spelling it.
 */
function missingRequired(message) {
  return typeof message === 'string' && /必填$/.test(message);
}

/** 分发器返回该哨兵：壳层识别后打印版本号 rc=0（版本令牌先于守卫，不进 parse） */
const VERSION = '__s1a_version__';

module.exports = {
  KNOWN_SHORT,
  VERSION,
  parse,
  valueOf,
  helpToken,
  versionToken,
  missingRequired,
};
