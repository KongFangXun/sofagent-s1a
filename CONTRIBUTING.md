# CONTRIBUTING

谁能提什么、走哪条渠道、多久响应。

## 1. 反馈三类

| 类型 | 例 | 走哪 |
|---|---|---|
| 行为与读数 | 某条 gate 的输出与文档不符、doctor 全绿但库不对 | issue 标题写 `behaviour/<件名>`，附命令与末行读数 |
| 文档与格式 | README 命令照做失败、章号或行宽不合规 | issue 标题写 `docs/<件名>`，附原文与机械闸输出 |
| 仓规与许可 | `AGENTS.md` 硬线、`LICENSE` 与 `PATENTS` 条款疑问 | issue 标题写 `repo`，附条款原文 |

安全问题走 `SECURITY.md`，不进本仓三类反馈。

## 2. 采用版本与响应

采用版本：随本仓 v1.0.0 发布。响应人是本仓维护者（联系人），托管启用后走 issue；时限 3 / 10 个工作日。

## 3. 本地差异

- 零外部依赖：只允许 `better-sqlite3`；HTTP 用 `node:https`、进程用 `node:child_process`，不引入库。
- 不引入测试框架：验收靠命令与输出断言；`tools/` 下测试、量具与扫描脚本以 package.json 的 test 清单为准经 `npm test` 执行（`s1a-runner.js` 由 CI 单独步骤跑）。
- 五条硬线以 `AGENTS.md` §3 为正本，本件不复述。
- 判据正文不进本仓，判据只从 `$S1A_CRITERIA_DIR` 读。

## 4. 提交前自查

`npm test` 含外部 SEAL 断言（A9/C5 缺 SEAL 判 FAIL）。准备段 `&&` 串联；测试段不短路（单步失败记 `FAIL=1` 续跑，末尾按 `FAIL` 给退出码）。先建 `sofagent-seal`：
```sh
P=.seal/seal-cli; git clone --depth 1 https://github.com/KongFangXun/sofagent-seal.git $P && npm --prefix $P ci
npm --prefix $P run build && export S1A_GATE_SEAL_BIN="$PWD/$P/dist/cli.js" S1A_SEAL_CLI="$PWD/$P/dist/cli.js"
npm test && H=$(mktemp -d) && S1A_HOME=$H node bin/s1a.js migrate && S1A_HOME=$H node bin/s1a.js doctor   # 期望 fail 0
```
