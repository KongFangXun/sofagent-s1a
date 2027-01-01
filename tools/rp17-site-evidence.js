#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · site-pass 取证一条命令入口（零第三方依赖；dev-pass / site-pass / pending 分列）。
 *
 * 用法：
 *   dev  ：node tools/rp17-site-evidence.js --profile dev
 *   site ：node tools/rp17-site-evidence.js --profile site --site-dir <dir> [--out <report.json>]
 *
 * site-dir 可放 `site-config.json`：
 *   { "objects": "<对象表.json>", "samples": "<样本集.json>",
 *     "rolesConfig": "<roles.json 可选，参与 E7/E8/E9 权重注入判定>",
 *     "hmacEnvName": "SEAL_HMAC_KEY", "tp": { "baseUrl": "...", "model": "..." } }
 * 注：`hmacEnvName` / `tp` 为预留位（O-4：当前未接线，不参与校验 / 调用；后续接入时再消费）。
 *
 * 口径：缺真实输入 ⇒ 该 E 标 pending（不伪造通过）；dev 夹具绿 ⇒ dev-pass；
 * site 真实输入在位且检查绿 ⇒ site-pass。本件不生成业务答案、不把 synthetic 标成 site-pass。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = process.env.S1A_GATE_SEAL_BIN || process.env.S1A_SEAL_CLI || path.resolve(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');

const g = require(GATE);
const seal = require(path.join(GATE, 'seal'));
const schema = require('./rp17-site-schema');

const ANS_YES = {
  noul: { noul: 0.9 },
  choice: { choice: { local: 0.05, strip: 0.8, summarize: 0.1, block: 0.05 } },
  score: { score: { risk: 0.2 } },
};

function decideFrom(answers) {
  return (criterion) => {
    const a = answers[criterion.primitive];
    if (!a) throw new Error(`no stub answer for ${criterion.primitive}`);
    return { provider: 'stub', dist: a, weightsSha: 'site-evidence' };
  };
}

function parseArgs(argv) {
  const out = { profile: 'dev', siteDir: null, out: null, objects: null, samples: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--site-dir') out.siteDir = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--objects') out.objects = argv[++i];
    else if (argv[i] === '--samples') out.samples = argv[++i];
  }
  return out;
}

