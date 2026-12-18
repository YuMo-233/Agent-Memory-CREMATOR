# CREMATOR · 记忆焚化工

Compaction Reinvented, Erase Meaningless Agent Token Overhead Reversibly.

CREMATOR is a TypeScript library for coding agents. It removes tool output that is provably dead, or
that the agent marks as forgotten, soon after it lands. It works by subtraction: it removes what is
dead or marked forgotten and leaves a short record — a negative fact for a failed search — rather
than rewriting history into summaries.

[English](README.md) · [中文](README.zh-CN.md)

## Why

A coding agent's context fills with tool output that may no longer matter. Traditional compaction, which is basically asking the agent to summarize, is lossy and often causes needless re-reads of the same files, filling up agent context with junk again. Some existing tools attempt deterministic tool-result removal or truncation, but that cannot tell useful results from true garbage, and can incur the same lossy result.

CREMATOR favors choice-driven forgetting over summarization, letting the agent decide what memory to burn away when no longer needed.

## Performance

Across continuous 105-task coding sessions, the product as it stands finished all three runs without a host compaction, its fold taking the compaction's place, at a median of 39.8% less billed than control runs. The two earlier shapes delay compaction and save tokens, against turn-matched unmodified harness runs, proving the efficacy of the tool's components, which deliver even at incomplete shapes.

[![Peak prompt tokens per assistant turn in three runs: with the library (black) against the unmodified harness (grey)](runs-vs-unmodified.png)](runs-vs-unmodified.png)

**Product as it stands against unmodified runs (these pairs used dsh v0.2.3)**

| Condition (n = 3) | Solved (median) | First compaction (median turn) | Compactions (median) | Total tokens (M, median) | DeepSeek cost (USD, median) | Token savings | Cost savings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.2.0 (Scope expanded) | 70 | 466† | 1† | 128.4 | $0.79 | 36.3% | 39.8% |
| Unmodified harness | 71 | 238 | 4 | 201.8 | $1.32 | — | — |

**Earlier shapes against earlier unmodified runs (these pairs used dsh v0.2.1)**

| Condition (n = 3) | Solved (median) | First compaction (median turn) | Compactions (median) | Total tokens (M, median) | DeepSeek cost (USD, median) | Token savings | Cost savings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.1.3 (tool-results only) | 73 | 448 | 2 | 156.3 | $1.29 | 34.5% | 15.3% |
| Unmodified harness | 70 | 288 | 4 | 238.6 | $1.52 | — | — |

Median results across three 105-task continuous sessions per condition on dsh (400,000-token window). Total tokens and cost include main turns, removal queries, and host compactions or folds; savings are measured against each condition's unmodified run. † Fold in the compaction's place.

From the paper ([paper.pdf](https://github.com/zman406986/Agent-Memory-CREMATOR/blob/main/paper.pdf)).

## How it works

CREMATOR works primarily by scheduling judgement passes (Tier 1) when new context reaches a preset threshold. It sends the agent a table with one row per memory candidate and asks which rows it can safely forget. Each forgotten row is replaced by a tombstone saying what and why was deleted, preventing re-reading, and carries a recall id, which the agent can use to get the text back.

If the context is still too large after the pass (usually several hundred turns into the session), a more aggressive step (Tier 2) takes compaction's place: folds older history but preserving user messages, key reasoning and tool-results, and skills evoked, so the agent still remembers the complete journey of how it got here, but with details about the first few hundred steps simplified. Tier 3 is a summary-based fallback, expected to be useful only when turn numbers rise into the thousands.

Tier 1 work can also be prefetched before it is due: once the reading reaches 80% of the way to the next Tier 1 bar (while automatic triggering is enabled), CREMATOR starts the judgement ask in the background from the current context and prefix cache, so ordinary steps do not wait for the ask; when the verdict is ready it is applied synchronously at the next safe step or turn end. Prefetching is on by default in this fork; set `prunePrefetch: false` to disable it (in which case passes stay synchronous), which means one early judgement ask per Tier 1 window that may be discarded if the context changes before it is applied (a discarded ask may still be billed). The early start can be adjusted with `prunePrefetchRatio` (a number in (0, 1), default 0.8). When prefetching is enabled and the reading reaches a Tier 1 bar or the host compaction point while the ask is still in flight, the step waits up to `prunePrefetchWaitMs` (milliseconds, default 10000; 0 disables waiting) for it to settle, then applies the verdict and re-reads the host point instead of forcing another pass; on timeout or abort it falls back to the existing cancel-and-synchronous path; turn-end application never waits.

Two illustrative ask-table rows; below them, one tombstone. That forget drops a whole result, so the
tombstone names no line ranges:

```text
1. [Read] src/needle.ts (call #1) — line 1 of 3 ends with "first line" · line 3 of 3 ends with "third line" [3 lines]
2. [Read] config.ts (call #1) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1" [201 lines]

[not retained] src/needle.ts — about: auth retry path · necromancy recall:sha256:…
```

Shared session settings are in the CREMATOR popover; per-model settings are on the config page of the CREMATOR plugin row. By default every model uses one set of settings: whether CREMATOR runs on its own, and the size at which the Tier 1 pass starts.

- To give a model its own settings, open that page, turn on "differentiate settings for different models", pick the model, then set "Auto cremate for this model" and "T1 trigger size for this model" (a percent of the model's context window, or a token count).
- "subagents always inherit parent session's settings" is a second switch. On, a subagent uses the parent session's settings, whatever model it runs. A forked session is not changed by it.
- With the first switch off, every model uses the one set of settings, as before.
- On OpenCode the same settings are written in its JSON config.

## Install

Requires Node `>=22.16.0 <23.0.0 || >=24.0.0`.

On dsh, install the bundle. One command, and the mount (the adapter the harness instantiates) comes with it:

```sh
dsh plugin --profile web add cremator-dsh
```

The Plugins page then lists CREMATOR and the slash menu shows `/cremate`; a typed `/cremate` message
triggers the same pass.

For OpenCode, or to use either adapter as a library without the dsh mount:

```sh
npm install cremator-dsh
npm install cremator-opencode
```

`@cremator/core` installs automatically.

For OpenCode, its config keys and storage layout are in
[packages/adapters/opencode/README.md](packages/adapters/opencode/README.md).

## Packages

| Package | What it carries |
| --- | --- |
| [`@cremator/core`](packages/core/README.md) | Meter, episodes, rules, cremation families, guard, ledger, revert planner, engine; the core never imports harness code. |
| `cremator-dsh` | dsh adapter: seam mapping, the mount entry, the `forget` and `necromancy` tools (`necromancy` restores forgotten bytes by recall id). |
| [`cremator-opencode`](packages/adapters/opencode/README.md) | OpenCode adapter: a thin seam mapping over OpenCode 2.4.0's context hooks and menu parts; functional tests only, live evidence withdrawn. |

Install with `npm install cremator-dsh` or `npm install cremator-opencode`;
`@cremator/core` installs as a dependency.

## Limitations

CREMATOR needs four seams: result interception, history rewrite or programmatic revert, additive
tool registration, and an at-rest hook (a hook that runs between model calls). A harness missing any
of them is unsupported. Making it work on a harness it does not support today, such as Claude Code,
Codex or WorkBuddy, is possible in principle, by intercepting and routing the model's requests
before and after they reach the harness, but that is future work.
