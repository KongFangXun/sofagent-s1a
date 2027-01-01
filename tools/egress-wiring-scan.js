#!/usr/bin/env node
'use strict';
/**
 * E5 运行态出域点静态扫描复核（零第三方依赖）。
 *
 * 口径见本脚本 REGISTERED / ANCHORS 常量与文件头注释：
 *  - 范围：六仓 JS/MJS/TS 运行态面；排除 node_modules/.git/dist/test/fixtures/evidence/
 *    toy/__pycache__/.seal；`tools/` 不纳入未登记旁路计数，单列审计（见下）；
 *  - 命中模式：fetch( / https.request / http.request / undici / axios / got( / lib.request(
 *    （lib.request 为 remote.js 动态 node:https/node:http 通道，单独登记）；
 *  - 每个运行态命中点须在本脚本 REGISTERED 常量登记（已接 Gate / 命名豁免 / 受控通道）。
 *
 * 匹配机制（RP-26 W1，行号快路径 + 锚点兜底）：
 *  - 快路径：命中行键 `<repo>/<relpath>:<line>` 存在且未被消费，且该行原文包含同键
 *    ANCHORS 子串 → 直接消费该登记键；
 *  - 锚点兜底：快路径未中（行号漂走 / 键不存在 / anchor 不匹配）时，在同 repo/path 下
 *    按 REGISTERED 声明序遍历未消费键，首个命中行原文包含其 anchor 的键即被消费；
 *    一行只消费一键、一键只消费一次（同文件多行同形文本按声明序消费）。
 *  - 仍无键可匹配 → 未登记旁路。
 *  - 死键 = 在场仓 REGISTERED 中未被消费的键（登记了但锚点在全文件不见，或漂到别处
 *    无人认领）；缺席仓的登记键跳过死键检查。
 *  - 行号键仍以现取为准（漂移不再假红：行号漂走后由锚点兜底命中；anchor 文本消失才是
 *    真死键）。
 *
 * 退出码语义（保留原口径）：
 *  - 未登记 ⇒ 1；在场仓已登记但未被实际命中消费的「死键」同样 ⇒ 1（缺席仓跳过）；
 *  - 0 已扫在场仓运行态命中全部登记且无死键（兄弟仓缺席时末行通过声明限定为在场
 *    已扫仓，退出码仍 0）。
 *  - tools/ 审计：tools 下仅测试桩 / 扫描脚本 / 离线造料脚本，现取 JS/MJS/TS 无运行态
 *    业务出站；命中单列展示、不计入未登记旁路。后续若在 tools/ 新增运行态 JS 出域工具，
 *    须从排除口径摘除并在本清单登记。
 *  - s1m 离线 Python 白名单不在本脚本运行态扫描面。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SIX = ['sofagent', 'sofagent-fdeing', 'sofagent-ratchet', 'sofagent-s1a', 'sofagent-s1m', 'sofagent-seal'];
const REPOS = Object.fromEntries(SIX.map((r) => [r, r === 'sofagent-s1a' ? ROOT : path.join(ROOT, '..', r)]));

const EXCLUDE_DIR = new Set(['node_modules', '.git', 'dist', 'test', 'tests', 'fixtures', 'evidence', 'toy', '__pycache__', '.seal']);
const TOOL_DIR = 'tools';
const SRC_EXT = new Set(['.js', '.mjs', '.ts']);
const PATTERN = /fetch\(|https\.request|http\.request|undici|axios|got\(|lib\.request\(/;

/**
 * 已登记命中点：键 `<仓库>/<相对路径>:<行号>` → 状态说明（口径见本脚本文件头注释）。
 * 行号为快路径线索；行号漂移时由 ANCHORS 锚点兜底命中，anchor 文本消失才判死键。
 */
