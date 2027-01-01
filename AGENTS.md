# AGENTS.md

面向在本仓改代码的 agent 与人的作业须知。/ Working notes for anyone — human or agent — changing this repo.

## 1. 技术栈 / Stack

- Node ≥ 22（`engines` 已锁）/ Node 22 or newer, pinned in `engines`
- better-sqlite3 直连 SQLite 单文件，同步 API / direct synchronous SQLite access
- 无编译步骤、无框架、无 ORM / no build step, no framework, no ORM

## 2. 不可训红线

三项永远不可用模型自训替代人工定义。违者产出作废，不进版本。
三项默认不改、不删；确需改，须项目所有者批准，同批改本节与全家族副本，记该版 `changelog` 并判 `X`。

| # | 红线 | 含义 |
|---|---|---|
| R1 | 问句集不可自训 | 判据用的问题由人定义，不得由模型生成后自用 |
| R2 | 阈值不可自训 | 通过线与置信门限由人定，不随训练结果回调 |
| R3 | 判据定义权不下放 | 判据 schema 只在 `sofagent-s1m` 定义，其余仓只消费；`sofagent-seal` 只按 schema 校验并盖章 |

### 目录职责 / Layout

| 路径 Path | 职责 Role |
|---|---|
| `bin/s1a.js` | CLI 壳：16 个子命令 + `--version` / `-v` / `--help` / `-h`（后两者显式 rc=0；空参与未知命令 rc=1），`s1a --help` 列全；核心六个 `migrate` / `doctor` / `trigger` / `task` / `audit` / `gate`，只做分发与退出码 |
| `src/schema.sql` | v1 DDL：六表 + 二十五个 trigger（v1 自带）+ 四个索引；列名逐字冻结，**不再改** |
| `src/migrations/v2.sql` | v1→v2：`criteria_state` 重建加 `CHECK (is_current IN (0,1))`；列数列名不变 |
| `src/migrations/v3.sql` | v2→v3：只加 `sanitize_map` 一张本机可逆映射表；六表零改动 |
| `src/migrations/v4.sql` | v3→v4：加 `criteria_draft` · `criteria_set_pointer` · `instance` 三表；六表零改动 |
| `src/migrations/v5.sql` | v4→v5：只加 `provider_bench` 标定读数表；六表零改动 |
| `src/migrations/v6.sql` | v5→v6：`thresholds` 只追加——`value` 不可 UPDATE、行不可 DELETE、同主键不可覆盖；六表零改动 |
| `src/migrations/v7.sql` | v6→v7：`thresholds` 行 `(id,version,value,tenant_id)` 整体不可变，替换 v6 窄版；复核/退役三列仍可改 |
| `src/migrations/v8.sql` | v7→v8：`judgments` 行存在即拒插入，封 REPLACE / INSERT OR REPLACE 旁路 |
| `src/migrations/v9.sql` | v8→v9：给老库补 `tasks` 的 INSERT 侧四道闸、DELETE 闸与事件写出口闸（新库 v1 已建，v9 空操作） |
| `src/migrations/v10.sql` | v9→v10：给老库补 `task_event` 的 UPDATE / DELETE 闸与 `criteria_state` 三面闸（新库 v1 已建，v10 空操作） |
| `src/migrations/v11.sql` | v10→v11：给老库补 `tasks.updated_at` 单调闸、状态迁移前进闸与 `thresholds` 三面写出口闸（新库 v1 已建，v11 空操作） |
| `src/migrations/v12.sql` | v11→v12：三条 `tasks` 闸 DROP 重建为五合取（b1r2 删重言式 EXISTS，状态闸 `trg_tasks_status_via_event` 新库 v1 即有、本步对它为 noop 重建；两道 updated_at 闸改 `julianday` 数值比）并给附属六表补十八道写出口闸（`ai_node_registry` 三闸新库 v1 已建；其余五表 v3–v5 才建、其十五闸只住本件，新库走到 v12 首次落） |
| `src/migrations/v13.sql` | v12→v13：`no_overwrite` 补复合唯一键（tenant_id, owner, idempotency_key）换血收口；补 `tasks` UPDATE 写出口闸与诞生列冻结闸、`judgments` INSERT 写出口闸 |
| `src/migrations/v14.sql` | v13→v14：`judgments` 加 `abstain ⟺ ask` CHECK；SQLite 不能对既有表加 CHECK，按 v2 同式重建表，随旧表删掉的索引与四条 trigger 一并重建 |
| `src/trigger-list.js` | trigger 名单（纯数据）：全部具名 trigger 与「哪些住迁移件」；doctor 存在性检查与源文件一致性从此取 |
| `src/trigger-shapes.js` | 形状判据：每条 trigger 的事件 / 表 / OF 列 / RAISE 无条件 / WHEN 合取析取项集合；源文件一致性（同名多处定义时核迁移链最后一处与 `schema.sql` 的定义，被后步 DROP 重建取代的历史定义不核） |
| `src/migrate.js` | 幂等迁移，`MIGRATIONS` 步进表逐版本包事务并写版本号；失败整步回滚 |
| `src/doctor.js` | 结构自检 + 约束负样本 + 版本上下界；探针在 SAVEPOINT 内跑并回滚 |
| `src/task-writer.js` | **唯一写出口**：`createTask` / `transition` / `insertJudgment` / `recordEvent` / `transferAssignee` 等七个写口（见 `src/task-writer.js` 导出），不导出裸 UPDATE；`transferAssignee` 是 `assignee` 的唯一写口，转派时 `hops` 同步 +1（同名不算转派） |
| `src/trigger/` | 触发面：配置校验 · 注册表 · 五字段 cron · 文件监听 · 游标与幂等键。五字段 cron 按 UTC 求值；`--at` 取 ISO8601 且必须带 `Z` 或 `±HH:MM`，不带时区 rc=2 |
| `src/gate/` | 门控层主行：判据只读装载 · 判定件桩与 provider 位 · 十档读表 · 请求编排。一次请求八步同序：切分 → 自答 → ③ 压缩 → ④ 出域面 → ⑤ 执行前门控 → ⑥ 二跳闸 → ⑦ 路由 → ⑧ 后置三门（④ 出域面被拦只把路由降 `local`、照常落判定 rc=0，记录值仍是判定值；④ 出域管道未就位（如 `S1A_SANITIZE=off` 且命中出域）则不写判定、rc=2；⑤⑥ 任一拦下不写判定、各留一条事件、rc=2；零命中直通也先过 ⑤pregate 与出域开关，再走频控 + canary）。读表 fail-closed：`derived` 态读不到阈值表（退役或从未复核）转 `ask` 等人，不派发；`provisional` / `suspended` / 未注册三态不可复算（replay 已标 not-replayable），同样转 `ask`，不读阈值表、不按 `local` 放行。影子模式 `S1A_GATE_SHADOW=1` 保留，但把非 `local` 动作降级真派发时必留一条 `shadow-override:<动作>→local` 事件，留痕失败即路由 rc=2 |
| `src/gate/` 判据装载 | `loader.open()` 才重装，不监听文件不自动重载（判据是权限）；`pick()` 按 `(tenant,user,criterion_id)` 定版，`user` = `tasks.owner`，同 owner 同判据恒同版；灰度比例读 `S1A_GRAY_PCT`，缺省 10（%），须为 [0, 100] 内的数，非法值 `gate` 抛、`doctor` 报 FAIL（invalid ratio throws in gate and FAILs doctor, default `10`）；`score` 无读表口径，进链即报原因并置 `blocked` 转人 |
| `src/gate/` 候选口径 | `candidates` 是 `dist` 的落键顺序与决定件的候选顺序：**`choice` 必须显式声明 `candidates`**（未声明装载即 rc=2，top1 无候选集）；`noul` 可不声明；数组形态必须声明 `candidates`（按位置映射）；两者都只认显式声明，不拿 `match` 兜底 |
| `src/gate/` 保留名 | 候选名不得是 `__proto__` / `prototype` / `constructor` 等保留名（落键会打到原型链，装载即拒） |
| `src/gate/` 探针 | `gate probe` 的合成判据候选固定 `yes` / `no`，`S1A_STUB_DIST` 要与之匹配（别的键集报键集不符 rc=2） |
| `src/gate/compress/` | ③ 压缩：单元切分 · 参数读表 · 双判定四态 · 确定性 digest · 机械白名单 |
| `src/gate/declarations.js` | 动作声明表：`action_ref` / `when` / `reversible` / `approvers` |
| `src/gate/egress.js` | 出域面：只有 `escalate` 出域，出域前必过脱敏，被拦降 `local` |
| `src/gate/twohop.js` | 二跳闸：派发前**现读** `tasks.hops`（不吃入口快照，同一次运行里判据链切档已加过层数），达阈值不派发、转人、记 `twohop-blocked:` 事件，`gate run` 退出码 `2`；样本由转派写出口 `transferAssignee` 产生 |
| `src/gate/canary.js` | 会话 canary：每次执行打本会话标记，检出别家标记即判串台；`S1A_CANARY_FAKE` 仅测试注入，且须同时 `NODE_ENV=test` 才生效（`src/gate/dispatch.js`） |
| `src/gate/ratelimit.js` | 直通频控：按 `(tenant, source)` 的分钟窗口计数，超阈转人 |
| `src/gate/flags.js` | 功能开关：读 `$S1A_HOME/flags.json`，缺省全 false |
| `src/gate/sanitize/` | 脱敏管道：5 类识别 + 校验位 · 四步替换与映射 · 本机可逆映射表读写 |
| `src/gate/criteria-set.js` | 判据集版本 hash 与指针事件（翻 `is_current` 与写指针同事务） |
| `src/gate/instance.js` | 实例注册 · 心跳窗口 · 按 `(tenant,user)` 粘性选实例 · 超容溢出标 `non-primary` |
| `src/workshop/` | 判据车间：草案产物落点 · 发布门八态状态机（门内尺子是桩） |
| `src/gate/deciders/` | 判定件三档：`stub`（桩，缺省）· `self`（spawn 本地 CLI）· `remote`（`node:https`，授权闸在前；真实 System One 协议：`Authorization: Bearer` + `{model, state:'', questions:{q0}}`，回包 `answers.q0` 的 `noul` / `probabilities.c0..cN` + 旧 `{dist}` 兼容，`score` 原语 fail-closed 拒发）· 有序链与熔断；dist 两形态（对象 / 数组）皆收，校验唯一正本在 `deciders/dist.js` 的 `normalizeDist`（`decider.js` 与两档都复用，不另存校验）；可配 `S1A_DECIDER_CMD`（优先）/ `S1A_DECIDER_CLI`（次选）/ `S1A_DECIDER_TIMEOUT_MS` / `S1A_DECIDER_MODEL`（remote 档模型名，缺省 `Intern-Decision-4B`）；出网授权闸见 §3 硬线 3 |
| `src/calib/` | ECE 等宽十档加权与分档表（阈值标定的读数载体） |
| `src/gate/executors/` | 本地执行档桩：`stub-echo` + `$S1A_HOME/executor.log` 记一次调用 |
| `src/cli/` | 13 个文件（12 个命令：`trigger` / `task` / `audit` / `gate` / `sanitize` / `workshop` / `instance` / `export` / `replay` / `bench` / `seed` / `test`；另 `flags` 共享解析），只做参数解析与输出。`task` 两个子动词：`transition`（迁移）与 `ensure`（幂等建任务：缺即建、在即返同一 id；幂等键是 (tenant, owner, idempotency_key) 三元组；建行只经 `task-writer.createTask`，事件先于行；`--ts` / `--id` 显式拒 rc=2） |
| `src/audit/` | SEAL spawn 契约：只读 `--version` 与 `trail --verify` 的 rc，不写链 |
| `src/export/` | 导出打包：`bundle.js` 六张结构表 + 判据引用清单 + manifest；`restore.js` 校验还原；`signature.js` Ed25519 可选签名 / 验签（缺签 / 坏摘要 / 跨包 sig 全拒） |
| `src/replay/` | 复算报表：`report.js` 单条四元组、整库一致率与不可复算计数；`reeval.js` 重算判定 |
| `src/doctor-probes.js` | doctor 裸连接负样本探针：伪造事件行 / 改写删除事件·判据状态·阈值行；独立成件使 `doctor.js` 留在 300 行线内 |
| `src/trigger-shapes-v13.js` | v13 新增 trigger 的形状判据（单独一份，免 `trigger-shapes.js` 过 300 行线） |
| `src/selftest/` | 行为尺（`s1a test --group A\|B\|C\|D\|all`）：夹具每 case 自建 mkdtemp 库 · 四态 runner · A/B/C/D 四组 84 条行为锁（D 组 5 条锁契约收口）；rc 不只数 FAIL，另对账外部锚点；`rc=0` 只表示无 FAIL，`not-measured` / `partial` 不是通过 |
| `src/selftest-keys.js` | 行为锁**外部锚点**（在 `src/selftest/` 之外）：四组每条锁的键与允许态；runner 据它判「键集合相等 + 态在允许集内」，删锁 / 降级成 not-measured / 断言恒 true 都会红并点名 |
| `tools/s1a-ruler.js` | 门禁面量具（ratchet 外尺，纯静态、只读）：`gate_pass`（全 `.js/.mjs/.cjs` 语法 + test 脚本**真的调用** `bin/s1a.js test`）· `docs_fail`（>120 码点行，代码块不豁免，只豁免真表格）· `loc_violation`（全仓 >300 行 `.js/.mjs/.cjs/.ts`）· `deps`（四类依赖键数）。**固有边界**：`LIMIT_LOC` / `LIMIT_COL` 与被测树同仓，同一次提交可一起改；本尺子保证「读树即可算、读数可复算」，不防恶意同批改 |
| `templates/` | 五件本体空表（`objects` · `actions` · `verify` · `bots` · `graph`）：给别人填；示例行删掉即可 |
| `ontology/` | 同一套件填本仓真实数据的实例：任务 · 判定 · 判据版本 · 阈值 · 触发器 · 实例六对象与七动作 |
| `plugin/` · `skill/` | `plugin/` Cordis 插件子包（TS 源码、独立 package.json，`npm run build` 产出 dist/）· `skill/` agent 技能说明文档 |
## 3. 五条硬线 / Five hard lines

