---
name: cordis-plugin-sofagent-s1a
description: s1a 门控五时机转发插件说明——入口命令、最小判据、构建方式与故障行为的简短指针。
---

# cordis-plugin-sofagent-s1a

s1a 门控五时机转发插件——桥接仓内 `bin/s1a.js`。

（seam: tools/pre-execute + fs/write-intent + agent/turn-stopping + fs/edit-intent + agent/session-start）

## 1. 步骤与判据

- 入口命令：`gate run --preview --task <id> --input <text>`（只读预览咨询，不改真实任务状态与账本）；超时 500ms。
- 最小判据：只转发 gate run；仅策略拦截标记否决；`gate:` 运行错误/运行异常按 fail-open 降级而非否决；弃权转人工；不可达记「未审」日志。
- 写面拦截以抛错中止写盘；本机后端不消费约定拒绝对象，不声称返回拒绝对象即已拦盘。

## 2. task_id 来源、路径与环境前置

- `task_id` 事件来源：`preExecute` 取 `exec.task_id` / `exec.taskId` / `exec.arguments.task_id` / `exec.arguments.taskId`；
  `writeIntent` 取 `target.task_id` / `target.taskId`；`turnStopping` 取 `payload.task_id` / `payload.taskId`。
- 兜底：事件未带 `task_id` 时读 `S1A_GATE_TASK_ID`；若仍缺失，不虚构 default 任务，`gateRun` 返回 `unavailable` +
  `TASK_ID_MISSING`，按 fail-open 降级放行（不是「已审通过」），`turnStopping` 不 steer。
- 路径解析与回退：候选序 `S1A_GATE_REPO_ROOT` → 模块目录向上找 `bin/s1a.js` → `S1A_GATE_FALLBACK_ROOT`
  （冒号/逗号多根）→ 旧兼容相对路径；根不可达或旧树不认 `--preview` 即换下一候选，业务结果不换根；
  候选用尽才 fail-open。脱离 `<repo>/plugin/<pkg>` 安装时配前两者之一指回真仓。
- 转发旗标用 `--flag=value` 等号形态；`--action` 只来自显式 `actionRef`/`action_ref`，不取工具名 `action`。

## 3. 构建

离线零依赖：`npm run build` 产出 `dist/index.js`（另含 lifecycle / client / fallback 三件）；下游不可达时 fail-open。
