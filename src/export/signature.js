'use strict';

/**
 * 发布侧非对称签名 / 验签（Ed25519，node:crypto 自守）。
 * 导出侧 `S1A_EXPORT_SIGN_KEY` 签 manifest 摘要落 `manifest.sig`；导入侧 `S1A_EXPORT_VERIFY_KEY`
 * 按三分口径处置：(a) 已设且非空 ⇒ 严格验签（缺签 / 摘要不符 / 跨包 sig / 非法 PEM 全拒）；
 * (b) 已设但空串或纯空白 ⇒ 配置损坏，rc≠0，不回落未配置态；(c) 未设 ⇒ 默认拒绝未签名包，
 * 仅字符串字面 `S1A_EXPORT_ALLOW_UNSIGNED='1'` 才回到既有包内自洽校验。
 * 签名件带 `keyid`（签发公钥 SPKI DER sha256 短指纹）；验签时携带的 keyid 必须与验签公钥一致。
 * Release-side Ed25519 sign/verify (self-hosted over node:crypto). The verify side has three
 * modes: (a) configured and non-blank ⇒ strict verification; (b) set but empty/whitespace ⇒
 * configuration corruption, never a fallback to unconfigured; (c) absent ⇒ unsigned bundles
 * refused by default, admitted only under the string-literal `S1A_EXPORT_ALLOW_UNSIGNED='1'` waiver.
 * The sig artefact carries a `keyid` (short SPKI DER sha256 fingerprint); a carried keyid must
 * match the verify key.
 */

const crypto = require('node:crypto');

/** 解出 env 里的 PEM（允许字面 `\n` 换行转义）/ decode a PEM carried in an env var */
function parsePem(text) {
  return String(text || '').replace(/\\n/g, '\n').trim();
}

/** 取环境变量原始值（区分「未设」与「设了空串」）/ raw env value; unset and blank differ */
function rawEnv(env, name) {
  if (!env) return undefined;
  return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
}

/**
 * 钥三态：`configured`（非空 PEM）/ `blank`（设了但空或纯空白）/ `absent`（未设）。
 * Key state: configured, blank (set but empty/whitespace) or absent (not set).
 */
function keyState(env, name) {
  const raw = rawEnv(env, name);
  if (raw === undefined) return { mode: 'absent', key: '' };
  const key = parsePem(raw);
  if (key === '') return { mode: 'blank', key: '' };
  return { mode: 'configured', key };
}

/**
 * 未签名包豁免：仅字符串字面 `'1'` 开启；number / boolean / object / null / `0` /
 * 其他值 / 未设一律视为未开启（不做宽松 coercion）。
 * Waiver on only for the string literal `'1'`; any non-string or other value stays off,
 * no loose coercion.
 */
function allowUnsigned(env) {
  const v = rawEnv(env, 'S1A_EXPORT_ALLOW_UNSIGNED');
  return typeof v === 'string' && v === '1';
}

/** 公钥 SPKI DER 的 sha256 指纹短码（keyid，16 hex ≈ 64 bit）/ SPKI DER sha256 short fingerprint */
function keyFingerprint(keyObject) {
  const der = keyObject.export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

/** 签 manifest 字节，返回签名件对象（含签发公钥指纹 keyid）/ sign bytes, return sig artefact with keyid */
function signManifest(manifestText, signKey) {
  const bytes = Buffer.from(manifestText, 'utf8');
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey({ key: parsePem(signKey), format: 'pem' });
  } catch {
    throw new Error('manifest sign key invalid');
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const signature = crypto.sign(null, bytes, privateKey);
  return {
    alg: 'ed25519',
    keyid: keyFingerprint(publicKey),
    digest: crypto.createHash('sha256').update(bytes).digest('hex'),
    signature: signature.toString('base64'),
  };
}

/**
 * 验签：摘要与 manifest 字节一致且 Ed25519 签名有效；任一不过抛错。
 * Verify: digest matches the manifest bytes and the Ed25519 signature is valid; throw otherwise.
 */
function verifyManifest(manifestBytes, sig, verifyKey) {
  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: parsePem(verifyKey), format: 'pem' });
  } catch {
    throw new Error('manifest signature key invalid');
  }
  // keyid 三态 fail-closed：字段缺失（旧格式）兼容接受；非空字符串必须等于验签公钥指纹；
  // 其余任何形态（null / 空串 / 空白串 / number / boolean / object / array）一律拒，不回落旧路径。
  // Three-way, fail-closed: absent field is accepted (legacy); a non-empty string must match the
  // verify-key fingerprint; any other shape is rejected outright, never a legacy fallback.
  const kid = sig.keyid;
  if (kid === undefined) {
    // legacy sig without keyid: verify key remains the sole trust anchor
  } else if (typeof kid === 'string' && kid.trim() !== '') {
    if (kid !== keyFingerprint(publicKey)) throw new Error('manifest signature keyid mismatch');
  } else {
    throw new Error('manifest signature keyid invalid');
  }
  let signature;
  try {
    signature = Buffer.from(sig.signature, 'base64');
  } catch {
    throw new Error('manifest signature invalid: manifest.sig');
  }
  const digest = crypto.createHash('sha256').update(manifestBytes).digest('hex');
  if (digest !== sig.digest) throw new Error('manifest signature digest mismatch');
  const ok = crypto.verify(null, manifestBytes, publicKey, signature);
  if (!ok) throw new Error('manifest signature invalid');
}

module.exports = { signManifest, verifyManifest, parsePem, keyState, allowUnsigned, keyFingerprint };