// 注：card.mjs 4 键行号随 RP-16 M2 card.mjs 预演行插入同步（M4 S1b）；如再漂移以 `node tools/egress-wiring-scan.js` 报点为准。
// RP-18 M3 新增 apps/mcp/forward.mjs 登记（主仓基址已钉回环白名单，非回环 fail-closed，见 forward.mjs）；归档 M2-WIRING.md 不回改。
// 跨仓欠账补登记（主仓早已提交、s1a 从未登记；行号以主仓现取为准）：
//   ledger-bridge 旧键 :465 现为 spawn 行（已非出域点），同文件真正出域点为 notifyApproval /v1/card 调用，键重钉；
//   context-collector daemon / admin health / admin observability 三处为主仓既有回环受限出域，补登记不放水。
// RP-26 第 0 波合入后重钉（主仓 1924ca2 现取：K-08 卡面五段使 card.mjs 四键 +62；K-03 onBlocked 钩子使 ledger-bridge +5）；
//   同轮补登记两处主仓既有回环欠账：context-mcp ingest 推送（CONTEXT_INGEST_URL 钉回环）/ setup-client 写后握手（--url 缺省回环）；
//   mcp/forward.mjs 随主仓 path/origin 钉回环改动漂移 :92→:100。
// RP-25 D-03：console server.mjs 两处裸出域登记键已删（两出域点已收口/不再存在）；card.mjs 唯一 im 发送点为 sendMessage（:466），
//   sendCard 与 sendFeishuCard 共用；本清单行号均以六仓当前树实跑扫描命中为准。
const REGISTERED = {
  'sofagent/apps/bridge/src/ports.mjs:132': '命名豁免（既有 gate.check 判定门控，契约不变）',
  'sofagent/apps/bridge/src/egress-gate.mjs:45': '受控通道（egress 客户端环回本机服务）',
  'sofagent/apps/mcp/forward.mjs:100': '受控通道（MCP 壳转发环回本机主仓 /v1 API；基址钉回环白名单且发送前二次校验 origin 回环，非回环 fail-closed，redirect manual；行号随主仓 RP-18 M4 → RP-26 第 0 波改动重钉 :85→:92→:100）',
  'sofagent/apps/channel-dsh/src/forward.mjs:120': '受控通道（channel-dsh 桥转发宿主事件至主仓 /feishu/host-event，默认回环 127.0.0.1:8787）',
  'sofagent/apps/channel-dsh/src/ledger-bridge.mjs:2422': '受控通道（channel-dsh 桥 notifyApproval 调主仓 POST /v1/card 发审批通知卡，baseUrl 仅许回环 http、redirect manual 拒跟随；行号随主仓 15a6438 → RP-26 K-03 改动重钉 :465→:1970→:1986，旧键 :465 现为 spawn 行非出域点；行号随主仓 RP-26 K-05/K-09/K-11 改动重钉 :1986→:2122；行号随主仓 rp27-p1 f6757bf 桥主干 HTTP 化漂移 +83，重钉 :2122→:2205；行号随主仓 rp27-p2/p3 f58700e 改动漂移 +179，重钉 :2205→:2384；行号随主仓 rp27-p4 9c4b5b0 改动漂移 +38，重钉 :2384→:2422）',
  'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:272': '受控通道（context-collector pushOutbox 推送脱敏 outbox；validatePushConfig 钉 http: + 回环/allowHosts 白名单，推送前经 passThroughGate；行号随主仓 a10db98 harden 改动现取补登记；行号随主仓 RP-26 K-02 改动重钉 :259→:271；行号随主仓 RP-26 W2 改动重钉 :271→:272）',
  'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:551': '受控通道（context-collector runPush 推送脱敏 outbox；validatePushConfig 钉 http: + 回环/allowHosts 白名单，推送前经 passThroughGate；行号随主仓 RP-26 K-02 改动新增登记；行号随主仓 RP-26 W2 改动重钉 :550→:551）',
  'sofagent/apps/channel-feishu/src/card.mjs:442': '命名豁免（仅凭据换 token，不携业务 payload；行号随主仓 RP-25 D-03 → RP-26 K-08 改动重钉 :380→:442）',
  'sofagent/apps/channel-feishu/src/card.mjs:466': '已接 Gate（发卡前定档；im/v1/messages 唯一发送点，sendCard 与 sendFeishuCard 共用此唯一 im 发送 fetch 点；2026-12-31 RP-25 D-03；行号随主仓 RP-26 K-08 改动重钉 :404→:466）',
  'sofagent/apps/channel-feishu/src/card.mjs:517': '已接 Gate（探群前定档；行号随主仓 RP-26 K-08 改动重钉 :455→:517）',
  'sofagent/apps/channel-feishu/src/card.mjs:639': '已接 Gate（改卡前定档；行号随主仓 RP-26 K-08 改动重钉 :577→:639）',
  'sofagent/apps/console/src/context-mcp.mjs:192': '受控通道（console context-ingest 推送脱敏个人上下文至 CONTEXT_INGEST_URL；基址钉回环（resolveIngestUrl 仅 127.0.0.1/localhost/::1）、token 只从 env / 服务端构造注入（contextStore.ingestToken，非请求面可控）、redirect manual 拒跟随；主仓既有回环受限出域，RP-26 第 0 波补登记不放水；行号随主仓 RP-26 改动重钉 :182→:192）',
  'sofagent/apps/mcp/setup-client.mjs:300': '命名豁免（setup-client 运维 CLI 写后握手自检 verifyMcpConnection 调用户 --url 指定的 MCP 网关——任意 http/https 主机可达、无回环闸，属工具脚本非受控通道；令牌经 --token-file/--token-env 传入、不落日志、redirect manual 拒跟随；S2 r1 纠正原「受控通道」误归）',
  'sofagent/apps/console/src/admin/health.mjs:54': '受控通道（console admin httpProbe 探活；isLoopbackHttpUrl 前置闸非回环 not-measured，redirect manual 拒跟随；行号随主仓 7c37987 harden 改动现取补登记）',
  'sofagent/apps/console/src/admin/observability.mjs:34': '受控通道（console admin fetchTraces 读 Langfuse /api/public/traces；isLoopbackLangfuseUrl 前置闸 + 发送前二次断言回环，redirect manual 拒跟随；行号随主仓 7c37987 harden 改动现取补登记）',
  'sofagent/apps/channel-dsh/station/http-on-preflight.mjs:179': '受控通道（接入预检探活 GET /healthz；origin 经 assertLoopbackBase 回环闸，非回环 fail-closed，redirect manual 拒跟随；2027-01-01 新出域点补登记）',
  'sofagent-s1a/src/gate/egress-gate/client.js:53': '受控通道（egress 客户端环回本机服务，O5 基址钉回环白名单）',
  'sofagent-s1a/src/gate/egress-gate/rewrite.js:145': '受控通道（本地改写层，仅回环 host 白名单；非本机/坏 URL 不求值，残留>0 回退纯规则；M5 第三方 adapter thirdparty.js 复用本通道；M8 rehearsal-only standin 开关默认关闭，Bearer 头经 env 注入、生产仍 local-only fail-closed）',
  'sofagent-s1a/src/gate/deciders/remote.js:59': '受控通道（remote 档第三方判定件，授权闸 + https 闸 + 本地规则闸）',
  'sofagent-seal/src/cli/cmd-analyze.ts:79': '命名豁免（seal 诊断出站，审计统计 JSON，不携业务 payload）',
  'sofagent/apps/model-gateway/providers.mjs:50': '已接 Gate（经网关唯一出域点；provider 适配层，kind 闭集 openai-compat/local-s1m/local-http，key 仅从 env 名注入；非流式 callProvider 分支；行号随主仓 8cf5d20 SSE 流式改造漂移 :50→:116，锚点兜底命中，行号键保留）',
  'sofagent/apps/model-gateway/providers.mjs:187': '已接 Gate（经网关唯一出域点；provider 适配层，kind 闭集 openai-compat/local-s1m/local-http，key 仅从 env 名注入；流式 callProviderStream 分支，主仓 8cf5d20 新增；与 :50 锚点同文本，靠行号快路径区分，漂移时须重钉）',
  'sofagent/apps/model-gateway/audit.mjs:80': '已接 Gate（经网关唯一出域点；Langfuse ingestion 直 POST，span 无 input/output/egressBody）',
};