1. **列名逐字冻结。** 六表列数与列名（19/22/8/7/7/7）不得增删改；改字段先改上游正本，再同步本仓。/ Column names are frozen; change the upstream spec first.
2. **状态迁移只走 `task_event`。** `tasks.status` 的 UPDATE 同一事务须有事件行，事件时间落在新旧 `updated_at` 之间。/ Event in same tx required.
   - `judgments` 只追加，UPDATE 与 DELETE 都被拒。/ Judgments are append-only.
   - **同值 UPDATE 也会被拒**：写入方只在值真变时发 UPDATE。/ A same-value UPDATE of `status` is rejected too.
   - **终态只进不出**：`done` / `failed` / `cancelled` 经 `transition()` 迁出即拒（`TERMINAL_STATUS`），判在 INSERT 前、无事件；`delegated` 不封。
     Terminal states are one-way; leaving them throws before any event row; `delegated` stays free to move.
3. **零外部依赖。** 单文件 SQLite，不引入 DB 服务、ORM、第三方库，运行期不联网。/ Single-file SQLite; no DB service, ORM, or runtime network.
   - **脱敏禁模型**：只有正则与校验位；禁同义改写、禁删段落、禁上云。/ Regex and checksums only: no model, paraphrase, deletion, or cloud.
   - **判据装载不热加载**：`loader.open()` 才重装；不监听、不自动重载（判据是权限）。/ Criteria reload only via explicit `loader.open()`.
   - **判定件出网须显式授权**：第三方档要 `S1A_M3_AUTHORIZED=1` 且 `S1A_DECIDER_KEY` 非空才发请求；自研档只 spawn 本地 CLI。无授权即不可达，不是「降级」而是「关着」。
     A third-party decider needs explicit authorisation and a key; without both it is unreachable.
