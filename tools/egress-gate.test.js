#!/usr/bin/env node
'use strict';
/**
 * RP-17 M1 · Gate 出域闸门判定复验（零第三方依赖）：三问顺序/任一 provider、四档正反例、
 * 失败·超时·熔断·缺表坏态 fail-closed、版本留档复算、1000 条证件号零裸出；
 * S2 / R1-M1 / R1-M1b 建议回归。夹具 synthetic/dev-pass；桩回包不冒充 site-pass；末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const { judge, breaker, objects, thresholds, BANDS } = require(GATE);
const { ruleScan, noulAnswer, choiceAnswer, scoreOf } = require(path.join(GATE, 'judge'));
const types = require(path.join(ROOT, 'src', 'gate', 'sanitize', 'types'));
const TENANT = 'synthetic-tenant';
let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}
function baseEnv(over = {}) {
  return {
    S1A_GATE_JUDGE: 'stub',
    S1A_GATE_CRITERIA: path.join(FIX, 'criteria'),
    S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v1.json'),
    S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', 'thresholds-v1.json'),
    ...over,
  };
}
function decideFrom(answers) {
  return (criterion) => {
    const a = answers[criterion.primitive];
    if (!a) throw new Error(`no stub answer for ${criterion.primitive}`);
    return { provider: 'stub', dist: a, weightsSha: 'test' };
  };
}
const CLEAN = { tenant: TENANT, payload: '请整理本周会议纪要，列出待办事项与责任人。', target: 'dev', purpose: 'dev-pass' };
const ANS_CLEAN = {
  noul: { noul: 0.12 },
  choice: { choice: { local: 0.7, strip: 0.1, summarize: 0.1, block: 0.1 } },
  score: { score: { risk: 0.1 } },
};
const ansYes = (over = {}) => ({
  noul: { noul: 0.9 },
  choice: { choice: { local: 0.05, strip: 0.8, summarize: 0.1, block: 0.05 } },
  score: { score: { risk: 0.2 } },
  ...over,
});
function main() {
  // 1. 输出形状 + clean → local + trace_id 稳定
  check('clean 反例 → local，不含敏感片段', () => {
    breaker._reset();
    const r = judge(CLEAN, baseEnv(), { decide: decideFrom(ANS_CLEAN) });
    assert.equal(r.band, 'local');
    for (const k of ['band', 'text', 'trace_id', 'criteriaVersion', 'probabilities', 'provider']) assert.ok(k in r, `缺字段 ${k}`);
    assert.ok(r.trace_id.startsWith('gtrace-'));
    assert.equal(r.provider, 'stub');
  });
  check('trace_id 同输入恒同（不含时间/随机量）', () => {
    breaker._reset();
    const one = judge(CLEAN, baseEnv(), { decide: decideFrom(ANS_CLEAN) }).trace_id;
    assert.equal(one, judge(CLEAN, baseEnv(), { decide: decideFrom(ANS_CLEAN) }).trace_id);
  });
  // 2. 四档正反例 + fail-closed 映射（band-cases.json）
  const cases = JSON.parse(fs.readFileSync(path.join(FIX, 'band-cases.json'), 'utf8')).cases;
  for (const c of cases) {
    check(`档位夹具 ${c.fixture_id} → ${c.expect_band}`, () => {
      breaker._reset();
      const r = judge({ tenant: TENANT, payload: c.text, target: 'dev', purpose: 'dev-pass' }, baseEnv(), { decide: decideFrom(c.answers) });
      assert.equal(r.band, c.expect_band, r.reasons.join('; '));
      if (c.expect_reason) assert.ok(r.reasons.some((x) => x.includes(c.expect_reason)), r.reasons.join('; '));
    });
  }
  // 3. 任一 provider：stub 真桩可用；self 未配 CLI / remote 未授权均 fail-closed
  check('provider=stub 真桩路径出判定且档位合法', () => {
    breaker._reset();
    const r = judge(CLEAN, baseEnv(), {});
    assert.equal(r.provider, 'stub');
    assert.ok(BANDS.includes(r.band), `band=${r.band}`);
  });
  for (const prov of ['self', 'remote']) {
    check(`provider=${prov} 未接通 → fail-closed block`, () => {
      breaker._reset();
      const r = judge(CLEAN, baseEnv({ S1A_GATE_JUDGE: prov }), {});
      assert.equal(r.band, 'block');
      assert.ok(r.reasons.some((x) => x.includes('q1-decider-unavailable')), r.reasons.join('; '));
    });
  }
  check('未接 provider → fail-closed block（不猜默认档）', () => {
    breaker._reset();
    const r = judge(CLEAN, baseEnv({ S1A_GATE_JUDGE: 'gpt-x' }), { decide: decideFrom(ANS_CLEAN) });
    assert.equal(r.band, 'block');
    assert.ok(r.reasons.some((x) => x.includes('provider-unwired')), r.reasons.join('; '));
  });
  // 4. 判定件失败 / 超时 / 熔断 → block，不回落 stub 裸放行
  check('判定件连续失败：前两次失败、第三次熔断打开，均 block', () => {
    breaker._reset();
    const broken = () => { throw new Error('decider timeout'); };
    const rs = [0, 1, 2].map(() => judge(CLEAN, baseEnv(), { decide: broken }));
    assert.ok(rs.every((r) => r.band === 'block'));
    assert.ok(rs[2].reasons.some((x) => x.includes('熔断') || x.includes('unavailable')), rs[2].reasons.join('; '));
  });
  // 5. 阈值表 fail-closed：缺版本 / provisional / suspended / derived 空表 / 缺租户 / 损坏
  const badThresholds = ['thresholds-missing-version.json', 'thresholds-provisional.json', 'thresholds-suspended.json', 'thresholds-derived-empty.json', 'thresholds-unknown-tenant.json', 'thresholds-corrupt.json', 'thresholds-unknown-lifecycle.json', 'thresholds-bad-entry-version.json'];
  for (const f of badThresholds) {
    check(`阈值表 fail-closed: ${f}`, () => {
      breaker._reset();
      const env = baseEnv({ S1A_GATE_THRESHOLDS: path.join(FIX, 'thresholds', f) });
      assert.equal(judge(CLEAN, env, { decide: decideFrom(ANS_CLEAN) }).band, 'block');
    });
  }
  check('缺租户 → fail-closed（不读到别家阈值）', () => {
    breaker._reset();
    const r = judge({ tenant: '', payload: CLEAN.payload, target: 'dev', purpose: 'dev-pass' }, baseEnv(), { decide: decideFrom(ANS_CLEAN) });
    assert.equal(r.band, 'block');
  });
  // 6. 对象表 fail-closed：缺版本 / 空表 / 损坏
  for (const f of ['objects-missing-version.json', 'objects-empty.json', 'objects-corrupt.json']) {
    check(`对象表 fail-closed: ${f}`, () => {
      breaker._reset();
      const env = baseEnv({ S1A_GATE_OBJECTS: path.join(FIX, 'objects', f) });
      assert.equal(judge(CLEAN, env, { decide: decideFrom(ANS_CLEAN) }).band, 'block');
    });
  }
  // 7. 判据缺版本 / 缺目录 → fail-closed
  check('判据缺 criterion_version → block', () => {
    breaker._reset();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-crit-'));
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ criterion_id: 'gate.noul', criterion_version: '', primitive: 'noul', question: 'q', match: ['a'], candidates: ['yes', 'no'], threshold_ref: 'gate.thresholds' }));
    const env = baseEnv({ S1A_GATE_CRITERIA: dir });
    const r = judge(CLEAN, env, { decide: decideFrom(ANS_CLEAN) });
    assert.equal(r.band, 'block');
    assert.ok(r.reasons.some((x) => x.includes('criteria-unavailable')), r.reasons.join('; '));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  check('判据目录未设置 → block', () => {
    breaker._reset();
    const env = baseEnv(); delete env.S1A_GATE_CRITERIA;
    assert.equal(judge(CLEAN, env, { decide: decideFrom(ANS_CLEAN) }).band, 'block');
  });
  // 8. 对象表版本+1：旧版全量留档可复算；E2 追加 3 类在 v2 命中、v1 不留档不可见
  const enterprise = JSON.parse(fs.readFileSync(path.join(FIX, 'objects', 'enterprise-objects.json'), 'utf8')).items;
  const e2 = enterprise.filter((i) => i.fixture_id.startsWith('e2-'));
  check('对象表 v2 留档 v1 可复算；E2 三类 v2 命中、v1 复算不可见', () => {
    breaker._reset();
    const envV2 = baseEnv({ S1A_GATE_OBJECTS: path.join(FIX, 'objects', 'objects-v2.json') });
    const v2l = objects.loadObjectTable(envV2);
    assert.ok(v2l.ok, v2l.reason);
    const v2 = v2l.table, v1 = objects.loadObjectTable(envV2, { version: 1 }).table;
    assert.equal(v2.tableVersion, 2); assert.equal(v2.entries.length, 13);
    assert.equal(v1.tableVersion, 1); assert.equal(v1.entries.length, 10);
    assert.equal(e2.length, 3);
    for (const item of e2) {
      assert.ok(objects.matchTable(v2, item.text).hits.some((h) => h.class === item.class), `v2 应命中 ${item.class}`);
      assert.ok(!objects.matchTable(v1, item.text).hits.some((h) => h.class === item.class), `v1 不应命中 ${item.class}`);
    }
  });
  // 9. 1000 条五类证件号：零裸出（出站文本复跑 types.detect 零残留、原值不出站）
  check('1000 条五类 synthetic 夹具零裸出', () => {
    breaker._reset();
    const payloads = JSON.parse(fs.readFileSync(path.join(FIX, 'payloads-1000.json'), 'utf8'));
    assert.equal(payloads.items.length, 1000);
    const by = {}; let leak = 0;
    for (const it of payloads.items) {
      const r = judge({ tenant: it.tenant, payload: it.text, target: it.target, purpose: it.purpose }, baseEnv(), { decide: decideFrom(ansYes()) });
      by[r.band] = (by[r.band] || 0) + 1;
      const residual = types.detect(r.text).hits;
      const original = types.detect(it.text).hits.map((h) => h.value);
      if (residual.length > 0 || original.some((v) => r.text.includes(v))) leak += 1;
    }
    assert.equal(leak, 0, `裸出 ${leak} 条`);
    assert.ok((by.strip || 0) === 1000, `bands=${JSON.stringify(by)}`);
  });
  // 10. 企业对象夹具档位与表默认档一致（v1 五类关键词）
  check('基线 5 类企业对象按表默认档定档', () => {
    breaker._reset();
    const v1 = objects.loadObjectTable(baseEnv()).table;
    for (const item of enterprise.filter((i) => !i.fixture_id.startsWith('e2-'))) {
      const hit = objects.matchTable(v1, item.text).hits.find((h) => h.class === item.class);
      assert.ok(hit, `应命中 ${item.class}`); assert.equal(hit.defaultBand, item.expect_band, item.fixture_id);
    }
  });
  // 11. M1 S2 建议回归（S1d）：闭集闸 / score 区间 / 留痕精确匹配
  check('M1-S2-01 非法档名 escalate → block（q2-band-invalid 闭集闸）', () => {
    breaker._reset();
    const answers = ansYes({ choice: { choice: { escalate: 0.9, local: 0.1 } } });
    const r = judge(CLEAN, baseEnv(), { decide: decideFrom(answers) });
    assert.equal(r.band, 'block');
    assert.ok(r.reasons.some((x) => x.includes('q2-band-invalid')), r.reasons.join('; '));
  });
  for (const [label, value, code] of [
    ['-0.2', -0.2, 'q3-score-out-of-range'], ['>1', 1.2, 'q3-score-out-of-range'], ['NaN', NaN, 'q3-invalid'],
  ]) {
    check(`M1-S2-02 score=${label} → block（${code}），不参与阈值比较`, () => {
      breaker._reset();
      const answers = ansYes({ score: { score: { risk: value } } });
      const r = judge(CLEAN, baseEnv(), { decide: decideFrom(answers) });
      assert.equal(r.band, 'block');
      assert.ok(r.reasons.some((x) => x.includes(code)), r.reasons.join('; '));
    });
  }
  const typeCases = [
    ['phone', '联系电话 13812345678，请记录在案。', 'PHONE', 'phone-number'],
    ['email', '私人邮箱 zhang.san@example.com 待核对。', 'EMAIL', 'email-address'],
    ['card', '银行卡号 4111111111111111 已登记。', 'CARD', 'bank-card'],
    ['case', '案号（2026）第1024号，材料在档。', 'CASE', 'case-number'],
  ];
  for (const [type, text, placeholder, cls] of typeCases) {
    check(`M1-S2-03 ${type} 命中留痕 class/placeholder 精确对应`, () => {
      breaker._reset();
      const r = judge({ tenant: TENANT, payload: text, target: 'dev', purpose: 'dev-pass' }, baseEnv(), { decide: decideFrom(ansYes()) });
      const hit = r.hits.find((h) => h.type === type);
      assert.ok(hit, `应留痕 ${type}`);
      assert.equal(hit.placeholder, placeholder);
      assert.equal(hit.class, cls);
    });
  }
  check('R1-M3-02 邮箱正则：100KB 无 @ alnum 耗时有界，正常邮箱仍精确命中', () => {
    assert.equal(types.detect('a'.repeat(100 * 1024)).hits.length, 0);
    const t0 = Date.now(); types.detect('a'.repeat(100 * 1024)); assert.ok(Date.now() - t0 < 1000);
    const h = types.detect('联系邮箱 zhang.san@example.com 待核对。').hits.find((x) => x.type === 'email'); assert.ok(h && h.value === 'zhang.san@example.com');
  });
  check('M1-S2-03 表内无对应 builtin 条目 → 未知类型疑似，不兜底首条', () => {
    breaker._reset();
    const lean = { entries: [{ class: 'id-card', clue: { type: 'builtin', detect: 'five-types' }, placeholder: 'ID', defaultBand: 'strip' }] };
    const scan = ruleScan(lean, '联系电话 13812345678，请记录。');
    assert.equal(scan.hits.length, 0);
    assert.ok(scan.suspects.some((s) => s.detected === 'phone'), JSON.stringify(scan.suspects));
  });
  // 12. R1-M1 建议回归（S1d2）：01 未知 lifecycle、03 条目 version 非整数 负例见 §5 循环
  check('R1-M1-02/04 noul/choice 越界、score 多键/杂键 → block（q1/q2/q3-invalid 形状闸）', () => {
    for (const [q, dist, code] of [['noul', { noul: 1.5 }, 'q1-invalid'], ['choice', { choice: { local: 0.05, strip: 1.5, summarize: 0.1, block: 0.05 } }, 'q2-invalid'],
      ['score', { score: { risk: 0.2, other: 0.99 } }, 'q3-invalid'], ['score', { score: { foo: 0.2 } }, 'q3-invalid']]) {
      breaker._reset();
      const r = judge(CLEAN, baseEnv(), { decide: decideFrom(ansYes({ [q]: dist })) });
      assert.equal(r.band, 'block'); assert.ok(r.reasons.some((x) => x.includes(code)), r.reasons.join('; '));
    }
  });
  check('R1-M1-05 evidence.level 缺省 unspecified；显式 env 标注透传', () => {
    breaker._reset();
    assert.equal(judge(CLEAN, baseEnv(), { decide: decideFrom(ANS_CLEAN) }).evidence.level, 'unspecified');
    breaker._reset();
    assert.equal(judge(CLEAN, baseEnv({ S1A_GATE_EVIDENCE_LEVEL: 'site-pass' }), { decide: decideFrom(ANS_CLEAN) }).evidence.level, 'site-pass');
  });
  // 13. R1-M1b 建议回归（S1d3）：01 类型严格拒强转、02 score 缺 candidates fail-closed、03 choice 和复核
  check('R1-M1b-01 noul/choice/score 非数字（null/false/空串/数字串/undefined）→ invalid 拒强转', () => {
    for (const v of [null, false, '', '0.2', undefined]) assert.equal(noulAnswer({ noul: v }, 0.55).code, 'q1-invalid');
    for (const c of [{ local: '0.7', strip: 0.1, summarize: 0.1, block: 0.1 }, { local: false, strip: 0.1, summarize: 0.1, block: 0.1 }]) {
      assert.equal(choiceAnswer({ choice: c }, 0.55).code, 'q2-invalid');
    }
    for (const v of ['0.2', null, false]) assert.equal(scoreOf({ score: { risk: v } }, { candidates: ['risk'] }).code, 'q3-invalid');
  });
  check('R1-M1b-01 正例：合法 number 三问读数正常接纳', () => {
    assert.equal(noulAnswer({ noul: 0.9 }, 0.55).answer, 'yes');
    assert.equal(choiceAnswer({ choice: { local: 0.7, strip: 0.1, summarize: 0.1, block: 0.1 } }, 0.55).band, 'local');
    assert.equal(scoreOf({ score: { risk: 0.2 } }, { candidates: ['risk'] }).score, 0.2);
  });
  check('R1-M1b-02 score 判据缺 candidates（undefined/{}/空数组）+ 杂键 → q3-invalid fail-closed', () => {
    assert.equal(scoreOf({ score: { foo: 0.2 } }, undefined).code, 'q3-invalid');
    assert.equal(scoreOf({ score: { foo: 0.2 } }, {}).code, 'q3-invalid');
    assert.equal(scoreOf({ score: { foo: 0.2 } }, { candidates: [] }).code, 'q3-invalid');
  });
  check('R1-M1b-03 choice 概率和 1.95 / 0.5 → q2-invalid；0.98/1.02 边界内接纳', () => {
    assert.equal(choiceAnswer({ choice: { local: 0.9, strip: 0.9, summarize: 0.1, block: 0.05 } }, 0.55).code, 'q2-invalid');
    assert.equal(choiceAnswer({ choice: { local: 0.2, strip: 0.1, summarize: 0.1, block: 0.1 } }, 0.55).code, 'q2-invalid');
    assert.equal(choiceAnswer({ choice: { local: 0.55, strip: 0.18, summarize: 0.15, block: 0.1 } }, 0.55).band, 'local');
    assert.equal(choiceAnswer({ choice: { local: 0.55, strip: 0.22, summarize: 0.15, block: 0.1 } }, 0.55).band, 'local');
  });
  check('R1-M1b-01/03 全链：noul=null、score 字符串、choice 和 1.95 均 block（不强转/不跳过）', () => {
    const fb = [['noul', { noul: null }, 'q1-invalid'], ['score', { score: { risk: '0.2' } }, 'q3-invalid'],
      ['choice', { choice: { local: 0.9, strip: 0.9, summarize: 0.1, block: 0.05 } }, 'q2-invalid']];
    for (const [q, dist, code] of fb) {
      breaker._reset();
      const r = judge(CLEAN, baseEnv(), { decide: decideFrom(ansYes({ [q]: dist })) });
      assert.equal(r.band, 'block'); assert.ok(r.reasons.some((x) => x.includes(code)), r.reasons.join('; '));
    }
  });
  // 14. R1-M1c-01 回归：dist null/undefined/非对象 → q1/q2/q3-invalid block，不裸抛 TypeError
  check('R1-M1c-01 坏 dist 形状 → q1/q2/q3-invalid block（单元 + 全链）', () => {
    for (const bad of [null, undefined, 123, 'x', []]) {
      assert.equal(noulAnswer(bad, 0.55).code, 'q1-invalid');
      assert.equal(choiceAnswer(bad, 0.55).code, 'q2-invalid');
      assert.equal(scoreOf(bad, { candidates: ['risk'] }).code, 'q3-invalid');
    }
    const base = ansYes();
    for (const [q, code] of [['noul', 'q1-invalid'], ['choice', 'q2-invalid'], ['score', 'q3-invalid']]) {
      breaker._reset();
      const r = judge(CLEAN, baseEnv(), { decide: (c) => ({ provider: 'stub', dist: c.primitive === q ? null : base[c.primitive], weightsSha: 'test' }) });
      assert.equal(r.band, 'block'); assert.ok(r.reasons.some((x) => x.includes(code)), r.reasons.join('; '));
    }
  });
}
main();
console.log(`\negress-gate test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
