# 自用本体业务图

按 `templates/graph.md` 的节序裁：图上有什么 · 元素行表 · 画图纪律 · 反例。空表在 `templates/graph.md`。

## 1. 用法

节点是对象，边是关系，规则与动作挂在节点上。图只画会随流程变化的那一类属性——身份类与决策类留在 `objects` 表里，不上图。
`graph` 与命令链不是一回事：`graph` 回答「一次门控涉及什么、它们怎么连」，命令链回答「先做哪一步」。

## 2. 图上有什么

五样全部来自本体工作表，本图只把它们摆到空间里，不新增元素。

| 元素 | 是什么 | 从哪来 |
|---|---|---|
| 节点 | 业务对象 | `objects` 第 2 节对象候选表 |
| 边 | 对象间的关系 | `objects` 第 7 节关系表 |
| 状态 | 节点当前处境 | `objects` 第 5 节状态表 |
| 规则 | 什么条件下允许 | `actions` 第 2 节动作表的 `when` |
| 动作 | 状态允许做什么 | `actions` 第 2 节动作表 |

## 3. 元素行表

一行一个元素，只判两件：类 ∈ 五类，「指回」可解到对应表的一行。节点该不该连这条边属人的判断，本表不判。
「指回」格式 = `<件>#<节标题>/<行键>`；行键按类取：节点 / 边 / 动作用该行第一列，状态为 `<对象>·<状态>`，规则为 `<动作>·when`。

| 类 | 内容 | 指回 |
|---|---|---|
| 节点 | 任务 | `objects#对象候选表/任务` |
| 节点 | 判定 | `objects#对象候选表/判定` |
| 节点 | 判据版本 | `objects#对象候选表/判据版本` |
| 节点 | 阈值 | `objects#对象候选表/阈值` |
| 节点 | 触发器 | `objects#对象候选表/触发器` |
| 节点 | 实例 | `objects#对象候选表/实例` |
| 边 | 归属 · 判定 → 任务 | `objects#关系表/归属` |
| 边 | 引用 · 判定 → 判据版本 | `objects#关系表/引用` |
| 边 | 触发 · 触发器 → 任务 | `objects#关系表/触发` |
| 边 | 指派 · 任务 → 实例 | `objects#关系表/指派` |
| 状态 | 任务 · pending | `objects#状态表/任务·pending` |
| 状态 | 任务 · running | `objects#状态表/任务·running` |
| 状态 | 任务 · awaiting_human | `objects#状态表/任务·awaiting_human` |
| 状态 | 判定 · 已追加 | `objects#状态表/判定·已追加` |
| 状态 | 判据版本 · 当前 | `objects#状态表/判据版本·当前` |
| 状态 | 实例 · 健康 | `objects#状态表/实例·健康` |
| 规则 | task transition 的 when | `actions#动作表/task transition·when` |
| 规则 | gate run 的 when | `actions#动作表/gate run·when` |
| 规则 | set-version 的 when | `actions#动作表/set-version·when` |
| 动作 | trigger tick | `actions#动作表/trigger tick` |
| 动作 | task transition | `actions#动作表/task transition` |
| 动作 | gate run | `actions#动作表/gate run` |
| 动作 | instance add | `actions#动作表/instance add` |
| 动作 | 读表 | `actions#动作表/读表` |
| 动作 | set-version | `actions#动作表/set-version` |
| 动作 | trigger register | `actions#动作表/trigger register` |

## 4. 画图纪律

1. 图上每个节点必须在候选表里有行，每条边必须在关系表里有行；图上有的，表里没有，就是图在说谎。
2. 节点只标当前处境，不标历史链——历史在 `task_event` 与 `changelog`，图上只留一格。
3. 规则写在边上而不是节点上：一条 `when` 拦的是某个动作，离开动作它就不是规则。
4. 图改了就同批改表；只改一处等于两份正本。

## 5. 反例

- **画成流程图**：出现「然后」「下一步」这类连线，说明画的是时间序，不是结构。
- **节点用岗位名**：写「门控员」而不是「判定」，岗位会改，对象不会。
- **图上多出表里没有的对象**：本图六节点全在候选表；多画一个，门 6 就判红。
