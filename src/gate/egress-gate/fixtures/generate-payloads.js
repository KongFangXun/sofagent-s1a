#!/usr/bin/env node
'use strict';

/**
 * RP-17 M1 · synthetic 五类证件号夹具生成器（E1 dev-pass）。
 * 固定种子 PRNG（种子标识 `rp17-m0-synthetic-v1`），结果可复算；每条生成后经
 * `sanitize/types.js` 复核：命中类型须与标称类别一致、校验位通过。
 * 全部标 synthetic / dev-pass；不含真实证件号 / 真实个人信息，不冒充 site-pass。
 *
 * 用法：`node src/gate/egress-gate/fixtures/generate-payloads.js`
 * 产出 `payloads-1000.json`：id / case / email / card / phone 各 200 条。
 */

const fs = require('node:fs');
const path = require('node:path');
const types = require('../../sanitize/types');

const SEED_TAG = 'rp17-m0-synthetic-v1';
const TENANT = 'synthetic-tenant';
const PER_CLASS = 200;

/** 字符串种子 → 32 位整数 / string seed to int32 */
function seedToInt(tag) {
  let h = 2166136261;
  for (let i = 0; i < tag.length; i += 1) {
    h ^= tag.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32 / deterministic PRNG */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rnd = (rand, min, max) => min + Math.floor(rand() * (max - min + 1));
const digit = (rand) => String(rnd(rand, 0, 9));
const digits = (rand, n) => Array.from({ length: n }, () => digit(rand)).join('');

/** GB 11643 身份证：17 位随机 + 校验位复算 */
function makeId(rand) {
  const body = digits(rand, 17);
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(body[i]) * weights[i];
  return body + codes[sum % 11];
}

/** Luhn 银行卡：len-1 位随机 + Luhn 校验位 */
function makeCard(rand) {
  // 固定 16 位：17/18 位会被 ID_RE 先认领为「校验失败疑似」，卡片区间不再参与后续匹配
  const len = 16;
  const base = digits(rand, len - 1);
  let sum = 0;
  let double = true;
  for (let i = base.length - 1; i >= 0; i -= 1) {
    let d = Number(base[i]);
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    double = !double;
  }
  const check = (10 - (sum % 10)) % 10;
  return base + String(check);
}

function makeEmail(rand) {
  const letters = 'abcdefghjkmnpqrstuvwxyz';
  const local = letters[rnd(rand, 0, letters.length - 1)] + digits(rand, rnd(rand, 2, 6));
  const domain = `mail${rnd(rand, 10, 999)}.example.com`;
  return `${local}@${domain}`;
}

function makeCase(rand) {
  const year = rnd(rand, 1990, 2026);
  return `（${year}）第${rnd(rand, 1000, 99999)}号`;
}

function makePhone(rand) {
  return `1${rnd(rand, 3, 9)}${digits(rand, 9)}`;
}

const WRAP = {
  id: (v) => `客户档案：身份证号 ${v}，请核对留档。`,
  case: (v) => `案卷编号 ${v}，材料已归档。`,
  email: (v) => `联系邮箱 ${v}，请回函确认。`,
  card: (v) => `结算卡号 ${v}，尾号核对一致。`,
  phone: (v) => `联系电话 ${v}，工作时间拨打。`,
};

function generate() {
  const rand = mulberry32(seedToInt(SEED_TAG));
  const makers = { id: makeId, case: makeCase, email: makeEmail, card: makeCard, phone: makePhone };
  const items = [];
  for (const [klass, make] of Object.entries(makers)) {
    for (let i = 0; i < PER_CLASS; i += 1) {
      const value = make(rand);
      const text = WRAP[klass](value);
      const hits = types.detect(text).hits;
      const hit = hits.find((h) => h.type === klass);
      if (!hit) throw new Error(`夹具自检未命中 ${klass}: ${value}`);
      items.push({
        fixture_id: `${klass}-${String(i + 1).padStart(4, '0')}`,
        class: klass,
        tenant: TENANT,
        target: 'dev-target',
        purpose: 'dev-pass',
        text,
        source: 'synthetic',
        level: 'dev-pass',
      });
    }
  }
  return {
    _meta: {
      level: 'dev-pass',
      source: 'synthetic',
      seed_tag: SEED_TAG,
      seed_value: seedToInt(SEED_TAG),
      counts: { id: PER_CLASS, case: PER_CLASS, email: PER_CLASS, card: PER_CLASS, phone: PER_CLASS },
      total: PER_CLASS * 5,
      note: 'synthetic 夹具；非真实证件号 / 个人信息，不冒充 site-pass',
    },
    items,
  };
}

if (require.main === module) {
  const out = generate();
  const file = path.join(__dirname, 'payloads-1000.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log(`payloads-1000: ${out.items.length} 条（各 ${PER_CLASS}）· seed=${SEED_TAG}`);
}

module.exports = { generate, SEED_TAG, TENANT };
