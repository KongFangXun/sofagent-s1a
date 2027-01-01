<p align="center"><img src="./sofagent.png" alt="sofagent-s1a logo" width="120" /></p>

# sofagent-s1a

一个 SQLite 文件把「何时」变成任务行、把每次交接进门控：触发面、任务账本、门控流水线、本地存储。[English](README.md)

## 1. 这是什么

S1A 本体在这里实现——不是手册，也不是模型仓，那两样在兄弟仓。本仓交付四件：把「何时」变成任务行的触发面；带压缩审计轨迹的任务账本；
落在 `self_answer / local / escalate / ask` 的门控流水线；让每条断言都能追到行的本地存储。一台机器，一个 SQLite 文件，不起服务。判定件来自 S1M；
SEAL 按 S1M 定义的 schema 校验并盖章。给谁用：在单机上跑触发式任务循环、不要服务的团队与 agent。另有 plugin/（TS 插件，npm run build 出 dist）与 skill/（技能说明）。

## 2. 怎么跑

需要 Node >= 22 与 `better-sqlite3`；在仓根执行：
```sh
npm ci && npm link
s1a seed
```
`seed` 建一个一次性库，灌一条演示任务（`seed-task-1`）和示例判据，打出 `home` / `criteria` 两个路径；拿它们跑门控：
```sh
S1A_HOME=<home> S1A_CRITERIA_DIR=<criteria> \
  s1a gate run --task seed-task-1 --input "seed: please review this request"
```
命中示例判据先打 `criterion unregistered`，再出 `state=provisional` / `verdict=abstain`——未登记不能放行也不能否决，只能问人（`ask → awaiting_human`）。
长期用：`S1A_HOME` 指向真实目录后跑 `s1a migrate`（未设写 `./.s1a/`），`s1a doctor` 全绿退 `0`；新任务由 `s1a task ensure` 或 `s1a trigger tick` 产生
（没有 `s1a task create`）。退出码：`0` 放行或转人（`ask` / `rate-limited`）· `2` 拦截、否决、导入冲突、gate 运行错误、`replay` 分歧。

### 运行期变量

