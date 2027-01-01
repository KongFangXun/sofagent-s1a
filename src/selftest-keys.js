'use strict';

/**
 * 行为锁外部锚点：A/B/C/D 四组每条锁的键与期望态（现 84 条 = A18 + B55 + C6 + D5）。
 * External anchor for the behaviour locks: every key and its expected state per group.
 *
 * 为什么放在 `src/selftest/` **之外**：锁与 runner 同目录时，「删一条锁」「把一条锁降级成
 * not-measured」「把断言改成恒 true」都能在同一次提交里自洽变绿 —— 闸只数 `count('FAIL')`，
 * 少一条锁 FAIL 计数不变。本件与锁不同目录，改锁不改锚点就红，且红得能点名。
 * It lives outside `src/selftest/` on purpose: with the anchor inside the lock directory,
 * deleting a lock or downgrading it to not-measured would stay green, because the gate only
 * counted FAIL rows. Deleting a lock now turns the run red and names the missing key.
 *
 * 值的口径：字符串 = 唯一期望态；数组 = 允许态集合（只给随环境而变的锁用）。
 * Value: a string is the one expected state; an array is the allowed set (environment-dependent locks only).
 *
 * 改本件 = 换锚点，须与改锁同批并说明理由；`npm test` 只认「键集合相等 + 态在允许集内」。
 */

const OK = ['ok'];
const NM = ['not-measured'];

const GROUPS = {
  A: {
    total: 18,
    locks: {
      A1: OK, A2: OK, A3: OK, A4: OK, A5: OK, A6: OK, A7: OK,
      A8: NM, // 需 moark Key
      A9: OK, A10: OK, A11: OK, A12: OK, A13: OK, A14: OK,
      A15: OK, // 终态只进不出
      A16: OK, // 留痕 ts 不可由调用方回填（judgments）
      A17: OK, // 留痕 ts 不可由调用方回填（task_event）
      A18: OK, // 迁移 ts 不可由调用方回填（transition）
    },
  },
  B: {
    total: 55,
    locks: {
      B1: OK, B2: OK, B3: OK, B4: OK, B5: OK, B6: OK,
      B7: NM, // 二跳语义判据口径未立
      B8: OK, B9: OK,
      B10: NM, // 跨仓
      B11: OK, B12: OK, B13: OK,
      B14: NM, // 需时间推进
      B15: OK, B16: OK, B17: OK, B18: OK, B19: OK, B20: OK, B21: OK, B22: OK,
      B23: OK, B24: OK, B25: OK, B26: OK, B27: OK, B28: OK, B29: OK, B30: OK,
      B31: OK, B32: OK, B33: OK, B34: OK, B35: OK, B36: OK, B37: OK, B38: OK, B39: OK,
      B40: OK, // CLI 入口：--help rc=0
      B41: OK, // 阈值退役 fail-closed
      B42: OK, // shadow 降级落账
      B43: OK, // 同幂等键并发 createTask：一插一幂等命中，零 BUSY
      B44: OK, // 非 https 判定件地址即拒（Key 不明文上行）
      B45: OK, // 后置门 null 读数不放行
      B46: OK, // replay --all 未迁移库友好先 migrate；判红（分歧/不可复算）归下游 rc=2，非裸 SQL 错
      B47: OK, // replay --judgment 未迁移库同口径先 migrate；单行判红同样归下游 rc=2，非裸 SQL 错
      B48: OK, // task ensure 幂等：首插 true、重跑 false 且 id 相同
      B49: OK, // 幂等键三元组：换 owner 新行；缺 --idempotency-key rc=1 行数不变
      B50: OK, // 事件先于行 2/2；缺省 digest/trigger/status/actor 四值
      B51: OK, // --ts/--id 显式拒 rc=2、CHECK 违例 rc=2 不落行；非 json 文案
      B52: OK, // --payload-digest 非 sha256:<64 hex> rc=1 不落行；合规/缺省照常落行
      B53: OK, // System One 请求体：noul/choice 形状 · state 空串 · score fail-closed
      B54: OK, // System One 回包解析：noul · choice 概率 · 旧 {dist} 兼容 · 残缺抛错
      B55: OK, // 静态守：Authorization 头（无 x-api-key/enable_thinking）· .invalid 缺省 · Intern-Decision-4B
    },
  },
  C: {
    total: 6,
    locks: {
      C1: NM, // 需真 27B 流量
      C2: ['partial'],
      C3: NM, // 跨仓
      C4: NM, // 需 moark
      C5: ['not-measured', 'ok'], // 有 SEAL 时机械判 ok，无 SEAL 时 not-measured
      C6: NM, // 派生批处理未实现
    },
  },
  D: {
    total: 5,
    locks: {
      D1: OK, D2: OK, D3: OK, D4: OK, D5: OK,
    },
  },
};

const TOTAL = Object.values(GROUPS).reduce((sum, group) => sum + group.total, 0);

/** 某条锁的允许态；不在锚点里返回 null / allowed states of one lock, null when unknown */
function allowedStates(group, id) {
  const entry = GROUPS[group] && GROUPS[group].locks[id];
  if (!entry) return null;
  return Array.isArray(entry) ? entry : [entry];
}

module.exports = { GROUPS, TOTAL, allowedStates };
