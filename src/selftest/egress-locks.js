'use strict';

/**
 * B 组的出域、后置门与第三方协议锁 B44 / B45 / B53–B55（经 `dist-locks.js` 的 spread 链登记进 B 组）。
 * The B-group egress, post-gate and third-party protocol locks B44/B45/B53–B55, wired through dist-locks.js.
 *
 * B44 为什么：第三方判定件的请求地址可配 `http:`，`x-api-key` 明文上行。`AGENTS.md` §2 目录职责子节写的是
 * `remote（node:https，授权闸在前）`，代码却是 `startsWith('https:') ? https : http`——
 * 文档约束与实现不一致，且授权闸只判「有没有 Key」不判「Key 往哪发」。
 * B44: the decider URL could be plain http, sending the credential in the clear, while AGENTS.md
 * promises node:https. The authority gate checked that a key exists, not where it is sent.
 *
 * B45 为什么：后置门 `score()` 在读数为 null 时回落 **1（满分放行）**。家族口径是
 * 「not-measured 是结果」（ratchet）·「没得审 ≠ 审过了」（seal），这里方向相反。
 * 当前 `normalizeDist` 拒 null，分支暂不可达；但回落值写反方向是等着被踩的雷——
 * 一旦有人放宽校验器，后置三门对「判不了」的输入就全部放行。
 * B45: score() fell back to 1 (a perfect pass) on a null reading, the opposite of the family
 * rule that not-measured is a result. The validator rejects null today, so the branch is
 * unreachable, but a fallback pointing the wrong way is a trap for whoever relaxes it.
 *
 * B53–B55 为什么：第三方档的请求/回包换成真实 System One 协议（`Authorization: Bearer` +
 * `{model, state, questions:{q0}}`；回包 `answers.q0` 的 `noul` / `probabilities.c0..cN`），
 * 纯函数 `buildBody` / `parseReply` 离线可测；`score` 原语映射单标量 `q0.score`（∈[0,1] 有限），
 * 越界/残缺回包 fail-closed 抛错。B55 静态守住旧占位头不再出现、缺省 URL 仍是 `.invalid` 占位。
 * B53–B55: the third-party tier now speaks the real System One protocol; buildBody/parseReply are
 * pure and offline-testable, score maps to a single scalar, and the legacy placeholder header is gone.
 * S1c 收口（RP-15 M5 R2）：B54 补 I-1 key 回显面（桩 spawnSync 让 stderr / 回包 error 各回显一次假 key，
 * 错误文案须剥成 `<redacted>`）与回包 JSON `null` 固定文案（不漏原生 TypeError）、S-2 `probabilities.no`
 * 非数字归「含非有限数」；B55 补 CRLF 形态 key（拒）与 NBSP 尾空白（维持 trim 口径，断言返回值不含空白）。
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { score, PASS } = require('../gate/postgate');
const remote = require('../gate/deciders/remote');

const ROOT = path.join(__dirname, '..', '..');
const REMOTE_SRC = path.join(ROOT, 'src', 'gate', 'deciders', 'remote.js');
/** 协议锁夹具：noul 与三候选 choice / protocol-lock fixtures */
const NOUL_CRIT = { criterionId: 'lock.remote.noul', primitive: 'noul', question: '该报销单是否合规？', candidates: ['合规', '不合规'] };
const CHOICE_CRIT = { criterionId: 'lock.remote.choice', primitive: 'choice', question: '该谁批？', candidates: ['甲', '乙', '丙'] };
/** 双候选夹具：用于锁 choice 的和/越界/缺键/字符串/声明外键（c2 为声明外）负例 */
const CHOICE2_CRIT = { criterionId: 'lock.remote.choice2', primitive: 'choice', question: '二选一？', candidates: ['a', 'b'] };
const SCORE_CRIT = { criterionId: 'lock.remote.score', primitive: 'score', question: '风险分？', candidates: ['risk'] };

