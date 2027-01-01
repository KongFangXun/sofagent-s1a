# 自用本体动作件：七个动作

按 `templates/actions.md` 的节序裁：用法 · 动作表 · 全局约束 · 占位符 · 反例。空表在 `templates/actions.md`。

## 1. 用法

一条动作一行。`when` 写准入条件，效果写「改什么并写回哪」。七个动作只收**真改对象状态**的：`trigger tick` 属触发面（`trigger register` 由宿主投放 `triggers.json`，CLI 无），
`task transition` 属 `s1a task`，`gate run` 属门控层，`读表` 是门控层内按阈值路由的一步，`set-version` 属判据车间，`instance add` 属多实例。
`workshop advance` 只推 `criteria_draft.stage`（草案门位，不是本体状态）；`sanitize` 只写 `sanitize_map`；`export` 只读导出——三者按
`templates/actions.md` 第 2 节「只读对象也合格」不进本表，由第 3 节全局约束登记。效果列必须写出**目标状态名**，且必须是代码真的改的那一档。

## 2. 动作表

| 动作 | 作用对象 | when | 效果（改什么并写回哪） | 谁有权批 | 出错谁兜 |
|---|---|---|---|---|---|
| trigger register | 触发器 | 宿主投放 `$S1A_HOME/triggers.json`，形状合法且五字段 cron 可解析（按 UTC 求值）；CLI 不提供 register 子命令，`trigger list` 可核存在（cron 可解析性由 `tick` 校验）| 触发器状态改为启用；写回 `$S1A_HOME/triggers.json` | 维护者 | 配置校验拒即不注册 |
| trigger tick | 任务 | 触发器到点（`--at <ISO>`）且幂等键未用 | 任务状态改为 pending；写回 `tasks` 表 | 任何调用方 | 幂等键撞 `ux_tasks_idem` 即不重写：CLI 末行 `skipped <触发器 id>`，不插行、rc=0（与 `src/cli/trigger.js` 同口径） |
| task transition | 任务 | 新旧 status 不同，且同事务写 `task_event` 行；目标态为九态之一（pending · running · awaiting_human · awaiting_decision · blocked · done · failed · cancelled · delegated） | 任务状态改为 pending；任务状态改为 running；任务状态改为 awaiting_human；任务状态改为 awaiting_decision；任务状态改为 blocked；任务状态改为 done；任务状态改为 failed；任务状态改为 cancelled；任务状态改为 delegated；写回 `tasks` 与 `task_event` | 任务 owner | `trg_tasks_status_via_event` 拒裸写；同值 UPDATE 也拒 |
| gate run | 判定 | 任务状态为 pending / running / blocked，判据已 `loader.open()` | 判定状态改为已追加；写回 `judgments` 表（`insertJudgment`，只追加）——**仅命中判据的路由**；零命中直通也先过 ⑤pregate 与出域开关，再走频控 + canary，不写判定 | 任务 owner | 后置三门只报读数、不拦追加；`trg_judgments_no_update` 拒改；⑤pregate / ⑥二跳闸拦下不写判定、留一条事件、rc=2 |
| 读表 | 阈值 | gate run 路由前，判据 `criteria_state` 为 derived 且本租户有阈值行 | 只读十档 → 动作映射；路由结果作为 `threshold_table_version` 进判定行，阈值行不改 | 任何调用方 | 零行 / provisional / suspended / 未注册 → ask 等人，不读表 |
| set-version | 判据版本 | 命令为 `workshop pin --criterion <id> --to-version <n>`（`workshop set-version` 只读 hash，不写）；新版本行已存在，且与当前指针行不同 criterion 或不同 version | 判据版本状态改为当前；判据版本状态改为退役；写回 `criteria_state` 与 `criteria_set_pointer`（同事务，新版落当前、旧版落退役） | 人签 | 任一步失败整体回滚，不留半更新 |
| instance add | 实例 | `--id` 任意（同 id 再 add 即更新，`ON CONFLICT DO UPDATE`），`--capacity` 为正整数 | 实例状态改为健康；写回 `instance` 表（`healthy=1` 带 `last_seen`） | 维护者 | 缺 id 或 capacity 非正整数即拒；心跳过窗由读侧判不健康，不写表 |

七个动作与六个对象一一对得上：任务有 trigger tick 与 task transition，判定有 gate run，判据版本有 set-version，
阈值有读表，触发器有 trigger register，实例有 instance add（gate run 读实例选粘性，超容只在返回值标 nonPrimary）。
`when` 合起来覆盖全部情形：幂等键用过的不再建行，状态没变的不写事件，判据没装的不判，门位不邻的不进，版本相同的翻不动。

## 3. 全局约束

- `s1a workshop gate advance`：八态门位只推 `criteria_draft.stage`
  （draft → mechanical → crafted → labeled → regressed → gray → signed / rejected），`signed` 需 approver；
  翻 `is_current` 归 set-version。
- `s1a sanitize`：stdin 进 JSON 出，只写 `sanitize_map`（本机可逆映射）；不改判定行、不改任务行。
- `s1a export` / `import` / `replay`：出口三命令只读导出 bundle（带 sha256 清单）或只复算；export 一行不写，import 先全校再落库。
- 列名逐字冻结：六表列数与列名（19/22/8/7/7/7）不得增删改。
- 状态写入只经 `src/task-writer.js`：触发面、CLI、门控层都调它，不拼裸 UPDATE。
- 零外部依赖：单文件 SQLite，不引 DB 服务、ORM、状态库；判定件出网须显式授权。
- 脱敏禁模型：只有正则与校验位；禁同义改写、禁删段落、禁上云。

## 4. 占位符

空表在 `templates/actions.md`（三条动作各行可删可换）。本件只放本仓这一套实例，不另给骨架。

## 5. 反例

- **把 export 写成动作**：它一行不写；写进动作表就得编一个「状态改为」，那是伪造。
- **跳过事件直接改状态**：`UPDATE tasks SET status` 没有同事务 `task_event` 行，trigger 直接 ABORT——这是设计。
- **workshop advance 改判据指针**：它只改 `criteria_draft.stage`；翻 `is_current` 是 set-version 的事，混了就是越权——所以它不进动作表。
- **效果写相对说法**：「推进到下一档」没说改成哪一档，门 3 / 门 4 读不出，等于没写。