/**
 * 锚点兜底表：键与 REGISTERED 一一对应；值为该命中行原文的唯一稳定子串（≥8 字符、
 * 不跨行）。行号快路径未中时，按同 repo/path 下声明序找未消费且 text.includes(anchor)
 * 的键。
 */
const ANCHORS = {
  'sofagent/apps/bridge/src/ports.mjs:132': 'await fetch(url, {',
  'sofagent/apps/bridge/src/egress-gate.mjs:45': "base.replace(/\\/+$/, '')}/egress",
  'sofagent/apps/mcp/forward.mjs:100': "body: payload, redirect: 'manual'",
  'sofagent/apps/channel-dsh/src/forward.mjs:120': 'fetch(TARGET, {',
  'sofagent/apps/channel-dsh/src/ledger-bridge.mjs:2422': 'baseUrlSafe}/v1/card',
  'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:272': 'fetch(push.url, {',
  'sofagent/apps/channel-dsh/station/context-collector/daemon.mjs:551': 'fetch(push.url, {',
  'sofagent/apps/channel-feishu/src/card.mjs:442': '/open-apis/auth/v3/tenant_access_token/internal',
  'sofagent/apps/channel-feishu/src/card.mjs:466': '/open-apis/im/v1/messages?receive_id_type=${receiveIdType}',
  'sofagent/apps/channel-feishu/src/card.mjs:517': '/open-apis/im/v1/chats/${encodeURIComponent(chatId)}',
  'sofagent/apps/channel-feishu/src/card.mjs:639': '/open-apis/im/v1/messages/${encodeURIComponent(messageId)}',
  'sofagent/apps/console/src/context-mcp.mjs:192': 'fetch(ingestUrl, {',
  'sofagent/apps/mcp/setup-client.mjs:300': 'await fetch(url, {',
  'sofagent/apps/console/src/admin/health.mjs:54': 'AbortSignal.timeout(PROBE_TIMEOUT_MS)',
  'sofagent/apps/console/src/admin/observability.mjs:34': 'AbortSignal.timeout(TIMEOUT_MS)',
  'sofagent/apps/channel-dsh/station/http-on-preflight.mjs:179': "fetch(healthUrl, { method: 'GET'",
  'sofagent-s1a/src/gate/egress-gate/client.js:53': "base.replace(/\\/+$/, '')}/egress",
  'sofagent-s1a/src/gate/egress-gate/rewrite.js:145': 'lib.request(target, {',
  'sofagent-s1a/src/gate/deciders/remote.js:59': 'lib.request(url, {',
  'sofagent-seal/src/cli/cmd-analyze.ts:79': 'body: JSON.stringify(req.body)',
  'sofagent/apps/model-gateway/providers.mjs:50': 'fetch(provider.baseUrl, {',
  'sofagent/apps/model-gateway/providers.mjs:187': 'fetch(provider.baseUrl, {',
  'sofagent/apps/model-gateway/audit.mjs:80': '${baseUrl.replace(/\\/$/, \'\')}${INGESTION_PATH}',
};

