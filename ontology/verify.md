# 自用本体证件：怎么知道这份自用本体没白建

按 `templates/verify.md` 的节序裁：用法 · 能力问题清单 · 观测表 · 反例。空表在 `templates/verify.md`。

## 1. 用法

建完验一次（第 2 节），每次改 schema 或门控后验一次（第 3 节）。本件验的是「这份自用本体有没有如实反映本仓」，
不验产品本身；产品判据在 `AGENTS.md` 与 `s1a test`。落点列指回本体行：`objects#<节>/<行键>` 或 `actions#动作表/<动作>`。

## 2. 能力问题清单

| # | 问题 | 谁问 | 答得出吗 | 落点 | 谁执行 |
|---|---|---|---|---|---|
| 1 | 这条任务现在什么状态、谁在改 | 复核者 | 是 | `objects#状态表/任务·running` | 命令 `sqlite3 <db> "SELECT status,assignee FROM tasks WHERE id='<任务 id>'"`（seed 库的 id 是 `seed-task-1`；`?` 占位符 CLI 不绑定，字面执行会零输出） |
| 2 | 这条判定用的哪版判据、分布是多少 | 复核者 | 是 | `objects#关系表/引用` | 命令 `SELECT criterion_version, probability FROM judgments` |
| 3 | 这份判定记录能不能带走复算 | 复核者 | 是 | `actions#动作表/gate run` | 命令 `s1a export --tenant <t> --to <dir>` 后 `s1a replay --judgment <id>` |
| 4 | 哪些判定用了已退役的判据版本 | 维护者 | 是 | `objects#状态表/判据版本·退役` | 命令 `sqlite3 <db> "SELECT task_id FROM judgments WHERE criterion_version NOT IN (SELECT version FROM criteria_state WHERE is_current=1)"` |
| 5 | 这条判定的概率分布是不是真的 | 复核者 | 否 | — | 人读，本版判定件是桩 |
| 6 | 阈值该不该派生 | 维护者 | 否 | — | 人读，≥300 样本门槛未到 |
| 7 | 两档判定件并跑一致率多少 | 维护者 | 未测 | — | 命令 `s1a bench`，需 moark 授权 |
| 8 | 这套本体在多机部署上跑成什么样 | 维护者 | 未测 | — | 人读 |

第 5–6 问答「否」是设计边界：桩不是真模型、派生门槛未到。第 7–8 问未测：无授权环境、无多机载体。
答「否 / 未测」不查落点行键，所以这些行的落点只是指路，不是结论。

## 3. 观测表

| # | 观测什么 | 看到什么算对 | 不对改哪条 | 谁执行 |
|---|---|---|---|---|
| 1 | 裸写 status 会不会被拒 | `UPDATE tasks SET status` 无事件行即 ABORT | `actions` 第 2 节「task transition」 | 命令 |
| 2 | judgments 改删会不会被拒 | UPDATE / DELETE 均 ABORT | `objects` 第 5 节判定 | 命令 |
| 3 | export 会不会写库 | 导出前后各表行数相等 | `actions` 第 3 节「export」 | 命令 |
| 4 | 行为尺四态 | `s1a test --group all` 末行 fail 0 | `actions` 第 2 节 | 命令 |
| 5 | 结构是否仍合规 | 本体校验器在兄弟仓 `../sofagent-fdeing/tools/check-ontology.mjs`（须并排克隆），执行 `node ../sofagent-fdeing/tools/check-ontology.mjs --root ontology --state-dir "$(mktemp -d /tmp/s1a-onto-XXXXXX)"`（`--state-dir` 指根外临时目录，兼容无 `.git` 交付副本的根内拒写守卫），七门全绿、rc=0；单独克隆本仓时该项记 not-measured | 红了看报的哪一个门，改对应表 | 命令 |

前四条由 `doctor` 负样本、`s1a test` 与 export 对拍承担；第 5 条是本体的结构门，`--root` 指本仓 `ontology/`。

## 4. 占位符

空表在 `templates/verify.md`（能力问题与观测表都可照抄改）。本件只放本仓这一套实例。

## 5. 反例

- **拿本目录当产品验收**：它是自用记录，判不了门控该不该 escalate。
- **把「答得出吗」全填「是」**：桩那一格现在就该是「否」，全填是等于没验。
- **只数追加不数拒**：追加十条、裸写没被拒，照样是约束没落地。
- **落点写成散文**：「见 schema」不是落点；落点必须是能解析的本体行键，否则门 7 读不出。
