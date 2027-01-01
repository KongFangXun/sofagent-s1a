#!/usr/bin/env node
'use strict';
/**
 * RP-17 M8 · E7 真机基线复跑脚本（#6；site 复跑命令 / 报告模板）。
 *
 * 口径（D7 / E7）：固定硬件 profile 采集 → 预热 → n 轮 × rounds 顺序请求；
 * 拆分读数：HTTP 端到端 / seal 留痕（直接调用）/ Gate 判定 in-process。
 * 夹具 synthetic、stub 判定件；本机数字仅 dev-stub，**不记真机基线**；真机 3B/35B
 * 权重与硬件读数 site-pass pending，站点注入后复跑本命令。
 *
 * 用法：
 *   node tools/rp17-e7-benchmark.js [--n 500] [--rounds 3] [--warmup 50] [--out report.json] [--mode serve|cli]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'src', 'gate', 'egress-gate');
const FIX = path.join(GATE, 'fixtures');
const SEAL_BIN = path.resolve(ROOT, '..', 'sofagent-seal', 'dist', 'cli.js');

const { runServer } = require(path.join(GATE, 'service'));
const { judge } = require(path.join(GATE, 'judge'));
const seal = require(path.join(GATE, 'seal'));

const INPUT = { tenant: 'synthetic-tenant', payload: '请整理本周会议纪要，列出待办事项与责任人。', target: 'dev', purpose: 'e7-bench' };
const ANS = {
  noul: { noul: 0.12 },
  choice: { choice: { local: 0.7, strip: 0.1, summarize: 0.1, block: 0.1 } },
  score: { score: { risk: 0.1 } },
};

function decideFrom(answers) {
  return (criterion) => {
    const a = answers[criterion.primitive];
    return { provider: 'stub', dist: a, weightsSha: 'bench' };
  };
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

/** 固定硬件 / 运行环境 profile（不采集业务数据） */
function hardwareProfile() {
  const cpus = os.cpus() || [];
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0] ? cpus[0].model : null,
    cpuCount: cpus.length,
    cpuSpeedMHz: cpus[0] ? cpus[0].speed : null,
    totalMemMB: Math.round(os.totalmem() / 1024 / 1024),
    loadavg: os.loadavg().map((x) => Number(x.toFixed(2))),
  };
}

function pct(sorted, q) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((q / 100) * sorted.length));
  return sorted[idx];
}
function stats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: +pct(sorted, 50).toFixed(2),
    p95: +pct(sorted, 95).toFixed(2),
    p99: +pct(sorted, 99).toFixed(2),
    max: +(sorted[sorted.length - 1] || 0).toFixed(2),
  };
}

function parseArgs(argv) {
  const out = { n: 500, rounds: 3, warmup: 50, out: null, mode: 'serve' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--n') out.n = Number(argv[++i]);
    else if (argv[i] === '--rounds') out.rounds = Number(argv[++i]);
    else if (argv[i] === '--warmup') out.warmup = Number(argv[++i]);
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--mode') out.mode = argv[++i];
  }
  return out;
}

async function httpPost(base) {
  const t0 = performance.now();
  const res = await fetch(`${base}/egress`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(INPUT), signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { ms: performance.now() - t0, status: res.status, band: json && json.band, recorded: json && json.seal && json.seal.recorded };
}

async function runMode(mode, opts) {
  const trailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp17-m8-bench-'));
  const env = baseEnv({
    S1A_GATE_PORT: '18331',
    S1A_GATE_SEAL_BIN: SEAL_BIN,
    S1A_GATE_SEAL_CWD: trailDir,
    S1A_GATE_SEAL_SERVE: mode === 'serve' ? '1' : '0',
  });
  const { server, port } = await runServer(env, { decide: decideFrom(ANS) });
  const base = `http://127.0.0.1:${port}`;

  for (let i = 0; i < opts.warmup; i += 1) await httpPost(base);

  const e2e = []; let fails = 0;
  for (let r = 0; r < opts.rounds; r += 1) {
    for (let i = 0; i < opts.n; i += 1) {
      const m = await httpPost(base);
      e2e.push(m.ms);
      if (m.status !== 200 || !m.recorded) fails += 1;
    }
  }

  const sealT = []; const judgeT = [];
  for (let r = 0; r < opts.rounds; r += 1) {
    for (let i = 0; i < Math.min(300, opts.n); i += 1) {
      const j0 = performance.now();
      judge(INPUT, env, { decide: decideFrom(ANS) });
      judgeT.push(performance.now() - j0);
      const ev = { trace_id: `gtrace-bench-${r}-${i}`, band: 'local' };
      const s0 = performance.now();
      if (mode === 'serve') await seal.recordGateEventAsync({ env, input: INPUT, result: ev });
      else seal.recordGateEvent({ env, input: INPUT, result: ev });
      sealT.push(performance.now() - s0);
    }
  }

  seal.closeServe();
  await new Promise((res) => server.close(res));
  return { mode, e2e: stats(e2e), seal: stats(sealT), judge: stats(judgeT), fails, trailDir };
}

function markdownSummary(report) {
  const lines = ['# E7 基线复跑报告（dev-stub · 非真机基线）', '', `- 硬件 profile：${JSON.stringify(report.hardware)}`, ''];
  for (const r of report.modes) {
    lines.push(`## ${r.mode}（fails=${r.fails}）`);
    lines.push(`- e2e  : ${JSON.stringify(r.e2e)}`);
    lines.push(`- seal : ${JSON.stringify(r.seal)}`);
    lines.push(`- judge: ${JSON.stringify(r.judge)}`);
  }
  lines.push('', '> 本机 synthetic/stub 读数；真机 3B/35B 权重、硬件基线与 P95 site-pass pending。');
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const modes = opts.mode ? [opts.mode] : ['serve', 'cli'];
  const modesOut = [];
  for (const mode of modes) modesOut.push(await runMode(mode, opts));
  const report = {
    generatedAt: new Date().toISOString(),
    note: 'dev-stub synthetic；不记真机基线；真机权重 / 硬件 / P95 site-pass pending',
    hardware: hardwareProfile(),
    params: { n: opts.n, rounds: opts.rounds, warmup: opts.warmup },
    modes: modesOut,
  };
  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
    fs.writeFileSync(opts.out.replace(/\.json$/, '.md'), markdownSummary(report));
  }
  console.log(markdownSummary(report));
  if (opts.out) console.log('written:', opts.out);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { hardwareProfile, stats };