4. **代码红线。** 单文件 ≤ 300 行，函数 ≤ 50 行，双语注释；不为测试改测试。/ ≤ 300 lines/file, ≤ 50/function, bilingual comments, no test patching.
   - 授权改测试登记：`de419a9`（2026-12-16，所有者授权 · R1-07）——A4 锚点由硬编码 44 计数改为 `TRIGGERS` 具名集合比对；此后改测试锚点须同批在此登记提交与理由。
   - 授权改测试登记：`2272018`（2026-12-25，所有者签核）——B 组锚点 47→52，新增 B48–B52 为 `task ensure` 五锁，
     住 `selftest/ensure-locks.js`（幂等翻转 / 三元组 / 事件先于行 / 显式拒 / digest 形状）。
   - 授权改测试登记：本批（2026-12-27，RP-15 M5 所有者指派）——B 组锚点 52→55（总锚 81→84），新增 B53–B55 为
     第三方 System One 协议三锁，住 `selftest/egress-locks.js`（请求体形状 / 回包解析 / 静态守）。
5. **状态写入只经 `src/task-writer.js`。** 触发面、CLI、门控层都调它，不自己拼 `INSERT INTO task_event` 或裸 `UPDATE tasks SET status`；
  压缩 hash 也只经 `setCompressionDigest` 与 `setResult` 写。该模块对外恰七个函数：`createTask` · `insertJudgment` ·
  `setCompressionDigest` · `setResult` · `transition` · `recordEvent` · `transferAssignee` （`recordEvent` 是非迁移留痕：veto
  这类不搬状态、但必须留一条带 reason 的事件，`reason` 必填； `transition` 拒绝从终态 `done` / `failed` / `cancelled` 迁出，判在 INSERT 之前，被拒时不留事件行）。
   - Status writes go through `src/task-writer.js` only — no ad-hoc event INSERTs or bare
     `UPDATE tasks SET status` anywhere else. `recordEvent` is the one path for a trace that
     does not move the status (a pre-gate veto); its `reason` is mandatory.
   - **结构自检探针除外**：`doctor` 的负样本必须裸写才能验「裸写被 trigger 拒」，且全在 SAVEPOINT 内回滚、不产生业务写。
   - Exception: the structure self-check probes must write raw to prove raw writes are rejected;
     they run inside a SAVEPOINT and roll back, leaving no business write behind.

