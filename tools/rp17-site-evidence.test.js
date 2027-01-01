#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · O-2 site 工具包 committed 自测（零第三方依赖，dev-pass 夹具）：
 *  - schema 校验器：有效 rehearsal 夹具过；坏 JSON / 缺参 / 坏形状 fail-closed；digest 携 sha256 / 字节；
 *  - evidence 入口：dev 结论分列 dev-pass；site rehearsal 输入结论列 rehearsal；
 *  - 缺真实输入 ⇒ pending / FAIL，不伪造 site-pass；inputs 摘要非空。
 * 本件不触网、不读 key；夹具 synthetic，不冒充 site-pass。末行 N passed, M failed。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const schema = require('./rp17-site-schema');
const evidence = require('./rp17-site-evidence');

let pass = 0;
let fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass += 1; console.log(`  ✓ ${name}`); })
    .catch((e) => { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); });
}

const REH = path.join(FIX, 'site-rehearsal');
const REH_OBJECTS = path.join(REH, 'objects-rehearsal.json');
const REH_SAMPLES = path.join(REH, 'samples-rehearsal.json');

async function main() {
  // 1. schema：有效 rehearsal 夹具两件均过，digest 携 sha256 / 字节 / 摘要
  await check('schema：rehearsal 对象表 / 样本集过校验，digest 携 sha256 与字节', () => {
    const rep = schema.validateSiteInputs({ objectsFile: REH_OBJECTS, samplesFile: REH_SAMPLES });
    assert.equal(rep.ok, true, JSON.stringify(rep));
    for (const k of ['objects', 'samples']) {
      assert.ok(rep[k].digest && /^[0-9a-f]{64}$/.test(rep[k].digest.sha256), `${k} digest.sha256`);
      assert.ok(Number.isInteger(rep[k].digest.bytes) && rep[k].digest.bytes > 0, `${k} digest.bytes`);
    }
    assert.equal(rep.objects.summary.entries, 9);
    assert.equal(rep.samples.summary.total, 15);
  });

  // 2. schema：坏 JSON / 截断件 ⇒ ok=false 明确报错，不抛未收口异常
  await check('schema：坏 JSON / 截断件 ⇒ ok=false，原因可读', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-site-schema-'));
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not-json');
    const rep = schema.validateSiteInputs({ objectsFile: bad });
    assert.equal(rep.objects.ok, false);
    assert.ok(rep.objects.reason && rep.objects.reason.length > 0);
  });

  // 3. schema：缺字段 / 坏形状 ⇒ ok=false（样本集缺 tenant、bands 段空）
  await check('schema：样本集缺 tenant / bands 空段 ⇒ ok=false', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-site-schema-'));
    const noTenant = path.join(dir, 'no-tenant.json');
    fs.writeFileSync(noTenant, JSON.stringify({ bands: { local: [], strip: [], summarize: [], block: [] } }));
    const r1 = schema.validateSampleSet(JSON.parse(fs.readFileSync(noTenant, 'utf8')));
    assert.equal(r1.ok, false);
    const badShape = path.join(dir, 'shape.json');
    fs.writeFileSync(badShape, JSON.stringify({ tenant: 't', bands: 'nope' }));
    const r2 = schema.validateSampleSet(JSON.parse(fs.readFileSync(badShape, 'utf8')));
    assert.equal(r2.ok, false);
  });

  // 4. evidence dev：bundled 夹具一轮全 dev-pass；inputs.fixtures 携摘要
  await check('evidence --profile dev：各段 dev-pass，inputs 登记夹具摘要', () => {
    const rep = evidence.run({ profile: 'dev' });
    assert.equal(rep.profile, 'dev');
    assert.ok(rep.inputs && Array.isArray(rep.inputs.fixtures) && rep.inputs.fixtures.length >= 3);
    for (const f of rep.inputs.fixtures) {
      assert.ok(/^[0-9a-f]{64}$/.test(f.sha256), `fixture digest ${f.path}`);
    }
    for (const k of ['E1', 'E8', 'E6', 'E10', 'E11', 'E12', 'E3', 'E13']) {
      assert.ok(rep.sections[k], `缺段 ${k}`);
      assert.equal(rep.sections[k].status, 'dev-pass', `${k} 应为 dev-pass：${rep.sections[k].conclusion}`);
    }
    // E3/E13 验链口径一致：rc=0 且 chain=ok（status 即链结论），链非 ok 不得记 pass
    for (const k of ['E3', 'E13']) {
      const v = rep.sections[k].result.verify;
      assert.equal(v.rc, 0, `${k} verify rc=0：${JSON.stringify(v)}`);
      assert.equal(v.status, 'ok', `${k} verify chain=ok：${JSON.stringify(v)}`);
    }
  });

  // 5. evidence site：rehearsal 输入结论列 rehearsal（不冒充 site-pass）
  await check('evidence --profile site：rehearsal 夹具结论 rehearsal，不记 site-pass', () => {
    const rep = evidence.run({ profile: 'site', objects: REH_OBJECTS, samples: REH_SAMPLES });
    assert.equal(rep.rehearsal, true);
    assert.equal(rep.profile, 'site');
    for (const k of ['E1', 'E8', 'E6', 'E10', 'E11', 'E12']) {
      assert.equal(rep.sections[k].status, 'rehearsal', `${k} 应 rehearsal`);
    }
  });

  // 6. pending fail-closed：site 输入缺失 / 坏件 ⇒ pending 或 FAIL，无伪造通过
  await check('evidence site 缺真实输入 ⇒ pending / FAIL，不伪造 site-pass', () => {
    const rep = evidence.run({ profile: 'site', siteDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-site-empty-')) });
    assert.ok(rep.pending.length > 0, '缺对象表 / 样本集须入 pending');
    const statuses = Object.values(rep.sections).map((s) => s.status);
    assert.ok(!statuses.includes('site-pass'), '缺输入不得出现 site-pass');
  });

  // 7. schema 缺参 CLI 口径：无文件参数（函数层空入参）⇒ ok=true 但无输入段，不报错
  await check('schema 空入参：不校验任何文件，ok=true 且 inputs 段为空', () => {
    const rep = schema.validateSiteInputs({});
    assert.equal(rep.ok, true);
    assert.equal(rep.objects, null);
    assert.equal(rep.samples, null);
  });

  // 8. M9 站点输入模板：objects / samples 过 schema；site-config 占位、signoff=null、key 只写 env 名
  await check('M9 站点模板：三件套过校验 / 占位合规，不填凭据', () => {
    const TPL = path.join(ROOT, 'tools', 'site-templates');
    const rep = schema.validateSiteInputs({
      objectsFile: path.join(TPL, 'objects-template.json'),
      samplesFile: path.join(TPL, 'samples-template.json'),
    });
    assert.equal(rep.ok, true, JSON.stringify(rep));
    assert.equal(rep.objects.summary.entries > 0, true);
    assert.equal(rep.samples.summary.total >= 8, true);
    const cfg = JSON.parse(fs.readFileSync(path.join(TPL, 'site-config-template.json'), 'utf8'));
    assert.equal(cfg.signoff, null, '模板 signoff 须为 null');
    assert.equal(cfg.tp.apiKeyEnv, 'S1A_GATE_TP_API_KEY', 'key 只写环境变量名');
    for (const [k, v] of Object.entries(cfg.tp)) {
      const isEnvName = /Env$|EnvName$/.test(k);
      if (isEnvName) assert.ok(/^[A-Z][A-Z0-9_]+$/.test(String(v)), `${k} 须为 env 名`);
      else assert.ok(!/^[A-Za-z0-9_\-]{16,}$/.test(String(v)), '模板不得填疑似凭据值');
    }
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
