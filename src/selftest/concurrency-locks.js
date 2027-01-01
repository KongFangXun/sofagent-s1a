'use strict';

/**
 * B 组的并发写锁 B43（经 `dist-locks` 的 spread 链进 B 组，实现单独一份以免单文件过 300 行）。
 * The B-group concurrency lock B43, wired through dist-locks so neither file crosses 300 lines.
 *
 * 为什么要有这条锁：`createTask` 的幂等是「先 SELECT 后 INSERT」。同幂等键的两个进程同时进来，
 * 都 SELECT 不到、都去 INSERT，后者撞 UNIQUE——此前 `openDb` 不设 `busy_timeout`（SQLite 缺省 0，
 * 一撞锁立即抛），第二进程拿到的是 `SQLITE_BUSY` 而非「已存在」。调用方分不清「重复请求」和「库崩了」。
 * 独立审查实测 5 次：3 次 BUSY、2 次正常幂等。
 * Why: idempotency is SELECT-then-INSERT. With the default busy timeout of 0, the second of two
 * concurrent writers on one key got SQLITE_BUSY instead of `inserted: false`, so callers could not
 * tell a duplicate request from a broken database.
 *
 * 口径：两个**真进程**（各自独立连接）同键并发建任务，恰一个 `inserted=true`、一个 `inserted=false`
 * 且 id 相同，零 `SQLITE_BUSY`。同进程的 better-sqlite3 是同步 API 跑不出并发；runner 也是同步的，
 * 故本锁 `spawnSync` 一个 wrapper，wrapper 内部 fork 两个孙进程并发并等它们都退出，把结果打回 stdout。
 * （实测：主线程 `Atomics.wait` 轮询会让 libuv 停摆——子进程写完文件 close 事件也派发不到。）
 * Two real processes race on one key: one insert, one same-id idempotent hit, no BUSY.
 *
 * 发令同步（R16 加固）：旧版孙进程只轮询一个发令文件，而该文件路径挂在从未赋值的 `PROBE_GO`
 * 环境变量上——发令闸实际失效，两个孙进程各等满自身超时后才撞库，启动抖动直接变成先后错位；
 * 全链负载下偶发一轮零插入。现改为就绪握手：孙进程先把模块装载完、写就绪标记；wrapper 轮询到
 * 双就绪才写发令文件，把启动抖动排除在竞争窗口之外。断言口径不变（same_id 仍真校验），产品码
 * 语义不动；测试侧超时按负载放宽。
 * Go-gate synchronization (R16): the old gate file hung off an unset `PROBE_GO`, so the racers
 * timed out on their own before contending; the race window thus absorbed spawn jitter and flaked
 * under full-chain load. A ready handshake now removes startup jitter from the window; assertions
 * and product semantics are unchanged, test-side timeouts are relaxed for load.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const f = require('./fixtures');

const ROOT = path.join(__dirname, '..', '..');

/** 孙进程：模块先装载完，写就绪标记，等发令文件出现再建任务 / the grandchild: load modules, signal ready, wait for go, then create */
const GRANDCHILD = `
const fs = require('node:fs');
const path = require('node:path');
const t0 = Date.now();
const w = require(path.join(process.cwd(), 'src', 'task-writer'));
// 就绪握手：模块已装载、即将卡在发令闸口，通知 wrapper 两个孙进程都到齐再同时发令。
// Ready handshake: modules loaded, about to block on go; the wrapper releases both together.
fs.writeFileSync(process.env.PROBE_READY, 'ready');
while (!fs.existsSync(process.env.PROBE_GO) && Date.now() - t0 < 10000) { /* 两个孙进程同一刻起跑 */ }
if (!fs.existsSync(process.env.PROBE_GO)) {
  process.stdout.write(JSON.stringify({ ok: false, code: 'GO_TIMEOUT', msg: 'go gate never arrived' }));
} else {
  try {
    const r = w.createTask({ env: process.env, tenantId: process.env.PROBE_TENANT, idempotencyKey: process.env.PROBE_KEY,
      domain: 'selftest', owner: 'u-race', payloadDigest: 'd', triggerId: 't' });
    process.stdout.write(JSON.stringify({ ok: true, inserted: r.inserted, id: r.id }));
  } catch (err) { process.stdout.write(JSON.stringify({ ok: false, code: err.code || '', msg: String(err.message).slice(0, 60) })); }
}
`;