/** 剥注释（`/*…*\/` 块注与 `//` 行注；字符串里的 `https://` 不算）——B55 静态守只看代码 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`\w])\/\/.*$/, '$1'))
    .join('\n');
}

/** 取抛出错误的文案；不抛返回 `no throw` / the thrown message or `no throw` */
function errOf(fn) {
  try {
    fn();
    return 'no throw';
  } catch (err) {
    return err.message;
  }
}

/** 进程内调 remote.decide，返回错误码串 / call remote.decide and return the thrown code or `no throw` */
function remoteOutcome(url) {
  const r = spawnSync(process.execPath, ['-e', `
const remote = require(${JSON.stringify(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'))});
try {
  remote.decide({ question: 'q', candidates: ['a', 'b'], primitive: 'choice' }, {
    ...process.env, S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: 'k-probe', S1A_DECIDER_URL: ${JSON.stringify(url)},
  });
  process.stdout.write('NO_THROW');
} catch (err) { process.stdout.write('THROW ' + (err.code || '') + ' :: ' + String(err.message).slice(0, 80)); }
`], { encoding: 'utf8', timeout: 15_000 });
  return (r.stdout || '').trim() || `NO_OUTPUT(${r.status})`;
}

/**
 * 桩掉 `child_process.spawnSync` 后调 remote.decide（I-1 key 回显面）：RUNNER 子进程不出，直接回受控的
 * `{status, stderr, stdout}`，模拟恶意端点把 `Authorization: Bearer <key>` 回显进 stderr 或回包 `error` 字段。
 * 返回 `{ msg, isTypeError }`：错误文案原文 + 是否为原生 TypeError 逃出（`parsed.error` 对 JSON `null` 解引用）。
 * Stub spawnSync and call remote.decide so a hostile endpoint's key echo (stderr or reply `error`) can be simulated.
 */
function remoteStubbed(fake, key) {
  const r = spawnSync(process.execPath, ['-e', `
const cp = require('node:child_process');
cp.spawnSync = () => (${JSON.stringify(fake)});
const remote = require(${JSON.stringify(path.join(ROOT, 'src', 'gate', 'deciders', 'remote'))});
try {
  remote.decide({ question: 'q', candidates: ['a', 'b'], primitive: 'choice' }, {
    ...process.env, S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: ${JSON.stringify(key)}, S1A_DECIDER_URL: 'https://127.0.0.1:9/v1/x',
  });
  process.stdout.write(JSON.stringify({ msg: 'no throw', isTypeError: false }));
} catch (err) { process.stdout.write(JSON.stringify({ msg: String(err.message), isTypeError: err instanceof TypeError })); }
`], { encoding: 'utf8', timeout: 15_000 });
  return JSON.parse((r.stdout || '').trim() || '{"msg":"NO_OUTPUT","isTypeError":false}');
}

/**
 * B44 协议闸口径（RP-26 K-01 回环例外后）：`https:` 一律放行；`http:` 仅回环
 * （127.0.0.1 / localhost / ::1）放行并进入请求阶段；非回环 http 与 ftp/坏 URL 在
 * 授权闸通过之后、发请求之前被拒（`DECIDER_URL_INSECURE`），根本不发请求。
 * B44 after the loopback exception: https proceeds; loopback http proceeds to the request
 * stage; non-loopback http / ftp / bad URL are refused with DECIDER_URL_INSECURE.
 */
function b44(check) {
  const httpLoopback = remoteOutcome('http://127.0.0.1:9/v1/x');
  const httpsLocal = remoteOutcome('https://127.0.0.1:9/v1/x');
  const ftp = remoteOutcome('ftp://127.0.0.1/x');
  const httpPublic = remoteOutcome('http://ai.gitee.com/v1/x');
  const refused = (s) => s.includes('DECIDER_URL_INSECURE');
  const proceeds = (s) => s.startsWith('THROW') && !refused(s);
  const reading = `http-loopback=${httpLoopback.slice(0, 48)} · https=${httpsLocal.slice(0, 48)} · ftp=${ftp.slice(0, 48)} · http-public=${httpPublic.slice(0, 48)}`;
  const ok = proceeds(httpLoopback) && proceeds(httpsLocal) && refused(ftp) && refused(httpPublic);
  return check.finish(ok ? reading : `${reading} (expected loopback http/https → proceeds; ftp/non-loopback http → DECIDER_URL_INSECURE)`, ok);
}

