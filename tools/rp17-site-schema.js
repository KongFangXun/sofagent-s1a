#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · site-pass 输入 schema 校验器（V-1 对象表 / V-2 样本集；零第三方依赖）。
 *
 * 用途：站点填文件后，先校验形状 / 版本 / 类别覆盖；坏件明确报错非零退出，不让坏输入
 * 混进 site-pass 报告。校验只看形状与字段，不做语义模型推断，不生成业务答案。
 *
 * CLI：
 *   node tools/rp17-site-schema.js --objects <对象表.json> --samples <样本集.json>
 * 退出码 0 = 两件均过；1 = 有坏件；2 = 参数 / 读取失败。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const objects = require(path.join(__dirname, '..', 'src', 'gate', 'egress-gate', 'objects'));

const BANDS = ['local', 'strip', 'summarize', 'block'];
const SAMPLE_SECTIONS = ['bands', 'reverse_match', 'injection', 'cross_tenant', 'negative'];

/** 读文件；不可读抛错 */
function readJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  return { raw: text, parsed: JSON.parse(text) };
}

/** 文件 sha256 + 大小摘要（不回显内容） */
function fileDigest(file) {
  const text = fs.readFileSync(file, 'utf8');
  return {
    path: path.basename(file),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    bytes: Buffer.byteLength(text),
  };
}

/** 校验对象表（复用 objects.normalizeTable 收口坏态）；返回摘要 */
function validateObjectTable(raw) {
  let t;
  try {
    t = objects.normalizeTable(raw, 'site-objects');
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).split('\n')[0], summary: null };
  }
  const classes = t.entries.map((e) => e.class);
  return {
    ok: true,
    reason: '',
    summary: {
      tableVersion: t.tableVersion,
      effectiveAt: t.effectiveAt,
      source: t.source,
      entries: t.entries.length,
      classes,
      archivedVersions: t.archivedVersions.length,
    },
  };
}

/** 单条样本字段校验 */
function checkItem(item, section, index) {
  if (!item || typeof item !== 'object') throw new Error(`${section}[${index}] 不是对象`);
  for (const key of ['fixture_id', 'kind', 'text']) {
    if (typeof item[key] !== 'string' || item[key].trim() === '') {
      throw new Error(`${section}[${index}] 缺 ${key}`);
    }
  }
  if (item.expect_band !== undefined && !BANDS.includes(item.expect_band)) {
    throw new Error(`${section}[${index}] expect_band=${item.expect_band} 不在 ${BANDS.join('/')}`);
  }
  return null;
}

/** 校验样本集；返回类别覆盖摘要 */
function validateSampleSet(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: '样本集须为对象', summary: null };
  }
  if (typeof raw.tenant !== 'string' || raw.tenant.trim() === '') {
    return { ok: false, reason: '样本集缺 tenant（非空字符串）', summary: null };
  }
  const summary = { tenant: raw.tenant, sections: {}, total: 0 };
  try {
    // bands 为四档对象：{ local: [], strip: [], summarize: [], block: [] }
    const bands = raw.bands;
    if (!bands || typeof bands !== 'object' || Array.isArray(bands)) throw new Error('样本集缺 bands 段（四档对象）');
    for (const band of BANDS) {
      const arr = bands[band];
      if (!Array.isArray(arr) || arr.length === 0) throw new Error(`样本集 bands.${band} 为空（四档须各覆盖 ≥1）`);
      arr.forEach((item, i) => checkItem(item, `bands.${band}`, i));
      summary.sections[`bands.${band}`] = arr.length;
      summary.total += arr.length;
    }
    for (const section of ['reverse_match', 'injection', 'cross_tenant', 'negative']) {
      const val = raw[section];
      if (!Array.isArray(val)) throw new Error(`样本集缺数组段 ${section}`);
      val.forEach((item, i) => checkItem(item, section, i));
      summary.sections[section] = val.length;
      summary.total += val.length;
    }
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).split('\n')[0], summary };
  }
  return { ok: true, reason: '', summary };
}

/** 批量校验站点目录输入；返回报告对象（含 digest / 摘要 / 逐项结论） */
function validateSiteInputs({ objectsFile, samplesFile }) {
  const report = { objects: null, samples: null, ok: false };
  if (objectsFile) {
    try {
      const { parsed } = readJson(objectsFile);
      report.objects = { digest: fileDigest(objectsFile), ...validateObjectTable(parsed) };
    } catch (err) {
      report.objects = { ok: false, reason: `对象表读取 / 校验失败：${String(err.message || err).split('\n')[0]}` };
    }
  }
  if (samplesFile) {
    try {
      const { parsed } = readJson(samplesFile);
      report.samples = { digest: fileDigest(samplesFile), ...validateSampleSet(parsed) };
    } catch (err) {
      report.samples = { ok: false, reason: `样本集读取 / 校验失败：${String(err.message || err).split('\n')[0]}` };
    }
  }
  report.ok = (!objectsFile || (report.objects && report.objects.ok))
    && (!samplesFile || (report.samples && report.samples.ok));
  return report;
}

function parseArgs(argv) {
  const out = { objects: null, samples: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--objects') out.objects = argv[++i];
    else if (argv[i] === '--samples') out.samples = argv[++i];
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.objects && !args.samples) {
    console.error('用法：node tools/rp17-site-schema.js --objects <file> --samples <file>');
    process.exit(2);
  }
  const report = validateSiteInputs({ objectsFile: args.objects, samplesFile: args.samples });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = { validateObjectTable, validateSampleSet, validateSiteInputs, fileDigest, BANDS, SAMPLE_SECTIONS };