## 4. 约束速查 / Constraints at a glance

| 约束 Constraint | trigger |
|---|---|
| ① 状态迁移只走事件 | `trg_tasks_status_via_event` |
| ② 判定只追加 | `trg_judgments_no_update` · `trg_judgments_no_delete` |
| ③ `hops` 只随转派增 | `trg_tasks_hops_on_transfer` |
| ④ 事件行只经写出口（裸连接无 `s1a_writer_permit()` 即拒） | `trg_task_event_writer_guard` |

`hops` 转派语义：原任务不换 `id`，`hops` +1 记审计深度；同名再派不算转派、`hops` 不动。
/ A transfer keeps the task id and bumps `hops` by one as audited depth; the same assignee is no transfer.

## 5. 不做 / Out of scope

- 判据正文与其 schema：本仓只读，正本在别处。/ Criteria bodies live elsewhere; this repo only reads.
- 审计写链的真写入由外部审计组件负责，但必须走同一条写出口（见 §4 ④）。
  The audit write chain belongs to an external component, but must go through the same writer.
- **写出口凭据是防误用机制，不是隔离边界**：同进程代码可自己注册
  `s1a_writer_permit`（SQLite 无进程内隔离）， 挡的是「裸 SQL 误写」，挡不住「有写权限者的蓄意绕行」。实测三条绕法——`DROP TRIGGER` → 伪造行 → 装回原定义
  （装回用 `CREATE TRIGGER IF NOT EXISTS`，与 v9+ 迁移同形，`doctor` 事后全绿）；`PRAGMA writable_schema` 直接改 `sqlite_master` 里的 WHEN
  子句； 注册同名 UDF 顶替写许可函数。三条都是 SQLite trigger 的物理边界，本仓不修、不声称覆盖。 跨信任域的写入隔离不在本仓射程内，`doctor` 有一条 `known-boundary` 读数显式测出第三条。

  The writer permit is misuse protection, not an isolation boundary: it stops stray raw SQL, not a writer with intent.
  Three bypasses are physically available to anyone holding the write handle — drop/forge/recreate, `writable_schema`,
  or registering a same-named UDF — and this repo neither fixes nor claims to cover them.