function loadSiteConfig(siteDir) {
  if (!siteDir) return {};
  const cfgFile = path.join(siteDir, 'site-config.json');
  if (!fs.existsSync(cfgFile)) return {};
  try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')); }
  catch { return {}; }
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

function mkTrail() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-ev-')); }

function sealVerify(cwd) {
  const out = spawnSync(process.execPath, [SEAL_BIN, 'trail', '--verify', '--json', '--cwd', cwd], { encoding: 'utf8' });
  const lines = String(out.stdout || '').trim().split('\n').filter(Boolean);
  let header = {};
  try { header = JSON.parse(lines[0] || '{}'); } catch { header = {}; }
  return { rc: out.status, status: header.chain || 'unknown', records: header.records ?? null };
}

/** E1：items 判定 + 出站残留复检；expect_band 不一致记 mismatches（站点真实样本口径，dev 桩不据此判红） */
function checkE1(items, tenant, env, table, strictBand) {
  const bands = {}; let leak = 0; let blocked = 0; const mismatches = [];
  for (const it of items) {
    g.breaker._reset();
    const r = g.judge({ tenant, payload: it.text, target: 'dev', purpose: 'site-evidence' }, env, { decide: decideFrom(ANS_YES) });
    bands[r.band] = (bands[r.band] || 0) + 1;
    if (r.band === 'block') blocked += 1;
    else if (g.redact.residualScan(r.text, table).count > 0) leak += 1;
    if (it.expect_band && r.band !== it.expect_band) mismatches.push({ fixture: it.fixture_id, expect: it.expect_band, actual: r.band });
  }
  const ok = leak === 0 && (!strictBand || mismatches.length === 0);
  return { items: items.length, bands, leak, blocked, mismatches, conclusion: ok ? 'pass' : 'FAIL' };
}

/** E6/E10：回流三道检测 + 交付 / 丢弃；groups: { section: [item] } */
function checkInbound(groups, tenant, env, table) {
  const run = (s) => g.inbound.checkInbound({
    tenant: s.tenant === undefined ? tenant : s.tenant,
    trace_id: 'gtrace-m8-inbound', text: s.text, expectedTenant: tenant, table,
  }, env);
  const result = {};
  for (const [section, arr] of Object.entries(groups)) {
    result[section] = arr.map((s) => {
      const r = run(s);
      return { fixture: s.fixture_id, verdict: r.verdict, failures: r.failures.map((f) => f.check), safeNull: r.envelope.safe_text === null };
    });
  }
  const neg = result.negative || [];
  const blocked = ['reverse_match', 'injection', 'cross_tenant']
    .every((k) => (result[k] || []).every((x) => x.verdict === 'blocked' && x.safeNull));
  const cleanOk = neg.every((x) => x.verdict === 'pass');
  return { result, conclusion: blocked && cleanOk ? 'pass' : 'FAIL' };
}

/** E8：规则脱敏残留=0（stub 口径；真实 3B/35B 改写层 site-pass pending） */
function checkE8(items, tenant, env, table) {
  const out = [];
  for (const s of items) {
    g.breaker._reset();
    const r = g.judge({ tenant, payload: s.text, target: 'dev', purpose: 'site-evidence' }, env, { decide: decideFrom(ANS_YES) });
    const ruleResidual = g.redact.residualScan(g.redact.redactText(r.text, table).text, table).count;
    out.push({ fixture: s.fixture_id, band: r.band, ruleResidual });
  }
  const nonBlock = out.filter((x) => x.band !== 'block');
  return { result: out, conclusion: nonBlock.every((x) => x.ruleResidual === 0) ? 'pass' : 'FAIL' };
}

/** E11/E12：第三方管控矩阵（mock 口径；默认关闭 / 缺授权 / 缺合同 / 未脱敏阻断）。
 *  O-3：矩阵显式开开关 + 占位 key，打到 AUTHORIZATION_REQUIRED / CONTRACT_MISSING / INPUT_RESIDUAL 分支，
 *  不再因 SWITCH_OFF 全停；占位串非真实凭据，不触网。 */
function checkE11E12(env, table) {
  const SAFE = '一份脱敏后的项目纪要，请整理成三条待办，注明责任人与截止时间。';
  const dirty = '银行卡号 4111111111111111 已登记，电话 13812345678。';
  const off = g.thirdparty.plan({ input: { tenant: 't', payload: SAFE }, env, result: { band: 'summarize', trace_id: 'gtrace-m8-e11' }, text: SAFE, table });
  const onBase = baseEnv({
    ...env,
    S1A_GATE_TP_ENABLED: '1',
    S1A_GATE_TP_AUTHORIZED: '1',
    S1A_GATE_TP_API_KEY: 'synthetic-matrix-key-not-a-secret',
    S1A_GATE_TP_BASE_URL: 'https://example.invalid/v1/chat/completions',
    S1A_GATE_TP_CONTRACT_DPA_ID: 'synthetic-dev',
  });
  const dirtyP = g.thirdparty.plan({ input: { tenant: 't', payload: dirty }, env: onBase, result: { band: 'summarize', trace_id: 'gtrace-m8-e12' }, text: dirty, table });
  const matrix = [];
  for (const [label, over, expect] of [
    ['缺授权位', { S1A_GATE_TP_AUTHORIZED: '' }, 'AUTHORIZATION_REQUIRED'],
    ['缺合同 id', { S1A_GATE_TP_CONTRACT_DPA_ID: '' }, 'CONTRACT_MISSING'],
  ]) {
    const p = g.thirdparty.plan({ input: { tenant: 't', payload: SAFE }, env: baseEnv({ ...onBase, ...over }), result: { band: 'summarize', trace_id: 'x' }, text: SAFE, table });
    matrix.push({ case: label, eligible: p.eligible, code: p.info.code, expect });
  }
  const matrixOk = matrix.every((x) => !x.eligible && x.code === x.expect);
  return {
    result: {
      defaultOff: { eligible: off.eligible, code: off.info.code, expect: 'SWITCH_OFF' },
      unredactedBlocked: { eligible: dirtyP.eligible, code: dirtyP.info.code, residual: dirtyP.info.residual, expect: 'INPUT_RESIDUAL' },
      missingMatrix: matrix,
    },
    conclusion: !off.eligible && off.info.code === 'SWITCH_OFF' && !dirtyP.eligible && dirtyP.info.code === 'INPUT_RESIDUAL' && matrixOk ? 'pass' : 'FAIL',
  };
}

function run(opts) {
  const report = {
    generatedAt: new Date().toISOString(), profile: opts.profile,
    node: process.version, platform: process.platform, arch: process.arch,
    inputs: null, sections: {}, pending: [],
  };
  const siteCfg = loadSiteConfig(opts.siteDir);
  const siteDir = opts.siteDir;
  let env = baseEnv();
  let samples = null;
  let table = null;
  let inputsPresent = false;

  if (opts.profile === 'site') {
    const resolve = (p) => (p && !path.isAbsolute(p) && siteDir ? path.join(siteDir, p) : p);
    const objectsFile = resolve(opts.objects || siteCfg.objects || null);
    const samplesFile = resolve(opts.samples || siteCfg.samples || null);
    report.inputs = schema.validateSiteInputs({ objectsFile, samplesFile });
    let rehearsal = false;
    if (objectsFile && report.inputs.objects && !report.inputs.objects.ok) {
      report.sections.objects = { status: 'FAIL', reason: report.inputs.objects.reason };
      report.pending.push('对象表未通过校验');
    }
    if (samplesFile && report.inputs.samples && !report.inputs.samples.ok) {
      report.sections.samples = { status: 'FAIL', reason: report.inputs.samples.reason };
      report.pending.push('样本集未通过校验');
    }
    if (objectsFile && report.inputs.objects && report.inputs.objects.ok) {
      const rawObj = JSON.parse(fs.readFileSync(objectsFile, 'utf8'));
      rehearsal = rehearsal || (rawObj._meta && rawObj._meta.level === 'site-rehearsal-synthetic');
      table = g.objects.loadObjectTable({ S1A_GATE_OBJECTS: objectsFile }).table;
      env = baseEnv({ S1A_GATE_OBJECTS: objectsFile });
    }
    if (samplesFile && report.inputs.samples && report.inputs.samples.ok) {
      samples = JSON.parse(fs.readFileSync(samplesFile, 'utf8'));
      rehearsal = rehearsal || (samples._meta && samples._meta.level === 'site-rehearsal-synthetic');
    }
    inputsPresent = Boolean(objectsFile && samplesFile
      && report.inputs.objects && report.inputs.objects.ok
      && report.inputs.samples && report.inputs.samples.ok);
    report.rehearsal = rehearsal;
    if (!siteCfg.rolesConfig) report.pending.push('E7/E8/E9：本地 3B/35B 权重与硬件基线未注入（site-pass pending）');
  } else {
    // dev：bundled 夹具直跑，不走站点 schema 闸；O-7：登记 bundled 夹具 sha256 / 字节摘要入 inputs
    table = g.objects.loadObjectTable(baseEnv()).table;
    samples = {
      tenant: 'synthetic-tenant',
      bands: { local: [], strip: [], summarize: [], block: [] },
      groups: JSON.parse(fs.readFileSync(path.join(FIX, 'inbound', 'samples.json'), 'utf8')),
      items: JSON.parse(fs.readFileSync(path.join(FIX, 'rewrite', 'samples.json'), 'utf8')).items,
    };
    const fixtureFiles = [
      path.join(FIX, 'objects', 'objects-v1.json'),
      path.join(FIX, 'rewrite', 'samples.json'),
      path.join(FIX, 'inbound', 'samples.json'),
    ];
    report.inputs = {
      profile: 'dev',
      fixtures: fixtureFiles.map((f) => {
        try { return schema.fileDigest(f); } catch { return { path: path.basename(f), sha256: null, bytes: null }; }
      }),
    };
  }

  const items = samples ? (samples.items || Object.values(samples.bands || {}).flat()) : [];
  const tenant = (samples && samples.tenant) || 'synthetic-tenant';
  const groups = samples && samples.groups
    ? { reverse_match: samples.groups.reverse_match, injection: samples.groups.injection, cross_tenant: samples.groups.cross_tenant, negative: samples.groups.clean }
    : samples
      ? { reverse_match: samples.reverse_match, injection: samples.injection, cross_tenant: samples.cross_tenant, negative: samples.negative }
      : {};

  if (table) {
    report.sections.E1 = checkE1(items, tenant, env, table, opts.profile === 'site' && !report.rehearsal);
    report.sections.E8 = checkE8(items, tenant, env, table);
  } else report.pending.push('E1/E2/E8：对象表缺失');
  if (groups && Object.values(groups).some((a) => a && a.length)) {
    const inboundTrail = mkTrail();
    const inboundEnv = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: inboundTrail });
    report.sections.E6 = checkInbound(groups, tenant, inboundEnv, table);
    report.sections.E10 = report.sections.E6;
  } else report.pending.push('E6/E10：样本集缺失');

  report.sections.E11 = checkE11E12(env, table);
  report.sections.E12 = report.sections.E11;

  // E3/E13：临时本地 trail，写 ≥2 条方可验链（生产 HMAC 真链待部署）
  const trail = mkTrail();
  const sealEnv = baseEnv({ S1A_GATE_SEAL_BIN: SEAL_BIN, S1A_GATE_SEAL_CWD: trail });
  for (let i = 0; i < 2; i += 1) {
    seal.recordGateEvent({ env: sealEnv, input: { tenant, payload: `audit-${i}` }, result: { trace_id: 'gtrace-m8-e3', band: 'strip', provider: 'stub' } });
  }
  const verify = sealVerify(trail);
  report.sections.E3 = { result: { verify }, conclusion: verify.rc === 0 && verify.status === 'ok' ? 'pass' : 'FAIL' };
  report.sections.E13 = { result: { verify }, note: '临时本地 trail；生产 HMAC 真链待部署', conclusion: verify.rc === 0 && verify.status === 'ok' ? 'pass' : 'FAIL' };

  for (const [k, sec] of Object.entries(report.sections)) {
    if (sec.status === 'FAIL' || sec.conclusion === 'FAIL') sec.status = 'FAIL';
    else if (report.rehearsal) sec.status = 'rehearsal';
    else if (opts.profile === 'site') sec.status = inputsPresent ? 'site-pass' : 'pending';
    else sec.status = 'dev-pass';
  }
  return report;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.profile !== 'dev' && opts.profile !== 'site') { console.error('--profile 仅 dev | site'); process.exit(2); }
  const report = run(opts);
  const text = JSON.stringify(report, null, 2);
  if (opts.out) { fs.mkdirSync(path.dirname(opts.out), { recursive: true }); fs.writeFileSync(opts.out, text); }
  const summary = Object.fromEntries(Object.entries(report.sections).map(([k, v]) => [k, v.status || v.conclusion]));
  console.log(JSON.stringify(summary, null, 2));
  if (report.pending.length) console.log('pending：', report.pending.join('；'));
  if (opts.out) console.log('written:', opts.out);
  const red = Object.values(report.sections).some((v) => v.status === 'FAIL');
  process.exit(red ? 1 : 0);
}

if (require.main === module) main();
module.exports = { run };
