#!/usr/bin/env node
'use strict';

/**
 * RP-26 K-01 · remote 协议闸回环例外复验（纯函数 / 桩，不联网、不落真实 key）。
 * 口径：https: 一律放行；http: 仅 127.0.0.1 / localhost / ::1 放行；其余 http 拒 DECIDER_URL_INSECURE。
 * 桩拦子进程，.invalid / 回环端点均不触真实网络；闸放行后桩才被调一次。
 */

const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;

function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 桩装 spawnSync 后重载 remote；返回新实例与子进程调用记录（无真实子进程 / 网络） */
function stubbedRemote() {
  const calls = [];
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'node:child_process') return { spawnSync: (...args) => {
      calls.push(args);
      return {
        status: 0,
        stdout: JSON.stringify({
          model: 'mock-remote', energy: 0.4,
          preview: [{ candidate: 'local', weight: 0.6 }],
          answers: { q0: { type: 'noul', noul: 0.5, probabilities: { yes: 0.5, no: 0.5 } } },
        }),
        stderr: '',
      };
    } };
    return origLoad.call(this, request, ...rest);
  };
  const remotePath = require.resolve(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'));
  delete require.cache[remotePath];
  const fresh = require(remotePath);
  Module._load = origLoad;
  return { fresh, calls };
}

const NOUL_ASK = { criterionId: 'c.noul', primitive: 'noul', candidates: ['yes', 'no'], question: '是否由本地处理？' };
const baseEnv = { S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: 'fixture-key-xxxx', S1A_GATE_PROVIDER: 'moark' };

function allowed(url) {
  const { fresh, calls } = stubbedRemote();
  fresh.decide(NOUL_ASK, { ...baseEnv, S1A_DECIDER_URL: url });
  assert.equal(calls.length, 1);
}

function rejected(url) {
  const { fresh, calls } = stubbedRemote();
  assert.throws(
    () => fresh.decide(NOUL_ASK, { ...baseEnv, S1A_DECIDER_URL: url }),
    (e) => e.code === 'DECIDER_URL_INSECURE',
  );
  assert.equal(calls.length, 0);
}

check('http://127.0.0.1:13099/v1/systemone 过闸', () => allowed('http://127.0.0.1:13099/v1/systemone'));
check('http://localhost:13099/v1/systemone 过闸', () => allowed('http://localhost:13099/v1/systemone'));
check('http://[::1]:13099/v1/systemone 过闸', () => allowed('http://[::1]:13099/v1/systemone'));
check('http://ai.gitee.com/v1/systemone 仍拒 DECIDER_URL_INSECURE', () => rejected('http://ai.gitee.com/v1/systemone'));
check('http://127.0.0.2:13099/v1/systemone 拒', () => rejected('http://127.0.0.2:13099/v1/systemone'));
check('https://example.com/v1/systemone 仍放行', () => allowed('https://example.com/v1/systemone'));

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
