# cremator-opencode

CREMATOR adapter for the [OpenCode](https://opencode.ai) 2.4.0 harness. It maps OpenCode's request
`Message[]` onto `@cremator/core` and applies approved removals at request time. Every removed unit
is archived in the session trash ledger under a recall id and stays restorable byte-exact through
`necromancy` until a Tier 2 fold or Tier 3 summary covers its range. CREMATOR never summarizes
except bounded Tier 3 checkpoints in tiered mode.

The plugin never refuses a host by version: `cremator-opencode` targets OpenCode 2.4.0, `cremator-dsh`
is tested against dsh `0.2.2-rc.1` and `0.2.3-alpha.3`, and behavior selects on probed capabilities
with the dsh peer range left open (`>=0.0.0-0`).

**Status: offline functional tests; live 2.4.0 verification pending.** Live 2.2.5
runs and earlier 36-record runs (`1c`, `1i`, `2a`, `3b`) are withdrawn and not citable. The
package targets `@opencode/cli` 2.4.0 (type-only devDependencies `@opencode/plugin@2.4.0`,
`@opencode/ai@2.4.0`, `@opencode/schema@2.4.0`). All tiered ladder defaults (`100,000` / `40%` /
`40%` / `20`) are configurable and remain unmeasured live on OpenCode.

## Live-run warning

A live route writes real host state (pilot `1d` altered `~/.local/share/opencode/opencode.db` and
its `-wal`). Try a live route only on a host you can restore, keep the evidence outside this
repository, and never commit it. Keep provider keys out of argv, config files, logs, and evidence.
Runs carry a 200M-token soft cap.

## Install

```sh
npm install cremator-opencode
```

Installs `@cremator/core`. Requires Node `>=22.16.0 <23.0.0 || >=24.0.0`. OpenCode's server API is
duck-typed and never imported at runtime.

## Quick start: tiered mode

Enable the three-tier request-time ladder in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "cremator-opencode",
      "options": { "crematorTieredCompaction": true }
    }
  ]
}
```

Setting `crematorTieredCompaction: true` turns on the three-tier ladder automatically:

- **Auto-defaults:** enables `crematorAskGrammar: "prune-two-option"` and
  `crematorAskScope: "expanded"` (explicit option values still win).
- **Tier 1 (prune):** expanded-scope prune at the configurable bar
  (`pruneThresholdTokens`, shipped default `100000`); the `40%` model-window line
  (`tierLineRatio`) is independent and does not clamp it.
- **Tier 2 (fold):** deterministic chronological fold (no model call). A T1 pass that leaves usage
  above the configurable post-pass line (`t2PostPassRatio`, shipped default `0.40`) queues it; it
  runs only at the host's hijack point, where T1 runs first.
- **Tier 3 (summary):** chained cached-fork summary through `session.generate` and the `generate`
  hook; it runs when the queued fold cannot reach the line.
- **Verbatim tail:** the newest `20` reasoning turns (`keepReasoningTurns: 20`) are never cut.
- **Model window:** resolves the context window from OpenCode's model catalog when
  `crematorContextWindowTokens` is unset; an explicit value stays authoritative.
- **Request-time replay:** splices settled removals and active T2/T3 checkpoints across `context`,
  `compaction`, and `generate` hooks with `compaction.auto` left on. Durable checkpoints and trigger
  counters persist in `mount-state.json`, and stored compaction rows (`racoonsWindow`) stay off.

**At OpenCode's compaction hook:** the plugin hands real messages back only when OpenCode asks at
its own compaction limit (the blocking call). OpenCode also calls the hook early in the background
by default; that call carries only part of the history, so the plugin runs the fold path there, and
the tier-3 summary when the fold cannot be written, also when the tier-1 pass alone was enough. To
get the no-fold result, set
`compaction.background: false` in OpenCode's config. The plugin cannot read or change that setting.

**Small context windows (<= 250,000 tokens):** the Tier 1 trigger is the configured `100,000`-token
bar; the `40%` model-window line (`ceil(window * 0.40)`) is independent and does not clamp it.
A model context window of **250,000 tokens or smaller** does not move the trigger to
the 40% line, and a configured bar above the line is not clamped. No `tier-bar-unreachable` line
is written for this state.

**Single-tier default:** omitting `crematorTieredCompaction` (or setting `false`, `null`, or
`{ "enabled": false }`) keeps single-tier behavior unchanged: ask off, scope `"results"`, and stored
compaction rows used only when opting into single-tier `crematorAskScope: "expanded"`.

## Mount and options

OpenCode loads the `./server` export (`dist/server.js`, `{ id: "cremator-opencode", setup(context) }`).
The `./tui` and `./gui-experimental` exports add the `/cremate` menu entry and display-only status
surface (composer pill on desktop, toasts in terminal). For a local checkout, build first
and set `package` to `file:///C:/Users/<user>/Desktop/racoons/packages/adapters/opencode`.

