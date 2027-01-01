# 自用本体对象件：六个东西

按 `templates/objects.md` 的节序裁：候选表 · 属性表 · 系统绑定表 · 状态表 · 当前状态 · 关系表。
空表在 `templates/objects.md`，本件只放实例；当前状态与占位符两节为实例特有，空表无。

## 1. 用法

一个对象一节，列名不许改。判断前只读第 6 节「当前状态」六行；改状态走 `actions`，不手改。
本实例不省列：模板各表逐列填齐——省任何一列，七门就读不出判据载体列（省列口径见本目录 `README` 第 4 节）。
六个对象各有一张表或配置件：任务 ↔ `tasks` · 判定 ↔ `judgments` · 阈值 ↔ `thresholds` · 判据版本 ↔ `criteria_state` ·
实例 ↔ `instance`（v4 迁移加表）· 触发器 ↔ `$S1A_HOME/triggers.json`（仓外配置，表内 `trigger_id` 逻辑引用，无 SQLite 外键）。

schema 共 11 张表：6 个对象中 5 个各对应一表（触发器是配置件 `triggers.json`，不占表），另 5 张
（`task_event` · `sanitize_map` · `criteria_set_pointer` · `criteria_draft` · `provider_bench`）
是留痕或映射件，不单独立对象；再加 1 张 `ai_node_registry` 注册表（`assignee` 列引用其 id）。
TODO-PRODUCT：`ai_node_registry` 全仓暂无读写，保守不删表；产品层决定启用或退役后再动。

## 2. 对象候选表

| 候选名称 | 业务定义 | 真实实例 | 来源系统 | 状态与动作 | 负责人 |
|---|---|---|---|---|---|
| 任务 | 一条可派发的工作单位，账本单位，状态迁移只走 `task_event` | `npm test` seed 夹具的 1 task | 本机 SQLite（`tasks` 表，19 列） | pending · running · awaiting_human · done · failed（九态中的五个在本体登记，另四态 awaiting_decision / blocked / cancelled / delegated 同走 task transition） / trigger tick · task transition | 任务 owner |
| 判定 | 一次门控的判定记录，只追加不改，带判据版本与分布 | seed 夹具的 1 judgment（action=local · verdict=pass） | 本机 SQLite（`judgments` 表，22 列） | 已追加 / gate run | 任务 owner |
| 判据版本 | 一条判据的生命周期行，`is_current=1` 至多一行 | `criteria_state` 的 `lock.fix-07` v1（selftest 夹具） | 本机 SQLite（`criteria_state` 表，7 列） | 当前 · 退役 / set-version | 维护者 |
| 阈值 | 十档 → 动作映射的一版，行存在后 `value` 等主体列不可变（`reviewed_at` / `rejected_at` / `retired_at` 三列可改） | `thresholds` 的 id=default · version=1 | 本机 SQLite（`thresholds` 表，7 列） | provisional · derived · suspended · archived / 读表 | 维护者 |
| 触发器 | 五字段 cron 或文件监听的注册项，幂等键按分钟 / 按内容寻址 | `triggers.json` 的 cron 项 | `$S1A_HOME/triggers.json` | 启用 · 停用 / trigger register · trigger tick | 维护者 |
| 实例 | 执行体注册表 `instance` 的一行（v4 迁移加表），心跳窗内健康，按 `(tenant,user)` 粘性选用；超容顺延只在 pick 返回值标 `nonPrimary`，不写表 | `instance add --id i1 --capacity 1` | 本机 SQLite（`instance` 表） | 健康 · 不健康 / instance add | 维护者 |

## 3. 属性表

| 对象 | 属性名 | 类别 | 含义 | 来源与刷新 | 负责人 |
|---|---|---|---|---|---|
| 任务 | id | 身份 | ULID，时间有序，`tasks.id` 主键 | `task-writer.js` createTask · 不刷新 | 任务 owner |
| 任务 | status | 决策 | 九态之一（pending / running / awaiting_human / awaiting_decision / blocked / done / failed / cancelled / delegated），变更须有同事务 `task_event` 行 | 每次 transition | 任务 owner |
| 任务 | acceptance_when | 身份 | 机器可判的完成条件，建行时冻结 | createTask · 不刷新 | 任务 owner |
| 判定 | probability | 决策 | dist JSON，候选集上的归一分布 | gate run 每次写入 | 任务 owner |
| 判定 | criterion_version | 身份 | 判定时用的判据版本号 | gate run 时快照 | 维护者 |
| 判据版本 | is_current | 决策 | 1 = 当前指针行，同 criterion_id 至多一行 | 每次 set-version | 维护者 |
| 阈值 | value | 身份 | `{band_0..band_9: action}`，行存在后主体列不可 UPDATE（三生命周期列除外） | 人工推进时写 | 维护者 |
| 实例 | healthy | 决策 | 心跳窗内为 1，过窗为 0；超容不写表，只影响本次 pick | 每次心跳 | 维护者 |

## 4. 系统绑定表

本仓不接外部业务系统：对象全部住本机 SQLite 单文件，没有 HTTP 端点可绑（第三方判定件归 `gate/deciders/remote`，不是本体对象），故本表只有占位行。
有外部系统时才逐行填端点与外部主键（空表见 `templates/objects.md` 第 6 节）。

| 本体对象ID | 来源系统 | 取数端点 | 外部主键 | 字段映射 | 刷新方式 |
|---|---|---|---|---|---|
| — | — | — | — | — | — |

