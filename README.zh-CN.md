# CREMATOR · 记忆焚化工

Compaction Reinvented, Erase Meaningless Agent Token Overhead Reversibly.

CREMATOR 是一个给编码智能体用的 TypeScript 库。工具输出落地后不久，它就把其中能证明已经没用的、或者被智能体标为“已忘掉”的内容删掉。它的办法是做减法：没用的、标为已忘的直接删，原地只留一条短记录——一次搜索落空，就留一条负面事实——而不是把历史改写成摘要。

[English](README.md) · [中文](README.zh-CN.md)

## 问题在哪

工具输出会不断堆进编码智能体的上下文，其中不少可能早已没用。传统的压缩，基本上就是让智能体来做摘要，这样做有损，而且常常让智能体把同样的文件白白再读一遍，垃圾又把上下文填满。有些现成的工具尝试确定性地删除或截断工具结果，但这样分不清哪些结果还有用、哪些是真垃圾，同样可能造成有损的结果。

CREMATOR 更偏向有选择的遗忘，而不是做摘要：记忆不再需要时，让智能体自己决定烧掉哪些。

## 性能

在连续 105 道题的编码会话中，当前形态的产品三次运行都没有发生宿主压缩，由折叠顶替了压缩的位置，计费中位数比对照组低 39.8%。此前两种形态会推迟压缩、省下 token；与轮次对齐的未修改 harness 运行相比，这证明了这个工具的各部分确实有效，即使形态还不完整也照样见效。

[![三次运行中每个助手轮次的峰值提示 token：使用本库（黑）与未修改的宿主（灰）对比](runs-vs-unmodified.png)](runs-vs-unmodified.png)

**当前形态的产品与随后立刻跑的未修改运行对比（这些配对使用 dsh v0.2.3）**

| 条件（n = 3） | 解出题数（中位数） | 首次压缩（中位轮次） | 压缩次数（中位数） | 总 token（M，中位数） | DeepSeek 成本（美元，中位数） | token 节省 | 成本节省 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.2.0（范围扩大） | 70 | 466† | 1† | 128.4 | $0.79 | 36.3% | 39.8% |
| 未修改的宿主 | 71 | 238 | 4 | 201.8 | $1.32 | — | — |

**此前两种形态与更早的未修改运行对比（这些配对使用 dsh v0.2.1）**

| 条件（n = 3） | 解出题数（中位数） | 首次压缩（中位轮次） | 压缩次数（中位数） | 总 token（M，中位数） | DeepSeek 成本（美元，中位数） | token 节省 | 成本节省 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.1.3（仅工具结果） | 73 | 448 | 2 | 156.3 | $1.29 | 34.5% | 15.3% |
| 未修改的宿主 | 70 | 288 | 4 | 238.6 | $1.52 | — | — |

每个条件各三次 105 道题的连续会话（dsh，400,000 token 上下文窗口），取中位数。总 token 与成本包含主轮次、删除查询，以及宿主的压缩或折叠；两个节省列都以同一配对中未修改的运行为基准。† 折叠顶替了压缩的位置。