/** wrapper：fork 两个孙进程并发，等双就绪再发令，都退出后把两行结果打回 / fork two racers, wait for both ready, release, emit both results */
const WRAPPER = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const home = process.env.S1A_HOME;
const go = path.join(home, 'go');
const ready = [path.join(home, 'ready-0'), path.join(home, 'ready-1')];
try { fs.unlinkSync(go); } catch {}
ready.forEach((r) => { try { fs.unlinkSync(r); } catch {} });
const code = fs.readFileSync(process.env.PROBE_GRANDCHILD, 'utf8');
const kids = ready.map((readyFile) => spawn(process.execPath, ['-e', code], {
  env: { ...process.env, PROBE_GO: go, PROBE_READY: readyFile },
  stdio: ['ignore', 'pipe', 'ignore'],
}));
const outs = [[], []];
kids.forEach((k, i) => k.stdout.on('data', (d) => { outs[i].push(d); }));
let done = 0;
// 双 close 后确定性收口：写出结果并退出；否则兜底看门狗定时器会把事件 loop 占住，
// 让 wrapper 空等到超时（旧版每轮都耗满看门狗时长）。
// Deterministic close after both racers exit: write results and exit; otherwise the
// watchdog timer keeps the loop alive and the wrapper idles until its timeout.
const finish = () => { process.stdout.write(outs.map((o) => o.join('')).join('\\n')); process.exit(0); };
kids.forEach((k) => k.on('close', () => { done += 1; if (done === 2) finish(); }));
// 失败路径回收：就绪闸 / 看门狗超时退出(3)前先杀掉孙进程，不靠孙进程自身发令超时兜底；
// 失败路径仅自检锁使用，产品写入门控不走这里。
// Failure-path reaping: on ready/watchdog timeout exit(3), kill the racers instead of
// relying on their own go-gate timeout. Failure paths live in this selftest only.
const killKids = () => { kids.forEach((k) => { try { k.kill(); } catch {} }); };
// 就绪握手：两个孙进程都写完就绪标记才发令，消除启动抖动造成的先后错位。
// Ready handshake: release only after both racers report ready, removing spawn-jitter skew.
const t0 = Date.now();
const readyTimer = setInterval(() => {
  if (ready.every((r) => fs.existsSync(r))) {
    clearInterval(readyTimer);
    fs.writeFileSync(go, 'go');
  } else if (Date.now() - t0 > 10000) {
    clearInterval(readyTimer);
    killKids();
    process.stderr.write('ready timeout');
    process.exit(3);
  }
}, 10);
const watchdog = setTimeout(() => { killKids(); process.stderr.write('wrapper timeout'); process.exit(3); }, 30000);
if (watchdog.unref) watchdog.unref();
`;

/**
 * B43 同幂等键并发 createTask：恰一个插入、一个幂等命中同 id、零 SQLITE_BUSY。
 * B43 two processes racing on one idempotency key: one insert, one same-id idempotent hit, no BUSY.
 */
function b43(check) {
  const env = f.mkHome();
  try {
    const grandchildFile = path.join(env.S1A_HOME, 'grandchild.js');
    require('node:fs').writeFileSync(grandchildFile, GRANDCHILD);
    const rounds = [];
    for (let i = 0; i < 5; i += 1) {
      const r = spawnSync(process.execPath, ['-e', WRAPPER], {
        cwd: ROOT,
        env: { ...process.env, ...env, PROBE_KEY: `race-${i}`, PROBE_TENANT: f.TENANT, PROBE_GRANDCHILD: grandchildFile },
        encoding: 'utf8',
        timeout: 45_000,
      });
      rounds.push(String(r.stdout || '').trim().split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return { ok: false, code: 'NO_OUTPUT', msg: String(r.stderr).slice(0, 60) }; };
      }));
    }
    const flat = rounds.flat();
    const perRound = rounds.map((pair) => ({
      ins: pair.filter((p) => p.ok && p.inserted === true).length,
      hit: pair.filter((p) => p.ok && p.inserted === false).length,
      sameId: pair.length === 2 && pair.every((p) => p.ok) && pair[0].id === pair[1].id,
    }));
    const busy = flat.filter((p) => !p.ok && /SQLITE_BUSY|database is locked/.test(p.code + p.msg)).length;
    const other = flat.filter((p) => !p.ok && !/SQLITE_BUSY|database is locked/.test(p.code + p.msg));
    const rows = f.readDb(env, (db) => db.prepare('SELECT count(*) AS n FROM tasks').get().n);

    const reading = `rounds=5/ins=${perRound.map((r) => r.ins).join('')}/hit=${perRound.map((r) => r.hit).join('')}/same_id=${perRound.every((r) => r.sameId)}/busy=${busy}/other_err=${other.length}/rows=${rows}`;
    const ok = perRound.every((r) => r.ins === 1 && r.hit === 1 && r.sameId) && busy === 0 && other.length === 0 && rows === 5;
    return check.finish(ok ? reading : `${reading} (expected ins=11111 hit=11111 same_id=true busy=0 rows=5)`, ok);
  } finally {
    f.rmHome(env);
  }
}

module.exports = [{ id: 'B43', run: b43 }];