## 5. 状态表

| 对象 | 状态 | 谁能改到这一状态 | 改完写回哪 | 能否回退 |
|---|---|---|---|---|
| 任务 | pending | trigger tick 建行产出 pending（初始态） | `tasks` 表 | — |
| 任务 | running | task transition 产出 running | `tasks` + `task_event` | 可转 failed / awaiting_human |
| 任务 | awaiting_human | task transition 产出 awaiting_human（二跳 / 频控 / 转人） | `tasks` + `task_event` | 人工推进可回 running |
| 任务 | done | task transition 产出 done | `tasks` + `task_event` | 不可回退，只能新任务 |
| 任务 | failed | task transition 产出 failed | `tasks` + `task_event` | 可重派为新任务 |
| 任务 | awaiting_decision | task transition 产出 awaiting_decision | `tasks` + `task_event` | 人工推进可回 running |
| 任务 | blocked | task transition 产出 blocked | `tasks` + `task_event` | 人工推进可回 running |
| 任务 | cancelled | task transition 产出 cancelled | `tasks` + `task_event` | 不可回退 |
| 任务 | delegated | task transition 产出 delegated | `tasks` + `task_event` | 人工推进可回 running |
| 判定 | 已追加 | gate run 产出已追加（`insertJudgment`，只追加） | `judgments` 表 | 不可回退（append-only） |
| 判据版本 | 当前 | set-version 产出当前（翻 `is_current` 并写指针，同事务） | `criteria_state` + `criteria_set_pointer` | 指针行不删：换版落新指针行，同 hash 指回只刷 `effective_at`；要改当前版只能经 `pin` 显式指回 |
| 判据版本 | 退役 | set-version 翻新版本时旧版自然退役 | `criteria_state` | `pin --to-version <旧版>` 是显式指回（rc=0，同 hash 已有指针行只刷 `effective_at`，目标即当前版则幂等不插行），不是退役回退；不删行的是 `criteria_set_pointer` 指针行，但同 hash 不保时序 |
| 阈值 | provisional | 建行即 provisional（初始态） | `thresholds` 表 | — |
| 阈值 | derived | 人工推进（≥300 标注样本后由 bench 派生，本版未启用） | `thresholds` 表 | 不可回退，只能新版本 |
| 阈值 | suspended | 人工推进（维护者标 `rejected_at`） | `thresholds` 表 | 不可回退 |
| 阈值 | archived | 人工推进（维护者标 `retired_at`） | `thresholds` 表 | 不可回退 |
| 触发器 | 启用 | trigger register 产出启用 | `$S1A_HOME/triggers.json` | — |
| 触发器 | 停用 | 人工推进（维护者从 `triggers.json` 删项或注掉） | `$S1A_HOME/triggers.json` | 可重新注册 |
| 实例 | 健康 | instance add 注册产出健康（心跳续期同一 UPDATE） | `instance` 表 | 可过心跳窗转不健康 |
| 实例 | 不健康 | 人工推进（心跳过窗，`healthy` 由读侧判 0，不写表） | `instance` 表（由读侧推断） | instance add 或心跳即恢复 |

## 6. 当前状态

- **任务 `tasks`**：pending（`npm test` seed 夹具 1 行；生产库由宿主建行）
- **判定 `judgments`**：已追加（seed 夹具 1 行，action=local · verdict=pass）
- **判据版本 `criteria_state`**：当前（selftest 夹具 `lock.fix-07` v1 一行 `is_current=1`，`seed` 库此表为空；车间草案 `criteria_draft` 门内尺子是桩）
- **阈值 `thresholds`**：provisional（派生未启用：≥300 样本门槛未到）
- **触发器 `triggers.json`**：启用（仓内无该文件，由宿主投放）
- **实例 `instance`**：健康（`instance add` 后心跳窗内）

## 7. 关系表

| 关系名 | 从 | 到 | 含义 | 是否双向可查 | 谁维护 |
|---|---|---|---|---|---|
| 归属 | 判定 | 任务 | 一条判定属于一个任务 | 是（任务查判定、判定查任务都要） | 任务 owner |
| 引用 | 判定 | 判据版本 | 判定记下当时用的判据版本 | 是（换版本要能反查哪些判定用过旧版） | 维护者 |
| 读表 | 判定 | 阈值 | 一条判定按哪版阈值路由（`threshold_table_version`） | 否（阈值不反查判定） | 维护者 |
| 触发 | 触发器 | 任务 | 触发器到点建任务，`trigger_id` 逻辑引用 | 是（任务反查谁触发） | 维护者 |
| 指派 | 任务 | 实例 | 任务派给哪个执行体（`assignee`） | 是（实例反查它手上有哪些任务） | 维护者 |

## 8. 占位符

本件不放空表：空表在 `templates/objects.md`（「示例：任务」行删掉即可）。要的「占位符」问的是「能不能拿到可复制的空骨架」，答案在那里，不在这里放第二份。

## 9. 反例

- **把 DDL 抄进属性表**：两处正本，改一处必漏一处；属性表只准写属性名与出处。
- **手改「当前状态」**：状态只能由 `actions` 推进，手改等于伪造进度——`trg_tasks_status_via_event` 会拒。
- **把实质写进「判定」**：判定是 append-only 的一行，不是「我觉得该 escalate」。
- **省列不登记**：模板允许省列，但省了要在本目录 `README` 第 4 节逐条写明；本实例一列未省。