/**
 * B45 后置门读数为 null 不得放行：`score()` 对 null 回落 0（低于 PASS，判不过），
 * 与「not-measured 是结果」同向；数字读数照常返回原值。
 * B45 a null post-gate reading must not pass: score() returns 0, below PASS.
 */
function b45(check) {
  // score() 内部经 decider 取读数；这里直接验回落口径——把 decide 桩成返回 null
  const decider = require('../gate/decider');
  const original = decider.decide;
  const env = { ...process.env };
  let nullScore; let numberScore; let threw = null;
  try {
    decider.decide = () => ({ dist: { noul: null } });
    nullScore = score(env, 'post.qual');
    decider.decide = () => ({ dist: { noul: 0.9 } });
    numberScore = score(env, 'post.qual');
  } catch (err) {
    threw = err.message;
  } finally {
    decider.decide = original;
  }
  const reading = `null→${nullScore}(<${PASS}=${nullScore < PASS}) · 0.9→${numberScore} · threw=${threw}`;
  const ok = threw === null && nullScore === 0 && nullScore < PASS && numberScore === 0.9;
  return check.finish(ok ? reading : `${reading} (expected null→0 below PASS, 0.9→0.9)`, ok);
}

/**
 * B53 System One 请求体形状：noul 用 `criteria.yes/no`、choice 用 `criteria.c0..cN` 按 candidates 顺序、
 * score 用数值标签数组 `[0,1]`；state 恒空串、模型缺省 `Intern-Decision-4B`；未知原语抛错（fail-closed）。
 * B53 the System One request body: noul yes/no, choice c0..cN in candidate order, score numeric
 * labels [0,1], empty state, Intern-Decision-4B default model; unknown primitives throw.
 */
function b53(check) {
  const noul = remote.buildBody(NOUL_CRIT);
  const choice = remote.buildBody(CHOICE_CRIT, 'Intern-Decision-4B');
  const scoreBody = remote.buildBody(SCORE_CRIT);
  const q0s = (scoreBody.questions || {}).q0 || {};
  const scoreOk = q0s.type === 'score' && Array.isArray(q0s.criteria) && q0s.criteria.length === 2
    && q0s.criteria[0] === 0 && q0s.criteria[1] === 1;
  const unknownMsg = errOf(() => remote.buildBody({ ...CHOICE_CRIT, primitive: 'foo' }));
  const noCandsMsg = errOf(() => remote.buildBody({ primitive: 'choice', question: 'q' }));
  const oneCandMsg = errOf(() => remote.buildBody({ primitive: 'choice', question: 'q', candidates: ['only'] }));
  const emptyQMsg = errOf(() => remote.buildBody({ ...NOUL_CRIT, question: '' }));
  const nonStrQMsg = errOf(() => remote.buildBody({ ...CHOICE_CRIT, question: 123 }));
  const q0n = (noul.questions || {}).q0 || {};
  const q0c = (choice.questions || {}).q0 || {};
  const critC = q0c.criteria || {};
  const candOk = Object.keys(critC).length === CHOICE_CRIT.candidates.length
    && CHOICE_CRIT.candidates.every((cand, i) => critC[`c${i}`] === cand);
  const ok = noul.model === 'Intern-Decision-4B' && noul.state === '' && q0n.type === 'noul'
    && q0n.instructions === NOUL_CRIT.question && q0n.criteria.yes === '满足' && q0n.criteria.no === '不满足'
    && choice.model === 'Intern-Decision-4B' && choice.state === '' && q0c.type === 'choice'
    && q0c.instructions === CHOICE_CRIT.question && candOk
    && scoreOk
    && unknownMsg.includes('不支持 foo 原语')
    && noCandsMsg.includes('candidates') && oneCandMsg.includes('candidates')
    && emptyQMsg.includes('question') && nonStrQMsg.includes('question');
  const reading = `noul=${q0n.type}/${JSON.stringify(q0n.criteria)} · choice=${q0c.type}/${JSON.stringify(critC)} · score=${q0s.type}/${JSON.stringify(q0s.criteria)} · foo⇒${unknownMsg.includes('不支持 foo 原语')} · noCands⇒${noCandsMsg.includes('candidates')} · emptyQ⇒${emptyQMsg.includes('question')}`;
  return check.finish(ok ? reading : `${reading} (expected noul/choice/score body shapes, unknown primitive throws)`, ok);
}