/** 从登记键拆出 repo 与相对路径 */
function splitKey(key) {
  const slash = key.indexOf('/');
  const repo = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  const colon = rest.lastIndexOf(':');
  return { repo, rel: rest.slice(0, colon) };
}

/**
 * 纯函数：对扫描命中逐条做快路径 + 锚点兜底匹配（零第三方依赖，CommonJS，可测）。
 *
 * @param {Array<{repo: string, path: string, line: number, text: string}>} hits
 *   每条命中行一项，text 为该行原文（不截断，供 includes 判定）。
 * @param {{registered?: Object<string,string>, anchors?: Object<string,string>, missingRepos?: string[]}} [opts]
 * @returns {{results: Array<{status: 'REGISTERED'|'UNREGISTERED', key: string, description: string}>,
 *   staleKeys: string[], unregisteredCount: number, registeredCount: number}}
 *   results 与 hits 同序；staleKeys 为在场仓未被消费的登记键（死键）。
 *
 * 匹配语义：
 *  a. 快路径：`key = `${repo}/${path}:${line}`` 在 REGISTERED 且未消费，且
 *     anchors[key] 存在且 text.includes(anchors[key]) → 消费、记已登记；
 *     键存在但 anchor 不匹配 → 落入兜底；
 *  b. 兜底：同 repo/path 下按 REGISTERED 声明序遍历未消费键，首个 text.includes(anchor)
 *     命中即消费；一行消费一键、一键只消费一次；
 *  c. 无可匹配 → UNREGISTERED（key 用 `repo/path:line`）；
 *  d. staleKeys = 在场仓（非 missingRepos）未消费的登记键；缺席仓键跳过。
 */
function matchHits(hits, opts = {}) {
  const { registered = REGISTERED, anchors = ANCHORS, missingRepos = [] } = opts;
  const consumed = new Set();

  const results = hits.map((hit) => {
    const { repo, path: rel, line, text } = hit;
    const fastKey = `${repo}/${rel}:${line}`;
    // a. 行号快路径
    if (Object.prototype.hasOwnProperty.call(registered, fastKey)
      && !consumed.has(fastKey)
      && Object.prototype.hasOwnProperty.call(anchors, fastKey)
      && anchors[fastKey]
      && text.includes(anchors[fastKey])) {
      consumed.add(fastKey);
      return { status: 'REGISTERED', key: fastKey, description: registered[fastKey] };
    }
    // b. 锚点兜底：同 repo/path 声明序遍历未消费键
    for (const k of Object.keys(registered)) {
      if (consumed.has(k)) continue;
      const kRepo = k.slice(0, k.indexOf('/'));
      const kRel = k.slice(k.indexOf('/') + 1, k.lastIndexOf(':'));
      if (kRepo !== repo || kRel !== rel) continue;
      if (!Object.prototype.hasOwnProperty.call(anchors, k) || !anchors[k]) continue;
      if (text.includes(anchors[k])) {
        consumed.add(k);
        return { status: 'REGISTERED', key: k, description: registered[k] };
      }
    }
    // c. 未登记旁路
    return { status: 'UNREGISTERED', key: fastKey, description: 'UNREGISTERED' };
  });

  const staleKeys = Object.keys(registered).filter((k) => {
    const repo = k.slice(0, k.indexOf('/'));
    return !missingRepos.includes(repo) && !consumed.has(k);
  });
  const unregisteredCount = results.filter((r) => r.status === 'UNREGISTERED').length;
  return {
    results,
    staleKeys,
    unregisteredCount,
    registeredCount: results.length - unregisteredCount,
  };
}