OpenCode 2.4.0 calls `setup` once per location in one server process. Locations sharing a storage
root join one process-wide mount (one ledger and ask lane per session); later locations with
different options log `mount-shared` and the first mount's options win.

| Option | Values | Default | Notes |
| --- | --- | --- | --- |
| `crematorTieredCompaction` | `boolean` or `{ enabled?, pruneThresholdTokens?, t2PostPassRatio?, tierLineRatio?, keepReasoningTurns?, carryCheckpoints? }` | Off (`false`) | `true` sets `100000` / `0.40` / `0.40` / `20`; no ordering requirement. The menus work in whole percents 10-99; T1/T2/T3 are independent and no tier is host-point capped. `carryCheckpoints` is accepted and validated for config parity with dsh; opencode messages have no dsh surface source kinds, so it does not change opencode's fold. |
| `crematorAskGrammar` | `"prune-two-option"` | Off (`"prune-two-option"` in tiered mode) | Enables the prune table ask (`jsonl-20-nokeepall` wire prompt) via `session.generate`. |
| `crematorAskScope` | `"results"` \| `"expanded"` | `"results"` (`"expanded"` in tiered mode) | `"expanded"` also tables tool-call arguments and assistant reasoning. |
| `crematorContextWindowTokens` | Positive integer or `null` | `null` | Authoritative window; when unset in tiered mode, resolved once per session from the host catalog. |
| `crematorPruneThresholdTokens` | Positive integer or `null` | `null` (`100000` in tiered mode) | Token bar for automatic T1 prune crossings. |
| `crematorDedupeClasses` | `{ supersededByReread?: boolean, callEcho?: boolean }` | All off | Optional dedupe passes; unknown class names are refused. |
| `crematorAskTimeoutMs` | Non-negative integer (`0` = off, max `2147483647`) | `300000` | Per-ask deadline in ms; timeouts are terminal for their units. |
| `crematorStorageRoot` | Absolute path | `~/.cremator/opencode` | Must be absolute (`C:/Users/<user>/.cremator/opencode`). |
| `crematorJournalFile` | Absolute path | Off | The old shared journal. A durable mount accepts it but does not write it: each session's records go to `<root>/sessions/<session-dir>/journal.jsonl` and mount records to `<root>/mount-journal.jsonl` (ISSUE-1428; ADR-0144), and this path stays as the archive. A `':memory:'` test mount still appends one JSON record per line to it. |
| `excludeTools` | `string[]` | Unset | Deletes listed tools from `context.tools` before the request (e.g. `["subagent"]`). |

Example with explicit storage root and test-harness tool exclusion (use the home path your device
shows on the `crematorStorageRoot` row above):

```json
{
  "plugins": [
    {
      "package": "file:///C:/Users/<user>/Desktop/racoons/packages/adapters/opencode",
      "options": {
        "crematorStorageRoot": "C:/Users/<user>/.cremator/opencode",
        "excludeTools": ["subagent"]
      }
    }
  ]
}
```

The exported `OPENCODE_TEST_EXCLUDE_TOOLS` constant (`["subagent"]`) provides the same exclusion
from code.

## Hooks, events, and behavior

**Registered hooks and RPC:**

- `session.hook("context")`: re-derives the snapshot from `messages`, runs the at-rest pass, replays
  settled removals and (in tiered mode) active T2/T3 checkpoints, runs the prune/tier boundary, and
  commits in place. Nothing staged leaves `messages` byte-identical.
- `session.hook("compaction")` and `session.hook("generate")`: request-only replay of settled
  removals and durable T2/T3 checkpoints (plus T3 prefix shaping on `generate`).
  Sets compaction `result` only for a single-tier `racoonsWindow` record or a tiered-mode answer
  (the fold, the summary, or the tier-1-sufficient native window).
- `session.hook("experimental.idle")`: awaited idle seam for the turn-end ask fallback (falls back
  to the `session.idle` event if the host lacks this hook).
- `tool.hook("execute.after")`: observes tool name and call id only. CREMATOR never caps or rewrites
  tool results, leaving OpenCode's `ToolOutput.truncate` (2,000 lines or 50 KiB) intact.