来自论文（[paper.pdf](https://github.com/zman406986/Agent-Memory-CREMATOR/blob/main/paper.pdf)）。

## CREMATOR 做什么

CREMATOR 主要这样工作：每当新上下文到达预设阈值，就安排一轮清理（Tier 1），交给智能体判断。它给智能体发一张表，每个候选记忆占一行，问它哪些行可以放心忘掉。被忘掉的行各换成一条墓碑，写明删了什么、为什么删，省得智能体再去重读；墓碑里带着召回 id，智能体凭它能取回原文。

这一轮清理之后上下文还是太大（通常是在会话进行到几百轮之后），就有更激进的一步（Tier 2）顶替宿主的压缩：把较早的历史折叠起来，但用户消息、关键推理和工具结果，以及调用过的 skill 都保留，所以智能体仍然记得自己是怎样一路走到这里的全过程，只是开头几百步的细节简化了。Tier 3 是基于摘要的兜底办法，预计只有轮数涨到几千时才用得上。

下面截一段示意：表里只列两行，墓碑只列一条——那次 forget 删的是整个结果，所以墓碑里没有行范围：

```text
1. [Read] src/needle.ts (call #1) — line 1 of 3 ends with "first line" · line 3 of 3 ends with "third line" [3 lines]
2. [Read] config.ts (call #1) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1" [201 lines]

[not retained] src/needle.ts — about: auth retry path · necromancy recall:sha256:…
```

共享的会话设置在 CREMATOR 的弹出面板里；按模型区分的设置在 CREMATOR 插件行的配置页上。默认情况下，所有模型共用一套设置：CREMATOR 要不要自动运行，以及 Tier 1 清理从多大开始。

- 想让某个模型单独设置，在这个配置页里打开“differentiate settings for different models”（按模型区分设置），选中这个模型，再设“Auto cremate for this model”（这个模型是否自动焚化）和“T1 trigger size for this model”（这个模型的 T1 触发大小，可以填上下文窗口的百分比，也可以填 token 数）。
- “subagents always inherit parent session's settings”（子智能体一律沿用父会话的设置）是另一个开关。打开后，子智能体不管跑的是哪个模型，都用父会话的设置。分叉出来的会话不受它影响。
- 第一个开关关着时，所有模型仍共用那一套设置，和以前一样。
- 在 OpenCode 上，同样的设置写在它的 JSON 配置里。

## 安装

需要 Node `>=22.16.0 <23.0.0 || >=24.0.0`。

在 dsh 上装插件包，一条命令，挂载（harness 实例化出来的适配器）随包一起来：

```sh
dsh plugin --profile web add cremator-dsh
```

装完之后，dsh 的插件页会列出 CREMATOR，斜杠菜单里会多出 `/cremate`；直接输入 `/cremate` 也能触发同一轮清理。

用 OpenCode，或者不挂 dsh、只把任一适配器当库用：

```sh
npm install cremator-dsh
npm install cremator-opencode
```

`@cremator/core` 会自动装上。

OpenCode 的配置键和存储布局见 [packages/adapters/opencode/README.md](packages/adapters/opencode/README.md)。

## 包

| 包 | 内容 |
| --- | --- |
| [`@cremator/core`](packages/core/README.md) | 计量器、片段、规则、各类焚化规则、守卫、账本、回退规划器、引擎；core 从不导入 harness 代码。 |
| `cremator-dsh` | dsh 适配器：接缝映射、挂载入口、`forget` 和 `necromancy` 两个工具（`necromancy` 按召回 id 把忘掉的字节还原）。 |
| [`cremator-opencode`](packages/adapters/opencode/README.md) | OpenCode 适配器：在 OpenCode 2.4.0 的上下文钩子和菜单部件上包一层很薄的接缝映射；只有功能测试，真实运行的证据已撤回。 |

用 `npm install cremator-dsh` 或 `npm install cremator-opencode` 安装；`@cremator/core` 会作为依赖装上。

## 更新日志

### 0.2.4（2026-12-14）

- dsh：冷启动后，宿主一提供工具服务，`forget` 和 `necromancy` 就出现；同一根目录上的第二个挂载接手时，这两个工具保留（GitHub issue #12）。
- dsh：宿主晚公布的工具结果清理器会被保留，下一次移除就用上。
- dsh：命令集中途注册失败，不会留下已注册的命令；其中一个卸载抛错，清理仍会做完。
- dsh：宿主宣布命令变化时，命令集只重新注册一次，刷新不会因注册时发出的通知而反复。
- dsh：答复里只带一句错误时，这句话原样写在按下的提示上，不再报“这个对话里没有运行命令”。
- dsh：设置里换窗口或换模型，不用重启就作用到运行中的会话。
- dsh：对话里有回合在跑时，焚化按钮排进队列，不再被拒绝。
- opencode：查询父会话失败时，子会话不能再保存自己的设置。
- 被拒绝的通行保留拒绝码和细节。

### 0.2.3（2026-12-12）

- 被挡住的 Tier 2 停止在状态行上写已排队，不再写已让路。
- 折叠落地时只写一条消息，不再重印它替换掉的行。
- 同一根目录上的两个 profile 各自保留自己的数字。
- 重置、存为默认和单模型记录在保存时就作用到运行中的会话。
- 窗口变化只重置它判为无效的设置；状态行逐条说明。
- 测试夹具带上实际发送的工具 schema，精确折叠计数不再少 29 个 token。

### 0.2.2（2026-12-12）

- 保留范围跨过整行时，保留整行；后到的未命中把 unknown 路径升级为 miss。
- 增长规则在本行让路，从下一行开始生效。
- 折叠凭证按墓碑形状判定，不看开头文字。
- 分层行由存下的占比推导，在面板和 opencode 镜像里都落在精确 token 上。
- Tier 3 拒绝无法投影的前缀和流未结束的摘要。
- 重建标记随基线一起消亡；丢弃边界延后下一次基线。
- dsh：Tier 1 重建副本不再出现在对话记录里。opencode：冷压缩应用其已定的移除。
- 基准与检查的小修复。

### 0.2.1（2026-12-11）

缺陷修复

### 0.2.0（2026-12-11）

焚化范围扩大：不只焚化工具结果的记忆，还包括推理内容和工具调用的参数。

焚化现在分三层；上一层的结果没能把上下文降到配置的水平时，就升到下一层。

新增可保存的触发设置，可按不同会话和模型分别配置。

缺陷修复。

## 局限

CREMATOR 需要四条接缝：结果拦截、历史重写或程序化回退、追加式注册工具，以及静止期钩子（模型调用之间运行的钩子）。缺任何一条的 harness 都不支持。让它跑在目前不支持的 harness 上（比如 Claude Code、Codex 或 WorkBuddy）原则上做得到：在发往模型的请求到达 harness 前后拦截并转发这些请求。不过这是以后的事。
