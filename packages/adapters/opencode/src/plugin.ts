/**
 * The OpenCode 2.4.0 mount entry: the racoons engine, the port, the recall tool
 * and the step meter wired onto the hooks the host exposes (ISSUE-192;
 * ADR-0044; ADR-0017).
 *
 * **The mount is a function of (the request messages, the ledger) and nothing
 * else.** It assumes `context.session.hook("context", cb)` hands over the
 * request's own `messages` array and that the array it commits is the request
 * the model receives; that is an assumption about the host, not a fact this
 * package can prove. The mount re-derives the snapshot from *that* array, runs
 * one at-rest pass, and lets the port commit its staged derivation in place. The
 * bench's captured request bodies are what test the assumption on a host: a
 * removal the ledger records must be absent from the next request with its twin's
 * own result still present. Nothing else in the array is touched, and a request
 * with nothing staged leaves the array byte-identical.
 *
 * The other seams:
 *   - `session.hook("context")` → the at-rest pass, then the prune pass (the
 *     same order as dsh). The bench-only ask (`crematorAskGrammar`, absent =
 *     off) calls `session.generate` once on a depth crossing that still holds a
 *     tableable unit. The pass is core's `planPrunePass`: L1
 *     (`stale-exact-reread`, `closed-episode`, `byte-identical-duplicates`),
 *     the superseded-read dedupe (default off), and every remaining unit above
 *     the 512 floor as one table row, with no row cap. The prompt is core's
 *     `jsonl-20-nokeepall` message: `forgetall` and `keeplines`, 70 percent on
 *     the first ask and 40 percent later. A readable `forgetall` applies with
 *     the pass's L1 and dedupe removals through one core prune document
 *     (ADR-0054); a partial `keeplines` is handed to the partial-apply path,
 *     which re-emits the kept lines inside the result part (or refuses a
 *     non-text result by name); a whole-range `keeplines` normalizes to a keep
 *     and re-tables at a later crossing; a literal `keepall` is the terminal
 *     `action-not-in-grammar` refusal. A failed ask or
 *     an unreadable reply is an `ask-error`, never a fire; a timeout is an
 *     `ask-error` too and is terminal for its units (the abandoned host call
 *     cannot be cancelled, so they keep their claim and no retry); a refused row
 *     gets one correction turn that states why its answer could not be applied,
 *     and a terminal refusal spends no re-ask.
 *     Fires follow the depth trigger with no per-session cap (ADR-0060). The
 *     asked set (the revision and unit claims) and an unapplied verdict are
 *     durable; a plugin reload restores them (ISSUE-409; ADR-0063).
 *   - `session.hook("compaction")` and `session.hook("generate")` → the
 *     request-only apply (ADR-0074). The host builds each request kind from its
 *     own stored conversation, so the checkpoint summary and the ask's own
 *     `session.generate` request would otherwise carry units this product
 *     already removed. These hooks apply the removals the session has already
 *     settled to the outgoing array and change nothing else: no depth reading,
 *     no table, no model call, no meter/latch/idle/ask-state movement, and
 *     never the host's compaction `result`.
 *   - `context.rpc.register` → the server-wide `cremate` method the desktop and
 *     terminal parts call. It runs the same table pass on demand, not gated by
 *     the depth latch; the same-revision guard still applies, and the pass
 *     re-arms the latch like any completed pass. The parts own the `/cremate`
 *     menu entry; the mount registers no location-scoped command (ISSUE-607).
 *   - `tool.transform` → the one declared tool: `necromancy` (restore). The
 *     manual `forget` tool is gone (ISSUE-518).
 *   - `session.idle` (event) → one turn-end observation. The shipped mount
 *     makes no model call here and runs no applying pass: the idle carries no
 *     array the host will send, so the next step pass plans and commits from the
 *     array the host rebuilds. The bench-only ask keeps a fallback on this seam,
 *     and only when the last step ask did not fire for its revision, so a
 *     delivered idle never asks a second time for one turn.
 *   - `session.deleted` (event) → lifecycle eviction (ISSUE-379): after the
 *     ISSUE-356 drain settles the mount's in-flight work, the deleted session's
 *     entry leaves the open map and its owned ledger closes through the same
 *     release `close()` uses. The host's deletion is the only trigger; no cap,
 *     no LRU, no timeout (ADR-0060).
 *   - `session.compaction.started|delta|ended|failed` → journalled with their
 *     phase and counts. A host compaction is never reported as a `forced-loss`;
 *   - `tool.hook("execute.after")` → one observation of the tool and call id.
 *     The product never caps or rewrites a result body (ADR-0048): the host's
 *     own `ToolOutput.truncate` runs as it ships, and an oversized result is
 *     left whole by this mount;
 *   - `tool.transform` → the `necromancy` tool, always registered. The host's
 *     editor takes JSON Schema, so this package needs no host factory at mount.
 *     The tool carries `options.codemode: false`: the host names only tools
 *     with that exact flag in a request's tool table, and folds every other
 *     registered tool into the code-mode catalog behind its `execute` tool.
 *
 * **Capability honesty.** The engine is built with
 * `createOpencodeCapabilities({ wireRevert: true })`, and the port receives the
 * derivation `src/apply.ts` exports — the pair the constructor refuses to let
 * exist apart. `revertHistory: true` rests on `test/wire-revert.test.ts`.
 *
 * **Storage.** Each session owns one durable ledger under the configured root.
 * A refused root or session id is journalled (`storage-unavailable`) and the
 * request proceeds with the array untouched; the open is retried at the next
 * hook (ADR-0013 ruling 4).
 *
 * **Auto-compaction stays on.** The pass reads and writes `messages` only; the
 * optional `excludeTools` deletion touches `context.tools`. Neither touches
 * `context.options`. No config is written by this package and none disables
 * `compaction.auto` (ADR-0043).
 *
 * **Subagent off for a test harness.** 2.4.0 offers the subagent tool as
 * `subagent` (the built-in `opencode.tool.subagent`; the legacy name `task` is a
 * display/permission alias the host normalizes). A `tool.use` deny policy stops
 * calls but still offers the tool; the mount's `excludeTools` option deletes the
 * name from `context.tools`, which is the request's own tool table
 * (`Object.entries(R.tools ?? {})` builds the request in the binary).
 * `OPENCODE_TEST_EXCLUDE_TOOLS` is the exported value `["subagent"]` a harness
 * passes as that option. No environment variable is read: the constant is a
 * value from code, and a host config carries the same list under the JSON key
 * `excludeTools`.
 *
 * **The journal lives in each session's folder.** `options.journal` is a
 * function, which a JSON config cannot carry; a supplied sink stands. With no
 * sink, a durable mount appends each record that names a session to
 * `<root>/sessions/<session-dir>/journal.jsonl`, beside that session's mount
 * state and ledger, and each record that names none to
 * `<root>/mount-journal.jsonl` (ISSUE-1428 / ADR-0144). A configured
 * `crematorJournalFile` is the old shared file: a durable mount never writes
 * it, so it stays as the owner's archive. A write failure is swallowed: a
 * journal sink must never change an outcome (ADR-0013).
 */

import {
  CharHeuristicTokenMeter, DEFAULT_CONFIG, LedgerError, Meter, PruneWindowTrigger,
  RacoonsEngine, UnitTracker, createDefaultRules,
  postPassStopThresholdOf, resolveContextWindowTokens, resolvePruneThresholdTokens,
  skipThresholdOf, sha256Sync, toBytes,
} from '@cremator/core';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { createSessionJournalSink, sessionJournalSinkKey } from './journal-file.js';
import type {
  ApplicationPort, ApplyReceipt, CapabilityFlags, Clock, DedupeClasses, Ledger,
  LedgerSourceReader,
  MeterReading, NodeId, PruneAnswerRow, PruneAskRow,
  PruneCorrectionReason, ProcessingUnit, RecallId,
  RequestPrefix, SessionSnapshot, TieredCompactionConfig, ToolResultNode, UnitId, WireAnswer,
} from '@cremator/core';
import { deriveOpencodeRevert, opencodeBankedRemovalOf } from './apply.js';
import type { OpencodeAppliedPlan, OpencodeAppliedPlanIndex } from './apply.js';
import {
  askCorrectionPromptOf, buildOpencodeAskBatch,
  readOpencodeAskAnswer, OPENCODE_ASK_FLOOR_BYTES, OPENCODE_ASK_GRAMMAR,
  OPENCODE_ASK_PROMPT_GRAMMAR,
} from './ask.js';
import type { OpencodeAskBatch, OpencodeAskGrammar, OpencodeAskScope } from './ask.js';
import { createOpencodeCapabilities } from './capabilities.js';
import {
  capTokensFromHostPoint, hostPointTokensOf, resolveHostCompactionConfig,
} from './host-point.js';
import type {
  OpencodeAfterToolInput, OpencodeCompactInput, OpencodeCompactOutput, OpencodeCompactionContext,
  OpencodeContentPart, OpencodeGenerateInput, OpencodeGenerateOutput,
  OpencodeHostEvent, OpencodeIdleHookInput, OpencodeMessage, OpencodePluginContext,
  OpencodePluginDefinition, OpencodeRpcEvents, OpencodeSessionContext, OpencodeTextPart,
  OpencodeToolContext, OpencodeToolDefinition,
} from './host.js';
import {
  costOf, estimateRequestSplit, estimateRequestTokens, generateUsageRow, isAskStepRequest,
  requestKindOf, requestPrefixOf, stepEndedRow, usageObservation,
} from './meter.js';
import type { OpencodeStepUsageRow, OpencodeUsageRow } from './meter.js';
import { createOpencodePort, opencodeAppliedPlansFromLedger } from './port.js';
import type {
  OpencodeApplyRefusal, OpencodeCommitKind, OpencodePortOptions, OpencodePortSnapshotOptions,
} from './port.js';
import {
  clearDurableLadderState, clearDurableTierState,
  readDurableAskState, readDurableCremated, readDurableInstall,
  readDurableReceipts, readDurableTierState,
  removeDurableReceipt, writeDurableAskAndTierState, writeDurableInstall, writeDurableReceipt,
  writeDurableAskState, writeDurableCremated, writeDurableTierState,
} from './mount-state.js';
import type {
  DurableAskState, DurableAskVerdict, DurableCremated, DurableKeptUnit, DurableTierState,
} from './mount-state.js';
import {
  readRequestSnapshot, requestSnapshotPath, writeRequestSnapshot,
} from './request-snapshot.js';
import { OPENCODE_NODE_PREFIX, opencodeMessageKey,
  opencodeReasoningNodeId, opencodeToolNodeId } from './snapshot.js';
import {
  resolveOpencodeTieredCompaction, tierFoldMessageId, tierSummaryMessageId,
} from './tier-config.js';
import type { OpencodeTieredCompactionInput } from './tier-config.js';
import { resolveOpencodeModelSettings } from './tier-config.js';
import type {
  OpencodeModelSettings, OpencodeModelSettingsEntry,
} from './tier-config.js';
import { foldOpencodeMessages, nextSummaryPart, planOpencodeTierCut } from './tier-cut-fold.js';
import { estimateMessagesTokens, evaluateAndApplyTierBoundary } from './tier-ladder.js';
import {
  mergePolicyDraft, overridesOf, policyView, withDefaults,
} from './tier-policy.js';
import type {
  OpencodePolicyMount, OpencodePolicyView, OpencodeSessionPolicy,
} from './tier-policy.js';
import {
  ALL_SESSIONS_DEFAULTS_FILE, OpencodePolicyDefaultsStore, OpencodeSessionPolicyStore,
  PolicyFileUnreadable, SESSION_POLICY_FILE, sessionPolicyTarget,
} from './session-policy-store.js';
import type { TierBoundaryOutcome } from './tier-ladder.js';
import {
  buildT3PrefixFromLastMessages, matchAndApplyT3GenerateHook, runOpencodeT3Summary,
} from './tier-summary.js';
import type { OpencodeT3InFlight } from './tier-summary.js';
import {
  emptyTierState, messageContentHash, recordT2Fold, recordT3Summary, replayTierState,
  stableMessageId,
} from './tier-state.js';
import { applyWindowUnitRemovals, OPENCODE_ARGUMENTS_RECEIPT_FIELD } from './scope-apply.js';
import { askWindowRecord, claimOwnWindowRecord, newWindowRecordAskState,
  preparePendingWindowUnits, readBackWindowRecord } from './window-state.js';
import type { PendingWindowUnit, WindowRecordAskState, WindowRecordClaim,
  WindowRecordLanding } from './window-state.js';
import { windowFallbackUnitFields, windowLandedUnits } from './window-line.js';
import { buildStoredRemovalWindow, insertReasoningReceipts } from './window.js';
import { OpencodeStorageError, openLedger, resolveStorage, sessionStorage } from './storage.js';
import type { OpencodeStorageOptions, StorageSelection, StorageTarget } from './storage.js';
import {
  OPENCODE_RECALL_TOOL_NAME, createOpencodeTool, recallCoverageNotice,
} from './tools.js';
import {
  CREMATE_RPC_DEFINITION, CREMATE_RPC_EVENT_APPLIED, CREMATE_RPC_EVENT_ENDED,
  CREMATE_RPC_EVENT_FAILED, CREMATE_RPC_EVENT_STARTED, CREMATE_RPC_FIELD_BYTES,
  CREMATE_RPC_FIELD_DROPPED_LINES, CREMATE_RPC_FIELD_KEPT_LINES,
  CREMATE_RPC_FIELD_FIRED, CREMATE_RPC_FIELD_REASON, CREMATE_RPC_FIELD_REMOVALS,
  CREMATE_RPC_FIELD_ROWS, CREMATE_RPC_FIELD_SESSION_ID, CREMATE_RPC_FIELD_TRIGGER,
  CREMATE_RPC_METHOD_POLICY_GET, CREMATE_RPC_METHOD_POLICY_SET,
  CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS,
  CREMATE_RPC_METHOD_T2, MANUAL_T1_LABEL, MANUAL_T2_LABEL,
  CREMATE_RPC_TRIGGER_MANUAL,
} from './cremate-rpc.js';

import {
  emptyCrematedBlock, hasCrematedDelta, landedCrematedDelta, nextCrematedBlock, t1CrematedDelta,
} from './cremated-block.js';
import type { CrematedByteDelta } from './cremated-block.js';
import {
  appliedPartialNodeIds, appliedPartialVerdictUnitIds, appliedRewritesAt,
  applyOpencodeAskVerdicts, applyOpencodeSettledRemovals,
} from './verdict-apply.js';
import type { OpencodeRequestOnlyKind, OpencodeRequestOnlyReason } from './verdict-apply.js';

/**
 * The two extracted slices stay reachable through this module, so every import
 * path that named one of their symbols here before the split still resolves.
 */
export {
  emptyCrematedBlock, hasCrematedDelta, landedCrematedDelta, nextCrematedBlock, t1CrematedDelta,
} from './cremated-block.js';
export type { CrematedByteDelta } from './cremated-block.js';
export {
  appliedRewritesAt, applyOpencodeAskVerdicts, applyOpencodeSettledRemovals,
  opencodeAskEventId, opencodeRequestOnlyEventId, releaseCancelledUnits,
} from './verdict-apply.js';
export type {
  OpencodeAskApplyInput, OpencodeRequestOnlyKind, OpencodeRequestOnlyReason,
  OpencodeSettledApplyInput, OpencodeSettledApplyOutcome,
} from './verdict-apply.js';

/** Stable plugin identity a host log line can name. */
export const OPENCODE_PLUGIN_NAME = 'cremator-opencode';

/** The name 2.4.0 gives the subagent tool (the built-in `opencode.tool.subagent`). */
export const OPENCODE_SUBAGENT_TOOL = 'subagent';

/**
 * The manual command name the menu parts register — the desktop part's `Command`
 * and the terminal part's keymap entry. The mount registers no command itself: a
 * server-side registration is location-scoped and would duplicate the parts'
 * entry (ISSUE-539, ISSUE-607).
 */
export const OPENCODE_PRUNE_COMMAND = 'cremate';

/** The harness setting that leaves the subagent tool out of the request. */
export const OPENCODE_TEST_EXCLUDE_TOOLS: readonly string[] = Object.freeze([OPENCODE_SUBAGENT_TOOL]);

/**
 * What a failed ask retries. The units are released after a failed generate or
 * an unreadable parse and claimed again before the retry, and a unit that has
 * used its retry is never released again: at most one retry, only on a revision
 * after the failure (the failed revision itself stays claimed, so idle re-entry
 * cannot loop the transient call). A timeout does not use this retry: it is
 * terminal for its units (`askOnce`), because the abandoned host call may still
 * be running.
 */
export const OPENCODE_ASK_RETRY = 'next revision at most once';

/**
 * What a refused row retries (ADR-0022 §6; ADR-0119 decision 2; ISSUE-1272). A
 * readable table that refuses a row puts it to the model once more, in core's own
 * correction message, which names the row and states why its previous answer
 * could not be applied; a second refusal is final. A row answered keep or remove
 * is not a refusal and never spends this retry. A terminal `action-not-in-grammar`
 * refusal — a literal `keepall`, which the prompt does not offer — spends no
 * re-ask at all: a second identical question cannot change the reading (ADR-0053
 * §3).
 */
export const OPENCODE_ASK_REFUSED_RETRY =
  'one correction turn that states the refusal; a second refusal is final; '
  + 'an action the prompt does not offer is terminal';

/**
 * The ask's own deadline (ISSUE-300 item 12). The dsh mount bounds its stream
 * ask at `DEFAULT_ASK_TIMEOUT_MS` (300,000 ms); this host's
 * `session.generate` takes no `AbortSignal` (`host.ts` `OpencodeGenerateInput`
 * is `{sessionID, prompt}`), so the mount races the promise against this
 * deadline and journals a timeout as an ask error, never a fire. The
 * underlying request may still complete in the host; the lane does not wait
 * for it and does not count it. The timeout is terminal for the ask's units:
 * they stay claimed and are never generated again for that unit. A later
 * request for a different array still runs beside the abandoned call; only a
 * generate for those claimed units is refused (ISSUE-410).
 */
export const OPENCODE_ASK_TIMEOUT_MS = 300_000;

/**
 * The largest delay a platform timer accepts (`2^31-1` ms). A larger delay is
 * clamped to 1 ms by `setTimeout`, which would turn a long deadline into an
 * immediate abort (ISSUE-425). This is the platform's range, not a cap this
 * mount invents (standing rule 7 / ADR-0060); a value beyond it is refused by
 * name at mount.
 */
export const MAX_PLATFORM_TIMER_MS = 2_147_483_647;

/** The seams this build wires. A host that lacks one fails to mount, loudly. */
export const OPENCODE_MOUNT_SEAMS: readonly string[] = Object.freeze([
  'session.hook.context',
  'event.subscribe',
  'tool.hook.execute.after',
  'tool.transform',
]);

/**
 * The journal vocabulary, closed: a typo in a `journal('...')` call is a compile
 * error, so a host-facing line can never drift from the list a reader greps.
 */
export type OpencodeJournalKind =
  | 'mounted'
  // A plugin activation (one host location), or a second mount of one durable
  // root, joined the live mount for that root instead of building another. The
  // host activates a plugin once per location, and ISSUE-563 makes a second
  // process/terminal a join too, never a refusal.
  | 'mount-shared'
  // ISSUE-563: this mount's record in the root's `mounts/` folder could not be
  // made or written. The mount goes on without one (nothing is admitted on a
  // record), so the line says which folder and why.
  | 'mount-record-error'
  | 'capabilities'
  | 'storage-plan'
  | 'storage-unavailable'
  | 'at-rest'
  | 'at-rest-error'
  | 'telemetry'
  | 'usage-reconciled'
  | 'usage-missing'
  | 'estimate-dropped'
  | 'compacted'
  | 'tool-observed'
  | 'tool-error'
  | 'event-error'
  | 'session-evicted'
  | 'idle-hook-error'
  // ISSUE-411: the awaited `experimental.idle` hook registered, so a journal
  // can tell "registered but never called" from "never registered".
  | 'idle-hook'
  | 'prune-threshold'
  | 'prune-plan'
  // ISSUE-1441: the first boundary after a restart found the window or model
  // its restored baseline was measured under had moved, so the latch was
  // re-armed cold. The line names both scales.
  | 'baseline-window-changed'
  // ISSUE-431: a depth crossing held no tableable unit, so no ask was sent and
  // none was suppressed — a named outcome distinct from a fire and from a
  // build failure.
  | 'prune-outcome'
  // ADR-0078 / ISSUE-617: a configured bar has no context window at mount, so
  // automatic prune passes stay off and the manual pass reports `no-window`.
  // `scope: 'mount'` separates this line from the per-route `model-change` one.
  | 'window-unresolved'
  // ISSUE-618: a configured bar or window has no ask lane, so nothing can fire.
  // The setting is named inert instead of refusing the whole mount.
  | 'trigger-inert'
  | 'command-error'
  // ADR-0068 / ISSUE-530: the host command seam was present or absent, so a
  // journal can tell a missing `/cremate` menu entry from a failed registration.
  | 'command-registration'
  | 'cremate'
  // ADR-0122: a person pressed a manual item in the popover. The row names the
  // item and what the press did: ordered a fold, or wrote the one it reached.
  | 'cremate-command'
  // ADR-0076: the array the last request shipped was saved beside the ledger,
  // a save failed by name, or a fresh process restored a save for `/cremate`.
  | 'request-saved'
  | 'request-save-error'
  | 'request-restored'
  // ISSUE-924: a history rewrite (compaction end or committed revert) dropped
  // the held array and its save so a manual pass cannot table stale bytes.
  | 'request-dropped'
  | 'ask'
  | 'ask-error'
  | 'ask-apply'
  | 'ask-retained'
  | 'ask-cancel'
  | 'commit'
  | 'transform'
  | 'transform-error'
  // ISSUE-421: a context hook carrying a timed-out ask's own prompt was
  // skipped whole — the main array was not overwritten and no pass or ask ran.
  | 'ask-abandoned'
  // ISSUE-425: the mount closed while an ask was waiting with its deadline
  // off; the lane stopped waiting, settled unanswered, and named the outcome.
  | 'ask-close'
  // ISSUE-447: the ask lane read the durable ledger before paying the host and
  // refused the send by name (ledger-unavailable / recovery-pending) because
  // the apply could not use a table.
  | 'ask-standdown'
  // The durable ledger file decided fresh install vs restart, and a durable
  // state that holds no event for this session is named `fork: 'unidentified'`.
  // The line is identity evidence only: no result is excluded because it
  // predates the mount (ADR-0069). ISSUE-922: the line is written after the
  // durable identity persists; a failed write is this row's sibling below.
  | 'install'
  // ISSUE-922: the durable install write failed, so no `install` row claims an
  // identity the file does not hold. The row names the boundary and generation
  // it tried, and the retry every later open makes.
  | 'install-persist-error'
  // ISSUE-521 item 3: a banked removal that kept lines was not re-applied as a
  // whole-unit removal, because that would remove the lines the request kept.
  | 'forget-banked-partial'
  // ISSUE-638 follow-up: the same rule on the proof lanes. An L1/dedupe proof
  // is whole-unit by construction, so a unit whose last banked state is a
  // keeplines partial is skipped whole and named here instead.
  | 'l1-banked-partial'
  // ISSUE-422: a `session.compaction.*` event arrived while an ask or its
  // deferred apply was running, so the depth latch's re-arm was deferred to the
  // end of that window instead of re-arming mid-flight (ADR-0050's backstop).
  | 'compaction-deferred'
  // ISSUE-423: stored `forgetall` verdicts were dropped by name because a host
  // compaction landed between the ask that read them and the apply that would
  // have recorded their receipts; no receipt is written for the pre-ask array.
  | 'compaction-stale'
  // ISSUE-448: durable receipts came back from the mount's own state on open,
  // so a prepared ledger row the previous process landed can be resolved instead
  // of standing the session down in recovery-pending.
  | 'receipts-resumed'
  // ISSUE-448 / ADR-0064: a prepared row with no provable receipt after seeding
  // was closed once with a named abandoned outcome, so it cannot block every
  // later pass.
  | 'intent-abandoned'
  // ISSUE-409: the ask identity a previous process claimed or answered came
  // back from the mount's durable state, so a claimed unit is not re-asked and
  // an unapplied verdict is not lost.
  | 'ask-state-resumed'
  // ISSUE-409: restored ask state was dropped by name (the ask lane is off, or
  // every row was unreadable) instead of lingering as an invisible obligation.
  | 'ask-state-dropped'
  // ISSUE-448 / ISSUE-409: a durable state write failed. The mount keeps its
  // in-memory state and names the failure; no write is read as success
  // (ADR-0065).
  | 'mount-state-error'
  // ISSUE-432: a context hook named a provider/model different from the one the
  // session's window and bar were derived from. Nothing is re-derived (the
  // operator's window is authoritative); the line stamps each stale value with
  // the model it came from, so a mid-session switch is detectable.
  | 'model-change'
  // ISSUE-496: the host staged or committed an undo/revert — a non-compaction
  // history rewrite — so the idle turn-end fact was dropped instead of clamping
  // up to the live turn.
  | 'reverted'
  // ADR-0074: one compaction or generate request was examined by the
  // request-only lane, with its named outcome (applied, nothing settled, a
  // prefix the array could not address, a busy lane).
  | 'request-only'
  // ADR-0074: the request-only lane could not do its work (a refused hook
  // registration, a plan/merge/engine throw). The request still ships and the
  // normal path keeps every stored verdict.
  | 'request-only-error'
  // ADR-0088 (ISSUE-719): a judged scope verdict the pending lane settled on
  // its own — today only the reasoning kind under a `reasoning_content`
  // refusal, which banks no pending unit and names `reasoning-route-required`.
  | 'window-withheld'
  // ADR-0089 (ISSUE-722): the mount asked the host for one compaction record
  // (`window-planned`, the way the claim was made is named on the line) or the
  // host refused the ask (`window-refused`: a compaction already pending in
  // the session's inbox, or the seam call throwing). Both lines name the
  // record id the ask carried. The compaction hook refuses our own record by
  // name on the same kind (ISSUE-723, ISSUE-724): `session-model-unknown`
  // (ISSUE-754 — an unknown model is not a difference; no standdown),
  // `compaction-model-differs`, `unit-changed`, `no-longer-visible`, an empty
  // unit list (`no-pending-units`), or an error thrown inside the mount.
  // ISSUE-836: the landing read-back refuses a record the entry no longer
  // holds the same way (`record-moved`), naming the record whose row was read
  // and the one the entry holds now.
  | 'window-planned'
  | 'window-refused'
  // ADR-0089 decision 6 (ISSUE-725): the record landed — the host's `ended`
  // read back our row `completed` with the native window. `window-applied`
  // names a window with removals, `window-unchanged` the array unchanged
  // (the row's `metadata.racoonsWindow`, design §4). No `compacted` line is
  // written for the record, and the depth latch is not re-armed (ADR-0088
  // decision 9): the record is a pass, not a forced loss.
  | 'window-applied'
  | 'window-unchanged'
  // ADR-0089 decision 6 (ISSUE-725): the host failed our record
  // (`session.compaction.failed` carrying the record's id as `inputID`). The
  // units stay pending; the ask state clears, so a later ask carries them
  // only when a new pending unit arrives or the session's model changes
  // (design §2 item 9). No `compacted` line is written for the failure.
  | 'window-failed'
  // ADR-0089 decision 2 / design §6 cases 1, 2 and 4 (ISSUE-726, ISSUE-727):
  // no record can carry these pending units on this request — the mount has no
  // compaction seam (`case` absent or `no-seam`), the compaction model differed
  // and the session stands down (`compaction-model-differs`), or the record
  // failed and no ask is due (`window-failed`). Every pending unit applies on
  // the request at its address. One line per request the fallback ran on,
  // naming its case, what it removed and what it refused.
  | 'window-unavailable'
  // ADR-0089 decision 7 / design §6 case 3 (ISSUE-727): a landed unit's
  // original bytes stood at their address in a request array — the host did
  // not replay the record's window (a model switch or a host change). The
  // bytes leave that request; on a primary request the unit also returns to
  // pending (`returnedToPending`), and a new record is asked for at the next
  // firing only if the model changed. One line per request where the case was
  // seen, naming the units it caught.
  | 'window-not-replayed'
  // ISSUE-776: the record ask's window build placed the units' removals and
  // receipts onto the record the host is running (the steer lane). The
  // landing line (`window-applied`) can lie outside a run's window — the
  // `ended` event may never reach the mount before the run ends — so this
  // line carries the same per-unit fields the landing would, at the one
  // moment the numbers are all in hand. One line per record, at its build.
  | 'window-steer-applied'
  // ISSUE-735: at session open the host's `session.get` named a `parentID`.
  // ADR-0095 (design §4, §5): the tiered ladder's own lines — a durable tier
  // replay the anchors refused, the `generate` hook's replay of a T3 prefix, a
  // live T3 prompt the host generate request did not carry, the first window
  // resolution, and the T2/T3 splice outcomes.
  | 'tier-replay-refused'
  // ISSUE-932: an anchor-moved refusal cleared the durable records as a cold
  // boundary, so the ladder resumes instead of refusing every later request.
  | 'tier-cold-boundary'
  | 'tier-replay'
  | 'tier-deferred'
  | 't3-sentinel-miss'
  | 'tier-window-resolved'
  | 't2-folded'
  | 't2-fold-skipped'
  // ISSUE-1417: the fold this request handed the host stood behind no record
  // because the compaction that carried it failed; the durable row was reset.
  | 't2-fold-record-cleared'
  // ADR-0103: a queued tier 2 answered the host's `compaction` hook with the
  // dry-priced fold (or named why the hook was left alone). `tier-hijack` is the
  // one line per served queue; `tier-hijack-fallback` names an unknown window
  // or reading once per session.
  | 'tier-hijack'
  | 'tier-hijack-fallback'
  // ADR-0100: the forced tier-1 pass the queued tier 2 runs first at the
  // hijack. One line per pass with its reason (`hijack-forced`), outcome, the
  // tokens its apply removed and the post-pass reading the dry fold uses.
  | 'tier-hijack-t1'
  | 't3-summarized'
  | 't3-summary-skipped'
  | 't3-compact-ask'
  // ADR-0095 (design §2): the ladder's escalation line is `tierLineRatio` of
  // the window, and the bar stands at or above it. A reading under the bar can
  // never reach the line, so the ladder stands down for this window; the line
  // names the mismatch once per window instead of leaving a silent ladder.
  | 'tier-bar-unreachable'
  // ISSUE-1375 / ADR-0140: a per-model count above the window the boundary
  // resolved was refused by name and dropped, never clamped.
  | 'model-settings-refused'
  // ISSUE-735: at session open the host's `session.get` named a `parentID`.
  // One line per fork open: the parent it named, how many of the parent's
  // landed units the fork took over (moved, never re-prepared), and a named
  // reason when the seam failed or the parent is not open on this mount.
  | 'fork-open';

export interface OpencodeJournalRecord {
  readonly kind: OpencodeJournalKind;
  readonly atMs: number;
  readonly [field: string]: unknown;
}

export type OpencodeJournalSink = (record: OpencodeJournalRecord) => void;

/**
 * The event id one step pass carries. The base revision names the request's
 * content; `rewrites` is how many plans the ledger has already applied at that
 * same revision. The first rewrite keeps the bare revision, so a ledger written
 * before this scheme is still read; every later delivery of the same content
 * gets its own suffix.
 *
 * Why the count: `rewriteHistory: false` says the host rebuilds each request
 * from its own store, so the array a prior pass rewrote is discarded and the
 * same base revision comes back with the removed unit still in it. The engine's
 * replay guard reads a committed event id as work the live array already shows,
 * so a second delivery under the first id returns the prior receipt and
 * commits nothing. A distinct id makes the second delivery a new pass, which is
 * what an unpersisted removal needs. The array a pass itself left is never in
 * that position: its revision is the receipt's result revision, not this base.
 */
export function opencodeStepEventId(
  sessionId: string, revision: string, rewrites: number,
): string {
  return rewrites === 0
    ? `oc:${sessionId}:step:${revision}`
    : `oc:${sessionId}:step:${revision}#${String(rewrites + 1)}`;
}

/** The tool-call part carrying one call id, or undefined. */
function opencodeCallPart(
  messages: readonly OpencodeMessage[], callId: string,
): OpencodeContentPart | undefined {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool-call' && part['id'] === callId) return part;
    }
  }
  return undefined;
}

/**
 * The gate `fallback-by-address` (design §9; ISSUE-726). Verifies a request
 * the fallback ran on, against the array the hook received: every pending
 * unit's bytes are gone at its one address, and every call no pending unit
 * addresses keeps its input — the later-call rule that fails when the check is
 * made a content search (the perturb: a same-text call in a later position is
 * swept with the removed bytes). The address lookup reads identities only.
 * `null` is OK; a string names the gate, the call, and why.
 */
export function fallbackByAddressGate(
  before: readonly OpencodeMessage[], after: readonly OpencodeMessage[],
  pending: readonly PendingWindowUnit[], sessionId: string,
): string | null {
  const addressedCallIds = new Set<string>();
  for (const unit of pending) {
    if (unit.kind === 'tool-call-arguments' && unit.address.kind === 'tool-call-arguments') {
      addressedCallIds.add(unit.address.callId);
      const callId = unit.address.callId;
      const was = opencodeCallPart(before, callId);
      const now = opencodeCallPart(after, callId);
      if (now === undefined) continue; // the address is gone: the bytes went with it
      if (was !== undefined && JSON.stringify(now['input']) === JSON.stringify(was['input'])) {
        return `fallback-by-address: the bytes still stand at call ${callId}`;
      }
      const input = now['input'];
      if (input === null || typeof input !== 'object'
        || !(OPENCODE_ARGUMENTS_RECEIPT_FIELD in (input as Record<string, unknown>))) {
        return `fallback-by-address: call ${callId} carries neither the bytes nor the receipt marker`;
      }
    } else if (unit.kind === 'assistant-reasoning'
      && unit.address.kind === 'assistant-reasoning') {
      // The message is resolved by its node id, never by content; the texts the
      // address banked are read at the address's ordinals in `before`, and the
      // message in `after` must carry none of them.
      const resolve = (messages: readonly OpencodeMessage[]): OpencodeMessage | undefined => {
        for (let index = 0; index < messages.length; index += 1) {
          const candidate = messages[index];
          if (candidate === undefined || candidate.role !== 'assistant') continue;
          if (opencodeReasoningNodeId(sessionId,
            opencodeMessageKey(candidate, index)) === unit.nodeId) return candidate;
        }
        return undefined;
      };
      const was = resolve(before);
      const now = resolve(after);
      if (now === undefined) continue; // the message is gone: the bytes went with it
      const texts: string[] = [];
      if (was !== undefined && unit.address.kind === 'assistant-reasoning') {
        for (const ordinal of unit.address.blockOrdinals) {
          const part = was.content[ordinal];
          if (part !== undefined && part.type === 'reasoning' && typeof part['text'] === 'string') {
            texts.push(part['text']);
          }
        }
      }
      for (const part of now.content) {
        if (part.type === 'reasoning' && texts.includes(part['text'] as string)) {
          return 'fallback-by-address: the reasoning stands at its addressed message';
        }
      }
    }
  }
  // The later-call rule: a call no pending unit addresses keeps its input
  // byte for byte, wherever the same text may also stand.
  for (const message of after) {
    for (const part of message.content) {
      if (part.type !== 'tool-call' || typeof part['id'] !== 'string') continue;
      if (addressedCallIds.has(part['id'])) continue;
      const was = opencodeCallPart(before, part['id']);
      if (was === undefined) continue;
      if (JSON.stringify(part['input']) !== JSON.stringify(was['input'])) {
        return `fallback-by-address: the later call ${part['id']} lost its arguments`;
      }
    }
  }
  return null;
}

/**
 * Whether this session's ledger holds any event at all (ISSUE-422). Read once at
 * session open, stopping at the first row: a ledger whose file exists but whose
 * events all belong to another session id is a parent's copied state, and the
 * mount names that instead of treating it as a restart. A ledger read that
 * throws counts as `true` (the pre-422 restart behaviour): the safe answer for
 * an unreadable file is not to exclude a live session's own history.
 */
async function ledgerHasAnyEvent(ledger: Ledger, sessionId: string): Promise<boolean> {
  try {
    for await (const _ of ledger.events(sessionId)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * The recall lookup one session answers with (ISSUE-735): its own ledger
 * first — the mount's source index answering a miss from an unchanged file
 * (ISSUE-522; dsh `recallFromSource`) — then, when the session is a fork whose
 * parent is open on this mount, the parent's ledger, read-only. A parent miss
 * surfaces as the `not-found` it is; every other own-ledger error still throws
 * untouched. This is the exact path a `necromancy` call reads, and the lookup
 * the `fork-recall-exact` gate runs over.
 */
export function opencodeRecallThroughFork(
  entry: Pick<OpencodeSessionEntry, 'ledger' | 'forkParentLedger' | 'port'>,
): (id: Parameters<Ledger['recall']>[0]) => ReturnType<Ledger['recall']> {
  return async (id) => {
    const reader = entry.port.recallReader?.() ?? null;
    try {
      return reader === null ? await entry.ledger.recall(id)
        : await entry.ledger.recall(id, { reader });
    } catch (error) {
      if (entry.forkParentLedger !== null
        && error instanceof LedgerError && error.code === 'not-found') {
        return entry.forkParentLedger.recall(id);
      }
      throw error;
    }
  };
}

export type OpencodeAskStanddownReason =
  'ledger-unavailable' | 'recovery-pending';

/**
 * The durable-health gate the prune apply would apply anyway (ISSUE-447), read
 * before the host is paid. Core answers `recovery-pending` before planning when
 * a prepared intent has no applied/abandoned row; paying for an ask whose table
 * the apply cannot accept repeats on every new revision. `null` means the lane
 * may ask. A read failure is the `ledger-unavailable` standdown, never a throw:
 * the lane does nothing now and a later crossing reads again (fail-open).
 */
export async function opencodeAskStanddown(
  ledger: Ledger, sessionId: string,
): Promise<OpencodeAskStanddownReason | null> {
  try {
    const prepared = new Set<string>();
    const finished = new Set<string>();
    for await (const { event } of ledger.events(sessionId)) {
      if (event.kind === 'prepared') prepared.add(event.intentId);
      else if (event.kind === 'abandoned') finished.add(event.intentId);
      else if (event.kind === 'applied') finished.add(event.receipt.intentId);
    }
    for (const intentId of prepared) {
      if (!finished.has(intentId)) return 'recovery-pending';
    }
    return null;
  } catch {
    return 'ledger-unavailable';
  }
}

/** One measured request: the revision it described and the estimate it cost. */
export interface OpencodeRequestEstimate {
  readonly revision: string;
  readonly inputTokens: number;
}

/** The wire-row fields this adapter forwards to the tier ladder. */
export interface OpencodeTierWireFields {
  /** The meter's raw input count, unchanged: the journal keeps the row's number. */
  readonly wireTokens: number | null;
  /** Forwarded only when the row describes a revision other than the live one. */
  readonly wireRowStale?: boolean;
}

/**
 * ADR-0095 and the ladder's stale-row contract: the meter's last row is usable
 * only when its revision is the one the ladder stamped as `liveRevision`, the
 * revision behind the stored local baseline and ratio. A row from an earlier
 * request, or one that survived a reset that cleared `liveRevision`, is stale:
 * the ladder must keep its local reading and its stored ratio. A row that
 * exposes no revision is not guessed stale; its flag is left absent.
 */
export function wireRowIsStale(
  rowRevision: string | null | undefined,
  liveRevision: string | null,
): boolean | undefined {
  if (rowRevision === null || rowRevision === undefined) return undefined;
  return rowRevision !== liveRevision;
}

/**
 * The two wire fields one ladder boundary takes, computed from the meter's last
 * row and the tier state. The raw count is forwarded unchanged for the journal;
 * the stale flag is present only when the row's revision differs from the live
 * revision used for the local baseline and ratio.
 */
export function tierWireFields(
  latest: { readonly revision?: string | null; readonly inputTokens: number } | null,
  liveRevision: string | null,
): OpencodeTierWireFields {
  if (latest === null) return { wireTokens: null };
  const stale = wireRowIsStale(latest.revision, liveRevision);
  return {
    wireTokens: latest.inputTokens,
    ...(stale === true ? { wireRowStale: true } : {}),
  };
}

/**
 * One session's stored ask verdicts: the readable removals, keyed by the unit
 * each names, with the ask fire round on `verdict.answeredInRound`. That is a
 * `forgetall` and a partial `keeplines` (ISSUE-509; the apply path re-emits the
 * kept lines or refuses a non-text result by name). A `keepall`, including the
 * clean keep the reader normalizes a whole-range `keeplines` into, is a keep and
 * never a stored verdict, and a literal `keepall` reply is the terminal
 * `action-not-in-grammar` refusal that keeps the unit and is never re-asked.
 * The map is written to durable state and restored at open; a plugin reload
 * keeps the unapplied verdicts (ISSUE-409; ADR-0063).
 */
export type OpencodeAskVerdicts = Map<UnitId, WireAnswer>;

export interface OpencodeSessionEntry {
  readonly sessionId: string;
  /**
   * ISSUE-1375 / ADR-0140: the parent the host's `session.get` named at open,
   * or null. The per-model record's override reads it: on, this session
   * resolves the parent's settings against its own window. ISSUE-1453: a
   * failed lookup leaves the parent unknown until a later ask names one.
   */
  parentSessionId: string | null;
  /**
   * ISSUE-1453: true only while the parent relationship is unknown — the
   * open's `session.get` threw and no later ask has named a parent since.
   * A session-scoped settings save is refused while this stands
   * (`policySetOf`); any answer — a parent or a confirmed no-parent —
   * clears it.
   */
  parentLookupFailed: boolean;
  readonly ledger: Ledger;
  readonly port: OpencodeMountPort;
  /**
   * The mounted port's applied-plan index (the same live map the port hands its
   * derivation), seeded at session open from the ledger's applied rows and
   * captured through the mount's `deriveRevert` wrapper. The ask pre-check reads
   * it so a unit a prior pass — or a prior process — already banked is
   * re-applied, not treated as a first-time offer (`opencodeBankedRemovalOf`).
   * A port factory that neither honours the seed nor calls the wrapper leaves it
   * empty, and every verdict reads as a first-time offer again.
   */
  appliedPlans: OpencodeAppliedPlanIndex;
  readonly engine: RacoonsEngine;
  readonly meter: Meter;
  /** The session's depth latch (ADR-0050); disabled when no bar/window is set. */
  readonly pruneTrigger: PruneWindowTrigger;
  /**
   * ADR-0095 (design §2): the session's window for the ladder's stop lines.
   * Starts as the configured window and is resolved once from the host's model
   * catalog when the configured value is absent; the mount constant itself is
   * never changed.
   */
  windowTokens: number | null;
  /**
   * ADR-0095 (design §2): true once the session-scoped `window-unresolved`
   * line was written. A resolution the host catalog answers `null` for is
   * retried on every later hook (an early empty catalog may fill in), but the
   * line stays one per session.
   */
  windowUnresolvedJournalled: boolean;
  /**
   * ADR-0095 (design §2): true once the `tier-bar-unreachable` line was
   * written for this session's current window. The condition is a
   * configuration mismatch, not a per-turn fact, so one line per window says
   * it; a mid-session model switch to a different window clears the latch so
   * that window is judged on its own numbers.
   */
  tierBarUnreachableJournalled: boolean;
  /**
   * ADR-0095 (design §6): the durable tier state — the T2 fold, the T3
   * summaries, the trigger snapshot, the wire/local scale and the shipped
   * revision a wire reading belongs to. Restored at open for a restart of this
   * session's own state; a fork starts empty. Never read while the ladder is
   * off.
   */
  tiers: DurableTierState;
  /**
   * ISSUE-1441: the window and model the restored baseline was measured under,
   * taken from the durable record at open and spent at the first boundary. Null
   * for a fresh mount, a record written before the pair existed, or a record
   * whose pair this build cannot use; nothing is re-armed then.
   */
  restoredBaselineStamp: OpencodeBaselineWindowStamp | null;
  /**
   * ISSUE-1170: the dock counter's raw carrier for this session. Read at open
   * after the fork and native-compaction clears (zeros when absent or another
   * session's block), then advanced by `addCrematedBytes` after each landed
   * action. Never derived from the live fold chain.
   */
  cremated: DurableCremated;
  /**
   * ADR-0095: the live T3 `session.generate` request, non-null while the
   * ladder's summary call runs. The `generate` hook reads it to place the
   * prefix, `feedStepEnded` classifies its step row, and the idle lanes refuse
   * while it holds.
   */
  t3InFlight: OpencodeT3InFlight | null;
  /**
   * ADR-0095: the revision of the array the last transform shipped. The ladder
   * compares it with `tiers.liveRevision` to know whether `entry.meter.latest()`
   * measures the current surface.
   */
  lastShippedRevision: string | null;
  /**
   * ADR-0095 (design §4.3): the local estimate of the array the last transform
   * shipped, taken when it shipped. The next request's wire reading divides by
   * this — the exact array the host meter measured — never by an estimate of
   * an array built later.
   */
  lastShippedLocalEstimate: number | null;
  /**
   * The provider/model the window and bar above were derived from (ISSUE-432).
   * Null until a context hook names one. A later hook naming a different model
   * journals `model-change`, so a value that did not follow the switch is
   * detectable instead of silent.
   */
  parametersDerivedFrom: OpencodeModelRef | null;
  /** The model the last context hook named; one `model-change` files per switch. */
  observedModel: OpencodeModelRef | null;
  /**
   * The superseded-read dedupe classes this mount runs (ADR-0037). Absent
   * classes are off; the shipped default is every class off, exactly dsh's.
   */
  readonly dedupeClasses: DedupeClasses;
  /**
   * Which snapshot kinds the ask tables (`OpencodeAskScope`), read once at
   * mount from `crematorAskScope` (ISSUE-718). Absent means `"results"`.
   */
  readonly askScope?: OpencodeAskScope;
  /** True when this mount opened the ledger (and must close it at dispose). */
  readonly ownedLedger: boolean;
  /**
   * The array the last context hook handed in, held by reference for the idle
   * path: `session.idle` carries no array, so the turn-end observation reads the
   * last one and journals its revision. The step ask reads it before the step
   * pass commits, and the idle fallback reads it after that commit.
   */
  lastMessages: readonly OpencodeMessage[] | null;
  /**
   * ADR-0076 (ISSUE-604): the session's saved-request sidecar path, or null for
   * a `':memory:'` target. The transform writes the array that ships here, and
   * a manual pass with no live array reads it back.
   */
  readonly requestPath: string | null;
  /** The revision last written to `requestPath`; a repeat skips the write. */
  savedRequestRevision: string | null;
  /**
   * The estimates of the requests this mount has measured, oldest first. Each
   * `session.step.ended` row consumes one entry, so a row that arrives after the
   * next context hook has already run is still measured against the request it
   * answers, never against a fresh estimate computed after the fact. A `null`
   * entry is a request whose pass failed: its row is journalled `usage-missing`,
   * not paired with a later estimate.
   */
  readonly pendingEstimates: (OpencodeRequestEstimate | null)[];
  /**
   * How many oldest estimates the 16-entry bound has dropped whose rows have
   * not arrived yet (ISSUE-358). Rows arrive in request order, one per
   * transform, so the next `droppedEstimates` main rows answer requests whose
   * estimate is gone: each is journaled unmeasured (`estimate-dropped`)
   * WITHOUT shifting the queue, which keeps every later row paired with its
   * own request. The bound itself is unchanged (owner standing rule 7).
   */
  droppedEstimates: number;
  /**
   * True when the last host usage row describes a request the host has since
   * rewritten (a compaction end, ISSUE-928). The single-tier depth reading
   * ignores that row until a fresh one reconciles; the tiered ladder already
   * ignores it through `liveRevision`.
   *
   * ISSUE-1401: a row that states a positive count is a reading of the surface
   * the host sent, whether or not a request estimate pairs with it. When such a
   * row lands while this flag stands and no estimate can be paired, the flag is
   * lowered and the row's own count is kept in `meterRowStaleInputTokens` — the
   * alternative is a local estimate standing in for the host's row until the
   * process ends.
   */
  meterRowStale: boolean;
  /**
   * ISSUE-1401: the host's own input count on the first post-rewrite row that
   * carried no reconcilable estimate. Read only while `meterRowStale` is false
   * (a new rewrite raises the flag, which makes this value inert); the first
   * reconciled row clears it.
   */
  meterRowStaleInputTokens: number | null;
  /** Assistant message ids already fed to the meter: one message is one request. */
  readonly usageSeen: Set<string>;
  /**
   * The ask state (bench-only). `askedUnitIds` is the permanent claim: a unit
   * answered `forgetall` and a unit with an ask in flight. A unit answered keep
   * is removed from it, and so is a unit whose one correction turn refused it,
   * so a later pass tables the unit again; `askedRevisions` is the re-entry
   * guard that stops a second ask on the same revision however the claim moved.
   */
  readonly askedUnitIds: Set<UnitId>;
  readonly askedRevisions: Set<string>;
  /** Units that have already spent their one retry after a failed ask. */
  readonly retriedUnitIds: Set<UnitId>;
  /**
   * Units whose row this session's one correction turn refused. The unit is
   * released from `askedUnitIds` when it enters this set, so the next pass
   * tables the row again because it still holds no decision; an answer clears
   * it. The mark records the refused pass's last reading, never a claim.
   */
  readonly refusedRetriedUnitIds: Set<UnitId>;
  /**
   * The readable removal verdicts this session's ask has read, keyed by the
   * unit each names: a `forgetall` or a partial `keeplines` (ISSUE-509). A
   * `keepall` answer — including the clean keep the reader normalizes a
   * whole-range `keeplines` into — is a keep and is not stored; a literal
   * `keepall` reply is the terminal `action-not-in-grammar` refusal and is not
   * stored either (ADR-0053 decision 3).
   */
  readonly askVerdicts: OpencodeAskVerdicts;
  /**
   * The verdicts the durable record still owes an apply (ISSUE-409; ADR-0063).
   * Kept apart from `askVerdicts`: an applied verdict stays in that map so a
   * host rebuild re-applies the banked removal, while the durable record is
   * cleared once the apply landed and the ledger's applied row owns it. The
   * exception is a partial `keeplines` (ISSUE-509): its banked row is a
   * blank-summary `forgetall` and cannot reconstruct the kept lines, so the
   * verdict stays durable across a process boundary and a remount re-applies the
   * rewrite. Only this map is serialized.
   */
  readonly durableAskVerdicts: Map<UnitId, DurableAskVerdict>;
  /**
   * The units a T1 pass kept whole (ADR-0101; ISSUE-990), keyed by unit id.
   * The T2 fold carries their live content, a later applied removal deletes the
   * row it names, and a native compaction end or a committed revert clears the
   * map with the tier reset. Read at open from the ask record; empty on a fork
   * and on a file written before the field existed.
   */
  readonly keptUnits: Map<UnitId, DurableKeptUnit>;
  /**
   * Publish the current ask identity to the mount's durable state. A no-op for
   * a `':memory:'` session. Called before a paid ask leaves, after a verdict is
   * stored, and after an apply or drop settles one (ISSUE-409).
   */
  readonly persistAskState: () => void;
  /**
   * ADR-0095 (design §4, §6): write this session's tier state immediately
   * after a successful splice. A no-op for a `':memory:'` session and for a
   * mount with the ladder off; a failed write is journalled (`mount-state-error`,
   * fact `tiers`) and the in-memory splice stands.
   */
  readonly persistTierState: () => void;
  /**
   * ISSUE-1170: add one landed action's raw bytes to the carrier. The in-memory
   * running block stays in sync even when the write fails, so the next
   * successful carrier write carries the bytes then; a failed write is
   * journalled (`mount-state-error`, fact `cremated`) as drift, never claimed.
   * A no-op for a `':memory:'` session.
   */
  readonly addCrematedBytes: (delta: CrematedByteDelta) => void;
  /**
   * Drop one receipt from this session's durable state once the ledger's own
   * `applied` row is durable (ISSUE-495; the dsh adapter's ISSUE-436
   * collection). The receipt exists only for the crash window before that row
   * (ISSUE-448); the ledger is the record of record (ADR-0015), so the file
   * tracks live obligations instead of every removal ever applied. A no-op for a
   * `':memory:'` session; a failed write is journaled, never thrown.
   */
  readonly collectSettledReceipt: (intentId: string | null) => void;
  /**
   * Node ids an already-sent request has carried: the ask table and the stored
   * verdicts read this set, so a result that first appears in the step being
   * transformed is tabled on the next request, never the one that produced it
   * (ADR-0054 decision 7). It only grows; the first request's set is empty and
   * asks and applies nothing.
   */
  readonly seenNodeIds: Set<NodeId>;
  /**
   * Node ids the most recent transform's commit shipped. Promoted into
   * `seenNodeIds` at the start of the next transform, so an idle fallback that
   * runs after the transform — the turn that produced the result — still reads
   * the eligibility of the previous request.
   */
  pendingSeenNodeIds: Set<NodeId>;
  /**
   * True when the last `context` hook's step ask left one readable reply. The
   * step ask is primary; the idle ask is a fallback only while this is false, so
   * one turn never asks twice even when the step pass changed the revision.
   */
  stepAskFired: boolean;
  /**
   * ISSUE-1173: a queue armed by this step's tier observation, or by a step
   * ask that fired, is eligible at the host-compaction hook. A queue that was
   * already durable before this step (at rest, or restored by a restart) is
   * not. In-memory only: the durable trigger keeps `t2Queued`, not why.
   */
  queueArmedThisStep: boolean;
  /**
   * True while one ask's `generate` call is in flight. A host whose generate
   * request re-enters this hook, or an idle that races a step ask, must not
   * stack a second table over the same units.
   */
  askInFlight: boolean;
  /**
   * ISSUE-1430 / ADR-0141: the in-flight ask's own lifetime, awaitable. Set
   * before `askInFlight` and resolved in the same `finally`, so the host
   * compaction point can wait for the ask instead of refusing the fold. Null
   * while no ask is in flight.
   */
  askSettled: Promise<void> | null;
  /**
   * ISSUE-1430 / ADR-0141: the instant the in-flight ask's own deadline runs
   * out. The point's wait uses this bound, so it never outlives the ask:
   * `askTimeoutMs` as configured, or the harness default when the deadline is
   * off (`0`). Null while no ask is in flight.
   */
  askWaitDeadlineAtMs: number | null;
  /**
   * ISSUE-1430 / ADR-0141: the apply that follows this session's ask,
   * awaitable. The point's wait covers the whole mutating lane, not just the
   * generate call, so it never starts a second lane beside it.
   */
  applySettled: Promise<void> | null;
  /**
   * Timed-out `generate` calls still live in the host (ISSUE-396). The timeout
   * clears `askInFlight` so the lane never waits, but the abandoned call can
   * still end a step: while one lives AND this session has seen an ask step
   * row (`askStepRowsSeen`), an unstated step row is the ask lane's, never a
   * main turn's — the same classification the in-flight lock makes. Each
   * abandoned call releases this when its late row arrives or when it truly
   * settles, whichever is first (ISSUE-410); a call that never settles can no
   * longer freeze classification. A count of live abandoned calls, never a
   * ceiling (ADR-0060).
   */
  abandonedAsks: number;
  /**
   * Obligations a late step row already consumed (ISSUE-410). The late row
   * decrements `abandonedAsks` and adds one here; the call's own settlement
   * takes this token instead of decrementing `abandonedAsks` a second time.
   */
  abandonedAsksConsumed: number;
  /**
   * Resolvers for the asks waiting on this session's `session.execution.
   * interrupted` event (ISSUE-413). The host's `generate` takes no
   * `AbortSignal`, but its event stream names the interrupt, so this is the
   * reachable cancellation seam: the waiter resolves with the host's reason and
   * the ask settles as a typed refusal instead of waiting for the deadline.
   * Empty while no ask is in flight.
   */
  askInterrupts: Set<(reason: string) => void>;
  /**
   * The prompt digests of the asks this session timed out on (ISSUE-421). The
   * timeout clears `askInFlight` while the host call still lives, so the prompt
   * is the identity that survives it: a context hook that is exactly one user
   * message carrying one of these prompts is the abandoned request re-entering,
   * not the turn's context, and is skipped whole. Never cleared: a late
   * delivery of the same abandoned request must be skipped too.
   */
  readonly abandonedAskPromptDigests: Set<string>;
  /**
   * True once this session saw a step row for the ask lane — a declared
   * `ask`/`generate` kind, or an unstated row during a live ask (ISSUE-357).
   * The no-ask-step observation was measured on 2.2.5; 2.4.0 declares no
   * request kind on `session.step.ended` and declares the generate usage as a
   * replay-only `session.usage.recorded` row (source `generate`) that the
   * plugin event stream cannot request, so vanilla 2.4.0 stays false here and
   * the ISSUE-396 abandoned-call guard never touches main accounting. A host
   * that does emit ask step rows opens the guard for its timed-out calls' late
   * rows. The ask's own exact reading is the `session.generate` answer, not a
   * step row (ISSUE-538).
   */
  askStepRowsSeen: boolean;
  /**
   * Fires this session has recorded: one per readable ask reply (answered rows,
   * or rows refused with a code other than unreadable). Uncapped; it is a count
   * of fires issued, never a ceiling (ADR-0060). ISSUE-509 makes it the
   * first/later share selector — `0` states 70 percent, every later value 40
   * percent — and it is restored from durable state so a resumed segment does
   * not restate the first ask. It moves only when a request actually left and
   * was answered or refused with rows: a throw, a timeout, a refused-before-send
   * standdown and an ask-off mount leave it unchanged.
   */
  askFires: number;
  /**
   * The pass round stamp. Every plan this session builds gets the next value;
   * the engine's prune batch requires a positive round and every assigned
   * index is stamped with it. It is per-process, like the asked set: the
   * ledger's event ids are content-addressed, so a reload cannot collide.
   */
  passRound: number;
  /**
   * True once one pass document carrying L1 or dedupe removals applied. While
   * it is true, every later transform rebuilds the pass even without a new
   * crossing, because this host discards the rewritten array and the rebuild
   * must re-apply the removals the ledger banked (`rewriteHistory: false`).
   */
  passRemovalsApplied: boolean;
  /**
   * True when an idle or `/cremate` fire stored at least one `forgetall`
   * verdict that the next step transform must apply. Those paths cannot apply
   * (the idle array is not the request the host sends), so their depth latch
   * must not re-arm on the next pre-apply observation: that observation still
   * contains the bytes the verdicts will remove. The next step transform
   * suppresses it and applies; when the apply removed bytes it leaves the
   * baseline pending, and the first HOST reading after the removal becomes the
   * baseline (ADR-0050; audit 1 and the re-audit).
   */
  deferredApply: boolean;
  /**
   * Consecutive failed applies of the current deferred pass. The first failure
   * keeps the pass deferred for exactly one retry; the second drops the
   * stored verdicts so a permanent guard rejection cannot suppress every
   * later depth observation for the session (ISSUE-300 G1). Reset by a new
   * idle//cremate fire and by a completed or dropped pass.
   */
  deferredFailures: number;
  /**
   * The deferred apply belongs to a manual `/cremate` pass (ISSUE-1000's
   * OpenCode half). In tiered mode the pass that completes that apply reports
 * as a T1 pass (`noteT1Completed`), so its post-pass reading tests the T2
   * line; an idle fire leaves this false and keeps the plain baseline.
   */
  deferredT1Pass: boolean;
  /**
   * The last turn ordinal `session.idle` said was complete, recorded from the
   * idle's own observed snapshot. The next transform passes it to the port, so
   * a same-turn rebuild can plan a closed episode; the snapshot takes
   * `max(fact, currentTurn - 1)`, so it never claims the unfinished turn.
   * Null until the first idle.
   */
  completedThroughTurnOrdinal: number | null;
  /**
   * Node ids the prune document currently being applied names with a
   * `closed-episode` L1 proof. Set only around `engine.process` and cleared in a
   * finally. The port's retention check lets exactly these error results
   * through: `error-result-retained` otherwise keeps every failure statement,
   * while a closed-episode proof is the product's decision that the closed
   * episode's miss bodies may leave (ADR-0049 keeps `appendRecords: false` on
   * this host and still plans the rule; the negative fact is the one part not
   * paid for). No other lane is exempt.
   */
  applyingClosedEpisodeNodes: ReadonlySet<NodeId> | null;
  /** The request's fixed system + tool prefix, for the idle fallback's reading. */
  lastPrefix: RequestPrefix | null;
  /**
   * How this mount's durable state was identified (ISSUE-422, ISSUE-521):
   * `fresh` (no ledger file), `restart` (the durable install fact names this
   * session), `fork` (it names a DIFFERENT session, so this state is a parent's
   * copy), or `no-durable-state` (`':memory:'`). A durable ledger with no
   * install fact and no event for the session is named
   * `fork: 'unidentified'`. All of it is identity evidence only: inherited
   * results are eligible like any other (ADR-0069).
   */
  readonly installState: 'fresh' | 'restart' | 'fork' | 'no-durable-state';
  /**
   * Bumped once per host compaction observation (ISSUE-423). An ask stamps the
   * generation it was built under; a reply read after a compaction is refused
   * by name, and verdicts stored under an older generation are dropped before
   * any apply can record their receipts against the rewritten array.
   */
  compactionGeneration: number;
  /**
   * ISSUE-807: `compactionGeneration` counted only when the event is the
   * host's own compaction. The product's own record (ADR-0088, ADR-0089
   * decision 6) also fires `started` and `ended`, and its landing does not
   * rewrite the array a stored verdict names, so it does not count here. The
   * stale rule compares this one; everything else keeps the old counter.
   */
  hostCompactionGeneration: number;
  /** The generation the last claim was made under; compared after the reply. */
  askGeneration: number;
  /**
   * The generation the stored `askVerdicts` were read under, or null when none
   * are stored. A later transform compares it with `compactionGeneration`; a
   * mismatch means the array those verdicts describe was rewritten.
   */
  verdictGeneration: number | null;
  /** True while one ask's `generate` or its deferred apply is running. */
  applyInFlight: boolean;
  /** True when a compaction landed inside those windows and owes its re-arm. */
  compactionRearmDeferred: boolean;
  /**
   * ADR-0103: the undetectable-hijack fallback was journaled for this session,
   * so a later compaction with no window or no reading does not repeat the line.
   */
  tierHijackFallbackJournaled: boolean;
  /**
   * ADR-0074: resolves when the request-only apply currently driving the shared
   * engine and port settles; `null` when none runs. The normal transform waits
   * for it before its own observe, so a request-only stage and a rebuilt
   * request's stage are never live at once. The request-only lane skips a
   * second request while it is set.
   */
  requestOnlyGate: Promise<void> | null;
  /**
   * ISSUE-1021: true while this session's own `compaction` hook call is in
   * progress. The host publishes `session.compaction.started` BEFORE it calls
   * the hook, and the event subscriber can run on the hook fiber's first
   * await; that one event is this call's own compaction, not a later one, so
   * the stale rule must not see its bump.
   */
  compactionHookInFlight: boolean;
  /**
   * ISSUE-1021: true once the own `started` event of the current hook call was
   * consumed. Only one start can be the call's own; a second `started` while
   * the same call runs is a later compaction and still moves the generation.
   */
  compactionHookOwnStartSeen: boolean;
  /**
   * ISSUE-1417: true from the moment the T2 fold text is handed to the host as
   * its compaction hook's answer (`:7379`) until a `session.compaction.ended`
   * arrives. The host owns the compaction record for that answer, so only this
   * flag tells a fold the host still owes a record for from one a completed
   * record already covers. A `failed` compaction while it is set drops the fold.
   */
  foldAwaitingHostRecord: boolean;
  /**
   * ADR-0088 (ISSUE-719): the units banked and still awaiting a record, oldest
   * first. The record ask carries every unit of the session into one record
   * (design §2 item 3); the pre-ask address check closes what no longer stands
   * at its address. A unit with a stored verdict is reconstructed from it on a
   * restart (ISSUE-1071); a unit the case-3 catch returned, whose verdict the
   * landing deleted, is restored from the durable ask record instead
   * (ISSUE-1101).
   */
  windowPending: PendingWindowUnit[];
  /**
   * ADR-0089 (ISSUE-722): the record ask's state — whether the host holds our
   * admitted record, the id it was asked under, the asked flag the next
   * `compaction` hook firing claims, and the model the last ask went out
   * under. One record at a time; in memory only for now.
   */
  readonly windowAsk: WindowRecordAskState;
  /**
   * ADR-0089 decision 6 (ISSUE-725): the units whose record landed — the
   * host's `ended` read back their row `completed` with the native window.
   * They left the pending list, their stored verdicts settled with the landing
   * (a landed unit is never banked again, ISSUE-753), and the fallback lane
   * reads them by address (design §6 case 3). ISSUE-1080: the list also rides
   * the durable ask record, so a restart restores it beside the claim that
   * suppresses the unit's re-tabling; the cases below keep the two in step.
   */
  windowLanded: PendingWindowUnit[];
  /**
   * ISSUE-735: the open parent's ledger a fork reads a recall miss from. Set
   * once at open, only when the host's `session.get` named a `parentID` and
   * that parent is open on this mount; the fork only ever calls `recall` on
   * it — never a write, never a copy — and a session with no open parent keeps
   * `null`, reading its one ledger only.
   */
  readonly forkParentLedger: Ledger | null;
  /**
   * ISSUE-755: the receipt line byte length each applied unit left in the
   * record's window, captured at the build that placed the receipts. The
   * landed line reports it per unit; a unit banked after that build states no
   * number. Replaced wholesale at every build; in memory only, like
   * `windowPending`.
   */
  windowReceiptBytes: Map<UnitId, number>;
  /**
   * ADR-0089 decision 7 / design §6 case 4 (ISSUE-727): set while the
   * session's record lane is under a `window-failed` — the pending units apply
   * on the requests from the failure on, and a new record is asked for only
   * when a new pending unit arrives or the session's model changes (design §2
   * item 9). A landing ends the lane: the units left pending for `windowLanded`
   * and case 3 reads them there.
   */
  windowFailed: boolean;
  /**
   * ISSUE-848 (ADR-0088): the host's `session.step.failed` event sets this
   * when a refusal's error text names `reasoning_content` — the record route
   * is closed. Readers name a reasoning unit `reasoning-route-required`, bank
   * no new reasoning unit, and records carry arguments only.
   */
  reasoningRouteRefused: boolean;
}

/**
 * The provider/model one request was built for (ISSUE-432), read from 2.4.0's
 * `Model.Ref` (`{id, providerID, variant?}`) on the context hook. A field is
 * null when the host named no value; it is never a guessed substitution.
 */
export interface OpencodeModelRef {
  readonly provider: string | null;
  readonly model: string | null;
  readonly variant: string | null;
}

export interface OpencodeMountOptions {
  readonly storage?: OpencodeStorageOptions;
  /**
   * The folder this activation serves (ISSUE-522). With an absolute root, an
   * applied archive's source paths are indexed and a recall may answer a ledger
   * miss from an unchanged file. `createOpencodePlugin` supplies the host's own
   * `context.location.directory`; absent, a miss stays `not-found`.
   */
  readonly workspaceRoot?: string;
  /** A host-owned ledger opener, for a test or a host that already has one. */
  readonly openLedger?: (target: StorageTarget, clock: Clock) => Promise<Ledger>;
  /** The port factory; the shipped mount uses `createOpencodePort`. */
  readonly createPort?: (options: OpencodePortOptions) => OpencodeMountPort;
  readonly journal?: OpencodeJournalSink;
  /**
   * The old shared journal file. A durable mount accepts it but does not write
   * it: each session's records go to that session's own folder and this path
   * stays where the owner left it as the archive (ISSUE-1428 / ADR-0144). A
   * `':memory:'` mount (tests only) still appends one JSON record per line to
   * it, because it has no session folder. The function sink wins over both.
   */
  readonly journalFile?: string;
  readonly nowMs?: () => number;
  /**
   * Tool names to delete from `context.tools` before the request is built. The
   * test harness uses `OPENCODE_TEST_EXCLUDE_TOOLS` to leave the subagent tool
   * out; no other host setting removes an offered tool.
   */
  readonly excludeTools?: readonly string[];
  /**
   * The product's depth trigger (ADR-0050): the absolute token bar and the host
   * window. With neither, the bench-only ask keeps its per-revision cadence.
   * `pruneThresholdTokens` without `contextWindowTokens` still mounts
   * (ADR-0078 / ISSUE-617): the condition is journalled once
   * (`window-unresolved`, `scope: 'mount'`) and automatic passes stay off.
   */
  readonly contextWindowTokens?: number | null;
  readonly pruneThresholdTokens?: number | null;
  /**
   * The tiered ladder (ADR-0095; `crematorTieredCompaction`). `true` is the
   * shipped ladder (`DEFAULT_TIERED_COMPACTION`); an object merges field by
   * field; absent, `false`, `null` and `{enabled: false}` are OFF, so every
   * existing mount stays byte for byte. Turning it on auto-resolves
   * `askGrammar`, `askScope` and the prune bar once (an explicit value wins)
   * and disables the `session.compact` record lane.
   */
 readonly tieredCompaction?: OpencodeTieredCompactionInput;
  /**
   * ISSUE-1375 / ADR-0140: the per-model record from the host JSON
   * (crematorModelSettings), already checked by resolveOpencodeModelSettings
   * at the config boundary. Absent means no model's entry applies and every
   * session reads the chain it read before.
   */
  readonly modelSettings?: OpencodeModelSettings | null;
  /**
   * The context window the host declares for a model (ISSUE-432), read from
   * 2.4.0's `context.model` catalog by `createOpencodePlugin`. It is used only
   * to name the window a mid-session switch would need; the configured window
   * above is never overridden. A `list`-only catalog (real 2.4.0) answers
   * asynchronously, so the seam may return a promise; callers await it.
   */
  readonly resolveModelWindow?: (
    ref: OpencodeModelRef,
  ) => number | null | Promise<number | null>;
  /**
   * The superseded-read dedupe classes (ADR-0037), passed straight to the pass
   * planner. Absent means every class is off (dsh's shipped default); the lane
   * is wired and can be enabled, never silently on.
   */
  readonly dedupeClasses?: DedupeClasses;
  /**
   * The bench-only entry ask. Absent is off; `jsonl-20-nokeepall` asks one
   * `session.generate` question per fire. The fire's own request removes nothing:
   * the verdicts it reads are applied by the next agent-loop transform, and every
   * later request-only array re-applies the settled removals (ADR-0074). A host
   * config spells it `crematorAskGrammar`.
   */
  readonly askGrammar?: OpencodeAskGrammar;
  /**
   * Which snapshot kinds the ask tables (`OpencodeAskScope`, ISSUE-718). Absent
   * means `"results"`: tool results only, byte for byte the pre-scope pass. A
   * host config spells it `crematorAskScope`.
   */
  readonly askScope?: OpencodeAskScope;
  /**
   * The host seam the ask calls: 2.4.0's `session.generate`. Required when
   * `askGrammar` is set; `createOpencodePlugin` supplies the host's own method
   * after checking it exists.
   */
  readonly askGenerate?: (
    input: OpencodeGenerateInput,
  ) => Promise<OpencodeGenerateOutput>;
  /**
   * The host seam the record ask calls: 2.4.0's `session.compact` (ADR-0089
   * decision 1). `createOpencodePlugin` supplies the host's own method when it
   * exists; absent, no record is asked and the pending units stay for the
   * request-only fallback (design §6 case 1 names that lane).
   */
  readonly sessionCompact?: (
    input: OpencodeCompactInput,
  ) => Promise<OpencodeCompactOutput>;
  /**
   * The host seam the record claim reads the running row through: 2.4.0's
   * `session.context` (ADR-0089 decision 3). `createOpencodePlugin` supplies
   * the host's own method when it exists; absent, the asked flag is the only
   * claim and a firing without it claims nothing.
   */
  readonly sessionContext?: (
    input: { readonly sessionID: string },
  ) => Promise<unknown>;
  /**
   * The host seam the fork lane reads the parent id through: 2.4.0's
   * `session.get` (ISSUE-735). `createOpencodePlugin` supplies the host's own
   * method when it exists; absent, no session is a fork and every recall reads
   * one ledger.
   */
  readonly sessionGet?: (
    input: { readonly sessionID: string },
  ) => Promise<unknown>;
  /**
   * The ask's deadline, in milliseconds. Defaults to the dsh mount's own
   * `DEFAULT_ASK_TIMEOUT_MS` (300,000). `0` keeps the deadline off for the ask:
   * no timer is built and the lane waits for the host while the mount lives;
   * `close()` stops that wait through the mount's close signal and journals
   * `ask-close`, so teardown never hangs on it (ISSUE-425). A negative,
   * non-finite or above-platform-range value is refused by name at mount.
   */
  readonly askTimeoutMs?: number;
}

/**
 * The port surface the mount drives: the core `ApplicationPort` plus the two
 * staging calls the context hook owns (`observe`, `commit`).
 */
export interface OpencodeMountPort extends ApplicationPort {
  observe(
    messages: readonly OpencodeMessage[], options?: OpencodePortSnapshotOptions,
  ): SessionSnapshot;
  commit(): boolean;
  /**
   * The source index a ledger miss may answer from, when the port keeps one
   * (ISSUE-522; dsh `recallReader`). Absent or `null` leaves a recall miss as
   * `not-found`, exactly as before.
   */
  recallReader?(): LedgerSourceReader | null;
  /**
   * Drop the retained turn-end fact, when the port keeps one (ISSUE-362). A
   * native compaction restarts the surface's turn ordinals, so the mount calls
   * this on `session.compaction.ended` next to resetting its own recorded fact;
   * the next no-fact observation then falls back to `currentTurn - 1`. A port
   * that does not expose it keeps the snapshot clamp as its only guard.
   */
  clearCompletedTurnFact?(): void;
  /**
   * What the last `commit()` that spliced did, when the port keeps it. A
   * `cleanup` splice changed the array without applying a plan, so the mount
   * names it on the commit line (`reason: 'cleanup'`) and a reader does not
   * count it as an applied pass with no at-rest row. A port that does not
   * expose it is not refused; its commit lines simply carry no `reason`.
   */
  lastCommitKind?(): OpencodeCommitKind | null;
  /**
   * The refusal the last `apply` answered, when the port keeps one. The mount
   * journals it on the at-rest line so a rejected plan's own code (a
   * `tool-pair-split`, an `intent-conflict`) is visible, not collapsed to the
   * core's three reasons. A port that does not expose it is not refused; the
   * line simply carries no `refusal` field.
   */
  refusal?(): OpencodeApplyRefusal | null;
  /**
   * The live applied-plan index the port hands its derivation, when it keeps
   * one. The mount seeds that index from the ledger at session open and reads it
   * for the ask pre-check before the first derivation; a port factory that does
   * not expose it keeps the empty seed.
   */
  appliedPlanIndex?(): OpencodeAppliedPlanIndex;
}

/**
 * The named reason one manual pass ended with (ADR-0073 decision 2). A refusal
 * names why no table ran; a pass that reached the table names its own result.
 * Every early return in `cremate` maps to one of these, so a menu part never
 * renders a bare `fired: false`.
 */
export type OpencodeCremateReason =
  | 'closing' | 'no-session' | 'no-array' | 'ask-off' | 'ask-in-flight'
  | 'ask-standdown' | 'no-rows' | 'claimed-unit' | 'error'
  | 'request-unreadable' | 'table' | 'no-fire' | 'claimed-revision'
  // ISSUE-926: the paid ask ran but no reply was stored — a timeout, an
  // interrupt, a throw, an unreadable reply, or a compaction mid-flight.
  | 'ask-failed'
  // ISSUE-927: another manual pass for this session still holds the lane.
  | 'busy'
  // ADR-0122: the manual tier-2 item orders the fold; these name its answers.
  | 'ordered' | 'tiered-off' | 'no-window';

/** What one manual pass answers (ADR-0073 decision 2). */
export interface OpencodeCremateResult {
  /** True only when a table pass ran and the model answered with a removal. */
  readonly fired: boolean;
  /** The named reason this pass ended with; never a bare false. */
  readonly reason: OpencodeCremateReason;
  /** The table row count when a table was built; otherwise 0. */
  readonly rows: number;
}

export interface OpencodeMount {
  readonly sessions: Map<string, OpencodeSessionEntry>;
  /** The recall tool the mount registers through `context.tool.transform`. */
  readonly tool: OpencodeToolDefinition;
  /**
   * One `context` hook firing. `context` is the same payload's fixed
   * system/tools prefix, used by the pre-first-usage depth fallback; a caller
   * that omits it gets a transcript-only reading and the journal says `content`.
   */
  transform(
    sessionId: string, messages: readonly OpencodeMessage[],
    context?: Pick<OpencodeSessionContext, 'system' | 'tools' | 'model'> | null,
  ): Promise<void>;
  /**
   * ADR-0074: one `compaction` or `generate` request firing. Applies removals
   * this session already settled to the outgoing array, and nothing else: no
   * depth reading, no table, no model call, no meter/latch/idle/ask-state
   * movement. The `compaction` kind claims the record the mount asked for
   * first and sets `result` for that one record, always (ADR-0089 decisions 3
   * and 4); every other compaction's `result` is never set. A request for a
   * session this mount has not seen opens that session first (ISSUE-934), so
   * the removals its durable state already settled still apply; a request that
   * arrives while another lane holds the shared port is journalled and skipped
   * whole.
   */
  requestOnly(
    kind: OpencodeRequestOnlyKind, input: OpencodeSessionContext,
  ): Promise<void>;
  /**
   * One host event firing. Unknown event types are ignored, not guessed at.
   *
   * `options.idleAskOnEvent` overrides the mount-wide `idleAskOnEvent` flag for
   * one `session.idle` event. The shared mount uses it so the idle-origin ask
   * runs on the event path only for an activation whose awaited idle hook is not
   * registered yet (ISSUE-411), even when another activation already flipped the
   * mount-wide flag.
   */
  event(
    event: OpencodeHostEvent,
    options?: { readonly idleAskOnEvent?: boolean },
  ): Promise<void>;
  /**
   * One `tool.hook("execute.after")` firing. Observation only: the product never
   * caps or rewrites a result body (ADR-0048), so the result object is read and
   * left untouched for the host's own truncation to handle as it ships.
   */
  afterTool(input: OpencodeAfterToolInput): Promise<void>;
  /**
   * One manual `/cremate`: the same table pass, on demand and not gated by the
   * depth latch. Returns the named result: `fired` only when a readable fire
   * was journalled, `reason` for every refusal, and the table's row count. The
   * same-revision guard still applies, and the pass re-arms the latch like any
   * completed pass (ADR-0050 decision 3).
   */
  cremate(sessionId: string): Promise<OpencodeCremateResult>;
  /** ADR-0122: the popover's `T2 cremate now` item; orders the next fold. */
  cremateT2(sessionId: string): Promise<OpencodeCremateResult>;
  /**
   * ISSUE-1192 / ADR-0110: one session's tier policy, read and written by the
   * pill. `policySet` validates, stores, applies to the live trigger, and
   * answers the effective values; a refusal carries its reason.
   */
  policyGet(sessionId: string): OpencodePolicyView;
  policySet(sessionId: string, draft: unknown): OpencodePolicyView;
  /**
   * ADR-0115: the all-sessions defaults. `policySetDefaults` writes a draft of
   * the fields it names, or this session's effective values with
   * `{ fromSession: true }`, then re-applies every live session on the mount.
   */
  policySetDefaults(sessionId: string, draft: unknown): OpencodePolicyView;
  /**
   * ADR-0073: bind the host RPC registration's event channel, the value
   * `rpc.register` returns. `null` unbinds it. A mount a test drives directly
   * (or a host without the RPC seam) simply never sets one, so every emission
   * is optional and never throws.
   */
  setRpcEmitter(emit: OpencodeRpcEvents['emit'] | null): void;
  /**
   * One awaited `session.hook('experimental.idle')` firing (ADR-0062 D2,
   * ISSUE-373): the idle-origin ask, inside the seam the host's single drain
   * awaits, so a new prompt queues behind it instead of being backgrounded.
   * Observe/turn-fact stays on `event('session.idle')`; a re-entrant firing
   * while an ask is in flight is skipped whole (the ISSUE-353 guard family).
   */
  idle(sessionId: string): Promise<void>;
  /**
   * True while the idle-origin ask runs on the `session.idle` event path (the
   * fallback for a host without the awaited hook). `createOpencodePlugin` sets
   * it false once the `experimental.idle` hook registers, so the event path
   * keeps only observe/turn-fact and one turn never asks twice.
   */
  idleAskOnEvent: boolean;
  /**
   * True once `close()` has started (ISSUE-420). Every host callback checks it
   * and does nothing, so a callback the host kept registered after cleanup has
   * no effect: no `excludeTools` stripping, no transform, no state mutation.
   */
  readonly disposed: boolean;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The file-backed journal sink. One record per line, appended, with the parent
 * directory created on the first write. A failure is swallowed: the journal is
 * evidence, and evidence must never change what the mount does.
 */
export function createFileJournalSink(path: string): OpencodeJournalSink {
  let ready = false;
  return (record) => {
    try {
      if (!ready) {
        mkdirSync(dirname(path), { recursive: true });
        ready = true;
      }
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch { /* a journal sink must never change an outcome */ }
  };
}

/**
 * The directory one live mount records itself in, under its durable root
 * (ISSUE-563, which supersedes the single-owner claim file of ISSUE-497).
 */
export const OPENCODE_MOUNT_DIRECTORY = 'mounts';

/** What one mount's record says: the process that holds it and a token of its own. */
export interface MountRootHolder {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

/** One joined mount: the record to release and the token that proves this mount wrote it. */
export interface MountRootLock {
  readonly path: string;
  readonly token: string;
}

/** Whether an error carries one filesystem code. */
function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null
    && (error as { readonly code?: unknown }).code === code;
}

/** Whether a pid names a live process; an unreadable one (EPERM) counts as live. */
function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return hasErrorCode(error, 'EPERM'); }
}

/** The record one file holds, or null when it is absent, partial or unreadable. */
function readMountRootHolder(path: string): MountRootHolder | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return null; }
  if (!isRecord(raw)) return null;
  const pid = raw['pid'];
  const atMs = raw['atMs'];
  const token = raw['token'];
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || typeof token !== 'string') return null;
  return { pid, atMs, token };
}

/**
 * Join the live mounts on one durable root (ISSUE-563; owner ruling 2026-11-24:
 * a second terminal must be allowed, never refused). A mount cannot be shared
 * as an in-process object across processes, but its durable state is shared:
 * every mount opens the same session ledger, whose own `BEGIN IMMEDIATE` write
 * lock serializes the rows, and a `mount-state` write takes that same lock
 * (`mount-state.ts`). So joining records this mount under its own unique name in
 * the root's directory — a create that can never collide, never waits and never
 * refuses — and no mount opens a second ledger.
 *
 * The record is published by rename onto its final name, so it is either absent
 * or complete. Nothing holds it for the mount's lifetime: a crashed mount's
 * record is evidence only, and the next join sweeps it.
 *
 * Nothing is admitted on a record, so a record that cannot be made or written —
 * a stray `mounts` file, an ACL on that folder, a full disk — is reported to
 * `onError` and answered `null`: the terminal still mounts, with no record to
 * release (ISSUE-563).
 */
export function joinMountRoot(
  root: string, onError?: (message: string) => void,
): MountRootLock | null {
  const failed = (path: string, error: unknown): null => {
    onError?.(mountRecordProblem(path, error));
    return null;
  };
  const dir = join(root, OPENCODE_MOUNT_DIRECTORY);
  try { mkdirSync(dir, { recursive: true }); }
  catch (error) { return failed(dir, error); }
  sweepCrashedMountRecords(dir);
  const token = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  const path = join(dir, `${token}.json`);
  const temp = `${path}.partial`;
  try {
    writeFileSync(temp,
      JSON.stringify({ pid: process.pid, atMs: Date.now(), token }), 'utf8');
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* the temp may never exist */ }
    return failed(path, error);
  }
  return { path, token };
}

/** One root's mount records, as plain data; an unreadable folder reads as none. */
export function readMountRootHolders(root: string): MountRootHolder[] {
  const dir = join(root, OPENCODE_MOUNT_DIRECTORY);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const holders: MountRootHolder[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const holder = readMountRootHolder(join(dir, name));
    if (holder !== null) holders.push(holder);
  }
  return holders;
}

/**
 * Remove the records a crashed mount left (ISSUE-563). A record naming a dead
 * process, or one this build cannot read, is not a holder: nothing waits on a
 * record, so this is tidiness and it never fails a join. A live mount's record
 * is written by rename onto its final name, never edited in place, so a record
 * at that name is always complete. A live pid keeps its record at any age
 * (ISSUE-1085: the 60-second age sweep was an invented cap and is deleted).
 */
function sweepCrashedMountRecords(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const holder = readMountRootHolder(path);
    if (holder !== null && processAlive(holder.pid)) continue;
    try { unlinkSync(path); } catch { /* a later join sweeps what this could not remove */ }
  }
}

/** The named reason a mount record could not be made (ISSUE-563). */
function mountRecordProblem(path: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `cremator: cannot record the mount at ${path}: ${reason}`;
}

/**
 * Remove this mount's record, and only its own: the token must match, so a
 * joining mount's record is never deleted (ISSUE-320's rule). A failure to
 * release is not a mount failure — the next join sweeps a dead record.
 */
export function releaseMountRoot(lock: MountRootLock): void {
  const holder = readMountRootHolder(lock.path);
  if (holder === null || holder.token !== lock.token) return;
  try { unlinkSync(lock.path); } catch { /* already gone */ }
}

/**
 * The process-level registry (ISSUE-424, ISSUE-563). A mount's ledger paths
 * depend on the resolved root and the session id only — never on the journal,
 * exclusion, grammar or dedupe options — so two mounts on one root would open
 * the same ledger. A second mount therefore JOINS the live mount instead of
 * building another: it gets the same object, the same session map and the same
 * ledger, and the mount closes when its last holder releases it. A `':memory:'`
 * mount has no durable identity and is not tracked, so tests may build as many
 * as they need.
 */
interface ActiveMount {
  readonly mount: OpencodeMount;
  /** The options the live mount was built with; a later join compares against them. */
  readonly policy: SharedMountPolicy;
  /** Live handles on this mount; the mount closes when the last one releases. */
  shares: number;
}

const activeMounts = new Map<string, ActiveMount>();

/**
 * The identity "same durable root" means for the registry (ADR-0066, ISSUE-444):
 * the resolved storage root the mount would derive every session ledger under.
 * No configuration option that leaves the ledger path alone (`journalFile`,
 * `excludeTools`, `askGrammar`, `dedupeClasses`, the token numbers) splits the
 * key. `null` for a memory mount, which is never registered.
 */
function mountRegistryKey(selection: StorageSelection): string | null {
  return selection.kind === 'durable' ? normalizeMountRoot(selection.root) : null;
}

/**
 * The one directory a durable root names (ISSUE-464, ISSUE-481). The ledger
 * path is built with `join`, which collapses a trailing separator, `.` and
 * `..`; the registry key must describe the same directory the OS will open.
 * `resolve` handles those lexical forms, `realpathSync.native` resolves the
 * longest existing ancestor (a junction or symlink, an extended-length
 * spelling, and a case-insensitive volume's own case), and Windows' trailing
 * dot and space trimming is applied per component. A tail the filesystem does
 * not hold yet is appended as typed. On Windows the volume is asked whether it
 * folds case and the whole key is folded when it does, so the key cannot change
 * the moment the first mount creates the root.
 */
function normalizeMountRoot(root: string): string {
  const lexical = resolve(stripWindowsExtendedPrefix(root));
  const trimmed = process.platform === 'win32' ? trimWindowsComponents(lexical) : lexical;
  return canonicalDirectory(trimmed);
}

/**
 * Strip the Windows extended-length prefix (ISSUE-481): `\\?\C:\store` and
 * `\\?\UNC\server\share` name the same directory as their plain spellings, so
 * two mounts must not hold two keys for them.
 */
function stripWindowsExtendedPrefix(root: string): string {
  if (process.platform !== 'win32') return root;
  if (root.startsWith('\\\\?\\UNC\\')) return `\\\\${root.slice('\\\\?\\UNC\\'.length)}`;
  if (root.startsWith('\\\\?\\')) return root.slice('\\\\?\\'.length);
  return root;
}

/**
 * Windows ignores trailing dots and spaces on every component (ISSUE-481), so
 * `C:\store.` and `C:\store ` open the same directory as `C:\store`. The
 * lexical `resolve` keeps those characters; this trims them per component,
 * never inside the volume root.
 */
function trimWindowsComponents(resolvedPath: string): string {
  const parsed = parse(resolvedPath);
  const rest = resolvedPath.slice(parsed.root.length);
  if (rest.length === 0) return resolvedPath;
  const parts = rest.split(/[\\/]+/u)
    .map(part => part.replace(/[. ]+$/u, ''))
    .filter(part => part.length > 0);
  return parts.length === 0 ? parsed.root : join(parsed.root, ...parts);
}

/**
 * Resolve the real directory behind a lexical path (ISSUE-481), asking the
 * filesystem for the longest existing ancestor: a junction or symlink and its
 * target then yield one key, and the case is the directory's own, not the
 * platform's guess. A not-yet-existing tail is appended as typed. The volume
 * itself is asked whether it folds case, and the whole key is folded when it
 * does: folding must not depend on whether the root exists yet, or the key of
 * one root would change the moment the first mount created it.
 */
function canonicalDirectory(lexical: string): string {
  const missing: string[] = [];
  let current = lexical;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      const canonical = missing.length === 0 ? real : join(real, ...missing);
      return volumeFoldsCase(real) ? canonical.toLowerCase() : canonical;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        // No ancestor exists (an absent drive, for example): the lexical form
        // stays the fallback, folded on Windows like any unresolved path.
        return process.platform === 'win32' ? lexical.toLowerCase() : lexical;
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Whether the volume holding an existing directory folds case (ISSUE-481).
 * Case is observed, not guessed from `process.platform`: the nearest ancestor
 * name that has a letter is asked for in the opposite case, and an answer whose
 * file identity (volume serial and file index) equals the original's means the
 * volume folds. Identity is used instead of comparing `realpathSync` strings:
 * on macOS `realpath` echoes the caller's case, so a case-insensitive APFS
 * volume resolved through a flipped spelling compared unequal to the real path
 * and was misreported as case-sensitive.
 */
function volumeFoldsCase(real: string): boolean {
  let current = real;
  for (;;) {
    const parent = dirname(current);
    const name = basename(current);
    const flipped = name.replace(/[a-z]/giu, letter => (letter === letter.toUpperCase()
      ? letter.toLowerCase() : letter.toUpperCase()));
    if (parent !== current && flipped !== name) {
      try { return sameFileIdentity(current, join(parent, flipped)); }
      catch { return false; }
    }
    // A drive or volume root with no letter-bearing component cannot be probed
    // by spelling; keep Windows' folding default and treat posix roots as exact.
    if (parent === current) return process.platform === 'win32';
    current = parent;
  }
}

/**
 * Whether two spellings name one file or directory (ISSUE-481). The volume
 * serial (`dev`) and file index (`ino`) are the identity the operating system
 * itself uses, so a case-flipped spelling that resolves to the same entry on a
 * case-insensitive volume compares equal. A missing flipped path throws and a
 * distinct entry reports different identity, both meaning the volume does not
 * fold. An unavailable index (`ino` 0 on some exotic volumes) is not treated as
 * a match, so the guard fails toward keeping distinct roots distinct.
 */
function sameFileIdentity(left: string, right: string): boolean {
  const a = statSync(left, { bigint: true });
  const b = statSync(right, { bigint: true });
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

/**
 * The one ask grammar a host config may name, or null when the option is absent
 * or empty. Any other value is refused by name: a typo must never silently turn
 * the bench ask off, and a grammar this build does not measure must never mount.
 */
function askGrammarOf(value: unknown): OpencodeAskGrammar | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === OPENCODE_ASK_GRAMMAR) return value;
  throw new TypeError(`cremator: crematorAskGrammar is ${JSON.stringify(value)}; `
    + `the only grammar this build measures is "${OPENCODE_ASK_GRAMMAR}"`);
}

/**
 * The ask scope a host config may name, or null when the option is absent or
 * empty. Any other value is refused by name, like `askGrammarOf`: a typo must
 * never silently widen the table the model is asked about (ISSUE-718).
 */
function askScopeOf(value: unknown): OpencodeAskScope | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'results' || value === 'expanded') return value;
  throw new TypeError(`cremator: crematorAskScope is ${JSON.stringify(value)}; `
    + 'the only scopes this build mounts are "results" and "expanded"');
}

/**
 * The ask deadline a host config may name, or undefined when the option is
 * absent. A present value that is not a JS number is refused by name, like
 * `askGrammarOf` and `dedupeClassesOf`: `"crematorAskTimeoutMs": "60000"` in a
 * JSON config must never silently fall back to the 300 s default (ISSUE-446).
 * A number is returned as-is; the mount's own range checks decide whether it
 * is usable (ISSUE-425).
 */
function askTimeoutMsOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') {
    throw new TypeError(`cremator: crematorAskTimeoutMs is ${JSON.stringify(value)}; `
      + 'askTimeoutMs must be a number of milliseconds');
  }
  return value;
}

/** Read the config tuple's options: storage root, the ask and its scope, the exclusion, the journal. */
export function mountOptionsFromHost(options: unknown): OpencodeMountOptions {
  if (!isRecord(options)) return {};
  const root = options['crematorStorageRoot'];
  const journalFile = options['crematorJournalFile'];
  const excluded = options['excludeTools'];
  const asked = askGrammarOf(options['crematorAskGrammar']);
  const askScope = askScopeOf(options['crematorAskScope']);
  const contextWindowTokens = options['crematorContextWindowTokens'];
  const pruneThresholdTokens = options['crematorPruneThresholdTokens'];
  const dedupeClasses = dedupeClassesOf(options['crematorDedupeClasses']);
  const askTimeoutMs = askTimeoutMsOf(options['crematorAskTimeoutMs']);
  /**
   * ADR-0095: the ladder's host key is validated here too, so a malformed
   * object is refused by name at the config boundary like every other option.
   * The resolved config (or `false` for an explicit OFF) is what the mount
   * reads; absent leaves the key out and the ladder off.
   */
  const tieredRaw = options['crematorTieredCompaction'];
  const tieredCompaction = tieredRaw === undefined ? undefined
    : resolveOpencodeTieredCompaction(tieredRaw) ?? false;
  /**
   * ISSUE-1375 / ADR-0140: the model record is checked at the same config
   * boundary, so a wrong name, type or band is refused at the mount rather
   * than read as a value nobody chose.
   */
  const modelSettings = resolveOpencodeModelSettings(options['crematorModelSettings']);
  const names = Array.isArray(excluded)
    ? excluded.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : undefined;
  return {
    ...(typeof root === 'string' && root.length > 0
      ? { storage: { crematorStorageRoot: root } } : {}),
    ...(typeof journalFile === 'string' && journalFile.length > 0 ? { journalFile } : {}),
    ...(names === undefined ? {} : { excludeTools: names }),
    ...(asked === null ? {} : { askGrammar: asked }),
    ...(askScope === null ? {} : { askScope }),
    ...(contextWindowTokens === undefined || contextWindowTokens === null
      ? {} : { contextWindowTokens: contextWindowTokens as number }),
    ...(pruneThresholdTokens === undefined || pruneThresholdTokens === null
      ? {} : { pruneThresholdTokens: pruneThresholdTokens as number }),
    ...(dedupeClasses === null ? {} : { dedupeClasses }),
    ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
    ...(tieredCompaction === undefined ? {} : { tieredCompaction }),
    ...(modelSettings === null ? {} : { modelSettings }),
  };
}

/**
 * The dedupe switches a host config may name. Only the two classes this build
 * can plan are accepted (`supersededByReread`, `callEcho`, ADR-0037); a value
 * that is not an object or a field that is not a boolean is refused by name, so
 * a typo cannot silently leave a class off (or on).
 *
 * ISSUE-622: the class NAME is refused by name too. Core's planner reads only
 * those two switches (`packages/core/src/prune/dedupe/index.ts:64-71`) and core's
 * own `validateConfig` refuses every other declared class by name
 * (`packages/core/src/config.ts:362-366`), a check this adapter never runs. A
 * forwarded `launchReceipt` or `harnessCopy` would mount reading "on" and plan
 * nothing.
 */
function dedupeClassesOf(value: unknown): DedupeClasses | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new TypeError('cremator: crematorDedupeClasses must be an object of boolean switches');
  }
  for (const key of Object.keys(value)) {
    if (key === 'supersededByReread' || key === 'callEcho') continue;
    throw new TypeError(`cremator: crematorDedupeClasses.${key} is not a class this build `
      + 'can plan; only supersededByReread and callEcho are shipped (ADR-0037)');
  }
  const classes: { supersededByReread?: boolean; callEcho?: boolean } = {};
  for (const key of ['supersededByReread', 'callEcho'] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'boolean') {
      throw new TypeError(`cremator: crematorDedupeClasses.${key} must be a boolean`);
    }
    classes[key] = raw;
  }
  return classes;
}

/**
 * The provider/model a context hook named, or null when it named none this
 * build can read (ISSUE-432). 2.4.0's `Model.Ref` is `{id, providerID,
 * variant?}`; any other shape leaves the provenance unset rather than being
 * guessed at, so the mount never stamps a model it did not read.
 */
function modelProvenanceOf(value: unknown): OpencodeModelRef | null {
  if (!isRecord(value)) return null;
  const stringOf = (field: string): string | null => {
    const raw = value[field];
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  };
  const provider = stringOf('providerID');
  const model = stringOf('id');
  if (provider === null && model === null) return null;
  return { provider, model, variant: stringOf('variant') };
}

/** True when two stamps name the same provider, model and variant. */
function sameModelRef(left: OpencodeModelRef, right: OpencodeModelRef): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.variant === right.variant;
}

/**
 * The model key the record ask's trigger compares (ADR-0089 decision 1: a
 * record is asked for when the session's model changes): the observed stamp as
 * one string, or `null` when the hook named none. The host skips a record's
 * window on another model, so a switch needs a new record.
 */
function modelKeyOf(ref: OpencodeModelRef | null): string | null {
  if (ref === null || (ref.provider === null && ref.model === null)) return null;
  return `${ref.provider ?? ''}|${ref.model ?? ''}|${ref.variant ?? ''}`;
}

/**
 * ISSUE-1441: the scale a durable baseline was measured under. The window is
 * required; the model is the key observed at that time, or null when the hook
 * named none (a missing model cannot make a window change look smaller).
 */
export interface OpencodeBaselineWindowStamp {
  readonly windowTokens: number;
  readonly model: string | null;
}

/** The stamp a restored record carries, or null when it carries no usable window. */
function baselineWindowStampOf(tiers: DurableTierState): OpencodeBaselineWindowStamp | null {
  return tiers.windowTokens === undefined
    ? null
    : { windowTokens: tiers.windowTokens, model: tiers.windowModel ?? null };
}

/**
 * ISSUE-1441: whether the scale in force now differs from the stamp's. A moved
 * window always counts; a model mismatch counts only when the stamp named one,
 * so an old record with no model is judged on its window alone.
 */
function baselineWindowMoved(
  stamp: OpencodeBaselineWindowStamp, windowTokens: number, model: string | null,
): boolean {
  if (stamp.windowTokens !== windowTokens) return true;
  return stamp.model !== null && stamp.model !== model;
}

/**
 * ISSUE-1441: the durable tier block as this mount should write it. Before the
 * restored stamp is spent it keeps the scale the restored baseline belongs to;
 * after that it names the live window and observed model. The pair is omitted
 * when no window is known, so an old record keeps its shape instead of gaining
 * an invented scale.
 */
function durableTierStateOf(entry: OpencodeSessionEntry): DurableTierState {
  const stamp = entry.restoredBaselineStamp
    ?? (entry.windowTokens === null
      ? null
      : { windowTokens: entry.windowTokens, model: modelKeyOf(entry.observedModel) });
  const next: { -readonly [K in keyof DurableTierState]: DurableTierState[K] } = { ...entry.tiers };
  delete next.windowTokens;
  delete next.windowModel;
  if (stamp === null) return next;
  next.windowTokens = stamp.windowTokens;
  if (stamp.model !== null) next.windowModel = stamp.model;
  return next;
}

/**
 * One record id per ask (ADR-0089 decision 1: "a new id"). The host refuses an
 * id already used and returns the same id while it is pending, so the id must
 * be unique for the session's life: a per-process counter plus one random UUID
 * keeps a restart from colliding with an id an earlier process asked with.
 */
let windowRecordSeq = 0;
function mintRecordId(): string {
  return `msg_racoons_window_${String(++windowRecordSeq)}_${randomUUID()}`;
}

/**
 * The disposed answer a tool gives after cleanup (ISSUE-420): a plain tool
 * result, so a stale recall never throws outward and never touches state.
 */
const disposedToolResult = Object.freeze({
  content: 'cremator: this mount has been disposed; no ledger is open',
});

/**
 * Build the mount runtime. Separated from the plugin factory so a test can drive
 * the context hook, the idle event and the tool observer directly, with the real
 * engine and the real ledger, and read the journal as plain objects.
 */
export function createOpencodeMount(options: OpencodeMountOptions = {}): OpencodeMount {
  /**
   * ADR-0095 (design §2, §3): the ladder is resolved ONCE, here, before any
   * seam is selected. Its auto-defaults apply only where the caller named
   * nothing: an explicit grammar, scope or bar always wins. OFF keeps every
   * existing mount byte for byte.
   */
  const tiered = resolveOpencodeTieredCompaction(options.tieredCompaction);
  /**
   * ADR-0106 decision 6: the OpenCode cap is config only. The host's own
   * `compaction.buffer` is read once per mount in the host's precedence
   * (`OPENCODE_CONFIG`, the project config at the activation's location, then
   * the global config); the point and the cap are recomputed against every
   * window this mount later resolves, so no stale cap survives a model switch.
   * No CREMATOR adapter option names this, and an absent or unusable buffer
   * keeps the 66.66% default. `compaction.auto === false` does not turn the cap
   * off: the host will not compact on its own, and the ladder still needs a
   * reachable line (the `host-point.ts` comment names the rule).
   */
  const hostCompaction = resolveHostCompactionConfig({
    directory: options.workspaceRoot ?? null,
    env: process.env,
  });
  /**
   * The cap in tokens for one window: the earlier of the resolved host point
   * and the 66.66% default, clamped to `(0, W]`. A null window (unresolved
   * catalog) has no cap; a resolved window always does.
   */
  const hostPointForWindow = (windowTokens: number | null): number | null =>
    windowTokens === null ? null
      : capTokensFromHostPoint(windowTokens,
        hostPointTokensOf(windowTokens, hostCompaction.buffer));
  /**
   * ISSUE-1436: the latch's host point is the host's own compaction point — the
   * `compaction.buffer` line — never the CREMATOR cap above. A cap is a line we
   * keep; the skip line may only yield to the point the host itself will reach.
   */
  const hostPointOfWindow = (windowTokens: number | null): number | null =>
    windowTokens === null ? null
      : hostPointTokensOf(windowTokens, hostCompaction.buffer);
  /**
   * Validate the grammar here too, not only through `mountOptionsFromHost`: a
   * programmatic caller (a test, a rig, a JS host) can pass any string, and an
   * unknown grammar must never mount and then silently table nothing.
   */
  const explicitGrammar = askGrammarOf(options.askGrammar);
  const checkedGrammar = explicitGrammar === null && tiered !== null
    ? OPENCODE_ASK_GRAMMAR : explicitGrammar;
  const askGrammar = checkedGrammar === null ? undefined : checkedGrammar;
  // The same refusal for a programmatic caller that bypasses
  // `mountOptionsFromHost`: an unknown scope must never mount reading "results"
  // while the caller meant the expanded pass (ISSUE-718). A tiered mount
  // defaults to the expanded table, because the ladder reads the scope kinds.
  const askScope = askScopeOf(options.askScope)
    ?? (tiered === null ? undefined : 'expanded');
  if (askGrammar !== undefined && typeof options.askGenerate !== 'function') {
    // Loud at construction: an ask this mount cannot send is a bug, not a
    // silently recorded absence.
    throw new TypeError('cremator: askGrammar needs the host session.generate seam; '
      + 'no askGenerate was supplied');
  }
  /**
   * The record ask's seam (ADR-0089 decision 1). Absent is a named lane, not a
   * bug: the pending units stay for the request-only fallback (design §6
   * case 1), so nothing is thrown here. The tiered ladder turns the record lane
   * off whole (design §3): `applyWindowFallbackOnRequest` then reads
   * `laneCase = 'no-seam'`, so T1 argument and reasoning units are genuinely
   * request-only on every request.
   */
  const sessionCompact = tiered !== null || typeof options.sessionCompact !== 'function'
    ? undefined : options.sessionCompact;
  // The record claim's row-read seam (ADR-0089 decision 3). Absent leaves the
  // asked flag the only claim; a firing without it claims nothing.
  const sessionContext = typeof options.sessionContext === 'function'
    ? options.sessionContext : undefined;
  // The fork lane's parent-id seam (ISSUE-735). Absent, no session is a fork:
  // every open is parentless and every recall reads one ledger.
  const sessionGet = typeof options.sessionGet === 'function'
    ? options.sessionGet : undefined;
  // The product's depth trigger (ADR-0050). Both numbers are optional; with
  // neither, the bench-only ask keeps its per-revision cadence. A bar without a
  // window still mounts (ADR-0078 / ISSUE-617): core says the bar arms the latch
  // on its own (`packages/core/src/prune/window-trigger.ts`, `enabled` and
  // `threshold`), and only the two stop lines (70% of the window, and a post-pass
  // reading over 55%) read the window (`skipThresholdOf`, `postPassStopThresholdOf`).
  // The condition is
  // journalled by name below, and automatic passes stay off while no window
  // resolves; nothing guesses one.
  const contextWindowTokens = resolveContextWindowTokens(options.contextWindowTokens ?? null);
  const pruneThresholdTokens = resolvePruneThresholdTokens(
    options.pruneThresholdTokens
      ?? (tiered === null ? null : tiered.pruneThresholdTokens));
  /**
   * A depth trigger with no ask lane schedules nothing: this adapter's only
   * table is the ask. That is a named inert state, not a mount-integrity
   * failure (ISSUE-618): the at-rest L1 lane and `/cremate` still work and
   * apply, so refusing the mount here would remove them for an unused setting.
   * The line is written below, once, beside the mount-scoped window line.
   */
  const triggerInert = askGrammar === undefined
    && (contextWindowTokens !== null || pruneThresholdTokens !== null);
  /**
   * Refuse a wrong-typed value here too, not only through
   * `mountOptionsFromHost`: a JSON config arrives as `unknown` and a
   * programmatic JS caller can pass anything, and a silently ignored deadline
   * is the defect ISSUE-446 removes. The range checks below still apply to a
   * number.
   */
  const askTimeoutMs = askTimeoutMsOf(options.askTimeoutMs) ?? OPENCODE_ASK_TIMEOUT_MS;
  if (!Number.isFinite(askTimeoutMs) || askTimeoutMs < 0) {
    throw new Error('cremator: askTimeoutMs must be a non-negative millisecond count');
  }
  if (askTimeoutMs > MAX_PLATFORM_TIMER_MS) {
    // A larger delay is clamped to 1 ms by the platform timer, which would make
    // a long deadline fire immediately and terminate the lane (ISSUE-425).
    throw new Error('cremator: askTimeoutMs must not exceed the platform timer range '
      + `(${String(MAX_PLATFORM_TIMER_MS)} ms); a larger delay would fire at 1 ms`);
  }
  /**
   * ISSUE-622: `mountOptionsFromHost` refuses an unknown dedupe class by name for
   * a JSON host config; this is the same refusal for a programmatic caller, which
   * bypasses it. A class this build cannot plan must not mount reading "on" while
   * the planner ignores it (core refuses those names in `validateConfig`, a check
   * this adapter never runs). The returned object carries only the two supported
   * switches.
   */
  const dedupeClasses = dedupeClassesOf(options.dedupeClasses);
  const clock: Clock = { nowMs: options.nowMs ?? (() => Date.now()) };
  // ISSUE-1428 / ADR-0144: a supplied sink stands; otherwise a durable mount
  // writes each record under the session it names (or the mount journal for a
  // record that names none). `crematorJournalFile` is the old archive: a durable
  // mount never writes it. A memory mount has no session folder, so it keeps the
  // file sink the tests name.
  //
  // Resolved once, at mount: an unusable root is a refusal now, not at a user's
  // first request. A relative root and a durable pair are typed refusals (C3).
  const selection = resolveStorage(options.storage);
  const emit: OpencodeJournalSink = options.journal
    ?? (selection.kind === 'durable'
      ? createSessionJournalSink(selection.root)
      : (options.journalFile === undefined ? () => {} : createFileJournalSink(options.journalFile)));
  const journal = (kind: OpencodeJournalKind, fields: Record<string, unknown>): void => {
    try {
      // The record kind always wins: a line may carry its own `kind` field
      // (the banking's withheld line names the unit's kind), and a field must
      // never rename the record the reader keys on.
      emit(Object.freeze({ ...fields, kind, atMs: clock.nowMs() }));
    } catch { /* a journal sink must never change an outcome */ }
  };
  /**
   * ADR-0078 (ISSUE-617): a configured bar with no window source is a sizing
   * condition, never a mount-integrity failure. The line names it once and the
   * mount keeps serving every job that needs no window — at-rest L1, `/cremate`,
   * forget/recall and the ask lane all still register. Automatic passes stay off
   * by name (`observeDepth` returns false while no window is configured), and
   * nothing guesses a window: the host's `resolveModelWindow` seam is keyed by a
   * provider/model this mount does not know at construction, so no value can be
   * read from it here; the manual pass keeps answering `no-window`.
   */
  if (pruneThresholdTokens !== null && contextWindowTokens === null
    && !(tiered !== null && options.resolveModelWindow !== undefined)) {
    // ADR-0095: a tiered mount resolves its window once from the host catalog
    // at the first context hook, so the mount-time warning would be misleading
    // when that seam is bound; the ladder journals the resolution instead.
    journal('window-unresolved', {
      scope: 'mount', provider: null, model: null,
      reason: options.resolveModelWindow === undefined
        ? 'no-model-info-seam' : 'no-configured-window',
      hostSeam: options.resolveModelWindow === undefined ? 'absent' : 'model-catalog',
      pruneThresholdTokens,
      message: 'pruneThresholdTokens has no context window: automatic prune passes stay '
        + 'off until one is configured, and the manual pass reports no-window',
    });
  }
  /**
   * ISSUE-618: a bar or window with no ask lane is inert, not unsafe. The line
   * names the setting once and the mount keeps the lanes that apply work with
   * no ask: the at-rest L1 pass and `/cremate`.
   */
  if (triggerInert) {
    journal('trigger-inert', {
      scope: 'mount', reason: 'no-ask-grammar',
      contextWindowTokens, pruneThresholdTokens,
      message: 'crematorContextWindowTokens/crematorPruneThresholdTokens configure the ask '
        + 'lane; with no crematorAskGrammar nothing can fire, so the trigger is inert',
    });
  }
  /**
   * ISSUE-563 (owner ruling 2026-11-24): a second mount of one durable root
   * JOINS the live mount. Two terminals on one project must both work, so this
   * never refuses: the caller gets the live mount, whose session map and ledger
   * handles are the ones already open, and every option it passed is ignored
   * the way a later plugin activation's are (`mount-shared` names it). A memory
   * mount has no durable identity and is not tracked. `createOpencodePlugin`
   * reaches this guard only for its first activation of a root: later per-
   * location activations join that mount through `sharedAcquire`.
   */
  const registryKey = mountRegistryKey(selection);
  if (registryKey !== null) {
    const live = activeMounts.get(registryKey);
    if (live !== undefined) {
      live.shares += 1;
      // ISSUE-563: the live mount's options win, and the line names every
      // option this mount passed that did not follow, exactly as a later
      // plugin activation's `mount-shared` line does.
      const mismatch = sharedPolicyMismatch(live.policy, sharedMountPolicyOf(options));
      journal('mount-shared', {
        status: 'reused', scope: 'process',
        storageRoot: selection.kind === 'durable' ? selection.root : registryKey,
        mounts: live.shares,
        ...(mismatch.length === 0 ? {} : { policy: 'first-wins', optionsMismatch: mismatch }),
      });
      return live.mount;
    }
  }
  /**
   * ISSUE-497 / ISSUE-563: the registry above is process-local, so another
   * process on one durable root records itself in the root's `mounts/` folder
   * and this mount joins it there. Nothing is refused and nothing waits: the
   * shared ledger's own write lock, and `mount-state`'s use of it, are what keep
   * two mounts of one root from corrupting state. An unwritable record is
   * journalled and the mount goes on without one — no mount is admitted on a
   * record, so the terminal still works.
   */
  const mountLock = registryKey === null ? null : joinMountRoot(registryKey, message => {
    journal('mount-record-error', {
      storageRoot: selection.kind === 'durable' ? selection.root : registryKey,
      message,
    });
  });
  // This mount is live whether or not its record landed, so it counts.
  const liveMounts = registryKey === null ? 1
    : Math.max(1, readMountRootHolders(registryKey).length);
  const sessions = new Map<string, OpencodeSessionEntry>();
  /**
   * ADR-0111: sessions whose current host compaction the `started` event named
   * `manual`. The compaction hook carries no reason; this set keeps the answer
   * even when the manual compaction arrives before the session's first mount
   * entry. `ended`/`failed` clear it.
   */
  const manualCompactions = new Set<string>();
  /**
   * First opens still in flight per session id (ISSUE-521 item 5, the dsh
   * `openingSessions` map). A concurrent first-use caller awaits the same
   * promise instead of building a second engine/port/ledger.
   */
  const openingSessions = new Map<string, Promise<OpencodeSessionEntry | null>>();
  /**
   * Set once `close()` starts (ISSUE-393). The per-session release awaits
   * ledger closes, and a host hook delivered during those awaits must neither
   * transform a still-mapped entry whose ledger close is next in the loop
   * (the ISSUE-356 closed-ledger write class) nor re-open a released session's
   * handle the consumed key snapshot never revisits. `sessionFor` refuses new
   * work from here on — every transform and recall routes through it;
   * work already in flight still settles through the ISSUE-356 drain first.
   * Idempotent: a second close finds the flag set and the map empty.
   */
  let closing = false;
  /**
   * True once `close()` has finished its release loop (ISSUE-407). A refused
   * cremate/idle is journalled only while teardown is in progress; after dispose
   * the ISSUE-420 contract (post-dispose calls write no journal line) stands.
   */
  let disposeComplete = false;
  /**
   * ADR-0073: the host RPC channel's emitter, bound by `createOpencodePlugin`
   * after `rpc.register` answers. A host without the RPC seam, and a mount a
   * test drives directly, never set one; every emission is then a no-op.
   */
  let rpcEmit: OpencodeRpcEvents['emit'] | null = null;
  /**
   * The session ids with a manual pass running (ISSUE-927). Set before the
   * command lane's first await, cleared in its `finally`; a second caller for
   * one session is refused `busy` without a lifecycle event.
   */
  const cremateInFlight = new Set<string>();
  /**
   * Publish one pass lifecycle event. Observation only: a throwing or
   * rejecting channel never changes the pass outcome, and the mount never
   * awaits it, so a slow host subscriber cannot delay a pass.
   */
  function emitRpcEvent(
    name: string, data: Readonly<Record<string, unknown>>,
  ): void {
    const emit = rpcEmit;
    if (emit === null) return;
    try {
      void Promise.resolve(emit(name, data)).catch(() => {});
    } catch { /* an event channel must never change a pass outcome */ }
  }
  /**
   * The close signal (ISSUE-425). With the ask deadline off (`0`) the lane
   * waits for the host with no timer of its own, so `close()` needs a named
   * event to stop that wait. The promise resolves once, when close starts. It
   * is an event, not a deadline: no value, no cap (standing rule 7 /
   * ADR-0060). A never-closed mount leaves it pending, which holds nothing.
   */
  let signalClose: () => void = () => {};
  const closed = new Promise<void>((resolve) => { signalClose = resolve; });
  /**
   * In-flight mount work (ISSUE-356): every transform, event, tool call and
   * cremate the host started and has not finished. `close()` drains these
   * before closing the ledgers, so an ask that resolves after dispose never
   * writes a closed ledger and the event loop never operates on closed state.
   * An ask is bounded by the declared ask timeout, or, with the deadline off,
   * by the close signal: teardown stops waiting on it (ISSUE-425). No new cap,
   * bound or timeout is added here.
   */
  const inFlight = new Set<Promise<unknown>>();
  /**
   * The session each tracked promise belongs to (ISSUE-408). An eviction drains
   * only the deleted session's work; `close()` still drains the whole set. A
   * mount-wide event that names no session is tagged `null`.
   */
  const inFlightSession = new Map<Promise<unknown>, string | null>();
  function track<T>(work: Promise<T>, sessionId: string | null = null): Promise<T> {
    inFlight.add(work);
    inFlightSession.set(work, sessionId);
    const settled = (): void => {
      inFlight.delete(work);
      inFlightSession.delete(work);
    };
    void work.then(settled, settled);
    return work;
  }
  /**
   * The ISSUE-356 drain: every tracked transform, event, tool call and cremate
   * settles before a ledger closes, so a post-dispose ask resolution never
   * writes a closed ledger. The loop re-checks because a settling item can hand
   * off to another tracked call; asks carry the declared ask timeout, and a
   * deadline-free ask is released by the close signal (ISSUE-425), so the
   * drain is bounded by the host's own declared deadline or by teardown, never
   * by a new cap.
   * `except` is the caller's own tracked promise — the `session.deleted`
   * eviction runs inside one — so the drain never awaits itself.
   */
  async function drainInFlight(except?: Promise<unknown>): Promise<void> {
    for (;;) {
      const pending = [...inFlight].filter(work => work !== except);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }
  /**
   * The per-session drain (ISSUE-408): settle only the tracked work belonging to
   * one session. `session.deleted` for A must not wait on B's ask, so deleting an
   * unrelated session no longer stalls the event consumer. The loop re-checks
   * because a settling item can hand off to new work for the same session.
   */
  async function drainSessionInFlight(
    sessionId: string, except?: Promise<unknown>,
  ): Promise<void> {
    for (;;) {
      const pending = [...inFlight].filter(work => work !== except
        && inFlightSession.get(work) === sessionId);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }
  /**
   * Sessions this mount has released (ISSUE-407). Eviction used to leave no
   * tombstone, so a late event, tool, idle or cremate naming the released id
   * could open a fresh ledger after eviction, with no owner. A released id is
   * refused by every lane except the host's own context hook (the genuine
   * lifecycle opener, which may reopen it and clears the tombstone).
   */
  const released = new Set<string>();
  /**
   * Release one session's open state — the same path `close()` uses per entry
   * (ISSUE-379): the entry leaves the open map and, when this mount opened the
   * ledger, the ledger closes (a close failure is swallowed, as at dispose).
   * Idempotent: an already-released or never-opened session returns false and
   * nothing is closed twice. Lifecycle eviction only — no cap, no LRU, no
   * timeout (standing rule 7 / ADR-0060).
   */
  async function releaseSession(sessionId: string): Promise<boolean> {
    const entry = sessions.get(sessionId);
    if (entry === undefined) return false;
    sessions.delete(sessionId);
    // ISSUE-407: a released id is a tombstone for the rest of the mount's life.
    released.add(sessionId);
    if (entry.ownedLedger) await entry.ledger.close().catch(() => {});
    return true;
  }
  /** Sessions already journalled `storage-unavailable`; the line is written once. */
  const unavailable = new Set<string>();
  /**
   * Where the idle-origin ask runs (ADR-0062 D2, ISSUE-373). Default is the
   * `session.idle` event path; the plugin flips it false when the awaited
   * `experimental.idle` hook registers, moving the ask into the seam the
   * host's drain waits on.
   */
  let idleAskOnEvent = true;
  /**
   * The mount's own estimate meter. Separate from each session's reconciliation
   * meter so `meter.latest()` is only ever a provider reading, never an estimate
   * that happened to be computed last.
   */
  const estimateMeter = new Meter(new CharHeuristicTokenMeter());
  // The earned declaration: `revertHistory: true` beside the derivation that
  // performs it. The pair is C4-checked both ways, so neither half can ship alone.
  //
  // The bench-only ask changes the honesty of `atRest`: the context hook (with
  // the idle fallback) makes one transient model call per fire, so the
  // declaration says `atRest: false` when it is on. The engine is a separate
  // claim — the at-rest PASS still makes no model call and remains the only
  // applied-removal path — so it receives `atRest: true` and the journal records
  // both values by name.
  const declared: CapabilityFlags = createOpencodeCapabilities({
    wireRevert: true, askEnabled: askGrammar !== undefined,
  });
  const engineCapabilities: CapabilityFlags = declared.atRest
    ? { ...declared } : Object.freeze({ ...declared, atRest: true });

  function refuseStorage(sessionId: string, error: unknown): void {
    if (unavailable.has(sessionId)) return;
    unavailable.add(sessionId);
    const storageError = error instanceof OpencodeStorageError ? error : null;
    journal('storage-unavailable', {
      sessionId,
      code: storageError?.code ?? 'unexpected',
      path: storageError?.path ?? null,
      message: error instanceof Error ? error.message : String(error),
      node: process.version,
    });
  }

  /**
   * Collect the durable receipts whose intents the ledger already records as
   * `applied` (ISSUE-495; the dsh adapter's ISSUE-436 sweep). A receipt exists
   * for the crash window before that row (ISSUE-448), so once the row is durable
   * the copy has no reader. A failed ledger read keeps every receipt (fail-open);
   * a failed mount-state write is named and the receipt is left for the next
   * mount. No count, age or budget is involved.
   */
  async function collectSettledReceipts(
    target: StorageTarget, receipts: readonly ApplyReceipt[], ledger: Ledger, sessionId: string,
  ): Promise<ApplyReceipt[]> {
    const applied = new Set<string>();
    try {
      for await (const row of ledger.events(sessionId)) {
        if (row.event.kind === 'applied') applied.add(row.event.receipt.intentId);
      }
    } catch (error) {
      journal('mount-state-error', { sessionId, fact: 'receipts-collect',
        message: error instanceof Error ? error.message : String(error) });
      return [...receipts];
    }
    if (applied.size === 0) return [...receipts];
    const kept: ApplyReceipt[] = [];
    for (const receipt of receipts) {
      if (!applied.has(receipt.intentId)) {
        kept.push(receipt);
        continue;
      }
      const removed = removeDurableReceipt(target, receipt.intentId);
      if (!removed.ok) {
        journal('mount-state-error', { sessionId, fact: 'receipt',
          intentId: receipt.intentId, message: removed.message ?? 'unknown write failure' });
        kept.push(receipt);
      }
    }
    return kept;
  }

  /**
   * ISSUE-448 / ADR-0064: seed the durable receipts before judging a prepared
   * row. A row the seeded receipts can resolve is left to recovery; a row that
   * still has no provable receipt after seeding is closed exactly once with a
   * named abandoned outcome, at the same boundary as an `applied` row, so it
   * cannot stand every later pass down in `recovery-pending`. Runs when a
   * session opens, so a row a pass writes mid-flight is never mistaken for a
   * crash-window orphan. A read or append failure is named and left fail-open.
   */
  async function settlePreparedIntents(params: {
    readonly ledger: Ledger;
    readonly receipts: readonly ApplyReceipt[];
    readonly sessionId: string;
  }): Promise<void> {
    const { ledger, receipts, sessionId } = params;
    const prepared = new Map<string, number>();
    const finished = new Set<string>();
    try {
      for await (const row of ledger.events(sessionId)) {
        const event = row.event;
        if (event.kind === 'prepared') {
          if (!prepared.has(event.intentId)) prepared.set(event.intentId, event.atMs);
        } else if (event.kind === 'applied') {
          finished.add(event.receipt.intentId);
        } else if (event.kind === 'abandoned') {
          finished.add(event.intentId);
        }
      }
    } catch (error) {
      journal('mount-state-error', { sessionId, fact: 'prepared-read',
        message: error instanceof Error ? error.message : String(error) });
      return;
    }
    const seeded = new Set(receipts.map(receipt => receipt.intentId));
    for (const [intentId, atMs] of prepared) {
      if (finished.has(intentId) || seeded.has(intentId)) continue;
      try {
        await ledger.append({ kind: 'abandoned', sessionId, intentId, atMs,
          eventKey: `adapter-abandoned:${intentId}`,
          reason: 'A prepared intent had no durable receipt after remount seeding; '
            + 'closed once as abandoned' });
        journal('intent-abandoned', { sessionId, intentId, reason: 'no-durable-receipt' });
      } catch (error) {
        journal('mount-state-error', { sessionId, fact: 'abandoned-write', intentId,
          message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * The one open/lookup a lane uses.
   * `allowReopen` is the host's genuine lifecycle opener (ISSUE-407): the
   * `context` hook is the only caller that passes `true`, because the host may
   * present a brand-new request for an id it released; every other lane
   * (event, tool, idle, cremate, recall) leaves it false and is refused when the
   * id is a released tombstone.
   */
  async function sessionFor(
    sessionId: string, allowReopen = false,
  ): Promise<OpencodeSessionEntry | null> {
    // ISSUE-393: once close() starts, no new session work — a still-mapped
    // entry's ledger close may be next, and a released session must not re-open.
    if (closing) return null;
    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      // ISSUE-1453: a parent the host never named (its `session.get` threw at
      // open) is re-asked on every later use, fire-and-forget: the entry answers
      // at once and the next caller reads whatever that ask learned.
      if (existing.parentLookupFailed) void reaskParentOf(existing);
      return existing;
    }
    // ISSUE-407: a released id is not reopened by late event/tool/idle/cremate
    // traffic; only a genuine context hook may revive it.
    if (!allowReopen && released.has(sessionId)) return null;
    /**
     * ISSUE-521 item 5 (the dsh `openingSessions` map): `sessions` is populated
     * only after the ledger open and the engine build complete, so two
     * concurrent first uses of one id would both pass the check above and build
     * two engines/ports/ledgers; the second map set would orphan the first and
     * duplicate the install lines. Each first open publishes its promise here,
     * so a concurrent caller awaits the same entry. A failed open rejects every
     * waiter and leaves nothing to await, so the next call retries.
     */
    const opening = openingSessions.get(sessionId);
    // The map is checked BEFORE any await: an `await openingSessions.get(...)`
    // binds `undefined` in both concurrent callers, so both would build an
    // engine. The get/set pair below is one synchronous step, so exactly one
    // caller publishes and every other one shares its promise.
    if (opening !== undefined) return await opening;
    const first = openSession(sessionId);
    openingSessions.set(sessionId, first);
    try {
      return await first;
    } finally {
      openingSessions.delete(sessionId);
    }
  }

  /** ISSUE-1453: session ids whose parent re-ask is still in flight. */
  const reaskInFlight = new Set<string>();
  /**
   * ISSUE-1453: re-asks the host for a session whose open `session.get` threw,
   * so an unknown parent does not stay unknown. One in-flight ask per session
   * id keeps concurrent events from stacking calls. An answer — a parent or a
   * confirmed no-parent — clears `parentLookupFailed` and journals the
   * recovery; a repeat throw leaves the mark so the next event asks again.
   */
  async function reaskParentOf(entry: OpencodeSessionEntry): Promise<void> {
    if (sessionGet === undefined || closing) return;
    const settings = options.modelSettings ?? null;
    if (!(settings !== null && settings.differentiateModels
      && settings.subagentsInheritParent)) return;
    if (reaskInFlight.has(entry.sessionId)) return;
    reaskInFlight.add(entry.sessionId);
    try {
      const info = await sessionGet({ sessionID: entry.sessionId });
      if (isRecord(info)) {
        const named = info['parentID'];
        if (typeof named === 'string' && named.length > 0
          && named !== entry.sessionId) {
          entry.parentSessionId = named;
        }
      }
      // A released or replaced entry is left alone; only the live one records
      // the answer.
      if (sessions.get(entry.sessionId) === entry) {
        entry.parentLookupFailed = false;
        journal('fork-open', { sessionId: entry.sessionId,
          parentSessionId: entry.parentSessionId, adopted: 0,
          reason: 'session-get-recovered' });
      }
    } catch {
      // Stays unknown: the next event that reaches this session asks again.
    } finally {
      reaskInFlight.delete(entry.sessionId);
    }
  }

  /**
   * The one slow path: this session's engine, port and ledger, built under the
   * `sessionFor` registration that precedes it (ISSUE-521 item 5).
   */
  async function openSession(sessionId: string): Promise<OpencodeSessionEntry | null> {
    let target: StorageTarget;
    try {
      target = sessionStorage(selection, sessionId);
    } catch (error) {
      refuseStorage(sessionId, error);
      return null;
    }
    /**
     * The durable ledger file is the per-session record that this session was
     * mounted before. Its absence at this open means a fresh install; that is
     * identity evidence for the journal only, never an eligibility gate
     * (ADR-0069). A `':memory:'` ledger has no durable identity. Read before
     * `open` — the open creates the file.
     */
    const freshInstall = target.kind === 'durable' && !existsSync(target.databasePath);
    const open = options.openLedger ?? openLedger;
    let ledger: Ledger;
    try {
      ledger = await open(target, clock);
    } catch (error) {
      // A transient open failure is retried at the next hook: the session is not
      // remembered, so the next `sessionFor` tries the real open again.
      refuseStorage(sessionId, error);
      return null;
    }
    unavailable.delete(sessionId);
    // ISSUE-407: a context-hook reopen makes the id live again; the tombstone goes.
    released.delete(sessionId);
    journal('storage-plan', { sessionId, databasePath: target.databasePath,
      blobRoot: target.blobRoot, node: process.version });
    /**
     * ISSUE-422 / ISSUE-521 items 1 and 7: the durable install fact is the
     * identity evidence a process boundary would otherwise lose. State that
     * exists and names THIS session is a restart; state that names a DIFFERENT
     * session is a fork's copy of a parent's state, and the child must not
     * restore the parent's ask identity (its claims, its ask-fire share or its
     * deferred pass). No record at all is a fresh install, which records the
     * tool-result nodes already on the surface as the inherited set. The set is
     * identity evidence only, never an eligibility gate (ADR-0069).
     */
    let installRefused = false;
    const priorInstall = target.kind === 'durable'
      ? readDurableInstall(target, message => {
        installRefused = true;
        journal('mount-state-error', { sessionId, fact: 'install', message });
      })
      : null;
    const forked = priorInstall !== null && priorInstall.sessionId !== sessionId;
    const forkFrom = forked ? priorInstall?.sessionId ?? null : null;
    /**
     * ISSUE-422: the host exposes no fork/clone event in the seam this mount
     * reads. A durable ledger that holds NO events for this session is either a
     * parent's copied ledger or a state-less earlier mount of this id; it is
     * NAMED as `fork: 'unidentified'` when the install fact cannot name one.
     * Identity evidence only (ADR-0069).
     */
    const forkUnidentified = target.kind === 'durable' && !freshInstall
      && forkFrom === null && !(await ledgerHasAnyEvent(ledger, sessionId));
    const installState: OpencodeSessionEntry['installState'] = forked
      ? 'fork'
      : freshInstall ? 'fresh'
        : target.kind === 'durable' ? 'restart' : 'no-durable-state';
    const installGeneration = installRefused
      ? (priorInstall?.generation ?? null) : forked || priorInstall === null
        ? 1 : priorInstall.generation + 1;
    /**
     * ISSUE-922: the `install` row names an identity the durable file holds, so
     * it is written only after `writeDurableInstall` persists (or for a memory
     * target, which has no durable identity). Written here, before the write, a
     * failed write left a journal claiming an install the next open would not
     * find.
     */
    const installMountedAtMs = clock.nowMs();
    const journalInstall = (): void => {
      journal('install', { sessionId, state: installState,
        generation: installGeneration ?? 1, mountedAtMs: installMountedAtMs,
        ...(forkFrom === null ? {} : { fork: 'identified', parentSessionId: forkFrom }),
        ...(forkUnidentified
          ? { fork: 'unidentified',
            reason: 'the durable ledger holds no events for this session; a fork/clone cannot be '
              + 'told apart from a reopen, so the adapter names the unidentified state and claims '
              + 'no boundary' }
          : {}) });
    };
    /**
     * A restart loses the port's in-process applied-plan index, so the durable
     * ledger is read once here: an `applied` row joined to its prepared event's
     * archive sources names every unit that process banked. A ledger read that
     * throws seeds nothing (the safe side: the unit is a first-time offer) and
     * never blocks the request — but it is NAMED, so "nothing banked" and "the
     * ledger was unreadable" are not the same record (ISSUE-575; ADR-0065
     * decision 4).
     */
    let seededAppliedPlans: readonly OpencodeAppliedPlan[] = [];
    try {
      seededAppliedPlans = await opencodeAppliedPlansFromLedger(ledger, sessionId);
    } catch (error) {
      journal('mount-state-error', { sessionId, fact: 'applied-plans',
        message: error instanceof Error ? error.message : String(error) });
    }
    /**
     * ISSUE-448: the durable receipts a previous process wrote at the host
     * write. The ledger read above seeds what was *applied*; these seed what
     * was *landed*, so a prepared row whose `applied` row never arrived can be
     * resolved instead of standing down in `recovery-pending` forever. A
     * `':memory:'` target has no durable store.
     */
    let receiptsRefused = false;
    const durableReceipts = target.kind === 'durable'
      ? readDurableReceipts(target, message => {
        receiptsRefused = true;
        journal('mount-state-error', { sessionId, fact: 'receipts', message });
      }, message => journal('mount-state-error', { sessionId, fact: 'receipts', message }))
      : [];
    /**
     * ISSUE-495 (the dsh adapter's ISSUE-436 collection, ported): a receipt whose
     * intent the ledger already records as `applied` is superseded crash-window
     * state, so the mount collects it here too — a file written before this fix
     * shrinks on its next open instead of only stopping its growth. The ledger,
     * not the copy, is the record of record (ADR-0015). A failed ledger read
     * keeps every receipt (fail-open); the next mount retries the sweep.
     */
    const receiptsInForce = durableReceipts.length === 0
      ? durableReceipts
      : await collectSettledReceipts(target, durableReceipts, ledger, sessionId);
    if (receiptsInForce.length > 0) {
      journal('receipts-resumed', { sessionId, count: receiptsInForce.length });
    }
    /**
     * ISSUE-448 / ADR-0064: seed before judging. A prepared row the seeded
     * receipts resolve is left to recovery; one that still has no provable
     * receipt is closed once with a named abandoned outcome. This runs at open,
     * never per event, so a row a pass writes mid-flight is not a crash orphan.
     *
     * ISSUE-485 / ISSUE-906: a refused receipts read is not "no receipt". The
     * empty list it returns would abandon every prepared row permanently, so
     * the judgement is skipped for this open and the skip is named. A single
     * malformed row is no longer a refusal: it is named and skipped by the
     * reader, so the valid rows below are still judged.
     */
    if (target.kind === 'durable') {
      if (receiptsRefused) {
        journal('mount-state-error', { sessionId, fact: 'prepared-seed',
          message: 'the durable receipts record was refused; prepared intents are not judged '
            + 'against it on this open' });
      } else {
        await settlePreparedIntents({ ledger, receipts: receiptsInForce, sessionId });
      }
    }
    // The declared flags, not a caller's wish: the mount passes the pair it
    // declares, `{wireRevert: true}` beside `deriveOpencodeRevert`, and the port
    // refuses either half without the other (C4; plan §7 C7).
    const capabilities: CapabilityFlags = { ...declared };
    /**
     * The port's applied-plan index is created by the port and mutated per
     * intent; the mount never sees it except through the derivation it supplies.
     * This wrapper keeps the port's own map reference on the session entry, so
     * the ask pre-check reads exactly the committed fact the wire derivation
     * reads instead of judging a banked removal as a first-time offer. A custom
     * factory that never calls the wrapper leaves the entry's index empty.
     */
    let mountedEntry: OpencodeSessionEntry | null = null;
    const port = (options.createPort ?? createOpencodePort)({
      sessionId, clock, capabilities, appliedPlans: seededAppliedPlans,
      ...(receiptsInForce.length === 0 ? {} : { receipts: receiptsInForce }),
      persistReceipt: (receipt) => {
        if (target.kind !== 'durable') return;
        const written = writeDurableReceipt(target, receipt);
        if (!written.ok) {
          journal('mount-state-error', { sessionId, fact: 'receipt',
            intentId: receipt.intentId, message: written.message ?? 'unknown write failure' });
        }
      },
      deriveRevert: (request, messages, index) => {
        if (mountedEntry !== null) mountedEntry.appliedPlans = index;
        return deriveOpencodeRevert(request, messages, index,
          mountedEntry?.applyingClosedEpisodeNodes ?? null);
      },
      // ISSUE-522: the port's source index needs the folder this activation
      // serves. Absent, the port supplies no reader and a miss stays `not-found`.
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    });
    const meter = new Meter(new CharHeuristicTokenMeter());
    const engine = await RacoonsEngine.open({
      sessionId,
      // The pass itself stays model-free; the declared `atRest` above is about
      // the idle path's transient ask request, recorded beside this value.
      capabilities: { ...engineCapabilities },
      config: DEFAULT_CONFIG,
      clock,
      meter,
      ledger,
      rules: createDefaultRules(DEFAULT_CONFIG),
      port,
      onTelemetry: (event) => { journal('telemetry', { sessionId, event }); },
    });
    journal('capabilities', { sessionId, ...capabilities,
      revertHistory: capabilities.revertHistory === true, reason: 'wire-proven',
      engineAtRest: engineCapabilities.atRest === true,
      ...(askGrammar === undefined
        ? {}
        : { ask: { grammar: askGrammar, promptGrammar: OPENCODE_ASK_PROMPT_GRAMMAR,
          transientModelCalls: 'one per fire',
          // ISSUE-623: the status line states what happens. The fire's own request
          // carries no removal; the verdicts it reads are applied by the next
          // agent-loop transform, and a later request-only array re-applies the
          // settled ones (ADR-0074).
          appliedBy: 'the next agent-loop transform; the ask request itself removes nothing',
          floorBytes: OPENCODE_ASK_FLOOR_BYTES,
          retry: OPENCODE_ASK_RETRY,
          // ADR-0063: the asked set, the revision claims and an unapplied
          // verdict are durable; a reload restores them instead of starting
          // fresh, so a claimed unit is not re-asked.
          reload: 'the ask identity (revision claims, unit claims and unapplied verdicts) is '
            + 'written to durable state; a reload restores it' } }) });
    /**
     * ISSUE-409 / ADR-0063: the ask identity a previous process claimed or
     * answered but did not settle. Restoring it before the entry exists stops
     * the first transform from re-asking a claimed revision or losing an
     * unapplied verdict.
     */
    const durableAsk = target.kind === 'durable'
      ? readDurableAskState(target, message => journal('mount-state-error',
        { sessionId, fact: 'ask', message }))
      : null;
    /**
     * ISSUE-467 / ADR-0063 clause 3: the drop is a durable write, not a
     * read-time filter. An ask-off mount clears the record it would otherwise
     * leave for a later ask-on mount to resurrect, and loads no verdict or
     * claim of its own, so `ask-state-dropped` is true. The fire count is not a
     * claim: it survives the drop, because it records asks that already left.
     */
    /**
     * ISSUE-521 item 7: a fork holds a copy of the PARENT's ask identity. Its
     * claims, its ask-fire share and its deferred pass are not this child's, so
     * none of them is restored and the copied record is cleared, exactly as the
     * ask-off mount clears one it must not resurrect. A child's own first ask
     * therefore states the 70 percent share and asks its own units.
     */
    const seededAsk = askGrammar === undefined || forked ? null : durableAsk;
    /**
     * ISSUE-931: a fork's copied ask and tier facts must be cleared before the
     * child's own identity is stamped. This flag records that every clear that
     * had something to do succeeded; while it is false the stamp is withheld,
     * so a crash or a failed clear between the two leaves the PARENT's identity
     * in place and the next open still reads a fork.
     */
    let forkFactsCleared = true;
    if (forked && durableAsk !== null) {
      const cleared = writeDurableAskState(target, {
        revisions: [], askedUnitIds: [], retriedUnitIds: [], refusedRetriedUnitIds: [],
        verdicts: [], deferredApply: false, deferredFailures: 0, askFires: 0,
        // ISSUE-990 / ADR-0101 decision 6: a fork starts empty, because the
        // parent's transcript is a copy and not this child's judgment.
        keptUnits: [],
        // ISSUE-1080: the parent's landed window units are not this child's
        // either; its own landed state starts empty. ISSUE-1101: the same for
        // the caught pending units.
        windowLanded: [],
        windowPending: [],
      });
      if (!cleared.ok) {
        forkFactsCleared = false;
        journal('mount-state-error', { sessionId, fact: 'ask',
          message: cleared.message ?? 'unknown write failure' });
      } else {
        journal('ask-state-dropped', { sessionId, count: durableAsk.verdicts.length,
          claims: durableAsk.askedUnitIds.length, revisions: durableAsk.revisions.length,
          parentSessionId: forkFrom, reason: 'this durable state was installed for another '
            + 'session, so its ask identity belongs to the fork parent and is erased' });
      }
    }
    if (askGrammar === undefined && durableAsk !== null && !forked) {
      const cleared = writeDurableAskState(target, {
        revisions: [], askedUnitIds: [], retriedUnitIds: [], refusedRetriedUnitIds: [],
        verdicts: [], deferredApply: false, deferredFailures: 0,
        /**
         * The share selector is a fact about asks that already LEFT, not an ask
         * claim: an ask-off mount erases the claims and verdicts it would
         * resurrect, but it must not rewind the 70/40 line. Rewinding it would
         * restate the first share on a later ask-on mount whose earlier ask was
         * answered (ISSUE-509).
         */
        askFires: durableAsk.askFires,
        /**
         * ISSUE-990: a keep is not a claim either. Ask-off means no later T1
         * pass will drop it, so the fold keeps carrying the content across this
         * mount and a restart, like the share selector.
         */
        keptUnits: durableAsk.keptUnits,
        // ISSUE-1080: the landed window units are a claim of the lane the
        // mount just erased, so they are erased with it. ISSUE-1101: the
        // caught pending units are the same lane's.
        windowLanded: [],
        windowPending: [],
      });
      if (!cleared.ok) {
        // ISSUE-483: a failed clear has its own line; claiming the drop would
        // report an intent the durable record still carries.
        journal('mount-state-error', { sessionId, fact: 'ask',
          message: cleared.message ?? 'unknown write failure' });
      } else {
        const claims = durableAsk.askedUnitIds.length;
        const revisions = durableAsk.revisions.length;
        const verdicts = durableAsk.verdicts.length;
        const retries = durableAsk.retriedUnitIds.length
          + durableAsk.refusedRetriedUnitIds.length;
        if (claims + revisions + verdicts + retries > 0
          || durableAsk.deferredApply || durableAsk.deferredFailures > 0) {
          journal('ask-state-dropped', { sessionId, count: verdicts, claims, revisions,
            reason: 'the ask lane is off at this mount, so the restored ask identity '
              + '(verdicts and claims) is erased' });
        }
      }
    }
    const restoredVerdicts = seededAsk?.verdicts ?? [];
    const durableAskVerdicts = new Map<UnitId, DurableAskVerdict>(
      restoredVerdicts.map(verdict => [verdict.unitId as UnitId, verdict] as const));
    const restoredSeen = new Set<NodeId>(
      restoredVerdicts.map(verdict => verdict.nodeId as NodeId));
    /**
     * ISSUE-735: at session open the mount asks the host's `session.get` seam
     * whether this session is a fork (`parentID`), once. A parent that is open
     * on this mount lends the fork its ledger for recall — the fork calls
     * `recall` on it, never a write, never a copy — and its landed units move
     * to the fork's landed list: moved, never re-prepared (the ISSUE-754
     * finding — the apply's `fresh` filter excludes landed ids, so a
     * taken-over unit banks no second copy). A session with no seam, no
     * parent, or a parent that is not open here keeps `null` and reads its one
     * ledger only, exactly as before.
     */
    let forkParentLedger: Ledger | null = null;
    // ISSUE-1375: the same parent the fork reads, kept on the entry for the
    // per-model record's override. A parent that is not open still names the
    // settings to inherit; only the window stays the child's.
    let forkParentId: string | null = null;
    // ISSUE-1453: a `session.get` that throws here leaves the parent unknown;
    // until a later ask answers, the session's own settings stay read-only.
    let forkParentLookupFailed = false;
    let adoptedLanded: PendingWindowUnit[] = [];
    if (sessionGet !== undefined) {
      let parentId: string | null = null;
      let seamError: string | null = null;
      try {
        const info = await sessionGet({ sessionID: sessionId });
        if (isRecord(info)) {
          const named = info['parentID'];
          if (typeof named === 'string' && named.length > 0 && named !== sessionId) {
            parentId = named;
            forkParentId = named;
          }
        }
      } catch (error) {
        seamError = error instanceof Error ? error.message : String(error);
        forkParentLookupFailed = true;
      }
      if (parentId !== null) {
        const parent = sessions.get(parentId);
        if (parent === undefined) {
          journal('fork-open', { sessionId, parentSessionId: parentId, adopted: 0,
            reason: 'parent-not-open' });
        } else {
          forkParentLedger = parent.ledger;
          adoptedLanded = [...parent.windowLanded];
          journal('fork-open', { sessionId, parentSessionId: parentId,
            adopted: adoptedLanded.length,
            unitIds: adoptedLanded.map(unit => unit.unitId) });
        }
      } else if (seamError !== null) {
        journal('fork-open', { sessionId, parentSessionId: null, adopted: 0,
          reason: 'session-get-error', message: seamError });
      }
    }
    if (restoredVerdicts.length > 0) {
      journal('ask-state-resumed', { sessionId,
        revisions: seededAsk?.revisions.length ?? 0,
        claims: seededAsk?.askedUnitIds.length ?? 0,
        verdicts: restoredVerdicts.length });
    }
    /**
     * ISSUE-814: a compaction that landed while no process was mounted left
     * no event for this process to count, so the restored verdicts below
     * would apply against the array it rewrote. The host's rows are the one
     * record of it: when verdicts were restored and the session read exists,
     * they are read once here. A `completed` compaction row that is not ours
     * (no `metadata.racoonsWindow`, ADR-0088) starts the host-compaction
     * counter at 1, and the stale rule drops the restored verdicts by name
     * at the first request. A read that throws or answers a non-array saw
     * nothing: the verdicts stand, as before.
     * The cost: the rows cannot tell a compaction older than the verdict
     * from a newer one, so a session with an old host compaction asks again
     * at reload for whole units — the safe side. An applied partial
     * keep-lines removal stays applied: the stale rule spares it (ISSUE-509).
     * A precise version needs a durable field, and the durable state has
     * none.
     * ISSUE-889: the check is not the verdicts' alone. A durable tier record
     * holding a fold or summary anchors the ladder to the raw surface just as
     * a restored verdict does, and a compaction that moved that surface while
     * no process was mounted leaves it stale with zero verdicts restored. The
     * record is read once here so both gates see it; the restore below reuses
     * this read.
     */
    const durableTiersAtOpen: DurableTierState | null = forked || target.kind !== 'durable'
      ? null
      : readDurableTierState(target, message => journal('mount-state-error',
        { sessionId, fact: 'tiers', message }));
    const tierRecordsAtOpen = durableTiersAtOpen !== null
      && (durableTiersAtOpen.fold !== null || durableTiersAtOpen.summaries.length > 0);
    let unseenHostCompaction = false;
    if ((restoredVerdicts.length > 0 || (tiered !== null && tierRecordsAtOpen))
      && sessionContext !== undefined) {
      try {
        const rows = await sessionContext({ sessionID: sessionId });
        if (Array.isArray(rows)) {
          unseenHostCompaction = rows.some(row => {
            if (row === null || typeof row !== 'object') return false;
            const record = row as Record<string, unknown>;
            if (record['type'] !== 'compaction' || record['status'] !== 'completed') return false;
            const metadata = record['metadata'];
            if (metadata === null || typeof metadata !== 'object') return true;
            const meta = metadata as Record<string, unknown>;
            // ADR-0088: a row our own window record wrote names itself.
            if (meta['racoonsWindow'] !== undefined) return false;
            /**
             * ISSUE-1417: a T1-only answer, a T2 fold and a T3 summary are
             * answered BY this adapter and written by the host (`racoonsTier`,
             * no window). They did rewrite the surface, but they ARE the
             * ladder's own record: counting them as host compactions here drops
             * the very fold they carried, through ISSUE-889's stale rule below.
             * A row that names neither marker is the host's.
             */
            return meta['racoonsTier'] === undefined;
          });
        }
      } catch {
        // A read that failed saw nothing: the verdicts stand.
      }
    }
    /**
     * ADR-0095 (design §2, §6): the ladder's durable state for this session.
     * State that names THIS session is a restart, so its fold and summaries
     * are restored; a fork holds a parent's copy and starts empty. A record
     * this build cannot parse reads as absent and is named (the same rule as
     * the ask identity, ISSUE-521 item 2).
     */
    if (forked && target.kind === 'durable') {
      /**
       * ISSUE-887 (fork lane): a fork's durable record is a copy of its
       * parent's tiers. It is never restored here, but leaving it on disk
       * would let a later restart of this child read it as THIS session's own
       * state and resurrect the parent's fold and summaries. Drop it at the
       * fork's open; a failed clear is named and the open goes on.
       */
      const cleared = clearDurableTierState(target);
      if (!cleared.ok) {
        forkFactsCleared = false;
        journal('mount-state-error', { sessionId, fact: 'tiers',
          message: cleared.message ?? 'unknown write failure' });
      }
    }
    /**
     * ISSUE-887 (liveness): a real native host compaction that landed while
     * this process was down moved the raw history with no event for us to
     * count. A restored pre-compaction record would leave every later request
     * refusing `tier-anchor-moved`, so the ladder starts fresh below and the
     * stale durable fact is dropped; a later restart cannot resurrect it.
     *
     * ISSUE-1178 / ADR-0107 decision 4: only the ladder is dropped here. The
     * `cremated` carrier is the cumulative Freed source for this session and
     * survives a host compaction. A fork is the only branch that zeros it.
     */
    const hostCompactionMovedTiers = unseenHostCompaction;
    if (hostCompactionMovedTiers && target.kind === 'durable') {
      const cleared = clearDurableLadderState(target);
      if (!cleared.ok) {
        journal('mount-state-error', { sessionId, fact: 'tiers',
          message: cleared.message ?? 'unknown write failure' });
      }
      /**
       * ISSUE-1004 / ADR-0101 decision 5: the compaction cleared the folded
       * surface the keeps resolved into, so they clear with the tier reset.
       * The ask record is rewritten here because `persistAskState` does not
       * exist yet; every other ask fact rides the durable copy unchanged.
       */
      if (seededAsk !== null && seededAsk.keptUnits.length > 0) {
        const keepsCleared = writeDurableAskState(target, {
          ...seededAsk, keptUnits: [],
        });
        if (!keepsCleared.ok) {
          journal('mount-state-error', { sessionId, fact: 'ask',
            message: keepsCleared.message ?? 'unknown write failure' });
        }
      }
    }
    /**
     * ISSUE-931: the install identity is stamped only now, after every fork
     * clear that had something to do has run. Written early (as it was), a
     * crash or a failed clear between the stamp and the asks left the parent's
     * ask and tier facts under the CHILD's identity, so the child's next open
     * read a restart and restored the parent's claims and ladder. While
     * `forkFactsCleared` is false the stamp is withheld on purpose: the old
     * record still names the parent, the next open is still a fork, and the
     * clears are retried there.
     */
    if (target.kind === 'durable' && !installRefused) {
      if (!forkFactsCleared) {
        journal('mount-state-error', { sessionId, fact: 'install',
          message: 'the inherited ask or tier facts could not be cleared; the child identity is '
            + 'withheld so the next open still reads a fork' });
      } else {
        /**
         * The open reads no host surface (opencode's open is driven by a hook
         * that carries messages later), so the inherited set a first mount can
         * prove here is empty; a restart keeps the set its first mount recorded.
         * The set gates no eligibility (ADR-0069 decision 2), so "not yet known"
         * loses nothing.
         */
        const inherited = forked || priorInstall === null
          ? [] : [...priorInstall.preInstallNodeIds];
        // A refused read is never written over: the record this process could
        // not read may name the fork parent, and replacing it with this child's
        // id would make the next mount restore the parent's ask state (ISSUE-521
        // item 7). The identity is retried at the session's next open.
        const written = writeDurableInstall(target, {
          generation: installGeneration ?? 1,
          installedAtMs: priorInstall?.installedAtMs ?? clock.nowMs(),
          preInstallNodeIds: inherited,
          sessionId,
        });
        if (!written.ok) {
          // ISSUE-922: the identity is not on disk, so the failure is named as a
          // write refusal instead of as a `mount-state-error` read refusal. The
          // retry is the next open's unconditional install write; no state is
          // invented to carry it.
          journal('install-persist-error', { sessionId, state: installState,
            generation: installGeneration ?? 1, retry: 'next-open',
            message: written.message ?? 'unknown write failure' });
        } else {
          journalInstall();
        }
      }
    } else if (target.kind !== 'durable') {
      // A memory target has no durable identity to wait for.
      journalInstall();
    }
    // ISSUE-889: the record the open-time compaction check already read; a
    // detected host compaction drops it whole.
    const restoredTiers: DurableTierState | null = hostCompactionMovedTiers
      ? null : durableTiersAtOpen;
    const initialTiers: DurableTierState = hostCompactionMovedTiers
      ? emptyTierState() : restoredTiers ?? emptyTierState();
    /**
     * ISSUE-1170: the raw carrier this session already carries, read only
     * after the fork clear above — a fork begins at zeros and never re-adds a
     * parent's counts. A host compaction this open discovered cleared only the
     * ladder (ISSUE-1178), so the block restores. A missing, refused or foreign
     * block reads as zeros for this session.
     */
    const restoredCremated: DurableCremated | null = forked || target.kind !== 'durable'
      ? null
      : readDurableCremated(target, sessionId, message => journal(
        'mount-state-error', { sessionId, fact: 'cremated', message }));
    const initialCremated: DurableCremated = restoredCremated
      ?? emptyCrematedBlock(sessionId);
    const pruneTrigger = tiered === null
      ? new PruneWindowTrigger(contextWindowTokens, pruneThresholdTokens)
      : new PruneWindowTrigger(contextWindowTokens, pruneThresholdTokens, tiered);
    let restoredTriggerOk = false;
    if (restoredTiers !== null) {
      // A malformed snapshot starts the latch fresh and is named, never thrown
      // into the open (design §2).
      try {
        pruneTrigger.restore(restoredTiers.trigger);
        restoredTriggerOk = true;
      } catch (error) {
        journal('mount-state-error', { sessionId, fact: 'trigger',
          message: error instanceof Error ? error.message : String(error) });
      }
    }
    // ISSUE-1441: the scale this baseline was measured under, spent at the first
    // boundary. A record without the pair reads as null and re-arms nothing.
    // The gate is the restored trigger: a refused snapshot leaves a fresh
    // latch, and a stamp describing the refused baseline would re-arm (and
    // journal) a boundary that baseline never governed. The durable reader
    // validates the same trigger shape `restore()` enforces, so the refusal is
    // not reachable through a record this build can read; the gate is the
    // cheap guard for that invariant, and the test injects the throw.
    const restoredBaselineStamp = restoredTriggerOk && restoredTiers !== null
      ? baselineWindowStampOf(restoredTiers) : null;
    /**
     * ADR-0106 decision 2: the host point is derived from the current window and
     * the host config, never restored with the snapshot, so the first observation
     * of this session already has it. A non-tiered mount ignores it.
     */
    pruneTrigger.setHostPointTokens(hostPointOfWindow(contextWindowTokens));
    const entry: OpencodeSessionEntry = {
      sessionId, ledger, port,
      parentSessionId: forkParentId,
      parentLookupFailed: forkParentLookupFailed,
      appliedPlans: port.appliedPlanIndex?.()
        ?? new Map(seededAppliedPlans.map(plan => [plan.intentId, plan] as const)),
      engine, meter,
      pruneTrigger,
      windowTokens: contextWindowTokens,
      windowUnresolvedJournalled: false,
      tierBarUnreachableJournalled: false,
      tiers: initialTiers,
      restoredBaselineStamp,
      cremated: initialCremated,
      t3InFlight: null,
      lastShippedRevision: null,
      lastShippedLocalEstimate: null,
      parametersDerivedFrom: null, observedModel: null,
      dedupeClasses: dedupeClasses ?? {},
      ...(askScope === undefined ? {} : { askScope }),
      ownedLedger: options.openLedger === undefined,
      lastMessages: null, requestPath: requestSnapshotPath(target),
      savedRequestRevision: null, pendingEstimates: [], droppedEstimates: 0,
      meterRowStale: false, meterRowStaleInputTokens: null,
      usageSeen: new Set<string>(),
      askedUnitIds: new Set<UnitId>(
        (seededAsk?.askedUnitIds ?? []) as readonly UnitId[]),
      askedRevisions: new Set<string>(seededAsk?.revisions ?? []),
      retriedUnitIds: new Set<UnitId>(
        (seededAsk?.retriedUnitIds ?? []) as readonly UnitId[]),
      refusedRetriedUnitIds: new Set<UnitId>(
        (seededAsk?.refusedRetriedUnitIds ?? []) as readonly UnitId[]),
      askVerdicts: new Map<UnitId, WireAnswer>(
        restoredVerdicts.map(verdict => [verdict.unitId as UnitId, verdict.answer] as const)),
      durableAskVerdicts,
      keptUnits: new Map<UnitId, DurableKeptUnit>(
        (hostCompactionMovedTiers ? [] : seededAsk?.keptUnits ?? [])
          .map(row => [row.unitId as UnitId, row] as const)),
      persistAskState: () => {
        if (target.kind !== 'durable') return;
        // A verdict an apply or a guard settled is no longer owed, and the
        // ledger's applied row owns it (ISSUE-409). The exception is a partial
        // `keeplines`: it stays in `askVerdicts` after its apply precisely so a
        // rebuilt request or a remount can re-apply the kept-lines rewrite, and
        // its durable row is kept for the same reason (ISSUE-509). This prune
        // therefore drops only durable rows whose verdict left `askVerdicts`.
        for (const unitId of entry.durableAskVerdicts.keys()) {
          if (!entry.askVerdicts.has(unitId)) entry.durableAskVerdicts.delete(unitId);
        }
        const written = tiered === null
          ? writeDurableAskState(target, {
            revisions: [...entry.askedRevisions],
            askedUnitIds: [...entry.askedUnitIds],
            retriedUnitIds: [...entry.retriedUnitIds],
            refusedRetriedUnitIds: [...entry.refusedRetriedUnitIds],
            verdicts: [...entry.durableAskVerdicts.values()],
            deferredApply: entry.deferredApply,
            deferredFailures: entry.deferredFailures,
            // ISSUE-509: the first/later share line is a durable fact. A resumed
            // segment states 40 percent once one ask has left and been read.
            askFires: entry.askFires,
            // ISSUE-990: the keeps ride the same record; a restart's fold
            // carries the same content.
            keptUnits: [...entry.keptUnits.values()],
            // ISSUE-1080: the landed window units ride it too, so a restart
            // can re-apply the removal their claim suppresses (case 3).
            windowLanded: [...entry.windowLanded],
            // ISSUE-1101: the caught units whose verdict the landing deleted
            // ride it as well, so a restart between the catch and the next
            // landing asks for them again instead of leaving them claimed and
            // in neither list. A unit that still has a verdict is left out:
            // the ISSUE-1071 replay re-banks it from that verdict.
            windowPending: [...entry.windowPending]
              .filter(unit => !entry.askVerdicts.has(unit.unitId)),
          } satisfies DurableAskState)
          // ADR-0095 (design §4, §6): in tiered mode the ask identity and the
          // tier state go in ONE read + one atomic rename under one lock, so
          // Windows never sees two renames for one pass. ISSUE-928 keeps the
          // latch's own write separate in single-tier mode (`persistTierState`).
          : writeDurableAskAndTierState(target, {
            revisions: [...entry.askedRevisions],
            askedUnitIds: [...entry.askedUnitIds],
            retriedUnitIds: [...entry.retriedUnitIds],
            refusedRetriedUnitIds: [...entry.refusedRetriedUnitIds],
            verdicts: [...entry.durableAskVerdicts.values()],
            deferredApply: entry.deferredApply,
            deferredFailures: entry.deferredFailures,
            askFires: entry.askFires,
            keptUnits: [...entry.keptUnits.values()],
            windowLanded: [...entry.windowLanded],
            windowPending: [...entry.windowPending]
              .filter(unit => !entry.askVerdicts.has(unit.unitId)),
          } satisfies DurableAskState, durableTierStateOf(entry));
        if (!written.ok) {
          journal('mount-state-error', { sessionId, fact: 'ask',
            message: written.message ?? 'unknown write failure' });
        }
      },
      persistTierState: () => {
        // ISSUE-928: the latch is durable state in every mode, so a single-tier
        // restart restores it too. Only a memory target has nowhere to write.
        if (target.kind !== 'durable') return;
        const written = writeDurableTierState(target, durableTierStateOf(entry));
        if (!written.ok) {
          journal('mount-state-error', { sessionId, fact: 'tiers',
            message: written.message ?? 'unknown write failure' });
        }
      },
      addCrematedBytes: (delta) => {
        if (!hasCrematedDelta(delta)) return;
        const next = nextCrematedBlock(entry.cremated, sessionId, delta, clock.nowMs());
        /**
         * Keep the running block in sync even when the write below fails: the
         * writer takes the full block, so a later successful write carries
         * these bytes then. `writeDurableCremated` max-merges with the stored
         * block, so a stale in-memory block can never move a stored sum down.
         */
        entry.cremated = next;
        if (target.kind !== 'durable') return;
        const written = writeDurableCremated(target, next);
        if (!written.ok) {
          /**
           * ISSUE-1170 ordering residual: for a T2/T3 call the tier record
           * write ran first and this carrier write did not land. Name the
           * drift here rather than claim the bytes were carried; the next
           * successful carrier write carries the full running sums.
           */
          journal('mount-state-error', {
            sessionId, fact: 'cremated',
            drift: delta.t1 !== undefined && delta.t2 === undefined
              && delta.t3 === undefined
              ? 'the T1 pass landed; the carrier block did not'
              : 'the tier record landed; the carrier block did not',
            message: written.message ?? 'unknown write failure',
            ...(delta.t1 === undefined ? {} : { t1: delta.t1 }),
            ...(delta.t2 === undefined ? {} : { t2: delta.t2 }),
            ...(delta.t3 === undefined ? {} : { t3: delta.t3 }),
            ...(delta.removals === undefined ? {} : { removals: delta.removals }),
          });
        }
      },
      collectSettledReceipt: (intentId) => {
        if (target.kind !== 'durable' || intentId === null) return;
        const removed = removeDurableReceipt(target, intentId);
        if (!removed.ok) {
          journal('mount-state-error', { sessionId, fact: 'receipt', intentId,
            message: removed.message ?? 'unknown write failure' });
        }
      },
      seenNodeIds: restoredSeen, pendingSeenNodeIds: new Set<NodeId>(),
      installState,
      compactionGeneration: 0, hostCompactionGeneration: unseenHostCompaction ? 1 : 0,
      askGeneration: 0,
      /**
       * ISSUE-814: verdicts restored from durable state are stamped with the
       * host-compaction generation of this mount (0, where the counter
       * starts), so the stale rule can compare. A host compaction this
       * process observes moves the counter off 0, and the next transform
       * drops them; with none observed they stand and apply as before. `null`
       * exempted them from the rule for good. The counter is per process, so
       * a compaction whose events never reached this process is read off the
       * host's rows at open (above), and that starts the counter at 1.
       */
      verdictGeneration: restoredVerdicts.length > 0 ? 0 : null,
      applyInFlight: false, compactionRearmDeferred: false,
      tierHijackFallbackJournaled: false,
      requestOnlyGate: null,
      compactionHookInFlight: false, compactionHookOwnStartSeen: false,
      foldAwaitingHostRecord: false,
      // ISSUE-1101: a unit the case-3 catch returned to pending has no
      // verdict left to reconstruct it, so the caught list itself is durable.
      // The claim that suppresses its re-tabling stands beside it.
      windowPending: [...(seededAsk?.windowPending ?? [])],
      windowAsk: newWindowRecordAskState(),
      // ISSUE-1080: a landed unit's removal survives the process boundary with
      // its claim. The durable ask record carries the landed list; a fork's
      // copied record is cleared above, and it takes the open parent's memory
      // list instead (ISSUE-735), exactly as before.
      windowLanded: [...(seededAsk?.windowLanded ?? []), ...adoptedLanded],
      forkParentLedger,
      windowReceiptBytes: new Map(), windowFailed: false,
      reasoningRouteRefused: false,
      stepAskFired: false, queueArmedThisStep: false,
      askInFlight: false, abandonedAsks: 0, abandonedAsksConsumed: 0,
      askSettled: null, askWaitDeadlineAtMs: null, applySettled: null,
      askInterrupts: new Set(), askStepRowsSeen: false,
      abandonedAskPromptDigests: new Set<string>(),
      askFires: seededAsk?.askFires ?? 0, passRound: 0, passRemovalsApplied: false,
      deferredApply: (seededAsk?.deferredApply ?? false) || restoredVerdicts.length > 0,
      deferredFailures: seededAsk?.deferredFailures ?? 0, deferredT1Pass: false,
      completedThroughTurnOrdinal: null,
      applyingClosedEpisodeNodes: null,
      lastPrefix: null,
    };
    // A configured window is known at open: judge the bar against the ladder's
    // escalation line now rather than waiting for the first model-naming hook.
    // ISSUE-1192 / ADR-0110: apply the stored per-session policy before the
    // entry is visible. An absent record keeps today's mount behavior.
    applyPolicy(entry);
    maybeJournalTierBarUnreachable(entry);
    mountedEntry = entry;
    sessions.set(sessionId, entry);
    return entry;
  }

  /**
   * Feed one `session.step.ended` row to the session's meter. One line per
   * assistant message, whether a row arrived, was malformed, or came before this
   * mount measured a request.
   */
  function feedStepEnded(sessionId: string, data: Readonly<Record<string, unknown>>): void {
    /**
     * ISSUE-1407 finding 4: a step that ended is a request the provider
     * accepted, so the reasoning route it names is open again. The flag is set
     * by one refusal (ISSUE-848) and was cleared nowhere, so a route that
     * recovered kept refusing every reasoning unit for the rest of the session.
     */
    const entry = sessions.get(sessionId);
    if (entry !== undefined) entry.reasoningRouteRefused = false;
    const row = stepEndedRow(data);
    if (row === null) return;
    feedStepRow(sessionId, data, row);
  }

  /**
   * Consume one step row: advance the pending estimate under the same ask/T3
   * classification `feedStepEnded` uses, then reconcile the row when it states
   * tokens. Shared by `session.step.ended` and `session.step.failed`
   * (ISSUE-920): the host sends no `ended` event for a failed step, so the
   * failed row must consume its own estimate or every later row pairs with the
   * request that failed.
   */
  function feedStepRow(
    sessionId: string, data: Readonly<Record<string, unknown>>, row: OpencodeStepUsageRow,
  ): void {
    /**
     * A step row for the bench-only ask is not the main request the mount
     * measured: consuming a pending estimate for it would pair the next main
     * request's estimate with the generate step's tokens. The row is recorded
     * as unmeasured for this lane and the estimate stays queued.
     *
     * Vanilla opencode 2.4.0 declares no kind, so the nested ask's row reads
     * `unstated` (ISSUE-357). The mount's own in-flight ask is the fact that
     * identifies it: while `askInFlight` holds, an unstated row is the ask
     * lane's, never a main turn. A timed-out ask's abandoned call is the same
     * fact while it lives, on a host that has shown it emits ask step rows
     * (ISSUE-396): its late row must not shift a main estimate. A host that
     * DECLARES a kind is still trusted: a stated `main` row accounts as main
     * even mid-ask.
     */
    const requestKind = requestKindOf(data);
    const entry = sessions.get(sessionId);
    /**
     * ADR-0095 (design §3): the ladder's own T3 `session.generate` row is not
     * the main request either. While `t3InFlight` holds, an unstated row is the
     * T3 request's row: it is marked seen, journalled as unmeasured, never
     * shifts a main `pendingEstimates` entry and never reconciles `entry.meter`.
     */
    const t3Row = requestKind === 'unstated' && entry !== undefined
      && entry.t3InFlight !== null;
    if (isAskStepRequest(data)
      || (requestKind === 'unstated' && entry !== undefined && entry.askInFlight)
      || t3Row) {
      if (entry !== undefined) {
        /**
         * ISSUE-935: a T3 generate row is the ladder's own row, not an ask
         * row. Marking it seen would open the ISSUE-396 abandoned-ask branch
         * on a host that never declares ask step rows, so the next unstated
         * main row would be discarded as an abandoned ask's late row.
         */
        if (!t3Row) entry.askStepRowsSeen = true;
        if (!entry.usageSeen.has(row.messageId)) entry.usageSeen.add(row.messageId);
      }
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: t3Row ? 't3-request' : 'ask-request', requestKind });
      return;
    }
    if (entry !== undefined && entry.abandonedAsks > 0 && entry.askStepRowsSeen
      && requestKind === 'unstated') {
      // ISSUE-396: the abandoned generate's late row, on a host that emits ask
      // step rows. Unmeasured in the ask lane; the main queue keeps its place.
      // ISSUE-410: the row consumes one abandoned-ask obligation, so a call
      // that never settles cannot freeze classification forever. Settlement
      // takes the consumed token instead of decrementing a second time.
      if (!entry.usageSeen.has(row.messageId)) {
        entry.usageSeen.add(row.messageId);
        entry.abandonedAsks -= 1;
        entry.abandonedAsksConsumed += 1;
      }
      journal('usage-missing', { sessionId, messageId: row.messageId, reason: 'ask-request',
        requestKind });
      return;
    }
    if (entry === undefined) {
      journal('usage-missing', { sessionId, messageId: row.messageId, reason: 'no-session',
        requestKind });
      return;
    }
    if (entry.usageSeen.has(row.messageId)) return;
    entry.usageSeen.add(row.messageId);
    /**
     * ISSUE-1401: a row that states a positive count is the host's own reading of
     * the surface it sent, whether or not an estimate paired with it. The rewrite
     * that raised `meterRowStale` is what left the queue unpaired, so the flag is
     * lowered here with the count the row carried; otherwise a local estimate
     * (about 1.8x under the host's count, per the note on this lane) stands in for
     * the host's row until the process ends.
     */
    const keepUnpairedReading = (inputTokens: number): void => {
      if (!entry.meterRowStale) return;
      entry.meterRowStale = false;
      entry.meterRowStaleInputTokens = inputTokens;
    };
    // ISSUE-358: this row answers a request whose estimate the bound dropped.
    // Shifting here would pair it with a LATER request's estimate; the row is
    // unmeasured by name and the queue keeps its alignment for the next row.
    if (entry.droppedEstimates > 0) {
      entry.droppedEstimates -= 1;
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'estimate-dropped', requestKind });
      // ISSUE-1401: the dropped estimate is the post-rewrite shape, so this is
      // the row that lowers the flag in a real session.
      if (row.kind === 'usage' && row.usage.inputTokens > 0) {
        keepUnpairedReading(row.usage.inputTokens);
      }
      return;
    }
    const measured = entry.pendingEstimates.shift();
    if (row.kind !== 'usage') {
      journal('usage-missing', { sessionId, messageId: row.messageId, reason: row.reason,
        requestKind });
      return;
    }
    /**
     * ISSUE-909: a row that states zero input tokens is not a reading of this
     * request's depth. Fed to the meter it sets the below-bar mark, and the
     * next reading fires without growth; the row is treated as missing,
     * exactly like one that stated no token counts at all.
     */
    if (!(row.usage.inputTokens > 0)) {
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'zero-input', requestKind });
      return;
    }
    if (measured === null || measured === undefined) {
      // No context hook measured the request this row answers: reconciling it
      // against a later estimate would compare two unrelated requests.
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'no-request-estimate', requestKind });
      keepUnpairedReading(row.usage.inputTokens);
      return;
    }
    const usage: OpencodeUsageRow = row;
    try {
      entry.engine.observe(usageObservation(usage, measured.revision, measured.inputTokens));
    } catch (error) {
      // The meter refuses an inconsistent row (a cached count above input).
      journal('usage-missing', { sessionId, messageId: row.messageId,
        revision: measured.revision, reason: 'inconsistent-usage', requestKind,
        message: error instanceof Error ? error.message : String(error) });
      return;
    }
    /**
     * ISSUE-928: a reconciled row is a reading of the current surface again,
     * so the single-tier depth path may use it. A row the meter refused above
     * leaves the flag set.
     */
    entry.meterRowStale = false;
    entry.meterRowStaleInputTokens = null;
    /**
     * ADR-0095 (design §4.3): a reconciled main row is the one wire reading the
     * ladder may trust, and it measures the request whose estimate this row
     * consumed. Stamp THAT revision onto the durable state — never whatever
     * was shipped last, which a late pre-splice row would misname as fresh.
     */
    if (tiered !== null) {
      entry.tiers = { ...entry.tiers, liveRevision: measured.revision };
    }
    const reading: MeterReading | null = entry.meter.latest();
    journal('usage-reconciled', { sessionId, requestId: row.messageId,
      revision: measured.revision, requestKind,
      estimatedInputTokens: measured.inputTokens,
      inputTokens: reading?.inputTokens ?? usage.usage.inputTokens,
      outputTokens: reading?.outputTokens ?? usage.usage.outputTokens,
      cachedInputTokens: reading?.cachedInputTokens ?? usage.usage.cachedInputTokens,
      /** The host's two cache buckets, kept apart for a price-table tally. */
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      estimateErrorTokens: reading?.estimateErrorTokens ?? null,
      cachedInputShare: reading?.cachedInputShare ?? null,
      reasoningTokens: usage.reasoningTokens,
      costUsd: usage.costUsd });
  }

  /**
   * ISSUE-848 (ADR-0088): a provider refusal whose error text names
   * `reasoning_content` closes the reasoning kind's route for the rest of this
   * session. Reads `error.message` and `error.response.body` (when present, as
   * text) and writes one `window-withheld` line the first time the flag rises.
   * ISSUE-920: the failed step is also a step row, and is fed to the meter's
   * queue as one.
   */
  function feedStepFailed(sessionId: string, data: Readonly<Record<string, unknown>>): void {
    const entry = sessions.get(sessionId);
    if (entry !== undefined && !entry.reasoningRouteRefused) {
      const error = data['error'];
      if (isRecord(error)) {
        const message = typeof error['message'] === 'string' ? error['message'] : '';
        const response = isRecord(error['response']) ? error['response'] : null;
        const body = response !== null && typeof response['body'] === 'string'
          ? response['body'] : '';
        if (message.includes('reasoning_content') || body.includes('reasoning_content')) {
          entry.reasoningRouteRefused = true;
          journal('window-withheld', { sessionId, reason: 'reasoning-route-required' });
        }
      }
    }
    /**
     * ISSUE-920: the host emits `session.step.failed` and no `step.ended` for a
     * failed step. Its row consumes its own estimate under the same ask/T3
     * classification as an ended row, and carries tokens when it states them;
     * without this the next usage row pairs with the estimate of the request
     * that failed.
     */
    const row = stepEndedRow(data);
    if (row !== null) feedStepRow(sessionId, data, row);
  }

  /**
   * Promotes the last transform's shipped node ids into the session's seen set.
   * Runs at the start of a transform, before its ask table is built, so a result
   * that first appears in this transform's array is not yet eligible: it becomes
   * eligible at the next transform, after one request has carried it (ADR-0054
   * decision 7). The idle fallback after a transform reads the same set, which
   * is why a first-request-only turn asks nothing.
   */
  function promoteShippedNodes(entry: OpencodeSessionEntry): void {
    for (const nodeId of entry.pendingSeenNodeIds) entry.seenNodeIds.add(nodeId);
    entry.pendingSeenNodeIds.clear();
  }

  /** Records the node ids of the array this transform's commits ship. */
  function recordShippedNodes(entry: OpencodeSessionEntry, shipped: SessionSnapshot): void {
    entry.pendingSeenNodeIds.clear();
    for (const node of shipped.nodes) entry.pendingSeenNodeIds.add(node.id);
    // Scope nodes ride the same request their transcript nodes ride, so their
    // ids ship too: under the expanded scope a scope row must pass the seen
    // filter on the next fire like any other unit (ISSUE-742).
    for (const node of shipped.scopeNodes ?? []) entry.pendingSeenNodeIds.add(node.id);
  }

  /**
   * ADR-0076 (ISSUE-604): save the array this request ships, so a later process
   * can run `/cremate` without waiting for a new request. A memory target has no
   * session directory and skips; an unchanged revision skips; a save after the
   * session was released skips. A write failure is named and changes nothing
   * about the request.
   */
  function persistRequest(
    entry: OpencodeSessionEntry, sessionId: string,
    messages: readonly OpencodeMessage[], revision: string | null,
  ): void {
    if (entry.requestPath === null || messages.length === 0) return;
    if (sessions.get(sessionId) !== entry) return;
    if (revision !== null && revision === entry.savedRequestRevision) return;
    const written = writeRequestSnapshot(entry.requestPath, {
      sessionId, revision, atMs: clock.nowMs(), messages,
    });
    if (!written.ok) {
      journal('request-save-error', { sessionId, path: entry.requestPath,
        message: written.message });
      return;
    }
    entry.savedRequestRevision = revision;
    journal('request-saved', { sessionId, revision, messages: messages.length,
      bytes: written.bytes });
  }

  /**
   * Drops the held request after a history rewrite (ISSUE-924) or a deletion
   * (ISSUE-1319). A native compaction, a committed revert, or a deletion makes
   * the array this mount held and the save beside the ledger describe bytes the
   * host has replaced or removed. Both are cleared when this mount holds them;
   * the save is dropped from the session id alone when it does not. A manual
   * `/cremate` answers `no-array` on an open session and `no-session` on a cold
   * one until the next transform re-stamps them, instead of paying an ask over
   * a pre-compaction or pre-revert array. A save that cannot be removed is
   * named and changes nothing else.
   */
  function dropHeldRequest(
    entry: OpencodeSessionEntry | undefined, sessionId: string,
  ): void {
    const dropped = entry?.lastMessages?.length ?? 0;
    if (entry !== undefined) {
      entry.lastMessages = null;
      entry.savedRequestRevision = null;
    }
    /**
     * ISSUE-1319: a cold rewrite or deletion carries no open entry, so the save
     * is named from the session id alone. The id storage refuses owns no save
     * this mount can name; a memory target has no sidecar.
     */
    let path: string | null;
    if (entry !== undefined) {
      path = entry.requestPath;
    } else {
      try {
        path = requestSnapshotPath(sessionStorage(selection, sessionId));
      } catch {
        path = null;
      }
    }
    if (path === null) {
      journal('request-dropped', { sessionId, messages: dropped, path: null, removed: false });
      return;
    }
    let removed = false;
    try {
      unlinkSync(path);
      removed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        journal('request-save-error', { sessionId, path,
          message: 'the stale saved request could not be removed: '
            + (error instanceof Error ? error.message : String(error)) });
      }
    }
    journal('request-dropped', { sessionId, messages: dropped,
      path, removed });
  }

  /**
   * The depth reading for a step or idle boundary: the host's reconciled input
   * tokens when a usage row exists, else the whole-request estimate of the
   * request at this boundary (ADR-0050 decision 1; dsh's rule at
   * `plugin.ts:2902-2911`). The fallback is computed from the boundary's own
   * port snapshot, so the session's first request can cross the bar; the last
   * `pendingEstimates` entry is the fallback when a caller has no snapshot. The
   * host-meter path is unchanged. Every evaluation is journaled, like the dsh
   * mount, so a run can be audited after the fact — except while no window
   * resolves, where no evaluation runs at all (ADR-0078, below).
   */
  function observeDepth(
    entry: OpencodeSessionEntry, snapshot?: SessionSnapshot | null,
    prefix: RequestPrefix | null = entry.lastPrefix,
  ): boolean {
    /**
     * ADR-0078 (ISSUE-617): automatic passes stay off by name while no window
     * resolves. The mount journals the condition once (`window-unresolved`,
     * `scope: 'mount'`); here nothing is read, the latch is not observed, and no
     * `prune-threshold` line is written — dsh's `windowReady` gate
     * (`src/plugin.ts:5183-5186`) does the same. An explicit bar does arm the
     * latch in core without a window, but the two stop lines and the automatic
     * pass's sizing both need one, and neither a default nor a measurement may
     * stand in for it here, so no automatic pass may fire from such a bar. The
     * manual and deferred apply lanes keep the sizing they already had.
     */
    if (entry.windowTokens === null) return false;
    /**
     * A host usage row wins. The local fallback exists only before the first
     * host row; it is never substituted for a host reading. A deferred pass's
     * baseline must be the first HOST reading after the removal (ADR-0050),
     * which is why no caller may force the local path.
     *
     * ISSUE-928: a row a native compaction invalidated is not a reading of the
     * rewritten surface. It is dropped here until a fresh row reconciles, so
     * the first post-compaction reading falls back to the local estimate.
     */
    // ISSUE-1401: an unpaired post-rewrite row is a host reading too — only the
    // rewrite's `meterRowStale` can hide it, and the repair at the row site
    // lowers the flag with the count it carried. The local estimate stays the
    // fallback for a session with no host row at all.
    const unpaired = entry.meterRowStale ? null : entry.meterRowStaleInputTokens;
    const measured = unpaired === null && !entry.meterRowStale ? entry.meter.latest() : null;
    let local = 0;
    let contentTokens: number | null = null;
    let prefixTokens: number | null = null;
    if (measured === null) {
      if (snapshot !== undefined && snapshot !== null) {
        const split = estimateRequestSplit(estimateMeter, snapshot, prefix);
        local = split.totalTokens;
        contentTokens = split.contentTokens;
        prefixTokens = split.prefixTokens;
      } else {
        for (let i = entry.pendingEstimates.length - 1; i >= 0; i -= 1) {
          const estimate = entry.pendingEstimates[i];
          if (estimate !== null && estimate !== undefined) {
            local = estimate.inputTokens;
            break;
          }
        }
      }
    }
    const reading = unpaired ?? measured?.inputTokens ?? local;
    /**
     * ADR-0121 decision 2 (ISSUE-1356): only a host-billed reading may lower
     * the baseline. A local estimate is another scale; observed as billed
     * (core's default) it lowered a billed baseline to the estimate, and this
     * single-tier path has no re-base. The reading's source decides the flag,
     * exactly as dsh's single-tier mount passes it.
     */
    const billed = unpaired !== null || measured !== null;
    // The latch as it stands BEFORE this reading (ADR-0050, owner ruling
    // 2026-11-30): with the two stop lines it lets a journal show which
    // condition, if any, stood the pass down — the second one reads the
    // baseline the last pass left.
    const latch = entry.pruneTrigger.snapshot();
    const decision = entry.pruneTrigger.observeTier(reading, { billed });
    const crossed = decision.fired;
    /**
     * ISSUE-1356: the first host-billed reading after an estimate baseline is a
     * baseline step, not an observation. Name it on the row, as dsh's journal
     * does: `latch` then carries the estimate this reading replaced, so a
     * re-base can be told apart from a below-bar reading with no new baseline.
     */
    const firstHostReading = billed && latch.baselineFromEstimate === true
      && decision.reason === 'baseline';
    journal('prune-threshold', {
      sessionId: entry.sessionId, estimatedTokens: reading,
      barReading: measured === null && unpaired === null ? 'local-estimate' : 'host-meter',
      ...(firstHostReading ? { firstHostReading: true } : {}),
      /**
       * The fallback is the WHOLE request before the first host usage row: the
       * request's own system + tool prefix plus every live transcript node
       * (ISSUE-300 item 10). `content` names the reading honestly when the
       * caller had no prefix to measure.
       */
      estimate: measured === null && unpaired === null
        ? (prefix === null ? 'content' : 'content+prefix') : 'host-meter',
      ...(contentTokens === null ? {} : { contentTokens, prefixTokens }),
      threshold: entry.pruneTrigger.threshold,
      bar: entry.pruneTrigger.threshold,
      skipAt: entry.pruneTrigger.skipThreshold,
      postPassStopAt: entry.pruneTrigger.postPassStopThreshold,
      latch,
      window: entry.windowTokens,
      // ISSUE-432: the model these numbers describe, so a switch is visible on
      // every reading and not only on the one line that first named it.
      derivedFrom: entry.parametersDerivedFrom,
      crossed,
    });
    return crossed;
  }

  /**
   * ADR-0097: a bar at or above the tier line is no longer an unreachable
   * state. The latch clamps the effective tier-1 bar to the line and fires
   * tier 1 there, so this path journals nothing. The helper stays as the named
   * seam the session-open and model-switch paths already call, and the latch
   * field stays for the session-entry shape.
   */
  function maybeJournalTierBarUnreachable(entry: OpencodeSessionEntry): void {
    void entry;
  }

  /**
   * The provider/model one request was built for, when the host names it
   * (ISSUE-432). The window and bar are mount options chosen for a model; the
   * first hook that names one stamps them. A later hook naming a different
   * provider/model files one `model-change` line naming every value that did not
   * follow and the model it came from. Nothing is re-derived: the configured
   * window is authoritative, and the host's model catalog is consulted only to
   * name the window the new model declares.
   */
  async function observeModel(entry: OpencodeSessionEntry, model: unknown): Promise<void> {
    const ref = modelProvenanceOf(model);
    if (ref === null) return;
    /**
     * ADR-0095 (design §2): a catalog that declares no window for the model is
     * named once per session. The resolution is retried on later hooks (a
     * `list`-only catalog answers empty at setup), so only the LINE is one.
     */
    const journalWindowUnresolved = (): void => {
      if (entry.windowUnresolvedJournalled) return;
      entry.windowUnresolvedJournalled = true;
      journal('window-unresolved', {
        sessionId: entry.sessionId, scope: 'session', model: ref,
        reason: 'no-host-window-declared',
        message: 'the host model catalog declared no context window for this model; '
          + 'automatic tier passes stay off until one is configured',
      });
    };
    const previous = entry.observedModel;
    if (previous !== null && sameModelRef(previous, ref)) {
      /**
       * ISSUE-887 (B1): the same session and the same model still needs a
       * window when the first hook saw an unresolved catalog. The early return
       * must not pin that `null` for the session: retry the resolution, and
       * record the window once the catalog answers. This is the initial
       * resolution, not a cold boundary, so no baseline is armed.
       */
      if (tiered !== null && contextWindowTokens === null && entry.windowTokens === null
        && options.resolveModelWindow !== undefined) {
        const hostWindow = ref.provider === null || ref.model === null
          ? null : await options.resolveModelWindow(ref);
        if (hostWindow !== null && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
          entry.windowTokens = hostWindow;
          entry.pruneTrigger.setWindowTokens(hostWindow);
          entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
          // ISSUE-1192 / ADR-0110: a ratio the policy names is a share of this
          // window, so its T1 bar moves with the window in the same step.
          applyPolicy(entry);
          // A late answer for this model is still this model's window, so a
          // later return to an earlier model must not look like a no-op.
          entry.parametersDerivedFrom = ref;
          journal('tier-window-resolved', {
            sessionId: entry.sessionId, window: hostWindow, model: ref, source: 'model-catalog',
          });
          maybeJournalTierBarUnreachable(entry);
        } else {
          journalWindowUnresolved();
        }
      }
      return;
    }
    entry.observedModel = ref;
    const derivedFrom = entry.parametersDerivedFrom;
    if (derivedFrom === null) {
      entry.parametersDerivedFrom = ref;
      /**
       * ADR-0095 (design §2): the ladder needs a window, and the first context
       * hook that names a model is where an absent configured window is
       * resolved — once, from the host's catalog. The initial resolution is not
       * a cold boundary: the latch is still fresh, so no baseline is armed.
       * A `list`-only catalog answers asynchronously, so the seam is awaited.
       */
      if (tiered !== null && contextWindowTokens === null && entry.windowTokens === null
        && options.resolveModelWindow !== undefined) {
        const hostWindow = ref.provider === null || ref.model === null
          ? null : await options.resolveModelWindow(ref);
        if (hostWindow !== null && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
          entry.windowTokens = hostWindow;
          entry.pruneTrigger.setWindowTokens(hostWindow);
          entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
          // ISSUE-1192 / ADR-0110: a ratio the policy names is a share of this
          // window, so its T1 bar moves with the window in the same step.
          applyPolicy(entry);
          journal('tier-window-resolved', {
            sessionId: entry.sessionId, scope: 'initial', window: hostWindow, ...ref,
          });
          maybeJournalTierBarUnreachable(entry);
        } else {
          journalWindowUnresolved();
        }
      }
      return;
    }
    // A return to an earlier model is only a no-op when its window is still
    // established. With no window the destination must resolve again.
    if (sameModelRef(derivedFrom, ref)
      && !(tiered !== null && contextWindowTokens === null && entry.windowTokens === null)) {
      return;
    }
    /**
     * ISSUE-1407 finding 4: the refusal names a provider route, and this is a
     * different model. The new route is judged by its own steps, so the flag
     * the model just left raised does not outlive it.
     */
    entry.reasoningRouteRefused = false;
    const derivedBar = pruneThresholdTokens === null;
    const stale = entry.windowTokens === null ? []
      : [...(derivedBar ? ['bar'] : []), 'window'];
    const hostWindow = options.resolveModelWindow === undefined
      || ref.provider === null || ref.model === null
      ? null : await options.resolveModelWindow(ref);
    /**
     * ADR-0095 (design §3): a tiered mount follows the routed model's window
     * when the configured one is absent, and always re-arms the tier counters
     * as a cold boundary — an established latch describes another model. The
     * durable tier records (fold and summaries) stay: the raw history did not
     * move, so their anchors still verify.
     */
    if (tiered !== null) {
      if (contextWindowTokens === null && hostWindow !== null
        && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
        const windowChanged = entry.windowTokens !== hostWindow;
        entry.windowTokens = hostWindow;
        entry.pruneTrigger.setWindowTokens(hostWindow);
        // ADR-0106: the cap is a function of the window, so a switch that
        // changes the window replaces it in the same step.
        entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
        // ISSUE-1192 / ADR-0110: a ratio the policy names is a share of the
        // routed model's window, so the T1 bar moves with it in the same step.
        applyPolicy(entry);
        // The window and its derived values now describe this model, so a
        // return to an earlier model is a real switch, not a no-op.
        entry.parametersDerivedFrom = ref;
        journal('tier-window-resolved', {
          sessionId: entry.sessionId, scope: 'model-switch', window: hostWindow, ...ref,
        });
        // A different window has its own line: the earlier one judged other
        // numbers, so the new window is judged on its own.
        if (windowChanged) entry.tierBarUnreachableJournalled = false;
        maybeJournalTierBarUnreachable(entry);
      } else if (contextWindowTokens === null && options.resolveModelWindow !== undefined) {
        // The old model's window is not this model's sizing: clear it so the
        // automatic lane stays off until the destination resolves.
        entry.windowTokens = null;
        entry.pruneTrigger.setWindowTokens(null);
        entry.pruneTrigger.setHostPointTokens(null);
        applyPolicy(entry);
        journalWindowUnresolved();
      }
      entry.pruneTrigger.noteColdBoundary();
      /**
       * ISSUE-921: the last billed row and the wire/local ratio behind it were
       * produced by the model just left. Kept, the first reading under the new
       * model consumes that row as if it were this model's, so the cold
       * baseline and every later local reading are scaled by another model's
       * ratio. Drop the revision and the ratio with it; the first reading is
       * all local (scale 1), and the first fresh row under the new model
       * re-learns the ratio.
       */
      entry.tiers = {
        ...entry.tiers,
        trigger: entry.pruneTrigger.snapshot(),
        liveRevision: null,
        wirePerLocal: null,
      };
      entry.persistTierState();
    } else {
      /**
       * ISSUE-928: the single-tier latch describes a model too, so a model
       * switch re-arms it cold and saves the snapshot, exactly as the tiered
       * branch above does. The last host row was produced by the model just
       * left, so it is dropped with the latch (ISSUE-921's rule, carried onto
       * the single-tier reading).
       */
      entry.pruneTrigger.noteColdBoundary();
      entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
      entry.persistTierState();
      entry.meterRowStale = true;
    }
    journal('model-change', {
      sessionId: entry.sessionId, from: previous, to: ref,
      /**
       * `session.generate` takes no model (`{sessionID, prompt}`): the host
       * resolves the session's active model, so the binding follows a switch
       * with no value of its own to refresh.
       */
      generate: 'host-resolved',
      stale,
      derivedFrom,
      parameters: {
        window: { value: entry.windowTokens, derivedFrom },
        // An explicit bar is the operator's absolute count, not model-derived.
        bar: { value: entry.pruneTrigger.threshold,
          derivedFrom: derivedBar ? derivedFrom : null },
        skipAt: { value: entry.pruneTrigger.skipThreshold, derivedFrom },
        postPassStopAt: { value: entry.pruneTrigger.postPassStopThreshold, derivedFrom },
      },
      reason: entry.windowTokens === null
        ? 'no-window-configured'
        : (hostWindow === null ? 'no-host-window-declared' : 'window-not-re-derived'),
      hostSeam: options.resolveModelWindow === undefined ? 'absent' : 'model-catalog',
      ...(hostWindow === null ? {} : { hostWindow }),
    });
  }

  /**
   * ISSUE-1441: a restored baseline belongs to the window and model it was
   * measured under. The first boundary in this process compares that stamp
   * with the scale now in force; a moved scale re-arms the latch cold, the
   * same reset a model switch gets (ISSUE-928), so the reading that follows
   * fills a new baseline instead of firing on the old scale's arithmetic. The
   * line names both sides. The stamp is spent either way, so this judgment
   * happens once per restored baseline.
   */
  function revalidateRestoredBaseline(entry: OpencodeSessionEntry): void {
    const stamp = entry.restoredBaselineStamp;
    // A boundary with no window in force cannot judge the stamp, so the stamp
    // waits for the first one that can (dsh's revalidate does the same).
    if (stamp === null || entry.windowTokens === null) return;
    entry.restoredBaselineStamp = null;
    const model = modelKeyOf(entry.observedModel);
    if (!baselineWindowMoved(stamp, entry.windowTokens, model)) return;
    entry.pruneTrigger.noteColdBoundary();
    // Keep the in-memory record with the live latch; the next durable write
    // carries the re-armed snapshot and the scale now in force.
    entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
    journal('baseline-window-changed', {
      sessionId: entry.sessionId,
      fromWindow: stamp.windowTokens, toWindow: entry.windowTokens,
      fromModel: stamp.model, toModel: model,
      reason: 'restart-scale-changed',
    });
  }

  /**
   * Design §6 cases 1, 2 and 4 (ISSUE-726, ISSUE-727): no record can carry
   * these pending units on this request — the mount has no compaction seam at
   * setup, the compaction model differed and the session stands down
   * (`compaction-model-differs`, no more asks), or the record failed and no
   * ask is due (`window-failed`; a landing ends that lane). Every pending unit
   * applies on the request at its address, from its verdict on. The check
   * is by address only (ADR-0089 decision 2): the bytes are read back at the
   * one address the unit banks, and a unit whose bytes changed there
   * (`unit-changed`) or whose address is gone (`no-longer-visible`) is named
   * and never touched — a later call carrying the same arguments text stands
   * at a different address and is never searched for. Under a
   * `reasoning_content` refusal a reasoning unit applies no removal on a
   * request, by name (design §3). The removal splices the caller's own array
   * in place, the port's one-splice pattern; untouched messages keep reference
   * equality (ISSUE-720). Returns true when at least one unit applied, so the
   * caller re-derives the shipped snapshot. Never throws into the request
   * path: the fold is pure, the journal is the only effect beside the splice.
   */
  function applyWindowFallbackOnRequest(
    entry: OpencodeSessionEntry, messages: readonly OpencodeMessage[],
    requestKind: 'step' | OpencodeRequestOnlyKind,
  ): boolean {
    const laneCase = sessionCompact === undefined ? 'no-seam'
      : entry.windowAsk.stoodDown ? 'compaction-model-differs'
      : entry.windowFailed ? 'window-failed' : null;
    if (laneCase === null || entry.windowPending.length === 0) return false;
    const removals = entry.windowPending.map(unit => ({ unit, label: unit.label ?? null }));
    const result = applyWindowUnitRemovals(messages, removals,
      { sessionId: entry.sessionId,
        ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}) });
    /**
     * ISSUE-925: an applied reasoning unit is a removal with no record to carry
     * its receipt, so the request ships the same receipt line the record lane's
     * window writes (window.ts). The line ends on its recall id, so the model
     * can restore the bytes; without it that id lived only in the journal.
     */
    const withReceipts = insertReasoningReceipts(result.messages, removals,
      result.outcomes, entry.sessionId);
    if (withReceipts !== messages) {
      // The caller's array, by reference: the host reads this same object back
      // after the hook, so the removal lands by one splice, as `commit()` does.
      (messages as OpencodeMessage[]).splice(0, messages.length, ...withReceipts);
    }
    let applied = 0; let missing = 0; let changed = 0; let reasoningRefused = 0;
    let keepDeleted = false;
    for (const [unitId, outcome] of result.outcomes) {
      if (outcome.kind === 'applied') {
        applied += 1;
        /**
         * ISSUE-1004 / ADR-0101 decision 4: a unit this fallback applied stops
         * being kept. A scope unit's removal travels `document.withheld`, never
         * `document.removals`, so this is the site that deletes its keep row.
         */
        keepDeleted = entry.keptUnits.delete(unitId) || keepDeleted;
      } else if (outcome.kind === 'no-longer-visible') missing += 1;
      else if (outcome.kind === 'unit-changed') changed += 1;
      else reasoningRefused += 1;
    }
    if (keepDeleted) entry.persistAskState();
    journal('window-unavailable', { sessionId: entry.sessionId, requestKind, case: laneCase,
      units: entry.windowPending.length, applied, missing, changed,
      ...(reasoningRefused > 0 ? { reasoningRefused } : {}),
      // The per-unit fields are the bench reader's contract (`fallbackAppliedOf`,
      // ISSUE-767): the recall id and the byte length of each unit, through the
      // same writer the landed line uses.
      ...windowFallbackUnitFields(entry.windowPending) });
    return applied > 0;
  }

  /**
   * Design §6 case 3 (ISSUE-727): a landed unit whose original bytes stand at
   * their address in this request's array — the host did not replay the
   * record's window (a model switch or a host change). The bytes leave that
   * request. On a primary request (`step`) the unit also returns to pending —
   * it is moved, never banked again (the ISSUE-754 finding: a re-prepare at a
   * new base revision the ledger refuses) — and the record ask's own trigger
   * then decides: a new record only when the session's model changed. On a
   * `compaction` or `generate` request (built from raw rows, so the bytes
   * return on every ask) the bytes leave that request only: the unit stays
   * landed, returns nothing to pending, and asks nothing. A unit whose bytes
   * do not stand at the address is left alone — no line, no state move. The
   * fold splices and journals exactly like the pending fallback. `landedBefore`
   * narrows the fold to units landed before this firing started: a record the
   * firing's own landing settle just landed gets its window replay's next
   * request first (design §2 item 8), so the one request a lagging row raced
   * is not read as the host refusing the window. `null` folds every landed
   * unit. Returns the units it caught; an empty array means the case was not
   * seen.
   */
  function applyLandedWindowFallbackOnRequest(
    entry: OpencodeSessionEntry, messages: readonly OpencodeMessage[],
    requestKind: 'step' | OpencodeRequestOnlyKind,
    landedBefore: ReadonlySet<string> | null = null,
  ): readonly PendingWindowUnit[] {
    const candidates = landedBefore === null ? entry.windowLanded
      : entry.windowLanded.filter(unit => landedBefore.has(unit.unitId));
    if (candidates.length === 0) return [];
    const result = applyWindowUnitRemovals(messages,
      candidates.map(unit => ({ unit, label: unit.label ?? null })),
      { sessionId: entry.sessionId,
        ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}) });
    const caught: PendingWindowUnit[] = [];
    for (const [unitId, outcome] of result.outcomes) {
      if (outcome.kind !== 'applied') continue;
      const unit = entry.windowLanded.find(candidate => candidate.unitId === unitId);
      if (unit !== undefined) caught.push(unit);
    }
    if (caught.length === 0) return [];
    if (result.messages !== messages) {
      (messages as OpencodeMessage[]).splice(0, messages.length, ...result.messages);
    }
    const returnedToPending = requestKind === 'step';
    if (returnedToPending) {
      const caughtIds = new Set(caught.map(unit => unit.unitId));
      entry.windowPending.push(...caught);
      entry.windowLanded = entry.windowLanded.filter(unit => !caughtIds.has(unit.unitId));
      // ISSUE-1080: the durable landed fact follows the removal, so a restart
      // cannot read a caught unit as landed again when its next record has
      // not landed yet.
      entry.persistAskState();
    }
    journal('window-not-replayed', { sessionId: entry.sessionId, requestKind,
      returnedToPending, units: caught.length,
      // The same per-unit fields as the landed line (ISSUE-767), for the units
      // the host did not replay the window for.
      ...windowFallbackUnitFields(caught) });
    return caught;
  }

  /**
   * ADR-0095 / ADR-0091 (design §1): the assistant message ids whose reasoning
   * block an earlier T1 removed. A stripped block still counts toward the
   * ladder's `keepReasoningTurns`, so the T2/T3 cut keeps recent turns whose
   * reasoning left the request. Read off the record lane's pending and landed
   * units by their reasoning node id (`oc:<session>:reason:<messageKey>`); a
   * positional key names no host message id and adds nothing.
   */
  function reasoningMessageIdsOf(
    entry: OpencodeSessionEntry,
  ): ReadonlySet<string> | undefined {
    const prefix = `${OPENCODE_NODE_PREFIX}:${entry.sessionId}:reason:`;
    const ids = new Set<string>();
    for (const unit of [...entry.windowPending, ...entry.windowLanded]) {
      if (unit.kind !== 'assistant-reasoning') continue;
      if (!unit.nodeId.startsWith(prefix)) continue;
      const key = unit.nodeId.slice(prefix.length);
      if (key.length === 0 || key.startsWith('pos:')) continue;
      ids.add(key);
    }
    return ids.size === 0 ? undefined : ids;
  }

  /**
   * ADR-0095 (design §4.6): the T3 prefix build's `session.generate` call,
   * wrapped by the ask's existing deadline and interrupt seam — never a new
   * timeout constant. A timeout, a mid-flight close and a host interrupt all
   * end the wait with a named error, which `runOpencodeT3Summary` journals as
   * `generate-error`; teardown drains the in-flight transform bounded by the
   * declared deadline (or the close signal when the deadline is off), so
   * `mount.close()` never hangs on a T3 call the host abandoned.
   */
  async function callT3Generate(
    entry: OpencodeSessionEntry, prompt: string,
  ): Promise<OpencodeGenerateOutput> {
    const generate = options.askGenerate;
    if (generate === undefined) {
      throw new Error('cremator: the T3 summary needs the host session.generate seam');
    }
    let signalInterrupt: () => void = () => {};
    const interrupted = new Promise<void>((resolve) => { signalInterrupt = resolve; });
    const onInterrupt = (_reason: string): void => { signalInterrupt(); };
    entry.askInterrupts.add(onInterrupt);
    try {
      const call = generate({ sessionID: entry.sessionId, prompt });
      /**
       * ISSUE-887: a timed-out or interrupted T3 call still lives in the host
       * and can end a step after `t3InFlight` clears. It is counted exactly as
       * `askOnce` counts an abandoned ask — with the same consumed-token
       * settlement — so its late unstated row stays in the ask lane and never
       * consumes a main `pendingEstimates` entry.
       */
      const abandon = (): void => {
        entry.abandonedAsks += 1;
        const settled = (): void => {
          if (entry.abandonedAsksConsumed > 0) entry.abandonedAsksConsumed -= 1;
          else entry.abandonedAsks -= 1;
        };
        void call.then(settled, settled);
      };
      const race = await askWithinDeadline(call, askTimeoutMs, closed, interrupted);
      switch (race.status) {
        case 'answered': return race.value;
        case 'rejected': throw race.error;
        case 'timeout':
          abandon();
          throw new Error(`the T3 summary produced no reply within ${String(askTimeoutMs)} ms`);
        case 'closed':
          throw new Error('the mount closed while the T3 summary ran');
        case 'interrupted':
          abandon();
          throw new Error('the session was interrupted while the T3 summary ran');
        default: throw new Error('the T3 summary did not answer');
      }
    } finally {
      entry.askInterrupts.delete(onInterrupt);
    }
  }

  /**
   * ISSUE-932 / ISSUE-1067: the durable tier records no longer anchor the raw
   * history — a host compaction landed with no event this process counted, or
   * another server rewrote the session. Keeping the records would refuse on
   * every later request with the ladder off for the rest of the session, so a
   * refusal that cannot heal is treated as a cold boundary: the fold, summaries
   * and keeps clear, the latch re-arms, and the cold write is journalled. Both
   * unhealable refusals (`tier-anchor-moved`, and `invalid-span` whose anchors
   * still match but whose span count does not) take this path; a later request
   * replays the empty state and the ladder resumes. ISSUE-915: the rewrite
   * also invalidates the recorded turn ordinals, so the mount's turn-end fact
   * and the port's retained copy clear exactly as the native reset clears them.
   */
  function coldTierBoundary(entry: OpencodeSessionEntry, reason: string): void {
    entry.pruneTrigger.noteColdBoundary();
    entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
    entry.keptUnits.clear();
    entry.persistAskState();
    entry.completedThroughTurnOrdinal = null;
    entry.port.clearCompletedTurnFact?.();
    journal('tier-cold-boundary', { sessionId: entry.sessionId, reason });
  }

  /**
   * One request: the messages the host is about to send. The stage is committed
   * by the port onto the caller's own array; nothing staged means no write.
   *
   * Order (dsh's, adapted to this host): the at-rest pass, its commit, then the
   * prune pass. The prune pass tables the array
   * the at-rest pass left, which is the array the host will send; its L1,
   * dedupe and judged removals land through one `{kind: 'prune'}` event.
   *
   * `context` is the same hook payload's fixed prefix (`system` and `tools`).
   * The pre-first-usage depth fallback measures the WHOLE request with it; a
   * caller that passes nothing gets a transcript-only reading, and the journal
   * says `content` rather than claiming the whole request.
   */
  async function transformStep(
    sessionId: string, messages: readonly OpencodeMessage[],
    context: Pick<OpencodeSessionContext, 'system' | 'tools' | 'model'> | null = null,
  ): Promise<void> {
    // ISSUE-420: a callback the host kept after cleanup does nothing.
    if (closing) return;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      journal('transform', { reason: 'no-session' });
      return;
    }
    // ISSUE-407: the host's own context hook is the one genuine lifecycle
    // opener, so it may reopen an id it released; every other lane is refused.
    const entry = await sessionFor(sessionId, true);
    if (entry === null) return;
    /**
     * ADR-0074: a request-only apply (a compaction summary or the ask's own
     * generate request) holds the shared port while it stages and commits. Wait
     * for it here, before this transform observes anything, so the two lanes
     * never both hold a stage on one port. The promise settles in that lane's
     * `finally` and never rejects.
     */
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch { /* the lane settles, never rejects */ }
    }
    /**
     * ISSUE-432 / ISSUE-917: observe the request's model before the skip
     * returns below. A switch made while an ask, a T3 summary or an abandoned
     * generate request re-enters this hook is named on THIS firing, not one
     * boundary late. The observation has its own fail-open block: a throw from
     * the resolver is journalled and the hook continues exactly as it would
     * have without the observation.
     */
    try {
      await observeModel(entry, context?.model);
    } catch (error) {
      journal('transform-error', { sessionId,
        message: error instanceof Error ? error.message : String(error) });
    }
    // ISSUE-1441: this is the first boundary in this process, so the restored
    // baseline is judged against the window and model now in force before it
    // prices anything.
    revalidateRestoredBaseline(entry);
    /**
     * A host whose transient `session.generate` request re-enters this hook
     * must not run an at-rest or prune pass over the generate request's array:
     * that array is not the turn's context, and the ask that owns the transient
     * call still holds the main array. One ask is in flight; nothing else here
     * may stack on it.
     */
    if (entry.askInFlight) {
      journal('transform', { sessionId, reason: 'ask-in-flight' });
      return;
    }
    /**
     * ADR-0095 (design §5): the ladder's own T3 `session.generate` request can
     * re-enter this hook too. While it is in flight the outgoing array is that
     * request's prefix, not the turn's context, so no pass may run over it.
     */
    if (entry.t3InFlight !== null) {
      journal('transform', { sessionId, reason: 't3-in-flight' });
      return;
    }
    /**
     * ISSUE-421: the timeout cleared `askInFlight` while the host call still
     * lives, so the abandoned request's own context hook can reach here. Its
     * identity is the ask prompt, which survives the timeout: a hook that is
     * exactly one user message carrying that prompt is the generate request,
     * never the turn's context. It is skipped before `lastMessages` is
     * overwritten, so no at-rest pass runs and no second ask can fire over it.
     */
    const abandonedPrompt = abandonedAskPrompt(entry, messages);
    if (abandonedPrompt !== null) {
      journal('ask-abandoned', { sessionId, promptSha256: abandonedPrompt,
        messageCount: messages.length, reason: 'ask-request' });
      return;
    }
    /**
     * ADR-0095 (design §5): the T3 prefix must describe the array the LAST
     * request shipped — the surface the model saw. The compaction hook reads
     * `entry.lastMessages`; this assignment re-points it at this turn's array,
     * which in tiered mode the finally keeps as the shipped copy.
     */
    entry.lastMessages = messages;
    entry.lastPrefix = requestPrefixOf(context ?? {});
    const prefix = entry.lastPrefix;
    entry.stepAskFired = false;
    entry.queueArmedThisStep = false;
    // The previous request's shipped nodes are this turn's eligibility; nothing
    // that first appears in this array is tableable or applicable yet.
    promoteShippedNodes(entry);
    /**
     * The turn-end fact an idle recorded travels with every observe this
     * transform makes; the port keeps it for later snapshots too. Null before
     * the first idle leaves the projection's `currentTurn - 1` default in
     * place. The snapshot takes `min(currentTurn, max(fact, currentTurn - 1))`,
     * so the fact can raise the completed-through ordinal but never past the
     * rebuilt array's current turn (a truncated or compacted rebuild can carry
     * fewer turns than the fact names).
     */
    const observeRequest = (array: readonly OpencodeMessage[]): SessionSnapshot =>
      entry.port.observe(array, entry.completedThroughTurnOrdinal === null
        ? {} : { completedThroughTurnOrdinal: entry.completedThroughTurnOrdinal });
    /**
     * ADR-0076: the revision the array that ships carries. The save below names
     * it, and a failed pass (null) still saves the request, because the host
     * ships it unmodified.
     */
    let shippedRevision: string | null = null;
    try {
      /**
       * ADR-0095 (design §4.1–§4.6): the tiered ladder, before the at-rest pass.
       * Replay first — the durable fold and summaries are grafted onto the
       * host's rebuilt array by verified anchors, idempotently — then the
       * ladder measures and observes the trigger ONCE; a crossing is a
       * request-time tier 1, and T2 / T3 run only at the host compaction hook
       * (ADR-0099 decision 6, ADR-0103). A replay the anchors refuse refuses
       * the ladder whole: the request ships raw and the ladder observes
       * nothing. A replay splice re-renders before the at-rest pass, so the
       * observation below describes the array that ships.
       */
      let tierOutcome: TierBoundaryOutcome | null = null;
      if (tiered !== null) {
        const replay = replayTierState(messages, entry.tiers);
        let ladderRefused = false;
        if (!replay.ok) {
          ladderRefused = true;
          journal('tier-replay-refused', {
            sessionId, reason: replay.reason, detail: replay.detail,
          });
          /**
           * ISSUE-932 / ISSUE-1067: a refusal whose record can never match a
           * later request cannot heal. `tier-anchor-moved` (an anchor is gone
           * or moved) and `invalid-span` (both anchors match but the raw count
           * between them does not) both describe a surface the host no longer
           * serves, so every later request would refuse and the ladder would
           * stay off for the rest of the session. Clear them as a cold
           * boundary; this request still ships raw, the next one resumes on the
           * fresh state.
           */
          if (replay.reason === 'tier-anchor-moved' || replay.reason === 'invalid-span') {
            coldTierBoundary(entry, replay.reason);
          }
        } else if (replay.applied) {
          (messages as OpencodeMessage[]).splice(0, messages.length, ...replay.messages);
        }
        if (!ladderRefused) {
          if (entry.deferredApply) {
            /**
             * ADR-0095 (design §4.4): a pending idle/command verdict applies on
             * THIS request, so the array still carries the bytes that apply will
             * remove. The ladder observes nothing here (`tier-deferred`); its
             * trigger reading would consume a crossing for a surface that is
             * about to change.
             */
            journal('tier-deferred', { sessionId,
              reason: 'a deferred apply is this pass; the ladder observes nothing until it '
                + 'settles' });
          } else {
            const wire = tierWireFields(entry.meter.latest(), entry.tiers.liveRevision);
            const queuedBeforeBoundary = entry.tiers.trigger.t2Queued;
            let observedAtLine = false;
            const outcome = await evaluateAndApplyTierBoundary({
              sessionId,
              messages: messages as OpencodeMessage[],
              tiers: entry.tiers,
              windowTokens: entry.windowTokens,
              pruneTrigger: entry.pruneTrigger,
              wireTokens: wire.wireTokens,
              ...(wire.wireRowStale === true ? { wireRowStale: true } : {}),
              wireLocalEstimate: entry.lastShippedLocalEstimate,
              currentRevision: entry.lastShippedRevision,
              persistTiers: (next) => {
                if (!entry.tiers.trigger.t2Queued && next.trigger.t2Queued) {
                  entry.queueArmedThisStep = true;
                  /**
                   * ADR-0105 decision 3 / ISSUE-1173: mark the fresh arm in
                   * the same durable write that records the queue, so a crash
                   * or a restart cannot restore a queued tier 2 that no hook
                   * is allowed to serve. Mutating `next` keeps the boundary's
                   * own returned snapshot (and therefore `outcome.tiers`)
                   * carrying the marker.
                   */
                  (next as { t2ArmUnserved?: boolean }).t2ArmUnserved = true;
                }
                entry.tiers = next;
                entry.persistTierState();
              },
              journal: (kind, fields) => {
                /** A reading at or above the line is the host point due. */
                if (kind === 'prune-threshold'
                  && fields['t2Queued'] === true
                  && typeof fields['estimatedTokens'] === 'number'
                  && typeof fields['skipAt'] === 'number'
                  && fields['estimatedTokens'] >= fields['skipAt']) {
                  observedAtLine = true;
                }
                journal(kind as OpencodeJournalKind, fields);
              },
            });
            if ((!queuedBeforeBoundary || observedAtLine)
              && outcome.tiers.trigger.t2Queued) {
              entry.queueArmedThisStep = true;
              if (outcome.tiers.t2ArmUnserved !== true) {
                entry.tiers = { ...outcome.tiers, t2ArmUnserved: true };
                entry.persistTierState();
              } else {
                entry.tiers = outcome.tiers;
              }
            } else {
              entry.tiers = outcome.tiers;
            }
            tierOutcome = outcome;
            /**
             * ISSUE-915: a splice replaces at least one raw turn, so the
             * turn ordinals of the array rebuilt from it no longer match the
             * turn-end fact an idle recorded before the splice. Left standing,
             * the snapshot clamp raises that fact to the post-splice current
             * turn — the LIVE turn — and the closed-episode lane evicts that
             * turn's error and miss bodies. Clear the mount's copy and the
             * port's retained copy, exactly as a native compaction does
             * (ISSUE-362, ISSUE-496); the next projection falls back to its own
             * `currentTurn - 1`.
             */
            if (outcome.spliced) {
              entry.completedThroughTurnOrdinal = null;
              entry.port.clearCompletedTurnFact?.();
            }
          }
        }
      }
      /**
       * ISSUE-1355: a written fold's own reading owes the paid summary, and this
       * request is where it is bought. The boundary above read
       * `tierThreePending` off the observation that consumed the fold's
       * post-splice baseline and named the reading; the summary is spliced
       * before the at-rest pass, so every later step of this transform and the
       * array that ships see the surface the trigger priced.
       */
      if (tierOutcome !== null && tierOutcome.owedSummary !== null) {
        await summarizeOwedAtRequest(entry, messages as OpencodeMessage[],
          tierOutcome.owedSummary);
      }
      let observed = observeRequest(messages);
      // The event id names the request's content and how many times that content
      // has already been rewritten. This host rebuilds every request from its own
      // store (`rewriteHistory: false`), so the ledger's applied count at that
      // revision is the durable fact that separates a flushed rewrite from a
      // fresh request.
      const rewrites = await appliedRewritesAt(entry.ledger, sessionId, observed.revision);
      const eventId = opencodeStepEventId(sessionId, observed.revision, rewrites);
      const result = await entry.engine.process({ kind: 'at-rest', eventId, reason: 'step' });
      const refusal = entry.port.refusal?.() ?? null;
      const engineCommitted = result.committed === true;
      let committed = engineCommitted || entry.port.commit();
      const commitKind = entry.port.lastCommitKind?.() ?? null;
      journal('commit', { sessionId, eventId, committed,
        ...(committed && commitKind === 'cleanup' ? { reason: 'cleanup' } : {}) });
      journal('at-rest', { sessionId, eventId, reason: 'step',
        status: result.status === 'applied' && !engineCommitted ? 'staged' : result.status,
        intentId: result.intentId,
        issues: result.validation?.ok === false ? result.validation.issues : [],
        ...(refusal === null ? {} : { refusal: {
          code: refusal.code, reason: refusal.reason, detail: refusal.detail,
        } }),
      });
      // ISSUE-495: the at-rest pass's own `applied` row is durable from here.
      if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
      /**
       * ISSUE-1098: an at-rest pass that removed bytes invalidates the parked
       * host row (ISSUE-816's rule; the dsh drop at `src/plugin.ts:6600-6608`).
       * The row names the surface before the removal, and this boundary's
       * single-tier depth reading below would take it as the depth the pass
       * left. A seal-only apply removes no bytes, so the host row stays the
       * bar's steady-state source (ISSUE-092).
       */
      if (result.status === 'applied' && (result.removedBytes ?? 0) > 0) {
        entry.meterRowStale = true;
      }
      /**
       * The landed units this firing started with: its own landing settle may
       * land more mid-firing, and those wait for their window replay's next
       * request before case 3 reads them (ISSUE-727).
       */
      const landedBefore = new Set(entry.windowLanded.map(unit => unit.unitId));
      /**
       * The prune pass: the depth reading, the table when the latch crossed,
       * and the document. L1 and the dedupe run on every rebuild while their
       * removals are banked or a stored verdict exists, because the host
       * discards the rewritten array and the removals must stay in effect
       * (`rewriteHistory: false`).
       */
      if (askGrammar !== undefined) {
        /**
         * ISSUE-423: a host compaction landed between the ask that stored these
         * verdicts and this apply. The array they describe was rewritten, so
         * applying them would record receipts for the pre-ask array. They are
         * dropped by name and their units released; the banked ledger index
         * still re-applies any removal an earlier apply already landed.
         * ISSUE-814 (ISSUE-509): an APPLIED partial removal is not dropped.
         * Only its retained verdict re-emits the lines it kept, so dropping it
         * would put the whole body back on the next request. It stays, and the
         * line-level removal keeps applying. Whole-unit verdicts are dropped
         * as before: the ledger re-applies a whole unit itself.
         */
        if (entry.askVerdicts.size > 0 && entry.verdictGeneration !== null
          && entry.verdictGeneration !== entry.hostCompactionGeneration) {
          const verdictGeneration = entry.verdictGeneration;
          const appliedPartial = appliedPartialVerdictUnitIds(
            entry, appliedPartialNodeIds(entry));
          const droppedUnits = [...entry.askVerdicts.keys()]
            .filter(unitId => !appliedPartial.has(unitId));
          for (const unitId of droppedUnits) {
            entry.askVerdicts.delete(unitId);
            entry.askedUnitIds.delete(unitId);
            entry.retriedUnitIds.delete(unitId);
            entry.refusedRetriedUnitIds.delete(unitId);
          }
          entry.verdictGeneration = null;
          if (droppedUnits.length > 0) {
            journal('compaction-stale', { sessionId,
              generation: entry.hostCompactionGeneration, verdictGeneration,
              unitIds: droppedUnits, count: droppedUnits.length,
              reason: 'a host compaction landed between the ask and its apply, so the stored '
                + 'verdicts name an array that no longer exists; no receipt is recorded for it' });
          }
        }
        /**
         * A stored `forgetall` from an idle or `/cremate` fire applies in this
         * transform. That pass is not complete until the apply, and the array
         * observed here still carries the bytes it will remove, so this
         * transform must not let the old latch consume the pre-apply reading as
         * the pass's baseline: the observation is suppressed. When the apply
         * removed bytes the baseline is left pending, and the next transform's
         * first host reading consumes it (ADR-0050; audit 1 and the re-audit).
         * A deferred apply that removed nothing resets nothing.
         */
        const deferred = entry.deferredApply;
        const post = observeRequest(messages);
        const crossed = deferred
          ? false
          /**
           * ADR-0095 (design §3, §4.7): the ladder is the only caller of the
           * trigger's tiered observation, so the classic depth reading never
           * runs beside it — a T2/T3 decision must never read as a T1 crossing
           * and no T2->T3 double-fire is possible. A tiered pass that could not
           * take a reading (no window, un-anchored array) crosses nothing.
           */
          : (tiered !== null
            ? tierOutcome?.t1Crossed === true
            : (entry.pruneTrigger.enabled ? observeDepth(entry, post, prefix) : true));
        /**
         * A seeded applied-plan row means a prior process banked a removal the
         * host's rebuilt array still carries; the pass must run below the bar so
         * that removal stays in effect (ISSUE-300 item 6). A deferred idle or
         * command verdict needs the same pass even when the suppressed
         * observation did not cross.
         */
        const needPass = deferred || crossed || entry.askVerdicts.size > 0
          || entry.passRemovalsApplied || entry.appliedPlans.size > 0;
        let batch: OpencodeAskBatch | null = null;
        let buildThrew = false;
        if (needPass) {
          entry.passRound += 1;
          try {
            batch = buildOpencodeAskBatch({
              sessionId,
              messages,
              port: entry.port,
              seenNodeIds: entry.seenNodeIds,
              askedUnitIds: entry.askedUnitIds,
              round: entry.passRound,
              classes: entry.dedupeClasses,
              ...(entry.askScope === undefined ? {} : { scope: entry.askScope }),
              appliedPlans: entry.appliedPlans,
              // ISSUE-509: the session's first table ask states 70 percent, every
              // later one 40. The count is durable, so a resumed segment states 40.
              firstTrigger: entry.askFires === 0,
            });
          } catch (error) {
            buildThrew = true;
            journal('ask-error', { sessionId, origin: 'step', stage: 'rows',
              message: error instanceof Error ? error.message : String(error) });
          }
        }
        let answers: ReadonlyMap<UnitId, WireAnswer> = new Map();
        if (crossed) {
          // ISSUE-447: read the same health the prune apply checks, before the
          // host is paid. A standdown is not a pass: it is named, sends
          // nothing, and leaves the crossing live for a healthier later read.
          // With the ask off there is no send to gate, so no read is made.
          const standdown = askGrammar === undefined
            ? null : await opencodeAskStanddown(entry.ledger, entry.sessionId);
          let outcome: AskOutcome = 'no-table';
          if (standdown !== null) {
            journalAskStanddown(entry, 'step', standdown);
          } else if (batch !== null && batch.prompt !== null) {
            const sent = await askPass(entry, 'step', batch);
            outcome = sent.outcome;
            answers = sent.answers;
            entry.stepAskFired = outcome === 'fired';
            if (entry.stepAskFired) entry.queueArmedThisStep = true;
          } else if (unitClaimSuppressed(batch)) {
            outcome = 'claimed-unit';
          }
          // ISSUE-431: a crossing with nothing tableable is named as its own
          // outcome, so "fired with nothing eligible" is not indistinguishable
          // from an ask the mount suppressed. ISSUE-468: a refusal by the claim
          // guard is named as the suppression it is, not as an empty crossing.
          // A build that threw already has its own ask-error line.
          if (standdown === null && !buildThrew) {
            if (outcome === 'no-table') {
              journal('prune-outcome', { sessionId, origin: 'step', outcome: 'no-eligible',
                reason: 'the depth crossing held no tableable unit; no ask was sent and none '
                  + 'was suppressed' });
            } else if (outcome === 'claimed-unit') {
              journal('prune-outcome', { sessionId, origin: 'step', outcome,
                claims: batch?.dropped.asked ?? 0,
                reason: 'the depth crossing held a tableable unit, but no row survived the '
                  + 'durable unit claim' });
            } else if (outcome === 'claimed-revision' || outcome === 'ask-in-flight') {
              journal('prune-outcome', { sessionId, origin: 'step', outcome,
                reason: 'the depth crossing held a tableable unit, but the ask was suppressed '
                  + (outcome === 'claimed-revision'
                    ? 'by a durable revision claim'
                    : 'by an ask already in flight for this session') });
            }
          }
          /**
           * A pass DID something when it sent a table (whether the reply was
           * readable or the call failed): the next reading is its post-removal
           * surface. A crossing with nothing eligible was not a pass: the
           * crossing is not consumed, so the next above-bar reading fires — the
           * seen rule can no longer eat the first crossing (ISSUE-300 item 11).
           * A build that THREW is the same: it read nothing and removed nothing,
           * so the crossing stays live even with a non-empty seen set
           * (ISSUE-359).
           */
          if (entry.pruneTrigger.enabled) {
            // ISSUE-447: a standdown paid nothing and applied nothing, so it is
            // skipped like a zero-eligible crossing; the next above-bar reading
            // must still fire once the ledger is healthy. ISSUE-468: a named
            // claim or in-flight refusal takes the same latch path `no-table`
            // took before it was named, so this fix changes no timing.
            const noSend = outcome === 'no-table' || outcome === 'claimed-revision'
              || outcome === 'claimed-unit' || outcome === 'ask-in-flight';
            if (noSend
              && (entry.seenNodeIds.size === 0 || buildThrew || standdown !== null)) {
              entry.pruneTrigger.notePassSkipped();
            } else if (tiered !== null && tierOutcome?.t1Crossed === true) {
              // ADR-0095 (design §4.7): a T1 pass completed. The next reading is
              // its post-removal baseline, which tests the 45 percent soft line
              // for a T2 escalation; `notePassCompleted` would report an
              // ordinary pass instead.
              entry.pruneTrigger.noteT1Completed();
              // ISSUE-1099: a pass that ended drops the row it read (ISSUE-816's
              // rule; dsh's pass-finally drop at `src/plugin.ts:5969-5977`), so
              // the next observation falls back to the reduced surface.
              entry.meterRowStale = true;
            } else {
              entry.pruneTrigger.notePassCompleted();
              entry.meterRowStale = true;
            }
          }
        }
        let deferredRemoved = false;
        // The pending units this firing banked (ADR-0089 decision 1): the one
        // ask trigger beside a model change. Filled by the apply's `onWithheld`.
        const bankedThisFiring: PendingWindowUnit[] = [];
        if (batch !== null) {
          const snap = observeRequest(messages);
          /**
           * ADR-0089 decision 6 (ISSUE-725): an `ended` whose row could not be
           * read back as ours leaves the state `requested`; the next `context`
           * firing reads the row again before anything else (design §2 item 8).
           * ISSUE-753 (a): that read-back is the firing's first step — above
           * the apply and the banking — so a unit banked in this firing is
           * never named by the record's landed line: the landing moves only
           * what the record's window carried.
           * A `landed` verdict here journals the same `window-applied`/
           * `window-unchanged` line the event path would have; a `host`,
           * `running` or `unconfirmed` verdict leaves the state as it stands
           * (ISSUE-814: no `ended` is at hand here, so a landed row lands
           * whatever stands above it).
           */
          // ISSUE-423: the apply window. A compaction that ends while this
          // apply runs defers its latch re-arm instead of clearing the baseline
          // the apply is still measuring against.
          /**
           * ISSUE-1430 / ADR-0141: the window record's landing belongs to the
           * same mutating lane as the apply. Publishing the apply lifetime
           * before the landing lets a host compaction point that lands while
           * our ask is in flight wait for the whole lane, not just the generate
           * call.
           */
          let settleApply: () => void = () => {};
          entry.applyInFlight = true;
          entry.applySettled = new Promise<void>((resolve) => { settleApply = resolve; });
          try {
            if (entry.windowAsk.recordId !== null) {
              try {
                await settleWindowRecordLanding(entry);
              } catch (error) {
                journal('ask-error', { sessionId, origin: 'step', stage: 'window-landing',
                  message: error instanceof Error ? error.message : String(error) });
              }
            }
            deferredRemoved = await applyOpencodeAskVerdicts({
              entry, messages, snapshot: snap, plan: batch.plan, answers,
              bankedRows: batch.bankedRows,
              window: entry.windowTokens
                ?? Math.max(1, estimateRequestTokens(estimateMeter, snap, prefix)),
              hostWindow: entry.windowTokens,
              journal,
              // ADR-0088 (ISSUE-719): each withheld `forgetall` on the two
              // scope kinds is banked as a pending unit with its exact bytes,
              // read from this fire's own snapshot. The reasoning kind's flag
              // rides in once the host's `session.step.failed` event sees a
              // refusal naming `reasoning_content` (ISSUE-848, ADR-0088).
              onWithheld: async (outcome) => {
                // The merge re-emits every stored withheld verdict on each
                // rebuilt request (`wanted` carries `entry.askVerdicts`). A
                // verdict whose unit is already pending banks no second copy:
                // the ledger commits one intent per unit and bytes, and a
                // re-prepare at a new base revision would conflict — and an
                // aborted prepare would take the genuinely new units down
                // with it. A landed unit is equally never banked again
                // (ISSUE-754 finding): its stored verdict re-emits as a no-op
                // until the apply's strike drop releases it. Only what is new
                // banks here; it is also the one ask trigger beside a model
                // change (design §2 item 3).
                const fresh = outcome.withheld.filter(verdict => !entry.windowPending
                  .some(unit => unit.unitId === verdict.unitId)
                  && !entry.windowLanded.some(unit => unit.unitId === verdict.unitId));
                if (fresh.length === 0) return;
                const banked = await preparePendingWindowUnits({
                  sessionId, ledger: entry.ledger, baseRevision: snap.revision,
                  nowMs: clock.nowMs,
                  withheld: fresh, answers: outcome.answers, units: outcome.units,
                  scopeNodes: snap.scopeNodes, journal,
                  ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}),
                });
                entry.windowPending.push(...banked);
                bankedThisFiring.push(...banked);
              },
              // ADR-0073: the applied removals are published from inside the
              // apply, so a menu part hears about them exactly when the engine
              // landed them, and only for removals new to this apply.
              onApplied: ({ removals, bytes, wholeBytes, keptLines, droppedLines }) => {
                // ISSUE-1170: the pass's engine removed bytes are tier 1's raw
                // contribution; generated bytes have no carrier component.
                entry.addCrematedBytes(t1CrematedDelta(bytes));
                emitRpcEvent(CREMATE_RPC_EVENT_APPLIED, {
                  [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
                  [CREMATE_RPC_FIELD_REMOVALS]: removals,
                  // ISSUE-1361: the card's byte figure covers whole-unit
                  // removals only; a partial keep's share rides the line counts.
                  [CREMATE_RPC_FIELD_BYTES]: wholeBytes ?? bytes,
                  ...(keptLines === undefined || droppedLines === undefined ? {} : {
                    [CREMATE_RPC_FIELD_KEPT_LINES]: keptLines,
                    [CREMATE_RPC_FIELD_DROPPED_LINES]: droppedLines,
                  }),
                });
              },
            });
            committed = deferredRemoved || committed;
          } catch (error) {
            journal('ask-error', { sessionId, origin: 'step', stage: 'apply',
              message: error instanceof Error ? error.message : String(error) });
          } finally {
            entry.applyInFlight = false;
            entry.applySettled = null;
            settleApply();
            settleCompactionRearm(entry);
          }
          /**
           * ADR-0089 decision 1 (ISSUE-722): right after the verdicts are
           * read, the mount asks for one record with `delivery: "steer"` and a
           * new id, carrying every pending unit of the session. One firing
           * asks at most once; a unit that came back to pending is by itself
           * no reason to ask. `/cremate` and idle verdicts reach this ask
           * through the deferred apply at the next step transform, where they
           * are banked — the same path, one boundary later. A throw is
           * journaled and never fails the request.
           */
          if (entry.windowPending.length > 0) {
            try {
              const ask = await askWindowRecord({
                sessionId, model: modelKeyOf(entry.observedModel),
                pending: entry.windowPending, newlyBanked: bankedThisFiring,
                scopeNodes: snap.scopeNodes, state: entry.windowAsk,
                ...(sessionCompact === undefined ? {} : { sessionCompact }),
                newRecordId: mintRecordId, journal,
              });
              if (ask.closed.length > 0) {
                // A closed unit is not asked again (design §2 item 4). Its
                // stored verdict is already gone — the apply's row drop
                // removes the verdict of a unit the current plan no longer
                // cuts, which is every changed or missing address — so
                // dropping the pending unit here cannot resurrect on a later
                // rebuilt request, and the ledger's banked row stays
                // recallable.
                const closedIds = new Set(ask.closed.map(unit => unit.unitId));
                entry.windowPending = entry.windowPending
                  .filter(unit => !closedIds.has(unit.unitId));
              }
            } catch (error) {
              journal('ask-error', { sessionId, origin: 'step', stage: 'window-ask',
                message: error instanceof Error ? error.message : String(error) });
            }
          }
        }
        /**
         * The deferred pass (an idle or `/cremate` verdict applying here) is
         * complete when no stored verdict is left to apply. A failed apply
         * (thrown, or false with verdicts still stored) keeps the transform
         * deferred: the next request is still this pass's apply, not an ordinary
         * boundary, so its depth observation stays suppressed and the retry
         * happens before any baseline is taken.
         *
         * A completed deferred pass leaves the baseline pending: the next
         * transform's first HOST reading becomes `lastFireUsage`, on the same
         * meter the fire read. Any commit in the transform counts as removed
         * bytes — the at-rest lane can have taken the unit and left
         * the prune apply with nothing to do. Only a pass where no bytes left
         * the array and no commit happened keeps the fire reading, so the next
         * bar is measured from the actual fire, not a synthetic surface. A local
         * post-removal estimate is never installed (ISSUE-300 re-audit,
         * ADR-0050).
         */
        if (deferred) {
          const verdictsRemain = entry.askVerdicts.size > 0;
          /**
           * Exactly one retry. A throw and a false return with verdicts still
           * stored are the same failure: the first keeps `deferredApply` true
           * so the next transform is the retry. A second consecutive failure
           * drops the stored verdicts — applied ones kept for re-application
           * included; the banked index re-applies those — and releases their
           * units, because a persistent guard rejection must not suppress
           * every later depth observation for the session (ADR-0050: a pass
           * that throws re-arms).
           * The drop does not complete the pass: the latch keeps evaluating
           * from the fire reading.
           */
          /**
           * ISSUE-1071: a pass that banked a withheld unit made its progress
           * even when it removed no bytes; counting it as a failed apply would
           * drop the restored verdicts on the very transform that re-banked
           * them after a restart.
           */
          const failed = verdictsRemain && !deferredRemoved
            && bankedThisFiring.length === 0;
          let dropped = false;
          if (failed) {
            entry.deferredFailures += 1;
            if (entry.deferredFailures >= 2) {
              const droppedUnits = [...entry.askVerdicts.keys()];
              for (const unitId of droppedUnits) {
                entry.askVerdicts.delete(unitId);
                entry.askedUnitIds.delete(unitId);
                entry.retriedUnitIds.delete(unitId);
                entry.refusedRetriedUnitIds.delete(unitId);
              }
              entry.deferredApply = false;
              entry.deferredFailures = 0;
              entry.deferredT1Pass = false;
              dropped = true;
              journal('ask-error', {
                sessionId, origin: 'step', stage: 'deferred-drop',
                unitIds: droppedUnits,
                reason: 'two consecutive deferred applies failed; the stored verdicts are '
                  + 'dropped and their units released so the depth trigger resumes from the '
                  + 'fire reading; a verdict an earlier apply already landed stays banked in '
                  + 'the ledger and re-applies from there',
              });
            }
          } else {
            entry.deferredApply = false;
            entry.deferredFailures = 0;
          }
          if (!dropped && entry.pruneTrigger.enabled && (deferredRemoved || committed)) {
            // ISSUE-1000 (OpenCode half): a deferred apply that completes a
            // manual `/cremate` pass is that pass's completion, so in tiered
// mode it reports as a T1 pass and tests the T2 line.
            if (entry.deferredT1Pass && tiered !== null) {
              entry.pruneTrigger.noteT1Completed();
            } else {
              entry.pruneTrigger.notePassCompleted();
            }
            // ISSUE-1099: the completed deferred pass drops the row it read, the
            // same pass-end rule the step lane takes (ISSUE-816; the dsh drop at
            // `src/plugin.ts:5969-5977`).
            entry.meterRowStale = true;
            entry.deferredT1Pass = false;
          }
        } else if (batch !== null) {
          /**
           * ISSUE-431: a step-origin fire's apply follows the same
           * one-retry-then-drop policy as the deferred paths. Without this a
           * permanently failing apply keeps the verdicts stored, and every
           * later transform retries the same removal forever.
           */
          const verdictsRemain = entry.askVerdicts.size > 0;
          // ISSUE-1071: a banking pass is progress, not a failure (see the
          // deferred branch above); the same counter serves both lanes.
          if (verdictsRemain && !deferredRemoved && bankedThisFiring.length === 0) {
            entry.deferredFailures += 1;
            if (entry.deferredFailures >= 2) {
              const droppedUnits = [...entry.askVerdicts.keys()];
              for (const unitId of droppedUnits) {
                entry.askVerdicts.delete(unitId);
                entry.askedUnitIds.delete(unitId);
                entry.retriedUnitIds.delete(unitId);
                entry.refusedRetriedUnitIds.delete(unitId);
              }
              entry.deferredFailures = 0;
              journal('ask-error', {
                sessionId, origin: 'step', stage: 'deferred-drop',
                unitIds: droppedUnits,
                reason: 'two consecutive step applies failed; the stored verdicts are '
                  + 'dropped and their units released so they are not retried on every '
                  + 'later transform; a verdict an earlier apply already landed stays '
                  + 'banked in the ledger and re-applies from there',
              });
            }
          } else {
            entry.deferredFailures = 0;
          }
        }
        // ISSUE-409: any drop this pass made (a stale compaction, a deferred
        // give-up) is durable, so the next mount neither replays nor blocks.
        // ADR-0095 (design §4.7, §6): once the step's T1 pass has settled (or a
        // deferred pass completed), the durable trigger snapshot follows, and
        // `persistAskState` writes both facts in one atomic publish.
        // ISSUE-928: the latch is saved in single-tier mode too. The tiered path
        // carries the same snapshot in the atomic ask+tier write; a single-tier
        // mount keeps the two writes apart so a bad tier record cannot refuse
        // the ask identity's own write.
        entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
        if (tiered === null) entry.persistTierState();
        entry.persistAskState();
      }
      // Design §6 cases 1, 2 and 4 (ISSUE-726, ISSUE-727): on a session whose
      // record route cannot carry the pending units on this request (no seam,
      // stood down, or a failed record with no ask due) the pending units
      // apply here at their addresses — the host rebuilds every request, so
      // the standing verdict must be re-applied here even when no pass ran.
      // Case 3 (ISSUE-727) reads the landed units on the same request: bytes
      // standing at their address are the host not replaying the window; they
      // leave this request and return to pending.
      const fallbackApplied = applyWindowFallbackOnRequest(entry, messages, 'step');
      const replayApplied =
        applyLandedWindowFallbackOnRequest(entry, messages, 'step', landedBefore).length > 0;
      // The estimate belongs to the array that will actually ship: a commit or
      // a fallback changed it, so re-derive instead of describing the
      // pre-change bytes.
      const shipped: SessionSnapshot = committed || fallbackApplied || replayApplied
        ? observeRequest(messages) : await entry.port.snapshot();
      shippedRevision = shipped.revision;
      /**
       * ADR-0095 (design §4.8): the shipped revision is the one the next step
       * row's wire reading belongs to; `feedStepEnded` stamps it onto the tier
       * state. Nothing writes `tiers.liveRevision` here — the meter's latest
       * reading is still the PREVIOUS request's until that row arrives.
       */
      entry.lastShippedRevision = shipped.revision;
      /**
       * ADR-0095 (design §4.3): the wire reading this revision's step row will
       * produce divides by the local estimate of the array the meter measured.
       * Take it here, from the exact array that ships, so a later pass builds
       * its own estimate but never rewrites this denominator.
       */
      entry.lastShippedLocalEstimate = tiered === null
        ? null : estimateMessagesTokens(messages);
      // The array that ships is the request the model receives, so its nodes
      // become eligible at the next transform (ADR-0054 decision 7).
      recordShippedNodes(entry, shipped);
      entry.pendingEstimates.push({ revision: shipped.revision,
        inputTokens: estimateRequestTokens(estimateMeter, shipped, prefix) });
      if (entry.pendingEstimates.length > 16) {
        const lost = entry.pendingEstimates.shift();
        entry.droppedEstimates += 1;
        journal('estimate-dropped', { sessionId,
          revision: lost?.revision ?? null, inputTokens: lost?.inputTokens ?? null });
      }
    } catch (error) {
      // A failed pass must leave the host's request runnable: journaled, no throw.
      // The request still ships unmodified, so its step row consumes a null
      // estimate and is reported as unmeasured rather than paired with a guess.
      entry.pendingEstimates.push(null);
      if (entry.pendingEstimates.length > 16) {
        const lost = entry.pendingEstimates.shift();
        entry.droppedEstimates += 1;
        journal('estimate-dropped', { sessionId,
          revision: lost?.revision ?? null, inputTokens: lost?.inputTokens ?? null });
      }
      journal('transform-error', { sessionId,
        message: error instanceof Error ? error.message : String(error) });
    } finally {
      // ADR-0095 (design §4.8): in tiered mode the exact array that shipped is
      // kept as a copy, so the next T3 prefix is sliced from what the model
      // actually saw and a later in-place splice of the host's rebuilt array
      // cannot rewrite history the prefix names. Off, the array stays by
      // reference, exactly as before.
      if (tiered !== null) entry.lastMessages = [...messages];
      // ADR-0076: the array the host ships is saved whether the pass succeeded
      // or not, so a restart can still run the manual pass over it.
      persistRequest(entry, sessionId, messages, shippedRevision);
    }
  }

  /**
   * One `session.hook("compaction")` or `session.hook("generate")` firing
   * (ADR-0074): the request-only apply.
   *
   * This request was built from the host's own store, so it still carries units
   * the normal request removed. The lane re-applies the session's settled
   * removals to the outgoing array and does nothing else, with two named gates:
   *
   *   - another lane that already owns the shared port (`applyInFlight`, or a
   *     request-only apply still running) makes this request skip whole. The
   *     next request re-applies, so a skip costs nothing but one summary or one
   *     ask request; it never drops a verdict;
   *   - a compaction request during an in-flight ask is allowed (the ask holds
   *     no staged derivation at that point); the ask's own generate request is
   *     the one `generate` the lane serves while `askInFlight` holds. Neither
   *     reads a verdict the ask has not produced: only `entry.askVerdicts` is
   *     read, and that map is written after the host answers.
   *
   * A session this mount has not seen has nothing settled, and these hooks never
   * open storage. The shared port is put back on the array the normal lanes
   * hold before this returns, so a later idle observes its own array.
   */
  /**
   * Sets the `compaction` hook's `result` slot when the running compaction is
   * the record this mount asked for (ADR-0089 decisions 3 and 4; ISSUE-723).
   * The claim is the flag the ask set right before its `compact` call, taken
   * here once, else the newest row read (probe decision delta 1 — never the
   * started event, whose order flips at a fresh-run boundary). For the record
   * it asked for `result` is always set — the window when the hook's model is
   * the session's current model (never the model that judged the unit) and at
   * least one unit stands at its address, else the array unchanged — because
   * an unset `result` would make the host summarize. Every refusal is named
   * on the record id the ask carried (ISSUE-724): `session-model-unknown`
   * (ISSUE-754 — an unknown model is not a difference; no standdown),
   * `compaction-model-differs`, `unit-changed`, `no-longer-visible`,
   * `no-pending-units`, or an error thrown inside the mount. The window is built from the array as the hook
   * received it, before the request-only pass below changes it (design §2,
   * Window rules). Never throws: a session hook cannot fail a request
   * (design §2 item 6).
   */
  async function setOwnWindowRecordResult(
    entry: OpencodeSessionEntry, input: OpencodeSessionContext,
  ): Promise<boolean> {
    const claim: WindowRecordClaim = await claimOwnWindowRecord({
      sessionId: entry.sessionId, state: entry.windowAsk,
      ...(sessionContext === undefined ? {} : { sessionContext }),
    });
    if (!claim.ours) return false;
    // The host reads this slot off the same object after the hook; the
    // adapter type holds it readonly, so the write is named here.
    const slot = input as { result?: unknown };
    const arrayUnchanged = (): Record<string, unknown> => ({
      summary: '',
      native: { messages: JSON.parse(JSON.stringify(input.messages)) },
      metadata: { racoonsWindow: 'unchanged' },
    });
    // A refusal that leaves the record without one placed unit is terminal
    // for the record (ISSUE-724): the asked flag goes down — the claim took
    // it, this names it — and the record id stays behind the refused mark
    // until the record's own `ended` lands it as `window-unchanged`
    // (ADR-0088 decision 5.2, ISSUE-753): the mark bars a re-claim off the
    // row read and a new ask until then, so a later firing can never set
    // `result` for the refused record again. The units a refusal leaves keep
    // their pending state; only the asked flag closes here.
    const closeClaim = (): void => {
      entry.windowAsk.askedRecordId = null;
      entry.windowAsk.refusedRecordId = entry.windowAsk.recordId;
      entry.windowAsk.requested = false;
    };
    try {
      const hookModel = modelProvenanceOf(input.model);
      if (entry.observedModel === null || hookModel === null) {
        // ISSUE-754: an unknown model is not a difference — this firing cannot
        // compare, so it journals the line by name and answers the unchanged
        // array. Only the claim closes (ISSUE-724): the units stay pending and
        // no standdown marks a session that never compared, so a later firing
        // with both models known asks again.
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'session-model-unknown',
          ...(hookModel === null ? {} : { hookModel }),
          ...(entry.observedModel === null ? {} : { sessionModel: entry.observedModel }) });
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      if (!sameModelRef(hookModel, entry.observedModel)) {
        // The row would name a model the session never uses, so its window
        // would never replay (design §2 item 7). The session stays on the
        // request-only path and asks no more, from then on (design §6
        // case 2); the unchanged array already keeps the host from
        // summarizing.
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'compaction-model-differs',
          hookModel, sessionModel: entry.observedModel });
        entry.windowAsk.stoodDown = true;
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      if (entry.windowPending.length === 0) {
        // The record the host admitted carries no unit: nothing was pending
        // at the boundary (design §2 item 6 — the window needs at least one
        // unit standing at its address).
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'no-pending-units' });
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      const built = buildStoredRemovalWindow(input.messages,
        entry.windowPending.map(unit => ({ unit, label: unit.label ?? null })),
        // ISSUE-848: under the refusal the reasoning kind's route is closed,
        // so the fold refuses those units by name and the record carries the
        // arguments units only.
        { sessionId: entry.sessionId,
          ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}) });
      // The landed line's per-unit receipt bytes (ISSUE-755): what this build
      // placed, keyed by unit id, until the next build replaces it.
      entry.windowReceiptBytes = new Map<UnitId, number>(built.receiptBytes);
      // Each unit the fold could not place is refused by name and closed —
      // never asked again (design §2 item 7). A unit that applied stays
      // pending until the landed path reads the record's row back (design
      // §2 item 8); the record carries the window either way.
      const closedIds = new Set<string>();
      for (const [unitId, outcome] of built.outcomes) {
        if (outcome.kind === 'applied') continue;
        const unit = entry.windowPending.find(candidate => candidate.unitId === unitId);
        closedIds.add(unitId);
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: outcome.kind, unitId,
          ...(unit === undefined ? {} : { nodeId: unit.nodeId, kind: unit.kind }) });
      }
      if (closedIds.size > 0) {
        entry.windowPending = entry.windowPending
          .filter(unit => !closedIds.has(unit.unitId));
      }
      const applied = [...built.outcomes.values()]
        .some(outcome => outcome.kind === 'applied');
      if (!applied) {
        // Not one unit stands at its address: the record carries nothing, so
        // it can never replay a removal — the claim closes with it.
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      slot.result = { summary: built.summary, native: { messages: built.window },
        metadata: { racoonsWindow: 'stored-removal' } };
      // The steer apply's own line (ISSUE-776): the removals and receipts ride
      // this record from here, but its landing line (`window-applied`) can
      // lie outside a run's window, so the line carries the same per-unit
      // fields the landing would — the pending list holds exactly the units
      // this build placed (the refusals were filtered above) and the build's
      // own receipt bytes, through the same writer the landing uses.
      journal('window-steer-applied', { sessionId: entry.sessionId, recordId: claim.recordId,
        units: windowLandedUnits(entry.windowPending, built.receiptBytes) });
      return true;
    } catch (error) {
      journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
        way: claim.way, reason: 'error',
        message: error instanceof Error ? error.message : String(error) });
      closeClaim();
      slot.result = arrayUnchanged();
      return true;
    }
  }

  /**
   * ADR-0089 decision 6 (ISSUE-725): the record landed. A `stored-removal`
   * window's units become applied — they leave `windowPending` for
   * `windowLanded`, and their stored verdicts settle with them, so a later
   * apply never banks a landed unit again (the ledger would refuse the second
   * prepare at a new base revision). The durable unit claims stay: a asked
   * unit is never tabled again, so the landing cannot re-ask its own units.
   * ISSUE-1080: the landed units are durable too (the same record's
   * `windowLanded`), because the claim outlives the memory that says the
   * removal was applied; a restart must not read a claimed unit as still
   * owing its record.
   * An `unchanged` record — every refusal answers the unchanged array —
   * carried no window: its units stay pending with their verdicts, askable
   * again only by the normal triggers. Either way the ask state clears with
   * the asked flag, so a later firing asks nothing until a new pending unit
   * arrives or the session's model changes (design §2 items 3 and 8). The
   * cause is the row's own `metadata.racoonsWindow`. A landing also ends the
   * case-4 lane: the units left pending for `windowLanded`, whose bytes case
   * 3 reads by address (ISSUE-727).
   */
  function landWindowRecord(
    entry: OpencodeSessionEntry, cause: 'stored-removal' | 'unchanged',
  ): 'stored-removal' | 'unchanged' {
    const recordId = entry.windowAsk.recordId;
    const pending = entry.windowPending;
    if (cause === 'stored-removal') {
      entry.windowLanded.push(...pending);
      entry.windowPending = [];
      for (const unit of pending) {
        entry.askVerdicts.delete(unit.unitId);
        entry.durableAskVerdicts.delete(unit.unitId);
        entry.retriedUnitIds.delete(unit.unitId);
        entry.refusedRetriedUnitIds.delete(unit.unitId);
        // ISSUE-1004 / ADR-0101 decision 4: a landed removal stops the keep it
        // names; the same write below publishes the deletion.
        entry.keptUnits.delete(unit.unitId);
      }
      entry.persistAskState();
    }
    entry.windowAsk.requested = false;
    entry.windowAsk.recordId = null;
    entry.windowAsk.askedRecordId = null;
    entry.windowFailed = false;
    entry.windowAsk.refusedRecordId = null;
    // The per-unit fields are the bench reader's contract (`windowLaneRecordOf`,
    // ISSUE-755): kind, byte length, receipt bytes and recall id per unit. An
    // unchanged record carried no receipts anywhere, so it states no numbers.
    journal(cause === 'unchanged' ? 'window-unchanged' : 'window-applied', {
      sessionId: entry.sessionId, recordId,
      units: windowLandedUnits(pending,
        cause === 'unchanged' ? new Map<UnitId, number>() : entry.windowReceiptBytes),
      cause, generation: entry.compactionGeneration,
    });
    return cause;
  }

  /**
   * ADR-0089 decision 6 (ISSUE-725): the host failed our record. The units
   * stay pending — the ask state clears, so the next ask carries them only
   * when a new pending unit arrives or the session's model changes (design
   * §2 item 9): each failed attempt writes a `failed` compaction row, so a
   * retry at every firing would write one failed row per step. The case-4
   * lane rises with the failure: until a record lands, the pending units
   * apply on the requests (ISSUE-727).
   */
  function failWindowRecord(entry: OpencodeSessionEntry): void {
    const recordId = entry.windowAsk.recordId;
    entry.windowAsk.requested = false;
    entry.windowAsk.recordId = null;
    entry.windowAsk.askedRecordId = null;
    entry.windowFailed = true;
    entry.windowAsk.refusedRecordId = null;
    journal('window-failed', {
      sessionId: entry.sessionId, recordId,
      units: entry.windowPending.length,
      unitIds: entry.windowPending.map(unit => unit.unitId),
      generation: entry.compactionGeneration,
    });
  }

  /**
   * ADR-0089 decision 6 (ISSUE-725): one landing read-back for the record the
   * mount asked for, shared by the `ended` event and the next `context`
   * firing's retry. Returns the verdict; only a `landed` verdict for the
   * record the entry still holds mutates the entry. Never throws.
   *
   * ISSUE-836: the read is in flight while other firings run. A `context`
   * firing can land the record and ask the next one before this read returns,
   * so the entry may hold another record by then. Landing on the entry as it
   * stands would move the NEXT record's pending units to landed, delete their
   * verdicts and clear its ask state while the host still holds that record —
   * the hook would set no result and the host would call the model for it. The
   * record id is read before the await and checked again after: a moved record
   * is refused by name and nothing lands.
   */
  async function settleWindowRecordLanding(
    entry: OpencodeSessionEntry,
  ): Promise<WindowRecordLanding> {
    const recordId = entry.windowAsk.recordId;
    if (recordId === null) return { verdict: 'unconfirmed' };
    const landing = await readBackWindowRecord({
      sessionId: entry.sessionId, state: entry.windowAsk,
      ...(sessionContext === undefined ? {} : { sessionContext }),
    });
    if (landing.verdict === 'landed') {
      if (entry.windowAsk.recordId !== recordId) {
        journal('window-refused', {
          sessionId: entry.sessionId, recordId, reason: 'record-moved',
          currentRecordId: entry.windowAsk.recordId,
        });
      } else {
        landWindowRecord(entry, landing.cause);
      }
    }
    return landing;
  }

  /**
   * One tier-3 summary over `messages` (ADR-0099 decision 3, ADR-0103 decision
   * 4). The fork's request prefix is the `messages` array up to the first
   * message the summary keeps (ISSUE-1003), never `entry.lastMessages`: a
   * prefix built from the last shipped main would bring T1-removed content back
   * into the summary. The provider's prefix cache hit on the old prefix is given
   * up. The record and the trigger's post-splice baseline are written here;
   * `commit` is the caller's one surface step, and `requestKind` names the seam
   * the call was bought at on every row.
   *
   * Every refusal (no generate seam, no last array, an unconfirmed prefix, a
   * planner refusal, a stream error, an empty or truncated reply, no shrink, a
   * stale generation) leaves the surface untouched: no commit, one named skip
   * line. Fail closed.
   */
  async function runTierThreeSummary(
    entry: OpencodeSessionEntry,
    messages: readonly OpencodeMessage[],
    startedHostCompactionGeneration: number,
    requestKind: 'compaction' | 'request',
    commit: (landed: {
      readonly text: string;
      readonly replacement: OpencodeMessage;
      readonly cutStart: number;
      readonly cutMsgIdx: number;
      readonly keepID: string;
    }) => void,
    extra: Record<string, unknown> = {},
  ): Promise<boolean> {
    if (tiered === null) return false;
    const sessionId = entry.sessionId;
    /**
     * ADR-0099 decision 3 parity with dsh (`runHijackPoint`): the dry miss is
     * decided, so the tier-3 attempt consumes the counters and the spent queue
     * before the summary ask. The method keeps `baselinePending` and the fire
     * baseline on purpose; a landed summary sets the post-splice baseline.
     */
    entry.pruneTrigger.noteT3HijackAttempted();
    const skip = (reason: string, extra: Record<string, unknown> = {}): false => {
      journal('t3-summary-skipped', {
        sessionId, requestKind, tier: 't3', reason, ...extra,
        ...entry.pruneTrigger.tierState,
      });
      return false;
    };
    if (options.askGenerate === undefined) return skip('no-generate-seam');
    const extraReasoningMessageIds = reasoningMessageIdsOf(entry);
    const cut = planOpencodeTierCut(messages, tiered.keepReasoningTurns,
      extraReasoningMessageIds === undefined ? {} : { extraReasoningMessageIds });
    if (!cut.ok) return skip(cut.reason);
    const cutEndMsg = messages[cut.cutMsgIdx];
    const cutEndId = cutEndMsg === undefined ? null : stableMessageId(cutEndMsg);
    if (cutEndMsg === undefined || cutEndId === null) return skip('anchor-not-in-last');
    // The host keeps the tail from a real row id; a tool message with no id
    // (`stableMessageId` answers its call ids) cannot name one.
    const keepID = typeof cutEndMsg.id === 'string' && cutEndMsg.id.length > 0
      ? cutEndMsg.id : null;
    if (keepID === null) return skip('anchor-failed');
    /**
     * ISSUE-1003: the summary must be requested over the post-removal array.
     * `messages` is the live array this pass holds, after T1 removals; a prefix
     * built from `entry.lastMessages` (the last main request the host shipped,
     * before any removal) would bring removed content back into the summary.
     * The provider cache hit on the old prefix is lost, and that cost is
     * accepted.
     */
    const prefix = buildT3PrefixFromLastMessages(messages, cutEndId);
    if (!prefix.ok) return skip(prefix.reason);
    const part = nextSummaryPart(messages);
    const summary = await runOpencodeT3Summary({
      sessionId,
      part,
      prefixMessages: prefix.prefixMessages,
      startedHostCompactionGeneration,
      currentHostCompactionGeneration: () => entry.hostCompactionGeneration,
      setInFlight: state => { entry.t3InFlight = state; },
      callGenerate: prompt => callT3Generate(entry, prompt),
    });
    journal('t3-compact-ask', {
      sessionId, part, ok: summary.ok, usage: summary.usage, cost: summary.cost,
      reason: summary.ok ? null : summary.reason,
    });
    /**
     * The generation was captured when this compaction hook was entered, after
     * its own `started` bump. Only a later bump — a second compaction, or a
     * committed revert that rewrote the surface — makes this summary stale; the
     * reset that event landed is never overwritten.
     */
    if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
      return skip('compaction-stale');
    }
    if (!summary.ok) return skip(summary.reason);
    const shadowedTokenCount = estimateMessagesTokens(
      messages.slice(cut.startMsgIdx, cut.cutMsgIdx));
    const replacement: OpencodeMessage = {
      id: tierSummaryMessageId(part, messageContentHash(cutEndMsg)),
      role: 'user',
      content: [{ type: 'text', text: summary.text }],
      racoonsTier: { kind: 'summary', sha256: sha256Sync(toBytes(summary.text)), part },
    };
    const replacementTokenCount = estimateMessagesTokens([replacement]);
    if (replacementTokenCount >= shadowedTokenCount) return skip('no-shrink');
    const nextTiers = recordT3Summary(messages, entry.tiers, cut.cutMsgIdx, part,
      summary.text, cut.startMsgIdx);
    if (nextTiers === null) return skip('anchor-failed');
    // The surface the host replaces with its checkpoint row plus kept tail is
    // the pre-fold array, so the post-summary depth is its reading minus the
    // priced saving — the same number a splice would leave.
    const afterLocal = Math.max(0,
      estimateMessagesTokens(messages) - shadowedTokenCount + replacementTokenCount);
    const afterScaled = Math.round(afterLocal * (nextTiers.wirePerLocal ?? 1));
    entry.compactionGeneration += 1;
    entry.pruneTrigger.noteTierSpliceCompleted(afterScaled);
    entry.tiers = {
      ...nextTiers, trigger: entry.pruneTrigger.snapshot(), liveRevision: null,
    };
    entry.persistTierState();
    // ISSUE-1170: only after the T3 record's tier write runs does its raw
    // shadowed bytes and removal count reach the carrier. The record is the
    // one this summary just appended; its replacement bytes stay out.
    entry.addCrematedBytes(landedCrematedDelta(
      't3', nextTiers.summaries[nextTiers.summaries.length - 1]));
    // The host's row replaces the surface; the idle turn-end ordinals no longer
    // describe it (ISSUE-915).
    entry.completedThroughTurnOrdinal = null;
    entry.port.clearCompletedTurnFact?.();
    journal('t3-summarized', {
      sessionId, requestKind, part,
      startMsgIdx: cut.startMsgIdx, cutMsgIdx: cut.cutMsgIdx,
      shadowedMessages: cut.cutMsgIdx - cut.startMsgIdx,
      cutBasis: cut.cutBasis, keptTurns: cut.keptTurns,
      shadowedTokenCount, replacementTokenCount, afterLocal, afterScaled,
      keepID, ...extra, ...entry.pruneTrigger.tierState,
    });
    commit({
      text: summary.text,
      replacement,
      cutStart: cut.startMsgIdx,
      cutMsgIdx: cut.cutMsgIdx,
      keepID,
    });
    return true;
  }

  /**
   * The tier-3 step at the compaction hijack (ADR-0099 decision 3, ADR-0103
   * decision 4): a planner or record refusal leaves the surface untouched and
   * the summary runs at once on it, so the host still has a checkpoint to keep.
   * The hook is answered with the wrapped text and the first kept host id, and
   * never with `native.messages`.
   */
  async function summarizeAtHijack(
    entry: OpencodeSessionEntry, input: OpencodeSessionContext,
    messages: readonly OpencodeMessage[],
    startedHostCompactionGeneration: number,
  ): Promise<boolean> {
    return await runTierThreeSummary(
      entry, messages, startedHostCompactionGeneration, 'compaction', landed => {
        (input as { result?: unknown }).result = {
          summary: landed.text,
          metadata: { keepID: landed.keepID, racoonsTier: 'summarized' },
        };
      });
  }

  /**
   * ISSUE-1355: the summary a written fold owes is bought HERE, at the request
   * boundary that consumed the fold's post-splice baseline, not at the next
   * host compaction (which may never come). `measured` is the reading the
   * boundary named, journalled with the summary so the bought rung names its
   * price. The landed record is spliced into the outgoing array exactly as a
   * replay of it would be, so the surface the model sees is the one the trigger
   * priced. The attempt is spent on disk either way: a failed call does not owe
   * the same summary twice.
   */
  async function summarizeOwedAtRequest(
    entry: OpencodeSessionEntry, messages: OpencodeMessage[],
    measured: { readonly reading: number; readonly scale: 'host' | 'local' },
  ): Promise<void> {
    const started = entry.hostCompactionGeneration;
    try {
      await runTierThreeSummary(
        entry, messages, started, 'request', landed => {
          messages.splice(landed.cutStart, landed.cutMsgIdx - landed.cutStart,
            landed.replacement);
        }, {
          measuredReading: measured.reading, measuredScale: measured.scale,
        });
    } finally {
      // The spend is durable before anything else observes: `tierThreePending`
      // is cleared by the attempt itself, so the file must not keep owing it.
      entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
      entry.persistTierState();
    }
  }

  /**
   * ADR-0100 at the OpenCode hijack: one forced tier-1 pass over the host's
   * compaction array, before the dry fold. It is the request-time pass — the
   * same table builder, the same ask, the same reply reader, the same durable
   * verdict record and the same apply — forced regardless of the depth latch
   * and journaled with its own fire reason.
   *
   * `ok` is the ordinary pass's own success bit: the pass left the seam and
   * applied what it settled. A failed, timed-out, interrupted or stood-down
   * pass answers `false`; the ask lane never mutates the array and the apply
   * runs only after a readable reply and an unchanged host generation, so the
   * caller then reads the array it passed in.
   *
   * The apply keeps a stored verdict whose unit this array cannot address
   * (`keepAbsentVerdicts`): the hook can be handed a prefix of the transcript,
   * and absence from a prefix is not proof the unit is gone. `reading` is the
   * depth on the post-pass messages, on the same scale as the hook's own
   * reading.
   *
   * ISSUE-1173: `suppressAsk` runs the pass's apply without sending its table
   * ask. The step's own request-time ask already paid for this step; the hook
   * reuses that answer instead of buying a second one.
   */
  async function runForcedT1Pass(
    entry: OpencodeSessionEntry, messages: OpencodeMessage[], scale: number,
    prePassReading: number, startedHostCompactionGeneration: number,
    suppressAsk = false,
  ): Promise<{ readonly ok: boolean; readonly reading: number }> {
    const sessionId = entry.sessionId;
    const localBefore = estimateMessagesTokens(messages);
    const finish = (
      ok: boolean, reading: number, fields: Record<string, unknown>,
    ): { readonly ok: boolean; readonly reading: number } => {
      // ISSUE-1007: the reading and the removed count are both on the hook's
      // wire scale, so the journal never puts local tokens beside a scaled
      // reading. The local count stays in its own field.
      const removedLocalTokens = Math.max(0, localBefore - estimateMessagesTokens(messages));
      // ISSUE-1059: the fire reason is the pass's own on every pass (ADR-0100
      // decision 1); a failed pass's name rides `code`, as dsh's own
      // `tier-hijack-t1` line carries it, never this field.
      journal('tier-hijack-t1', {
        sessionId, requestKind: 'compaction', reason: 'hijack-forced',
        round: entry.passRound, outcome: ok ? 'finished' : 'failed',
        postPassReading: reading,
        removedTokens: Math.round(removedLocalTokens * scale),
        removedLocalTokens,
        ...fields,
      });
      return { ok, reading };
    };
    try {
      if (askGrammar === undefined || options.askGenerate === undefined) {
        return finish(false, prePassReading, { code: 'no-ask-lane' });
      }
      /**
       * ADR-0100 decision 4: the paid ask is refused before it is sent when the
       * write it depends on cannot land. The pass fails by name and the hijack
       * goes on with the array as it stands.
       */
      const standdown = await opencodeAskStanddown(entry.ledger, sessionId);
      if (standdown !== null) {
        journalAskStanddown(entry, 'compaction', standdown);
        return finish(false, prePassReading, { code: standdown });
      }
      entry.passRound += 1;
      let batch: OpencodeAskBatch | null;
      try {
        batch = buildOpencodeAskBatch({
          sessionId,
          messages,
          port: entry.port,
          seenNodeIds: entry.seenNodeIds,
          askedUnitIds: entry.askedUnitIds,
          round: entry.passRound,
          classes: entry.dedupeClasses,
          ...(entry.askScope === undefined ? {} : { scope: entry.askScope }),
          appliedPlans: entry.appliedPlans,
          firstTrigger: entry.askFires === 0,
        });
      } catch (error) {
        return finish(false, prePassReading, {
          code: 'rows', message: error instanceof Error ? error.message : String(error),
        });
      }
      // No unit at all: there is nothing to ask and nothing to remove. The pass
      // finished over the array as it stands.
      if (batch === null) {
        return finish(true, Math.round(localBefore * scale), { asked: false });
      }

      let answers: ReadonlyMap<UnitId, WireAnswer> = new Map();
      let asked = false;
      if (batch.prompt !== null && !suppressAsk) {
        /**
         * ISSUE-1007: the stand-down read above is awaited, so the host
         * generation can move before the paid ask leaves the seam — a second
         * compaction, or a committed revert. The ask is refused before it is
         * sent on the stale array.
         */
        if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
          return finish(false, prePassReading, { asked: false, code: 'compaction-stale' });
        }
        const sent = await askPass(entry, 'compaction', batch);
        answers = sent.answers;
        asked = sent.outcome === 'fired';
        if (sent.outcome === 'attempted' || sent.outcome === 'ask-in-flight') {
          // A send that threw, timed out, was interrupted or closed (its own
          // `ask-error`/`ask-close` line names the stage), or a lane another
          // ask held. Nothing was read and nothing may be applied.
          return finish(false, prePassReading, {
            asked, askOutcome: sent.outcome, code: sent.outcome,
          });
        }
      }
      /**
       * The compaction this hook belongs to was superseded while the ask ran: a
       * second compaction or a committed revert rewrote the surface, so the
       * reply and any stored verdict name an array that no longer exists. No
       * apply; the hijack continues on the array as it stands.
       */
      if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
        return finish(false, prePassReading, { asked, code: 'compaction-stale' });
      }
      /**
       * ISSUE-1007: the apply is the shared-port window every other hook must
       * wait on, exactly as the request-time path holds it. `applyInFlight` and
       * the scoped `requestOnlyGate` make a concurrent `context`, `compaction`
       * or `generate` hook skip or wait, and a compaction that ends inside this
       * window defers its latch re-arm to `settleCompactionRearm` below.
       */
      let releaseApplyGate: () => void = () => {};
      entry.applyInFlight = true;
      entry.requestOnlyGate = new Promise<void>(resolve => { releaseApplyGate = resolve; });
      try {
        const snapshot = entry.port.observe(messages);
        const window = entry.windowTokens
          ?? Math.max(1, estimateRequestTokens(estimateMeter, snapshot, entry.lastPrefix));
        try {
          await applyOpencodeAskVerdicts({
            entry,
            messages,
            snapshot,
            plan: batch.plan,
            answers,
            bankedRows: batch.bankedRows,
            window,
            hostWindow: entry.windowTokens,
            // A compaction-hook array can be a prefix; a verdict it cannot
            // address stays stored for the next rebuilt request.
            keepAbsentVerdicts: true,
            journal,
            onWithheld: async (outcome) => {
              const fresh = outcome.withheld.filter(verdict => !entry.windowPending
                .some(unit => unit.unitId === verdict.unitId)
                && !entry.windowLanded.some(unit => unit.unitId === verdict.unitId));
              if (fresh.length === 0) return;
              const banked = await preparePendingWindowUnits({
                sessionId, ledger: entry.ledger, baseRevision: snapshot.revision,
                nowMs: clock.nowMs,
                withheld: fresh, answers: outcome.answers, units: outcome.units,
                scopeNodes: snapshot.scopeNodes, journal,
                ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}),
              });
              entry.windowPending.push(...banked);
            },
            // ISSUE-1170: the forced pass's own engine removed bytes ride the
            // carrier exactly as the step lane's apply does.
            onApplied: ({ bytes }) => {
              entry.addCrematedBytes(t1CrematedDelta(bytes));
            },
          });
        } catch (error) {
          return finish(false, prePassReading, {
            asked, code: 'apply', message: error instanceof Error ? error.message : String(error),
          });
        }
        /**
         * ISSUE-1003: the pass's own unsettled answers — a `forgetall` on call
         * arguments or reasoning — are withheld by the apply and spliced only by
         * the window fallbacks. Apply them here, before the depth is read, so
         * the post-pass reading, the dry fold and the tier-3 surface all describe
         * the same array.
         */
        applyWindowFallbackOnRequest(entry, messages, 'compaction');
        applyLandedWindowFallbackOnRequest(entry, messages, 'compaction');
      } finally {
        entry.applyInFlight = false;
        entry.requestOnlyGate = null;
        releaseApplyGate();
        settleCompactionRearm(entry);
      }
      return finish(true, Math.round(estimateMessagesTokens(messages) * scale), {
          asked, rows: batch.rows.length, answers: answers.size,
        });
    } finally {
      /**
       * ISSUE-1007: a native compaction end or a committed revert that landed
       * during the pass reset the tiers and moved the generation; re-arming
       * here would overwrite that reset. Only a pass whose generation still
       * stands schedules the post-pass baseline and saves the latch.
       */
      if (entry.hostCompactionGeneration === startedHostCompactionGeneration) {
        entry.pruneTrigger.noteT1Completed();
        entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
        entry.persistTierState();
      }
      // Put the shared port back on the array the turn lanes hold, exactly as
      // the request-only lane's own finally does.
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch { /* restore only */ }
      }
    }
  }

  /**
   * Which of the host's two `compaction` calls this is (ISSUE-1012 rule b,
   * ISSUE-1036). The hook input carries no flag: the blocking call at the
   * host's ceiling passes the whole history, while the early background
   * precompute passes a prefix. Inside the hook `session.context` answers the
   * session's stored rows in a millisecond or two, newest last, so the newest
   * row that is not a compaction row is the real last message.
   *
   * ISSUE-1036: 2.4.0's OpenAI projection emits an id-bearing assistant message
   * followed by one id-less `role: 'tool'` message per result, so a blocking
   * call that ends on a tool call ends with no message id. The last message's
   * id is then read through the nearest earlier message that has one, and only
   * when that message is the assistant that owns the trailing results. A full
   * call's tail belongs to the newest stored assistant row; a background
   * precompute slices at that row, so its tail's owner is an older assistant.
   * Any other case — no seam, an error, an unexpected shape, a missing or
   * empty id, an id-less non-tool neighbour, a skipped tool message with no
   * tool-result id, a newer row — is `prefix`. No timer.
   */
  async function classifyCompactionCall(
    entry: OpencodeSessionEntry, hookMessages: readonly OpencodeMessage[] | null,
  ): Promise<'full' | 'prefix'> {
    const last = hookMessages === null ? undefined : hookMessages[hookMessages.length - 1];
    if (last === undefined || sessionContext === undefined) return 'prefix';
    /**
     * The id the hook's last message answers to. A message with a non-empty id
     * answers with it (the ISSUE-1012 rule unchanged). Otherwise the walk skips
     * the trailing run of id-less tool messages — each must carry a non-empty
     * tool-result id, or it names nothing — and stops at the nearest earlier
     * message with an id; that message must be an assistant for its id to stand
     * for the tail.
     */
    let anchorId: string | null = null;
    if (typeof last.id === 'string' && last.id.length > 0) {
      anchorId = last.id;
    } else {
      let at = hookMessages!.length - 1;
      let skippedTool = false;
      while (at >= 0) {
        const message = hookMessages![at];
        if (message === null || typeof message !== 'object') return 'prefix';
        const messageId = message.id;
        if (typeof messageId === 'string' && messageId.length > 0) break;
        if (message.role !== 'tool') return 'prefix';
        const content = Array.isArray(message.content) ? message.content : null;
        if (content === null) return 'prefix';
        let carriesResultId = false;
        for (const part of content) {
          if (part === null || typeof part !== 'object') continue;
          if (part.type === 'tool-result' && typeof part['id'] === 'string'
            && (part['id'] as string).length > 0) carriesResultId = true;
        }
        if (!carriesResultId) return 'prefix';
        skippedTool = true;
        at -= 1;
      }
      const owner = at >= 0 ? hookMessages![at] : undefined;
      if (!skippedTool || owner === undefined || owner.role !== 'assistant') return 'prefix';
      if (typeof owner.id !== 'string' || owner.id.length === 0) return 'prefix';
      anchorId = owner.id;
    }
    let rows: unknown;
    try {
      rows = await sessionContext({ sessionID: entry.sessionId });
    } catch {
      return 'prefix';
    }
    /**
     * ISSUE-1026: the promise client unwraps the endpoint envelope, so the
     * runtime answer is a bare row array; one `{ data: <rows> }` envelope is
     * still accepted. Anything else is not the host's shape and reads `prefix`.
     */
    const list: readonly unknown[] | null = Array.isArray(rows) ? rows
      : rows !== null && typeof rows === 'object'
        && Array.isArray((rows as Record<string, unknown>)['data'])
        ? (rows as Record<string, unknown>)['data'] as unknown[] : null;
    if (list === null) return 'prefix';
    for (let at = list.length - 1; at >= 0; at -= 1) {
      const row = list[at];
      if (row === null || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      if (record['type'] === 'compaction') continue;
      const rowId = record['id'];
      /**
       * The newest row that is not a compaction row is the session's real last
       * message. An id equal to the hook's anchor names a full call; any other
       * id — a newer row, a missing id, an empty one — is a prefix.
       */
      return typeof rowId === 'string' && rowId.length > 0 && rowId === anchorId
        ? 'full' : 'prefix';
    }
    return 'prefix';
  }

  /**
   * Rule d of the compaction answer (ISSUE-1012): the cleaned array must be a
   * conversation a provider accepts. Every `tool-result` part needs its
   * `tool-call` in an assistant message earlier in the array (or earlier in the
   * same assistant message, the order the node mapper emits). A receipt in
   * place of a removed unit keeps its half of the pair; a result whose call was
   * dropped does not pass. Shapes mirror `mapMessagesToNodes` in
   * `tier-cut-fold.ts`: content is an array of parts, calls sit on assistant
   * messages, results may sit on a tool or assistant message.
   */
  function providerPairedMessages(messages: readonly OpencodeMessage[]): boolean {
    const calls = new Set<string>();
    for (const message of messages) {
      if (message === null || typeof message !== 'object') return false;
      const content = message.content;
      if (!Array.isArray(content)) return false;
      for (const part of content) {
        if (part === null || typeof part !== 'object') return false;
        if (message.role !== 'assistant' || part.type !== 'tool-call') continue;
        const id = part['id'];
        if (typeof id === 'string' && id.length > 0) calls.add(id);
      }
      for (const part of content) {
        if (part.type !== 'tool-result') continue;
        const id = part['id'];
        if (typeof id !== 'string' || id.length === 0 || !calls.has(id)) return false;
      }
    }
    return true;
  }

  /**
   * ADR-0103: a queued tier 2 answers the host's `compaction` hook. The queue
   * is consumed in the stored trigger state before any structural or paid
   * action; the existing fold is planned and priced on the hook's array, and
   * the hook is answered only when the post-fold depth of the full surface is
 * at or below the T2 line. A tier-1 pass that reaches the line itself
   * answers with the cleaned messages as `native.messages`, never with a copy
   * of the whole conversation and never on a prefix call (ISSUE-1012); the
   * fold and the summary keep the text answer, `summary` plus `keepID`.
   * `answered` means `input.result` was set;
   * `pass-applied` means the forced pass already applied its removals over a
   * superseded or refused fold, so the ordinary request-only lane must not run
   * again; `unchanged` means the hook left the array as it stood.
   *
   * A dry miss or a refused plan runs tier 3 at once on the untouched surface
   * (ADR-0099 decision 3); a T3 that refuses sets no result either. No window
   * or no reading is journaled once per session and leaves the queue for a
   * later compaction.
   */
  async function answerCompactionWithQueuedFold(
    entry: OpencodeSessionEntry, input: OpencodeSessionContext,
  ): Promise<'answered' | 'pass-applied' | 'unchanged'> {
    // ADR-0111: a manual compaction is never hijacked by a queued T2 fold or a
    // T3 summary. The hook has no own reason; the proceeding `started` event
    // names it, and the host publishes that event before this hook.
    if (manualCompactions.has(entry.sessionId)) return 'unchanged';
    // ISSUE-1407 finding 6: a person's order is served without the automatic
    // queue, which the press no longer arms.
    if (tiered === null
      || !(entry.pruneTrigger.tierTwoQueued || entry.tiers.manualT2 === true)) {
      return 'unchanged';
    }
    const sessionId = entry.sessionId;
    // ADR-0103: the generation captured when this compaction hook is entered.
    // `session.compaction.started` was published BEFORE the hook ran, so this
    // compaction's own bump belongs to it; only a later bump is stale.
    const startedHostCompactionGeneration = entry.hostCompactionGeneration;
    const windowTokens = entry.windowTokens;
    const softLine = entry.pruneTrigger.t2SoftLine;
    const hostMessages = Array.isArray(input.messages)
      ? input.messages as OpencodeMessage[] : null;
    /**
     * ISSUE-1012 rule b: the call is classified on the array the host handed
     * the hook, captured here before the prelude or the pass mutates it. A
     * missing last id is read through the nearest earlier assistant id
     * (ISSUE-1036), not assumed to be a prefix.
     */
    /**
     * ISSUE-1008 finding 6 / ISSUE-1012: the leading id a write-back answer
     * would have named, captured before the prelude or the pass mutates the
     * array. A null id still fails closed on the sufficient path.
     */
    const firstHookMessageId = hostMessages !== null && hostMessages[0] !== undefined
      && typeof hostMessages[0].id === 'string' && hostMessages[0].id.length > 0
      ? hostMessages[0].id : null;
    const localEstimate = hostMessages === null ? 0 : estimateMessagesTokens(hostMessages);
    const scale = entry.tiers.wirePerLocal ?? 1;
    const fallback = (reason: string): 'unchanged' => {
      if (!entry.tierHijackFallbackJournaled) {
        entry.tierHijackFallbackJournaled = true;
        journal('tier-hijack-fallback', {
          sessionId, reason,
          ...(windowTokens === null ? {} : { window: windowTokens }),
          ...(softLine === null ? {} : { softLine }),
          t2Queued: true,
        });
      }
      return 'unchanged';
    };
    if (windowTokens === null) return fallback('no-window');
    if (softLine === null) return fallback('no-soft-line');
    if (hostMessages === null || hostMessages.length === 0 || localEstimate <= 0) {
      return fallback('no-reading');
    }
    if (!(scale > 0) || !Number.isFinite(scale)) return fallback('no-scale');
    const reading = Math.round(localEstimate * scale);
    if (!(reading > 0)) return fallback('no-reading');

    /**
     * ISSUE-1003: the host rebuilds this array from its stored rows, so the
     * units an earlier T1 pass removed still stand here with their full bodies.
     * The takeover works on a copy with the settled removals and both window
     * fallbacks applied, exactly in the order the request-only lane applies
     * them (`applyOpencodeSettledRemovals`, then the pending and landed window
     * fallbacks). The host's own array is never mutated: its rows are the
     * host's record, and a refused takeover leaves the host to compact on it.
     */
    const messages: OpencodeMessage[] = [...hostMessages];
    let preludeOk = true;
    let releasePrelude: () => void = () => {};
    entry.requestOnlyGate = new Promise<void>(resolve => { releasePrelude = resolve; });
    try {
      try {
        const snapshot = entry.port.observe(messages);
        await applyOpencodeSettledRemovals({
          entry, kind: 'compaction', messages, snapshot, window: windowTokens, journal,
        });
      } catch (error) {
        preludeOk = false;
        journal('request-only-error', { sessionId, requestKind: 'compaction',
          stage: 'apply', message: error instanceof Error ? error.message : String(error) });
      }
      try {
        applyWindowFallbackOnRequest(entry, messages, 'compaction');
        applyLandedWindowFallbackOnRequest(entry, messages, 'compaction');
      } catch (error) {
        preludeOk = false;
        journal('request-only-error', { sessionId, requestKind: 'compaction',
          stage: 'window', message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      entry.requestOnlyGate = null;
      releasePrelude();
      // Put the shared port back on the array the turn lanes hold, exactly as
      // the request-only lane's own finally does.
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch { /* restore only */ }
      }
    }

    /**
     * ISSUE-1173: one table ask per step, plus the tier-3 summary as its own
     * summary ask. The hook is eligible when this step armed the queue, with
     * or without a request-time table ask, when the host compaction itself
     * started under this hook, or when a restart restored a queue whose arm
     * was durable and not yet served. An idle queue that was durable before
     * this step and has no fresh arm is not eligible: it journals once and
     * leaves the durable queue and the host's array as they stand.
     * `stepAskFired` no longer gates eligibility; it only suppresses a second
     * table ask in the pass below.
     *
     * The queue stays durable until this point. It is spent only after the
     * whole prelude finished, and durably before the fold is built, so a
     * prelude that throws consumes nothing.
     */
    if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
      return fallback('compaction-stale');
    }
    if (!preludeOk) return fallback('prelude-failed');
    const durableArmUnserved = entry.tiers.t2ArmUnserved === true;
    if (!entry.queueArmedThisStep && !entry.compactionHookOwnStartSeen
      && !durableArmUnserved) {
      return fallback('no-step-ask');
    }
    // ISSUE-1407 finding 6: the same gate, and the same order beside it.
    if (!entry.pruneTrigger.tierState.t2Queued && entry.tiers.manualT2 !== true) {
      return 'unchanged';
    }
    /**
     * ADR-0103 decision 1: the queue is spent durably before the pass asks.
     * The prelude above has already succeeded, so a prelude failure leaves the
     * queue and marker intact; a crash after this point leaves the queue spent
 * and no verdict. `consumeT2Queue` also clears the T2-line miss with the queue
     * (ADR-0099 R-A), so no stored snapshot can derive it back.
     */
    // ADR-0122: a person's press rides this hook; read before the queue leaves.
    const manualFold = entry.tiers.manualT2 === true;
    // ISSUE-1407 finding 6: an order with no automatic queue has nothing to
    // spend, so the spend is only a refusal when no person asked.
    const queued = entry.pruneTrigger.consumeT2Queue();
    if (!queued && !manualFold) return 'unchanged';
    entry.queueArmedThisStep = false;
    if (manualFold) {
      // ADR-0122: the order is spent with the queue it armed, and the row
      // names that a person asked for the fold this hook now writes.
      entry.tiers = { ...entry.tiers, manualT2: false };
      journal('cremate-command', { sessionId, item: MANUAL_T2_LABEL, tier: 't2',
        decision: 'fold', order: 'fold-at-next-compaction', queued: true });
    }
    entry.tiers = {
      ...entry.tiers, t2ArmUnserved: false,
      trigger: entry.pruneTrigger.snapshot(),
    };
    entry.persistTierState();
    /**
     * When the step's ask already fired, this pass applies the stored verdicts
     * and settled removals without sending another table ask. When the queue
     * armed at the line without an ask, this pass's ask is the step's one
     * table ask. It runs after the queue is spent, so a crash mid-pass cannot
     * re-serve the same arm.
     */
    const pass = await runForcedT1Pass(
      entry, messages, scale, reading, startedHostCompactionGeneration,
      entry.stepAskFired);
    /**
     * ISSUE-1007: the compaction this hook belongs to was superseded while the
     * pass ran — a second compaction, or a committed revert. The pass's apply
     * landed on a copy of the superseded state, so no fold, no tier record and
     * no result may follow. The reset that event landed stands.
     */
    if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
      // The queue is already spent at this point, so this stand-down journals
      // its own shape rather than the pre-gate fallback's pending-queue claim.
      journal('tier-hijack-fallback', {
        sessionId, requestKind: 'compaction', reason: 'compaction-stale',
        generation: entry.hostCompactionGeneration,
        startedGeneration: startedHostCompactionGeneration,
      });
      return pass.ok ? 'pass-applied' : 'unchanged';
    }
    const postPassReading = pass.reading;
    const postPassLocalEstimate = estimateMessagesTokens(messages);
    /**
     * ADR-0100 decision 6, ISSUE-1012: the step's own tier-1 pass left the
 * cleaned array at or below the T2 line. On a `full` call the cleaned
     * array is handed back as `native.messages`, so the host replays real
     * messages and no fold runs. A `prefix` call cannot carry the rows between
     * its prefix and the row, and an array whose tool pairs no longer hold is
     * not a conversation a provider accepts: both run the fold path below even
     * though tier 1 alone sufficed, and its journal line says which reason sent
     * it there.
     */
    let foldOnlyReason: 'prefix-call' | 'invalid-window' | null = null;
    let foldOnlyCall: 'full' | 'prefix' | null = null;
    /**
     * ADR-0132: a press folds whatever the fold can fold, so the early answer
     * below belongs to the automatic caller alone. The press's own row names
     * that the tier-1 pass alone sufficed.
     */
    let tierOneSufficed = false;
    if (pass.ok && postPassReading < softLine) {
      const callKind = await classifyCompactionCall(entry, hostMessages);
      if (!manualFold && callKind === 'full' && providerPairedMessages(messages)) {
        if (firstHookMessageId === null) {
          // ISSUE-1008 finding 6: a leading message without an id cannot name
          // the write-back answer; fail closed to the host's own compaction.
          return fallback('no-first-message-id');
        }
        journal('tier-hijack', {
          sessionId, requestKind: 'compaction',
          decision: 't1-sufficient', answer: 'native', call: 'full',
          reading: postPassReading, prePassReading: reading,
          scale: entry.tiers.wirePerLocal === null ? 'local' : 'wire-scaled',
          localEstimate: postPassLocalEstimate,
          window: windowTokens, softLine, forcedT1: true,
        });
        // Name the line that actually fired, not a shipped default: a stored
        // 45% or a legacy 45/70 fixture must not be mislabelled 40%.
        const lineShare = Math.round(softLine / windowTokens * 100);
        (input as { result?: unknown }).result = {
          summary: 'cremator: the step tier-1 pass left the context at '
          + `${String(postPassReading)} of ${String(windowTokens)} tokens, at or below the ${String(lineShare)}% `
            + 'line; nothing was folded, and the cleaned messages are handed back as real messages.',
          native: { messages: JSON.parse(JSON.stringify(messages)) },
          metadata: { racoonsTier: 't1-only' },
        };
        return 'answered';
      }
      if (manualFold) {
        tierOneSufficed = true;
      } else {
        foldOnlyReason = callKind === 'prefix' ? 'prefix-call' : 'invalid-window';
        foldOnlyCall = callKind;
      }
    }
    const skip = (reason: string, extra: Record<string, unknown> = {}): false => {
      journal('t2-fold-skipped', {
        sessionId, requestKind: 'compaction', tier: 't2', reason, ...extra,
        ...entry.pruneTrigger.tierState,
        ...(foldOnlyReason === null ? {} : { t1Sufficient: true, foldBlockedBy: foldOnlyReason }),
      });
      return false;
    };
    /**
     * ISSUE-1007: a pass that already applied its removals must not fall
     * through to `requestOnlyStep`'s second apply, even when the fold or the
     * summary refuses afterwards. Only a hook that changed nothing lets the
     * ordinary lane run.
     */
    const afterFallthrough = (answered: boolean): 'answered' | 'pass-applied' | 'unchanged' =>
      answered ? 'answered' : pass.ok ? 'pass-applied' : 'unchanged';
    // ADR-0099 decision 3 / dsh `runHijackPoint`: any fold the planner or the
    // fold itself refuses is the same dry miss — tier 3 runs at once on the
    // untouched surface instead of the host's own summary.
    const skipAndSummarize = async (
      reason: string, extra: Record<string, unknown> = {},
    ): Promise<'answered' | 'pass-applied' | 'unchanged'> => {
      skip(reason, extra);
      return afterFallthrough(
        await summarizeAtHijack(entry, input, messages, startedHostCompactionGeneration));
    };
    /**
     * ISSUE-1301, the owner's 2026-12-08 ruling: a press is served by the same
     * ladder the host point runs, so a fold the planner or the fold itself
     * refuses takes the same next step there — tier 3 at once on the untouched
     * surface. The manual-only rule that a press never buys a tier-3 summary is
     * withdrawn; the dry numbers still ride the `t2-fold-skipped` row.
     */
    const concludeFold = skipAndSummarize;
    const extraReasoningMessageIds = reasoningMessageIdsOf(entry);
    const cut = planOpencodeTierCut(messages, tiered.keepReasoningTurns,
      extraReasoningMessageIds === undefined ? {} : { extraReasoningMessageIds });
    if (!cut.ok) return concludeFold(cut.reason);
    /**
     * ADR-0101 decision 8 / ISSUE-990: the units T1 kept ride into the one fold
     * text this hook prices (`replacementTokenCount`, `postFoldTokens`), records
     * and writes as the summary. A keep whose node names no live unit inside the
     * span carries nothing; the fold's own span rule still decides what is
     * carried.
     */
    const keptNodeIds = new Set<string>();
    for (const row of entry.keptUnits.values()) keptNodeIds.add(row.nodeId);
    const folded = foldOpencodeMessages(messages, cut.startMsgIdx, cut.cutMsgIdx,
      keptNodeIds.size === 0
        ? undefined
        : { sessionId: entry.sessionId, nodeIds: keptNodeIds });
    const text = folded.text;
    if (text.trim().length === 0) return concludeFold('empty-replacement');
    const firstKept = messages[cut.cutMsgIdx];
    const keepID = firstKept !== undefined && typeof firstKept.id === 'string'
      && firstKept.id.length > 0 ? firstKept.id : null;
    if (firstKept === undefined || keepID === null) return concludeFold('anchor-failed');
    const shadowedTokenCount = estimateMessagesTokens(
      messages.slice(cut.startMsgIdx, cut.cutMsgIdx));
    // The replacement priced exactly as the ladder would splice it: the fold
    // text under its deterministic id and marker.
    const replacement: OpencodeMessage = {
      id: tierFoldMessageId(messageContentHash(firstKept)),
      role: 'user',
      content: [{ type: 'text', text }],
      racoonsTier: { kind: 'folded', sha256: sha256Sync(toBytes(text)) },
    };
    const replacementTokenCount = estimateMessagesTokens([replacement]);
    if (replacementTokenCount >= shadowedTokenCount) {
    return concludeFold('no-shrink', { shadowedTokenCount, replacementTokenCount });
    }
    const saving = Math.round((shadowedTokenCount - replacementTokenCount) * scale);
    // ADR-0100: the dry fold is priced on the post-pass reading, so the pass's
    // own removal is already in the depth the T2-line check compares.
    const postFoldTokens = Math.max(0, postPassReading - saving);
    /*
     * ADR-0112 decision 2 / ISSUE-1271: the ladder reads each share at its own
     * rung on this host too. `softLine` is the core's `t2SoftLine`, the line the
     * total after the tier-1 pass answers to; `t3SoftLine` is the core's tier-3
     * line, the line the total after the tier-2 fold answers to. Both are row
     * facts here: the priced projection describes the surface the fold leaves,
     * not a reason to refuse a fold that can be written.
     */
    const t3SoftLine = entry.pruneTrigger.t3SoftLine;
    /*
     * ISSUE-1352 / ADR-0129 decision 4: the fold is written whenever the quote
     * can fold it. The tier-2 and tier-3 lines are read off the measured
     * reading the fold leaves, so a priced projection over either line decides
     * nothing here: the projection is an estimate, and refusing the fold on it
     * abandoned a fold the next surface could pay for. ADR-0132's press is the
     * same rule with the caller's own reason to fold.
     */
    journal('tier-hijack', {
      sessionId, requestKind: 'compaction',
      decision: 'write-t2',
      ...(manualFold && t3SoftLine !== null
        && postFoldTokens >= t3SoftLine ? { nextDecision: 'measured-reading' } : {}),
      reading: postPassReading, prePassReading: reading,
      scale: entry.tiers.wirePerLocal === null ? 'local' : 'wire-scaled',
      localEstimate: postPassLocalEstimate, window: windowTokens, softLine, t3SoftLine,
      shadowedTokenCount, replacementTokenCount, postFoldTokens,
      keepID, forcedT1: true,
      ...(foldOnlyReason === null && !tierOneSufficed ? {} : {
        t1Sufficient: true,
        ...(foldOnlyReason === null ? {} : { call: foldOnlyCall, reason: foldOnlyReason }),
      }),
    });
    const nextTiers = recordT2Fold(messages, entry.tiers, cut.cutMsgIdx, text, cut.startMsgIdx);
    if (nextTiers === null) {
      // The record refused the span, so no fold can be written for it and the
      // surface is untouched; tier 3 runs at once on it, fail closed.
      skip('anchor-failed');
      return afterFallthrough(
        await summarizeAtHijack(entry, input, messages, startedHostCompactionGeneration));
    }
    entry.compactionGeneration += 1;
    entry.pruneTrigger.noteT2FoldCompleted();
    entry.tiers = {
      ...nextTiers, trigger: entry.pruneTrigger.snapshot(), liveRevision: null,
    };
    entry.persistTierState();
    // ISSUE-1170: only after the T2 record's tier write runs does its raw
    // shadowed bytes and removal count reach the carrier. A refused record
    // never reaches this line and adds nothing.
    entry.addCrematedBytes(landedCrematedDelta('t2', nextTiers.fold));
    // ADR-0103 decision 7 / ISSUE-915: the surface the host replays is about to
    // change, so the idle turn-end fact stands on ordinals that no longer exist.
    entry.completedThroughTurnOrdinal = null;
    entry.port.clearCompletedTurnFact?.();
    // ISSUE-1417: the host, not this adapter, writes the compaction record for
    // this answer; the fold is durable while that record is only owed.
    entry.foldAwaitingHostRecord = true;
    (input as { result?: unknown }).result = {
      summary: text,
      metadata: { keepID, racoonsTier: 'folded' },
    };
    return 'answered';
  }

  /**
   * ISSUE-1430 / ADR-0141: how long a host compaction point waits for our own
   * mutating lane before it gives the fold up. The bound is the in-flight ask's
   * own deadline; when no ask is in flight (an apply or a held port), the
   * shipped ask bound stands in, because the point still never races a second
   * lane. A wait that runs out is retryable: the caller journals it and leaves
   * the tier-2 queue standing for the next point.
   */
  async function waitForAskAndApply(
    entry: OpencodeSessionEntry,
  ): Promise<{ readonly settled: boolean; readonly waitedMs: number; readonly boundMs: number }> {
    const startedAtMs = clock.nowMs();
    const askDeadlineAtMs = entry.askInFlight ? entry.askWaitDeadlineAtMs : null;
    let boundMs = askDeadlineAtMs === null
      ? OPENCODE_ASK_TIMEOUT_MS
      : Math.max(0, askDeadlineAtMs - startedAtMs);
    let deadlineAtMs = startedAtMs + boundMs;
    /** Sleeps without holding the process open when the wait wins the race. */
    const sleepFor = (ms: number): Promise<void> => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, Math.floor(ms)));
      timer.unref?.();
    });
    const waitWithin = async (promise: Promise<void>): Promise<boolean> => Promise.race([
      promise.then(() => true),
      sleepFor(deadlineAtMs - clock.nowMs()).then(() => false),
    ]);
    /**
     * ISSUE-1446: the ask's lane republishes a later end when its correction turn
     * starts, at most `askTimeoutMs` after that turn began and so at most twice
     * the configured deadline after the ask left. A point that began waiting
     * inside the first race holds the first end as its bound; when that bound
     * runs out while the ask is still in flight, the lane's real end is still
     * ahead, so the wait moves to the republished end instead of expiring a
     * healthy lane. The publication is the only writer of that end, which keeps
     * the extension finite.
     */
    const extendWaitToRepublishedEnd = (): boolean => {
      const end = entry.askInFlight ? entry.askWaitDeadlineAtMs : null;
      if (end === null || end <= deadlineAtMs) return false;
      deadlineAtMs = end;
      boundMs = end - startedAtMs;
      return true;
    };
    if (entry.askInFlight) {
      while (entry.askInFlight) {
        const ask = entry.askSettled;
        if (ask === null) {
          // A flag with no published promise (a seeded entry): poll a macrotask
          // at a time, still inside the same bound.
          if (clock.nowMs() >= deadlineAtMs && !extendWaitToRepublishedEnd()) break;
          await sleepFor(1);
          continue;
        }
        if (await waitWithin(ask)) break;
        if (clock.nowMs() >= deadlineAtMs && !extendWaitToRepublishedEnd()) break;
      }
      if (entry.askInFlight) {
        return { settled: false, waitedMs: clock.nowMs() - startedAtMs, boundMs };
      }
      /**
       * ISSUE-1430: the ask resolves inside `askPass`'s `finally`, one
       * microtask before the lane that owns it continues into the apply. Yield
       * one macrotask so that continuation can publish `applySettled` before
       * this wait reads it; without the yield the point could see no apply and
       * start its own lane beside the step's.
       */
      await sleepFor(0);
    }
    for (;;) {
      if (!entry.askInFlight && entry.requestOnlyGate === null && entry.applySettled === null) {
        return { settled: true, waitedMs: clock.nowMs() - startedAtMs, boundMs };
      }
      const remainingMs = deadlineAtMs - clock.nowMs();
      if (remainingMs <= 0) {
        return { settled: false, waitedMs: clock.nowMs() - startedAtMs, boundMs };
      }
      const waits: Promise<void>[] = [];
      if (entry.requestOnlyGate !== null) waits.push(entry.requestOnlyGate);
      if (entry.applySettled !== null) waits.push(entry.applySettled);
      if (waits.length === 0) {
        await sleepFor(1);
        continue;
      }
      const won = await Promise.race([
        Promise.all(waits).then(() => true),
        sleepFor(remainingMs).then(() => false),
      ]);
      if (!won && clock.nowMs() >= deadlineAtMs) {
        return { settled: false, waitedMs: clock.nowMs() - startedAtMs, boundMs };
      }
    }
  }

  async function requestOnlyStep(
    kind: OpencodeRequestOnlyKind, input: OpencodeSessionContext,
  ): Promise<void> {
    // ISSUE-420: a callback the host kept after cleanup does nothing.
    if (closing) return;
    const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
    const skip = (reason: OpencodeRequestOnlyReason, extra: Record<string, unknown> = {}): void => {
      journal('request-only', { sessionId: sessionId.length === 0 ? null : sessionId,
        requestKind: kind, applied: false, reason, ...extra });
    };
    if (sessionId.length === 0) { skip('no-session'); return; }
    let entry = sessions.get(sessionId);
    if (entry === undefined) {
      /**
       * ISSUE-934: this request arrived before any `context` firing opened the
       * session, as a compaction the host rebuilds from its raw rows after a
       * restart does. The mount opens the session the way that first firing
       * would, so the open's fork and host-compaction guards run (ADR-0095),
       * the durable ask verdicts, banked ledger rows and window units are
       * restored, and the ordinary lane below replays the restored tiers and
       * then applies the removals this session already settled. Only a request
       * this mount cannot open — a released id (ISSUE-407), a refused storage
       * target, or a mount that is closing — keeps the read-only branch under
       * this open.
       */
      const opened = await sessionFor(sessionId);
      if (opened !== null) entry = opened;
    }
    if (entry === undefined) {
      /**
       * ADR-0095 (design §3, §5): a compaction after a restart rebuilds the
       * request from the host's raw rows before the first `context` firing
       * opened this session. The durable `tiers` is read read-only and replayed
       * onto the outgoing array; the anchors verify the span, so a compaction
       * subset that dropped the chain head refuses (`tier-anchor-moved`) and
       * the request ships raw rather than grafting a summary onto the wrong
       * prefix.
       */
      if (tiered !== null && kind === 'compaction' && Array.isArray(input.messages)) {
        let coldTiers: DurableTierState | null = null;
        try {
          const target = sessionStorage(selection, sessionId);
          /**
           * ISSUE-934: the durable install fact names the session its state
           * was written for. A record that names another session is a fork's
           * copy of its parent's state; replaying its fold would graft the
           * parent's summary onto the child's prefix. The copy is refused and
           * cleared, exactly as the session open does for a fork (ISSUE-887).
           */
          const priorInstall = readDurableInstall(target,
            message => journal('mount-state-error', { sessionId, fact: 'install', message }));
          if (priorInstall !== null && priorInstall.sessionId !== sessionId) {
            const cleared = clearDurableTierState(target);
            if (!cleared.ok) {
              journal('mount-state-error', { sessionId, fact: 'tiers',
                message: cleared.message ?? 'unknown write failure' });
            }
            journal('tier-replay-refused', {
              sessionId, requestKind: kind, reason: 'foreign-install-state',
              detail: 'the durable tier state names another session; a fork copy is never '
                + 'replayed onto this session\'s prefix',
            });
          } else {
            coldTiers = readDurableTierState(target,
              message => journal('mount-state-error', { sessionId, fact: 'tiers', message }));
          }
        } catch { coldTiers = null; }
        if (coldTiers !== null) {
          const replay = replayTierState(input.messages as OpencodeMessage[], coldTiers);
          if (replay.ok && replay.applied) {
            (input.messages as OpencodeMessage[]).splice(0, input.messages.length, ...replay.messages);
            journal('request-only', { sessionId, requestKind: kind,
              applied: true, reason: 'tier-replay-only' });
            return;
          }
          /**
           * ISSUE-887: a refused replay is named here as the transform lane
           * names it. Only `applied` yields the early success return; a refusal
           * still falls through to `no-session`, which is the truthful outcome.
           */
          if (!replay.ok) {
            journal('tier-replay-refused', {
              sessionId, requestKind: kind, reason: replay.reason, detail: replay.detail,
            });
          }
        }
      }
      skip('no-session');
      return;
    }
    /**
     * ADR-0095 (design §5): the T3 handshake runs BEFORE every skip. The live
     * ladder's `session.generate` request is the one outgoing array that
     * carries its prefix; matching it here — and ONLY here — sets
     * `prefixConfirmed`, after the array in place is `lastMessages`' prefix
     * plus the host's own prompt.
     */
    if (kind === 'generate' && entry.t3InFlight !== null && Array.isArray(input.messages)) {
      if (matchAndApplyT3GenerateHook(entry.t3InFlight, input.messages as OpencodeMessage[])) {
        journal('tier-replay', { sessionId, via: 'generate', kind: 't3' });
        return;
      }
      /**
       * ISSUE-887: the prompt did not match, so this generate request is not
       * the T3 call — a concurrent ask's own request, most likely. The summary
       * fails closed as `prefix-unconfirmed`; this request falls through as an
       * ordinary request-only generate, so the settled removals below can
       * still apply to it.
       */
      journal('t3-sentinel-miss', { sessionId,
        reason: 'the live T3 prompt is not this generate request; the summary fails closed '
          + 'as prefix-unconfirmed and this request continues as a request-only generate '
          + '(settled removals may still apply)' });
    }
    // ADR-0089 decision 3 (ISSUE-723): before the apply, the compaction lane
    // claims the record the mount asked for and sets `result` for it — always
    // set on that one record, so the host never summarizes. For any other
    // compaction nothing is set, and the ADR-0074 apply below runs as it
    // ships. The claim runs before the lane's own skips, so an ask or an
    // apply in flight cannot leave our record's `result` unset.
    let ours = false;
    if (kind === 'compaction') {
      ours = await setOwnWindowRecordResult(entry, input);
    }
    /**
     * ISSUE-1430 / ADR-0141: when the host compacts while our own ask is still
     * in flight, the point waits for the ask and the apply that follows it, then
     * serves the fold. It never refuses with a short `busy` and never starts a
     * second mutating lane. The wait is bounded by the ask's own deadline; only
     * a wait that runs out is refused, and that refusal is retryable: the queue
     * is left standing for the next point.
     *
     * A generate request never waits for its own ask: it is the ask's request.
     * A point whose window record is already ours (`ours`) has its result set,
     * so it takes the existing busy checks below.
     */
    if (!ours && kind === 'compaction'
      && (entry.askInFlight || entry.applyInFlight || entry.requestOnlyGate !== null)) {
      const waited = await waitForAskAndApply(entry);
      if (!waited.settled) {
        skip('ask-wait-expired', {
          active: entry.askInFlight ? 'ask' : 'apply',
          waitedMs: waited.waitedMs,
          boundMs: waited.boundMs,
          retryable: true,
        });
        return;
      }
      // The wait is named so the journal proves the point waited rather than
      // skipped: the same call now serves the fold.
      skip('ask-waited', {
        waitedMs: waited.waitedMs, boundMs: waited.boundMs, retryable: false,
      });
    }
    if (entry.requestOnlyGate !== null) { skip('busy', { active: 'request-only' }); return; }
    if (entry.applyInFlight) { skip('busy', { active: 'apply' }); return; }
    if (entry.askInFlight && kind !== 'generate') { skip('busy', { active: 'ask' }); return; }
    /**
     * ADR-0095 (design §5): the host rebuilds a compaction or non-T3 generate
     * request from raw rows, so the ladder's splice is gone from it. Replay the
     * durable tier records before the settle check — never onto OUR record's
     * window, which already carries the stored-removal surface (ADR-0091), and
     * never onto a T3 request whose prompt the sentinel missed.
     */
    let tierReplayApplied = false;
    if (tiered !== null && !ours
      && !(kind === 'generate' && entry.t3InFlight !== null)
      && Array.isArray(input.messages)
      && (entry.tiers.fold !== null || entry.tiers.summaries.length > 0)) {
      const replay = replayTierState(input.messages as OpencodeMessage[], entry.tiers);
      if (replay.ok && replay.applied) {
        (input.messages as OpencodeMessage[]).splice(0, input.messages.length, ...replay.messages);
        tierReplayApplied = true;
      } else if (!replay.ok) {
        /**
         * ISSUE-887: the anchors refused this request's array, so the ladder
         * grafts nothing onto it. Named with the lane it came from; the
         * request-only settled-removal apply below still runs as it ships.
         * ISSUE-1012 review: the condition is logically redundant — the guard
         * above requires a fold or a summary record, so `replayTierState`'s
         * records list is never empty and an `ok` result is always `applied`
         * (`tier-state.ts`). It stays as the type narrowing that makes
         * `.reason` and `.detail` readable on the refusal arm.
         */
        journal('tier-replay-refused', {
          sessionId, requestKind: kind, reason: replay.reason, detail: replay.detail,
        });
      }
    }
    /**
     * ADR-0103: a queued tier 2 answers the host's compaction hook. It runs
     * after the durable-tier replay, so the fold is planned on the array the
     * host rebuilds, and before the settled-removal apply, so the queue is
     * spent before any structural action. An answered hook returns at once:
     * the host replaces this array with its checkpoint row and kept tail, so
     * nothing on it ships. ISSUE-1007: a hook the forced pass answered or
     * already applied returns too; only `unchanged` falls through to the
     * ordinary lane.
     */
    if (kind === 'compaction' && !ours) {
      /**
       * ISSUE-1021: the whole hook call is the window in which one
       * `session.compaction.started` is this compaction's own. The flag is set
       * before the first await so the event cannot land between the call's
       * entry and its own start marker.
       */
      entry.compactionHookInFlight = true;
      entry.compactionHookOwnStartSeen = false;
      let foldAnswer: 'answered' | 'pass-applied' | 'unchanged';
      try {
        foldAnswer = await answerCompactionWithQueuedFold(entry, input);
      } finally {
        entry.compactionHookInFlight = false;
        entry.compactionHookOwnStartSeen = false;
      }
      if (foldAnswer !== 'unchanged') return;
    }
    if (entry.askVerdicts.size === 0 && entry.appliedPlans.size === 0
      && entry.windowPending.length === 0 && entry.windowLanded.length === 0) {
      if (tierReplayApplied) {
        journal('request-only', { sessionId, requestKind: kind,
          applied: true, reason: 'tier-replay-only' });
      } else {
        skip('nothing-settled');
      }
      return;
    }
    const messages = Array.isArray(input.messages) ? input.messages : null;
    if (messages === null || messages.length === 0) { skip('no-array'); return; }
    let release: () => void = () => {};
    entry.requestOnlyGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const snapshot = entry.port.observe(messages);
      const window = entry.windowTokens
        ?? Math.max(1, estimateRequestTokens(estimateMeter, snapshot, entry.lastPrefix));
      const outcome = await applyOpencodeSettledRemovals({
        entry, kind, messages, snapshot, window, journal,
      });
      journal('request-only', {
        sessionId, requestKind: kind, revision: outcome.revision,
        applied: outcome.applied, removals: outcome.removals,
        skipped: outcome.skipped, cancelled: outcome.cancelled,
        eventId: outcome.eventId, intentId: outcome.intentId,
        // The configured host window when the mount has one; else the content
        // estimate, named as an estimate and never as a window.
        ...(entry.windowTokens === null
          ? { contentEstimate: window } : { window: entry.windowTokens }),
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.committed === undefined ? {} : { committed: outcome.committed }),
        ...(outcome.staleVerdicts ? { staleVerdicts: true } : {}),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        // ISSUE-638: what the document carried, by lane, so a generate row shows
        // an L1 proof rode it.
        ...(outcome.origins === undefined ? {} : { origins: outcome.origins }),
        // ISSUE-638: the port's own refusal code and detail ride the row, so a
        // refused request-only apply is not collapsed to a bare `host-error`.
        ...(outcome.refusal === undefined ? {} : { refusal: {
          code: outcome.refusal.code, reason: outcome.refusal.reason,
          detail: outcome.refusal.detail,
        } }),
      });
      // Design §6 cases 1, 2 and 4 (ISSUE-726, ISSUE-727): a session whose
      // record route cannot carry the pending units on this request has them
      // apply here too — a compaction or generate request is built from raw
      // rows and would otherwise carry the bytes. Case 3 (ISSUE-727) reads the
      // landed units on the same request-only array: the bytes return on every
      // raw-row ask, so they leave this request while the unit stays landed.
      applyWindowFallbackOnRequest(entry, messages, kind);
      applyLandedWindowFallbackOnRequest(entry, messages, kind);
    } catch (error) {
      journal('request-only-error', { sessionId, requestKind: kind, stage: 'apply',
        message: error instanceof Error ? error.message : String(error) });
    } finally {
      entry.requestOnlyGate = null;
      release();
      /**
       * Put the shared port back on the array the turn lanes hold, so a later
       * idle that runs before the next context hook observes the array it
       * means. A `null` last array (a request this mount saw with no
       * context hook) leaves the port on this request; the next observe
       * replaces it either way.
       */
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch { /* restore only */ }
      }
    }
  }

  /** The digest a prompt or answer is journalled by. */
  function sha256Of(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  }

  /**
   * The prompt digest when this context hook IS a timed-out ask re-entering
   * (ISSUE-421), null otherwise. The transient `session.generate` request is
   * one user message whose text is the ask prompt; the turn's own request
   * carries a conversation, so the shape is the second half of the identity
   * and a main request that merely holds the table as history never matches.
   */
  function abandonedAskPrompt(
    entry: OpencodeSessionEntry, messages: readonly OpencodeMessage[],
  ): string | null {
    if (entry.abandonedAskPromptDigests.size === 0) return null;
    if (messages.length !== 1) return null;
    const only = messages[0];
    if (only === undefined || only.role !== 'user') return null;
    const text = only.content
      .filter((part): part is OpencodeTextPart => part.type === 'text'
        && typeof part['text'] === 'string')
      .map(part => part.text)
      .join('');
    const digest = sha256Of(text);
    return entry.abandonedAskPromptDigests.has(digest) ? digest : null;
  }

  /**
 * The lane an ask left from. `compaction` is ADR-0100's forced tier-1 pass at
 * the host's compaction hook; the other three are the request-time lanes.
 */
type OpencodeAskOrigin = 'step' | 'idle' | 'command' | 'compaction';

  /** One named line for an ask the durable ledger refuses (ISSUE-447). */
  function journalAskStanddown(
    entry: OpencodeSessionEntry, origin: OpencodeAskOrigin,
    reason: OpencodeAskStanddownReason,
  ): void {
    journal('ask-standdown', {
      sessionId: entry.sessionId, origin, reason,
      message: reason === 'ledger-unavailable'
        ? 'the ledger read failed; standing down rather than paying for a table the '
          + 'engine cannot apply'
        : 'an unfinished prepared intent is waiting for recovery; the engine would '
          + 'answer recovery-pending',
    });
  }

  /**
   * What one ask attempt did: a readable fire, an attempted send, no table, or
   * a named guard refusal (ISSUE-468). A claim refusal is not the same fact as
   * "nothing was tableable": the batch held rows and the ask was suppressed.
   * ISSUE-486: a unit claim lives in the batch builder, so the refusal it
   * causes is returned here as `claimed-unit`, a sibling of the revision claim,
   * instead of being reported as an empty crossing.
   */
  type AskOutcome = 'fired' | 'attempted' | 'no-table' | 'claimed-revision'
    | 'claimed-unit' | 'ask-in-flight';

  /**
   * ISSUE-486: the batch held tableable rows and every one was dropped by a
   * durable unit claim, so no prompt was built. That is a named suppression,
   * not an empty crossing, and the three lanes journal it as `claimed-unit`.
   */
  function unitClaimSuppressed(batch: OpencodeAskBatch | null): boolean {
    return batch !== null && batch.rows.length === 0 && batch.dropped.asked > 0;
  }

  /**
   * The prune table ask. One `session.generate` per depth crossing (or per
   * revision in the explicit bench-only lane), only when `askGrammar` is on and
   * the pass still holds a seen, unsettled unit that an already-sent request
   * carried.
   *
   * The pass is core's: the caller built it with `planPrunePass`, so this
   * function only sends the table, reads the reply through the adapter's
   * `jsonl-20-nokeepall` reader, records the bookkeeping, and returns the
   * accepted `forgetall` and partial `keeplines` answers for the one apply that
   * follows. L1 and the dedupe are in the same plan and apply with the answers,
   * exactly as dsh's pass does.
   *
   * **It runs after the at-rest commit, before the prune apply.** That is dsh's
   * order: the at-rest rules run first, then the prune reads the surface they
   * left. The table therefore describes the array the host is about to send.
   *
   * Guards, unchanged:
   *   - one ask at a time (`askInFlight`); a generate request that re-enters the
   *     hook is skipped whole by `transformStep`;
   *   - a revision already asked is never asked again (`askedRevisions`);
   *   - every tabled unit is claimed before the call, so a re-entrant delivery
   *     sees it as asked.
   *
   * **`fired` is a readable reply.** A generate that throws or a reply with no
   * readable verdict at all is an `ask-error`, never a fire: its units are
   * released for at most one retry. A timeout is an `ask-error` and never a
   * fire too, but it is terminal for its units: the abandoned host call cannot
   * be cancelled, so its units stay claimed and are never generated again. A
   * reply the grammar read but refused is a fire: the model answered, and the
   * refusal keeps the unit.
   *
   * **No per-session fire cap** (ADR-0060). The only bounds are the guards above.
   *
   * Returns the outcome and the accepted `forgetall` answers.
   */
  async function askPass(
    entry: OpencodeSessionEntry, origin: OpencodeAskOrigin,
    batch: OpencodeAskBatch,
  ): Promise<{ readonly outcome: AskOutcome;
    readonly answers: ReadonlyMap<UnitId, WireAnswer> }> {
    const generate = options.askGenerate;
    if (askGrammar === undefined || generate === undefined) {
      return { outcome: 'no-table', answers: new Map() };
    }
    if (batch.prompt === null || batch.rows.length === 0) {
      return { outcome: 'no-table', answers: new Map() };
    }
    // One ask at a time per session, and one ask per revision however the claim
    // moved. A host whose generate request re-enters this hook is stopped at
    // `transformStep`; this is the second lock.
    if (entry.askInFlight) return { outcome: 'ask-in-flight', answers: new Map() };
    if (entry.askedRevisions.has(batch.revision)) {
      return { outcome: 'claimed-revision', answers: new Map() };
    }
    /**
     * ISSUE-1430 / ADR-0141: the ask's own lifetime is published before the
     * host call leaves, so a host compaction point that lands while this ask is
     * in flight waits for it instead of refusing the fold. The bound is the
     * ask's own deadline; with the deadline off (`0`) the shipped harness
     * bound stands in, because the point must not wait forever.
     */
    let settleAsk: () => void = () => {};
    entry.askSettled = new Promise<void>((resolve) => { settleAsk = resolve; });
    entry.askWaitDeadlineAtMs = clock.nowMs()
      + (askTimeoutMs > 0 ? askTimeoutMs : OPENCODE_ASK_TIMEOUT_MS);
    entry.askInFlight = true;
    try {
      return await askOnce(entry, origin, generate, batch);
    } finally {
      entry.askInFlight = false;
      entry.askSettled = null;
      entry.askWaitDeadlineAtMs = null;
      settleAsk();
      settleCompactionRearm(entry);
    }
  }

  /**
   * Take a compaction's deferred latch re-arm once no ask and no apply is
   * running (ISSUE-423). Safe to call on every window close: it does nothing
   * when nothing was deferred or another window still holds the latch.
   */
  function settleCompactionRearm(entry: OpencodeSessionEntry): void {
    if (!entry.compactionRearmDeferred || entry.askInFlight || entry.applyInFlight) return;
    entry.compactionRearmDeferred = false;
    if (!entry.pruneTrigger.enabled) return;
    entry.pruneTrigger.noteNativeCompaction();
    /**
     * ISSUE-1176 / ADR-0104 decision 2 / ADR-0106 decision 8: the deferred end
     * path takes the same shared cold boundary as the direct one, so the first
     * post-compaction reading is the baseline. ADR-0106 decision 3 then puts
     * the next fire at baseline plus the bar, capped by the host point.
     */
    entry.pruneTrigger.noteColdBoundary();
    /**
     * ISSUE-916: the deferred branch saved the trigger from BEFORE this re-arm,
     * so without this write a restart restores the pre-compaction baseline and
     * the latch fires against the old request boundary. Save the re-armed
     * trigger now that the window that held it has closed (dsh ISSUE-336).
     * ISSUE-928: the snapshot is saved in single-tier mode too.
     */
    entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
    entry.persistTierState();
  }

  async function askOnce(
    entry: OpencodeSessionEntry,
    origin: OpencodeAskOrigin,
    generate: NonNullable<OpencodeMountOptions['askGenerate']>,
    batch: OpencodeAskBatch,
  ): Promise<{ readonly outcome: AskOutcome;
    readonly answers: ReadonlyMap<UnitId, WireAnswer> }> {
    // Claim before the call: the guard is the revision and the unit set, so a
    // second delivery for the same array reaches neither a row nor a send.
    entry.askedRevisions.add(batch.revision);
    for (const unitId of batch.unitIds) entry.askedUnitIds.add(unitId);
    // ISSUE-409: the claim is durable BEFORE the paid request leaves. A process
    // death during the call then restores the revision and unit claims, so the
    // unit is never generated a second time for a revision already asked.
    entry.persistAskState();
    // ISSUE-423: the ask carries the compaction generation it was built under.
    // A compaction observed on the event lane while it runs bumps the entry's
    // generation, and the reply is then refused by name instead of stored.
    entry.askGeneration = entry.hostCompactionGeneration;
    /**
     * The unit each TABLE row addresses, keyed by the pass index the row
     * carries. The table can leave gaps (a settled or unseen row is filtered),
     * so the row's index is not its position in `batch.rows` and a positional
     * lookup would name the wrong unit.
     */
    const unitByIndex = new Map<number, UnitId>(
      batch.rows.flatMap((row, position) => {
        const unitId = batch.unitIds[position];
        return unitId === undefined ? [] : [[row.index, unitId] as const];
      }),
    );
    const promptSha256 = sha256Of(batch.prompt ?? '');
    const startedAtMs = clock.nowMs();
    const claimed = {
      sessionId: entry.sessionId, origin, revision: batch.revision,
      /**
       * The mount-option id this mount was opened with (`crematorAskGrammar`).
       * It is not the wire grammar: `promptGrammar` below names the message and
       * reader that actually ran (`jsonl-20-nokeepall`, ISSUE-509).
       */
      grammar: askGrammar,
      promptGrammar: OPENCODE_ASK_PROMPT_GRAMMAR,
      generation: entry.askGeneration,
      /** The pass round the answers are stamped with, not a separate fire count. */
      round: batch.round,
      cadence: entry.pruneTrigger.enabled ? 'depth' : 'per-revision',
      rowCount: batch.rows.length, indices: [...batch.indices],
      unitIds: [...batch.unitIds], promptSha256, promptChars: batch.prompt?.length ?? 0,
      floorBytes: batch.floorBytes, dropped: batch.dropped,
      retry: OPENCODE_ASK_RETRY, refusedRetry: OPENCODE_ASK_REFUSED_RETRY,
      timeoutMs: askTimeoutMs,
    };
    /**
     * A failed ask gives its units to a later revision, once. The unit is
     * removed from the claimed set only while it has not retried before; the
     * revision stays claimed, so the same delivery cannot re-run it.
     */
    const releaseForRetry = (): void => {
      for (const unitId of batch.unitIds) {
        if (entry.retriedUnitIds.has(unitId)) continue;
        entry.askedUnitIds.delete(unitId);
        entry.retriedUnitIds.add(unitId);
      }
    };
    /**
     * `terminal` is the timeout's and the interrupt's policy. The host call is
     * abandoned, not cancelled (`OpencodeGenerateInput` carries no AbortSignal),
     * so releasing the units would let a later revision table and generate the
     * same unit while the first call may still be running: two live ask requests
     * and a spend that is either double-counted or unmeasured. Both a timeout
     * and an interrupt therefore keep the permanent claim and journal `retry:
     * 'none'`, `terminal: true`. Every other ask-error stage keeps its one retry.
     */
    const fail = (stage: string, message: string, extra: Record<string, unknown> = {},
      terminal = false): {
      readonly outcome: AskOutcome; readonly answers: ReadonlyMap<UnitId, WireAnswer> } => {
      if (!terminal) releaseForRetry();
      journal('ask-error', {
        ...claimed, stage, message,
        durationMs: clock.nowMs() - startedAtMs,
        applied: false, requestKind: 'ask',
        ...(terminal ? { retry: 'none', terminal: true } : {}),
        ...extra,
      });
      // ISSUE-409: a failed ask moved units into the retry record (or kept the
      // terminal claim), so the durable identity follows it.
      entry.persistAskState();
      return { outcome: 'attempted', answers: new Map() };
    };
    let text = '';
    let usage: OpencodeUsageRow | null = null;
    /**
     * ISSUE-522 (dsh parity): a paid ask that LEAVES the seam advances the fire
     * count even when its reply cannot be read. The request was spent, so the
     * next ask must state the 40 percent repeat share line rather than repeat the
     * 70 percent first-ask one. A timeout, interrupt or close that never received
     * a reply keeps the old policy: it is not a fire (ISSUE-509).
     */
    const countUnreadableFire = (): void => {
      entry.askFires += 1;
      entry.persistAskState();
    };
    try {
      const call = generate({ sessionID: entry.sessionId, prompt: batch.prompt ?? '' });
      /**
       * One abandoned call's obligation (ISSUE-396, ISSUE-410). Settlement
       * releases it unless a late step row already consumed it: the counter is
       * decremented by whichever arrives first, never twice.
       */
      const abandon = (): void => {
        entry.abandonedAsks += 1;
        const settled = (): void => {
          if (entry.abandonedAsksConsumed > 0) entry.abandonedAsksConsumed -= 1;
          else entry.abandonedAsks -= 1;
        };
        void call.then(settled, settled);
      };
      const raced = await (async () => {
        /**
         * ISSUE-413: the host's generate takes no `AbortSignal`, but the event
         * stream reports `session.execution.interrupted` for this session. The
         * waiter is registered only while the call runs; the event lane resolves
         * it with the host's reason, so the ask stops waiting now instead of at
         * the deadline.
         */
        let interruptReason = '';
        let signalInterrupt: () => void = () => {};
        const interrupted = new Promise<void>(resolve => { signalInterrupt = resolve; });
        const onInterrupt = (reason: string): void => {
          interruptReason = reason;
          signalInterrupt();
        };
        entry.askInterrupts.add(onInterrupt);
        try {
          const race = await askWithinDeadline(call, askTimeoutMs, closed, interrupted);
          return { race, interruptReason };
        } finally {
          entry.askInterrupts.delete(onInterrupt);
        }
      })();
      if (raced.race.status === 'interrupted') {
        /**
         * A user (or shutdown/superseded) interrupt ended the turn. The host
         * call cannot be cancelled, so it is abandoned exactly like a timeout:
         * the units keep their permanent claim and no retry is offered, but the
         * lane stops waiting and names the interrupt now.
         */
        entry.abandonedAskPromptDigests.add(promptSha256);
        abandon();
        return fail('interrupt',
          `the session was interrupted (${raced.interruptReason || 'host'}) before the ask `
          + 'replied; the host call cannot be cancelled, so the units stay claimed with no '
          + 'retry',
          { interruptReason: raced.interruptReason || 'host' }, true);
      }
      const race = raced.race;
      if (race.status === 'closed') {
        /**
         * ISSUE-425: the mount closed while this ask was waiting with its
         * deadline off. The host call is not cancelled (no `AbortSignal`), so
         * it is abandoned like a timed-out one; teardown no longer waits on it.
         */
        abandon();
        journal('ask-close', {
          ...claimed, stage: 'close', durationMs: clock.nowMs() - startedAtMs,
          applied: false, requestKind: 'ask',
          abandonedPromptSha256: promptSha256,
        });
        return { outcome: 'attempted', answers: new Map() };
      }
      if (race.status === 'timeout') {
        /**
         * ISSUE-396: the abandoned call is not cancelled — it can still end a
         * step after the lock cleared. Count it until it truly settles so its
         * late unstated row stays in the ask lane and never pairs a main
         * estimate. The lane itself does not wait.
         *
         * ISSUE-421: the prompt digest survives the timeout and identifies the
         * abandoned request if the host still delivers its context hook.
         */
        entry.abandonedAskPromptDigests.add(promptSha256);
        abandon();
        return fail('timeout',
          `the ask produced no reply within ${String(askTimeoutMs)} ms; the request may still `
          + 'be running in the host, and this lane does not wait for it. The units stay claimed '
          + 'with no retry: a second generate for them could run beside the abandoned one',
          {}, true);
      }
      if (race.status === 'rejected') throw race.error;
      const answer = race.value;
      text = typeof answer?.text === 'string' ? answer.text : '';
      /**
       * The host's own reading of this ask (ISSUE-538). 2.4.0's
       * `session.generate` answer declares `{text, tokens, cost}`, so the call
       * this mount made is the exact source; the open `usage` field is the
       * older/mock seam and loses to the declared shape. The replay-only
       * `session.usage.recorded` event is not on the plugin's event stream
       * (`meter.ts` carries the evidence), so nothing is subscribed for it and
       * this answer is not a step row: it never enters the main estimate queue.
       * A host that states neither leaves `usage` null, which the journal names
       * `unmeasured-host`; the captured estimate stays the bench's fallback.
       */
      usage = generateUsageRow(answer, `ask:${String(entry.askFires + 1)}`);
    } catch (error) {
      return fail('generate', error instanceof Error ? error.message : String(error));
    }
    /**
     * Parse before the verdict bookkeeping. A reply the reader can read is the
     * usual fire; a reply that carries no verdict at all is an `ask-error` and
     * gives its units back for the one retry. The readable test is a row the
     * grammar answered OR a row the grammar refused with a code other than
     * `answer-unreadable`. An unreadable reply still spent its request, so it
     * advances the fire count (ISSUE-522) while storing no verdict.
     */
    let parsed;
    try {
      parsed = readOpencodeAskAnswer(batch, text);
    } catch (error) {
      countUnreadableFire();
      return fail('parse', error instanceof Error ? error.message : String(error),
        { answerSha256: sha256Of(text), answerChars: text.length });
    }
    const answered = parsed.filter(row => row.status === 'answered').length;
    const refused = parsed.filter(row => row.status === 'refused').length;
    const readable = parsed.some(row => row.status === 'answered'
      || row.code !== 'answer-unreadable');
    if (!readable) {
      countUnreadableFire();
      return fail('parse',
        'the reply carried no readable verdict for this table; the request was spent, so the '
        + 'fire count advanced, and the units are released for at most one retry',
        { answerSha256: sha256Of(text), answerChars: text.length, answered, refused,
          codes: [...new Set(parsed.flatMap(row => (row.status === 'refused' ? [row.code] : [])))] });
    }
    /**
     * ISSUE-423: the host compacted while this ask was in flight. The reply
     * describes rows of an array that no longer exists, so it is refused by
     * name: no verdict is stored (no receipt can be recorded for the pre-ask
     * array), no fire is counted, and the units are released so a later
     * revision may table them again. The revision stays claimed, so the same
     * array is not asked twice.
     */
    if (entry.hostCompactionGeneration !== entry.askGeneration) {
      for (const unitId of batch.unitIds) {
        entry.askedUnitIds.delete(unitId);
        entry.retriedUnitIds.delete(unitId);
        entry.refusedRetriedUnitIds.delete(unitId);
      }
      journal('ask-error', {
        ...claimed, stage: 'compaction',
        generation: entry.hostCompactionGeneration, askGeneration: entry.askGeneration,
        answerSha256: sha256Of(text), answerChars: text.length,
        durationMs: clock.nowMs() - startedAtMs,
        applied: false, requestKind: 'ask',
        message: 'the host compacted while this ask was in flight; the reply names an array '
          + 'that no longer exists, so no verdict is stored and the units are released',
      });
      entry.persistAskState();
      return { outcome: 'attempted', answers: new Map() };
    }
    // A readable reply's fire (ISSUE-522 keeps the unreadable case's own count
    // above), persisted with the verdicts below (ISSUE-409).
    entry.askFires += 1;
    const outcome = bookkeepAnswers(entry, batch, parsed);
    // ISSUE-423: the generation these verdicts were read under. A compaction
    // before the apply makes them name a rewritten array, so the next transform
    // drops them by name rather than recording receipts for the pre-ask array.
    if (entry.askVerdicts.size > 0) entry.verdictGeneration = entry.askGeneration;
    // ISSUE-409: a readable verdict is durable before this ask returns, so a
    // process death between the reply and its apply loses nothing.
    entry.persistAskState();
    const answers = new Map<UnitId, WireAnswer>();
    for (const row of parsed) {
      if (row.status !== 'answered') continue;
      const action = row.answer.verdict.action;
      // A `keepall` (or a whole-range `keeplines` the reader normalized to it)
      // removes nothing, so it never reaches the merge. A `forgetall` and a
      // partial `keeplines` both go to the apply path as themselves; that path
      // re-emits a kept-line result or refuses a non-text one by name.
      if (action !== 'forgetall' && action !== 'keeplines') continue;
      const unitId = unitByIndex.get(row.index);
      if (unitId !== undefined) answers.set(unitId, row.answer);
    }
    journal('ask', {
      ...claimed, status: 'read',
      answerSha256: sha256Of(text), answerChars: text.length,
      answered, refused,
      kept: outcome.kept, excluded: outcome.excluded,
      terminal: outcome.terminal,
      /**
       * Every answered row is `keepall`, `forgetall` or a partial `keeplines`.
       * The reader refuses a literal `keepall` as `action-not-in-grammar` and
       * normalizes a whole-range `keeplines` to a clean `keepall`, so a journal
       * reader never sees an action the prompt did not teach as a keep or a
       * removal.
       */
      parsed: parsed.map(row => row.status === 'answered'
        ? { index: row.index, status: row.status, action: row.answer.verdict.action }
        // ISSUE-522: the reader's finer code rides as `detail` so a `mixed-keys`
        // row is distinguishable from any other `malformed-row` in the journal.
        : { index: row.index, status: row.status, code: row.code,
          ...(row.detail === undefined ? {} : { detail: row.detail }) }),
      durationMs: clock.nowMs() - startedAtMs,
      applied: false,
      requestKind: 'ask',
      /** The host's own reading when `session.generate` reported one. */
      usage: usage === null
        ? null : { ...usage.usage, reasoningTokens: usage.reasoningTokens },
      cacheReadTokens: usage?.cacheReadTokens ?? null,
      cacheWriteTokens: usage?.cacheWriteTokens ?? null,
      /** Telemetry only: the host's stated cost for this ask, or null. */
      costUsd: usage?.costUsd ?? null,
      usageSource: usage === null ? 'unmeasured-host' : 'host-generate',
    });
    /**
     * ADR-0022 §6 / ADR-0119 decision 2 (ISSUE-1272): the pass has exactly one
     * correction turn. A row this table refused is put to the model once more, in
     * core's own correction message — the bytes `src/prune-retry.ts` sends on dsh
     * — which names the row and states why its previous answer could not be
     * applied. A row refused there is final for this pass: it keeps its content,
     * no third ask exists, and the unit leaves the permanent claim so the next
     * pass tables the row again;
     */
    if (outcome.refused.length > 0) {
      const corrected = await sendCorrectionTurn(
        entry, batch, outcome.refused, claimed, generate, startedAtMs);
      for (const [unitId, answer] of corrected) answers.set(unitId, answer);
    }
    return { outcome: 'fired', answers };
  }

  /**
   * Records one readable fire's rows in the session's ask state.
   *
   * Every tabled unit was claimed before the request left. This function then
   * decides what the claim means:
   *
   * - an answered `forgetall` or partial `keeplines` stays claimed forever and
   *   its verdict is stored for the apply path;
   * - an answered `keepall` — the keep the reader normalized a whole-range
   *   `keeplines` into — releases the unit, so a later crossing tables it again
   *   (ADR-0050 decision 3; ISSUE-300 item 4). The model chose to keep the
   *   bytes now, not to forbid a later question;
   * - a refused row is handed back to the caller, which offers it ONE correction
   *   turn (ADR-0022 §6; ADR-0119 decision 2; ISSUE-1272). A refusal is final for
   *   its own pass: the row keeps its content, no third ask exists there, and the
   *   next pass tables the row again because it still holds no decision;
   * - a terminal `action-not-in-grammar` refusal (a literal `keepall`) keeps the
   *   permanent claim and spends no re-ask: the prompt never offered the action,
   *   so a second ask cannot change the reading.
   */
  function bookkeepAnswers(
    entry: OpencodeSessionEntry,
    batch: OpencodeAskBatch,
    parsed: readonly PruneAnswerRow[],
  ): {
    readonly kept: readonly { index: number; unitId: UnitId; action: string }[];
    readonly refused: readonly (PruneCorrectionReason & { readonly unitId: UnitId })[];
    readonly excluded: readonly { index: number; unitId: UnitId; code: string }[];
    readonly terminal: readonly { index: number; unitId: UnitId; code: string }[];
  } {
    const kept: { index: number; unitId: UnitId; action: string }[] = [];
    const refused: (PruneCorrectionReason & { readonly unitId: UnitId })[] = [];
    const excluded: { index: number; unitId: UnitId; code: string }[] = [];
    const terminal: { index: number; unitId: UnitId; code: string }[] = [];
    /** The unit each row addresses: its id, kind and live node. */
    const unitByIndex = new Map<number, ProcessingUnit>(
      batch.rows.flatMap((row, position) => {
        const unitId = batch.unitIds[position];
        return unitId === undefined ? [] : [[row.index, row.unit] as const];
      }),
    );
    for (const row of parsed) {
      const unit = unitByIndex.get(row.index);
      if (unit === undefined) continue;
      const unitId = unit.id;
      if (row.status === 'answered') {
        entry.refusedRetriedUnitIds.delete(unitId);
        const action = row.answer.verdict.action;
        if (action === 'forgetall' || action === 'keeplines') {
          entry.askedUnitIds.add(unitId);
          entry.askVerdicts.set(unitId, row.answer);
          // ISSUE-409: an unapplied verdict is durable from the moment it is
          // read; a restart applies it instead of losing it.
          entry.durableAskVerdicts.set(unitId, {
            unitId, nodeId: unit.nodeId, answer: row.answer,
          });
        } else if (action === 'keepall') {
          // `keepall` (a whole-range `keeplines` the reader normalized to it):
          // tableable again at a later crossing; this revision is still guarded
          // by `askedRevisions`.
          entry.askedUnitIds.delete(unitId);
          kept.push({ index: row.index, unitId, action: 'keepall' });
          // ISSUE-990 / ADR-0101: only a settled answered whole keep becomes a
          // keep row, and only for the two kinds the fold can carry. Result
          // keeps have no other record — an unanswered, halted or deferred row
          // never reaches this branch. Reasoning is excluded: the fold already
          // carries non-blank reasoning verbatim.
          const kind = unit.kind;
          if (kind === 'tool-result' || kind === 'tool-call-arguments') {
            entry.keptUnits.set(unitId, { unitId, nodeId: unit.nodeId, kind });
          }
        }
        continue;
      }
      if (row.code === 'action-not-in-grammar') {
        entry.refusedRetriedUnitIds.delete(unitId);
        entry.askedUnitIds.add(unitId);
        terminal.push({ index: row.index, unitId, code: row.code });
        continue;
      }
      refused.push({
        index: row.index, unitId, code: row.code,
        ...(row.detail === undefined ? {} : { detail: row.detail }),
      });
    }
    return { kept, refused, excluded, terminal };
  }

  /**
   * The ONE correction turn's send (ADR-0022 §6; ADR-0119 decision 2;
   * ISSUE-1272). The table asked each row once; a refused row is put to the model
   * once more, in the same pass and on the same session, with core's own
   * correction message (`askCorrectionPromptOf`), which names the refused rows by
   * index and states why each previous answer could not be applied.
   *
   * It returns the verdicts that answer adds to the apply path. A row it refuses
   * again is final for this pass: it keeps its content, no third ask exists, and
   * its unit leaves the permanent claim so the next pass tables the row again.
   * Fail-open throughout: a refused send and a dead stream are
   * journaled by name, and every corrected row then keeps.
   */
  async function sendCorrectionTurn(
    entry: OpencodeSessionEntry,
    batch: OpencodeAskBatch,
    refused: readonly (PruneCorrectionReason & { readonly unitId: UnitId })[],
    claimed: Readonly<Record<string, unknown>>,
    generate: (input: OpencodeGenerateInput) => Promise<OpencodeGenerateOutput>,
    startedAtMs: number,
  ): Promise<ReadonlyMap<UnitId, WireAnswer>> {
    const rowByIndex = new Map<number, PruneAskRow>(
      batch.rows.map(row => [row.index, row] as const));
    const rows = refused.flatMap(entryRow => {
      const row = rowByIndex.get(entryRow.index);
      return row === undefined ? [] : [row];
    });
    if (rows.length === 0) return new Map();
    const prompt = askCorrectionPromptOf(rows, batch.rows.length, refused);
    /** The refused rows as the correction's own table: the reader's own shape. */
    const correctionBatch: OpencodeAskBatch = {
      ...batch, rows, indices: rows.map(row => row.index),
      unitIds: rows.map(row => row.unit.id),
    };
    const correctionClaim = {
      ...claimed,
      stage: 'correction',
      rowCount: rows.length,
      indices: [...correctionBatch.indices],
      unitIds: [...correctionBatch.unitIds],
      promptSha256: sha256Of(prompt), promptChars: prompt.length,
      /** The rows this turn re-asks: the table's own numbered rows, once. */
      retried: rows.map(row => ({ index: row.index, unitId: row.unit.id })),
    };
    /**
     * The rows the correction ended: its own refusal is final for THIS pass, so
     * the row keeps its content and no third ask exists. The unit leaves the
     * permanent claim exactly as a keep answer does, so the NEXT pass tables the
     * row again — the refusal settled the pass, not the session.
     */
    const settleFinal = (
      ended: readonly { readonly index: number; readonly unitId: UnitId;
        readonly code: string }[],
    ): readonly { index: number; unitId: UnitId; code: string }[] => {
      for (const entryRow of ended) {
        entry.refusedRetriedUnitIds.add(entryRow.unitId);
        entry.askedUnitIds.delete(entryRow.unitId);
      }
      return ended;
    };
    /**
     * A correction that produced no reading. The send is spent, so every
     * corrected row keeps and nothing is sent a third time.
     */
    const spent = (stage: string, message: string): ReadonlyMap<UnitId, WireAnswer> => {
      journal('ask-error', {
        ...correctionClaim, stage, message,
        durationMs: clock.nowMs() - startedAtMs,
        applied: false, requestKind: 'ask', retry: 'none', terminal: true,
        excluded: settleFinal(refused.map(entryRow => ({
          index: entryRow.index, unitId: entryRow.unitId, code: entryRow.code }))),
      });
      entry.persistAskState();
      return new Map();
    };
    let text = '';
    let usage: OpencodeUsageRow | null = null;
    try {
      /**
       * ISSUE-1446 / ADR-0141 decision 3: this turn starts a SECOND full
       * `askTimeoutMs` race inside the same `askInFlight`, so the lane's real
       * end moved when the first race ended. Republishing the end here keeps the
       * deadline a compaction point reads honest for a point that arrives
       * mid-correction: the lane now ends at most 2x the configured deadline
       * after the ask left, still finite, and only a genuine lane end expires
       * the wait.
       */
      entry.askWaitDeadlineAtMs = clock.nowMs()
        + (askTimeoutMs > 0 ? askTimeoutMs : OPENCODE_ASK_TIMEOUT_MS);
      const call = generate({ sessionID: entry.sessionId, prompt });
      let interruptReason = '';
      let signalInterrupt: () => void = () => {};
      const interrupted = new Promise<void>(resolve => { signalInterrupt = resolve; });
      const onInterrupt = (reason: string): void => {
        interruptReason = reason;
        signalInterrupt();
      };
      entry.askInterrupts.add(onInterrupt);
      let race: AskRace<OpencodeGenerateOutput>;
      try {
        race = await askWithinDeadline(call, askTimeoutMs, closed, interrupted);
      } finally {
        entry.askInterrupts.delete(onInterrupt);
      }
      if (race.status === 'interrupted') {
        return spent('correction-interrupt',
          `the session was interrupted (${interruptReason === '' ? 'unknown' : interruptReason}) `
          + 'while the correction turn was in flight; the corrected rows keep and no third ask '
          + 'exists');
      }
      if (race.status === 'closed') {
        return spent('correction-close',
          'the mount closed while the correction turn was waiting; the corrected rows keep and no '
          + 'third ask exists');
      }
      if (race.status === 'timeout') {
        return spent('correction-timeout',
          `the correction turn gave no reply within ${String(askTimeoutMs)} ms; the corrected rows `
          + 'keep and no third ask exists');
      }
      if (race.status === 'rejected') throw race.error;
      text = typeof race.value?.text === 'string' ? race.value.text : '';
      usage = generateUsageRow(race.value, `ask:${String(entry.askFires)}:correction`);
    } catch (error) {
      return spent('correction-generate', error instanceof Error ? error.message : String(error));
    }
    let parsed: readonly PruneAnswerRow[];
    try {
      parsed = readOpencodeAskAnswer(correctionBatch, text);
    } catch (error) {
      return spent('correction-parse', error instanceof Error ? error.message : String(error));
    }
    const settled = bookkeepAnswers(entry, correctionBatch, parsed);
    // ISSUE-423: the generation these verdicts were read under.
    if (entry.askVerdicts.size > 0) entry.verdictGeneration = entry.askGeneration;
    // ISSUE-409: a readable verdict is durable before this turn returns.
    const answers = new Map<UnitId, WireAnswer>();
    for (const row of parsed) {
      if (row.status !== 'answered') continue;
      const action = row.answer.verdict.action;
      if (action !== 'forgetall' && action !== 'keeplines') continue;
      answers.set(row.unitId, row.answer);
    }
    journal('ask', {
      ...correctionClaim, status: 'read',
      answerSha256: sha256Of(text), answerChars: text.length,
      answered: parsed.filter(row => row.status === 'answered').length,
      refused: parsed.filter(row => row.status === 'refused').length,
      kept: settled.kept,
      excluded: settleFinal([...settled.excluded, ...settled.refused]),
      terminal: settled.terminal,
      parsed: parsed.map(row => row.status === 'answered'
        ? { index: row.index, status: row.status, action: row.answer.verdict.action }
        : { index: row.index, status: row.status, code: row.code,
          ...(row.detail === undefined ? {} : { detail: row.detail }) }),
      durationMs: clock.nowMs() - startedAtMs,
      applied: false, requestKind: 'ask',
      usage: usage === null
        ? null : { ...usage.usage, reasoningTokens: usage.reasoningTokens },
      cacheReadTokens: usage?.cacheReadTokens ?? null,
      cacheWriteTokens: usage?.cacheWriteTokens ?? null,
      costUsd: usage?.costUsd ?? null,
      usageSource: usage === null ? 'unmeasured-host' : 'host-generate',
    });
    entry.persistAskState();
    return answers;
  }

  /** One ask race's outcome: answered, interrupted, timed out, closed, or rejected. */
  type AskRace<T> =
    | { readonly status: 'answered'; readonly value: T }
    | { readonly status: 'interrupted' }
    | { readonly status: 'timeout' }
    | { readonly status: 'closed' }
    | { readonly status: 'rejected'; readonly error: unknown };

  /**
   * Races one `session.generate` promise against the ask deadline, the mount's
   * close signal, and the host's interrupt event (ISSUE-413). This host's
   * generate takes no `AbortSignal` (`host.ts` `OpencodeGenerateInput` is
   * `{sessionID, prompt}`), so the mount cannot cancel the host call; it stops
   * WAITING for it, journals the timeout or interrupt as an ask error, and never
   * counts it as a fire. The abandoned promise is left to settle unobserved. The
   * ask's units stay claimed (terminal): the abandoned call may still be
   * running, so a later revision must not generate them a second time.
   *
   * With the deadline off (`0`, ISSUE-425) no timer is built and the lane waits
   * for the host; the close signal and the interrupt still end that wait, so
   * teardown never hangs on a deadline-free ask. The signal is an event, not a
   * cap. A declared deadline keeps its own bound and close drains it as before
   * (ISSUE-356).
   */
  function askWithinDeadline<T>(
    value: Promise<T>, timeoutMs: number, closeSignal: Promise<void>,
    interruptSignal?: Promise<void>,
  ): Promise<AskRace<T>> {
    const settled: Promise<AskRace<T>> = value.then(
      resolved => ({ status: 'answered' as const, value: resolved }),
      error => ({ status: 'rejected' as const, error }));
    const racers: Promise<AskRace<T>>[] = [settled];
    /**
     * ISSUE-413: the host's event stream is the reachable cancellation seam.
     * When it reports an interrupt, the race ends as `interrupted`; the caller
     * settles the ask then and there instead of waiting for the deadline.
     */
    if (interruptSignal !== undefined) {
      racers.push(interruptSignal.then(() => ({ status: 'interrupted' as const })));
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      racers.push(closeSignal.then(() => ({ status: 'closed' as const })));
      return Promise.race(racers);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<AskRace<T>>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), Math.floor(timeoutMs));
      timer.unref?.();
    });
    racers.push(deadline);
    return Promise.race(racers).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }
  /**
   * ADR-0076 (ISSUE-604): the manual pass's fallback when this process has no
   * live array. The saved request is the array the last transform shipped, so
   * its nodes are marked as the shipped set exactly as that transform left
   * them, and the same table pass runs over it. Only `/cremate` calls this; no
   * automatic trigger reads the save.
   */
  type RequestRestore =
    | { readonly kind: 'none' }
    | { readonly kind: 'restored'; readonly entry: OpencodeSessionEntry }
    | { readonly kind: 'refused' };

  async function restoreRequest(sessionId: string): Promise<RequestRestore> {
    let target: StorageTarget;
    try {
      target = sessionStorage(selection, sessionId);
    } catch {
      // An id storage refuses is named by the open path; the manual pass keeps
      // its existing answer instead of opening a ledger for it.
      return { kind: 'none' };
    }
    const read = readRequestSnapshot(requestSnapshotPath(target), sessionId);
    if (read.snapshot === null) {
      if (read.rejected !== undefined) {
        journal('mount-state-error', { sessionId, fact: 'request', message: read.rejected });
        return { kind: 'refused' };
      }
      return { kind: 'none' };
    }
    const entry = await sessionFor(sessionId, false);
    if (entry === null) return { kind: 'none' };
    /**
     * A context hook may have shipped a live array while the read ran. The live
     * array wins; the save is never applied over a newer request.
     */
    if (entry.lastMessages === null) {
      try {
        const shipped = entry.port.observe(read.snapshot.messages);
        entry.lastMessages = read.snapshot.messages;
        recordShippedNodes(entry, shipped);
        entry.savedRequestRevision = read.snapshot.revision;
        journal('request-restored', { sessionId, revision: read.snapshot.revision,
          messages: read.snapshot.messages.length, atMs: read.snapshot.atMs });
      } catch (error) {
        journal('mount-state-error', { sessionId, fact: 'request',
          message: 'the saved request could not be observed: '
            + (error instanceof Error ? error.message : String(error)) });
        return { kind: 'refused' };
      }
    }
    return { kind: 'restored', entry };
  }

  /**
   * One manual `/cremate` (ADR-0050 Amendment 2026-11-18, second): the same
   * table pass as the depth trigger, on demand. The latch is not consulted, but
   * the same-revision guard and every ask guard still apply, and the pass
   * re-arms the latch like any completed pass. Nothing is applied here; an
   * accepted `forgetall` applies at the next step transform, after its at-rest
   * commit, exactly as an automatic fire's does.
   *
   * Returns `true` only when a readable table was journalled. With the ask off
   * there is no table to run; the command is still registered when the host
   * exposes the seam and the journal says why it did nothing. A pass refused
   * by the ask lock is named `ask-in-flight` and leaves the depth latch
   * unchanged: it never completes a pass it did not run (ISSUE-412). A pass the
   * durable ledger refuses is named `ask-standdown` for the same reason, before
   * any host call is paid (ISSUE-447).
   *
   * One manual pass per session at a time (ISSUE-927): the admission flag is
   * set before this function's first await and cleared in its `finally`. A
   * second caller gets `busy` and publishes no lifecycle event, so the first
   * pass's `started` state is never undone under it.
   */
  async function cremate(sessionId: string): Promise<OpencodeCremateResult> {
    if (cremateInFlight.has(sessionId)) {
      journal('cremate', { sessionId: sessionId || null, fired: false, reason: 'busy' });
      return { fired: false, reason: 'busy', rows: 0 };
    }
    cremateInFlight.add(sessionId);
    try {
      return await runCremate(sessionId);
    } finally {
      cremateInFlight.delete(sessionId);
    }
  }
/**
 * ADR-0122: the popover's `T2 cremate now` item. It orders the tier-2 fold
 * the host point runs, because this adapter applies a fold only at the host's
 * `compaction` hook (ADR-0103): the order arms that queue and marks itself,
 * and the chat's next compaction folds on it. ISSUE-1301, the owner's
 * 2026-12-08 ruling ("manual and auto trigger should be treated exactly the
 * same for all tiers"): the order also marks its arm unserved, so the hook's
 * next call serves it instead of refusing it, and at that call every step is
 * the automatic one — the forced tier-1 pass, the fold priced on the post-pass
 * reading, the write, and the baseline reset. The answer says where the fold
 * lands, so the item never looks inert. ADR-0132: the served fold is written
 * whatever the tier-2 line and the tier-3 share say, and a written fold starts
 * no tier 3; the reading measured after the fold decides it next. A press while
 * a cremation is already running is refused `busy` at once, never silently.
 */
async function cremateT2(sessionId: string): Promise<OpencodeCremateResult> {
  const refusal = (reason: OpencodeCremateReason): OpencodeCremateResult => {
    journal('cremate-command', { sessionId: sessionId === '' ? null : sessionId,
      item: MANUAL_T2_LABEL, tier: 't2', decision: 'order',
      order: 'fold-at-next-compaction', reason });
    return { fired: false, reason, rows: 0 };
  };
  if (closing) return refusal('closing');
  // ADR-0132: a press while a cremation is already running reports that at
  // once, the way the tier-1 item does — never silence, and never "the command
  // did not run".
  if (cremateInFlight.has(sessionId)) return refusal('busy');
  const entry = sessionId === '' ? undefined : sessions.get(sessionId);
  if (entry === undefined) return refusal('no-session');
  if (tiered === null) return refusal('tiered-off');
  // ADR-0130: ordering the fold needs no window. The fold itself prices its own
  // target at the next compaction and names `no-window` if it still lacks one.
  /**
   * ISSUE-1301 D3: the order marks its arm unserved as well, so the hook's next
   * call serves it. Without the marker the hook's eligibility gate
   * (`:6989-6992`) refused an arm this step did not make and no host
   * compaction start announced, so the order died there with `no-step-ask`.
   *
   * ISSUE-1407 finding 6: the order rides these two durable markers, never the
   * trigger's queue. Arming the queue meant `restore` — the rehydration API —
   * whose stored-hold normalizer cleared `t2Queued` whenever the carried
   * baseline sat under the tier-2 line, which is the ordinary state after a
   * press (a 100,000 bar over a 400,000 window with the baseline at 120,000).
   * The item journalled `ordered`, the hook then read `tierTwoQueued` false and
   * refused, and no fold was ever written. ISSUE-1424 retired that release; the
   * order still rides its own markers, not the automatic queue.
   */
  entry.tiers = { ...entry.tiers, manualT2: true, t2ArmUnserved: true,
    trigger: entry.pruneTrigger.snapshot() };
  entry.persistTierState();
  journal('cremate-command', { sessionId, item: MANUAL_T2_LABEL, tier: 't2',
    decision: 'order', order: 'fold-at-next-compaction', queued: false,
    window: entry.windowTokens, softLine: entry.pruneTrigger.t2SoftLine });
  return { fired: false, reason: 'ordered', rows: 0 };
}

  async function runCremate(sessionId: string): Promise<OpencodeCremateResult> {
    /**
     * ADR-0073: every refusal names its reason on the journal and publishes
     * `failed`; no `started` is published for a pass that never reached the
     * table. The emission is guarded, so it cannot change the outcome.
     */
    const refuse = (reason: OpencodeCremateReason): OpencodeCremateResult => {
      emitRpcEvent(CREMATE_RPC_EVENT_FAILED, {
        [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
        [CREMATE_RPC_FIELD_REASON]: reason,
      });
      return { fired: false, reason, rows: 0 };
    };
    // ISSUE-420 / ISSUE-407: no effect after cleanup, named so a journal says
    // the command was refused because dispose had begun.
    if (closing) {
      if (!disposeComplete) {
        journal('cremate', { sessionId: sessionId || null, fired: false, reason: 'closing' });
      }
      return refuse('closing');
    }
    let entry = sessions.get(sessionId);
    if ((entry === undefined || entry.lastMessages === null) && askGrammar !== undefined) {
      /**
       * ADR-0076: a restart loses the in-memory array. The session's save is
       * the last request this mount shipped, so the manual pass can run over it
       * without waiting for a new message. A corrupt save is named, never read
       * as an empty request.
       */
      const restored = await restoreRequest(sessionId);
      if (restored.kind === 'refused') {
        journal('cremate', { sessionId: sessionId || null, fired: false,
          reason: 'request-unreadable' });
        return refuse('request-unreadable');
      }
      if (restored.kind === 'restored') entry = restored.entry;
    }
    if (entry === undefined || entry.lastMessages === null) {
      const reason: OpencodeCremateReason = entry === undefined ? 'no-session' : 'no-array';
      journal('cremate', { sessionId: sessionId || null, fired: false, reason });
      return refuse(reason);
    }
    const messages = entry.lastMessages;
    if (askGrammar === undefined) {
      journal('cremate', { sessionId, fired: false, reason: 'ask-off' });
      return refuse('ask-off');
    }
    let deferred = false;
    let buildThrew = false;
    let skipped = false;
    /**
     * ISSUE-1301 D2: true when this manual pass tabled nothing — the table was
     * empty or the durable unit claim dropped every row. The automatic lane
     * treats that crossing as no pass at all, so this one must too.
     */
    let tabledNothing = false;
    try {
      /**
       * ISSUE-929: a request-only apply or a deferred step apply holds the
       * shared port. The table would be built on an array that apply is about
       * to rewrite and the apply's staged removals would be dropped, so the
       * command lane skips while an apply is in flight and waits for the
       * request-only gate before it reads anything.
       */
      if (entry.applyInFlight) {
        skipped = true;
        journal('cremate', { sessionId, fired: false, reason: 'busy', active: 'apply' });
        return refuse('busy');
      }
      if (entry.requestOnlyGate !== null) {
        try { await entry.requestOnlyGate; } catch { /* the lane settles, never rejects */ }
      }
      /**
       * ISSUE-412: an ask already holds the lane, so this manual pass cannot
       * run. It is NOT a completed pass: `askPass` would return `no-table`, and
       * the old `finally` recorded that as a completion, re-arming the depth
       * latch against a pass that never happened. The skip is named and the
       * latch is left exactly where the in-flight ask's own pass put it.
       * ISSUE-887: a live T3 `session.generate` is the same in-flight window —
       * the ladder owns `lastMessages` and the port until its summary returns.
       */
      if (entry.askInFlight || entry.t3InFlight !== null) {
        skipped = true;
        journal('cremate', { sessionId, fired: false, reason: 'ask-in-flight' });
        return refuse('ask-in-flight');
      }
      // ISSUE-447: a durable session the engine cannot apply a table to gets no
      // paid host call. The standdown line is the command lane's named reason.
      const standdown = await opencodeAskStanddown(entry.ledger, entry.sessionId);
      if (standdown !== null) {
        skipped = true;
        journalAskStanddown(entry, 'command', standdown);
        return refuse('ask-standdown');
      }
      entry.passRound += 1;
      /**
       * A unit first carried by the last sent request is eligible here: the
       * command is the same table pass as a step, so it promotes the last
       * transform's shipped nodes before building its batch (ISSUE-300 audit
       * bug 7). Without this, `/cremate` could only table units a later step
       * had already promoted, not the ones the request just sent.
       */
      promoteShippedNodes(entry);
      let batch: OpencodeAskBatch | null = null;
      try {
        batch = buildOpencodeAskBatch({
          sessionId, messages, port: entry.port,
          seenNodeIds: entry.seenNodeIds, askedUnitIds: entry.askedUnitIds,
          round: entry.passRound, classes: entry.dedupeClasses,
          ...(entry.askScope === undefined ? {} : { scope: entry.askScope }),
          appliedPlans: entry.appliedPlans,
          firstTrigger: entry.askFires === 0,
        });
      } catch (error) {
        buildThrew = true;
        journal('ask-error', { sessionId, origin: 'command', stage: 'rows',
          message: error instanceof Error ? error.message : String(error) });
      }
      if (buildThrew) {
        // ISSUE-926: a build that threw is an error, never a pass that found
        // nothing. The `ask-error` line above names the stage and message, so
        // the named reason does not need `no-rows` to stand for a crash.
        journal('cremate', { sessionId, fired: false, reason: 'error' });
        return refuse('error');
      }
      if (batch === null || batch.prompt === null) {
        // ISSUE-486: rows the durable unit claim dropped are a named
        // suppression, not an empty request; `no-rows` stays for a pass that
        // really carried none.
        if (unitClaimSuppressed(batch)) {
          journal('cremate', { sessionId, fired: false, reason: 'claimed-unit',
            claims: batch?.dropped.asked ?? 0 });
          tabledNothing = true;
          return refuse('claimed-unit');
        }
        journal('cremate', { sessionId, fired: false, reason: 'no-rows' });
        tabledNothing = true;
        return refuse('no-rows');
      }
      const rows = batch.rows.length;
      /**
       * ADR-0073: the table is built and the paid call is next, so the pass is
       * observable from here. `started` goes out before `askPass`; `ended`
       * after it, whatever the reply.
       */
      emitRpcEvent(CREMATE_RPC_EVENT_STARTED, {
        [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
        [CREMATE_RPC_FIELD_TRIGGER]: CREMATE_RPC_TRIGGER_MANUAL,
      });
      const sent = await askPass(entry, 'command', batch);
      /**
       * ISSUE-926: `fired` is true only when at least one removal was stored.
       * A readable reply that keeps every row stored nothing, so it is a
       * `no-fire`, not a fire whose removals are coming.
       */
      const fired = sent.outcome === 'fired' && sent.answers.size > 0;
      /**
       * A readable `forgetall` applies at the next step transform, not here.
       * The latch waits for that apply: arming now would make the next
       * pre-apply reading the baseline (audit 1).
       */
      deferred = fired;
      /**
       * ISSUE-468: a claim or in-flight refusal is named; `no-fire` stays the
       * reason a table pass ran and the model answered without a removal.
       * ISSUE-926: a timed-out, interrupted, thrown or unreadable ask is
       * `ask-failed` — a named failure, never a claim that nothing was removed.
       */
      let reason: OpencodeCremateReason;
      if (sent.outcome === 'fired') reason = fired ? 'table' : 'no-fire';
      else if (sent.outcome === 'attempted') reason = 'ask-failed';
      else if (sent.outcome === 'claimed-revision' || sent.outcome === 'ask-in-flight') {
        reason = sent.outcome;
      } else if (sent.outcome === 'claimed-unit') reason = 'claimed-unit';
      else {
        reason = 'no-rows';
        // A table was built but nothing was sent, so nothing was tabled; the
        // crossing stays live exactly as the automatic lane's `no-table` does.
        tabledNothing = true;
      }
      journal('cremate', { sessionId, fired, reason });
      emitRpcEvent(CREMATE_RPC_EVENT_ENDED, {
        [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
        [CREMATE_RPC_FIELD_FIRED]: fired,
        [CREMATE_RPC_FIELD_REASON]: reason,
        [CREMATE_RPC_FIELD_ROWS]: rows,
      });
      return { fired, reason, rows };
    } catch (error) {
      journal('ask-error', { sessionId, origin: 'command', stage: 'command',
        message: error instanceof Error ? error.message : String(error) });
      journal('cremate', { sessionId, fired: false, reason: 'error' });
      return refuse('error');
    } finally {
      if (deferred) {
        entry.deferredApply = true;
        entry.deferredFailures = 0;
        // ISSUE-1000 (OpenCode half): a fired manual pass is a T1 pass for the
    // T2-line rule. Its removals apply at the next transform, so the ladder is
        // notified there, when it knows which pass completed.
        entry.deferredT1Pass = tiered !== null;
      } else if (!skipped && entry.pruneTrigger.enabled && !buildThrew) {
        // A pass that stored no removal still re-arms like any completed pass
        // (ADR-0050 decision 3): nothing will change the surface later. A build
        // that THREW is not a pass at all (ISSUE-359): the latch stays exactly
        // as it was, so the next above-bar reading still fires.
        // ISSUE-1000: in tiered mode a manual pass reports as a T1 pass, so its
    // post-pass reading tests the T2 line; single-tier mode is unchanged.
        if (tabledNothing) {
          /**
           * ISSUE-1301 D2: a manual pass that tabled nothing is the automatic
           * lane's no-eligible crossing, not a completed pass. The crossing is
           * NOT consumed (`notePassSkipped`, `packages/core/src/prune/window-trigger.ts:1150-1166`),
           * so the next above-bar reading fires — the same latch state an
           * automatic crossing with nothing eligible leaves (`:5749-5753`).
           */
          entry.pruneTrigger.notePassSkipped();
        } else {
          if (tiered !== null) entry.pruneTrigger.noteT1Completed();
          else entry.pruneTrigger.notePassCompleted();
          // ISSUE-1099: a pass that ended drops the row it read, as the step
          // and deferred lanes do (ISSUE-816; the dsh pass-finally drop at
          // `src/plugin.ts:5969-5977`).
          entry.meterRowStale = true;
        }
      }
    }
  }

  /**
   * The idle-origin ask. The step ask's fallback, never its primary path: it
   * runs only when the last step ask did not fire. The step hook normally asks
   * after its at-rest pass; a host that never delivers an idle therefore still
   * asks at the step, and a delivered idle never asks a second time for the
   * turn the step already covered.
   *
   * It runs inside the awaited `experimental.idle` hook when the host exposes
   * that seam (ADR-0062 D2, ISSUE-373), so the host's single drain waits for it
   * before any queued prompt; otherwise it runs on the `session.idle` event
   * path. Returns the snapshot its depth reading took, or null when no ask
   * lane ran.
   */
  async function idleAsk(
    entry: OpencodeSessionEntry, sessionId: string,
  ): Promise<SessionSnapshot | null> {
    if (entry.lastMessages === null) return null;
    /**
     * ISSUE-929: the request-only apply is the shared port's owner. An ask
     * that observes the held array here would replace that stage and drop the
     * removals the apply is about to commit (port `observe`, `stage-dropped`),
     * so the lane skips while an apply runs and otherwise waits for the
     * request-only gate before it observes anything.
     */
    if (entry.applyInFlight) {
      journal('at-rest', { sessionId, reason: 'busy', status: 'skipped', active: 'apply' });
      return null;
    }
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch { /* the lane settles, never rejects */ }
    }
    if (askGrammar === undefined || entry.stepAskFired) return null;
    /**
     * The idle depth reading's own projection of the last array. It is taken
     * once and reused by the turn-end journal when the event path ran the ask:
     * `observe` records the array it saw, so a second call would only repeat it.
     * ISSUE-394: the observe and the depth reading sit INSIDE the try — a
     * non-array payload the last transform stored must fail open here like its
     * siblings, never reject `event()` and kill the consumer loop.
     */
    let idleSnapshot: SessionSnapshot | null = null;
    let crossed = false;
    let sent: { readonly outcome: AskOutcome;
      readonly answers: ReadonlyMap<UnitId, WireAnswer> } | null = null;
    let buildThrew = false;
    let standdown: OpencodeAskStanddownReason | null = null;
    try {
      // ISSUE-1441: an idle boundary can be the first one after a restart too.
      revalidateRestoredBaseline(entry);
      idleSnapshot = entry.port.observe(entry.lastMessages);
      /**
       * ADR-0095 (design §4): in tiered mode the idle lane does not observe the
       * trigger and does not ask automatically — a T2/T3 decision must never be
       * read as a T1 crossing, and the ladder only ever runs over a request
       * array. The turn-end observation below still runs.
       */
      crossed = tiered !== null ? false
        : (entry.pruneTrigger.enabled ? observeDepth(entry, idleSnapshot, entry.lastPrefix) : true);
      if (crossed) {
        // ISSUE-447: the same durable-health read the step lane makes, before
        // the host is paid. A standdown is named, sends nothing, and leaves the
        // crossing live for a later read.
        standdown = await opencodeAskStanddown(entry.ledger, entry.sessionId);
        if (standdown !== null) {
          journalAskStanddown(entry, 'idle', standdown);
        } else {
          entry.passRound += 1;
          let batch: OpencodeAskBatch | null = null;
          try {
            batch = buildOpencodeAskBatch({
              sessionId, messages: entry.lastMessages, port: entry.port,
              seenNodeIds: entry.seenNodeIds, askedUnitIds: entry.askedUnitIds,
              round: entry.passRound, classes: entry.dedupeClasses,
              ...(entry.askScope === undefined ? {} : { scope: entry.askScope }),
              appliedPlans: entry.appliedPlans,
              firstTrigger: entry.askFires === 0,
            });
          } catch (error) {
            buildThrew = true;
            journal('ask-error', { sessionId, origin: 'idle', stage: 'rows',
              message: error instanceof Error ? error.message : String(error) });
          }
          if (batch !== null && batch.prompt !== null) {
            sent = await askPass(entry, 'idle', batch);
          } else if (unitClaimSuppressed(batch)) {
            // ISSUE-486: the rows the claim dropped are a named suppression.
            sent = { outcome: 'claimed-unit', answers: new Map() };
          }
          // ISSUE-431: name a crossing that had nothing tableable, distinct from
          // a suppressed ask; a build throw already journals its own ask-error.
          // ISSUE-468: a claim or in-flight refusal is the suppression, by name.
          if (sent === null) {
            if (!buildThrew) {
              journal('prune-outcome', { sessionId, origin: 'idle', outcome: 'no-eligible',
                reason: 'the depth crossing held no tableable unit; no ask was sent and none '
                  + 'was suppressed' });
            }
          } else if (sent.outcome === 'claimed-unit') {
            journal('prune-outcome', { sessionId, origin: 'idle', outcome: sent.outcome,
              claims: batch?.dropped.asked ?? 0,
              reason: 'the depth crossing held a tableable unit, but no row survived the '
                + 'durable unit claim' });
          } else if (sent.outcome === 'claimed-revision' || sent.outcome === 'ask-in-flight') {
            journal('prune-outcome', { sessionId, origin: 'idle', outcome: sent.outcome,
              reason: 'the depth crossing held a tableable unit, but the ask was suppressed '
                + (sent.outcome === 'claimed-revision'
                  ? 'by a durable revision claim'
                  : 'by an ask already in flight for this session') });
          }
        }
      }
    } catch (error) {
      // A broken ask must never stop the event consumer or the host's drain.
      journal('ask-error', { sessionId, origin: 'idle', stage: 'idle',
        message: error instanceof Error ? error.message : String(error) });
    } finally {
      // Only a crossing that reached the pass touches the latch; a reading
      // that never crossed (or threw before crossing) leaves it exactly as it
      // was, as the old early return did.
      if (crossed && entry.pruneTrigger.enabled) {
        if (sent !== null && sent.outcome === 'fired' && sent.answers.size > 0) {
          /**
           * The readable `forgetall` applies at the next step transform, so
           * the latch must not arm on the next pre-apply reading: that array
           * still holds the bytes the verdict removes (audit 1). The step
           * transform suppresses that reading and leaves the baseline
           * pending for the first host reading after the removal.
           */
          entry.deferredApply = true;
          entry.deferredFailures = 0;
        } else if (sent === null
          && (entry.seenNodeIds.size === 0 || buildThrew || standdown !== null)) {
          // Nothing eligible, a build throw (ISSUE-359), or a durable-health
          // standdown (ISSUE-447): no pass ran, so the crossing stays live for
          // the next above-bar reading.
          entry.pruneTrigger.notePassSkipped();
        } else {
          entry.pruneTrigger.notePassCompleted();
        }
      }
    }
    return idleSnapshot;
  }

  /** One turn-end observation. The turn is complete, and no array can be committed. */
  async function idlePass(
    sessionId: string, askOnEvent: boolean = idleAskOnEvent,
  ): Promise<void> {
    // ISSUE-407: refuse once close() has started, with a named reason.
    if (closing) {
      if (!disposeComplete) {
        journal('at-rest', { sessionId, reason: 'closing', status: 'skipped' });
      }
      return;
    }
    const entry = sessions.get(sessionId);
    // A session this mount never transformed has no array and no estimate; the
    // idle is a fact about a session the adapter has not met yet.
    if (entry === undefined || entry.lastMessages === null) return;
    /**
     * ISSUE-929: a request-only apply holds the shared port. The observe below
     * would replace that apply's staged array and drop its removals, so the
     * idle lane skips while an apply is in flight and waits for the
     * request-only gate otherwise, exactly as the transform lane does.
     */
    if (entry.applyInFlight) {
      journal('at-rest', { sessionId, reason: 'busy', status: 'skipped', active: 'apply' });
      return;
    }
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch { /* the lane settles, never rejects */ }
      if (closing) return;
    }
    // ADR-0062 D2 (ISSUE-373): with the awaited idle hook wired, the ask ran
    // there; this event path keeps only the observe/turn-fact lane.
    // ISSUE-395: the same guard `idleHookAsk` holds — a nested idle during an
    // in-flight step ask is not a pass: its depth reading would consume or arm
    // a baseline for a pass the ask lock refuses (ADR-0050). ADR-0095: a live
    // T3 `session.generate` holds the same lane, so an idle pass cannot collide
    // with it either.
    const idleSnapshot = askOnEvent && !entry.askInFlight && entry.t3InFlight === null
      ? await idleAsk(entry, sessionId) : null;
    try {
      /**
       * Observe-only (audit finding 4). `session.idle` carries no array the host
       * will send: the next context hook rebuilds the request from the host's own
       * store. An applying pass here could only stage a derivation onto an array
       * nobody ships, while the engine records the intent applied — a receipt and
       * a ledger row for a removal the wire never carried. The seam therefore
       * reads the last array, journals the turn end, and commits nothing; the
       * next step pass plans and commits from the array the host rebuilds.
       */
      const observed = idleSnapshot ?? entry.port.observe(entry.lastMessages);
      /**
       * The idle is the turn-end fact: this turn is complete. Record the
       * observed ordinal for the next transform, which passes it to the port.
       * The snapshot clamps the fact to the rebuilt array's current turn and a
       * stale value never lowers the projection's default (`max`), so a shorter
       * array cannot carry a completed ordinal above its current one. The idle
       * still applies nothing.
       *
       * A nested ask's idle is not the main turn's end (ISSUE-353): while
       * `askInFlight` holds, the transform is suspended inside the ask and the
       * live turn is still in flight. Recording its ordinal here would let the
       * next pass close and evict the LIVE turn's episodes. The fact waits for
       * an idle delivered with no ask in flight.
       */
      if (!entry.askInFlight && entry.t3InFlight === null) {
        entry.completedThroughTurnOrdinal = Math.max(
          entry.completedThroughTurnOrdinal ?? -1, observed.currentTurnOrdinal);
      }
      // The event id names the array, never a counter.
      const eventId = `oc:${sessionId}:idle:${observed.revision}`;
      journal('at-rest', { sessionId, eventId, reason: 'turn-end', status: 'observed' });
      journal('commit', { sessionId, eventId, committed: false, reason: 'no-array' });
    } catch (error) {
      journal('at-rest-error', { sessionId,
        message: error instanceof Error ? error.message : String(error) });
    }
  }
  /**
   * One awaited `experimental.idle` hook firing (ADR-0062 D2, ISSUE-373). The
   * host awaits this inside its single drain and re-checks queued input after
   * it, so the idle-origin ask blocks new prompts exactly as the step-origin
   * ask blocks inside the context hook. Observe/turn-fact stays on the event
   * path, where the ISSUE-353 turn-ordinal guard reads it.
   */
  async function idleHookAsk(sessionId: string): Promise<void> {
    // ISSUE-407: refuse once close() has started, with a named reason.
    if (closing) {
      if (!disposeComplete) {
        journal('at-rest', { sessionId, reason: 'closing', status: 'skipped' });
      }
      return;
    }
    const entry = sessions.get(sessionId);
    if (entry === undefined || entry.lastMessages === null) return;
    // A nested ask's own idle hook firing is not a second pass: the ask that
    // owns the drain is still in flight (the ISSUE-353 guard family). ADR-0095:
    // a live T3 `session.generate` is the same in-flight window.
    if (entry.askInFlight || entry.t3InFlight !== null) return;
    await idleAsk(entry, sessionId);
  }
  async function event(
    value: OpencodeHostEvent, idleEventAsks: boolean = idleAskOnEvent,
  ): Promise<void> {
    // ISSUE-420: a delivered event after cleanup has no effect.
    if (closing) return;
    const type = typeof value?.type === 'string' ? value.type : '';
    const data = isRecord(value?.data) ? value.data : {};
    const sessionId = typeof data['sessionID'] === 'string' ? data['sessionID'] : null;
    if (type === 'session.step.ended') {
      if (sessionId !== null) feedStepEnded(sessionId, data);
      return;
    }
    if (sessionId === null) return;
    if (type === 'session.step.failed') {
      feedStepFailed(sessionId, data);
      return;
    }
    if (type === 'session.execution.interrupted') {
      /**
       * ISSUE-413: the host names a turn interrupt on its event stream. Resolve
       * every ask waiting on this session so it settles as a typed refusal now,
       * not at the deadline. The host call itself is abandoned like a timeout
       * because `generate` takes no `AbortSignal`.
       */
      const entry = sessions.get(sessionId);
      if (entry !== undefined && entry.askInterrupts.size > 0) {
        const reason = typeof data['reason'] === 'string' ? data['reason'] : 'user';
        for (const interrupt of entry.askInterrupts) interrupt(reason);
        entry.askInterrupts.clear();
      }
      return;
    }
    if (type === 'session.idle') {
      await idlePass(sessionId, idleEventAsks);
      return;
    }
    /**
     * ISSUE-496: the host's undo rewrites its store without a compaction event
     * (2.4.0 registers `session.revert.staged`, `.cleared` and `.committed`
     * beside `session.compaction.*`). The redone turn reuses the undone turn's
     * ordinal, so the pre-undo idle's turn-end fact would clamp up to the LIVE
     * turn and let the closed-episode lane evict that turn's miss bodies. A
     * staged or committed revert is a non-compaction history rewrite: drop the
     * fact exactly as `session.compaction.ended` does, and drop the port's
     * retained copy too (ISSUE-362), or a no-options observation still clamps
     * the stale fact up. A cleared revert rewrote nothing, so it keeps the fact.
     */
    if (type === 'session.revert.staged' || type === 'session.revert.committed') {
      const entry = sessions.get(sessionId);
      if (entry !== undefined) {
        entry.completedThroughTurnOrdinal = null;
        entry.port.clearCompletedTurnFact?.();
        /**
         * ADR-0095 (design §3): a COMMITTED revert rewrote the host's raw
         * history, so the ladder's anchors describe an array that no longer
         * exists. Clear the fold and summaries, re-arm the trigger cold and
         * persist; a staged revert rewrote nothing and keeps them.
         * ISSUE-887: the host-compaction generation moves too, so a T3 pass
         * still in flight fails closed as `compaction-stale` and never
         * overwrites the reset this revert landed.
         */
        if (type === 'session.revert.committed') {
          if (tiered !== null) {
            entry.hostCompactionGeneration += 1;
            entry.pruneTrigger.noteColdBoundary();
            entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
            // ISSUE-990 / ADR-0101 decision 5: the keeps resolve into a surface
            // the revert erased, so they clear with the tier reset and land in
            // the same atomic ask+tiers write.
            entry.keptUnits.clear();
            entry.persistAskState();
          } else {
            /**
             * ISSUE-928: single-tier mode re-arms its latch on a committed
             * revert too. The host rewrote the surface, so the pass history
             * describes bytes that no longer exist; the saved snapshot follows
             * the re-arm.
             */
            entry.pruneTrigger.noteColdBoundary();
            /**
             * ISSUE-1081: the last host row measured the pre-revert request, so
             * it is not a reading of the rewritten surface. Drop it with the
             * latch; the first post-revert reading falls back to the local
             * estimate, exactly as after a native compaction (ISSUE-928).
             */
            entry.meterRowStale = true;
            entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
            entry.keptUnits.clear();
            entry.persistTierState();
            entry.persistAskState();
          }
        }
      }
      /**
       * ISSUE-924 / ISSUE-1319: a committed revert rewrote the history, so the
       * array this mount held and its save no longer describe the host's
       * surface. Drop both; a cold mount has no entry, so the save is named
       * from the session id. The next transform re-stamps them: a manual
       * `/cremate` answers `no-array` on an open session or `no-session` cold,
       * instead of tabling pre-revert bytes.
       */
      if (type === 'session.revert.committed') dropHeldRequest(entry, sessionId);
      journal('reverted', { sessionId, phase: type.slice('session.revert.'.length),
        ...(entry === undefined ? {} : { generation: entry.compactionGeneration }),
        reason: 'the host rewrote its history without a compaction; the idle turn fact may '
          + 'name a turn the rebuilt array reuses' });
      return;
    }
    if (type === 'session.compaction.started' || type === 'session.compaction.delta'
      || type === 'session.compaction.ended' || type === 'session.compaction.failed') {
      const phase = type.slice('session.compaction.'.length);
      const text = data['text'];
      const entry = sessions.get(sessionId);
      /**
       * ISSUE-423: `started` and `ended` each bump the compaction generation — a
       * reply read after either describes an array the host may have rewritten.
       * `delta`/`failed` do not: a failed or partial compaction leaves the
       * recorded fact alone. The re-arm on `ended` is the shipped backstop
       * (ADR-0050 decision 3 / ISSUE-022 DoD); when an ask or its deferred apply
       * is running it is DEFERRED to that window's end, so a second above-bar
       * ask is never armed from inside the first one's ask/apply.
       */
      // ADR-0111: the hook carries no auto/manual reason, but the `started`
      // event does and precedes the hook. Name the current compaction for the
      // queued T2/T3 gate; `ended`/`failed` clear the name. The set works even
      // when the event opens no entry yet.
      if (phase === 'started') {
        if (data['reason'] === 'manual') manualCompactions.add(sessionId);
        else manualCompactions.delete(sessionId);
      } else if (phase === 'ended' || phase === 'failed') {
        manualCompactions.delete(sessionId);
      }
      if (entry !== undefined && (phase === 'started' || phase === 'ended')) {
        entry.compactionGeneration += 1;
      }
      /**
       * ADR-0089 decision 6 (ISSUE-725): our record's landing and failure
       * settle on the host's own events, and neither re-arms the depth latch
       * (ADR-0088 decision 9 — the record is a pass, not a forced loss) nor
       * writes a `compacted` line (design §4). On `ended`, the row with the
       * record id read back `completed` with `native` lands it: the units
       * become applied under one `window-applied`/`window-unchanged` line. An
       * `ended` that is the record's own but whose row lags leaves the state
       * `requested`; the next `context` firing reads the row again before
       * anything else (design §2 item 8) — until then no `compacted` line is
       * written, or the gate `record-not-a-forced-loss` could catch our
       * record's line behind a lagging row. ISSUE-814: the `ended` event
       * carries no compaction id, so it is the record's own only when the
       * read-back positively names it so — see the branch below. On `failed`
       * carrying the record's id as `inputID`, the units stay pending and one
       * `window-failed` line names the record (design §2 item 9). A `started`
       * carrying the record's id settles with no line either (ISSUE-753 (c)).
       */
      let recordSettled = false;
      if (entry !== undefined && entry.windowAsk.recordId !== null) {
        const recordId = entry.windowAsk.recordId;
        if (phase === 'ended') {
          const landing = await settleWindowRecordLanding(entry);
          /**
           * ISSUE-814: this `ended` is the record's own only when the
           * read-back positively names it so — the row with the record id is
           * the newest compaction row (`landed` with `newest`, or `running`
           * behind a row write that lags). Anything else counts as the host's
           * compaction below: the newest compaction row is another one's
           * (`host`), or nothing readable names ours (`unconfirmed`: no seam,
           * a read that threw, a non-array, or no compaction row at all).
           * `unconfirmed` used to settle the record here too, and a real host
           * compaction's end was then swallowed: no `compacted` line, no host
           * counter move, so the stored verdicts were applied against the
           * rewritten array, and neither the latch re-arm nor the turn-fact
           * reset ran. Being wrong on the host side is the safe side. Our own
           * `ended` counted as a host compaction drops verdicts that are then
           * asked again, may re-arm the latch one pass early, and writes a
           * line the bench's add-up check flags; a host compaction's `ended`
           * swallowed records receipts for an array that no longer exists and
           * hides the forced loss. A `landed` record behind a newer
           * compaction row did land — its row says so — so it lands above and
           * the `ended` at hand still counts as the host's.
           * A record ends once (ISSUE-814): the first `ended` after its own
           * `started` spends the record's `ended`, taken as ours or not, and
           * its id stands in `endedRecordId`, so a later `ended` is never ours
           * whatever the read says. One of ours can be counted as the host's —
           * our row not `completed` and a newer row above it — and it still
           * ended our record, so the host's next `ended` must not be read as
           * ours behind a read that throws. The host's `ended`, before the
           * host's row is readable, reads our row exactly as our own `ended`
           * did — `running`, or `completed` and still the newest. The record
           * still lands by a `landed` read (above); the `ended` at hand counts
           * as the host's below.
           * An `ended` whose read named nothing (`unconfirmed`) is ours when
           * the record's own `started` named it (ISSUE-814): the
           * host began running it, a record ends once, and its `ended` was
           * not spent yet. The state stays `requested`, and the next
           * `context` firing reads the row again. The limit: without our
           * `started` delivered, a throwing read still counts as the host's,
           * because the `ended` event carries no id — the safe side.
           * ISSUE-837: it still spends the record's `ended`, so the host's
           * next `ended` — which reads our row `running`, or `completed` and
           * newest, before the host's own row is readable — is not taken as
           * ours and the host compaction counts in full. A `started` that
           * arrives later proves the earlier ended cannot have been the
           * record's own and clears the spend (`unconfirmedEndedRecordId`).
           */
          const ownEndedSpent = entry.windowAsk.endedRecordId === recordId;
          recordSettled = !ownEndedSpent
            && (landing.verdict === 'running'
              || (landing.verdict === 'landed' && landing.newest)
              || (landing.verdict === 'unconfirmed'
                && entry.windowAsk.startedRecordId === recordId));
          if (recordSettled || entry.windowAsk.startedRecordId === recordId) {
            entry.windowAsk.endedRecordId = recordId;
          } else if (!ownEndedSpent && landing.verdict === 'unconfirmed') {
            // ISSUE-837: nothing named the record and no started named it. The
            // ended counts as the host's (the safe side), but it is still the
            // record's first ended: spend it, or the host's next ended — the
            // same read of our row — is taken as ours and its compaction is
            // swallowed. A `started` arriving later clears this guess below.
            entry.windowAsk.endedRecordId = recordId;
            entry.windowAsk.unconfirmedEndedRecordId = recordId;
          }
        } else if (phase === 'failed' && data['inputID'] === recordId) {
          failWindowRecord(entry);
          recordSettled = true;
        } else if ((phase === 'started' || phase === 'delta')
          && data['inputID'] === recordId) {
          // ISSUE-753 (c): the record's own progress events settle with no
          // line (ADR-0088 decision 5.2 — the adapter writes no `compacted`
          // line for its record). The generation still moves: the bump above
          // already ran.
          // The `delta` half is inert on a real host: its event carries no id.
          entry.windowAsk.startedRecordId = recordId;
          if (phase === 'started'
            && entry.windowAsk.unconfirmedEndedRecordId === recordId) {
            // ISSUE-837: the record began running after an unconfirmed `ended`
            // spent its ended on the safe-side guess, so that ended cannot
            // have been the record's own. Clear the guess and the spend; the
            // host compaction the guess counted stands, as the safe side.
            entry.windowAsk.unconfirmedEndedRecordId = null;
            if (entry.windowAsk.endedRecordId === recordId) {
              entry.windowAsk.endedRecordId = null;
            }
          }
          recordSettled = true;
        }
      }
      // ISSUE-807: only the host's own compaction moves the counter the stale
      // rule reads. Our record's events settled above and count for nothing.
      if (entry !== undefined && (phase === 'started' || phase === 'ended') && !recordSettled) {
        /**
         * ISSUE-1021: the host publishes `started` before it calls the hook,
         * so the first `started` delivered while this session's compaction
         * hook call is in progress is that call's own compaction. Its bump
         * must not reach the guard the call's forced pass reads, or the pass
         * stands itself down. One start only: a second `started` during the
         * same call is a later compaction and moves the generation, and every
         * later `started`/`ended` (and a committed revert's reset) still moves
         * it. A model switch does not move it: this counter counts the host's
         * compactions only (ISSUE-807), and ADR-0103 decision 4 names a second
         * compaction or a committed revert as the later movers.
         */
        const ownStartOfHook = phase === 'started' && entry.compactionHookInFlight
          && !entry.compactionHookOwnStartSeen;
        if (ownStartOfHook) entry.compactionHookOwnStartSeen = true;
        else entry.hostCompactionGeneration += 1;
      }
      /**
       * ISSUE-924 / ISSUE-1319: a compaction end rewrote the surface — ours or
       * the host's — so the array this mount held and its save no longer
       * describe the host's request. Drop both; a cold mount has no entry, so
       * the save is named from the session id. The next transform re-stamps
       * them: a manual `/cremate` answers `no-array` on an open session or
       * `no-session` cold, instead of tabling pre-compaction bytes for a paid
       * ask.
       * ISSUE-928: the last host usage row measured the pre-compaction request,
       * so the single-tier depth reading drops it too; a fresh row clears the
       * flag in `feedStepRow`.
       */
      if (phase === 'ended') {
        if (entry !== undefined) {
          entry.meterRowStale = true;
          /**
           * ISSUE-1417: any `ended` says the compaction that closed is done, and
           * the host has written its record for the fold it carried. Only a
           * `failed` can leave a fold standing with no record behind it.
           */
          entry.foldAwaitingHostRecord = false;
        }
        /**
         * ISSUE-1319: the ended event can arrive on a mount that has not opened
         * this session, so the save is dropped from the session id alone.
         */
        dropHeldRequest(entry, sessionId);
      }
      if (!recordSettled) {
        /**
         * ISSUE-1417: this `failed` is a host compaction's, not our own record's
         * (that one settled above), so no completed row will land for the fold
         * this mount handed the host at `:7379`. The fold's anchors still match
         * the raw array the failed compaction never rewrote, so leaving
         * `entry.tiers.fold` to stand makes the next request replay it through
         * `replayTierState` with nothing recording that anything compacted. Drop
         * it: a fresh tier state keeps the freshly snapshotted trigger — a failed
         * compaction re-arms nothing — and the keeps stand, because the surface
         * they resolved into was never erased.
         */
        if (entry !== undefined && phase === 'failed' && entry.foldAwaitingHostRecord) {
          entry.foldAwaitingHostRecord = false;
          const dropped = entry.tiers.fold;
          entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
          entry.persistTierState();
          journal('t2-fold-record-cleared', { sessionId, reason: 'compaction-failed',
            ...(dropped === null ? {} : { textLength: dropped.text.length,
              shadowedCount: dropped.shadowedCount }) });
        }
        /**
         * A native compaction rewrote the surface. Re-arm the depth latch as a
         * fresh session (ADR-0050 decision 3 / Issue-022 DoD): the next above-bar
         * reading fires, exactly like a first trigger on a new session. When an
         * ask or its deferred apply is running the re-arm is DEFERRED to that
         * window's end (ISSUE-423) and named on the same line.
         */
        let deferred = false;
        if (phase === 'ended' && entry !== undefined) {
          if (entry.askInFlight || entry.applyInFlight) {
            entry.compactionRearmDeferred = true;
            deferred = true;
            journal('compaction-deferred', { sessionId,
              generation: entry.compactionGeneration,
              window: entry.askInFlight ? 'ask' : 'apply',
              reason: 'a compaction ended while an ask or apply was running; the latch re-arms '
                + 'at that window\'s end, never mid-flight' });
            /**
             * ADR-0095 (design §3): the host rewrote the surface, so the
             * ladder's anchors are stale NOW even though the latch re-arm
             * waits for the window's end. The records are cleared here; the
             * trigger snapshot follows the deferred re-arm on the next write.
             */
            if (tiered !== null) {
              entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
              // ISSUE-990 / ADR-0101 decision 5: a host compaction erased the
              // surface the keeps resolved into, so they clear with the tier
              // reset and land in the same atomic ask+tiers write.
              entry.keptUnits.clear();
              entry.persistAskState();
            } else {
              // ISSUE-928: the single-tier snapshot follows the deferred re-arm
              // (settled in `settleCompactionRearm`), so a restart keeps it.
              entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
              entry.keptUnits.clear();
              entry.persistTierState();
              entry.persistAskState();
            }
            /**
             * ISSUE-915: the surface rewrite invalidates the recorded turn
             * ordinals NOW, like the latch re-arm it waits for nothing. Drop the
             * mount's fact and the port's retained copy exactly as the
             * non-deferred branch below does (ISSUE-362), or the next
             * projection clamps the stale fact to the rebuilt array's live
             * turn.
             */
            entry.completedThroughTurnOrdinal = null;
            entry.port.clearCompletedTurnFact?.();
          } else {
            entry.pruneTrigger.noteNativeCompaction();
            /**
             * ISSUE-1176 / ADR-0104 decision 2 / ADR-0106 decision 8: the
             * native reset clears the old baseline, and the shared cold
             * boundary makes the next reading the new one. Without it a
             * reading just over the bar sees a null `lastFireUsage` and fires
             * tier 1 immediately (100,001 on a 100,000 bar) instead of firing
             * at baseline plus bar.
             */
            if (entry.pruneTrigger.enabled) {
              entry.pruneTrigger.noteColdBoundary();
            }
            /**
             * The compaction rewrote the surface, so the last idle's turn fact may
             * point past the rebuilt array's current ordinal. Core refuses
             * `completedThroughTurnOrdinal > currentTurnOrdinal` (`invalid-plan`,
             * transcript ordinal), which would reject every later at-rest and
             * prune plan. Drop the stale fact; the next projection falls back to
             * its own `currentTurn - 1`. The port also retains the last fact a
             * transform supplied (its `observe` merge is sticky), so clearing the
             * mount's own fact is not enough: drop the port's too, or a no-options
             * observation still clamps the stale fact up to the in-progress turn
             * (ISSUE-362, ISSUE-300 close-record minor #1).
             */
            entry.completedThroughTurnOrdinal = null;
            entry.port.clearCompletedTurnFact?.();
            /**
             * ADR-0095 (design §3): a real native compaction rewrote the raw
             * surface, so the durable fold and summaries no longer anchor it.
             * Clear them, keep the freshly re-armed trigger and persist.
             */
            if (tiered !== null) {
              entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
              // ISSUE-990 / ADR-0101 decision 5: a host compaction erased the
              // surface the keeps resolved into, so they clear with the tier
              // reset and land in the same atomic ask+tiers write.
              entry.keptUnits.clear();
              entry.persistAskState();
            } else {
              // ISSUE-928: single-tier mode saves the freshly re-armed latch.
              entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
              entry.keptUnits.clear();
              entry.persistTierState();
              entry.persistAskState();
            }
          }
        }
        journal('compacted', { sessionId, phase,
          ...(entry === undefined ? {} : { generation: entry.compactionGeneration }),
          ...(phase === 'ended' ? { rearmed: !deferred, ...(deferred ? { deferred: true } : {}) } : {}),
          ...(data['reason'] === undefined ? {} : { reason: data['reason'] }),
          ...(data['cost'] === undefined ? {} : { costUsd: costOf(data['cost']) }),
          ...(data['tokens'] === undefined ? {} : { tokens: data['tokens'] }),
          ...(typeof text === 'string' ? { textLength: text.length } : {}),
          ...(data['error'] === undefined ? {} : { error: data['error'] }),
        });
      }
    }
    // Unknown event types are ignored, never guessed at. `session.deleted` is
    // handled by the tracked wrapper below: its eviction drains the mount's
    // in-flight work and must not await its own tracked promise (ISSUE-379).
  }

  /**
   * One `execute.after` firing. Observation only: the product never caps,
   * shortens or rewrites a result body (ADR-0048). The result object is read
   * and left untouched, so the host's own `ToolOutput.truncate` runs as it
   * ships.
   */
  async function afterTool(input: OpencodeAfterToolInput): Promise<void> {
    if (closing) return;
    const sessionId = typeof input.sessionID === 'string' ? input.sessionID : '';
    const callId = typeof input.id === 'string' ? input.id : '';
    const tool = typeof input.tool === 'string' ? input.tool : '';
    // A `necromancy` line states whether the recall was answered (ISSUE-755):
    // the host's own `completed` status is the answer; other tools' lines are
    // unchanged.
    journal('tool-observed', { sessionId, tool, callId,
      ...(tool === OPENCODE_RECALL_TOOL_NAME
        ? { answered: input.status === 'completed' } : {}) });
  }

  /**
   * The session a `necromancy` call answers from when its host context names
   * none, or a refusal by name (ISSUE-522; dsh `resolveLiveEntry`). Exactly one
   * live session answers; a mount with more than one is ambiguous, and a guessed
   * session must never be read.
   */
  function contextFreeSession(): string {
    if (sessions.size === 1) return [...sessions.keys()][0] as string;
    if (sessions.size > 1) {
      throw new Error(`cremator: necromancy refused: ${String(sessions.size)} live sessions and `
        + 'no caller session in the host tool context; the call must name its session');
    }
    throw new Error('cremator: necromancy has no live session to read from');
  }

  /**
   * The recall source. The host's tool context names the session, so a
   * multi-session host reads the ledger it asked from; a call whose context
   * names none resolves through `contextFreeSession`, never a last-seen global.
   * A fork reads its own ledger first, then its open parent's (ISSUE-735).
   */
  async function recallRecord(
    id: Parameters<Ledger['recall']>[0], contextSessionId: string | null,
  ) {
    const sessionId = contextSessionId ?? contextFreeSession();
    const entry = await sessionFor(sessionId);
    if (entry === null) throw new Error('cremator: recall has no ledger for this session');
    return opencodeRecallThroughFork(entry)(id);
  }

  /**
   * The coverage notice one recall answer carries (ADR-0012 decision 2). The
   * proof is the durable tier record this mount holds: a fold or summary whose
   * shadowed span named the id in a receipt line. Null when no record proves
   * coverage — a memory mount keeps no durable record, and a cleared record
   * (host compaction ended, a cold boundary, a committed revert) proves
   * nothing, so the answer is unchanged.
   */
  function recallCoverageOf(id: RecallId, contextSessionId: string | null): string | null {
    if (selection.kind !== 'durable') return null;
    const sessionId = contextSessionId ?? (sessions.size === 1
      ? [...sessions.keys()][0] as string : null);
    if (sessionId === null) return null;
    const entry = sessions.get(sessionId);
    if (entry === undefined) return null;
    const names = (ids: readonly string[] | undefined): boolean =>
      ids !== undefined && ids.includes(id);
    const fold = entry.tiers.fold;
    if (fold !== null && names(fold.recallIds)) {
      return recallCoverageNotice('tier-2 fold', tierFoldMessageId(fold.endAnchor.sha256));
    }
    for (const summary of entry.tiers.summaries) {
      if (names(summary.recallIds)) {
        return recallCoverageNotice('tier-3 summary',
          tierSummaryMessageId(summary.part, summary.endAnchor.sha256));
      }
    }
    return null;
  }

  const baseTool = createOpencodeTool({ recall: recallRecord, coverageNotice: recallCoverageOf });
  /**
   * The session a `necromancy` call names (ISSUE-521 item 4). A tool call is
   * mount work like a transform: it reads the ledger. Tracked with its session,
   * `close()` and a `session.deleted` eviction drain it before the ledger
   * closes, so a recall never fails with a closed-ledger error.
   */
  function toolSessionOf(context: unknown, sessionId: string | null): string | null {
    if (typeof context === 'object' && context !== null) {
      const named = (context as { readonly sessionID?: unknown }).sessionID;
      if (typeof named === 'string' && named.length > 0) return named;
    }
    return sessionId !== null && sessionId.length > 0 ? sessionId : null;
  }
  const tool: OpencodeToolDefinition = Object.freeze({
    ...baseTool,
    execute: (input: unknown, context: Parameters<OpencodeToolDefinition['execute']>[1]) => {
      if (closing) return Promise.resolve(disposedToolResult);
      /**
       * ISSUE-521 item 4: a tool call is mount work like a transform, so it is
       * tracked with its session and drained before the ledger closes.
       * ISSUE-522: that session is the caller's OWN context id, or the single
       * live session — never a module-global last-seen value. With several live
       * sessions and no caller id the call is untracked here and the handler
       * refuses it by name.
       */
      const named = toolSessionOf(context, null)
        ?? (sessions.size === 1 ? [...sessions.keys()][0] as string : null);
      return track(baseTool.execute(input, context), named);
    },
  });

  journal('mounted', { plugin: OPENCODE_PLUGIN_NAME,
    seams: askGrammar === undefined
      ? [...OPENCODE_MOUNT_SEAMS] : [...OPENCODE_MOUNT_SEAMS, 'session.generate'],
    ...selection.kind === 'durable' ? { storageRoot: selection.root }
      : { storage: ':memory:' },
    // ISSUE-1428 / ADR-0144: on a durable mount the configured file is the old
    // archive, not a live sink; a memory mount still writes it.
    ...(options.journalFile === undefined ? {}
      : selection.kind === 'durable' ? { journalArchive: options.journalFile }
        : { journalFile: options.journalFile }),
    /** This mount's record in the root's `mounts/` folder (ISSUE-563). */
    ...(mountLock === null ? {} : { record: mountLock.path }),
    /** Live mounts this process can see on the root, this one included. */
    mounts: liveMounts,
    /** The full additive inventory this mount registers, not a subset. */
    tools: tool.name,
    excludeTools: [...(options.excludeTools ?? [])],
    askGrammar: askGrammar ?? null,
    ...(askGrammar === undefined ? {} : {
      askFloorBytes: OPENCODE_ASK_FLOOR_BYTES,
      askRetry: OPENCODE_ASK_RETRY,
      askRefusedRetry: OPENCODE_ASK_REFUSED_RETRY,
      askTimeoutMs,
      /** The depth trigger and the dedupe switches this mount runs. Both stop
       * lines come from core's own rule, read off the configured window: no
       * session is open yet, and the adapter keeps no copy of the share. */
      trigger: { bar: pruneThresholdTokens, window: contextWindowTokens,
        skipAt: skipThresholdOf(contextWindowTokens),
        postPassStopAt: postPassStopThresholdOf(contextWindowTokens) },
      dedupeClasses: { ...(options.dedupeClasses ?? {}) },
    }),
    // ADR-0095 (design §3): the ladder's resolved config rides the mount-scoped
    // row. The window/bar above stay the CONFIGURED values; a tiered mount may
    // resolve its window later from the host catalog (the per-session lines
    // name that).
    ...(tiered === null ? {} : { tieredCompaction: tiered }),
    revertHistory: declared.revertHistory === true, node: process.version });

  /**
   * ISSUE-1192 / ADR-0110: the pill's tier policy. The record lives beside the
   * session's ledger; the ladder reads the same record when a session opens and
   * whenever its window changes, so the menu and the passes cannot disagree.
   * Precedence: per-session record, then `crematorTieredCompaction`, then the
   * shipped default.
   */
  const policies = new OpencodeSessionPolicyStore();
  /**
   * ADR-0115: one record for the whole storage root, the values a session
   * without its own `policy.json` starts from. It sits beside `sessions/`.
   */
  const policyDefaults = new OpencodePolicyDefaultsStore();
  const policyMount = (): OpencodePolicyMount | null => tiered === null ? null : {
    enabled: tiered.enabled,
    pruneThresholdTokens: tiered.pruneThresholdTokens,
    t2PostPassRatio: tiered.t2PostPassRatio,
    tierLineRatio: tiered.tierLineRatio,
  };
  const policyTarget = (sessionId: string): StorageTarget =>
    sessionPolicyTarget(sessionStorage(selection, sessionId), sessionId);
  /**
   * ISSUE-1439: the one resolver for the record a session's ladder runs. It
   * mirrors `applyPolicy` exactly: the parent answers only when both model
   * settings are on and that parent is open; otherwise the session's own
   * record is the one in force. `policyViewOf` and `policySetOf` both read this
   * answer, so the menu cannot show one file while a save writes another.
   */
  const policySourceOf = (sessionId: string): {
    readonly source: 'parent' | 'session';
    readonly sourceEntry: OpencodeSessionEntry | undefined;
    readonly record: OpencodeSessionPolicy;
  } => {
    const entry = sessions.get(sessionId);
    const settings = options.modelSettings ?? null;
    const parent = entry !== undefined && settings !== null
      && settings.differentiateModels && settings.subagentsInheritParent
      && entry.parentSessionId !== null
      ? sessions.get(entry.parentSessionId) : undefined;
    const sourceEntry = parent ?? entry;
    return {
      source: parent === undefined ? 'session' : 'parent',
      sourceEntry,
      record: policies.read(policyTarget(sourceEntry?.sessionId ?? sessionId)),
    };
  };
  const policyViewOf = (sessionId: string): OpencodePolicyView => {
    const entry = sessions.get(sessionId);
    const source = policySourceOf(sessionId);
    const windowTokens = entry?.windowTokens ?? contextWindowTokens;
    const trigger = entry === undefined || tiered === null
      ? null : entry.pruneTrigger.snapshot();
    return {
        ...policyView({
          mount: policyMount(),
          policy: source.record,
          defaults: policyDefaults.read(selection),
          windowTokens,
          hostPointTokens: hostPointForWindow(windowTokens),
          lastFireUsage: trigger === null ? null : trigger.lastFireUsage ?? null,
          // ADR-0129: the queued tier 2 is the fold the menu reports. The view
          // names the point from the option in force, so the line and the ladder
          // cannot disagree. ISSUE-1407 finding 6: a person's order is the same
          // fold, and the hook serves it without the automatic queue.
          foldArmed: trigger !== null
            && (trigger.t2Queued === true || entry?.tiers.manualT2 === true),
          // ISSUE-1407 finding 3 / ADR-0135: the stand-down is the trigger's own
          // verdict, read through the one function that decides it, so the menu
          // never draws a fire the trigger has stopped. ISSUE-1419: the trigger
          // fires and holds on `t1Held`, not `t1StoodDown`; the hold also lifts on
          // a below-bar dip, after which the next crossing does fire. The dsh route
          // reads the same getter (`src/plugin.ts:6415`, `:6432`).
          stoodDown: entry !== undefined && entry.pruneTrigger.t1Held,
      }),
      settingsSource: source.source,
    };
  };
  /** Sessions whose refused model size was already named (ISSUE-1375). */
  const applyPolicyRefused = new Set<string>();
  const applyPolicy = (entry: OpencodeSessionEntry): void => {
    if (tiered === null) return;
    const defaults = policyDefaults.read(selection);
    const source = policySourceOf(entry.sessionId);
    let sourceRecord = source.record;
    let effective = withDefaults(sourceRecord, defaults);
    let modelEntry: OpencodeModelSettingsEntry | null = null;
    let modelKey: string | null = null;
    /**
     * ISSUE-1375 / ADR-0140: the model's entry sits between the session's own
     * record and the all-sessions defaults. Off, or a model with no entry, is
     * the chain that ran before, byte for byte. On with the override set, the
     * parent's record answers when the open named a parent, and the window
     * stays the child's own.
     */
    const settings = options.modelSettings ?? null;
    if (settings !== null && settings.differentiateModels) {
      const ref = (source.sourceEntry ?? entry).observedModel;
      modelKey = ref !== null && ref.provider !== null && ref.model !== null
        ? `${ref.provider}/${ref.model}` : null;
      modelEntry = modelKey === null ? null : settings.models[modelKey] ?? null;
      if (modelEntry !== null) {
        const sized = modelEntry.t1Percent !== undefined || modelEntry.t1Tokens !== undefined;
        effective = {
          ...effective,
          autoPrune: sourceRecord.autoPrune ?? modelEntry.enabled ?? effective.autoPrune,
          // A size the entry names wins over a default's; the entry itself is
          // handed to overridesOf below, which reads its share or count.
          t1Percent: sized && sourceRecord.t1Percent === null ? null : effective.t1Percent,
        };
      }
    }
    let overrides;
    try {
      overrides = overridesOf(effective, entry.windowTokens, policyMount(), modelEntry);
    } catch (error) {
      // ADR-0140 decision 5: a count above the model's window is refused by
      // name and the field is dropped, never clamped. The rest of the entry
      // still answers, and the row is written once per session, not once per
      // policy apply (ISSUE-1375 review).
      if (!applyPolicyRefused.has(entry.sessionId)) {
        applyPolicyRefused.add(entry.sessionId);
        journal('model-settings-refused', {
          sessionId: entry.sessionId, model: modelKey,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      const withoutTokens = modelEntry === null ? null : {
        ...(modelEntry.enabled === undefined ? {} : { enabled: modelEntry.enabled }),
        ...(modelEntry.t1Percent === undefined ? {} : { t1Percent: modelEntry.t1Percent }),
      };
      overrides = overridesOf(effective, entry.windowTokens, policyMount(), withoutTokens);
    }
    entry.pruneTrigger.applySessionPolicy(overrides);
  };
  const policySetOf = (sessionId: string, draft: unknown): OpencodePolicyView => {
    const source = policySourceOf(sessionId);
    if (source.source === 'parent') {
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: "this session inherits the parent session's settings; its own settings are read-only",
      };
    }
    // ISSUE-1453: a parent the open's `session.get` never named (it threw) is
    // unknown, not confirmed absent — with the override on, a session-scoped
    // save stays refused until a re-ask learns the answer.
    const settings = options.modelSettings ?? null;
    if (settings !== null && settings.differentiateModels
      && settings.subagentsInheritParent
      && sessions.get(sessionId)?.parentLookupFailed === true) {
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: "the host has not named this session's parent yet (its session.get failed); "
          + 'settings are read-only until it answers',
      };
    }
    const target = policyTarget(sessionId);
    const entry = sessions.get(sessionId);
    const record = isRecord(draft) ? draft : {};
    if (record['clear'] === true) {
      policies.clear(target);
      if (entry !== undefined) applyPolicy(entry);
      return { ...policyViewOf(sessionId), ok: true };
    }
    const mountPolicy = policyMount();
    if (mountPolicy === null) {
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: 'tiered-off: crematorTieredCompaction is off; there is no ladder to set',
      };
    }
    const merged = mergePolicyDraft(policies.read(target), record);
    if (!merged.ok) {
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: `${merged.refusal.reason}: ${merged.refusal.detail}`,
      };
    }
    try {
      policies.write(target, merged.policy);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PolicyFileUnreadable) {
        journal('mount-state-error', {
          sessionId, fact: 'policy-save-refused', file: SESSION_POLICY_FILE, message,
        });
      }
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: `save-failed: ${message}`,
      };
    }
    if (entry !== undefined) applyPolicy(entry);
    return { ...policyViewOf(sessionId), ok: true };
  };
  /**
   * ADR-0115: writes the all-sessions defaults. A draft names the fields to
   * change; `fromSession: true` copies what this session's sliders show instead.
   * `clear: true` removes the record whole, so the mount's own config answers
   * again (decision 6); it is handled before the tiered check, exactly as
   * `policy.set` handles a session's clear, because dropping a record cannot
   * depend on a ladder being mounted.
   * The answer is the same view `policy.get` gives, so the menu repaints from
   * the record it just wrote. A refusal names its reason and keeps the record.
   */
  const policySetDefaultsOf = (sessionId: string, draft: unknown): OpencodePolicyView => {
    const record = isRecord(draft) ? draft : {};
    if (record['clear'] === true) {
      policyDefaults.clear(selection);
      // Every live session may have started from the record that just went away,
      // so each ladder is re-applied from what it reads now: its own
      // `policy.json` first, then the mount's config.
      for (const entry of sessions.values()) applyPolicy(entry);
      return { ...policyViewOf(sessionId), ok: true };
    }
    const mountPolicy = policyMount();
    if (mountPolicy === null) {
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: 'tiered-off: crematorTieredCompaction is off; there is no ladder to set',
      };
    }
    const current = policyDefaults.read(selection);
    let next: OpencodeSessionPolicy;
    if (record['fromSession'] === true) {
      // The effective values are the view's own numbers: the same percents and
      // switch the three sliders show. A percent the view cannot name (no
      // window) keeps the default the record already has.
      const view = policyViewOf(sessionId);
      next = {
        autoPrune: view.autoPrune,
        t1Percent: view.effectivePercent?.t1 ?? current.t1Percent,
        t2Percent: view.effectivePercent?.t2 ?? current.t2Percent,
        t3Percent: view.effectivePercent?.t3 ?? current.t3Percent,
        // ADR-0129: the option is a value the copy carries like the switch, so
        // a session's own answer becomes the default.
        stopAutoTriggerNearCompaction:
          view.stopAutoTriggerNearCompaction ?? current.stopAutoTriggerNearCompaction,
      };
    } else {
      const merged = mergePolicyDraft(current, record);
      if (!merged.ok) {
        return {
          ...policyViewOf(sessionId),
          ok: false,
          reason: `${merged.refusal.reason}: ${merged.refusal.detail}`,
        };
      }
      next = merged.policy;
    }
    try {
      policyDefaults.write(selection, next);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PolicyFileUnreadable) {
        journal('mount-state-error', {
          sessionId, fact: 'policy-save-refused', file: ALL_SESSIONS_DEFAULTS_FILE, message,
        });
      }
      return {
        ...policyViewOf(sessionId),
        ok: false,
        reason: `save-failed: ${message}`,
      };
    }
    // A session that set a field keeps it; every other field now reads the new
    // default, so each live ladder is re-applied.
    for (const entry of sessions.values()) applyPolicy(entry);
    return { ...policyViewOf(sessionId), ok: true };
  };

  const mount: OpencodeMount = {
    sessions,
    tool,
    transform: (sessionId, messages, context) => track(
      transformStep(sessionId, messages, context), sessionId),
    requestOnly: (kind, input) => {
      if (closing) return Promise.resolve();
      return track(requestOnlyStep(kind, input),
        typeof input?.sessionID === 'string' ? input.sessionID : null);
    },
    event: (value, options) => {
      // ISSUE-420: a delivered event after cleanup has no effect.
      if (closing) return Promise.resolve();
      /**
       * `session.deleted` (ISSUE-379) is handled here, around the tracked
       * event, because the eviction must drain the mount's in-flight work
       * (the ISSUE-356 path) without awaiting its own tracked promise. The
       * payload is the sibling events' own `data: { sessionID }` (verified
       * against the installed @opencode SDK).
       */
      let work: Promise<void> | undefined;
      /**
       * ISSUE-408: the event is tagged with the session its payload names, so a
       * `session.deleted` drains only that session's in-flight work.
       */
      const eventData = isRecord(value?.data) ? value.data : {};
      const eventSessionId = typeof eventData['sessionID'] === 'string'
        ? eventData['sessionID'] : null;
      work = track((async () => {
        await event(value, options?.idleAskOnEvent ?? idleAskOnEvent);
        if (value?.type !== 'session.deleted') return;
        const data = isRecord(value.data) ? value.data : {};
        const sessionId = typeof data['sessionID'] === 'string' ? data['sessionID'] : null;
        if (sessionId === null) return;
        /**
         * ISSUE-930: resolve every ask waiting on this session BEFORE the
         * drain. A deadline-free ask then settles as an interrupt instead of
         * holding the drain — and the single event consumer — for the rest of
         * the mount's life.
         */
        const entry = sessions.get(sessionId);
        if (entry !== undefined && entry.askInterrupts.size > 0) {
          for (const interrupt of entry.askInterrupts) interrupt('session.deleted');
          entry.askInterrupts.clear();
        }
        const pending = [...inFlight].filter(item => item !== work
          && inFlightSession.get(item) === sessionId);
        if (pending.length === 0) {
          // Nothing to drain: the release is the eviction, and the event call
          // still lands it before it resolves (ISSUE-379).
          const evicted = await releaseSession(sessionId);
          /**
           * ISSUE-1319: a deletion invalidates the durable request even when
           * this mount never opened the session, so `/cremate` cannot restore a
           * deleted session through its obsolete save.
           */
          dropHeldRequest(entry, sessionId);
          if (evicted) {
            journal('session-evicted', { sessionId, reason: 'session.deleted' });
          }
          return;
        }
        /**
         * The drain and release run detached from the consumer: awaiting them
         * here would stop every other session's events until the deleted
         * session's paid call settles. Work that is still in flight is drained
         * first (tracked at mount scope, so `close()` still waits for it), and
         * the release follows the drain as before.
         */
        const eviction = (async (): Promise<void> => {
          await drainSessionInFlight(sessionId, work);
          const evicted = await releaseSession(sessionId);
          // ISSUE-1319: the save goes with the eviction, cold or open.
          dropHeldRequest(entry, sessionId);
          if (evicted) {
            journal('session-evicted', { sessionId, reason: 'session.deleted' });
          }
        })();
        void track(eviction);
      })(), eventSessionId);
      return work;
    },
    afterTool: input => track(afterTool(input),
      typeof input?.sessionID === 'string' ? input.sessionID : null),
    cremate: sessionId => track(cremate(sessionId), sessionId),
    cremateT2: sessionId => track(cremateT2(sessionId), sessionId),
    policyGet: sessionId => policyViewOf(sessionId),
    policySet: (sessionId, draft) => policySetOf(sessionId, draft),
    policySetDefaults: (sessionId, draft) => policySetDefaultsOf(sessionId, draft),
    setRpcEmitter: (emit) => { rpcEmit = emit; },
    idle: sessionId => track(idleHookAsk(sessionId), sessionId),
    get idleAskOnEvent(): boolean { return idleAskOnEvent; },
    set idleAskOnEvent(value: boolean) { idleAskOnEvent = value; },
    get disposed(): boolean { return closing; },
    close: async () => {
      // ISSUE-563: a second mount of this root joined this one. Releasing a
      // handle the mount outlived must not close the ledgers the other holder
      // is still using, so only the last release closes anything.
      if (registryKey !== null) {
        const held = activeMounts.get(registryKey);
        if (held !== undefined && held.mount === mount) {
          held.shares -= 1;
          if (held.shares > 0) return;
          activeMounts.delete(registryKey);
        }
      }
      // Drain in-flight transforms and asks before closing the ledgers
      // (ISSUE-356): a post-dispose ask resolution must not write a closed
      // ledger. Each entry then leaves through the same release the
      // `session.deleted` eviction uses (ISSUE-379). The closing flag refuses
      // new session work for the whole release loop (ISSUE-393): a hook during
      // a ledger-close await neither transforms a closing entry nor re-opens a
      // released one.
      closing = true;
      // ISSUE-425: stop waiting on a deadline-free ask before draining, so
      // teardown terminates even when the host's generate never settles.
      signalClose();
      await drainInFlight();
      for (const sessionId of [...sessions.keys()]) await releaseSession(sessionId);
      // ISSUE-420: cleanup clears every session, so no later callback can name
      // a released session and no post-dispose call can reopen one.
      // ISSUE-563: this mount's record goes with it, and only its own is removed
      // (its token must match; a joining mount's record is never deleted).
      if (mountLock !== null) releaseMountRoot(mountLock);
      // ISSUE-407: from here on a post-dispose call writes no journal line
      // (the ISSUE-420 contract); the in-progress refusal lines stop.
      disposeComplete = true;
    },
  };
  if (registryKey !== null) {
    activeMounts.set(registryKey, { mount, shares: 1, policy: sharedMountPolicyOf(options) });
  }
  return mount;
}

/**
 * The mount-option fields that change what the engine does. Two plugin
 * activations on one durable root must share one mount (one ledger per
 * session); when their policies differ, the first mount's values win and the
 * later activation's `mount-shared` line names every field that did not follow.
 * Storage is not here: the durable root itself is the sharing key.
 */
interface SharedMountPolicy {
  readonly excludeTools: readonly string[];
  readonly askGrammar: string | null;
  readonly askScope: OpencodeAskScope | null;
  readonly tieredCompaction: TieredCompactionConfig | null;
  readonly contextWindowTokens: number | null;
  readonly pruneThresholdTokens: number | null;
  readonly dedupeClasses: DedupeClasses;
  readonly askTimeoutMs: number | null;
}

function sharedMountPolicyOf(options: OpencodeMountOptions): SharedMountPolicy {
  /**
   * ADR-0095 (design §3): the ladder is part of the policy identity, in its
   * canonical resolved form (fixed key order, `null` when off), and so are the
   * two options it auto-defaults. Two activations that would mount different
   * ladders on one root must not silently reuse one mount.
   */
  const tiered = resolveOpencodeTieredCompaction(options.tieredCompaction);
  return {
    excludeTools: [...(options.excludeTools ?? [])].sort(),
    askGrammar: askGrammarOf(options.askGrammar)
      ?? (tiered === null ? null : OPENCODE_ASK_GRAMMAR),
    askScope: askScopeOf(options.askScope) ?? (tiered === null ? null : 'expanded'),
    tieredCompaction: tiered,
    contextWindowTokens: options.contextWindowTokens ?? null,
    /**
     * `createOpencodeMount` reads an absent bar as the ladder's own default
     * (`tier-config`, the same fallback at :2917), so the identity must
     * resolve it the same way: `{tieredCompaction: true}` and
     * `{tieredCompaction: true, pruneThresholdTokens: <default>}` describe one
     * mount and must not report a false mismatch.
     */
    pruneThresholdTokens: options.pruneThresholdTokens
      ?? (tiered !== null ? tiered.pruneThresholdTokens : null),
    dedupeClasses: canonicalDedupeClasses(options.dedupeClasses),
    askTimeoutMs: options.askTimeoutMs ?? null,
  };
}

/**
 * The dedupe switches in one fixed key order, so two equal policies written in
 * a different key order compare equal (ISSUE-576). An absent switch and a
 * `false` switch are the same policy: neither plans the class.
 */
function canonicalDedupeClasses(classes: DedupeClasses | undefined): DedupeClasses {
  return {
    supersededByReread: classes?.supersededByReread === true,
    callEcho: classes?.callEcho === true,
    launchReceipt: classes?.launchReceipt === true,
    harnessCopy: classes?.harnessCopy === true,
  };
}

function sharedPolicyMismatch(
  first: SharedMountPolicy, next: SharedMountPolicy,
): string[] {
  const out: string[] = [];
  if (JSON.stringify(first.excludeTools) !== JSON.stringify(next.excludeTools)) {
    out.push('excludeTools');
  }
  if (first.askGrammar !== next.askGrammar) out.push('askGrammar');
  if (first.askScope !== next.askScope) out.push('askScope');
  if (JSON.stringify(first.tieredCompaction) !== JSON.stringify(next.tieredCompaction)) {
    out.push('tieredCompaction');
  }
  if (first.contextWindowTokens !== next.contextWindowTokens) out.push('contextWindowTokens');
  if (first.pruneThresholdTokens !== next.pruneThresholdTokens) out.push('pruneThresholdTokens');
  if (JSON.stringify(first.dedupeClasses) !== JSON.stringify(next.dedupeClasses)) {
    out.push('dedupeClasses');
  }
  if (first.askTimeoutMs !== next.askTimeoutMs) out.push('askTimeoutMs');
  return out;
}

/**
 * One plugin activation's claim on a shared mount. The host calls `setup`
 * once per location in one process; each activation registers its own
 * location-scoped command, tools and hooks and forwards the work to the shared
 * mount. The lease is removed when that activation's cleanup runs; the mount
 * closes with the last lease.
 */
interface SharedMountLease {
  readonly id: string;
  /** The normalized location directory this activation serves, or null. */
  readonly directory: string | null;
  /** The journal this activation writes its own setup lines to. */
  readonly sink: OpencodeJournalSink | null;
  /** Identity of `sink` for the group's fan-out: one writer per file/function. */
  readonly sinkKey: string | null;
  /** The host's `session.generate` for this location, when the ask lane is on. */
  readonly askGenerate: ((input: OpencodeGenerateInput) => Promise<OpencodeGenerateOutput>) | null;
  /**
   * The host's `session.compact` for this location, when it exposes one
   * (ADR-0089 decision 1); the record ask of the lease's sessions routes here.
   */
  readonly sessionCompact:
    ((input: OpencodeCompactInput) => Promise<OpencodeCompactOutput>) | null;
  /**
   * The host's `session.context` for this location, when it exposes one
   * (ADR-0089 decision 3); the record claim of the lease's sessions reads the
   * running row here.
   */
  readonly sessionContext:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | null;
  /**
   * The host's `session.get` for this location, when it exposes one
   * (ISSUE-735); the fork detection at a session open reads the parent id here.
   */
  readonly sessionGet:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | null;
  readonly resolveModelWindow:
    ((ref: OpencodeModelRef) => number | null | Promise<number | null>) | null;
  /**
   * This activation's own RPC event channel (ADR-0073), or null when its
   * registration answered none. The shared mount has one emitter slot, so the
   * slot holds a dispatcher over the live leases' channels instead of one
   * activation's channel (ISSUE-569): the last setup to run must not take the
   * pass lifecycle away from the location whose pass ran, and a lease that
   * detaches takes its channel with it.
   */
  rpcEmit: OpencodeRpcEvents['emit'] | null;
  /**
   * True once this activation's awaited `experimental.idle` hook registered.
   * The shared mount's event path asks on `session.idle` only for an activation
   * whose hook is not registered yet, so one turn never asks twice.
   */
  idleHookRegistered: boolean;
  /** Set by the activation's cleanup; every forwarded callback checks it. */
  disposed: boolean;
}

interface SharedMountGroup {
  readonly root: string;
  readonly policy: SharedMountPolicy;
  readonly leases: Map<string, SharedMountLease>;
  readonly sinks: Map<string, { sink: OpencodeJournalSink; count: number }>;
  /** Session id -> the lease that most recently served its context hook. */
  readonly sessionLease: Map<string, string>;
  mount: OpencodeMount | null;
  closing: boolean;
  closePromise: Promise<void> | null;
}

/**
 * The process-level shared mounts, keyed by the normalized durable root. The
 * host activates a plugin per location; a per-location mount would collide on
 * the root (the second activation was refused as a duplicate, so that folder
 * got no hooks and no `/cremate`). One mount per root means one ledger per
 * session, one ask lane per session and one mount lock, while every activation
 * still registers its own location-scoped command and tools.
 *
 * The registry lives on `globalThis` under a versioned symbol, not only in this
 * module: a host that evaluates the plugin module once per location must still
 * see one registry. A second module copy's `createOpencodeMount` would
 * otherwise hit the root lock and fail that folder exactly as before.
 */
interface SharedMountGlobals {
  readonly groups: Map<string, SharedMountGroup>;
  /** A stable id per lease, so `sessionLease` names exactly one activation. */
  leaseSeq: number;
  /** A stable key per journal function, so two leases sharing one sink write once. */
  sinkSeq: number;
  readonly sinks: WeakMap<OpencodeJournalSink, string>;
}

const SHARED_MOUNT_GLOBALS = Symbol.for('cremator-opencode.shared-mount.v1');

function sharedMountGlobals(): SharedMountGlobals {
  const host = globalThis as unknown as Record<symbol, SharedMountGlobals | undefined>;
  const existing = host[SHARED_MOUNT_GLOBALS];
  if (existing !== undefined) return existing;
  const created: SharedMountGlobals = {
    groups: new Map(), leaseSeq: 0, sinkSeq: 0, sinks: new WeakMap(),
  };
  host[SHARED_MOUNT_GLOBALS] = created;
  return created;
}

const sharedMountState = sharedMountGlobals();

function sharedSinkKeyOf(sink: OpencodeJournalSink): string {
  const existing = sharedMountState.sinks.get(sink);
  if (existing !== undefined) return existing;
  const key = `fn:${String(++sharedMountState.sinkSeq)}`;
  sharedMountState.sinks.set(sink, key);
  return key;
}

/**
 * The directory key two activations are compared by. It is lexical and
 * case-folded on Windows: no filesystem read runs per event. `resolve` handles
 * `.`/`..` and trailing separators; a symlink spelling that differs from the
 * event's is simply unmatched, and the primary lease forwards that event once.
 */
function sharedLocationKey(directory: string): string {
  const lexical = resolve(stripWindowsExtendedPrefix(directory));
  return process.platform === 'win32' ? lexical.toLowerCase() : lexical;
}

/** The activation's location directory key, or null when it named none. */
function sharedLocationKeyOf(
  location: OpencodePluginContext['location'],
): string | null {
  if (!isRecord(location)) return null;
  const directory = location['directory'];
  return typeof directory === 'string' && directory.length > 0
    ? sharedLocationKey(directory) : null;
}

/** The event's own location directory key, or null when it carries none. */
function sharedEventLocationKey(event: OpencodeHostEvent): string | null {
  const location = event['location'];
  if (!isRecord(location)) return null;
  const directory = location['directory'];
  return typeof directory === 'string' && directory.length > 0
    ? sharedLocationKey(directory) : null;
}

/** The first active lease: the fallback owner for a global or unlocated fact. */
function sharedPrimaryLease(group: SharedMountGroup): SharedMountLease | null {
  for (const lease of group.leases.values()) return lease;
  return null;
}

/**
 * Whether this lease is the one activation that should process an event.
 *
 * The host's event bus is server-wide, so every location's subscription sees
 * every event. Exactly one lease may forward a given event to the shared mount:
 *   - an event with a location whose directory matches a lease belongs to that
 *     lease (the first with that directory, so a reload overlap still picks one);
 *   - otherwise the event belongs to the lease that most recently served its
 *     session's context hook (the event names a `sessionID`);
 *   - otherwise — a global event with no known session — the primary lease.
 * This is routing, not a dedupe set: it holds no growing state and cannot drop
 * an event when at least one lease is active.
 */
function sharedAcceptsEvent(
  group: SharedMountGroup, lease: SharedMountLease, event: OpencodeHostEvent,
): boolean {
  const directory = sharedEventLocationKey(event);
  if (directory !== null) {
    for (const candidate of group.leases.values()) {
      if (candidate.directory === directory) return candidate === lease;
    }
  }
  const data = isRecord(event['data']) ? event['data'] : null;
  const sessionId = data !== null && typeof data['sessionID'] === 'string'
    ? data['sessionID'] : null;
  if (sessionId !== null) {
    const owner = group.leases.get(group.sessionLease.get(sessionId) ?? '');
    if (owner !== undefined) return owner === lease;
  }
  return sharedPrimaryLease(group) === lease;
}

/**
 * Whether this lease should forward a session-scoped hook (`idle`,
 * `execute.after`). The activation that most recently served the session's
 * context hook owns it; before any context hook, the primary lease is the one
 * caller. A hook that a global registration delivers to every location is
 * therefore processed once, and an idle ask never runs twice.
 */
function sharedAcceptsSessionHook(
  group: SharedMountGroup, lease: SharedMountLease, sessionId: string,
): boolean {
  const owner = group.sessionLease.get(sessionId);
  if (owner !== undefined) return owner === lease.id;
  return sharedPrimaryLease(group) === lease;
}

/** The journal function a group fan-out calls, isolating every sink. */
function sharedAddSink(group: SharedMountGroup, lease: SharedMountLease): void {
  if (lease.sink === null || lease.sinkKey === null) return;
  const existing = group.sinks.get(lease.sinkKey);
  if (existing === undefined) {
    group.sinks.set(lease.sinkKey, { sink: lease.sink, count: 1 });
    return;
  }
  group.sinks.set(lease.sinkKey, { sink: existing.sink, count: existing.count + 1 });
}

function sharedRemoveSink(group: SharedMountGroup, lease: SharedMountLease): void {
  if (lease.sinkKey === null) return;
  const existing = group.sinks.get(lease.sinkKey);
  if (existing === undefined) return;
  if (existing.count <= 1) {
    group.sinks.delete(lease.sinkKey);
    return;
  }
  group.sinks.set(lease.sinkKey, { sink: existing.sink, count: existing.count - 1 });
}

/** Emit one mount line to every distinct sink once. A sink never changes an outcome. */
function sharedEmit(
  group: SharedMountGroup, record: OpencodeJournalRecord,
): void {
  for (const { sink } of group.sinks.values()) {
    try { sink(record); } catch { /* a journal sink must never change an outcome */ }
  }
}

/**
 * The ask seam for one session: the activation that served the session's
 * context hook supplies its own `session.generate`; before any hook, the
 * primary lease does. This keeps a shared mount usable after the activation
 * that created it is gone, and keeps each location's generate where the host
 * scoped it.
 */
function sharedGenerateFor(
  group: SharedMountGroup, input: OpencodeGenerateInput,
): Promise<OpencodeGenerateOutput> {
  const owner = group.sessionLease.get(input.sessionID);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const generate = lease?.askGenerate ?? sharedPrimaryLease(group)?.askGenerate;
  if (generate === undefined || generate === null) {
    return Promise.reject(new Error(
      'cremator: no session.generate seam is available for this session'));
  }
  return generate(input);
}

/**
 * The record seam for one session: the same lease `sharedGenerateFor` picks.
 * A group created by an activation without the seam serves no record ask until
 * a lease that carries one is joined — the ask then routes to it.
 */
function sharedCompactFor(
  group: SharedMountGroup, input: OpencodeCompactInput,
): Promise<OpencodeCompactOutput> {
  const owner = group.sessionLease.get(input.sessionID);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const compact = lease?.sessionCompact ?? sharedPrimaryLease(group)?.sessionCompact;
  if (compact === undefined || compact === null) {
    return Promise.reject(new Error(
      'cremator: no session.compact seam is available for this session'));
  }
  return compact(input);
}

/**
 * The record claim's row-read seam for one session: the same lease
 * `sharedCompactFor` picks. A group where no lease carries the seam reads no
 * rows — the asked flag stays the only claim (ADR-0089 decision 3); the
 * claim's own read treats a non-array answer as no row.
 */
function sharedContextFor(
  group: SharedMountGroup, input: { readonly sessionID: string },
): Promise<unknown> {
  const owner = group.sessionLease.get(input.sessionID);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const context = lease?.sessionContext ?? sharedPrimaryLease(group)?.sessionContext;
  if (context === undefined || context === null) return Promise.resolve(null);
  return context(input);
}

/**
 * The fork lane's parent-id read for one session: the same lease
 * `sharedContextFor` picks. A group where no lease carries the seam answers
 * nothing — a session open then reads no parent and stays parentless
 * (ISSUE-735).
 */
function sharedGetFor(
  group: SharedMountGroup, input: { readonly sessionID: string },
): Promise<unknown> {
  const owner = group.sessionLease.get(input.sessionID);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const get = lease?.sessionGet ?? sharedPrimaryLease(group)?.sessionGet;
  if (get === undefined || get === null) return Promise.resolve(null);
  return get(input);
}

function sharedResolveWindowFor(
  group: SharedMountGroup, ref: OpencodeModelRef,
): number | null | Promise<number | null> {
  const first = sharedPrimaryLease(group);
  const resolveWindow = first?.resolveModelWindow ?? null;
  return resolveWindow === null ? null : resolveWindow(ref);
}

/**
 * Publish one pass lifecycle event on the RPC channel of the activation that
 * owns the session (ISSUE-569). One mount serves every location on the root and
 * has one emitter slot, so the slot cannot hold one activation's channel: the
 * last setup to run would receive every later pass, and its cleanup would leave
 * the slot pointing at a disposed channel. The owner is the same one
 * `sharedGenerateFor` picks — the session's lease, else the primary lease — so
 * a detached lease's channel is never chosen. A throwing channel is caught by
 * the mount's own `emitRpcEvent`.
 */
function sharedRpcEmitFor(
  group: SharedMountGroup, name: string, data: Readonly<Record<string, unknown>>,
): Promise<void> {
  const sessionId = typeof data['sessionID'] === 'string' ? data['sessionID'] : null;
  const owner = sessionId === null
    ? undefined : group.leases.get(group.sessionLease.get(sessionId) ?? '');
  const emit = owner?.rpcEmit ?? sharedPrimaryLease(group)?.rpcEmit ?? null;
  if (emit === null) return Promise.resolve();
  return Promise.resolve(emit(name, data));
}

/**
 * Detach one activation from the group before stopping its event consumer, so
 * an event already queued on its stream is routed to the remaining lease
 * instead of being dropped with the departing one.
 */
function sharedDetachLease(group: SharedMountGroup, lease: SharedMountLease): void {
  lease.disposed = true;
  group.leases.delete(lease.id);
  sharedRemoveSink(group, lease);
  for (const [sessionId, owner] of group.sessionLease) {
    if (owner === lease.id) group.sessionLease.delete(sessionId);
  }
}

/**
 * Close the mount when the last activation leaves. The group stays in the
 * registry until the close finishes (a setup arriving meanwhile waits on
 * `closePromise` instead of reusing a closing mount), then a later setup
 * creates a fresh mount and re-claims the root.
 */
async function sharedCloseIfIdle(group: SharedMountGroup): Promise<void> {
  if (group.leases.size > 0 || group.closing) {
    if (group.closePromise !== null) await group.closePromise;
    return;
  }
  group.closing = true;
  group.closePromise = (async () => {
    try { await group.mount?.close(); } finally {
      if (sharedMountState.groups.get(group.root) === group) sharedMountState.groups.delete(group.root);
    }
  })();
  await group.closePromise;
}

/**
 * Join or create the process-wide mount for one durable root. A memory mount
 * has no shared identity and never reaches here.
 */
async function sharedAcquire(
  params: {
    readonly root: string;
    readonly options: OpencodeMountOptions;
    readonly lease: Omit<SharedMountLease, 'disposed' | 'idleHookRegistered'>;
  },
): Promise<{ readonly group: SharedMountGroup; readonly lease: SharedMountLease }> {
  /**
   * ADR-0095 (design §3): the ladder is resolved before the mount is created,
   * so its auto-set ask grammar is servable. A tiered activation with no
   * explicit `crematorAskGrammar` still needs the host's `session.generate`
   * bound as the mount's ask seam, or `createOpencodeMount` would refuse the
   * auto-set grammar at startup.
   */
  const tiered = resolveOpencodeTieredCompaction(params.options.tieredCompaction);
  for (;;) {
    const existing = sharedMountState.groups.get(params.root);
    if (existing === undefined) break;
    if (existing.closing) {
      if (existing.closePromise !== null) await existing.closePromise;
      else sharedMountState.groups.delete(params.root);
      continue;
    }
    const lease: SharedMountLease = {
      ...params.lease, idleHookRegistered: false, disposed: false,
    };
    existing.leases.set(lease.id, lease);
    sharedAddSink(existing, lease);
    const mismatch = sharedPolicyMismatch(existing.policy, sharedMountPolicyOf(params.options));
    sharedEmit(existing, {
      kind: 'mount-shared', atMs: Date.now(), status: 'reused',
      storageRoot: params.root, leases: existing.leases.size,
      ...(mismatch.length === 0 ? {} : { policy: 'first-wins', optionsMismatch: mismatch }),
    });
    return { group: existing, lease };
  }
  const policy = sharedMountPolicyOf(params.options);
  const group: SharedMountGroup = {
    root: params.root, policy,
    leases: new Map(), sinks: new Map(), sessionLease: new Map(),
    mount: null, closing: false, closePromise: null,
  };
  const lease: SharedMountLease = {
    ...params.lease, idleHookRegistered: false, disposed: false,
  };
  group.leases.set(lease.id, lease);
  sharedAddSink(group, lease);
  try {
    group.mount = createOpencodeMount({
      ...params.options,
      // One fan-out for every activation's journal; the mount's own lines are
      // written once per distinct sink, never once per location.
      journal: record => { sharedEmit(group, record); },
      ...(params.options.askGrammar !== undefined || tiered !== null
        ? { askGenerate: (input) => sharedGenerateFor(group, input) } : {}),
      // ISSUE-772: the option may be unset while the lease still carries the
      // host's own `session.compact` (setup binds it there). Supplying the
      // fan-out only for the option left the record ask reading `no-seam` on
      // a real host; "no-seam" is the truth only when the lease has none too.
      ...(params.options.sessionCompact === undefined
        && params.lease.sessionCompact === null
        ? {} : { sessionCompact: (input) => sharedCompactFor(group, input) }),
      // ISSUE-775: the same mirror as ISSUE-772. The option is unset on a real
      // host while the lease carries the host's own `session.context`, so the
      // row read (the claim's safety net and the landing read-back) was absent
      // on the shared path.
      ...(params.options.sessionContext === undefined
        && params.lease.sessionContext === null
        ? {} : { sessionContext: (input) => sharedContextFor(group, input) }),
      // ISSUE-775: the same mirror for `session.get`; the fork lane read no
      // parent on a real host because the option is unset there.
      ...(params.options.sessionGet === undefined
        && params.lease.sessionGet === null
        ? {} : { sessionGet: (input) => sharedGetFor(group, input) }),
      resolveModelWindow: ref => sharedResolveWindowFor(group, ref),
    });
  } catch (error) {
    group.leases.clear();
    group.sinks.clear();
    throw error;
  }
  sharedMountState.groups.set(params.root, group);
  sharedEmit(group, {
    kind: 'mount-shared', atMs: Date.now(), status: 'created',
    storageRoot: params.root, leases: 1,
  });
  return { group, lease };
}

/**
 * The plugin a host mounts through its `plugins` list. `setup` registers the
 * context hook, the tool, the server-wide RPC the menu parts call and the
 * observer, starts one event consumer, and returns the cleanup that stops it
 * and closes every owned ledger.
 */
export function createOpencodePlugin(options: OpencodeMountOptions = {}): OpencodePluginDefinition {
  /**
   * ISSUE-933, ISSUE-1082: the record of the `necromancy` registration per host
   * and storage root. The host rebuilds every transformable registry from an
   * empty base on each read and replays each transform (2.4.0 `state.ts`
   * `get`), so the transform callback must add the tool on every invocation.
   * This record only points that one registration at the newest activation's
   * mount: a retry after a failed setup adds the tool again under the same
   * effective name, and the host's name-keyed commit keeps exactly one.
   */
  const toolRegistrations = new WeakMap<
    OpencodePluginContext, Map<string, { target: OpencodeMount }>
  >();
  return Object.freeze({
    id: OPENCODE_PLUGIN_NAME,
    setup: async (context: OpencodePluginContext) => {
      const merged: OpencodeMountOptions = { ...mountOptionsFromHost(context.options), ...options,
        // ISSUE-522: the workspace source index needs the folder this activation
        // serves. A mount the caller configured keeps its own root; a shared
        // mount takes the first activation's, and the reader's hash check still
        // refuses any file whose bytes are not the archived ones.
        ...(options.workspaceRoot === undefined
          && typeof context.location?.directory === 'string'
          && context.location.directory.length > 0
          ? { workspaceRoot: context.location.directory } : {}) };
      /**
       * ADR-0095 (design §3): the ladder is resolved BEFORE the shared-mount
       * decision and the lease's `sessionCompact` selection. A tiered mount
       * always needs an ask seam (its grammar is auto-set), and never uses the
       * record/`session.compact` lane.
       */
      const tiered = resolveOpencodeTieredCompaction(merged.tieredCompaction);
      // A caller-supplied seam (a test) wins; otherwise the host's own
      // `session.generate`. An enabled ask without either is a mount bug, not a
      // silent absence: this host must answer the question the run says it
      // measured.
      const askGenerate = merged.askGenerate
        ?? (typeof context.session.generate === 'function'
          ? context.session.generate.bind(context.session) : undefined);
      if ((merged.askGrammar !== undefined || tiered !== null) && askGenerate === undefined) {
        throw new TypeError(merged.askGrammar !== undefined
          ? 'cremator: crematorAskGrammar is on but this host exposes no '
            + 'session.generate; the bench-only ask cannot be mounted'
          : 'cremator: crematorTieredCompaction is on but this host exposes no '
            + 'session.generate; the ladder cannot be mounted');
      }
      // The record ask's seam (ADR-0089 decision 1), the same way: a
      // caller-supplied seam wins, else the host's own `session.compact`.
      // Absent mounts fine — the pending units stay for the request-only
      // fallback, and no record is asked. ADR-0095 turns the record lane off
      // whole in tiered mode (design §3): the lease carries no seam, so the
      // shared mount's createOpencodeMount force is not the only gate.
      const sessionCompact = tiered !== null ? undefined
        : merged.sessionCompact
          ?? (typeof context.session.compact === 'function'
            ? context.session.compact.bind(context.session) : undefined);
      // The record claim's row-read seam (ADR-0089 decision 3), the same way:
      // the host's own `session.context` when it exists. Absent leaves the
      // asked flag the only claim.
      const sessionContext = merged.sessionContext
        ?? (typeof context.session.context === 'function'
          ? context.session.context.bind(context.session) : undefined);
      // The fork lane's parent-id seam (ISSUE-735), the same way: the host's
      // own `session.get` when it exists. Absent, no session is a fork.
      const sessionGet = merged.sessionGet
        ?? (typeof context.session.get === 'function'
          ? context.session.get.bind(context.session) : undefined);
      // ISSUE-432: the host's model catalog names the window a newly selected
      // model declares, so a mid-session switch can be journalled with it. The
      // operator's configured window is still authoritative and is not replaced.
      /**
       * ISSUE-887 (real 2.4.0): `context.model` exposes `list()` (async) and no
       * `get()`. `await list()` answers `{location, data: [...]}` on a real
       * host (a bare array or `{models: [...]}` on some builds), and an empty
       * list at setup. A sync `get` keeps its direct lookup; a `list`-only
       * catalog resolves asynchronously, and the parsed map is cached ONLY once
       * a non-empty list answered — an early empty list is retried on the next
       * hook instead of pinning "no window" for the session.
       */
      const catalog = context.model;
      let catalogWindowMap: Map<string, number> | null = null;
      /**
       * ISSUE-919: one catalog fetch at a time. A model missing from a cached
       * non-empty list still fetches again — the host's list can gain it after
       * setup — and resolutions that arrive while a fetch runs share it, so
       * the retry is bounded to one call per boundary rather than one per
       * waiting session. The retries stop once the model resolves.
       */
      let catalogFetch: Promise<Map<string, number>> | null = null;
      const catalogList = typeof catalog?.list === 'function' ? catalog.list : null;
      const catalogWindowKey = (provider: string, model: string): string =>
        `${provider}\u0000${model}`;
      const fetchCatalogWindows = (): Promise<Map<string, number>> => {
        if (catalogFetch !== null) return catalogFetch;
        const started = (async (): Promise<Map<string, number>> => {
          if (catalogList === null) return new Map();
          const raw = await catalogList();
          const list: readonly unknown[] = Array.isArray(raw)
            ? raw
            : isRecord(raw) && Array.isArray(raw['data'])
              ? raw['data']
              : isRecord(raw) && Array.isArray(raw['models']) ? raw['models'] : [];
          const parsed = new Map<string, number>();
          for (const item of list) {
            if (!isRecord(item)) continue;
            const providerID = item['providerID'];
            const limit = isRecord(item['limit']) ? item['limit'] : null;
            const declared = limit === null ? undefined : limit['context'];
            if (typeof providerID !== 'string' || typeof declared !== 'number'
              || !Number.isSafeInteger(declared) || declared <= 0) continue;
            const modelID = typeof item['modelID'] === 'string' ? item['modelID'] : null;
            const id = typeof item['id'] === 'string' ? item['id'] : null;
            if (modelID !== null) {
              parsed.set(catalogWindowKey(providerID, modelID), declared);
            }
            if (id !== null && id !== modelID) {
              parsed.set(catalogWindowKey(providerID, id), declared);
            }
          }
          return parsed;
        })();
        catalogFetch = started.finally(() => { catalogFetch = null; });
        return catalogFetch;
      };
      const resolveModelWindow = merged.resolveModelWindow
        ?? (typeof catalog?.get === 'function'
          ? (ref: OpencodeModelRef): number | null => {
            if (ref.provider === null || ref.model === null) return null;
            const declared = catalog.get(ref.provider, ref.model)?.limit?.context;
            return typeof declared === 'number' && Number.isSafeInteger(declared) && declared > 0
              ? declared : null;
          }
          : catalogList !== null
            ? async (ref: OpencodeModelRef): Promise<number | null> => {
              if (ref.provider === null || ref.model === null) return null;
              const key = catalogWindowKey(ref.provider, ref.model);
              const cached = catalogWindowMap?.get(key);
              if (cached !== undefined) return cached;
              try {
                const parsed = await fetchCatalogWindows();
                if (parsed.size > 0) catalogWindowMap = parsed;
                return parsed.get(key) ?? null;
              } catch {
                return null;
              }
            }
            : undefined);
      /**
       * The root this activation's records belong to. Resolved before the sink,
       * because the default sink routes a durable mount's records per session
       * (ISSUE-1428 / ADR-0144).
       */
      const selection = resolveStorage(merged.storage);
      /**
       * One sink for every line this activation writes itself (registration
       * outcomes, event-loop failures). The mount's own lines go through the
       * shared group's fan-out, which writes each distinct sink once. A durable
       * mount uses the per-session sink; a memory mount keeps the test file.
       */
      const sink: OpencodeJournalSink | null = merged.journal
        ?? (selection.kind === 'durable'
          ? createSessionJournalSink(selection.root)
          : (merged.journalFile === undefined ? null
            : createFileJournalSink(merged.journalFile)));
      const emit: OpencodeJournalSink = (record) => {
        try { sink?.(record); } catch { /* a journal sink must never change an outcome */ }
      };
      /**
       * The host calls `setup` once per location. Every location shares the one
       * process-wide mount for its durable root (one ledger per session, one
       * ask lane, one mount lock); each activation still registers its own
       * location-scoped command, tools and hooks and forwards them here. A
       * mount with a private seam (a test opener/port/clock) is never shared,
       * and neither is a `':memory:'` mount: it has no durable identity.
       */
      const sharedRoot = mountRegistryKey(selection);
      const canShare = sharedRoot !== null
        && merged.openLedger === undefined
        && merged.createPort === undefined
        && merged.nowMs === undefined;
      const leaseDirectory = sharedLocationKeyOf(context.location);
      const leaseId = `lease-${String(++sharedMountState.leaseSeq)}`;
      let group: SharedMountGroup | null = null;
      let lease: SharedMountLease | null = null;
      let mount: OpencodeMount;
      if (canShare) {
        const acquired = await sharedAcquire({
          root: sharedRoot,
          options: merged,
          lease: {
            id: leaseId,
            directory: leaseDirectory,
            sink,
            sinkKey: sink === null ? null : (
              merged.journal !== undefined
                ? sharedSinkKeyOf(merged.journal)
                : selection.kind === 'durable'
                  ? sessionJournalSinkKey(selection.root)
                  : `file:${resolve(merged.journalFile ?? '')}`),
            askGenerate: askGenerate ?? null,
            sessionCompact: sessionCompact ?? null,
            sessionContext: sessionContext ?? null,
            sessionGet: sessionGet ?? null,
            resolveModelWindow: resolveModelWindow ?? null,
            rpcEmit: null,
          },
        });
        group = acquired.group;
        lease = acquired.lease;
        if (group.mount === null) throw new Error('cremator: the shared mount was not created');
        mount = group.mount;
      } else {
        mount = createOpencodeMount({
          ...merged, journal: emit,
          ...(askGenerate === undefined ? {} : { askGenerate }),
          ...(sessionCompact === undefined ? {} : { sessionCompact }),
          ...(sessionContext === undefined ? {} : { sessionContext }),
          ...(sessionGet === undefined ? {} : { sessionGet }),
          ...(resolveModelWindow === undefined ? {} : { resolveModelWindow }),
        });
      }
      /** A disposed mount, or this activation's own cleanup, makes every callback inert. */
      const inert = (): boolean => mount.disposed || (lease?.disposed ?? false);
      /**
       * Detach this activation before stopping its event consumer, so a queued
       * event routes to the remaining lease instead of dying with this one. The
       * mount closes only when the last activation has detached.
       */
      const detach = (): void => {
        if (group !== null && lease !== null) sharedDetachLease(group, lease);
      };
      const closeMount = async (): Promise<void> => {
        if (group !== null && lease !== null) {
          await sharedCloseIfIdle(group);
          return;
        }
        await mount.close().catch(() => {});
      };
      /**
       * ISSUE-420: setup is one transaction. Every registration below runs
       * inside this try; a throw from a required seam stops the consumer, closes
       * the mount — which makes every already-registered callback inert — and
       * rethrows. The context hook registers after every required seam and
       * before the tolerated idle registration, so a failure in a required step
       * leaves no context hook behind and a host retry registers exactly one.
       */
      let iterator: AsyncIterator<OpencodeHostEvent> | null = null;
      let rpcRegistration: { dispose?: () => Promise<void> | void } | null = null;
      let stopped = false;
      let loop: Promise<void> | null = null;
      const stopLoop = async (): Promise<void> => {
        stopped = true;
        try { await iterator?.return?.(); } catch { /* already closed */ }
        if (loop === null) return;
        // A host iterable that does not answer `return()` may leave `next()`
        // waiting; teardown must still finish and close the ledger.
        await Promise.race([
          loop.catch(() => {}),
          new Promise<void>(resolve => { setTimeout(resolve, 250); }),
        ]);
      };
      try {
        await context.tool.hook('execute.after', async (input) => {
          if (inert()) return;
          const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
          if (group !== null && lease !== null
            && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
          await mount.afterTool(input);
        });
        try {
          await context.tool.transform((editor) => {
            if (inert()) return;
            /**
             * ISSUE-1082: the host rebuilds the registry from an empty base
             * on every read and replays every transform, so this callback must
             * add the tool on every invocation. The per-host record points
             * that one registration at the mount this activation opened; a
             * retry adds again under the same effective name and the host's
             * name-keyed commit replaces the first, so exactly one
             * `necromancy` stands (ISSUE-933).
             */
            const registrationRoot = selection.kind === 'durable'
              ? selection.root : ':memory:';
            const perHost = toolRegistrations.get(context);
            const byRoot = perHost ?? new Map<string, { target: OpencodeMount }>();
            const registration = byRoot.get(registrationRoot) ?? { target: mount };
            registration.target = mount;
            const registered: OpencodeToolDefinition = Object.freeze({
              ...mount.tool,
              execute: (input: unknown, toolContext: OpencodeToolContext) =>
                inert()
                  ? Promise.resolve(disposedToolResult)
                  : registration.target.tool.execute(input, toolContext),
            });
            editor.add(registered);
            byRoot.set(registrationRoot, registration);
            if (perHost === undefined) toolRegistrations.set(context, byRoot);
          });
        } catch (error) {
          // The passive seams still work without the tool; say so instead of
          // failing the whole mount.
          try {
            emit(Object.freeze({ kind: 'tool-error', atMs: Date.now(),
              reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch { /* a journal sink must never change an outcome */ }
        }
        /**
         * The manual `/cremate` command is registered by the menu parts — the
         * desktop `Command` and the terminal keymap layer — which call the
         * server-wide RPC below. A command registered here through
         * `context.command.transform` would belong to the server's own folder
         * only and would duplicate the parts' entry (ISSUE-539, ISSUE-607).
         */
        /**
         * The server-wide door the menu parts use. A command registered through
         * `context.command.transform` belongs to the server's own location; a
         * session opened in another folder has an empty command list, so
         * `session.command` answers `command not found`. The RPC service is not
         * location-scoped; the handler runs the same manual pass.
         */
        if (context.rpc !== undefined) {
          try {
            const registration = await context.rpc.register(CREMATE_RPC_DEFINITION, {
              cremate: async (input: unknown) => {
                if (inert()) {
                  return { ok: false, fired: false, reason: 'closing', rows: 0 };
                }
                const id = isRecord(input) && typeof input['sessionID'] === 'string'
                  ? input['sessionID'] : '';
                if (id === '') {
                  return { ok: false, fired: false, reason: 'no-session', rows: 0 };
                }
                try {
                  return { ok: true, ...(await mount.cremate(id)) };
                } catch {
                  return { ok: false, fired: false, reason: 'error', rows: 0 };
                }
              },
              cremateT2: async (input: unknown) => {
                if (inert()) {
                  return { ok: false, fired: false, reason: 'closing', rows: 0 };
                }
                const id = isRecord(input) && typeof input['sessionID'] === 'string'
                  ? input['sessionID'] : '';
                if (id === '') {
                  return { ok: false, fired: false, reason: 'no-session', rows: 0 };
                }
                try {
                  return { ok: true, ...(await mount.cremateT2(id)) };
                } catch {
                  return { ok: false, fired: false, reason: 'error', rows: 0 };
                }
              },
              /**
               * ISSUE-1192 / ADR-0110: the pill's two methods. `get` answers the
               * effective policy (mount config or stored record); `set` writes
               * and applies one session's record, and answers the values that
               * took effect. A refusal carries the reason and changes nothing.
               */
              // ISSUE-1199: the host calls `handler(...).then(...)`; a plain
              // object throws "t(l).then is not a function" and turns the RPC
              // into an HTTP 500. Every handler in this map must be async.
              [CREMATE_RPC_METHOD_POLICY_GET]: async (input: unknown) => {
                if (inert()) {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'closing' };
                }
                const id = isRecord(input) && typeof input['sessionID'] === 'string'
                  ? input['sessionID'] : '';
                if (id === '') {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'no-session' };
                }
                try {
                  return mount.policyGet(id);
                } catch {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'error' };
                }
              },
              [CREMATE_RPC_METHOD_POLICY_SET]: async (input: unknown) => {
                if (inert()) {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'closing' };
                }
                const id = isRecord(input) && typeof input['sessionID'] === 'string'
                  ? input['sessionID'] : '';
                if (id === '') {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'no-session' };
                }
                try {
                  return mount.policySet(id, input);
                } catch {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'error' };
                }
              },
              [CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS]: async (input: unknown) => {
                if (inert()) {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'closing' };
                }
                const id = isRecord(input) && typeof input['sessionID'] === 'string'
                  ? input['sessionID'] : '';
                if (id === '') {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'no-session' };
                }
                try {
                  return mount.policySetDefaults(id, input);
                } catch {
                  return { ok: false, tiered: false, autoPrune: false, maxPercent: {}, reason: 'error' };
                }
              },
            });
            /**
             * ADR-0073: the registration's event channel carries the pass
             * lifecycle to the menu parts. A host (or a fake) that answers
             * without one still mounts: the result is guarded and the mount
             * simply publishes nothing. A shared mount's single emitter slot
             * holds a dispatcher over the live leases (ISSUE-569), so this
             * activation's channel reaches it only while its lease lives and
             * the location whose session owns the pass is the one that gets it.
             */
            const events = isRecord(registration) ? registration['events'] : undefined;
            if (isRecord(events) && typeof events['emit'] === 'function') {
              const emit = events['emit'] as OpencodeRpcEvents['emit'];
              const channel: OpencodeRpcEvents['emit'] = (name, data) =>
                Promise.resolve(emit.call(events, name, data));
              if (group !== null && lease !== null) {
                const owner = group;
                lease.rpcEmit = channel;
                mount.setRpcEmitter((name, data) => sharedRpcEmitFor(owner, name, data));
              } else {
                mount.setRpcEmitter(channel);
              }
            }
            /**
             * The RPC registry keeps the LAST registration for an id. Dispose
             * this activation's registration with its cleanup, or a disabled
             * location's inert handler would shadow a live one.
             */
            if (isRecord(registration) && typeof registration['dispose'] === 'function') {
              rpcRegistration = { dispose: registration['dispose'] as () => Promise<void> | void };
            }
            try {
              emit(Object.freeze({ kind: 'command-registration', atMs: Date.now(),
                status: 'registered', name: 'cremate-rpc' }));
            } catch { /* a journal sink must never change an outcome */ }
          } catch (error) {
            try {
              emit(Object.freeze({ kind: 'command-error', atMs: Date.now(),
                reason: 'rpc-register-failed',
                message: error instanceof Error ? error.message : String(error) }));
            } catch { /* a journal sink must never change an outcome */ }
          }
        } else {
          try {
            emit(Object.freeze({ kind: 'command-registration', atMs: Date.now(),
              status: 'absent', reason: 'no-rpc-seam', name: 'cremate-rpc' }));
          } catch { /* a journal sink must never change an outcome */ }
        }
        /**
         * ISSUE-411: subscribe and start the consumer BEFORE the idle hook
         * registers and `idleAskOnEvent` flips. A `session.idle` delivered
         * during registration is then consumed by the event path (which still
         * owns the ask) instead of being lost between the two host calls.
         */
        const types = [
          'session.idle',
          'session.deleted',
          'session.step.ended',
          // ISSUE-848: provider refusals arrive as step failures; the mount
          // reads them to withhold reasoning removal after `reasoning_content`.
          'session.step.failed',
          // ISSUE-413: the host's interrupt notice is the ask's cancellation
          // seam (the generate call itself takes no AbortSignal).
          'session.execution.interrupted',
          'session.compaction.started',
          'session.compaction.delta',
          'session.compaction.ended',
          'session.compaction.failed',
          // ISSUE-496: the undo/revert notice is a non-compaction history
          // rewrite, so the mount must see it to drop the stale turn fact.
          'session.revert.staged',
          'session.revert.committed',
        ];
        const source = context.event.subscribe({ types })[Symbol.asyncIterator]();
        iterator = source;
        loop = (async () => {
          try {
            while (!stopped) {
              const next = await source.next();
              if (next.done) break;
              if (inert()) return;
              /**
               * The event bus is server-wide, so every location's stream sees
               * every event. Exactly one lease forwards an event: the lease
               * whose location the event names, else the session owner, else
               * the primary lease.
               */
              if (group !== null && lease !== null
                && !sharedAcceptsEvent(group, lease, next.value)) continue;
              /**
               * ISSUE-411 with a shared mount: this activation's event path owns
               * the idle ask only while its awaited hook is not registered yet.
               * Another activation's hook may already have flipped the
               * mount-wide flag; the per-event override keeps this window live.
               */
              await mount.event(next.value, group !== null && lease !== null
                ? { idleAskOnEvent: !lease.idleHookRegistered } : undefined);
              if (next.value.type === 'session.deleted') {
                // Forget the owner after the eviction, so a second stream that
                // delivers the same unlocated event still routes to this lease.
                const data = isRecord(next.value.data) ? next.value.data : {};
                const deleted = typeof data['sessionID'] === 'string' ? data['sessionID'] : '';
                if (deleted.length > 0) group?.sessionLease.delete(deleted);
              }
            }
          } catch (error) {
            try {
              emit(Object.freeze({ kind: 'event-error', atMs: Date.now(),
                message: error instanceof Error ? error.message : String(error) }));
            } catch { /* a journal sink must never change an outcome */ }
          }
        })();
        /**
         * The context hook registers after every required step succeeded, so a
         * retried setup after an earlier failure registers exactly one, and an
         * already-registered hook checks `disposed` so cleanup leaves it inert.
         * ISSUE-482: it registers BEFORE the tolerated idle registration below,
         * so a request the host serves while `experimental.idle` is still
         * registering reaches a live mount and the `idleAskOnEvent` window owns
         * a real session, not a mount that never saw a request.
         */
        await context.session.hook('context', async (input: OpencodeSessionContext) => {
          if (inert()) return;
          /**
           * The activation that served this session's context hook owns its
           * idle and observation hooks and its `session.generate`; a shared
           * mount routes those facts by session id.
           */
          if (group !== null && lease !== null) {
            group.sessionLease.set(input.sessionID, lease.id);
          }
          if (merged.excludeTools !== undefined && input.tools !== undefined) {
            for (const name of merged.excludeTools) delete input.tools[name];
          }
          const requestContext = input.system === undefined
            && input.tools === undefined && input.model === undefined
            ? null
            : {
              ...(input.system === undefined ? {} : { system: input.system }),
              ...(input.tools === undefined ? {} : { tools: input.tools }),
              // ISSUE-432: the model this request is built for, so a
              // provider/model switch mid-session is observable.
              ...(input.model === undefined ? {} : { model: input.model }),
            };
          await mount.transform(input.sessionID, input.messages, requestContext);
        });
        /**
         * ADR-0074: OpenCode builds the checkpoint summary and the ask's own
         * `session.generate` request from its stored conversation, through
         * their own hooks. Without these two registrations those requests carry
         * units this product already removed — the summary can bring one back
         * in summarized form and the ask pays for its bytes. Each hook runs the
         * request-only apply: settled removals only, no table, no model call,
         * no latch/meter/ask-state movement; `result` stays unset unless the
         * running compaction is the record the mount asked for, for which it is
         * always set (ADR-0089 decision 4).
         *
         * A host that predates either hook refuses its registration. The mount
         * keeps working with the `context` hook alone: the refusal is journalled
         * by name and setup continues with the next seam.
         */
        try {
          await context.session.hook('compaction',
            async (input: OpencodeCompactionContext) => {
              if (inert()) return;
              const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
              // A shared mount's hooks are delivered to every location; only
              // the session's owner applies the removals, so one request is
              // never rewritten twice.
              if (group !== null && lease !== null
                && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
              await mount.requestOnly('compaction', input);
            });
        } catch (error) {
          try {
            emit(Object.freeze({ kind: 'request-only-error', atMs: Date.now(),
              hook: 'compaction', reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch { /* a journal sink must never change an outcome */ }
        }
        try {
          await context.session.hook('generate',
            async (input: OpencodeSessionContext) => {
              if (inert()) return;
              const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
              if (group !== null && lease !== null
                && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
              await mount.requestOnly('generate', input);
            });
        } catch (error) {
          try {
            emit(Object.freeze({ kind: 'request-only-error', atMs: Date.now(),
              hook: 'generate', reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch { /* a journal sink must never change an outcome */ }
        }
        /**
         * The awaited idle seam (ADR-0062 D2, ISSUE-373): the host awaits this
         * hook inside its single drain, so the idle-origin ask blocks queued
         * prompts the way the step ask blocks inside the context hook. A host
         * that predates the hook refuses the registration; the mount then keeps
         * the `session.idle` event-path fallback, and the refusal is journalled.
         */
        try {
          await context.session.hook('experimental.idle', async (input: OpencodeIdleHookInput) => {
            if (inert()) return;
            const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
            // The host may deliver the idle hook to every location; only the
            // session's owner runs the idle lane, so it never asks twice.
            if (group !== null && lease !== null
              && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
            await mount.idle(sessionId);
          });
          if (lease !== null) lease.idleHookRegistered = true;
          mount.idleAskOnEvent = false;
          // ISSUE-411: mark the hook as registered, so a journal can tell a
          // host that accepted it from one that never called it.
          try {
            emit(Object.freeze({ kind: 'idle-hook', atMs: Date.now(),
              registered: true, askPath: 'hook' }));
          } catch { /* a journal sink must never change an outcome */ }
        } catch (error) {
          try {
            emit(Object.freeze({ kind: 'idle-hook-error', atMs: Date.now(),
              reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch { /* a journal sink must never change an outcome */ }
        }
      } catch (error) {
        // A required seam failed: stop the consumer, release this activation
        // (closing the shared mount only when no other location holds it), then
        // let the host see the failure.
        try {
          await rpcRegistration?.dispose?.();
        } catch { /* the host may already have disposed it */ }
        rpcRegistration = null;
        detach();
        try { await stopLoop(); } finally { await closeMount().catch(() => {}); }
        throw error;
      }
      return async () => {
        try {
          await rpcRegistration?.dispose?.();
        } catch { /* the host may already have disposed it */ }
        rpcRegistration = null;
        detach();
        try { await stopLoop(); } finally { await closeMount(); }
      };
    },
  });
}

/** The default export a package `plugins` entry loads. */
export default createOpencodePlugin();
