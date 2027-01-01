'use strict';

/**
 * B 组的保留名锁 B38 / B39：`__proto__` 这类键在普通对象上打的是原型链，
 * 「写进去了」与「成了自有属性」不是一回事——锁要盯真链路（`JSON.parse` 出的自有属性），
 * 不能盯字面量（字面量 `{__proto__: …}` 构造时就走了 setter，行为正好相反）。
 * The reserved-name locks watch the real path (`JSON.parse` yields own properties), not the
 * literal form, which throws at construction and would make a red case look green.
 * 两条分工（别误删其一）：B38/B39 管「**候选名**是保留名」——装载与归一器直接拒；
 * 「判据候选正常、判定件回 `__proto__` 键」走的是**键集不符**（`fromObject` 的 stray 检查，
 * 判词 `dist 键集不符：got "__proto__","b" want "a","b"`），那条由 B20/B30 一类兜。
 * Two different code points: a reserved *candidate name* is refused at load/normalise; a
 * stray `__proto__` *key* from the decider is caught by the key-set check instead.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const f = require('./fixtures');
const { normalizeDist } = require('../gate/deciders/dist');
const { runGate } = require('../cli/gate');

/** 保留名候选的判据文件 / a criterion whose candidate list holds a reserved name */
const PROTO_SPEC = {
  criterion_id: 'lock.proto', criterion_version: '1', primitive: 'choice',
  question: '这笔支出应由谁批准？', match: ['应由谁批准'],
  candidates: ['__proto__', 'b'], threshold_ref: 'lock.v1.bootstrap',
};

/** 一条回包的 JSON 文本：必须走 `JSON.parse`，字面量会被当成设置原型 */
const PROTO_REPLY = '{"model":"fake","dist":{"choice":{"__proto__":0.6,"b":0.4}}}';

/** 写一个回固定 JSON 的假判定件 / a fake decider echoing a fixed reply */
function fakeDecider(file) {
  fs.writeFileSync(file, `let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => { process.stdout.write(${JSON.stringify(PROTO_REPLY)}); });
`);
  return `node ${file}`;
}

/**
 * CLI 壳跑一次：装载错由壳兜住并退 2，门控本体则是直接抛，所以 rc 只能经壳量。
 * Load errors are caught by the CLI shell and become rc=2; the gate body would just throw.
 */
function shellRun(env2, taskId) {
  const saved = Object.keys(process.env)
    .filter((key) => key.startsWith('S1A_'))
    .map((key) => [key, process.env[key]]);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('S1A_')) delete process.env[key];
  }
  for (const [key, value] of Object.entries(env2)) {
    if (key.startsWith('S1A_')) process.env[key] = value;
  }
  try {
    return f.muted(() => runGate(['run', '--task', taskId, '--input', '应由谁批准？']));
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('S1A_')) delete process.env[key];
    }
    saved.forEach(([key, value]) => { process.env[key] = value; });
  }
}

/** 取抛出的错误信息；不抛返回 `no throw` / the thrown message, or `no throw` */
function thrown(fn) {
  try {
    fn();
    return 'no throw';
  } catch (err) {
    return err.message;
  }
}

/**
 * B38 保留名四条路径：数组 / 对象回包 × stub / self 两档。每条要么被拒（rc=2），
 * 要么落库键集 == 候选且和 = 1；**不许**出现 `{"b":0.4}` 这种丢值形态。
 * Four paths (array / object reply × stub / self tier): refuse, or land a complete
 * distribution — never the lossy `{"b":0.4}`.
 */
function b38(check) {
  const env = f.mkHome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's1a-proto-'));
  const runs = [];
  try {
    fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'proto.json'), JSON.stringify(PROTO_SPEC));
    fs.writeFileSync(path.join(env.S1A_CRITERIA_DIR, 'ok.json'), JSON.stringify({
      criterion_id: 'lock.ok', criterion_version: '1', primitive: 'noul',
      question: '良品', match: ['良品'], threshold_ref: f.REF,
    }));
    f.threshold(env, 'lock.v1.bootstrap', f.bandTable({}, 'local'));
    f.flags(env, []);
    const paths = [
      ['stub×数组', { S1A_STUB_DIST: '[0.6,0.4]' }],
      ['stub×对象', { S1A_STUB_DIST: '{"choice":{"__proto__":0.6,"b":0.4}}' }],
      ['self×数组', { S1A_GATE_PROVIDER: 'self', S1A_DECIDER_CMD: fakeDecider(path.join(dir, 'self.js')) }],
      ['self×对象', { S1A_GATE_PROVIDER: 'self', S1A_DECIDER_CMD: fakeDecider(path.join(dir, 'self2.js')) }],
    ];
    for (const [name, envs] of paths) {
      const id = f.task(env);
      // 每条路径用 env 的展开副本，互不串档 / one env copy per path, no cross-talk.
      const code = shellRun({ ...env, ...envs }, id);
      const row = f.lastJudgment(env, id);
      const block = row ? JSON.parse(row.probability).choice || {} : {};
      const keys = Object.keys(block).sort();
      const sum = Object.values(block).reduce((acc, v) => acc + v, 0);
      const refused = code === 2;
      const complete = keys.length === 2 && keys[0] === '__proto__' && Math.abs(sum - 1) < 1e-9;
      runs.push({ name, code, refused, complete });
    }
    const reading = runs.map((r) => `${r.name}: rc=${r.code}${r.refused ? '(拒)' : ''}${r.complete ? '(和=1)' : ''}`).join(' · ');
    const ok = runs.every((r) => r.refused || r.complete);
    return check.finish(ok ? reading : `${reading} (expected every path refused or complete)`, ok);
  } finally {
    f.rmHome(env);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * B39 真链路必红：`JSON.parse` 出来的 `__proto__` 是**自有属性**（字面量构造时走 setter，
 * 两种行为相反），所以锁必须盯这一条；`constructor` 同样拒。断言判词点名保留名，
 * 且返回值里不许只剩 `{b:0.4}`。
 * The real wire path is a parsed own property; the literal form would be a different test.
 */
function b39(check) {
  const crit = { primitive: 'choice', criterionId: 'lock.proto', candidates: ['__proto__', 'b'] };
  const parsed = JSON.parse('{"choice":{"__proto__":0.6,"b":0.4}}');
  const obj = thrown(() => normalizeDist(parsed, crit));
  const arr = thrown(() => normalizeDist([0.6, 0.4], crit));
  const ctor = thrown(() => normalizeDist(
    JSON.parse('{"choice":{"constructor":0.6,"b":0.4}}'),
    { ...crit, candidates: ['constructor', 'b'] },
  ));
  const reading = `JSON.parse ⇒ ${obj.slice(0, 22)}… · 数组 ⇒ ${arr.slice(0, 12)}… · constructor ⇒ ${ctor.slice(0, 12)}…`;
  const says = (msg) => msg.includes('含保留字') && !msg.includes('no throw');
  const ok = says(obj) && says(arr) && says(ctor)
    && !JSON.stringify(obj).includes('"b":0.4');
  return check.finish(ok ? reading : `${reading} (expected all three refused, no lossy block)`, ok);
}

module.exports = [{ id: 'B38', run: b38 }, { id: 'B39', run: b39 }];
