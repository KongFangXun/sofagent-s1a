'use strict';

/**
 * Seal 常驻留痕客户端（RP-17 M7 · E7）：一个长驻 `seal record --serve` 子进程，
 * NDJSON 请求/回执单行交换，替代每请求 `spawnSync` 冷启动 Node 的开销。
 *
 * 硬线（与纯 CLI 路径同口径，不弱化留痕）：
 *  - 子进程 env 仍走白名单（CHILD_ENV_KEYS，不透传业务 key）；
 *  - 单写者 FIFO：请求按写入顺序排队，回执按请求 id 配对兑现；子进程崩溃 / 超时 / 回执不可解析
 *    ⇒ 抛 ChannelError，由上层回退纯 CLI 一次性留痕；仍失败按 fail-closed 收口；
 *  - 不写本地日志冒充真链；不在本件拼业务答案；事件闭集自检由调用件完成。
 *
 * 配对纪律（S2-M7-01 加固）：每请求生成信封层 `id`（不进事件对象、不进 EVENT_KEYS 闭集），
 * 回执原样回显；stdout 处理器按 id 兑现。超时摘除后迟到 / 错位回执带的 id 在队列中找不到归属，
 * 直接丢弃，绝不误配给下一条在途请求；旧版不回显 id 的子进程仍按 FIFO 兜底兼容。
 *
 * 通道级失败（进程起不来 / 死掉 / 超时 / 坏回执）与业务级拒记（封存 code=2 / 校验 code=1）
 * 分开：业务回执原样返回 `{recorded:false, code, reason}`，不触发 CLI 回退。
 */

const { spawn } = require('node:child_process');

/** 通道级错误：上层据此回退纯 CLI；消息不含 key / 响应原文 */
class ChannelError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'ChannelError';
    this.reason = reason || null;
  }
}

/** 单例子进程状态；进程级懒起，签名变更（bin/cwd/白名单 env 集合）时重建 */
let child = null;
let pending = []; // { id, resolve, reject, timer }
let buffer = '';
let deadReason = null;
let nextId = 0;

function childSignature(bin, cwd, childEnv) {
  return [bin, cwd, Object.keys(childEnv).sort().map((k) => `${k}=${childEnv[k]}`).join('|')].join('##');
}

function detach(p) {
  if (p && p.timer) clearTimeout(p.timer);
}

function rejectAll(err) {
  const queue = pending;
  pending = [];
  for (const p of queue) { detach(p); p.reject(err); }
}

/** 按 id 在队列中定位条目；找不到返回 -1（迟到 / 错位回执的孤儿 id） */
function findById(id) {
  return pending.findIndex((p) => p.id === id);
}

function startChild(bin, cwd, childEnv, timeoutMs) {
  const childProc = spawn(process.execPath, [bin, 'record', '--serve'], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(cwd !== '' ? { cwd } : {}),
  });
  let stderrTail = '';
  childProc.stderr.setEncoding('utf8');
  childProc.stderr.on('data', (d) => {
    const lines = String(d).trim().split('\n');
    stderrTail = lines[lines.length - 1] || stderrTail;
  });

  childProc.stdout.setEncoding('utf8');
  childProc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line === '') continue;
      let doc;
      try { doc = JSON.parse(line); } catch {
        pending.shift()?.reject(new ChannelError('seal serve 回执不可解析', stderrTail));
        continue;
      }
      let entry;
      if (doc && typeof doc === 'object' && doc.id !== undefined) {
        // 协议配对：按回执 id 找归属；孤儿（迟到 / 错位 / 已超时摘除）丢弃，不误配
        const idx = findById(doc.id);
        if (idx < 0) continue;
        entry = pending.splice(idx, 1)[0];
      } else {
        // 旧版子进程不回显 id：FIFO 兜底兼容
        entry = pending.shift();
      }
      if (!entry) continue;
      detach(entry);
      entry.resolve(doc);
    }
  });

  // 归属守卫：旧子进程的 close/error 事件可能延迟到达；仅当它仍是当前会话时
  // 才作用于共享状态（否则会误杀已替换的新会话，导致晚到回执被丢弃、重复回退 CLI）。
  const onDead = (reason) => {
    if (child && child.proc !== childProc) return;
    deadReason = reason;
    rejectAll(new ChannelError(reason));
    child = null; // 下次调用重建；本次调用由上层回退纯 CLI
  };
  childProc.stdin.on('error', () => onDead('seal serve 子进程 stdin 写入失败（通道已断）'));
  childProc.on('close', (code) => onDead(`seal serve 子进程退出（code=${code}${stderrTail ? `: ${stderrTail}` : ''}）`));
  childProc.on('error', (err) => onDead(`seal serve 子进程启动失败：${String(err && err.message || err)}`));

  return { proc: childProc, timeoutMs };
}

/**
 * 经常驻通道落一条事件。
 * @param {object} event seal 事件对象（闭集键，调用件自检）
 * @param {{env:object, bin:string, cwd:string, timeoutMs:number}} opts
 * @returns {Promise<{recorded:boolean, code:string, seq:(number|null), reason?:string}>}
 * @throws {ChannelError} 通道级失败，上层回退纯 CLI
 */
async function recordServe(event, opts) {
  const { bin, cwd, childEnv, timeoutMs } = opts;
  if (!child || child.signature !== childSignature(bin, cwd, childEnv)) {
    if (child) { try { child.proc.kill(); } catch { /* 已退出 */ } }
    deadReason = null;
    child = { signature: childSignature(bin, cwd, childEnv), ...startChild(bin, cwd, childEnv, timeoutMs) };
  }
  if (deadReason) throw new ChannelError(deadReason);

  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      const idx = pending.findIndex((p) => p.timer === timer);
      if (idx >= 0) pending.splice(idx, 1);
      reject(new ChannelError(`seal serve 留痕超时（${timeoutMs}ms）`));
    }, timeoutMs);
    const entry = { id, resolve, reject, timer };
    pending.push(entry);
    let written;
    try {
      written = child.proc.stdin.write(`${JSON.stringify({ id, event, ...(cwd !== '' ? { cwd } : {}) })}\n`);
    } catch (err) {
      clearTimeout(timer);
      pending.splice(pending.indexOf(entry), 1);
      reject(new ChannelError('seal serve 写入失败', String(err && err.message || err)));
      return;
    }
    if (!written) { /* 背压：待 drain 后下一条；FIFO 队列仍保序 */ }
  }).then((doc) => {
    if (doc && doc.ok === true) return { recorded: true, code: 'ok', seq: doc.seq ?? null };
    const code = doc && doc.code === 2 ? 'SEAL_RC_2' : 'SEAL_RC_1';
    return { recorded: false, code, reason: String((doc && doc.error) || 'seal serve 回执 ok=false') };
  });
}

/** 关闭常驻子进程（测试 / 退出收口用）；不影响纯 CLI 路径。
 * 先 reject 残留 pending 并清其 timer（detach 摘定时器），再 kill 子进程、清空状态，
 * 避免退出路径上悬挂定时器 / 句柄泄漏；残留 Promise 以通道级错误收口（fail-closed）。 */
function closeServe() {
  rejectAll(new ChannelError('seal serve 已关闭（测试/退出收口）'));
  if (child) { try { child.proc.kill(); } catch { /* 已退出 */ } }
  child = null;
  buffer = '';
  deadReason = null;
}

module.exports = { recordServe, closeServe, ChannelError };
