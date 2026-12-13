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

## Changelog

### 0.2.4 (2026-12-14)

- On dsh, after a cold start the `forget` and `necromancy` tools appear as soon as the host supplies its tools service; automatic pruning still runs at once (GitHub issue #12).
- A second dsh mount on the same root keeps `forget` and `necromancy`: unloading the first mount hands the tools over instead of removing them.
- A tool-result pruner the dsh host publishes after the mount is kept and used by the next removal.
- A dsh command set that fails partway leaves no earlier command registered, and tool cleanup keeps going when one unregister throws.
- On dsh, a command change the host announces re-registers the command set once; a refresh no longer re-enters itself.
- On dsh, a window or model change in settings reaches a running session without a restart; the window is asked per provider-and-model pair, no boundary waits for the answer, and while the number is unknown the popover shows the default and nothing automatic is armed.
- A dsh cremate press starts while the chat has a turn open: the popover queues the marker turn instead of reporting that it could not reach dsh, and the command card answers "queued" instead of staying open. A press note stays with the session that made it.
- On dsh, an answer that carries only an error sentence now appears on the press note as written, instead of "the command did not run in this chat."
- On opencode, a parent lookup that fails no longer lets a child session save its own settings.
- A refused core pass keeps the refusal's code and detail.

### 0.2.3 (2026-12-12)

- A held tier-2 stop now names a queued tier 2 on the status row, not stood-down.
- A landed fold writes one replacement message and no longer reprints the rows it replaced.
- Two profiles on one root keep their own saved numbers.
- Reset, save-as-default and the per-model record apply to the running session at the save.
- A load or a window change resets only the settings the window makes invalid; the status line names each.
- The test fixture carries the tool schema the wire carries, so exact fold counts are no longer 29 tokens low.

### 0.2.2 (2026-12-12)

- A keep that spans past the row now keeps the whole row; a later miss upgrades a path from unknown.
- The growth rule stands down on the line and fires at line + 1.
- A fold receipt is judged by its tombstone shape, not its opening words.
- Tier lines derive from the stored share, so they land on exact tokens in the panel and in the opencode mirror; the tier-1 target carries the tier line.
- Tier 3 refuses a prefix it cannot project and a summary the stream never finished; a recall names the fold or summary that covers the unit.
- A rebuild mark dies with its baseline; a drop boundary defers the next baseline; a single-tier baseline a local estimate set re-bases.
- dsh: tier-1 rebuild copies are hidden from the transcript; the summary card is priced on the fold card's population and meter.
- opencode: a cold compaction opens the session and applies its settled removals; a restored baseline re-arms when its scale moved; a saved request is invalidated on cold rewrite or deletion.
- bench and checks: the removed entry-apply lane is no longer counted; `--kill-ms` refuses a non-integer or non-positive value; `check:worktrees` flags only a link pointing outside its worktree, and bans links to `node_modules`.

### 0.2.1 (2026-12-11)

Bug fixes

### 0.2.0 (2026-12-11)

Expanded scope to burn not only tool-result memory, but also reasoning and tool-call args.

Cremation now runs in three tiers, escalating when previous tier's result fails to bring down context to configured level.

Added savable trigger settings, configurable for different sessions and models.

Bug fixes.

## Limitations

CREMATOR needs four seams: result interception, history rewrite or programmatic revert, additive
tool registration, and an at-rest hook (a hook that runs between model calls). A harness missing any
of them is unsupported. Making it work on a harness it does not support today, such as Claude Code,
Codex or WorkBuddy, is possible in principle, by intercepting and routing the model's requests
before and after they reach the harness, but that is future work.