/**
 * B54 回包解析：System One noul（`q0.noul`，缺则 `probabilities.yes`）· choice（`c0..cN` 按候选落键）·
 * 旧 `{dist}` 兼容 · 残缺回包（空对象 / 缺 q0 / 缺数值）一律抛 · `probabilities.no` 非数字归「含非有限数」；
 * I-1：子进程 stderr 与回包 `error` 回显 key 时错误文案剥成 `<redacted>`，回包 JSON `null` 落固定文案。
 * B54 reply parsing: System One noul (q0.noul else probabilities.yes), choice c0..cN keyed by
 * candidates, legacy {dist} still accepted, broken replies throw, non-numeric `no` throws,
 * key echoes in stderr / reply `error` are redacted, and a JSON `null` reply gets a fixed message.
 */
function b54(check) {
  const noul = remote.parseReply({ model: 'Intern-Decision-4B', answers: { q0: { noul: 0.31, probabilities: { yes: 0.31, no: 0.69 } } } }, NOUL_CRIT);
  const noulProb = remote.parseReply({ answers: { q0: { probabilities: { yes: 0.42, no: 0.58 } } } }, NOUL_CRIT);
  const choice = remote.parseReply({ model: 'Intern-Decision-4B', answers: { q0: { probabilities: { c0: 0.7, c1: 0.2, c2: 0.1 }, confidence: 0.7, choice: 'c0' } } }, CHOICE_CRIT);
  const legacy = remote.parseReply({ dist: [0.8, 0.2] }, { primitive: 'choice', candidates: ['a', 'b'] });
  const score = remote.parseReply({ model: 'Intern-Decision-4B', answers: { q0: { score: 0.0293122 } } }, SCORE_CRIT);
  const scoreBad = errOf(() => remote.parseReply({ answers: { q0: { score: 1.7 } } }, SCORE_CRIT));
  const broken = [errOf(() => remote.parseReply({}, NOUL_CRIT)), errOf(() => remote.parseReply({ answers: {} }, NOUL_CRIT)),
    errOf(() => remote.parseReply({ answers: { q0: {} } }, NOUL_CRIT))];
  // System One 负例矩阵：每条须 throw 且消息含关键字（钉住 normalizeDist 与自相矛盾/声明外键前置闸）
  const noAns = (q0, crit) => () => remote.parseReply({ answers: { q0 } }, crit);
  const negs = [
    ['noul=-0.1', noAns({ noul: -0.1 }, NOUL_CRIT), 'dist out of'],
    ['noul=NaN', noAns({ noul: NaN }, NOUL_CRIT), 'dist out of'],
    ['noul=1.5', noAns({ noul: 1.5 }, NOUL_CRIT), 'dist out of'],
    ['noul/probs 矛盾', noAns({ noul: 0.9, probabilities: { yes: 0.2, no: 0.8 } }, NOUL_CRIT), '自相矛盾'],
    ['probs yes+no=1.8', noAns({ probabilities: { yes: 0.9, no: 0.9 } }, NOUL_CRIT), '自相矛盾'],
    // S-2：no 非数字（字符串）不得被静默跳过 yes+no 校验——须归「含非有限数」抛
    ['probs no 字符串', noAns({ probabilities: { yes: 0.9, no: '0.9' } }, NOUL_CRIT), '自相矛盾'],
    ['probs no null', noAns({ probabilities: { yes: 0.9, no: null } }, NOUL_CRIT), '自相矛盾'],
    ['choice sum=1.8', noAns({ probabilities: { c0: 0.9, c1: 0.9 } }, CHOICE2_CRIT), 'dist sum out of'],
    ['choice c0=-0.1', noAns({ probabilities: { c0: -0.1, c1: 1.1 } }, CHOICE2_CRIT), 'dist out of'],
    ['choice 缺 c1', noAns({ probabilities: { c0: 1 } }, CHOICE2_CRIT), '缺 c0..cN'],
    ['choice c0 字符串', noAns({ probabilities: { c0: '0.7', c1: 0.3 } }, CHOICE2_CRIT), '缺 c0..cN'],
    ['choice 声明外键 c2', noAns({ probabilities: { c0: 0.5, c1: 0.4, c2: 0.1 } }, CHOICE2_CRIT), '声明外键'],
    ['score 多余兄弟键 extra', noAns({ score: 0.5, extra: 0.3 }, SCORE_CRIT), '声明外键'],
    ['score 多余兄弟键 probabilities', noAns({ score: 0.5, probabilities: { '0': 1 } }, SCORE_CRIT), '声明外键'],
  ];
  const negBad = negs.map(([why, fn, kw]) => {
    const m = errOf(fn);
    return m === 'no throw' || !m.includes(kw) ? `${why}⇒${m}` : null;
  }).filter(Boolean);
  const choiceVals = choice.dist.choice || {};
  const legacyVals = legacy.dist.choice || {};
  const scoreVals = score.dist.score || {};
  const scoreNeg = scoreBad !== 'no throw' && scoreBad.includes('∈[0,1]') ? null : `score⇒${scoreBad}`;
  // I-1 key 回显面：桩 spawnSync 让子进程 stderr 与回包 error 各回显一次假 key，错误文案须剥成 <redacted> 且不含原值；
  // 回包 JSON null 的 error 须落固定文案，不得漏原生 TypeError（S2-R2 I-1）。
  const FAKE_KEY = 'sk-leak-probe-7f3a';
  const stderrEcho = remoteStubbed({ status: 1, stderr: `connect ECONNREFUSED; hdr=Authorization: Bearer ${FAKE_KEY}`, stdout: '' }, FAKE_KEY);
  const errorEcho = remoteStubbed({ status: 0, stderr: '', stdout: JSON.stringify({ error: `bad key: Bearer ${FAKE_KEY}` }) }, FAKE_KEY);
  const nullReply = remoteStubbed({ status: 0, stderr: '', stdout: 'null' }, FAKE_KEY);
  const redactNegs = [
    ['stderr 回显 key', stderrEcho],
    ['error 字段回显 key', errorEcho],
  ].map(([why, r]) => (r.msg.includes(FAKE_KEY) || !r.msg.includes('<redacted>') ? `${why}⇒${r.msg}` : null)).filter(Boolean);
  const redactOk = redactNegs.length === 0
    && stderrEcho.msg.startsWith('第三方判定件请求失败：') && errorEcho.msg.startsWith('第三方判定件报错：')
    && nullReply.isTypeError === false && nullReply.msg === '第三方判定件回包残缺：缺 answers.q0 与 dist';
  const ok = noul.dist.noul === 0.31 && noul.model === 'Intern-Decision-4B'
    && noulProb.dist.noul === 0.42 && noulProb.model === 'unknown'
    && choiceVals['甲'] === 0.7 && choiceVals['乙'] === 0.2 && choiceVals['丙'] === 0.1 && choice.model === 'Intern-Decision-4B'
    && scoreVals.risk === 0.0293122 && scoreNeg === null
    && legacyVals.a === 0.8 && legacyVals.b === 0.2 && broken.every((m) => m.includes('回包残缺'))
    && negBad.length === 0 && redactOk;
  const reading = `noul=${noul.dist.noul} · probFallback=${noulProb.dist.noul} · choice=${JSON.stringify(choiceVals)} · score=${JSON.stringify(scoreVals)} · legacy=${JSON.stringify(legacyVals)} · broken=${broken.length} throw · neg=${negs.length - negBad.length}/${negs.length} · redact=${redactNegs.length === 0 ? 'ok' : 'LEAK'} · null=${nullReply.isTypeError ? 'TypeError' : 'fixed'}`;
  return check.finish(ok ? reading : `${reading} (expected System One noul/choice/score, legacy dist, broken throws, key redacted, null reply fixed${negBad.length ? `; neg failed: ${negBad.join(' | ')}` : ''}${scoreNeg ? `; score neg: ${scoreNeg}` : ''}${redactNegs.length ? `; redact failed: ${redactNegs.join(' | ')}` : ''})`, ok);
}