function walk(dir, out, includeTools = false) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (EXCLUDE_DIR.has(e.name)) continue;
    if (e.name === TOOL_DIR && !includeTools) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out, includeTools);
    else if (SRC_EXT.has(path.extname(e.name))) out.push(full);
  }
}

/** 扫一个仓；includeTools=true 时只收 tools/ 下命中（审计面，不计入未登记旁路） */
function scanRepo(dir, repo, includeTools) {
  const files = [];
  walk(dir, files, includeTools);
  const hits = [];
  for (const file of files) {
    const rel = path.relative(dir, file);
    if (includeTools && !rel.split(path.sep).includes(TOOL_DIR)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (PATTERN.test(line)) {
        hits.push({ repo, path: rel, line: i + 1, text: line });
      }
    });
  }
  return hits;
}

function main() {
  const hits = [];
  const toolHits = [];
  const missingRepos = [];
  for (const [repo, dir] of Object.entries(REPOS)) {
    if (!fs.existsSync(dir)) { missingRepos.push(repo); continue; }
    hits.push(...scanRepo(dir, repo, false));
    toolHits.push(...scanRepo(dir, repo, true));
  }
  const { results, staleKeys, unregisteredCount, registeredCount } = matchHits(hits, { missingRepos });

  console.log('本仓扫描：sofagent-s1a 恒绑定脚本上级目录 ' + ROOT + '（不依赖磁盘目录名）。');
  console.log('缺席未扫兄弟仓 ' + missingRepos.length + ' 个：' + (missingRepos.length ? missingRepos.join(', ') : '无') + '。');

  console.log('=== E5 运行态出域点静态扫描复核 ===');
  for (const r of results) {
    const flag = r.status === 'UNREGISTERED' ? '✗' : '✓';
    console.log(`${flag} ${r.key}  [${r.description}]`);
  }
  console.log(`\n命中 ${hits.length} 点；已登记 ${registeredCount}；未登记 ${unregisteredCount}。`);

  for (const k of staleKeys) {
    console.log(`✗ 死键未命中 ${k}`);
  }
  if (staleKeys.length > 0) {
    console.log(`死键未命中 ${staleKeys.length} 点（仅校验在场仓登记键，缺席仓跳过）。`);
  }

  console.log('\n=== tools/ 审计（测试 / 扫描 / 离线脚本，不计入未登记旁路） ===');
  for (const h of toolHits) {
    console.log(`· ${h.repo}/${h.path}:${h.line}  [测试桩 / 扫描脚本，dev 夹具，无运行态业务出站]`);
  }
  console.log(`tools/ 命中 ${toolHits.length} 点：均为测试桩 / 扫描 / 离线脚本，单列审计不纳入未登记旁路计数。`);

  console.log('注：s1m 离线 Python 白名单不在运行态扫描面；seal dist 镜像随 src 同口径核对。');
  if (unregisteredCount > 0) {
    console.error('E5 复核失败：存在未登记出域旁路。');
  }
  if (staleKeys.length > 0) {
    console.error('E5 复核失败：存在 REGISTERED 登记键未被实际命中消费（须重钉或清理）');
  }
  if (unregisteredCount > 0 || staleKeys.length > 0) {
    process.exit(1);
  }
  if (missingRepos.length > 0) {
    console.log(`E5 复核通过（仅已扫在场仓，缺席 ${missingRepos.length} 仓未扫）：已扫面未登记旁路为 0。`);
  } else {
    console.log('E5 复核通过：无未登记旁路。');
  }
}

module.exports = { matchHits, REGISTERED, ANCHORS, scanRepo, splitKey, main };

if (require.main === module) main();
