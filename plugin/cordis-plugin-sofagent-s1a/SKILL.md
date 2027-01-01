---
name: cordis-plugin-sofagent-s1a
slug: cordis-plugin-sofagent-s1a
version: 1.0.0
displayName: s1a 门控插件
description: s1a 门控五时机转发插件：需要在工具派发前、写盘前与收尾时走仓内 s1a 门控时加载。只转发 gate run，不签发审批结论、不写判定件。
summary: 五时机接 s1a 门控的 cordis 插件。
tags:
  - sofagent
  - cordis
  - plugin
  - gate
license: LicenseRef-MITNC-1.1
homepage: https://github.com/KongFangXun/sofagent-s1a
---

# cordis-plugin-sofagent-s1a

s1a 门控转发：把五个时机的检查转到仓内 `bin/s1a.js gate run`，命中门控面才拦截或请求续跑。

（seam: tools/pre-execute + fs/write-intent + agent/turn-stopping + fs/edit-intent + agent/session-start）

## 1. 何时用

- 需要在工具派发前、文件写盘前、回合收尾时走仓内 s1a 门控判定时使用。
- 边界：只转发 gate run 命令与退出码；判据、概率与命中结论由仓内 s1a 本体决定，本插件不解释概率、不造判定结论、不签发审批。

## 2. 步骤

1. 各时机组装请求信封（`task_id`、会话、主体、动作、入参摘要、输入文本），调仓内 `bin/s1a.js gate run --preview --task <id> --input <text>`（只读预览）。
2. 解析行式输出：`verdict=pass / abstain` 与策略拦截标记（pregate veto / twohop / canary 等）；`gate:` 运行错或运行异常按 fail-open 降级，不作否决。
3. 前置时机：拦截返回否决，弃权转人工询问，其余放行；写面时机：拦截时抛错中止写盘；收尾时机：拦截时经续跑消息再走一步。

## 3. 最小判据

- 只调用仓内 `gate run --preview` 一条命令（只读预览，不推进真实状态/判定）；超时 500ms；清单外命令不进插件面。
- 下游真实返回拦截（退出码 2）才否决；弃权不直接拦；不可达、超时或异常按故障行为降级。
- 写面拦截以抛错反馈：本机后端不消费约定拒绝对象，不在文档里声称「返回拒绝对象即已自动拦截落盘」。

## 4. 反例

- 不在插件内补门控规则、解释概率或替本体下通过 / 不通过判断。
- 不把超时或不可达记为放行成功；不挂附加前置步骤订阅；不连远程判定服务。

## 5. task_id 与仓根定位前置

- `task_id` 事件来源：`preExecute` 读 `exec.task_id` / `exec.taskId` / `exec.arguments.task_id` / `exec.arguments.taskId`；
  `writeIntent` 读 `target.task_id` / `target.taskId`；`turnStopping` 读 `payload.task_id` / `payload.taskId`。
- 事件未带 `task_id` 时兜底读环境变量 `S1A_GATE_TASK_ID`；仍为空则不虚构 default 任务，返回 `TASK_ID_MISSING`
  不可达信封，按已披露的 fail-open 降级放行（不是「已审通过」），收尾时机不 steer。
- 仓根定位与回退：按候选序 `S1A_GATE_REPO_ROOT` → 从插件模块目录向上有限层找含 `bin/s1a.js` 的目录 →
  `S1A_GATE_FALLBACK_ROOT`（冒号/逗号分隔多根）→ 旧三层上跳兼容路径；某根不可达或为不认 `--preview` 的旧树
  （rc=1 + usage / `Cannot find module`）即换下一候选，trace 留每根坏码；业务结果（pass / block / 运行错 / 超时）不换根。
  绝不为了跑通而摘掉 `--preview`（只读意图不得升级成真写账本）。脱离仓内目录安装时配 `S1A_GATE_REPO_ROOT`
  或 `S1A_GATE_FALLBACK_ROOT` 指回真仓；候选用尽仍失败才走 fail-open。
- 动作与上下文：门控只透传显式 `actionRef`（或 `action_ref`）与 `context`，工具名 `action`（如 `Bash`）不当本体 `--action` 传。

## 6. 故障行为

判定源不可达、超时、缺 `task_id` 或进程异常时：按 fail-open 降级放行并记录可见日志「未审」（不是已审通过），返回不可达信封；收尾时机静默返回，不阻收尾，不崩进程，不伪造成功。仅命中明确策略拦截标记才否决或请求续跑。

## 7. 下一步读哪里

- 仓内 `bin/s1a.js gate run` 旗标与判据集；`src/gate/` 门控编排与裁决口径。