- `tool.transform` and `rpc.register`: registers `necromancy` and the server-wide `cremate` RPC for
  `/cremate` (on-demand table pass, not gated by the depth latch; restores `last-request.json` after
  a restart).

**Subscribed host events (`event.subscribe`):** `session.idle` (turn-end observation, no model call
when ask is off), `session.step.ended` (live token usage), `session.step.failed` (provider refusals
such as `reasoning_content` withhold), `session.execution.interrupted` (ask cancellation),
`session.compaction.started|delta|ended|failed` (compaction journaling; native `ended` resets tier
checkpoints), `session.revert.staged` and `session.revert.committed` (drops stale turn fact;
`committed` resets tier checkpoints), and `session.deleted` (drains in-flight work and closes/evicts
the session ledger).

**Single-tier stored window record:** when `crematorTieredCompaction` is off and
`crematorAskScope: "expanded"` is enabled, forgotten arguments and reasoning are written through one
host `compaction` row (`metadata.racoonsWindow: "stored-removal"`). Tiered mode
disables this lane and applies everything at request time.

**Auto-compaction stays on:** the mount only edits `messages` (and optional `excludeTools` in
`context.tools`). It never modifies `context.options` or disables `compaction.auto`.

## The `necromancy` tool

`necromancy` takes a recall id and returns the archived bytes verbatim: a single-part record returns
its text directly; a multi-part record returns JSON with one entry per part (`text: null`, never
joined). For a tool-result unit the archived bytes are the decoded tool-result wire text only (not a
JSON envelope); for a text or reasoning part they are that part's exact text. Every restore verifies
the manifest-derived id and per-part SHA-256 and throws on invalid UTF-8. The tool registers with
`options.codemode: false` so OpenCode 2.4.0 exposes it directly in the request tool table.

## Capability flags

Each flag is `true` only where a code path honours it and `false` with a named reason:

| Flag | Value | Reason |
| --- | --- | --- |
| `mutateResult` | `false` | `execute.after` observes only; tool results are never capped or rewritten. |
| `rewriteHistory` | `false` | Stored host history is never edited; hook splices apply to the outgoing request only. |
| `revertHistory` | `true` in mount (`false` in `createOpencodeCapabilities()`) | Paired with the derivation in `src/apply.ts`. |
| `atRest` | `true` when ask is off; `false` with `crematorAskGrammar` or `crematorTieredCompaction` | Ask and Tier 3 call `session.generate` (the engine's at-rest pass still receives `atRest: true`). |
| `liveTokens` | `true` | `session.step.ended` usage (`input + cache.read + cache.write`). |
| `log` | `true` | One durable SQLite ledger per session under `crematorStorageRoot`. |
| `appendRecords` | `false` | Receipts render ledger records; no durable host messages are appended. |
| `rehydrateOnResume` | `false` | OpenCode still rebuilds its own stored conversation on restart; however, applied plans (`ledger.sqlite`), durable ask state and tier checkpoints (`mount-state.json`), and `last-request.json` DO restore on restart. |

## All-sessions defaults

The pill's settings menu carries an "All-sessions defaults" section: one setting per slider the menu
shows — T1, T2 and T3 as whole percents 10-99 in steps of 1, plus the auto-cremate switch — with the
same labels and token units as the session rows. They live in `<crematorStorageRoot>/defaults.json`,
beside `sessions/`, and are written by the `policy.setDefaults` RPC. They are state, not an option:
nothing is added to the option table above.

They apply to every field a session has not set of its own. A session with no `policy.json` starts
from them; a session that set T1 keeps its T1 and takes the defaults for T2 and T3; the menu's Reset
returns the session to the defaults. They are per storage root, so two sessions on one mount read the
same file. "Save current settings as all sessions default" copies what the open session shows into
the record and confirms it (`Saved as all-sessions defaults.`); a refused write is named the way a
refused settings save is (`tiered-off: ...`, `save-failed: ...`, or the field that was out of range).

## Storage

Each session owns `<crematorStorageRoot>/sessions/<sessionId>/ledger.sqlite` with sibling `blobs/`,
`mount-state.json` (durable ask state, install facts, and tier checkpoints/counters), and
`last-request.json` (last assembled request for `/cremate`). `':memory:'` is for tests only.

The default root is `~/.cremator/opencode` (`C:\Users\<user>\.cremator\opencode` on Windows).
OpenCode's own data directory is never guessed or written. Relative roots and unsafe session ids are
refused; if the ledger cannot open, requests pass untouched and journal `storage-unavailable`.

## License

Apache-2.0.