/**
 * B55 静态守：剥注释后请求头仍用 `Authorization: 'Bearer ' + key`（代码里正则匹配 headers 块，
 * 不被文件头注释满足）；剥注释后不出现旧 `x-api-key` / `enable_thinking`；缺省 URL 仍是 `.invalid`
 * 占位；模型缺省 `Intern-Decision-4B`；`requireAuthority` 对含空白/Tab/NUL/非 ASCII/CRLF 的 key 拒绝，
 * 且错误消息不回显 key 原值；NBSP（U+00A0）尾空白维持 `trim()` 口径（剥除后放行，返回值不含空白）。
 * B55 static guard: after stripping comments the headers block must still carry
 * `Authorization: 'Bearer ' + key`, legacy x-api-key/enable_thinking are absent, default URL stays
 * .invalid, default model is Intern-Decision-4B, requireAuthority rejects malformed keys (incl. CRLF)
 * without echoing them, and an NBSP tail keeps the trim rule (stripped, result whitespace-free).
 */
function b55(check) {
  const raw = fs.readFileSync(REMOTE_SRC, 'utf8');
  const src = stripComments(raw);
  const authRe = /headers:\s*\{[^}]*Authorization:\s*'Bearer '\s*\+\s*key/;
  const hasAuth = authRe.test(src);
  const hasOldKey = src.includes('x-api-key');
  const hasThinking = src.includes('enable_thinking');
  const urlInvalid = typeof remote.DEFAULT_URL === 'string' && remote.DEFAULT_URL.startsWith('https://') && remote.DEFAULT_URL.includes('.invalid');
  const modelDefault = remote.DEFAULT_MODEL === 'Intern-Decision-4B' && remote.buildBody(NOUL_CRIT).model === 'Intern-Decision-4B';
  const badKeys = ['sk bad', 'sk\tbad', 'sk\u0000bad', 'sk-密钥', 'sk\r\nX: 1'];
  const keyShape = badKeys.map((k) => {
    const m = errOf(() => remote.requireAuthority('moark', { S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: k }));
    return m !== 'no throw' && !m.includes(k);
  });
  // NBSP（U+00A0）尾空白：`trim()` 会剥除，维持现有 trim 口径——不改为拒，只断言返回值不含任何空白（CRLF 注入面已由上条守）
  const nbspKey = remote.requireAuthority('moark', { S1A_M3_AUTHORIZED: '1', S1A_DECIDER_KEY: 'sk\u00a0' });
  const nbspTrim = nbspKey === 'sk' && !/\s/.test(nbspKey);
  const ok = hasAuth && !hasOldKey && !hasThinking && urlInvalid && modelDefault && keyShape.every(Boolean) && nbspTrim;
  const reading = `Authorization=${hasAuth} · x-api-key=${hasOldKey} · enable_thinking=${hasThinking} · url=${remote.DEFAULT_URL} · model=${remote.DEFAULT_MODEL} · keyShape=${keyShape.filter(Boolean).length}/${badKeys.length} · nbspTrim=${nbspTrim}`;
  return check.finish(ok ? reading : `${reading} (expected Bearer header in code, no legacy key/thinking, .invalid default, Intern-Decision-4B, malformed keys rejected silently, NBSP tail trimmed)`, ok);
}

module.exports = [{ id: 'B44', run: b44 }, { id: 'B45', run: b45 }, { id: 'B53', run: b53 }, { id: 'B54', run: b54 }, { id: 'B55', run: b55 }];
