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

Tier 1 的工作也可以提前在后台预取：当读数走到距离下一道 Tier 1 触发线 80% 的位置（且自动触发处于开启状态）时，CREMATOR 会从当前上下文和前缀缓存出发，在后台发起这一轮询问，普通步骤无需等待询问结果；等结果就绪后，在下一个安全的步骤或轮次结束时同步提交。本 fork 中预取默认开启；设 `prunePrefetch: false` 可关闭（关闭后清理仍走同步路径）。开启时每个 Tier 1 窗口会多出一次提前的判定询问；如果结果就绪前上下文发生变化，这次询问可能被丢弃（已发送的询问仍可能计费）。可以用 `prunePrefetchRatio`（`(0, 1)` 之间的数，默认 0.8）调整提前量。开启预取后，如果读数已经到达 Tier 1 触发线或宿主压缩点、而询问还在路上，当前步骤会最多等待 `prunePrefetchWaitMs`（毫秒，默认 10000，设为 0 关闭等待）让它结算，结算后直接应用结果并重新探测宿主压缩点，避免再强制跑一次清理；等待超时或被中断则退回原有的取消并同步清理的路径；轮次结束时的提交不会等待。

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

## 局限

CREMATOR 需要四条接缝：结果拦截、历史重写或程序化回退、追加式注册工具，以及静止期钩子（模型调用之间运行的钩子）。缺任何一条的 harness 都不支持。让它跑在目前不支持的 harness 上（比如 Claude Code、Codex 或 WorkBuddy）原则上做得到：在发往模型的请求到达 harness 前后拦截并转发这些请求。不过这是以后的事。