| 变量 | 作用 |
|---|---|
| `S1A_HOME` | 账本目录（`s1a.db`、`breaker.json`、`ratelimit.json`、`triggers.json`）；未设 ⇒ `./.s1a` |
| `S1A_CRITERIA_DIR` | 门控 loader、`export` 与 `doctor` 读的判据目录 |
| `S1A_ACTIONS_DIR` | 前门控读的动作声明（`*.json`）；`workshop` 写此处 |
| `S1A_GATE_PROVIDER` | 判定件档位名（`self`、`stub` 或远端档位名） |
| `S1A_GATE_CRITERIA` · `S1A_GATE_OBJECTS` · `S1A_GATE_THRESHOLDS` | 出域门三表输入路径：判据目录、敏感对象 JSON、阈值表 JSON（未设 ⇒ fail-closed） |
| `S1A_GATE_SEAL_BIN` · `S1A_GATE_SEAL_CWD` · `S1A_GATE_SEAL_SERVE` | 出域门 SEAL 留痕二进制路径、账本 cwd、常驻通道（`0/off/false` 关；缺省开）；`S1A_GATE_SEAL_BIN` 也是自测 A9 与全量 `npm test` 的前置（见 §4） |
| `S1A_GATE_PORT` · `S1A_GATE_URL` · `S1A_GATE_JUDGE` | 出域门服务/客户端端口（1..65535）、客户端 URL（优先于 `127.0.0.1:PORT`）、判定档位（`self`/`remote`/`stub`，缺省 `self`） |
| `S1A_GATE_TP_ENABLED` · `S1A_GATE_TP_BASE_URL` · `S1A_GATE_TP_API_KEY` | 出域门第三方档配置：`=1` 启用、端点 base URL、API Key |
| `S1A_GATE_SHADOW` | `=1` 影子模式：非 `local` 路由按 `local` 真派发并落一条 `shadow-override` 事件 |
| `S1A_DECIDER_URL` · `S1A_DECIDER_KEY` · `S1A_DECIDER_MODEL` | 远端判定件地址（只许 https；请求头 `Authorization: Bearer`，System One 协议）、密钥与模型名（缺省 `Intern-Decision-4B`） |
| `S1A_M3_AUTHORIZED` | `=1` 授权远端判定件；未设 ⇒ 远端调用拒 |
| `S1A_DECIDER_CMD` · `S1A_DECIDER_WEIGHTS` · `S1A_DECIDER_CLI` | `self` 档：判定件命令整串（整串 argv，不经 shell）、权重文件、node 跑的判定件脚本路径（向后兼容保留） |
| `S1A_DECIDER_CHAIN` | 逗号分隔的回落链（`self,<cmd>,<cmd>`）；每切一档 `hops` +1 |
| `S1A_DECIDER_TIMEOUT_MS`（self 缺省 2000）· `S1A_DECIDER_TIMEOUT_MEMORY_MS` / `S1A_DECIDER_CMD_MEMORY` | `S1A_DECIDER_TIMEOUT_MS` 单请求超时：`remote` 缺省 5000（仅数字 1..600000，非法静默回落 5000，不告警）；非法整数或越界时 `self` 告警一行并回落 2000。`S1A_DECIDER_TIMEOUT_MEMORY_MS` 只给 `memory-rank`，未设或非法时回落有效 `S1A_DECIDER_TIMEOUT_MS`、再回落 2000；`S1A_DECIDER_CMD_MEMORY` 未设 ⇒ `rule-only` |
| `S1A_GRAY_PCT` · `S1A_SANITIZE` · `S1A_TENANT_ID` | 判据候选/当前版（candidate/current）灰度选版桶 0–100 · `=off` 拒出域（脱敏管道缺席，第三方档不可开）· `s1a sanitize` 反查的租户（为空 ⇒ rc=2） |
| `S1A_SEAL_CLI` · `S1A_STUB_DIST` | `s1a test --group C`（`seal-probe`）探的 SEAL CLI 路径 · `--provider stub` 的桩分布（`{"dist":[p,1-p]}` 或 choice 映射） |
| `S1A_BENCH_QUESTIONS` | `s1a bench` 的 JSONL 题集；`--provider stub` 也必填 |
| `S1A_STUB_MAP` · `S1A_CANARY_FAKE` · `S1A_CANARY_LEAK` · `S1A_TEST_BREAK` | 仅测试缝（`selftest` / `NODE_ENV=test`）：逐判据桩映射 JSON、canary 水印、env 泄漏哨兵键、只翻指定 case 末断言的故障注入 |
| `S1A_EXPORT_SIGN_KEY` · `S1A_EXPORT_VERIFY_KEY` · `S1A_EXPORT_ALLOW_UNSIGNED` | 包信任，见 §4 |
| `S1A_TARGET_URL` · `S1A_TARGET_BODY` · `S1A_TARGET_KEY` | `deciders/remote.js` 派生子进程的内部变量，由父进程写入，不是用户配置 |

## 3. 家族位

[sofagent](https://github.com/KongFangXun/sofagent) · [s1a](https://github.com/KongFangXun/sofagent-s1a) ·
[seal](https://github.com/KongFangXun/sofagent-seal) · [s1m](https://github.com/KongFangXun/sofagent-s1m) ·
[ratchet](https://github.com/KongFangXun/sofagent-ratchet) · [fdeing](https://github.com/KongFangXun/sofagent-fdeing)。
S1A = S1M + SEAL；FDEing 是方法论，RATCHET 是驱动者，均非加数。
仓名与边界以 [`FAMILY.md`](https://github.com/KongFangXun/sofagent/blob/main/FAMILY.md) 为准。

## 4. 下一步

- 命令面：`s1a --help`——16 个子命令，含 `replay`、`export`、`import`、`bench`、`memory-rank`。
- 账本（与上面种子库同一个 `S1A_HOME` 与 `S1A_CRITERIA_DIR`）：`s1a export --tenant t-seed --to /tmp/bundle` ·
  `s1a import --from /tmp/bundle` · `s1a replay --all`；`import` / `replay` 的前置与拒收码、`gate run` 的一次性规则，
  见 [changelog](changelog/v1/v1.0.0.md)「已知限制」（§3）。
- 测试：`npm test` 为含外部 SEAL 集成断言（A9 / C5）的全量验收链；前置先建兄弟仓 `sofagent-seal`，
  步骤与口径见 [CONTRIBUTING.md](CONTRIBUTING.md) §4。维护者：[AGENTS.md](AGENTS.md)。

MITNC-1.1 许可（源码开放，非 OSI 开源），见 `LICENSE` 与 `PATENTS`。
