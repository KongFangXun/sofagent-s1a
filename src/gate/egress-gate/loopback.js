'use strict';

/**
 * 回环白名单严格校验（RP-17 M3 · S2-M3-02 收紧）。
 *
 * 口径（安全优先，仅放行字面回环）：
 *  - 协议必须 http:/https:；带 userinfo（`http://user@host`）一律拒；
 *  - host 仅接受：
 *    · 字面 `localhost`（WHATWG URL 已归一为小写）；
 *    · IPv4 `127.0.0.0/8`：四段纯数字、各段 0–255、首段 127（拒绝含域部分的
 *      DNS 标签，如 `127.0.0.1.nip.io` / `127.example.com`）；
 *    · IPv6 仅 `::1`（含方括号 `[::1]`）；其余 IPv6（含 `::ffff:127.0.0.1` 映射态）拒；
 *  - 尾点名（`localhost.`）、非数字段、十六进制/八进制在 WHATWG URL 归一后再按上段校验；
 *    `0x7f000001` / 十进制 `2130706433` / 八进制 `0177.0.0.1` 经归一落 `127.0.0.1`，放行正确；
 *  - 坏 URL / 非本机不求值，调用方回退纯规则，不触网。
 *
 * rewrite.js（本地改写层端点闸）与 client.js（Gate 服务基址闸）共用本件，避免两套口径。
 */

const { URL } = require('node:url');

/** IPv4 四段纯数字（归一后形式）/ dotted-decimal IPv4 after URL normalization */
const IPV4_OCTETS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** host 是否字面回环；入参已剥方括号 / loopback host after bracket strip */
function isLoopbackHost(hostname) {
  const host = String(hostname || '');
  if (host === 'localhost' || host === '::1') return true;
  const m = IPV4_OCTETS.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o < 0 || o > 255)) return false;
  return octets[0] === 127;
}

/**
 * 严格回环闸：合法 URL 且 host ∈ 回环字面量；否则不求值。
 * @returns {{ok:boolean, reason:string, target?:URL}}
 */
function checkLoopbackUrl(text) {
  let target;
  try {
    target = new URL(String(text));
  } catch {
    return { ok: false, reason: 'bad-url' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, reason: 'protocol-not-local' };
  }
  // userinfo 非空 ⇒ 拒绝（凭据混入 host 判定面）
  if (target.username !== '' || target.password !== '') {
    return { ok: false, reason: 'endpoint-userinfo' };
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (!isLoopbackHost(host)) {
    return { ok: false, reason: 'endpoint-not-loopback' };
  }
  return { ok: true, target };
}

/** 布尔口径：基址是否本机回环 / boolean loopback check */
function isLocalUrl(text) {
  return checkLoopbackUrl(text).ok;
}

module.exports = { checkLoopbackUrl, isLocalUrl, isLoopbackHost };
