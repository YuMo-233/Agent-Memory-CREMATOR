/**
 * The shipped dsh mount entry: a Cordis plugin that runs the racoons engine
 * inside a live dsh process.
 *
 * Contract (verified against the installed dsh tree, ISSUE-014 §"Verified mount
 * path"):
 *   - a plugin is `apply(ctx, config)` with optional `inject` / `name`;
 *   - `agent/pre-step` is a waterfall `({agent, messages, turn, step, signal},
 *     next)`, and `agent.session` is the live `Session` with public
 *     `append(type, data, {surfaceOp, sourceEventSeqs})`;
 *   - `session/event` listeners must NEVER append synchronously (append
 *     reentrancy throws), so every append happens from `agent/pre-step` or
 *     `agent/turn-stopping`, where the loop is between steps.
 *
 * Nothing here is engine or adapter logic: this file maps host events onto the
 * public seams of `@cremator/core` and `cremator-dsh`. The subpath export keeps
 * the package's default entry free of any host dependency.
 *
 * Storage (ADR-0013, ISSUE-004 chunk 2): the ledger and blobs are durable per
 * session under `crematorStorageRoot`; `':memory:'` is the test-only pair. A
 * host that already owns durable storage may inject `openLedger` instead.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  CharHeuristicTokenMeter, DEFAULT_CONFIG, DEFAULT_FLOOR_BYTES, DEFAULT_TIERED_COMPACTION,
  Meter, RacoonsEngine,
  createDefaultRules, estimateContent, floorForModel, isTwoVerdictGrammar,
  sha256Sync,
} from '@cremator/core';
import type {
  AnchorMode, Clock, ContentEstimate, EngineResult,
  FreshZoneConfig, Ledger, MessageProvenance, ProtocolConfig,
  PruneAskScope, PruneAskTurns, PrunePlanGrammar, RacoonsConfig, RecallId, RecallRecord,
  RequestPrefix, Rule,
  SessionSnapshot, Thresholds, TieredCompactionConfig, ToolResultNode, UnitId, WireRequest,
  ApplyReceipt, EventId, IntentId, PruneWindowTriggerState,
} from '@cremator/core';
import { createDshCapabilities } from './capabilities.js';
import { createDshAdapter } from './adapter.js';
import type { DshAdapter } from './adapter.js';
import { DSH_TOOL_SPECS, createDshTools } from './tools.js';
import type { DshRecallCovering, DshToolHost, DshToolRegistration, DshToolSources }
  from './tools.js';
import { recallCoveringOf } from './recall-coverage.js';
import { forgetAnswerText } from './forget-tool.js';
import type { DshForgetScheduled } from './forget-tool.js';
import { classifyDshTool } from './evidence.js';
import type { DshResultFacts, DshPathObservation } from './evidence.js';
import type {
  DshAssistantReasoningItem, DshScopeItem, DshToolCallArgumentsItem, DshToolResultItem,
  DshTranscriptItem,
} from './envelope.js';
import { isDshToolResultItem, toCoreEnvelope } from './envelope.js';
import { checkpointCardSourceOf } from './checkpoint-card.js';
import { dshRetentionOf } from './retention.js';
import type { DshRetentionVerdict } from './retention.js';
import { createDshPort } from './port.js';
import type { DshApplicationPort } from './port.js';
import { readAssistantUsage, usageRequestId } from './usage.js';
import { revertSessionFromHost } from './mount-revert.js';
import { DEFAULT_ASK_TIMEOUT_MS, MAX_ASK_DEADLINE_MS, messageOf } from './llm-ask.js';
import { JudgeRouteError, judgeRouteOf, normalizeJudgeRoute } from './route.js';
import type { JudgeRoute } from './route.js';
import { captureMainRequest, createMainWireCapture, isRawEmptyContent } from './main-wire.js';
import type { CapturedMainRequest, MainWireCapture } from './main-wire.js';
import { registerCrematedRoute } from './cremated-route.js';
import { registerCremateRoute } from './cremate-route.js';
import { registerPolicyRoute, windowSourceOf } from './policy-route.js';
import type { PolicyTriggerView } from './policy-route.js';
import { hostPointOf, t1TargetOf } from './host-point.js';
import { runRecordOnlyPrune, PRUNE_COMMAND } from './prune.js';
import type { RecordOnlyPruneOutcome } from './prune.js';
import { CREMATE_COMMAND_NAME, createCremateCommand, cremateMarkerOf } from './cremate-command.js';
import { CREMATE_T2_COMMAND_NAME } from './cremate-command.js';
import { MANUAL_T2_LABEL, manualFoldSkipText } from './cremate-command.js';
import { isOwnCompactionEvent } from './tiered-splice.js';
import type { CrematePassResult, CremateWait, DshCommand, DshCommandRegistry }
  from './cremate-command.js';
import { PRUNE_ROUND_FILE, keptUnitsOfPass, readKeptUnits,
  readPendingAppends, readPendingAppendsOrNull, readPruneHeaderFacts, readPruneRound,
  readPruneTriggerState,
  readTableAskFired, readWithheldUnitIds,
  STORED_TRIGGER_FIELDS, writePendingAppends,
  writePruneRound, withTriggerScale, writeTableAskFired } from './prune-round-store.js';
import type { DurableAppendRecord, StoredTriggerState, T1KeptUnit }
  from './prune-round-store.js';
import { MOUNT_STATE_FILE, readDurableReceipts, readInstall, readPendingForgets,
  readTypedPruneRequest, removeDurableReceipt, writeDurableReceipt, writeInstall,
  writePendingForgets, writeTypedPruneRequest } from './mount-state.js';
import type { DurableForget, DurableInstall, DurableTypedRequest } from './mount-state.js';
import { PREINSTALL_RECORD_FILE, forkClearWithholdsIdentity, markPreinstallReconciled,
  readPreinstallRecord, writePreinstallRecord } from './preinstall-record.js';
import type { DurablePreinstallRecord, ForkClearRemainder } from './preinstall-record.js';
import { PruneWindowTrigger, resolveContextWindowTokens,
  resolvePruneThresholdTokens } from '@cremator/core';
import { applyPrunePass } from './prune-apply.js';
import { EMPTY_MODEL_SETTINGS, EMPTY_SESSION_DEFAULTS, MODEL_SETTINGS_CONFIG_KEY,
  SESSION_DEFAULTS_CONFIG_KEY, SessionPolicyStore, SessionPolicyUnavailable,
  boundarySettingsOf, isEmptySessionPolicy, modelEntryOf, readModelSettings,
  readSessionDefaults, repairSessionDefaults, repairSessionPolicyForWindow, settingsLayerOf
  } from './session-policy.js';
import { racoonsConfigSchema } from './config-schema.js';
import type { ModelSettings, PolicyReset, SessionDefaults, SessionPolicy, StoredSessionDefaults }
  from './session-policy.js';
import {
  STORAGE_OPEN_ATTEMPTS, defaultStorageRoot, normalizeMountRoot, openLedger,
  resolveSessionStorage, resolveStorage,
} from './storage.js';
import type { RacoonsStorageOptions, ResolvedRacoonsStorage } from './storage.js';
import { RacoonsStorageError, RacoonsStorageRetryError } from './storage.js';
import { createSessionJournalSink } from './journal-file.js';
import { createRefusingLedger } from './refusing-ledger.js';
import { commitRebuild, journalRepairOutcome, repairRebuild } from './rebuild-commit.js';
import type { RebuildAppendIntent, RebuildCommitInput, RebuildCommitResult,
  RebuildHostSession, RebuildLandedRow, RebuildLedgerHooks, RebuildRepairResult }
  from './rebuild-commit.js';
import { backfillRebuildEngineRows, rebuildLedgerHooks, rebuildRepairLedger } from './rebuild-state.js';
import { clearRebuildHandoff, readRebuildHandoff, readRebuildRows, writeRebuildHandoff }
  from './mount-state.js';
import type { RebuildHandoffFact, RebuildPlannedRowRecord, RebuildRowRead } from './mount-state.js';
import { isFinalPrecheckRefusal, loadHostRebuildReaders } from './rebuild-precheck.js';
import type { RebuildHeaderEvent, HostRebuildReaders } from './rebuild-precheck.js';
import { resolvedOriginSeq } from './rebuild-plan.js';
import type { PlannedCopy, RebuildNode, RebuildPendingVerdict } from './rebuild-plan.js';
import { COPY_ROW_OFFSET } from './rebuild-events.js';
import type { RebuildMessage, RebuildOrigin, RebuildRemovedUnit } from './rebuild-events.js';
import {
  type MountRecordFile, joinMountRecords, readMountRecords, releaseMountRecord,
} from './mount-records.js';
import { lowerRetainedPrefixArm, retainedPrefixArmApplies, runHijackPoint,
  runQueuedTierThree, runTieredBoundary } from './tiered-compaction.js';
import type { ForcedT1Outcome, HijackPoint, TieredBoundaryOutcome } from './tiered-compaction.js';

import {
  forceBaselineForFirstHostReading, headerMaxTokensOf, hostPointFor,
  hostReservedCompletionTokensKnownOf, hostReservedCompletionTokensOf,
  latchWaitForHostReading, noteHostPoint, noteLatchObservation, triggerStateOf, triggerViewOf,
} from './mount-latch.js';
import { createTypedRequests, owedTypedClears } from './mount-typed-requests.js';
import { createWindowResolution } from './mount-window.js';
import { registerMountToolSurface } from './mount-tool-surface.js';

export { resolveStorage } from './storage.js';
export {
  RacoonsStorageError, RacoonsStorageRetryError, STORAGE_OPEN_ATTEMPTS,
  defaultStorageRoot, resolveSessionStorage,
} from './storage.js';
export type {
  RacoonsStorageErrorCode, RacoonsStorageOptions, ResolvedRacoonsStorage,
} from './storage.js';

/** Stable Cordis plugin name. */
export const CREMATOR_PLUGIN_NAME = 'cremator';

/**
 * The title both ask status cards ride (ISSUE-372; ADR-0062 D1). The host's
 * generic command card renders a `command/run` event's `name` as its title,
 * so a custom title needs no host change — only the lifecycle pair below.
 */
const ASK_CARD_NAME = 'Cremating memory trash';

/**
 * Services the plugin needs before dsh applies it.
 *
 * `llm` is the host's own model seam — the one the shipped compaction plugin
 * declares (`dsh-compaction-basic`: `static inject = ["llm", "tokenMeter",
 * "sessions"]`). One ask moment reads it (ADR-0028): the bulk table ask.
 * Declaring it here makes that dependency a host fact rather than a later
 * guess. `commands` is the host's slash-command
 * registry, used to register `/cremate` (ADR-0068).
 */
export const CREMATOR_PLUGIN_INJECT: readonly string[] = Object.freeze(['llm', 'sessions', 'commands']);

/**
 * Refused work after `close()` started (ISSUE-416). Once the mount is unloading,
 * a boundary that reaches `sessionFor` must neither reopen a released session
 * nor open a ledger nothing will close. Named so a host or a test can tell this
 * apart from a storage failure and can silence it without hiding a real one.
 */
export class RacoonsClosingError extends Error {
  constructor(sessionId: string) {
    super(`cremator: mount is closing; refusing new work for session ${sessionId}`);
    this.name = 'RacoonsClosingError';
  }
}

/** The enforcement values this mount accepts. Absent means `apply` (ADR-0008). */
export type RacoonsEnforcement = NonNullable<ProtocolConfig['enforcement']>;

/**
 * The nested config object the guides document (ISSUE-629).
 *
 * `README.md` and `docs/guides/ref-using-cremator.md` state the opt-out as
 * `config.protocol.enforcement: "record-only"`. The resolver used to read the
 * flat key alone, so the documented spelling resolved to `apply` — more
 * removal than the operator asked for, with no warning. Only `enforcement` is
 * read here, and it is the same value type as the flat key: one vocabulary,
 * one validator (`resolvePluginConfig`).
 */
export interface RacoonsProtocolConfig {
  readonly enforcement?: RacoonsEnforcement;
}

/**
 * The host-facing flat config a `--patch` row can set. Every value is a
 * threshold or a protocol knob, never engine state.
 */
export interface RacoonsPluginConfig {
  /**
   * Accepted and ignored. ADR-0014 (2026-10-23) scrapped the entry-time cap:
   * these two keys stay in the host-facing type so an old config file never
   * crashes a mount, and no value of theirs is read or wired anywhere.
   */
  readonly capBytes?: number;
  /** Accepted and ignored; see `capBytes` (ADR-0014, 2026-10-23). */
  readonly capHeadBytes?: number | null;
  readonly episodeNoNewPathSteps?: number | null;
  readonly sealMaxLatencyTurns?: 0 | 1;
  readonly barBytes?: number;
  /**
   * The size floor in bytes (ADR-0020 Decision 3; ISSUE-058 item 2). A tool
   * result under it lands whole and is never asked about. Absent means the
   * per-model table decides (`floorForModel`; authority:
   * `docs/research/floor-calibration-2026-10-26.md` §6), which is why this is
   * not a defaulted clone of `barBytes`: the table needs the model id, and only
   * the adapter sees it. It is never the bulk-pass bar.
   */
  readonly floorBytes?: number;
  /**
   * The superseded-by-reread dedupe class (ADR-0037 decision 6;
   * ISSUE-145). Absent or `false` — the shipped state — plans exactly the prune
   * the mount planned before the pass existed. `true` lets the pass remove an
   * earlier read of a path when a later read covered the whole file and no write
   * to that path sits between the two reads; the removal rides the pass's one
   * checkpoint-revert. It maps onto core's
   * `protocol.dedupe.classes.supersededByReread`.
   */
  readonly dedupeSupersededByReread?: boolean;
  /**
   * The call-echo dedupe class (ADR-0037 decision 2, class 1; ISSUE-151).
   * Absent or `false` — the shipped state — plans nothing. `true` lets the pass
   * remove a tool result whose payload is an EXACT restatement of the argument
   * payload its own call declared and adds no state of its own; a result that
   * carries unique previous state is refused, never edited, and the whole
   * result is the only removal shape. It maps onto core's
   * `protocol.dedupe.classes.callEcho`.
   */
  readonly dedupeCallEcho?: boolean;
  /**
   * The bulk prune ask's answer grammar (ISSUE-221; the live run's
   * configuration). Absent is `nokeepall`, the shipped default (ADR-0056).
   * `3option`, the original contract byte for byte, stays selectable by name.
   * `nokeepall` offers only `forgetall` and `keeplines`: each row carries its
   * `[L line(s)]` count, a whole unit is kept as a full-range `keeplines` with
   * summary `None`, and a literal `keepall` is refused `action-not-in-grammar`
   * and keeps. The 3option bytes are unchanged.
   */
  readonly pruneAskGrammar?: PrunePlanGrammar;
  /**
   * The bulk table's unit scope (ADR-0079; ADR-0085; ADR-0088; ADR-0095).
   * Absent is `results` in single-tier mode, the shipped ask: tool results
   * only, byte for byte today's rows. With tiered compaction on, absent
   * resolves to `expanded`, the two-kind scope the ladder's T1 pass reads.
   * `expanded` names the two declared scope kinds — tool-call arguments and
   * resendable assistant reasoning — as tableable, withheld units: a
   * `forgetall` verdict on either is applied (rebuilt, receipted, recallable),
   * and every other verdict is recorded and never applied.
   */
  readonly pruneAskScope?: PruneAskScope;
  /**
   * How the bulk ask lays its rows out across sends (ADR-0081). `single` is the
   * shipped one-table-one-turn ask, byte for byte. `per-kind` keeps ONE fork and
   * sends three turns — tool results, reasoning, arguments — each the shipped
   * `jsonl-20-nokeepall` message over that turn's rows, global indices, the end
   * anchor on the last turn, and one correction after the final answer. Absent
   * is the product default `single` (owner ruling, 2026-11-30: "one turn be
   * default"), whatever the bulk grammar. A
   * declared `per-kind` requires `pruneAskScope: "expanded"` and a two-verdict
   * grammar; either defect is refused by name.
   */
  readonly pruneAskTurns?: PruneAskTurns;
  readonly minCutFreedBytes?: number;
  /**
   * Accepted and ignored (ADR-0028): the anchor arm belonged to the removed
   * judge pass, so no config value selects it. The key stays in the
   * host-facing type so an old config row still mounts.
   */
  readonly anchors?: AnchorMode;
  /**
   * Enforcement mode. Absent means `apply`: ADR-0008's owner ruling, the same
   * default `DEFAULT_CONFIG` carries; `record-only` is the explicit opt-out.
   * What a mount can actually apply stays structural — a session with no
   * revert seam records the answers with `unsupported-capability` and plans
   * nothing, so a config value is never a capability claim.
   */
  readonly enforcement?: RacoonsEnforcement;
  /**
   * The documented nested spelling of `enforcement` (ISSUE-629). The flat key
   * above is the shipped spelling and wins when both are present; the mount
   * names a disagreement between the two once at startup
   * (`warnConfigSpellings`). Nothing else in this object is read.
   */
  readonly protocol?: RacoonsProtocolConfig;
  /** The `source.kind` an appended negative fact carries. */
  readonly recordName?: string;
  /** The ask stream's deadline in ms; `0` disables it. Default 300 s. */
  readonly judgeTimeoutMs?: number;
  /**
   * The durable storage root (ADR-0013). Session N's ledger lands at
   * `<crematorStorageRoot>/sessions/N/ledger.sqlite` with its blobs beside it.
   * Must be absolute. Absent means `defaultStorageRoot()`:
   * `<DSH_HOME>/storages/cremator`, `DSH_HOME` defaulting to `~/.dsh`.
   */
  readonly crematorStorageRoot?: string;
  /**
   * The context window in tokens, when the host knows it. It is the fallback
   * denominator the auto prune is measured against when no explicit
   * `pruneThresholdTokens` is configured: the pass fires when the session's
   * estimated request tokens reach half of it (owner ruling 2026-10-24,
   * ADR-0009 §Amendment). That window-only path is deprecated by ADR-0050
   * decision 2 and stays only for old launch rows. The estimate is the WHOLE
   * request — the fixed system+tools prefix of main's captured request plus the
   * live transcript (ADR-0009 §Amendment 2026-10-24). Absent means no
   * window-derived bar; with no explicit threshold either, the feature is OFF
   * and the mount stays record-only, which is the rollout's first stage
   * (ADR-0008).
   *
   * Provisional default per owner ruling 2026-10-24: `null`. The owner decides
   * the shipped value; the trigger rule itself is ruled, only the number is not.
   */
  readonly contextWindowTokens?: number | null;
  /**
   * The absolute token bar for the table pass (ADR-0050 decision 1–2). An
   * explicit value wins over `contextWindowTokens`: the pass fires when the
   * session's reading reaches this number, whatever the host window is. The
   * single-tier product's test value is 60,000; tiered mode ships 100,000
   * (`DEFAULT_TIERED_COMPACTION.pruneThresholdTokens`) when this is absent. In
   * single-tier mode an absent bar falls back to half the window, the deprecated
   * compatibility path; with no window either, the feature is off. A bar with no
   * window source is a sizing condition, not a config error (ADR-0078): the
   * mount loads, journals `window-unresolved`, and keeps the automatic pass off
   * until a window resolves; the apply leg refuses itself by name and keeps
   * every unit.
   */
  readonly pruneThresholdTokens?: number;
  /**
   * ADR-0130: the tier-1 bar a pass measures growth against while the host
   * window is unknown, in tokens. Absent is 100,000 — the owner's number for a
   * pass with no window: "by default t1 at 100k". A known window, or an explicit
   * bar, is unchanged; this stands in only where the window is unknown.
   */
  readonly windowlessT1BarTokens?: number;
  /**
   * ADR-0130: the post-pass reading at or over which the fold is armed while the
   * host window is unknown, in tokens. Absent is 160,000 — "and escalate at
   * 160k". It stands in for the tier-2 post-pass ratio's line, which needs a
   * window nobody reported.
   */
  readonly windowlessEscalationTokens?: number;
  /**
   * The native-compaction backstop (ISSUE-022 DoD; wired per CRITIC-022 P1-1,
   * 2026-10-24). When on, a host `compaction/end` re-arms the prune latch
   * exactly as a completed pass does: the host rewrote the surface, so the old
   * growth baseline no longer describes the session and the next crossing is
   * pruned instead of waiting out a delta the compaction invalidated. When off,
   * native compaction is observed and ignored. The shipped default is ON (owner
   * ruling 2026-10-24): the host's own compaction stays armed as a backstop, and
   * racoons fires earlier than the host's own trigger would. `false` is the
   * explicit opt-out.
   */
  readonly nativeCompactionBackstop?: boolean;
  /**
   * Tiered compaction ladder (T1 prune -> T2 fold -> T3 checkpoint summary;
   * ADR-0095). Absent or `true` enables `DEFAULT_TIERED_COMPACTION` (the
   * default product shape); `false` or `{ enabled: false }` opts out to
   * single-tier behavior; a partial object overrides fields of
   * `DEFAULT_TIERED_COMPACTION`.
   */
  readonly tieredCompaction?: Partial<TieredCompactionConfig> | boolean;
}

/** `RacoonsPluginConfig` after defaults and validation. */
export interface ResolvedRacoonsConfig {
  readonly episodeNoNewPathSteps: number | null;
  readonly sealMaxLatencyTurns: 0 | 1;
  readonly barBytes: number;
  readonly minCutFreedBytes: number;
  readonly enforcement: RacoonsEnforcement;
  readonly recordName: string;
  /** Accepted and ignored (ADR-0028); see `RacoonsPluginConfig['anchors']`. */
  readonly anchors: AnchorMode;
  readonly judgeTimeoutMs: number;
  readonly crematorStorageRoot: string;
  /**
   * The half-window trigger's denominator; null means no window-derived bar
   * (ADR-0009 §Amendment; provisional default per owner ruling 2026-10-24). It
   * is only the deprecated fallback once `pruneThresholdTokens` is set.
   */
  readonly contextWindowTokens: number | null;
  /**
   * The absolute prune bar (ADR-0050 decision 2); null falls back to half the
   * window. Resolved through the trigger's own validator, so the config and the
   * latch cannot disagree about what a bar is.
   */
  readonly pruneThresholdTokens: number | null;
  /**
   * ADR-0130: the tier-1 bar a pass measures growth against while the host
   * window is unknown, in tokens. Configured by `windowlessT1BarTokens`; the
   * shipped default is 100,000.
   */
  readonly windowlessT1BarTokens: number;
  /**
   * ADR-0130: the post-pass reading at or over which the fold is armed while the
   * host window is unknown, in tokens. Configured by
   * `windowlessEscalationTokens`; the shipped default is 160,000.
   */
  readonly windowlessEscalationTokens: number;
  /**
   * True when a host compaction re-arms the prune latch (ISSUE-022 DoD;
   * CRITIC-022 P1-1). Shipped `true` per owner ruling 2026-10-24: the host's
   * backstop stays armed and racoons fires earlier than the host's own trigger.
   */
  readonly nativeCompactionBackstop: boolean;
  /**
   * The flat floor knob, before the per-session resolution; null means "let the
   * per-model table decide" (ADR-0020 Decision 3). The model id lives on the
   * host route, so `resolvePluginConfig` cannot finish this value — the mount
   * does, once it can see the route (`RacoonsSessionEntry.floorBytes`).
   */
  readonly floorBytes: number | null;
  /**
   * The superseded-by-reread dedupe switch (ADR-0037; ISSUE-145), resolved to
   * the one boolean the pass reads. Absent is `false`, the shipped state: the
   * mount plans the prune it always planned. The mount reads it here and, through
   * `engineConfig`, offers the same value as core's
   * `protocol.dedupe.classes.supersededByReread`.
   */
  readonly dedupeSupersededByReread: boolean;
  /**
   * The call-echo dedupe switch (ADR-0037 decision 2, class 1; ISSUE-151),
   * resolved to the one boolean the pass reads. Absent is `false`, the shipped
   * state. The mount reads it here and, through `engineConfig`, offers the
   * same value as core's `protocol.dedupe.classes.callEcho`.
   */
  readonly dedupeCallEcho: boolean;
  /**
   * The bulk prune ask's answer grammar (ISSUE-221; ADR-0056). Resolved to
   * `nokeepall` when absent, the shipped default; `3option`, the original
   * contract byte for byte, stays selectable by name.
   */
  readonly pruneAskGrammar: PrunePlanGrammar;
  /**
   * The table's unit scope (ADR-0079; ADR-0085; ADR-0088; ADR-0095), resolved
   * to `results` when absent in single-tier mode — the shipped ask over tool
   * results only — and to `expanded` when tiered compaction is on. `expanded`
   * tables the scope kinds as withheld units: a `forgetall` verdict on any of
   * them is applied (rebuilt, receipted, recallable), and every other verdict
   * is recorded and never applied.
   */
  readonly pruneAskScope: PruneAskScope;
  /**
   * The bulk ask's resolved turn layout (ADR-0081). Absent resolves to the
   * product default `single` (owner ruling, 2026-11-30) — one turn per pass —
   * unless a config row names `per-kind`.
   */
  readonly pruneAskTurns: PruneAskTurns;
  /**
   * Resolved tiered compaction config (ADR-0095), or `null` when tiered
   * compaction is disabled (the default).
   */
  readonly tieredCompaction: TieredCompactionConfig | null;
}

/**
 * The journal vocabulary is a closed list in `./journal-kinds.ts` (CRITIC-022
 * P3 #14), re-exported here because this module is where a host-looking reader
 * finds it. A typo in a `journal('...')` call is a compile error.
 */
export { CREMATOR_JOURNAL_KINDS } from './journal-kinds.js';
export type { RacoonsJournalKind } from './journal-kinds.js';
import type { MountJournal, RacoonsJournalKind } from './journal-kinds.js';

/** One journal record. The host selects where it goes; this file never writes. */
export interface RacoonsJournalRecord {
  readonly kind: RacoonsJournalKind;
  readonly atMs: number;
  readonly [field: string]: unknown;
}

export type RacoonsJournalSink = (record: RacoonsJournalRecord) => void;

/** A host-owned ledger, so a caller can inspect or reopen it. */
export type RacoonsLedgerFactory = (sessionId: string) => Promise<Ledger>;

export interface RacoonsPluginOptions {
  /** Defaults a patch row may override. */
  readonly config?: RacoonsPluginConfig;
  /**
   * The storage target. Absent means the durable per-session plan under
   * `config.crematorStorageRoot` (ADR-0013); `{ databasePath: ':memory:' }` is
   * the test-only in-memory pair. Only a storage ROOT (or `':memory:'`) is
   * accepted: an explicit durable `{databasePath, blobRoot}` pair is refused
   * with `explicit-storage-paths`, because one shared file would contradict
   * ADR-0013's per-session rule (ISSUE-004 critic fix P2#3).
   */
  readonly storage?: RacoonsStorageOptions;
  /** A host that owns durable storage supplies the ledger, and wins. */
  readonly openLedger?: RacoonsLedgerFactory;
  readonly journal?: RacoonsJournalSink;
  /** The additive host tool registry, when the caller already resolved it. */
  readonly tools?: DshToolHost;
  readonly nowMs?: () => number;
  /**
   * A fixed host route, when the caller knows the provider/model pair. Absent,
   * the mount reads the live session's own request header and refuses with
   * `not-configured` when neither names a route. The bulk prune's ask reads it
   * (ADR-0028).
   */
  readonly judgeRoute?: JudgeRoute;
  /**
   * The host's message estimate for the price rows a revert or content fix
   * writes (ISSUE-1425), when the entry cannot load the installed tree's meter
   * (a test process). The loaded host meter wins whenever it resolves; this is
   * never a substitute in production.
   */
  readonly estimateMessage?: (message: unknown) => number;
  /**
   * The base the host's own rebuild readers and meter resolve from
   * (`createRequire`, then the `@deepseek-ai` names; ISSUE-685's load rule).
   * Absent means the running entry (`process.argv[1]`), which is inside the
   * dsh tree in production; a test passes the installed tree's own path.
   */
  readonly rebuildHostBase?: string;
  /**
   * The in-memory hand-off of pending verdicts: the pass
   * fills it after a tabled pass (ISSUE-693) and the `agent/request` listener
   * drains it. Absent, the listener finds no verdicts and writes nothing —
   * the fail-open state ADR-0086 names.
   */
  readonly rebuildHandoffs?: Map<string, RebuildHandoff>;
}

/**
 * One session's pending rebuild batch: the pass's withheld
 * `forgetall` verdicts on the scope kinds, plus the judged facts each removed
 * unit's archive row and receipt read. A verdict here stays pending until an
 * `applied` outcome names it (or a repaired block completes it); the listener
 * clears the entry when nothing of it can ever land again.
 */
export interface RebuildHandoff {
  readonly verdicts: readonly RebuildPendingVerdict[];
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
}

/**
 * The batch as the durable fact stores it (ISSUE-771; ADR-0086 amendment): the
 * same verdicts, and each removed unit's exact bytes in base64 plus the slot
 * facts a block reads, so a later mount rehydrates the batch the pass built.
 */
function handoffFactOf(sessionId: string, handoff: RebuildHandoff): RebuildHandoffFact {
  return {
    sessionId,
    verdicts: handoff.verdicts.map(verdict => ({
      unitId: verdict.unitId, kind: verdict.kind, action: verdict.action,
      keepWhole: verdict.keepWhole === true,
      ...(verdict.sourceKind === undefined ? {} : { sourceKind: verdict.sourceKind }),
      nodeSeq: verdict.nodeSeq, digest: verdict.digest })),
    removedUnits: [...handoff.removedUnits.values()].map(unit => ({
      ...(unit.kind === 'tool-call-arguments'
        ? { kind: 'tool-call-arguments' as const, unitId: unit.unitId, nodeId: unit.nodeId,
          bytesBase64: Buffer.from(unit.bytes).toString('base64'), callId: unit.callId,
          callOrdinal: unit.callOrdinal, toolName: unit.toolName }
        : unit.kind === 'assistant-reasoning'
          ? { kind: 'assistant-reasoning' as const, unitId: unit.unitId, nodeId: unit.nodeId,
            bytesBase64: Buffer.from(unit.bytes).toString('base64'),
            blockOrdinals: unit.blockOrdinals, turnOrdinal: unit.turnOrdinal,
            stepOrdinal: unit.stepOrdinal }
          : { kind: 'checkpoint-card' as const, unitId: unit.unitId, nodeId: unit.nodeId,
            bytesBase64: Buffer.from(unit.bytes).toString('base64'),
            sourceKind: unit.sourceKind, seq: unit.seq }),
    })),
  };
}

/** The batch a mount seeds from the durable fact: the map entry, bytes restored. */
function handoffOfFact(fact: RebuildHandoffFact): RebuildHandoff {
  const removedUnits = new Map<string, RebuildRemovedUnit>();
  for (const unit of fact.removedUnits) {
    const bytes = new Uint8Array(Buffer.from(unit.bytesBase64, 'base64'));
    removedUnits.set(unit.unitId, unit.kind === 'tool-call-arguments'
      ? { kind: 'tool-call-arguments', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
        callId: unit.callId, callOrdinal: unit.callOrdinal, toolName: unit.toolName }
      : unit.kind === 'assistant-reasoning'
        ? { kind: 'assistant-reasoning', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
          blockOrdinals: unit.blockOrdinals, turnOrdinal: unit.turnOrdinal,
          stepOrdinal: unit.stepOrdinal }
        : { kind: 'checkpoint-card', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
          sourceKind: unit.sourceKind, seq: unit.seq });
  }
  return {
    verdicts: fact.verdicts.map(verdict => ({
      unitId: verdict.unitId, kind: verdict.kind as RebuildPendingVerdict['kind'],
      action: verdict.action as RebuildPendingVerdict['action'],
      ...(verdict.keepWhole ? { keepWhole: true } : {}),
      ...(verdict.sourceKind === undefined ? {} : { sourceKind: verdict.sourceKind }),
      nodeSeq: verdict.nodeSeq, digest: verdict.digest })),
    removedUnits,
  };
}

/** The structural slice of a dsh session this mount reads. */
export interface DshMountSession {
  readonly id: string;
  readonly seq?: number;
  readonly surface?: { readonly nodes?: readonly number[];
    readonly replaceGeneration?: number;
    readonly contentGeneration?: number };
  // ISSUE-963: dsh 0.2.3-alpha.3 marks `eventAt` deprecated, but it still works
  // and names no replacement; this member is the adapter's session read.
  eventAt?(seq: number): DshMountEvent | undefined;
  /** The stored log's fork-inherited prefix length (`Session.inheritedEventCount`). */
  readonly inheritedEventCount?: number;
  append(type: string, data: unknown, options?: Record<string, unknown>): DshMountEvent;
  /**
   * The host's last request header: `config` (provider/model and the call
   * scalars) plus the assembled tool schemas of the last request built under it
   * (`dsh-session`'s `EpochHeader`, `lib/types/types.d.ts`, read back through
   * `Session.requestHeader()`, `lib/types/index.d.ts`). The mount routes an ask
   * onto this header's model and, when no main request has been observed yet,
   * takes the seed's tool list from it (ISSUE-606). Absent on a fake or an old
   * host: the mount then refuses the ask rather than inventing a route.
   */
  requestHeader?(): {
    readonly provider?: string;
    readonly model?: string;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly tools?: readonly unknown[];
  } | undefined;
  /** The host's tool-history projection seam, used by T3 prefix forks. */
  toolHistory?(): unknown;
  /**
   * The host's own creation metadata. `cwd` is the session's workspace root,
   * which dsh validates absolute; it is the boundary the recall source lane may
   * read inside (ISSUE-053; PRD §6.7). Absent means this mount can name no root
   * and supplies no reader, so a ledger miss stays `not-found`.
   */
  header?: { readonly cwd?: string };
  /**
   * The host's own message projection of one event, the meter's input
   * (`dsh-session`'s `deriveEventMessage`). The stored rebuild's price row
   * reads it over the shadowed nodes; absent means no price can be read.
   */
  deriveEventMessage?(event: DshMountEvent): unknown;
}

export interface DshMountEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

/**
 * The structural slice of the host's `toolResultPruner` service (ADR-0099
 * R-C). The host's pressure compaction calls the same `pruneSession` before
 * it summarizes; the mount calls it at the hijack point to predict the host's
 * own step. No model call, no host module imported.
 */
export interface DshToolResultPruner {
  pruneSession(session: DshMountSession): unknown;
}

/** A request's fixed prefix: the system slot and the tool list it carries. */
interface SeedPrefix {
  readonly system: string;
  readonly tools: readonly unknown[];
}

/** The structural slice of the Cordis context this mount uses. */
export interface DshMountContext {
  // `never[]` keeps every listener shape assignable without importing cordis.
  on(event: string, listener: (...args: never[]) => unknown,
    options?: { readonly prepend?: boolean }): unknown;
  effect?(register: () => (() => unknown) | void, label?: string): unknown;
  logger?: { warn?(message: string): void };
  sessions?: {
    list?(): readonly DshMountSession[];
    /**
     * The host's durability checkpoint (`dsh-session`'s `sessions.flush`).
     * The stored rebuild flushes before its finish row; absent means the host
     * checkpoint policy carries the rows alone.
     */
    flush?(session: DshMountSession): Promise<unknown>;
  };
  /**
   * The host's model seam, declared through `CREMATOR_PLUGIN_INJECT`'s `llm`.
   * The structural slice below is what the shipped compaction plugin drives
   * (`ctx.llm.stream(options)` → an async iterable of chunks); ISSUE-024
   * chunk 2 is the first caller. Typed here, never imported: this package
   * carries no dsh dependency.
   */
  llm?: DshLlmService;
  /**
   * The host's slash-command registry, declared through
   * `CREMATOR_PLUGIN_INJECT`'s `commands` (ADR-0068). Absent on a stub host:
   * the plugin mounts without registering `/cremate`, and the typed message
   * still works.
   */
  commands?: DshCommandRegistry;
  /**
   * The host's live-agent registry (`dsh-agent`'s `ctx.agents`), read by the
   * cremate route to find the agent a session id names (ADR-0132). Optional:
   * a stub host has none and the route then scans the agents this apply has
   * seen at a pre-step.
   */
  agents?: {
    /** The live agent with this agent/session id, or undefined. */
    get?(id: string): unknown;
  };
  tools?: DshToolHost;
  get?(name: string): unknown;
  /**
   * The Loader entry of the running row. ISSUE-1201 needs it, together with the
   * `configEditor` service, to write the all-sessions defaults into the row the
   * operator already edits (ADR-0114). Absent on a stub host.
   */
  fiber?: { readonly entry?: unknown };
  /**
   * Cordis's dependency-scoped inject. Used for optional tools registration and
   * the optional webServer routes; neither service delays the mount itself.
   */
  inject?(deps: readonly string[], callback: (ctx: DshMountContext) => unknown): unknown;
}

/** The one model call an ask needs: stream a request, read its text deltas. */
export interface DshLlmService {
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
  /**
   * The host's exact-route metadata (ADR-0071). Native compaction reads the
   * same seam for capacity. Optional: a stub host or an older dsh may not
   * expose it, and the mount then keeps the configured window or leaves the
   * automatic latch off rather than guessing.
   */
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<DshLlmModelInfo>;
  /**
   * The host's model catalog, read-only (ISSUE-1375, ADR-0140 decision 8). Both
   * are optional so a stub host still mounts; a host without them shows no model
   * list and the record is edited in the file.
   */
  listProviders?(): readonly DshLlmProviderInfo[];
  listModels?(provider: string): Promise<readonly DshLlmModelEntry[]>;
}

/** One provider the host names; extra fields are ignored. */
export interface DshLlmProviderInfo {
  readonly id: string;
  readonly name?: string;
}

/** One model the host names; extra fields are ignored. */
export interface DshLlmModelEntry {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
}

/** The host model-info answer this mount reads; extra fields are ignored. */
export interface DshLlmModelInfo {
  readonly context?: { readonly contextWindow?: number };
  readonly defaultMaxTokens?: number;
}

/**
 * ADR-0099: what the mount's own reading can offer when the host's meter or
 * compaction settings cannot be reached at a pre-step. Null means no reading or
 * no window is available either, so the hijack moment cannot be detected.
 */
export interface HostCompactionFallback {
  readonly reading: number | null;
  readonly windowTokens: number | null;
}

/**
 * ADR-0099: the host's own compaction point as the prepended pre-step predicts
 * it. `found: false` names why the prediction could not be made; the host
 * compacts on its own and the mount journals the reason.
 */
export type HostCompactionPoint =
  | {
      readonly found: true;
      readonly reading: number;
      readonly thresholdTokens: number;
      readonly windowTokens: number;
      readonly source: 'host' | 'fallback';
      /** Why the mount's own reading stood in for the host's; fallback only. */
      readonly reason?: string;
    }
  | { readonly found: false; readonly reason: string };

/** The request fields the host's `GenerateOptions` requires; extras pass through. */
export interface DshLlmStreamOptions {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly Readonly<Record<string, unknown>>[];
  readonly maxTokens?: number;
  /**
   * The reasoning level the same route's main requests are dispatched with, when
   * the ask rides a claimed prefix (ISSUE-1281). A level the adapter cannot
   * resolve leaves the route on its own default, as it is today.
   */
  readonly reasoningEffort?: unknown;
  readonly signal?: AbortSignal;
  /** The host session an ask belongs to, when the caller knows it (ISSUE-891). */
  readonly sessionId?: string;
  readonly [field: string]: unknown;
}

/**
 * The chunk shapes an ask reads. Only `text-delta` carries answer text; the
 * rest are the host's own framing, kept so a caller can see why a stream ended.
 */
export type DshLlmChunk =
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'finish'; readonly reason: string; readonly [field: string]: unknown }
  | { readonly type: string; readonly [field: string]: unknown };

/** The call facts a `tool/call` carries; a `tool/result` does not repeat them. */
interface CallFacts {
  readonly name?: unknown;
  readonly arguments?: unknown;
  /**
   * The pair the call event itself stated (ADR-0079). An arguments node keeps
   * the call's own ordinals, so it sits where the call sits even when the
   * declaring assistant message is stamped differently. Absent on a caller
   * that only captured name and arguments.
   */
  readonly turn?: number;
  readonly step?: number;
}

/** The application request the port hands back for publication. */
export interface RacoonsApplicationRequest {
  readonly intent: { readonly intentId: string };
  readonly application: {
    readonly eventId: string;
    readonly mode: string;
    readonly replacements: readonly {
      readonly source: { readonly nodeId: string; readonly byteLength: number };
      readonly bytes: Uint8Array;
      readonly generatedRanges: readonly unknown[];
      readonly retainedCopies: readonly unknown[];
      readonly evidenceRecallId: string | null;
    }[];
    readonly appendRecords: readonly {
      readonly recordId: string; readonly bytes: Uint8Array;
    }[];
    readonly archives: readonly {
      readonly ruleId: string;
      readonly removalId: string;
      readonly operationKind: string;
      readonly title: string;
      readonly recall: {
        readonly id: string;
        readonly parts: readonly {
          readonly source: {
            readonly sha256?: string;
            readonly nodeId?: string;
            readonly byteLength?: number;
          };
          readonly removedRanges: readonly {
            readonly range: { readonly startByte: number; readonly endByteExclusive: number };
          }[];
        }[];
      };
    }[];
    readonly sealedEpisodeIds: readonly string[];
    readonly applicationSha256: string;
  };
}

export interface RacoonsSessionEntry {
  readonly sessionId: string;
  readonly engine: RacoonsEngine;
  readonly adapter: DshAdapter;
  readonly port: DshApplicationPort;
  readonly ledger: Ledger;
  readonly ownedLedger: boolean;
  readonly publications: unknown[];
  /**
   * The live host session this entry opened with. It is informational for
   * callers; the revert seam was derived from the same object, so a mount that
   * opened without a host never claims the capability (ISSUE-010).
   */
  host: DshMountSession | null;
  /**
   * How many prune passes this session has run (ISSUE-022 chunks 5–6). It is
   * the pass's round ordinal, so two passes never share a stamp, and it lives
   * on the entry rather than the engine: a pass mints no engine event of its
   * own. Chunk 6 persists it beside the session's ledger: a remount reads it
   * back, so a resumed dsh process continues the count instead of starting at
   * round 1 again (`./prune-round-store.ts`).
   */
  pruneRounds: number;
  /**
   * The prune crossing latch (ISSUE-022 chunk 6; ADR-0050 decision 2). One
   * instance per session: usage that crosses the configured bar schedules one
   * pass, and the latch re-arms when a pass ends or a compaction lands. The bar
   * is the explicit `pruneThresholdTokens` when set; the half-window fallback
   * is the deprecated compatibility path. Disabled (never fires) when neither
   * an explicit bar nor a window is configured.
   */
  readonly pruneTrigger: PruneWindowTrigger;
  /**
   * The context window in force for this session (ADR-0071). Starts at the
   * configured value; with none it is null until a boundary resolves the
   * routed model's capacity from the host's model-info seam. The apply leg
   * reads THIS, not the mount option, so a pass cannot plan against a number
   * different from the one that armed it.
   */
  windowTokens: number | null;
  /**
   * ADR-0130: the session's `prune-window-fallback` line is written. The fallback
   * numbers are named once per session, not once per boundary.
   */
  windowFallbackJournaled?: boolean;
  /** The provider/model `windowTokens` was resolved from; null when unresolved or configured. */
  windowProvider: string | null;
  windowModel: string | null;
  /** Route keys whose window lookup already wrote its one unresolved line (ADR-0071). */
  readonly windowUnresolved: Set<string>;
  /** Route keys whose bounded lookup timed out and wrote its one row (ISSUE-1377). */
  /**
   * ISSUE-1377: the provider/model pair whose window was last asked for and
   * answered. ADR-0139 as amended by ISSUE-1395 face 2: the pair in force may be
   * asked again on the next turn, but a pending ask never repeats.
   */
  lastWindowAsk: string | null;
  /**
   * ISSUE-1395 face 2 / ADR-0139 decision 1: the turn ordinal whose boundary last
   * asked the host for the pair in force. The pair is asked once per turn, so a
   * changed window in dsh's settings reaches this running session with no restart;
   * a pending ask is not sent again, and a manual pass has no turn to ask on.
   */
  windowAskTurn: number | null;
  /**
   * ISSUE-1396: the host compaction point this entry's last boundary handed the
   * latch, and which rule produced it. The dock draws this number; recomputing
   * it from the documented defaults would name a point the fold never runs at.
   */
  hostPointTokens: number | null;
  hostPointSource: 'host' | 'documented-defaults';
  /**
   * The local estimate of the request the last pre-step was about to send, and
   * the port revision that estimate describes (G8, ISSUE-045 D1). Held here
   * because a host usage row arrives in the synchronous `session/event` callback,
   * where no snapshot can be awaited. It is the estimate a row is reconciled
   * against (`estimateErrorTokens`), NOT the prune bar's reading — since
   * ISSUE-092 the trigger reads `billedPromptTokens` and this is its pre-first-
   * usage fallback. Null before the first pre-step; a row arriving before it is
   * journaled missing, never reconciled against an invented estimate.
   */
  requestEstimate: { readonly revision: string; readonly inputTokens: number } | null;
  /**
   * The host's own billed prompt for the last request it accounted, in tokens
   * (ISSUE-092): `input + cacheRead + cacheWrite` from the same usage row
   * `usage-reconciled` journals. The prune trigger reads THIS — not the
   * local estimate — because the estimate counts message text only, omits
   * tool-call arguments and runs at ~0.56 of the host meter on live runs. Null
   * until the first usage row arrives.
   */
  billedPromptTokens: number | null;
  /**
   * ISSUE-1372: the output tokens the request that produced
   * {@link billedPromptTokens} returned, from the same usage row. The host prices
   * the prompt it is about to send, and that prompt carries this output, so the
   * hijack's point is priced from the sum. Null with the billed prompt.
   */
  lastAssistantOutputTokens: number | null;
  /**
   * The window and model the restored baseline was measured under, carried from
   * the stored trigger until the first boundary revalidates them. Null when no
   * baseline was restored or the pair already agreed with this mount.
   */
  latchWindowStamp: { readonly windowTokens: number | null; readonly model: string | null } | null;
  /**
   * ISSUE-894: the scale of the reading that set the latch's current baseline
   * (or null when there is no baseline). The depth latch compares numbers, and
   * the local estimate and the host's billed prompt are different scales (the
   * estimate ran at ~0.56 of the host meter on live runs). A restart restores
   * the baseline from disk, so the scale rides the same file: a baseline saved
   * in host tokens is never judged by a local reading, and a baseline a local
   * reading set is never judged by a host row without first re-basing on it.
   */
  latchBaselineScale: 'host' | 'local' | null;
  /**
   * ISSUE-894: true once a boundary of THIS process read a host usage row. A
   * baseline that a local reading set is replaced by the first host reading
   * (`forceBaselineForFirstHostReading`), so the two scales are never compared.
   * Per-process: the row that arrives after a restart is a fresh host number.
   */
  hostReadingSeen: boolean;
  /**
   * ADR-0104: the completion budget the host's own compaction rule subtracts
   * from the window (`maxTokens`, else the model-info default, else 0). The
   * boundary refreshes it from the request header; the policy route reads the
   * last value so its host point tracks the current window without a restart.
   */
  hostReservedCompletionTokens: number;
  /**
   * ADR-0104: the routed model's default completion budget, learned when the
   * boundary resolves the model info (at a configured or a host-resolved
   * window). 0 when the answer carries no default (the probe's own fallback);
   * null only before the first resolution.
   */
  hostDefaultMaxTokens: number | null;
  /**
   * ADR-0104: the `provider\0model\0window` key above was resolved under. Null
   * while unresolved, so the next boundary asks the model-info seam once; a
   * model switch or a window change names a different key and re-resolves it.
   */
  hostDefaultKey: string | null;
  /**
   * ADR-0104: true once the reserved budget is a real value — a header
   * `maxTokens`, or a model-info default (including a resolved 0). False means
   * the host point is deferred until the model-info seam answers, so the route
   * never draws a header-only guess before the first boundary.
   */
  hostReservedKnown: boolean;
  /**
   * ADR-0104/0106: the live effective tier-1 target. `rearmAt` is
   * `min(baseline + threshold, hostPoint, stop)`; the stored threshold stays
   * the bar.
   */
  triggerView(): PolicyTriggerView;
  /**
   * Usage request ids already journaled for this session. One host event is one
   * request, so a row seen twice must not read as two calls; the engine's own
   * dedup suppresses only its telemetry, not this mount's line.
   */
  readonly usageSeen: Set<string>;
  /**
   * Manual forgets the `forget` tool resolved and this session has yet to
   * apply (PRD §6.2; ISSUE-045 chunk D2). A tool call cannot apply its own
   * removal — its assistant message is still unanswered on the surface, and
   * every rebuild from the forgotten node re-emits that call unanswered
   * (`tool-pair-imbalance`) — so the mount drains this queue at its next legal
   * boundary, where every other removal applies. One entry per request; a
   * request that was refused never reaches here.
   */
  readonly pendingForgets: DshForgetScheduled[];
  /**
   * The size floor this session resolved, in bytes (ADR-0020 Decision 3;
   * ISSUE-058 item 2). The flat knob wins; otherwise the route's model id picks
   * the table entry (`floorForModel`), and no route means the default 512. It
   * is re-derived at every boundary from the live host route (ISSUE-432), so a
   * mid-session model switch does not leave the old model's floor in force.
   */
  floorBytes: number;
  /**
   * The provider/model the current `floorBytes` was derived from (ISSUE-432).
   * `null` means the floor is model-independent (an explicit `floorBytes`) or
   * no route was available. The pair makes a stale floor detectable instead of
   * silent; a change journals `model-refresh`.
   */
  floorProvider: string | null;
  floorModel: string | null;
  /**
   * Whether this session's depth table has already left a table ask
   * (ISSUE-508). The session's first table ask states the 70 percent keep
   * share; every later one states 40 percent. The flag moves only when a table
   * request actually left the seam and came back answered or refused after the
   * send — never on a refused append, a refused-before-send or a throw. It is
   * persisted beside the round, so a restart's first table ask states the later
   * share.
   */
  tableAskFired: boolean;
  /**
   * Unit ids a prune pass already judged and withheld (ADR-0079). A withheld
   * verdict applies nothing, so its bytes stay: the id is the content's
   * identity, and the pass's row builder skips it until the body changes (a
   * changed body mints a new id and is asked again). Persisted beside the round
   * so a restart does not re-ask the same arguments or reasoning at every
   * crossing. This is a two-state set, never a numeric cap.
   */
  readonly withheldUnitIds: Set<string>;
  /**
   * The units a T1 pass kept whole, keyed by unit id (ADR-0101). The T2 fold
   * carries each one's live content verbatim instead of reducing it to an
   * action stub. Persisted in the same per-session round file as the round and
   * the withheld ids, so a restart folds the same content. A removal deletes the
   * row its unit id names; nothing else retires a keep, and the map is not a
   * cap. A fork starts empty: the parent's transcript is a copy, not its own
   * judgment.
   */
  readonly keptUnits: Map<string, T1KeptUnit>;
  /**
   * The seq a rebuild's copy landed at mapped to the seq of the node it copies
   * (ISSUE-691). The pass reads a copy through this map as the node it came
   * from — its node id and its `turn:step` — never as a new unit of the open
   * step the block wrote inside. In memory only: a restart reads copies by
   * their landed seqs again, and the next block repopulates the entries it
   * lands. A chain resolves through the map to the first origin.
   */
  readonly copyOriginBySeq: Map<number, number>;
  /**
   * The install generation this mount recorded or resumed (ISSUE-414): 1 on a
   * fresh install, one more on each later mount of the same durable state, and
   * null when the session has no durable target. It is a label for the journal,
   * never a gate; the gate is whether durable state already existed.
   */
  readonly installGeneration: number | null;
  /**
   * Which install boundary this mount is (ISSUE-422): `fresh` is state written
   * for an empty surface, `inherited` is a first mount into a session that
   * already held history (a fork/clone the host did not announce, or a fresh
   * install into history — the two shapes are indistinguishable from inside the
   * adapter), `fork` is durable state naming a different session (the host
   * copied a parent's state to a child id), `restart` is this session's own
   * state, and `none` is an in-memory session with no durable identity.
   */
  readonly installBoundary: 'fresh' | 'inherited' | 'fork' | 'restart' | 'none';
  /**
   * Retries the durable install-identity write that failed at mount (ISSUE-439).
   * The mount never journals a boundary the file does not hold; the next
   * boundary retries the same identity and journals the deferred line once it
   * lands. Null when the identity is durable (or the session is in memory).
   */
  retryInstallIdentity: (() => void) | null;
  /**
   * True while this mount still owes a fork's parent-fact clear (ISSUE-1058).
   * The copied durable state can still hold the parent's owed appends, so the
   * cold recovery's append leg waits for the clear instead of replaying them
   * onto the child's surface. False for a non-fork, and false the moment the
   * clear retry succeeds.
   */
  readonly forkClearOwed: boolean;
  /**
   * Bumped once per host compaction observation (ISSUE-423). An ask stamps the
   * generation it was built under; if a compaction lands before its apply, the
   * answer describes an array the host rewrote and the apply refuses by name.
   */
  compactionGeneration: number;
  /**
   * The bulk pass's ask/apply window (ISSUE-423, ISSUE-501): `pruneWindows` is
   * non-zero while a pass and its applies run. A compaction observed while it is
   * non-zero does not re-arm the depth latch mid-flight; it is deferred until
   * the window closes.
   */
  pruneWindows: number;
  /** True when a compaction landed inside an open window and owes its re-arm. */
  compactionRearmDeferred: boolean;
  /**
   * The retained-prefix arm, recorded by ADR-0109 (Accepted 2026-12-05; owner,
   * session 8de6b4f2, user message seq 1986) and re-based by ADR-0126 (Accepted
   * 2026-12-08): true from a finished T3 splice whose post-T3 depth is over the
   * tier-3 share N, and standing until the host's own compaction consumes it.
   * At most one `native-compaction` START row may carry
   * `exception: 't3-retained-prefix-above-point'`; the handler consumes the arm
   * on the first native row, so the end phase, a second start and an ordinary
   * native row never carry it. While it stands the hijack stands down, because
   * the host's compaction is the next trigger; the arm is in-process only, so a
   * restart starts without one.
   */
  t3RetainedPrefixAboveHostPoint: boolean;
  /**
   * ISSUE-1401: the window the arm above was measured under. The tier-3 share is
   * a percentage of the window, so an arm the old window armed does not describe
   * the surface the new one sets. `retainedPrefixArmApplies` reads this at every
   * gate, and a window change, a model switch and a rebuild that removed bytes
   * lower the arm outright; the host's own compaction keeps its exit.
   */
  t3ArmWindowTokens: number | null;
  /**
   * Append applications the port committed but whose records the host may not
   * hold yet (ISSUE-342). The port's publish callback queues each committed
   * append here; a boundary flushes the queue to the surface and drops a request
   * only once `publishAppend` succeeds. A mid-list throw leaves the request
   * queued, so the next boundary retries it (idempotent by record id) instead of
   * letting `syncPass` silently drop records the host never received while the
   * ledger claims applied.
   */
  readonly pendingAppends: RacoonsApplicationRequest[];
  /**
   * Persist the queue's current intent to the session's durable store
   * (ISSUE-374). Present only when the session has a durable target; the
   * publish callback calls it at commit and `flushAppends` calls it once the
   * queue drains, naming the record ids the flush settled (ISSUE-1125) so the
   * store keeps a peer mount's rows. Fail-open: a failed write journals and the
   * in-memory queue still flushes this process.
   */
  readonly persistPendingAppends?: (settledRecordIds?: readonly string[]) => void;
  /**
   * Whether this entry already replayed the durable pending-append intent
   * (ISSUE-374). The replay runs once per entry: a retry after a partial pass
   * must not queue the same records twice.
   */
  appendsReplayed: boolean;
  takePublication(): RacoonsApplicationRequest | null;
}

/**
 * ISSUE-1172: a non-pass removal drop (a manual forget, the at-rest pass, the
 * turn-end applies, the recovery collapse, a stored rebuild) invalidates the
 * parked host row. When the latch's baseline is host-scale, the local estimate
 * a drop boundary then reads is on another scale: judged by that baseline it is
 * a below-bar excursion, and the next host row at the same depth passes the
 * no-growth and soft-line screens the excursion bypassed — a false tier-1 fire.
 * Defer the baseline as the ordinary pass path does, so the next reading
 * re-bases instead of judging; `notePassCompleted` is not reused because it
 * names a pass baseline. The deferral also ends any pending fire
 * (`deferBaseline` clears `t1FiresPending`); that is intended here: a drop
 * boundary is not a pass, and the queued tier-2 work rides `t1Failed45`/
 * `t2Queued`, so no queue or tier decision moves. A latch whose baseline is
 * local needs no deferral (the local estimate is the same scale), and the first
 * host reading after that local baseline re-bases through
 * `forceBaselineForFirstHostReading`.
 */
function markBaselinePendingAfterDrop(entry: RacoonsSessionEntry): void {
  if (entry.latchBaselineScale !== 'host') return;
  const state = entry.pruneTrigger.snapshot();
  if (!state.baselinePending) {
    entry.pruneTrigger.deferBaseline();
  }
}

/**
 * ISSUE-1377 / ADR-0139: what one bounded host ask answered. `null` window with
 * `timedOut` true means the bound expired: the window already known stays.
 */
interface HostWindowAnswer {
  readonly window: number | null;
  readonly defaultMaxTokens: number | null;
  readonly timedOut: boolean;
}

export interface StepOutcome {
  readonly entry: RacoonsSessionEntry;
  readonly atRest: EngineResult | null;
  readonly appendRequest: RacoonsApplicationRequest | null;
}

/**
 * ISSUE-1372: the depth the host is about to send. Two readings describe two
 * different requests: the billed prompt is what the host charged for the LAST
 * request, and the host compacts on the NEXT one, which also carries that
 * request's output. Pricing the point from the billed prompt alone stands the
 * interception down one output short of the point — the live session of
 * 2026-12-10 read 398,865 where the host priced 401,245, and the harness
 * compacted 1,135 tokens past a point the product never saw. A local estimate
 * already describes the live surface, output included, so it is taken whole.
 */
export function pointReadingOf(billedPromptTokens: number | null,
  lastAssistantOutputTokens: number | null, localEstimateTokens: number): number {
  if (billedPromptTokens === null) return localEstimateTokens;
  return billedPromptTokens + (lastAssistantOutputTokens ?? 0);
}

export interface TurnEndOutcome {
  readonly entry: RacoonsSessionEntry;
  readonly atRest: EngineResult | null;
  readonly appendRequest: RacoonsApplicationRequest | null;
}

/**
 * One in-flight `session/end` release and the entry it owns (ISSUE-452): the
 * entry is what decides coalescing, so a reopened life's end starts its own
 * release instead of joining the old one. The registry holds a set of these per
 * id (ISSUE-473), so two ends that do not coalesce are both registered and both
 * drained; the promise is filled in once the release work exists.
 */
interface SessionEnding {
  readonly entry: RacoonsSessionEntry | undefined;
  promise: Promise<void>;
}

/**
 * ISSUE-1377 (survey fault 5): whether a restored baseline was measured under a
 * window or model other than the one this session runs now. A file written
 * before the stamp existed names neither, and an unknown pair is not a change:
 * that baseline keeps the rule it was written under, so no resume behaves
 * differently because of the stamp alone. A stamp that names a model is judged
 * on it; one that names none (a configured window with no route yet) is judged
 * on the window alone.
 */
export function baselineStampChanged(
  stamp: { readonly windowTokens: number | null; readonly model: string | null },
  windowTokens: number, model: string | null): boolean {
  if (stamp.windowTokens === null) return false;
  if (stamp.windowTokens !== windowTokens) return true;
  return stamp.model !== null && stamp.model !== model;
}

export interface RacoonsMount {
  readonly sessions: Map<string, RacoonsSessionEntry>;
  /**
   * The durable storage root every session directory is derived under
   * (ADR-0013), or `null` for an in-memory mount. The cremated counter route
   * reads `prune-round.json` through it; it never opens a ledger.
   */
  readonly storageRoot: string | null;
  readonly counters: { preSteps: number; publications: number };
  /**
   * One session's stored policy overrides (ISSUE-886). The reader stats
   * `<crematorStorageRoot>/sessions/<id>/policy.json` and re-parses only on an
   * mtime change; an unreadable file is `{}`. An unsafe session id and a
   * memory-only mount are named refusals, so a caller can tell "no file" from
   * "no location".
   */
  readSessionPolicy(sessionId: string): SessionPolicy;
  /**
   * ISSUE-1379 / S-4: the same read, with a value that no longer fits the window
   * reset to its default first. Only the invalid field is removed.
   */
  readSessionPolicyForWindow(sessionId: string, windowTokens: number | null): SessionPolicy;
  /** Reset words waiting for this session; `consume` clears them. */
  settingsResetsFor(sessionId: string, consume: boolean): readonly string[];
  /**
   * Persist one session's overrides atomically, or remove `policy.json` when
   * `null` is passed. A memory-only mount throws `SessionPolicyUnavailable`.
   */
  writeSessionPolicy(sessionId: string, policy: SessionPolicy | null): void;
  /**
   * ISSUE-1201 / ADR-0114: the all-sessions defaults in force, read from the
   * config row's live `sessionDefaults` reference at each call. The boundary
   * applies them under the session's own file and the HTTP route reports them.
   */
  readDefaults(): SessionDefaults;
  /**
   * ISSUE-1375 / ADR-0140: the per-model record in force, read from the config
   * row's live `modelSettings` reference at each call. The boundary resolves
   * through it and the HTTP route reports it.
   */
  readModelSettings(): ModelSettings;
  /**
   * ISSUE-1377 (survey fault 2): apply one live session's stored overrides to
   * its latch now, without waiting for the next boundary. ADR-0139: an answer
   * the window store holds and the entry has not taken yet is taken first, the
   * way the next step takes it. A session with no live entry is a no-op: the
   * next open applies the file as it always did.
   */
  applySessionPolicyNow(sessionId: string): void;
  /**
   * ISSUE-1395: adopt the config a joined apply named (ADR-0075). Only the
   * context window is taken, because it is the one option whose change has a
   * defined effect on a running session: every line the ladder draws is a share
   * of it. A changed window re-arms every live entry (a cold boundary: the next
   * reading is the baseline and fires nothing) and returns `changed: true`. The
   * other options keep the value the mount was built with and need a restart.
   */
  adoptConfig(next: ResolvedRacoonsConfig): { changed: boolean; window: number | null };
  /**
   * ISSUE-1421 (fault 3): the context window in force right now. `adoptConfig`
   * lands a joined apply's window on the mount, so a reader that holds a copy
   * from registration would answer the old one forever; read this at the ask.
   */
  readonly configWindowTokens: number | null;
  /**
   * Exact-route context windows resolved from the host's model-info seam,
   * keyed by `provider\0model` (ADR-0071), owned by the boundary so one model
   * answers once per mount. ADR-0139: it is the one window store, which the
   * boundary, the step probe and the policy GET's existing-session resolver
   * all read (ISSUE-1196). Values are positive safe integers.
   */
  readonly modelWindows: Map<string, number>;
  /**
   * ADR-0139: the window for one provider-and-model pair, read from that one
   * store without waiting. An unknown pair sends the ask once and answers null.
   */
  storedWindowOf(provider: string, model: string): number | null;
  /**
   * ADR-0139: the completion budget the same store holds for one pair, read
   * without waiting and without asking. Null until the pair's answer is in.
   */
  storedCompletionDefaultOf(provider: string, model: string): number | null;
  /**
   * Every session id this mount still holds state for, across every per-session
   * map `close()` releases (ISSUE-433; ISSUE-474). Read-only inspection for a
   * shutdown that must leave no map holding a dead id. Lifecycle reading only —
   * no cap, no timeout (ADR-0060).
   */
  observedSessionIds(): readonly string[];
  sessionFor(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry>;
  syncTranscript(entry: RacoonsSessionEntry, session: DshMountSession,
    options?: TranscriptSyncOptions): ReturnType<typeof surfaceTranscript>;
  observe(session: DshMountSession, event: DshMountEvent): void;
  /**
   * Record one manual prune request for a session; the next `agent/pre-step`
   * runs it. The typed `/cremate` message lands here; the registered host
   * command uses {@link beginCremate} instead, because its pass must run in the
   * turn that claims its marker message (ISSUE-535).
   */
  requestPrune(sessionId: string, seq?: number): void;
  /**
   * Register the `/cremate` command's pass request for one marker message
   * (ISSUE-535) and return the card's one-shot waiter. The request runs only at
   * the `agent/pre-step` that claims `messageId`, inside that open turn; its
   * waiter settles with that pass's outcome, or by name if the host cancels the
   * request before the pass runs. `null` means another request or pass already
   * holds this session, so the command reports busy and opens no turn
   * (ISSUE-545).
   */
  beginCremate(sessionId: string, messageId: string,
    commandId: string | undefined): CremateWait | null;
  /** Bind a command request to the host turn that claimed its marker. */
  claimCremate(sessionId: string, messageId: string, turn: number): void;
  /** Drop one command request by name; its waiter reports the failure. The
   * failure code decides the card's sentence (`cancelled` is the default; a
   * pass that a precondition refused states its reason through `failed`).
   */
  cancelCremate(sessionId: string, messageId: string, message: string,
    code?: 'cancelled' | 'failed'): void;
  /**
   * Fail every command request this session still holds (agent disposal,
   * session eviction, mount close). Lifecycle failure only — no cap, no LRU,
   * no timeout (standing rule 7 / ADR-0060).
   */
  abandonCremateWaits(sessionId: string, message: string): void;
  /** Record one request the host's `llm/stream` waterfall dispatched as main's
   * last sent request for its session (ISSUE-026 chunk 3). A request this
   * package sent itself is ignored, so an ask never becomes a seed.
   */
  observeWire(options: unknown): void;
  /**
   * One step boundary. `cremateMessageId` names the command marker the host
   * claimed for this step; the pass runs only inside such a step (ISSUE-535).
   */
  runStep(session: DshMountSession, ordinals: { turn: number; step: number },
    signal?: AbortSignal, cremateMessageId?: string,
    cremateTier?: 't1' | 't2'): Promise<StepOutcome>;
  runTurnEnd(session: DshMountSession, turn: number): Promise<TurnEndOutcome>;
  /**
   * Run one prune pass now (ISSUE-022 chunk 5). A test or a rig may call it
   * directly; a step reaches the same pass through `runPrunePass`. With no
   * window configured nothing is applied; the pass's appends are the surface
   * writes the engine decides and the log-only ask card (ISSUE-372).
   */
  runPrune(session: DshMountSession, signal?: AbortSignal): Promise<RecordOnlyPruneOutcome | null>;
  /**
   * Run one `forget`/`recall` tool call's work as a tracked per-session boundary
   * (ISSUE-435), so `endSession`/`close()` await it before closing the ledger.
   * A call that starts once `close()` began is refused with
   * `RacoonsClosingError`. No cap or timeout (standing rule 7 / ADR-0060).
   */
  runToolWork<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
  /**
   * Emit one line through the mount's swallowing journal wrapper (ISSUE-430).
   * The shipped plugin writes its `mounted` line through this seam, so a
   * throwing sink can never reject the plugin apply; every other mount line
   * already rides the same wrapper.
   */
  emitJournal(kind: RacoonsJournalKind, fields: Record<string, unknown>): void;
  /**
   * Flush one session's committed-but-unpublished appends through the
   * ISSUE-342 path, fail-open (a failed flush journals and leaves its queue for
   * the next boundary). Called synchronously from a LIVE teardown notification
   * where the host still allows appends (ISSUE-893); `session` overrides the
   * entry's stored host for that one flush.
   */
  flushOwed(sessionId: string, session?: DshMountSession): void;
  /**
   * The session-end drain+release (ISSUE-377): flush the committed-but-
   * unpublished appends through the ISSUE-342 path, then release the entry
   * through the same per-entry path `close()` uses. `observe` starts it at a
   * `session/end` surface event; a caller may await it to settle the eviction
   * (a second call for the same open entry coalesces with the in-flight one;
   * a reopened life's end starts its own release — ISSUE-452). Idempotent: an
   * already-released or never-opened session releases nothing. Lifecycle
   * eviction only — no cap, no LRU, no timeout (standing rule 7 / ADR-0060).
   * `reason` names the live host event that triggered it (ISSUE-893); every
   * live reason also clears the durable typed `/cremate` request (ISSUE-947),
   * which `close` alone keeps for the next process.
   */
  endSession(session: DshMountSession,
    reason?: 'session/end' | 'agent/disposed' | 'session/disposed'): Promise<void>;
  close(): Promise<void>;
}

export interface TranscriptSyncOptions {
  readonly beforeSeq?: number;
  readonly completedThroughTurnOrdinal?: number;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The nested spelling's value: `protocol.enforcement` (ISSUE-629).
 *
 * A host config is untyped JSON, so `protocol` is read as `unknown`: anything
 * that is not an object carries no enforcement value. The returned value is
 * whatever the operator spelled; `resolvePluginConfig`'s one enforcement
 * check is what accepts or refuses it, so this reader adds no vocabulary.
 */
function nestedEnforcementOf(config: RacoonsPluginConfig): unknown {
  const protocol: unknown = config.protocol;
  if (!isRecord(protocol)) return undefined;
  return protocol['enforcement'];
}

/** The reason a boundary's signal carries, or this package's own when it names none. */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('cremator: the boundary was aborted');
}

/**
 * Await an open another boundary started, but stop waiting when this caller's
 * own signal aborts. `sessionFor` shares one in-flight open per id (ISSUE-500).
 * A caller whose signal arrives after a signal-less open began
 * cannot retrofit that open's model-info seam, so it ends its own wait by name
 * instead of hanging on work the other boundary owns. The listener is removed
 * when the shared open settles either way; the open itself is never cancelled
 * by a waiter.
 */
function awaitSharedOpen<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return shared;
  if (signal.aborted) return Promise.reject(abortReasonOf(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortReasonOf(signal)); };
    signal.addEventListener('abort', onAbort, { once: true });
    shared.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * The host's monotonic surface counters, snapshotted when an ask is built
 * (ISSUE-548). `replaceGeneration` counts positional replacements and
 * `contentGeneration` also counts plugin-owned message changes; either moving
 * means the array an answer describes is no longer the one that would apply.
 */
interface SurfaceStamp {
  readonly replaceGeneration: number;
  readonly contentGeneration: number;
}

/** The counters a host exposes, or null on a fake/older host that exposes none. */
function surfaceStampOf(session: DshMountSession): SurfaceStamp | null {
  const surface = session.surface;
  const replaceGeneration = surface?.replaceGeneration;
  const contentGeneration = surface?.contentGeneration;
  if (typeof replaceGeneration !== 'number' || !Number.isSafeInteger(replaceGeneration)
      || typeof contentGeneration !== 'number' || !Number.isSafeInteger(contentGeneration)) {
    return null;
  }
  return { replaceGeneration, contentGeneration };
}

/** True when the surface moved since `stamp`; a vanished counter counts as moved. */
function surfaceAdvanced(session: DshMountSession, stamp: SurfaceStamp): boolean {
  const now = surfaceStampOf(session);
  return now === null
    || now.replaceGeneration !== stamp.replaceGeneration
    || now.contentGeneration !== stamp.contentGeneration;
}

/**
 * Whether two depth-latch states are the same fact (ISSUE-475). A fork clears
 * the inherited latch only while the file still holds the value it captured at
 * mount; a child that re-armed it keeps its own state. ADR-0099 R-A: the queue
 * is part of that fact, so a spent queue and a queued one are different states.
 * ISSUE-1061: the scale ISSUE-894 made part of the stored latch is part of the
 * fact too — a baseline a host row set and one a local reading set are different
 * numbers, so they never compare equal.
 * ISSUE-1402: the comparison is every key of the stored type, so a field a
 * later record adds cannot be forgotten here. ISSUE-980 (t2Queued) and
 * ISSUE-1061 (scale) were each a key the hand-kept list had left out.
 */
export function sameTriggerState(a: StoredTriggerState | null,
  b: StoredTriggerState | null): boolean {
  if (a === null || b === null) return a === b;
  // ISSUE-1180 C1 and ISSUE-1286: a mark-only change still changes what a host
  // point may arm or whether the post-pass stop holds the baseline, so a store
  // must not dedupe it away; comparing every stored key covers both.
  // ISSUE-1390: the stand-down verdict, the compaction exemption and the owed
  // summary are stored keys too, so the list carries them without a second one.
  return STORED_TRIGGER_FIELDS.every(key => a[key] === b[key]);
}

function resolveTieredCompaction(
  raw: Partial<TieredCompactionConfig> | boolean | undefined,
): TieredCompactionConfig | null {
  if (raw === false) return null;
  if (raw === undefined || raw === true) return DEFAULT_TIERED_COMPACTION;
  if (!isRecord(raw)) {
    throw new Error('cremator: tieredCompaction must be a boolean or an object');
  }
  const enabled = raw['enabled'] ?? true;
  if (typeof enabled !== 'boolean') {
    throw new Error('cremator: tieredCompaction.enabled must be a boolean');
  }
  if (!enabled) return null;
  const pruneThresholdTokens =
    raw['pruneThresholdTokens'] ?? DEFAULT_TIERED_COMPACTION.pruneThresholdTokens;
  if (!isCount(pruneThresholdTokens) || pruneThresholdTokens < 1) {
    throw new Error('cremator: tieredCompaction.pruneThresholdTokens must be a positive safe integer');
  }
  const t2PostPassRatio = raw['t2PostPassRatio'] ?? DEFAULT_TIERED_COMPACTION.t2PostPassRatio;
  // ADR-0111: every percent seam floors at 10 whole percent, so a hand-written
  // share can never fire a pass on almost every request.
  if (typeof t2PostPassRatio !== 'number' || !Number.isFinite(t2PostPassRatio)
    || t2PostPassRatio < 0.1 || t2PostPassRatio >= 1) {
    throw new Error(
      'cremator: tieredCompaction.t2PostPassRatio must be a number in [0.1, 1)');
  }
  const tierLineRatio = raw['tierLineRatio'] ?? DEFAULT_TIERED_COMPACTION.tierLineRatio;
  if (typeof tierLineRatio !== 'number' || !Number.isFinite(tierLineRatio)
    || tierLineRatio < 0.1 || tierLineRatio >= 1) {
    throw new Error('cremator: tieredCompaction.tierLineRatio must be a number in [0.1, 1)');
  }
  // ADR-0112: the two shares measure different things (T2 a post-T1 total, T3 a
  // post-T2 total), so no order is imposed between them.
  // ADR-0099 decision 6 / ADR-0100: the retired schedule's `t2MinT1Count` and
  // `t3MinT2Count` are accepted and ignored. A stored config that still names
  // them loads; this resolver never reads or refuses them. Neither the shared
  // type nor the shipped defaults carry them (ISSUE-983), so the returned
  // object takes no value for them.
  const keepReasoningTurns =
    raw['keepReasoningTurns'] ?? DEFAULT_TIERED_COMPACTION.keepReasoningTurns;
  if (!isCount(keepReasoningTurns) || keepReasoningTurns < 1) {
    throw new Error('cremator: tieredCompaction.keepReasoningTurns must be a positive safe integer');
  }
  return Object.freeze({
    ...DEFAULT_TIERED_COMPACTION,
    enabled: true,
    pruneThresholdTokens,
    t2PostPassRatio,
    tierLineRatio,
    keepReasoningTurns,
  });
}

/**
 * Validate the flat knobs and fill the engine's defaults.
 *
 * `capabilities.hostModelInfo` is accepted and ignored (ADR-0078). It used to
 * gate a refusal for a `pruneThresholdTokens` bar with no window source; the
 * mount now loads and names that state instead (`window-unresolved` with
 * `scope: 'mount'`), so no caller value decides whether a bar is configurable.
 * The parameter stays in the signature so an existing caller keeps compiling.
 */
export function resolvePluginConfig(raw: RacoonsPluginConfig | undefined,
  capabilities: { readonly hostModelInfo?: boolean } = {}): ResolvedRacoonsConfig {
  const config: RacoonsPluginConfig = isRecord(raw) ? raw : {};
  // ADR-0014 (2026-10-23): `capBytes` / `capHeadBytes` are accepted and ignored.
  // They are deliberately not read here: an old config file still mounts, and
  // no value of theirs can reach the engine.
  const episodeNoNewPathSteps = config.episodeNoNewPathSteps === undefined
    ? null : config.episodeNoNewPathSteps;
  const sealMaxLatencyTurns = config.sealMaxLatencyTurns ?? 1;
  // Owner ruling 2026-11-08 (ADR-0051): the eligibility floor is 512 bytes.
  const barBytes = config.barBytes ?? 512;
  // ADR-0020 Decision 3: absent (null) defers to the per-model table, resolved
  // where the route is visible. An explicit value wins for every model.
  const floorBytes = config.floorBytes ?? null;
  // ADR-0037 decision 6: both dedupe classes ship OFF. Only a declared boolean
  // is a value; anything else refuses by name rather than silently planning
  // nothing.
  const dedupeSupersededByReread = config.dedupeSupersededByReread ?? false;
  const dedupeCallEcho = config.dedupeCallEcho ?? false;
  // ISSUE-221; ADR-0056: absent is `nokeepall`, the shipped default, matching
  // core. `3option` stays selectable by name. A declared value must be one the
  // table loop can render and read; a typo is refused by name, never a silent
  // default.
  const pruneAskGrammar = config.pruneAskGrammar ?? 'nokeepall';
  // ADR-0095: the tiered ladder resolves first because it selects this lane's
  // default scope.
  const tieredCompaction = resolveTieredCompaction(config.tieredCompaction);
  // ADR-0079: absent is `results` in single-tier mode, the shipped scope; in
  // tiered mode absent is `expanded`, the two-kind scope the ladder's T1 pass
  // reads. An explicit value still wins in either mode. A declared value must
  // be one this build names; a typo is refused by name, never silently
  // defaulted.
  const pruneAskScope = config.pruneAskScope
    ?? (tieredCompaction !== null ? 'expanded' : 'results');
  // Owner ruling 2026-11-30 ("one turn be default"): absent is the product
  // default `single`, whatever the scope and grammar; `per-kind` is selected by
  // naming it. A DECLARED `per-kind` is refused below unless the scope is
  // expanded (ADR-0081 keeps it selectable).
  const pruneAskTurns = config.pruneAskTurns ?? 'single';
  const minCutFreedBytes = config.minCutFreedBytes ?? 4096;
  // ADR-0008: absent means `apply` (owner ruling 2026-10-23 — the same default
  // `DEFAULT_CONFIG` carries); `record-only` is the explicit opt-out. The mount
  // no longer pins the opt-out. That pin was a config statement about a
  // capability, and the mount now has the capability whenever a host session
  // supplies the revert seam. A mount without one still applies nothing: the
  // engine reads the structural flag and records the answers with
  // `unsupported-capability` (`packages/core/src/engine/engine.ts`,
  // `settleVerdicts`), so this default can never manufacture a removal.
  // ISSUE-629: the guides document the nested spelling `protocol.enforcement`.
  // Both spellings resolve here and the value that wins goes through the ONE
  // enforcement check below, so the documented opt-out reaches the engine and
  // a bad value is refused by the same name whichever key carried it. The flat
  // key is the shipped spelling and wins when both are present;
  // `warnConfigSpellings` names a disagreement once at startup, so the
  // operator can see which one won.
  const enforcement: unknown = config.enforcement ?? nestedEnforcementOf(config) ?? 'apply';
  const recordName = config.recordName ?? 'racoons/negation';
  // ADR-0028: accepted and ignored — no ask reads an anchor arm any more.
  const anchors = config.anchors ?? 'off';
  const judgeTimeoutMs = config.judgeTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  const crematorStorageRoot = config.crematorStorageRoot ?? defaultStorageRoot();
  // Provisional default per owner ruling 2026-10-24: no window. With no
  // explicit bar either, there is no auto pass. The trigger rule is ruled
  // (ADR-0050 decision 2; the half-window fallback stays deprecated); the
  // shipped numbers are the owner's. The coercion is the trigger's own
  // validator, so the config and the latch cannot disagree about what a window
  // is (CRITIC-022 P3 #16).
  const contextWindowTokens = resolveContextWindowTokens(config.contextWindowTokens);
  // ADR-0050 decision 2: the product bar is absolute and wins over the window.
  // The window alone stays as the deprecated compatibility path; the same
  // validator arms both, so no config value can reach the latch unvalidated.
  // When tieredCompaction is enabled and pruneThresholdTokens is omitted,
  // default to tieredCompaction.pruneThresholdTokens (100,000); keep absent as
  // null in single-tier mode so existing single-tier behavior is unchanged.
  const explicitPruneThreshold = resolvePruneThresholdTokens(config.pruneThresholdTokens);
  const pruneThresholdTokens = explicitPruneThreshold !== null
    ? explicitPruneThreshold
    : tieredCompaction !== null
      ? tieredCompaction.pruneThresholdTokens
      : null;
  // ADR-0078 (ISSUE-611): a bar with no window source is a sizing condition,
  // not a config error, so nothing is refused here. The mount loads, names the
  // condition once (`window-unresolved` with `scope: 'mount'`), and keeps the
  // automatic pass off until a window resolves: the latch gate reads no window
  // and the apply leg refuses itself by name (`no-window`), keeping every unit.
  // That is why `capabilities.hostModelInfo` is no longer read — no window is
  // ever guessed, and none is needed to load.
  // Owner ruling 2026-10-24: the backstop ships ON. The host's native compaction
  // stays armed, and racoons must fire earlier than the host's own trigger would
  // (the ruling applies to any harness, not only dsh); `false` is the opt-out.
  // ADR-0130 (owner ruling 2026-12-08): a pass with no window reads two
  // configured numbers — "by default t1 at 100k and escalate at 160k". They are
  // carried on the config so the latch and the journal read one value.
  const windowlessT1BarTokens = config.windowlessT1BarTokens
    ?? DEFAULT_CONFIG.windowlessT1BarTokens ?? 100_000;
  const windowlessEscalationTokens = config.windowlessEscalationTokens
    ?? DEFAULT_CONFIG.windowlessEscalationTokens ?? 160_000;
  const nativeCompactionBackstop = config.nativeCompactionBackstop ?? true;
  if (episodeNoNewPathSteps !== null && !isCount(episodeNoNewPathSteps)) {
    throw new Error('cremator: episodeNoNewPathSteps must be null or a non-negative safe integer');
  }
  if (sealMaxLatencyTurns !== 0 && sealMaxLatencyTurns !== 1) {
    throw new Error('cremator: sealMaxLatencyTurns must be 0 or 1');
  }
  if (!isCount(barBytes) || barBytes < 1) {
    throw new Error('cremator: barBytes must be a positive safe integer');
  }
  if (floorBytes !== null && (!isCount(floorBytes) || floorBytes < 1)) {
    throw new Error('cremator: floorBytes must be a positive safe integer');
  }
  // ADR-0130 (ISSUE-1332): the two unknown-window numbers reach the trigger, so
  // a malformed one is refused here by name instead. A zero tier-1 bar fired
  // tier 1 at reading 1, because the first reading is one token of growth.
  if (!isCount(windowlessT1BarTokens) || windowlessT1BarTokens < 1) {
    throw new Error('cremator: windowlessT1BarTokens must be a positive safe integer');
  }
  if (!isCount(windowlessEscalationTokens)) {
    throw new Error('cremator: windowlessEscalationTokens must be a non-negative safe integer');
  }
  if (pruneAskGrammar !== '3option' && !isTwoVerdictGrammar(pruneAskGrammar)) {
    throw new Error('cremator: pruneAskGrammar must be "3option", "nokeepall" or '
      + '"jsonl-20-nokeepall"');
  }
  if (pruneAskScope !== 'results' && pruneAskScope !== 'expanded') {
    throw new Error('cremator: pruneAskScope must be "results" or "expanded"');
  }
  if (pruneAskTurns !== 'single' && pruneAskTurns !== 'per-kind') {
    throw new Error('cremator: pruneAskTurns must be "single" or "per-kind"');
  }
  if (config.pruneAskTurns === 'per-kind') {
    // ADR-0081 Decision 10: a DECLARED three-turn layout names the two scope
    // kinds, so the lane must also widen the scope. An ABSENT value is the
    // product default `single` (owner ruling 2026-11-30) and stays valid over
    // `results`, which is why only the declared value is checked here.
    if (pruneAskScope !== 'expanded') {
      throw new Error('cremator: pruneAskTurns "per-kind" requires pruneAskScope "expanded"');
    }
    if (!isTwoVerdictGrammar(pruneAskGrammar)) {
      throw new Error('cremator: pruneAskTurns "per-kind" requires a two-decision '
        + 'pruneAskGrammar ("nokeepall" or "jsonl-20-nokeepall")');
    }
  }
  if (!isCount(minCutFreedBytes)) {
    throw new Error('cremator: minCutFreedBytes must be a non-negative safe integer');
  }
  if (enforcement !== 'record-only' && enforcement !== 'apply') {
    throw new Error('cremator: enforcement must be "record-only" or "apply"');
  }
  if (typeof recordName !== 'string' || recordName.trim() === '') {
    throw new Error('cremator: recordName must be a non-empty string');
  }
  if (anchors !== 'off' && anchors !== 'on') {
    throw new Error('cremator: anchors must be "off" or "on"');
  }
  if (!isCount(judgeTimeoutMs)) {
    throw new Error('cremator: judgeTimeoutMs must be a non-negative safe integer');
  }
  if (judgeTimeoutMs > MAX_ASK_DEADLINE_MS) {
    // ISSUE-425: the platform clamps a delay beyond 2^31-1 ms to 1 ms, so a
    // huge but valid config would abort almost immediately. Refuse by name.
    throw new Error('cremator: judgeTimeoutMs must not exceed the platform timer range '
      + `(${String(MAX_ASK_DEADLINE_MS)} ms); a larger delay would fire at 1 ms`);
  }
  if (typeof crematorStorageRoot !== 'string' || crematorStorageRoot.trim() === '') {
    throw new Error('cremator: crematorStorageRoot must be a non-empty path');
  }
  if (typeof nativeCompactionBackstop !== 'boolean') {
    throw new Error('cremator: nativeCompactionBackstop must be a boolean');
  }
  if (typeof dedupeSupersededByReread !== 'boolean') {
    throw new Error('cremator: dedupeSupersededByReread must be a boolean');
  }
  if (typeof dedupeCallEcho !== 'boolean') {
    throw new Error('cremator: dedupeCallEcho must be a boolean');
  }
  return Object.freeze({
    episodeNoNewPathSteps, sealMaxLatencyTurns, barBytes,
    minCutFreedBytes, enforcement, recordName,
    anchors, judgeTimeoutMs, crematorStorageRoot, contextWindowTokens,
    pruneThresholdTokens, nativeCompactionBackstop,
    windowlessT1BarTokens, windowlessEscalationTokens,
    floorBytes, dedupeSupersededByReread, dedupeCallEcho,
    pruneAskGrammar, pruneAskScope, pruneAskTurns,
    tieredCompaction,
  });
}

/**
 * The mount config keys this entry accepts at runtime (ISSUE-131).
 *
 * Derived from the resolver's own output, so a key `resolvePluginConfig` starts
 * reading appears here without a second edit. A host that reaches the entry
 * through a wrapper (the dsh rig does) diffs its pass-through list against this
 * surface instead of re-deriving it; a key added here but not forwarded then
 * fails loudly instead of silently reverting to its default at the mount.
 *
 * `capBytes` / `capHeadBytes` are named here because ADR-0014 made them
 * accepted-and-ignored: the resolver deliberately never reads them, so the
 * resolved object cannot carry them. The nested `protocol` object of
 * ISSUE-629 is accepted for its one member and is left out of this list for
 * the same reason — the resolved config states that value flat — so
 * `unknownConfigKeys` adds it to this surface rather than keeping a second
 * list of accepted keys.
 */
export function racoonsPluginConfigKeys(): readonly string[] {
  return Object.freeze([...Object.keys(resolvePluginConfig({})), 'capBytes', 'capHeadBytes']);
}

/**
 * The one accepted top-level key the resolved object cannot carry (ISSUE-629):
 * `protocol` is read for its `enforcement` member alone, and the resolved
 * config states that one value flat.
 */
const NESTED_PROTOCOL_KEY = 'protocol';

/**
 * The top-level keys of `raw` this entry reads nothing from (ISSUE-629).
 *
 * The accepted surface is the resolver's own key list plus the nested spelling,
 * so a key the resolver starts reading is accepted here without a second edit.
 * An unknown key is otherwise silent: `{crematorStoragRoot: 'C:/x'}` resolves
 * exactly like `{}`, and the operator gets the default root with no signal.
 */
export function unknownConfigKeys(raw: unknown): readonly string[] {
  const config: Readonly<Record<string, unknown>> = isRecord(raw) ? raw : {};
  // `sessionDefaults` is accepted here for the same reason `protocol` is: the
  // resolver never reads it as a plain value, because ADR-0114 keeps the object
  // live behind its volatile reference and `readSessionDefaults` reads it.
  const accepted = new Set([...racoonsPluginConfigKeys(), NESTED_PROTOCOL_KEY,
    SESSION_DEFAULTS_CONFIG_KEY, MODEL_SETTINGS_CONFIG_KEY]);
  return Object.freeze(Object.keys(config).filter((key) => !accepted.has(key)).sort());
}

/**
 * The reader a mount calls for the all-sessions defaults (ISSUE-1201,
 * ADR-0114). It reads the row's live reference at every call, so a save applies
 * without a remount, and it names a refused value **once per name**: the node
 * key when what stands there is not a set of fields, the field name when one
 * field is out of range or of the wrong type. The rest of the defaults keep
 * answering, and the mount keeps running.
 */
export function createSessionDefaultsReader(raw: unknown,
  warn: (message: string) => void): () => SessionDefaults {
  const named = new Set<string>();
  return () => readSessionDefaults(raw, (field) => {
    if (named.has(field)) return;
    named.add(field);
    warn(field === SESSION_DEFAULTS_CONFIG_KEY
      ? `${SESSION_DEFAULTS_CONFIG_KEY} is not a set of fields; every default is ignored`
      : `sessionDefaults.${field} is not in range; that field is not a default`);
  });
}

/**
 * The reader a mount calls for the per-model record (ISSUE-1375, ADR-0140). It
 * reads the row's live reference at every call, so a save applies without a
 * remount, and it names a refused field **once per name**: the node key when
 * what stands there is not a set of fields, the field name when one field is out
 * of range or of the wrong type. The rest of the record keeps answering.
 */
export function createModelSettingsReader(raw: unknown,
  warn: (message: string) => void): () => ModelSettings {
  const named = new Set<string>();
  return () => readModelSettings(raw, (field) => {
    if (named.has(field)) return;
    named.add(field);
    warn(field === MODEL_SETTINGS_CONFIG_KEY
      ? `${MODEL_SETTINGS_CONFIG_KEY} is not a set of fields; every per-model setting is ignored`
      : `modelSettings.${field} is not a setting; that field is dropped`);
  });
}

/**
 * Name the operator's config mistakes once, at startup (ISSUE-629).
 *
 * Two statements, at most one of each per call: the unknown top-level keys, and
 * a disagreement between the flat `enforcement` and the nested
 * `protocol.enforcement`. Neither changes a resolved value — the resolver reads
 * what it reads — and a key it accepts is never named, the nested object
 * included. The caller supplies the sink, so nothing here decides whether a
 * mount has one.
 */
export function warnConfigSpellings(raw: unknown, warn: (message: string) => void): void {
  const unknown = unknownConfigKeys(raw);
  if (unknown.length > 0) {
    warn(`unknown config key${unknown.length === 1 ? '' : 's'} ignored: ${unknown.join(', ')}`);
  }
  const config: Readonly<Record<string, unknown>> = isRecord(raw) ? raw : {};
  const flat = config['enforcement'];
  const protocol = config[NESTED_PROTOCOL_KEY];
  const nested = isRecord(protocol) ? protocol['enforcement'] : undefined;
  if (flat !== undefined && nested !== undefined && flat !== nested) {
    warn('enforcement is stated twice and the flat key wins: enforcement='
      + `${JSON.stringify(flat)} over protocol.enforcement=${JSON.stringify(nested)}`);
  }
}

/**
 * The engine config this mount builds from the flat knobs.
 *
 * `floorBytes` is passed in because it is resolved per session, where the route
 * (and so the model id) is visible; an absent value falls back to the flat knob
 * and then to the model-less default, so the engine config always carries one
 * number (ADR-0020 Decision 3).
 */
export function engineConfig(config: ResolvedRacoonsConfig, floorBytes?: number): RacoonsConfig {
  const thresholds: Thresholds = {
    // ADR-0014 (2026-10-23): the entry-time cap is scrapped. The core's
    // Thresholds type still carries both fields for old config files, so the
    // mount states the core defaults and never wires a caller's value in.
    capBytes: DEFAULT_CONFIG.thresholds.capBytes,
    capHeadBytes: DEFAULT_CONFIG.thresholds.capHeadBytes,
    episodeNoNewPathSteps: config.episodeNoNewPathSteps,
    sealMaxLatencyTurns: config.sealMaxLatencyTurns,
  };
  const freshZone: FreshZoneConfig = { maxNodes: null, maxBytes: null };
  const protocol: ProtocolConfig = {
    // CHUNK-2 deletes these three from core's `ProtocolConfig`; until then the
    // core defaults supply them and no caller value reaches the engine. The
    // judge pass and the turn gate they tuned are gone (ADR-0028), so this
    // mount neither resolves nor validates them.
    ...DEFAULT_CONFIG.protocol,
    barBytes: config.barBytes,
    minCutFreedBytes: config.minCutFreedBytes,
    enforcement: config.enforcement,
    // ADR-0037 decision 6: the dedupe classes, spelled as core's config names
    // them. Class 2 and class 1's exact-echo subset ship, and only when the row
    // turned them on.
    dedupe: { classes: {
      supersededByReread: config.dedupeSupersededByReread,
      callEcho: config.dedupeCallEcho,
    } },
  };
  return { thresholds, freshZone, sealMode: 'append',
    protocol,
    floorBytes: floorBytes ?? config.floorBytes ?? DEFAULT_FLOOR_BYTES,
    pruneAskGrammar: config.pruneAskGrammar,
    pruneAskScope: config.pruneAskScope,
    pruneAskTurns: config.pruneAskTurns };
}

/** Rendered text of one host message's content blocks. */
function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((block) => isRecord(block) && block['type'] === 'text'
    && typeof block['text'] === 'string').map((block) => block['text'] as string).join('');
}

/** Parse the tool arguments the host recorded. */
function inputOf(argumentsText: unknown): Readonly<Record<string, unknown>> {
  if (typeof argumentsText !== 'string' || argumentsText === '') return {};
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The call id on a tool result, from either host spelling. */
function callIdOf(event: DshMountEvent): string | null {
  const data = isRecord(event.data) ? event.data : {};
  const message = isRecord(data['message']) ? data['message'] : {};
  const source = isRecord(message['source']) ? message['source'] : {};
  if (typeof source['callId'] === 'string') return source['callId'];
  return typeof message['toolCallId'] === 'string' ? message['toolCallId'] : null;
}

/**
 * The provenance one message payload declares, or `null` when it declares none
 * (ADR-0037 decision 5; ISSUE-149).
 *
 * Read from `source.kind` and nothing else. The host's own field is the only
 * input: no role, no wording and no shape is consulted, so a message with no
 * `source.kind` stays undeclared rather than being guessed from its role. A
 * non-string kind is not a declaration either — the host typed it as opaque data,
 * and a number or an object there is a shape this seam does not interpret.
 *
 * `familyId` is deliberately not mapped. No dsh `source` in the three local
 * session stores declares a family, group, task or parent id (scanned 2026-11-02:
 * the identifiers the host does write are `senderSessionId`, `compactionId`,
 * `callId` and `recordId`). Substituting `senderSessionId` would be an inference
 * about what "family" means, so the field stays absent until a host declares one.
 */
function provenanceOf(message: Readonly<Record<string, unknown>>): MessageProvenance | null {
  const source = isRecord(message['source']) ? message['source'] : {};
  const kind = source['kind'];
  return typeof kind === 'string' && kind.length > 0 ? { sourceKind: kind } : null;
}

/**
 * The pair the host put in the tool call, when it names one. `read` names
 * `file_path`; `grep`/`glob` name `pattern` (plus an optional `path` scope).
 */
export function targetFromInput(
  toolName: string, input: Readonly<Record<string, unknown>>,
): { readonly key: string; readonly label: string } | null {
  const pick = (value: unknown): string | null =>
    (typeof value === 'string' && value.length > 0 ? value : null);
  const kind = toolName.toLowerCase();
  if (kind === 'grep' || kind === 'rg' || kind === 'search' || kind === 'glob') {
    const pattern = pick(input['pattern']);
    return pattern === null ? null : { key: pattern, label: pattern };
  }
  const path = pick(input['file_path']) ?? pick(input['filePath']) ?? pick(input['path']);
  return path === null ? null : { key: path, label: path };
}

/**
 * The lines a read result's own meta says the call returned, or `null` when the
 * meta proves none. dsh reports them as `meta.lines` (one `{number, text}` entry
 * per returned line) with `meta.offset` as the 1-based number of the first —
 * the shape every live read record this workspace holds agrees on. Only the
 * count travels: `PathEvidence` states a span's length, never its origin
 * (ISSUE-051), and the unit's own span comes from the rendered body's bytes.
 */
function readCoveredLines(meta: Readonly<Record<string, unknown>>): number | null {
  const lines = meta['lines'];
  if (!Array.isArray(lines) || lines.length === 0) return null;
  // `offset` is where the span starts; a meta without a 1-based origin does not
  // say which lines these are, so it proves no span here.
  if (!isCount(meta['offset']) || meta['offset'] < 1) return null;
  return lines.length;
}

/**
 * Turn the host's structured `meta` into the `DshResultFacts` the adapter's
 * evidence derivation reads.
 *
 * Only the host's own projections are treated as proof:
 *   - a `read` result names the path it returned and the lines it returned
 *     (`meta.lines`, 1-based from `meta.offset`): that covered span proves the
 *     call returned the path's content (ISSUE-051). The call's own spelling and
 *     the resolved `meta.path` are both recorded, so a request spelled either
 *     way resolves;
 *   - a `matches`-shaped result with `truncated:false` and `total === 0` proves a
 *     miss;
 *   - a `matches`-shaped result with matches proves a hit, per file;
 *   - a `paths`-shaped result (glob) does the same for discovered paths.
 * Every other shape stays `complete:false` with no counted paths, so it can
 * never become a negative fact.
 */
export function resultFactsFromMeta(
  toolName: string, input: Readonly<Record<string, unknown>>, meta: unknown,
): DshResultFacts {
  const scope = typeof input['path'] === 'string' && input['path'].length > 0 ? input['path'] : null;
  const fallback = scope ?? (isRecord(meta) && typeof meta['path'] === 'string' ? meta['path'] : null) ?? '.';
  const observed = (): DshPathObservation[] => {
    const path = targetFromInput(toolName, input);
    // No count: an observation that proves nothing. `DeriveToolEvidence` reads a
    // missing count and an explicit null the same way.
    return path === null ? [] : [{ path: path.key }];
  };
  if (!isRecord(meta)) return { complete: false, failed: false, paths: observed() };
  if (classifyDshTool(toolName) === 'read') {
    // The host's own truncation report (ADR-0037 decision 2, class 2): a read it
    // cut short is never a whole-file read, so the fact travels with the span
    // rather than being inferred from how many lines came back.
    const truncated = meta['truncated'] === true;
    const covered = readCoveredLines(meta);
    if (covered !== null) {
      const named = targetFromInput(toolName, input);
      const resolved = typeof meta['path'] === 'string' && meta['path'].length > 0 ? meta['path'] : null;
      const key = named?.key ?? resolved;
      if (key !== null) {
        return { complete: false, failed: false, truncated, paths: [{
          path: key, pathKey: key, lineCount: covered,
          ...(resolved !== null && resolved !== key ? { displayPath: resolved } : {}) }] };
      }
    }
    // A read whose meta proves no span stays count-free: `unknown`, never a miss.
    return { complete: false, failed: false, truncated, paths: observed() };
  }
  const files = meta['files'];
  const paths = meta['paths'];
  if (meta['shape'] === 'matches' && Array.isArray(files) && meta['truncated'] === false
    && isCount(meta['total'])) {
    if (meta['total'] === 0) {
      return { complete: true, failed: false,
        paths: [{ path: fallback, pathKey: fallback, matchCount: 0 }] };
    }
    const hits = files.flatMap((file) => (isRecord(file) && typeof file['path'] === 'string'
      && file['path'].length > 0
      // A file entry without a `matches` array carries no count: omit it, so the
      // observation stays `unknown` instead of proving zero (ISSUE-571).
      ? [{ path: file['path'], pathKey: file['path'],
        ...(Array.isArray(file['matches']) ? { matchCount: file['matches'].length } : {}) }] : []));
    return { complete: true, failed: false, paths: hits.length > 0 ? hits
      : [{ path: fallback, pathKey: fallback, matchCount: meta['total'] }] };
  }
  if (meta['shape'] === 'paths' && Array.isArray(paths) && meta['truncated'] === false
    && isCount(meta['total'])) {
    if (meta['total'] === 0) {
      return { complete: true, failed: false,
        paths: [{ path: fallback, pathKey: fallback, matchCount: 0 }] };
    }
    const discovered = paths.flatMap((path) => (typeof path === 'string' && path.length > 0
      ? [{ path, pathKey: path, matchCount: 1 }] : []));
    return { complete: true, failed: false, paths: discovered.length > 0 ? discovered
      : [{ path: fallback, pathKey: fallback, matchCount: meta['total'] }] };
  }
  return { complete: false, failed: false, paths: observed() };
}

/** Deterministic per-(session, kind, seq) ids, so a replayed event never doubles an intent. */
export function eventIdFor(sessionId: string, kind: string, seq: number | string): string {
  return `dsh:${sessionId}:${kind}:${String(seq)}`;
}

/**
 * A tool result's transcript identity: one live result per call id in dsh, so
 * the call id survives a content replacement that re-appends the node.
 */
export function resultNodeId(sessionId: string, callId: string): string {
  return `dsh:${sessionId}:result:${callId}`;
}

/** The one current surface seq for a call id, or null when none is live. */
export function currentResultSeq(session: DshMountSession, callId: string): number | null {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  for (const seq of [...nodes].reverse()) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'tool/result') continue;
    if (callIdOf(event) === callId) return seq;
  }
  return null;
}

/**
 * Map one captured `tool/result` host event to the adapter's item shape.
 *
 * The body is the concatenation of the rendered `text` blocks — the same bytes
 * the model reads. `evidence` stays absent so the adapter's own
 * `deriveToolEvidence` derives it from `toolName` + `input` + `result`.
 *
 * A failed result carries `failed: true` and is never `complete`: a failure
 * proves nothing about the search space, so it can never become a negative fact
 * (S7's evidence half; the cap half is enforced in `observe`).
 */
export function toolResultItem(params: {
  eventId: string;
  event: DshMountEvent;
  call: CallFacts | null;
  turnOrdinal: number;
  stepOrdinal: number;
}): DshToolResultItem | null {
  const data = isRecord(params.event.data) ? params.event.data : {};
  const message = isRecord(data['message']) ? data['message'] : {};
  const callId = callIdOf(params.event);
  if (callId === null) return null;
  const failed = message['isError'] === true;
  const toolName = typeof params.call?.name === 'string' ? params.call.name : '';
  const input = inputOf(params.call?.arguments);
  const facts = resultFactsFromMeta(toolName, input, data['meta']);
  // The call's own declared argument payload, verbatim when the host stated it
  // as text (ADR-0037 decision 2, class 1; ISSUE-151). No re-render from
  // `input`: a parse that fell back to `{}` is not a declaration.
  const callArguments = argumentText(params.call?.arguments);
  return {
    id: params.eventId,
    role: 'tool',
    callId,
    ...(callArguments === null ? {} : { callArguments }),
    toolName,
    input,
    target: targetFromInput(toolName, input),
    result: failed ? { ...facts, failed: true, complete: false } : facts,
    bytes: new TextEncoder().encode(textOf(message['content'])),
    turnOrdinal: params.turnOrdinal,
    stepOrdinal: params.stepOrdinal,
    hostData: { meta: data['meta'] ?? null, isError: failed, seq: params.event.seq },
  };
}

/**
 * The call's declared argument text, or null when the host stated none. A
 * string is carried byte-for-byte; a structured value is serialised once, and a
 * value JSON cannot encode is not a declaration.
 */
function argumentText(value: unknown): string | null {
  if (typeof value === 'string') return value.length === 0 ? null : value;
  if (value === undefined || value === null) return null;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : text;
  } catch {
    return null;
  }
}

/**
 * The argument payload one call declared, as its own unit's bytes (ADR-0079).
 *
 * Only a non-empty string is a declaration: the host's argument text is what
 * the wire carried, and a structured value would have to be re-rendered into a
 * body the context does not hold (ADR-0042 Decision 7: no ghost context). A
 * call whose payload is not a string is SKIPPED by name — the caller emits no
 * arguments item — and nothing is guessed from the parsed `input`.
 *
 * This is deliberately not `argumentText`: that one serialises a structured
 * payload for the call-echo dedupe, where a re-render is the comparison
 * subject, never a unit's bytes.
 */
function argumentPayloadOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The thinking-signature names that say which wire field a reasoning block's
 * text came from (ADR-0045), so only these may be resent as reasoning content.
 * An independently written copy of the rule the sim lane states at
 * `dev/sim/gate3-live-chain.mjs`; the adapter carries its own name and never
 * imports the sim.
 */
const RESENDABLE_REASONING_FIELDS: readonly string[] = [
  'reasoning', 'reasoning_content', 'reasoning_text',
];

/**
 * The reasoning one assistant message carries, when every non-blank reasoning
 * part is resendable (ADR-0045; ADR-0079). Null means "not a unit at all".
 *
 * The content is the same `data.message.content` array `textOf` reads; only
 * parts whose type is `reasoning` and whose text is non-blank count, so a blank
 * block never makes a turn look like it said something.
 *
 * A part's signature is read from `source.replayState.blocks` only when that
 * list aligns one-to-one with the content (same length, same `type` at every
 * index). An unaligned replay state names no signature rather than guessing
 * which block it belonged to.
 *
 * The turn is resendable only when EVERY carried part names one of
 * `RESENDABLE_REASONING_FIELDS` and all of them name the SAME one: text from
 * different wire fields cannot be put back through one field. A turn with one
 * opaque part is skipped whole, never partially tabled.
 */
function resendableReasoningOf(message: Readonly<Record<string, unknown>>): {
  readonly text: string;
  readonly blockOrdinals: readonly number[];
} | null {
  const content = message['content'];
  if (!Array.isArray(content)) return null;
  const source = isRecord(message['source']) ? message['source'] : {};
  const replay = isRecord(source['replayState']) ? source['replayState'] : {};
  const blocks = replay['blocks'];
  const aligned = Array.isArray(blocks) && blocks.length === content.length
    && blocks.every((block, at) => {
      const part: unknown = content[at];
      return isRecord(block) && isRecord(part) && block['type'] === part['type'];
    });
  const carried: { readonly text: string; readonly signature: string | null;
    readonly ordinal: number }[] = [];
  for (const [ordinal, part] of content.entries()) {
    if (!isRecord(part) || part['type'] !== 'reasoning') continue;
    if (typeof part['text'] !== 'string' || part['text'].trim() === '') continue;
    const block = aligned ? blocks[ordinal] : undefined;
    const stated = isRecord(block) ? block['thinkingSignature'] : undefined;
    carried.push({ text: part['text'],
      signature: typeof stated === 'string' ? stated : null, ordinal });
  }
  if (carried.length === 0) return null;
  const shared = carried[0]?.signature ?? null;
  const resendable = shared !== null && RESENDABLE_REASONING_FIELDS.includes(shared)
    && carried.every(part => part.signature === shared);
  if (!resendable) return null;
  return {
    text: carried.map(part => part.text).join('\n'),
    blockOrdinals: carried.map(part => part.ordinal),
  };
}

/**
 * The ordinal a surface node's own content states, when it states one.
 *
 * A `tool/result` (and every other message type the host stamps) carries the
 * `turn` and `step` it belongs to. That pair is the node's identity; the seq it
 * currently occupies is a log position and moves when the host replaces it
 * (ISSUE-064). A pair the fold never saw as a `step/start` yields null, and the
 * caller falls back to the log position's ordinal.
 */
function ownOrdinal(event: DshMountEvent,
  stepAt: ReadonlyMap<string, number>): { turn: number; step: number } | null {
  const data = isRecord(event.data) ? event.data : {};
  if (!isCount(data['turn']) || !isCount(data['step'])) return null;
  const step = stepAt.get(`${String(data['turn'])}:${String(data['step'])}`);
  return step === undefined ? null : { turn: data['turn'], step };
}

/**
 * The ordinal of the surface position a replace took over, for a node that
 * states no `(turn, step)` of its own. A replace re-publishes content at a later
 * seq, so the seq's own log ordinal would stamp it with the publishing step and
 * the walk would go backwards; the position it replaced is the ordinal it keeps
 * (ISSUE-064).
 *
 * A position held by a block's copy is the node the copy stands for, its origin
 * (ISSUE-691): the copy's own entry holds the pair the block stamped it with,
 * the step the block was committed in. An engine apply that rewrites a copied
 * node in place (a content-only result, a span's receipt) then stood at that
 * step among the origin's neighbours, the walk went down at the next copy, and
 * the guard refused the whole transcript as `adjacency-changed` (ISSUE-820). So
 * the position is read through the copy map, and the clamp in `contentOrdinal`
 * keeps the earlier of the two ordinals.
 */
function inheritedOrdinal(event: DshMountEvent,
  ordinalAt: ReadonlyMap<number, { turn: number; step: number }>,
  copyOriginBySeq?: ReadonlyMap<number, number>): { turn: number; step: number } | null {
  const op = event.surfaceOp;
  if (!isRecord(op)) return null;
  const startSeq = op['startSeq'];
  return isCount(startSeq)
    ? ordinalAt.get(resolvedOriginSeq(startSeq, copyOriginBySeq)) ?? null : null;
}

/**
 * The global ordinal a `tool/call` event itself stated (ADR-0079), from the
 * fold's one-pair-one-ordinal table. Null when the call stated no pair or the
 * fold never saw its `step/start`; the declaring message's pair is then the
 * only ordinal there is.
 */
function callOrdinalOf(call: CallFacts | null,
  stepAt: ReadonlyMap<string, number>): { turn: number; step: number } | null {
  if (call === null || !isCount(call.turn) || !isCount(call.step)) return null;
  const step = stepAt.get(`${String(call.turn)}:${String(call.step)}`);
  return step === undefined ? null : { turn: call.turn, step };
}

/**
 * The ordinal a surface event's content carries (ISSUE-064, ISSUE-608). A node
 * that states its own `(turn, step)` takes that pair's global ordinal; a node
 * that states none inherits the position it replaced. One clamp: a replace
 * never stamps its node LATER than the position it took over. The host
 * rewrites the system prompt in place stamped with the CURRENT `(turn, step)`
 * (dsh's system-prompt normalization, and the empty-tail rewrite that rides
 * with it); unclamped, the head node outranks every successor and the guard
 * refuses the whole transcript as `adjacency-changed`. A content-only replace
 * carries the position's own pair (ISSUE-064), so the clamp leaves that path
 * unchanged.
 */
function contentOrdinal(event: DshMountEvent,
  stepAt: ReadonlyMap<string, number>,
  ordinalAt: ReadonlyMap<number, { turn: number; step: number }>,
  copyOriginBySeq?: ReadonlyMap<number, number>,
): { turn: number; step: number } | null {
  const own = ownOrdinal(event, stepAt);
  const inherited = inheritedOrdinal(event, ordinalAt, copyOriginBySeq);
  if (own === null) return inherited;
  if (inherited === null) return own;
  const movesForward = own.turn > inherited.turn || own.step > inherited.step;
  return movesForward ? inherited : own;
}

/**
 * Walk a session's log once and return, for every surface position, the host
 * transcript item the port should hold.
 *
 * Three host facts shape this projection:
 *   - dsh numbers `step` per turn (it restarts at 1 each turn) while the core's
 *     snapshot wants one monotone step ordinal across the transcript, so each
 *     distinct (turn, step) pair gets the next global ordinal.
 *   - a turn is complete only at its `turn/end`, so `completedThroughTurnOrdinal`
 *     is the last `turn/end`'s turn, never "current turn minus one".
 *   - a surface REPLACE re-publishes a node's content at a later log seq while
 *     the node keeps the position it occupies (ISSUE-064). An ordinal is a
 *     property of the content, so a node carrying its own (turn, step) pair
 *     takes that pair's global ordinal, and a node carrying none takes the
 *     ordinal of the position it replaced; the log position is only the
 *     fallback for a node with neither. Stamping the arrival seq instead
 *     makes the walk decrease (`1:28` then `1:5`) and the guard latches
 *     `adjacency-changed`. One clamp (ISSUE-608): a replace never stamps its
 *     node later than the position it took over — the host's in-place system
 *     prompt rewrite carries the CURRENT pair, and unclamped it would put the
 *     head after every successor.
 *
 * `beforeSeq` cuts the surface at one seq, exclusive. The dsh port grows by
 * appending the result it is handed, so the snapshot it plans against must be
 * the surface prefix that precedes that result — not the surface minus it.
 */
export function surfaceTranscript(session: DshMountSession, options: {
  beforeSeq?: number;
  sessionId?: string;
  calls?: ReadonlyMap<string, CallFacts>;
  /**
   * The landed seq of a rebuild's copy mapped to its origin's seq (ISSUE-691).
   * A copy keeps the origin's ordinal and ids, so the pass tables it as the
   * old content, never as a new unit of the step the block wrote inside.
   */
  copyOriginBySeq?: ReadonlyMap<number, number>;
} = {}): {
  items: DshTranscriptItem[];
  /**
   * The scope kinds harvested from the same surface walk (ADR-0079; Issue #19):
   * tool-call arguments, resendable assistant reasoning and checkpoint cards.
   * Kept out of
   * `items` because that list is the surface-aligned one.
   */
  scopeItems: DshScopeItem[];
  seqs: number[];
  currentTurnOrdinal: number;
  currentStepOrdinal: number;
  completedThroughTurnOrdinal: number;
} {
  const beforeSeq = options.beforeSeq ?? Number.POSITIVE_INFINITY;
  const sessionId = options.sessionId ?? session.id;
  const length = typeof session.seq === 'number' ? session.seq : 0;
  const ordinalAt = new Map<number, { turn: number; step: number }>();
  // The fold's own one-pair-one-ordinal table, so a node that names its own
  // (turn, step) is stamped from its CONTENT and never from the seq the host
  // published it at (ISSUE-064: a replace lands at a later seq).
  const stepAt = new Map<string, number>();
  // The `tool/call` facts the log itself states, by call id. A `tool/result`
  // never repeats its call's name or arguments, so a fold that read only the
  // result would carry no target and no evidence (ISSUE-053). The mount's own
  // `observe` map wins where it has an entry: it is the same host event, read
  // once, and a caller that drove `observe` should see what it captured.
  const loggedCalls = new Map<string, CallFacts>();
  let turn = 0;
  let globalStep = 0;
  let completedThrough = -1;
  let lastKey: string | null = null;
  for (let seq = 0; seq < length; seq += 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === 'turn/start' && isCount(data['turn'])) turn = data['turn'];
    if (event.type === 'step/start' && isCount(data['step'])) {
      const key = `${String(turn)}:${String(data['step'])}`;
      if (key !== lastKey) { globalStep += 1; lastKey = key; }
      stepAt.set(key, globalStep);
    }
    if (event.type === 'turn/end' && isCount(data['turn'])) {
      completedThrough = Math.max(completedThrough, data['turn']);
    }
    if (event.type === 'tool/call' && typeof data['callId'] === 'string') {
      loggedCalls.set(data['callId'], { name: data['name'], arguments: data['arguments'],
        ...(isCount(data['turn']) ? { turn: data['turn'] } : {}),
        ...(isCount(data['step']) ? { step: data['step'] } : {}) });
    }
    // The log position's ordinal is the fallback, never the rule: a replace's
    // own pair (or the position it took over) decides what it is stamped with,
    // and the resolved map makes a chain of replaces inherit transitively.
    ordinalAt.set(seq, contentOrdinal(event, stepAt, ordinalAt,
      options.copyOriginBySeq) ?? { turn, step: globalStep });
  }
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const items: DshTranscriptItem[] = [];
  const scopeItems: DshScopeItem[] = [];
  const scopeSeen = new Set<string>();
  const seqs: number[] = [];
  for (const seq of nodes) {
    if (seq >= beforeSeq) break;
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    // A rebuild's copy keeps the node it came from (ISSUE-691): the origin's
    // fold entry is its ordinal, and its seq is the ids' seq. The origin sits
    // earlier in the log, so its entry exists when the copy is walked.
    const origin = resolvedOriginSeq(seq, options.copyOriginBySeq);
    const at = ordinalAt.get(origin) ?? { turn, step: globalStep };
    if (event.type === 'tool/result') {
      const callId = callIdOf(event);
      if (callId === null) continue;
      const item = toolResultItem({ eventId: resultNodeId(sessionId, callId), event,
        call: options.calls?.get(callId) ?? loggedCalls.get(callId) ?? null,
        turnOrdinal: at.turn, stepOrdinal: at.step });
      if (item === null) continue;
      items.push(item);
      seqs.push(seq);
      continue;
    }
    const role = event.type === 'user/message' ? 'user'
      : event.type === 'system/message' ? 'system'
        : event.type === 'developer/message' ? 'developer'
          : event.type === 'assistant/message' ? 'assistant' : null;
    if (role === null) continue;
    const data = isRecord(event.data) ? event.data : {};
    const message = role === 'user' ? data
      : isRecord(data['message']) ? data['message'] : {};
    const content = message['content'];
    const toolCallIds = Array.isArray(content)
      ? content.filter((block) => isRecord(block) && block['type'] === 'tool-call'
        && typeof block['id'] === 'string').map((block) => block['id'] as string) : [];
    // The host's declared source kind is carried, not discarded (ADR-0037
    // decision 5; ISSUE-149). A message that declares none keeps the key absent:
    // "the host said nothing" and "the host declared user" are different facts,
    // and core refuses to read the second into the first.
    const provenance = provenanceOf(message);
    const messageNodeId = `dsh:${sessionId}:message:${String(origin)}`;
    items.push({ id: messageNodeId, role,
      bytes: new TextEncoder().encode(textOf(content)),
      turnOrdinal: at.turn, stepOrdinal: at.step,
      ...toolCallIds.length > 0 ? { toolCallIds } : {},
      ...provenance === null ? {} : { provenance } });
    // A replacement checkpoint card is tableable under the expanded scope as a
    // scope node of its own (never the surface message itself): a `user/message`
    // that replaced a range and declares a non-user source kind, or a rebuild
    // copy of one (our own `source.crematorCopy` marker on an append row).
    // Append-origin messages (host-injected context, user replies) and
    // CREMATOR's own receipts/folds/summaries are not cards.
    const cardSourceKind = role === 'user'
      ? checkpointCardSourceOf(message, event.surfaceOp) : null;
    if (cardSourceKind !== null) {
      const id = `dsh:${sessionId}:checkpoint:${String(origin)}`;
      if (!scopeSeen.has(id)) {
        scopeSeen.add(id);
        scopeItems.push({ id, role: 'user', kind: 'checkpoint-card',
          parentMessageId: messageNodeId, sourceKind: cardSourceKind,
          bytes: new TextEncoder().encode(textOf(content)),
          turnOrdinal: at.turn, stepOrdinal: at.step });
      }
    }
    // ADR-0079: the same message yields at most one reasoning item and one
    // arguments item per call it declares. Both name this message as parent and
    // stay out of `items`; `textOf` above keeps its result-only behavior, so the
    // message's own bytes never carry reasoning.
    if (role === 'assistant') {
      const reasoning = resendableReasoningOf(message);
      if (reasoning !== null) {
        const id = `dsh:${sessionId}:reasoning:${String(origin)}`;
        if (!scopeSeen.has(id)) {
          scopeSeen.add(id);
          scopeItems.push({ id, role: 'assistant', kind: 'assistant-reasoning',
            parentMessageId: messageNodeId,
            blockOrdinals: [...reasoning.blockOrdinals],
            bytes: new TextEncoder().encode(reasoning.text),
            turnOrdinal: at.turn, stepOrdinal: at.step });
        }
      }
      for (const callId of toolCallIds) {
        const declared = options.calls?.get(callId) ?? loggedCalls.get(callId) ?? null;
        const payload = argumentPayloadOf(declared?.arguments);
        // No string payload: the call is skipped by name. A re-rendered
        // structured value would be a body the context never held.
        if (payload === null) continue;
        const id = `dsh:${sessionId}:arguments:${callId}`;
        if (scopeSeen.has(id)) continue;
        scopeSeen.add(id);
        // The call's own pair when the log states one, so the node sits where
        // the call sits; the declaring message's pair is the fallback. On a
        // copied message the call row is the block's copy and carries the open
        // step's pair, so the origin's ordinal decides (ISSUE-691).
        const callAt = (origin === seq ? callOrdinalOf(declared, stepAt) : null) ?? at;
        // The `tool/call` row's own name and the target it named (ADR-0079).
        // Label metadata only: the node's bytes stay the verbatim payload, and
        // the live ask composes `write <target> arguments` from these.
        const callToolName = typeof declared?.name === 'string' && declared.name.length > 0
          ? declared.name : null;
        const callTarget = callToolName === null ? null
          : targetFromInput(callToolName, inputOf(declared?.arguments));
        scopeItems.push({ id, role: 'tool', kind: 'tool-call-arguments',
          callId, parentMessageId: messageNodeId,
          bytes: new TextEncoder().encode(payload),
          ...(callToolName === null ? {} : { toolName: callToolName }),
          ...(callTarget === null ? {} : { targetPath: callTarget.key }),
          turnOrdinal: callAt.turn, stepOrdinal: callAt.step });
      }
    }
    seqs.push(seq);
  }
  return { items, scopeItems, seqs, currentTurnOrdinal: turn, currentStepOrdinal: globalStep,
    completedThroughTurnOrdinal: Math.min(completedThrough, turn) };
}

/** The journal fields one published application records. */
function publishFields(sessionId: string, request: RacoonsApplicationRequest): Record<string, unknown> {
  return {
    sessionId,
    eventId: request.application.eventId,
    mode: request.application.mode,
    replacements: request.application.replacements.map((replacement) => ({
      nodeId: replacement.source.nodeId,
      sourceByteLength: replacement.source.byteLength,
      byteLength: replacement.bytes.length,
      text: new TextDecoder().decode(replacement.bytes),
      generatedRanges: replacement.generatedRanges,
      retainedCopies: replacement.retainedCopies,
      evidenceRecallId: replacement.evidenceRecallId,
    })),
    appendRecords: request.application.appendRecords.map((record) => ({
      recordId: record.recordId, byteLength: record.bytes.length,
      text: new TextDecoder().decode(record.bytes),
    })),
    archives: request.application.archives.map((archive) => ({
      ruleId: archive.ruleId, removalId: archive.removalId,
      operationKind: archive.operationKind, recallId: archive.recall.id,
      title: archive.title,
      sourceSha256: archive.recall.parts[0]?.source.sha256 ?? null,
      sourceNodeId: archive.recall.parts[0]?.source.nodeId ?? null,
      sourceByteLength: archive.recall.parts[0]?.source.byteLength ?? null,
      removedBytes: archive.recall.parts.reduce((sum, part) => sum + part.removedRanges
        .reduce((count, span) => count + span.range.endByteExclusive - span.range.startByte, 0), 0),
    })),
    sealedEpisodeIds: request.application.sealedEpisodeIds,
    applicationSha256: request.application.applicationSha256,
    intentId: request.intent.intentId,
  };
}

/**
 * Build the mount runtime: engine + adapter + port + per-session observation
 * state. Separated from `apply` so a test can exercise the whole seam against
 * a fake context and fake sessions with the real engine and adapter.
 *
 * The mount owns the two pieces of host state the seams need: the `tool/call`
 * facts (name and arguments, which a `tool/result` does not repeat) and the
 * queue of results waiting for the next `agent/pre-step`.
 */
export function createRacoonsMount(options: {
  readonly config: ResolvedRacoonsConfig;
  readonly storage: ResolvedRacoonsStorage;
  readonly openLedger?: RacoonsLedgerFactory;
  readonly journal?: RacoonsJournalSink;
  readonly clock?: Clock;
  /**
   * The host's model seam. Absent means the ask cannot run: the prune pass
   * journals `prune-off` with `no-llm-service` and keeps its L1 layer, which is
   * the truthful state of a mount without a model.
   */
  readonly llm?: DshLlmService;
  /** A fixed route, when the caller knows one; otherwise the host header decides. */
  readonly judgeRoute?: JudgeRoute;
  /**
   * The store of main's last dispatched request (ISSUE-026 chunk 3). The shipped
   * plugin fills it from its `llm/stream` observer; a test or a rig may inject
   * one it fills itself.
   */
  readonly mainWire?: MainWireCapture;
  /**
   * The in-memory hand-off of pending verdicts (ISSUE-693), the same map the
   * factory options carry for the `agent/request` listener: the pass fills it
   * after a tabled pass, the listener drains it. Absent, the pass fills nothing.
   */
  readonly rebuildHandoffs?: Map<string, RebuildHandoff>;
  /**
   * The host's own warning channel (`ctx.logger.warn`), when the plugin has one.
   * A storage open that will be retried is warned here as well as journaled, so
   * the operator sees the transient failure without reading the journal sink.
   */
  readonly warn?: (message: string) => void;
  /** Host session flush callback, invoked after T2/T3 splices. */
  readonly flush?: (session: DshMountSession) => Promise<void>;
  /**
   * Host message token estimator: T2/T3 splice pricing, and the price rows a
   * revert or content fix writes (ISSUE-1425). A test process passes one; the
   * loaded host meter wins whenever it resolves.
   */
  readonly estimateMessage?: (msg: unknown) => number;
  /**
   * ADR-0099: predict the host's own compaction at this pre-step, by the host's
   * rule and the host's configured values, using the host's own meter where it
   * is reachable. The mount calls it only when tier 2 is queued, after its own
   * boundary work and before the plugin's listener calls `next()`. Absent means
   * no prediction: the host compacts on its own and the hijack is named missing.
   */
  readonly hostCompaction?: (session: DshMountSession,
    fallback: HostCompactionFallback, signal?: AbortSignal) => Promise<HostCompactionPoint>;
  /**
   * ADR-0099 R-C: the host's deterministic tool-result pruner, reached through
   * `ctx.get("toolResultPruner")`. The hijack calls its `pruneSession` at the
   * point the host would compact, re-measures, and stands down when the
   * trimmed depth is under the host threshold. Absent means that host would
   * not prune either, so the hijack proceeds as today.
   */
  readonly hostToolResultPruner?: DshToolResultPruner;
  /**
   * ISSUE-1457: the host's optional deterministic tool-result pruner, read at each
   * qualifying hijack rather than once at the mount, so a service published after
   * the mount is still used. Absent falls back to the value fixed at the mount.
   */
  readonly hostToolResultPrunerOf?: () => DshToolResultPruner | undefined;
  /**
   * ISSUE-1201 / ADR-0114: the all-sessions defaults in force, read at the
   * boundary that is about to run. The plugin passes a reader over the config
   * row's live `sessionDefaults` reference; absent means nothing was saved and
   * every session follows the row config, as before ADR-0114.
   */
  readonly readDefaults?: () => SessionDefaults;
  /**
   * ISSUE-1375 / ADR-0140: the per-model record in force, read at the boundary
   * that is about to run. The plugin passes a reader over the config row's live
   * `modelSettings` reference; absent means the switch is off and every model
   * follows the chain from `policy.json` down.
   */
  readonly readModelSettings?: () => ModelSettings;
  /**
   * ISSUE-1375 / ADR-0140: a subagent's parent session id, as `subagent/start`
   * named it and until `subagent/end` clears it. Absent (or null) leaves the
   * override with nothing to inherit, and the child resolves by its own model.
   */
  readonly subagentParentOf?: (sessionId: string) => string | null;
}): RacoonsMount {
  const { storage } = options;
  // ISSUE-1395: the context window can change while the mount lives (a joined
  // apply adopts a new config row), so the resolved config is reassigned for
  // that one field. Every other field keeps the value this mount was built with.
  let config: ResolvedRacoonsConfig = options.config;
  const clock: Clock = options.clock ?? { nowMs: () => Date.now() };
  const readDefaults = options.readDefaults ?? (() => EMPTY_SESSION_DEFAULTS);
  const readModelSettingsRecord = options.readModelSettings ?? (() => EMPTY_MODEL_SETTINGS);
  const subagentParentOf = options.subagentParentOf ?? ((): string | null => null);
  const emit = options.journal ?? (() => {});
  const journal = (kind: RacoonsJournalKind, fields: Record<string, unknown>): void => {
    try {
      // ISSUE-899: the record's own kind and stamp are spread LAST, so a caller
      // field can never rename the record or restamp it.
      emit(Object.freeze({ ...fields, kind, atMs: clock.nowMs() }) as RacoonsJournalRecord);
    } catch { /* a journal sink must never alter engine outcomes */ }
  };
  /**
   * The host's warning channel, guarded (ISSUE-429): a throwing `warn` sink is
   * presentation, so it can neither skip the ask nor replace its outcome.
   */
  const safeWarn = (message: string): void => {
    try { options.warn?.(message); } catch { /* a warn sink must never change an outcome */ }
  };
  /**
   * ADR-0078 (ISSUE-611): a configured bar with no window source is a sizing
   * condition, never a mount-integrity failure. A resolved config can reach here
   * without passing through `resolvePluginConfig` (a direct caller or a test),
   * so the condition is named here once per mount, in the same
   * journal-and-continue shape as the route validation below. Nothing else
   * changes: the per-route `window-unresolved` line still names
   * `no-model-info-seam` at each boundary, the latch gate reads no window (so no
   * automatic pass is scheduled), and the apply leg refuses by name
   * (`no-window`) and keeps every unit. The window is never guessed (ADR-0071).
   */
  if (config.pruneThresholdTokens !== null && config.contextWindowTokens === null
      && typeof options.llm?.resolveModelInfo !== 'function') {
    journal('window-unresolved', {
      // `scope: 'mount'` separates this line from the per-route ones: no route
      // is known yet, so `provider`/`model` are null and the bar is named.
      scope: 'mount', provider: null, model: null,
      reason: 'no-model-info-seam',
      pruneThresholdTokens: config.pruneThresholdTokens,
      message: 'pruneThresholdTokens has no window source: the host exposes no '
        + 'llm.resolveModelInfo seam, so automatic cremations stay off and the '
        + 'manual pass reports no-window',
    });
  }
  /**
   * The configured route, validated and normalized ONCE at mount (ISSUE-427).
   * `routeConfigured` separates "no fixed route" (the host header decides) from
   * a configured blank pair, which means "off" and must not fall through to the
   * header. An invalid field is a typed refusal: one `route-invalid` line names
   * it and the mount runs as if no route were configured, never as if one were
   * guessed. The value handed to the ask lane is always a normalized route or
   * null, so the pass keeps its no-throw contract.
   */
  let fixedRoute: JudgeRoute | null = null;
  const routeConfigured = options.judgeRoute !== undefined;
  if (routeConfigured) {
    try {
      fixedRoute = normalizeJudgeRoute(options.judgeRoute);
    } catch (error) {
      if (!(error instanceof JudgeRouteError)) throw error;
      journal('route-invalid', { field: error.field, code: error.code, message: error.message });
    }
  }
  const resolveRoute = (host: DshMountSession | null | undefined): JudgeRoute | null =>
    routeConfigured ? fixedRoute : judgeRouteOf(host);
  const sessions = new Map<string, RacoonsSessionEntry>();
  /**
   * The resolution slice owns the one host model-info store and the floor it
   * re-derives at every boundary (ISSUE-432, ADR-0071, ADR-0139). The config
   * is read through because a joined apply replaces it (ISSUE-1395).
   */
  const windowResolution = createWindowResolution({
    config: () => config,
    journal,
    llm: options.llm,
    resolveRoute,
    engineConfig,
    sessions,
    targetOf: (sessionId) => targets.get(sessionId),
    applyBoundaryPolicy,
  });
  const {
    modelWindows, modelDefaultMaxTokens, storedWindowOf, storedCompletionDefaultOf,
    refreshModelParameters,
    refreshBoundaryWindow, resolveModelDefault, applyResolvedWindow, askWindowOnce,
    takeStoredWindow, modelDefaultKeyOf,
  } = windowResolution;
  /**
   * ISSUE-886: the mtime-cached per-session policy reader. The mount owns the
   * cache; the boundary and the HTTP route both read through it, so a changed
   * `policy.json` is seen by the next stat.
   */
  const policyStore = new SessionPolicyStore();
  function readSessionPolicy(sessionId: string): SessionPolicy {
    if (storage.root === undefined) throw new SessionPolicyUnavailable();
    return policyStore.read(storage.root, sessionId);
  }
  function writeSessionPolicy(sessionId: string, policy: SessionPolicy | null): void {
    if (storage.root === undefined) throw new SessionPolicyUnavailable();
    if (policy === null) policyStore.clear(storage.root, sessionId);
    else policyStore.write(storage.root, sessionId, policy);
  }
  /**
   * ISSUE-1379 / ISSUE-1381 / S-4 owner ruling: a stored setting that is no
   * longer valid for the window in force is reset to its default, alone. The
   * reset is written back so the next read agrees, and the plain words wait for
   * the first popover open (the route consumes them there). A valid value is
   * never touched.
   */
  const pendingSettingsResets = new Map<string, string[]>();
  function noteSettingsReset(sessionId: string, resets: readonly PolicyReset[]): void {
    if (resets.length === 0) return;
    let queued = pendingSettingsResets.get(sessionId);
    if (queued === undefined) {
      queued = [];
      pendingSettingsResets.set(sessionId, queued);
    }
    for (const reset of resets) {
      if (!queued.includes(reset.message)) queued.push(reset.message);
    }
  }
  function settingsResetsFor(sessionId: string, consume: boolean): readonly string[] {
    const queued = pendingSettingsResets.get(sessionId) ?? [];
    if (consume && queued.length > 0) pendingSettingsResets.delete(sessionId);
    return [...queued];
  }
  /**
   * Read one session's overrides as the window in force allows them. A stale
   * share below 10% or a bar above/below the window is reset on its own; every
   * other value in the same file stays in force (ISSUE-1379, S-4). A read-only
   * failure keeps the stored policy rather than inventing a reset.
   */
  function readSessionPolicyForWindow(sessionId: string,
    windowTokens: number | null): SessionPolicy {
    if (storage.root === undefined) throw new SessionPolicyUnavailable();
    const stored = policyStore.readDetailed(storage.root, sessionId);
    const repaired = repairSessionPolicyForWindow(stored.policy, windowTokens);
    const resets = [...stored.resets, ...repaired.resets];
    if (resets.length === 0) return repaired.policy;
    noteSettingsReset(sessionId, resets);
    try {
      if (isEmptySessionPolicy(repaired.policy)) writeSessionPolicy(sessionId, null);
      else writeSessionPolicy(sessionId, repaired.policy);
    } catch (error) {
      // The reset still answers this boundary; a file that cannot be rewritten
      // is named and retried at the next read, never turned into a crash.
      safeWarn(`could not write reset settings for ${sessionId}: ${messageOf(error)}`);
    }
    return repaired.policy;
  }
  /**
   * Apply one session's stored overrides to the latch for the boundary that is
   * about to run (ISSUE-886). Called AFTER the window refresh, so a ratio is
   * computed against the window in force and a model switch moves the bar
   * (ADR-0071). A missing or unreadable file restores the configured rules;
   * neither path touches the latch's counters or baseline.
   */
  /** Sessions whose model-settings refusal was already named (ISSUE-1375). */
  const modelSettingsRefused = new Set<string>();
  /**
   * A refused model size keeps its own mark: an earlier named failure in the
   * same session must not silence the size's row (ISSUE-1375 review).
   */
  const modelSettingsSizeRefused = new Set<string>();
  /** The `provider/model` key one live session runs, or null while unknown. */
  function modelKeyOf(sessionId: string): string | null {
    const live = sessions.get(sessionId);
    if (live === undefined || live.windowProvider === null || live.windowModel === null) {
      return null;
    }
    return `${live.windowProvider}/${live.windowModel}`;
  }
  function applyBoundaryPolicy(entry: RacoonsSessionEntry): void {
    revalidateRestoredBaseline(entry);
    // ISSUE-1375 / ADR-0140 decision 6: one resolving function, the model key
    // the window refresh just resolved, and the parent's settings only when the
    // override is on and `subagent/start` named a parent. The child's own window
    // is the one every share resolves against.
    const record = readModelSettingsRecord();
    const parentId = record.subagentsInheritParent ? subagentParentOf(entry.sessionId) : null;
    /**
     * ADR-0140 decision 5: a size above the window drops that size alone. The
     * entry's off switch stays in force, and the refusal is named once per
     * session in the journal, never clamped.
     */
    const refused = (message: string): void => {
      if (modelSettingsSizeRefused.has(entry.sessionId)) return;
      modelSettingsSizeRefused.add(entry.sessionId);
      safeWarn(message);
      journal('model-settings-refused', { sessionId: entry.sessionId,
        model: entry.windowProvider !== null && entry.windowModel !== null
          ? `${entry.windowProvider}/${entry.windowModel}` : null,
        window: entry.windowTokens, message });
    };
    try {
      const parent = parentId === null ? null : {
        policy: readSessionPolicy(parentId), modelKey: modelKeyOf(parentId) };
      entry.pruneTrigger.applySessionPolicy(boundarySettingsOf({
        session: {
          policy: readSessionPolicyForWindow(entry.sessionId, entry.windowTokens),
          modelKey: entry.windowProvider !== null && entry.windowModel !== null
            ? `${entry.windowProvider}/${entry.windowModel}` : null,
        },
        parent,
        windowTokens: entry.windowTokens,
        defaults: readDefaults(),
        modelSettings: record,
      }, refused));
    } catch (error) {
      // Not a refused size: another read failed, so the boundary keeps running
      // on the configured chain and the failure is named once per session.
      if (!modelSettingsRefused.has(entry.sessionId)) {
        modelSettingsRefused.add(entry.sessionId);
        safeWarn(messageOf(error));
      }
      entry.pruneTrigger.applySessionPolicy(null);
    }
  }
  /**
   * ISSUE-1377 (survey fault 5): a baseline restored from disk may name the
   * window and model it was measured under. This is the one place a boundary
   * rechecks that pair against the window just resolved: a known, different
   * window or model re-arms the latch from the next reading instead of judging
   * an out-of-scale number against the new lines. A stamp that names no window
   * is not a change (a file written before the stamp carries no claim to
   * judge), so that baseline restores under the rule it was written with. The
   * stamp is spent either way.
   */
  function revalidateRestoredBaseline(entry: RacoonsSessionEntry): void {
    const stamp = entry.latchWindowStamp;
    if (stamp === null || entry.windowTokens === null) return;
    entry.latchWindowStamp = null;
    if (!baselineStampChanged(stamp, entry.windowTokens, entry.windowModel)) return;
    entry.pruneTrigger.noteColdBoundary();
    journal('baseline-window-changed', { sessionId: entry.sessionId,
      fromWindow: stamp.windowTokens, toWindow: entry.windowTokens,
      fromModel: stamp.model, toModel: entry.windowModel });
  }
  /**
   * First opens still in flight per session id (ISSUE-500). The session map is
   * populated only after the ledger open and the engine build complete, so two
   * concurrent first-use boundaries for one id (an ask and a direct `runPrune`,
   * both allowed by `boundaries`) would both pass the `sessions.get` check and
   * build a second engine/port/ledger; the second `sessions.set` would orphan
   * the first entry — its ledger never closed, its boundary applying through a
   * detached port. Each first open publishes its promise here, so a concurrent
   * boundary awaits the same entry instead. A failed open rejects every waiter
   * before any state is installed and leaves nothing to await, so the next
   * boundary retries. No cap, no timeout (standing rule 7 / ADR-0060).
   */
  const openingSessions = new Map<string, Promise<RacoonsSessionEntry>>();
  const calls = new Map<string, Map<string, CallFacts>>();
  /**
   * Sessions a `/cremate` user message named (ISSUE-022 chunk 5). `session/event`
   * may not append, so the trigger is only remembered here; the pass itself runs
   * at the next `agent/pre-step`, which is already the at-rest boundary.
   */
  const pruneRequests = new Set<string>();

  /**
   * Sessions with a pass in progress, whichever trigger started it (ISSUE-545).
   * A second command or typed request reports busy instead of queueing another
   * pass behind the one already running.
   */
  const passRunning = new Set<string>();
  /** Per-step dedup key for tiered T2/T3 splices so a retried pre-step never splices twice. */
  const tieredSplicedSteps = new Map<string, string>();
  /**
   * ADR-0099: sessions whose undetectable hijack point was journaled once. The
   * host compacts on its own from then on; the line names why the queue
   * could not be served, instead of one line per boundary.
   */
  const hijackFallbackJournaled = new Set<string>();
/** ISSUE-1372 / ADR-0133: sessions whose unknown window was named once. */
const hijackWindowJournaled = new Set<string>();
/** ISSUE-1372 / ADR-0133: the open host compaction each session already named. */
const hijackLockJournaled = new Map<string, number>();
  /**
   * The typed request and command-request slice (ISSUE-947, ISSUE-1127,
   * ISSUE-535, ISSUE-545). The per-mount captures and command waits live in
   * the slice; the request sets and target derivation stay here and are
   * handed in, as the process-wide capture registry is shared with peers.
   */
  const typedRequests = createTypedRequests({
    storage,
    journal,
    pruneRequests,
    passRunning,
    deriveTarget,
    targetOf: (sessionId) => targets.get(sessionId),
  });
  const {
    capturedTypedRequests, cremateRequests, requestPrune, beginCremate, claimCremate,
    cancelCremate, abandonCremateWaits, takeCremate, settleCremate, cremateRequestOf,
    failCremateTurn, durableTargetOf, readTypedPruneRequestTellingRefusal,
    isCapturedTypedRequest, typedClearKey, oweTypedClear, oweUnreadTypedClear,
    endingCondemnsRecord, retryOwedTypedClears,
  } = typedRequests;
  /**
   * Main's last dispatched request per session (ISSUE-026 chunk 3, ADR-0010).
   * Filled by the `llm/stream` observer at the only point this package can see
   * an outgoing request; the prune pass reads it. Empty means the host exposed
   * no waterfall: the pass then fails open with `no-seed`.
   */
  const mainWire: MainWireCapture = options.mainWire ?? createMainWireCapture();
  const counters = { preSteps: 0, publications: 0 };
  /** Sessions already journaled `storage-unavailable`; the line is written once. */
  const unavailable = new Set<string>();
  /** Durable-open failures so far per session; the retry is bounded by `STORAGE_OPEN_ATTEMPTS`. */
  const openFailures = new Map<string, number>();
  /** Sessions whose effective per-session paths were journaled; one `storage-plan` each. */
  const planned = new Set<string>();
  /**
   * Each session's durable target, resolved once at its entry (ISSUE-022 chunk
   * 6). The prune round store writes beside the same `ledger.sqlite`; a session
   * with no durable plan (in-memory tests, or a refused id) has no entry here,
   * and its round stays in-process.
   */
  const targets = new Map<string, ResolvedRacoonsStorage>();
  /**
   * In-flight session-end evictions (ISSUE-377), so a second `endSession` call
   * for the SAME open entry coalesces with the first instead of racing its
   * ledger close. Each registration carries the entry its end owns (ISSUE-452):
   * after a reopen the mapped entry is a new life, so its `session/end` starts
   * its own release instead of being swallowed by the old end. The registry is
   * a SET per id (ISSUE-473, as `boundaries` is): two ends that legitimately do
   * not coalesce are both registered and both drained, so a later registration
   * can never drop an end that is still parked inside `ledger.close()`. Each
   * registration removes only itself when its eviction settles; this map holds
   * only live work.
   */
  const endings = new Map<string, Set<SessionEnding>>();
  /**
   * In-flight boundary work per session (ISSUE-397, ISSUE-401), so `endSession`
   * can wait out every running `runStep`/`runTurnEnd`/`runPrune` before
   * releasing: a settled boundary must never requeue buffers for an ended
   * session or reopen its released entry through the tail prune. EVERY boundary
   * registers its own promise, so a second concurrent boundary (a direct
   * `runPrune` overlapping an in-flight ask) cannot escape the drain; a promise
   * that settles removes only its own registration, whatever order the
   * boundaries settle in. This tracks work, not permission: reopen-after-end
   * stays free (ISSUE-374). No cap, no timeout (standing rule 7 / ADR-0060).
   */
  const boundaries = new Map<string, Set<Promise<unknown>>>();
  /**
   * Set once `close()` starts (ISSUE-416). The shutdown drains, flushes and
   * releases, and a pre-step or turn-end delivered during those awaits must
   * neither transform a still-mapped entry whose ledger close is next nor
   * re-open a released session's ledger. `sessionFor` refuses from here on;
   * work already in flight holds its entry and settles through the drain.
   */
  let closing = false;
  /**
   * The token estimate every boundary reads (ISSUE-022 chunk 6): the same four
   * bytes-per-token heuristic the engine's own meter uses, kept here as an
   * estimate-only instance so the trigger and the engine cannot disagree about
   * how full the session is. The trigger adds main's captured system+tools
   * prefix to it (ADR-0009 §Amendment 2026-10-24); this meter itself only
   * measures bytes it is handed. It records no usage observations.
   */
  const estimateMeter = new Meter(new CharHeuristicTokenMeter());

  /**
   * Journal the final refusal and return the wallet that refuses every call
   * (ADR-0013 ruling 4). `storage-unavailable` is written once per session.
   */
  function refuseStorage(sessionId: string, failure: {
    readonly code: string; readonly path: string | null; readonly message: string;
    readonly storagePath: string;
  }): Ledger {
    if (!unavailable.has(sessionId)) {
      unavailable.add(sessionId);
      // ADR-0013 ruling 8: runtime evidence comes from inside the mount.
      journal('storage-unavailable', { sessionId, code: failure.code, path: failure.path,
        node: process.version, storage: failure.storagePath, message: failure.message });
    }
    return createRefusingLedger({ code: failure.code, path: failure.path, message: failure.message });
  }

  /**
   * Open this session's ledger, or install a refusing one (ADR-0013 ruling 4,
   * ISSUE-004 chunk 4). Only the adapter's own open is wrapped: a host-supplied
   * `openLedger` belongs to the host, so its failure stays the host's.
   *
   * A transient failure is retried at the next boundary instead of degrading
   * the mount for its whole lifetime (critic fix P2#4): the first failure
   * journals `storage-retry`, warns, and throws `RacoonsStorageRetryError` so
   * this pre-step is skipped; the next `sessionFor` call (next pre-step,
   * turn-end or prune) tries the real open again. Only a second failure
   * installs the refusing ledger and journals `storage-unavailable` once. A
   * successful retry journals `storage-recovered`. Neither line repeats.
   */
  async function openOrRefuse(target: ResolvedRacoonsStorage,
    sessionId: string): Promise<Ledger> {
    if (options.openLedger !== undefined) return options.openLedger(sessionId);
    try {
      const ledger = await openLedger(target, clock);
      const failures = openFailures.get(sessionId) ?? 0;
      if (failures > 0) {
        openFailures.delete(sessionId);
        journal('storage-recovered', { sessionId, attempts: failures, node: process.version,
          storage: target.databasePath });
      }
      return ledger;
    } catch (error) {
      const code = error instanceof RacoonsStorageError ? error.code : 'unexpected';
      const path = error instanceof RacoonsStorageError ? error.path : target.databasePath;
      const message = error instanceof Error ? error.message : String(error);
      const failures = (openFailures.get(sessionId) ?? 0) + 1;
      openFailures.set(sessionId, failures);
      if (failures < STORAGE_OPEN_ATTEMPTS) {
        journal('storage-retry', { sessionId, attempt: failures,
          attempts: STORAGE_OPEN_ATTEMPTS, code, path, node: process.version,
          storage: target.databasePath, message });
        safeWarn(`storage open failed (${code} at ${path ?? target.databasePath});`
          + ` retrying at the next step boundary: ${message}`);
        throw new RacoonsStorageRetryError(sessionId, failures, { code, path, message });
      }
      return refuseStorage(sessionId, { code, path, message,
        storagePath: target.databasePath });
    }
  }

  /**
   * This session's own durable target, or the typed refusal when the id cannot
   * be a directory name. An unsafe id goes through the same refusal path as a
   * failed open (critic fix P3#8): a refusing ledger plus one journal line,
   * never a throw into the host's retry loop — a retry cannot fix the id.
   */
  function deriveTarget(sessionId: string):
  { readonly target: ResolvedRacoonsStorage } | { readonly refusal: {
    readonly code: string; readonly path: string | null; readonly message: string;
    readonly storagePath: string;
  } } {
    if (storage.root === undefined) return { target: storage };
    try {
      return { target: resolveSessionStorage(storage.root, sessionId) };
    } catch (error) {
      const refusal = error instanceof RacoonsStorageError ? error : null;
      return { refusal: {
        code: refusal?.code ?? 'invalid-session-id',
        path: refusal?.path ?? sessionId,
        message: error instanceof Error ? error.message : String(error),
        // No per-session plan exists (the id is the fault), so the line names
        // the durable root rather than an unrefined `<sessionId>` layout.
        storagePath: storage.root,
      } };
    }
  }

  /**
   * Adopt one boundary's host on an already-open entry (ISSUE-432). The seam and
   * the recall boundary were closed over the entry-opening host; rebuilding both
   * from the host this boundary was handed keeps a later mount or a second
   * boundary from being served the old host. A boundary that had to await
   * another's first open (ISSUE-500) takes this same path once the entry exists.
   */
  function adoptBoundaryHost(entry: RacoonsSessionEntry, host?: DshMountSession): void {
    if (host !== undefined) {
      entry.host = host;
      // The entry's own copy map rides along (ISSUE-820): the seam and the
      // transcript must name a landed copy by the same node.
      const nextSeam = revertSessionFromHost(host, entry.copyOriginBySeq,
        options.estimateMessage);
      const nextRoot = typeof host.header?.cwd === 'string' && host.header.cwd.length > 0
        ? host.header.cwd : undefined;
      entry.port.updateHostSeams(nextSeam, nextRoot);
    }
    // ISSUE-432: the route may have changed under the same session id.
    refreshModelParameters(entry);
  }

  /**
   * The per-session entry, opened on first use. Concurrent first uses of one id
   * share one in-flight open (ISSUE-500): the second boundary awaits the first's
   * promise instead of passing the not-yet-populated `sessions` map and building
   * a second engine/port/ledger. The map holds live work only; a settled open
   * removes its own registration whatever the outcome.
   */
  async function sessionFor(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry> {
    // ISSUE-416: once close() starts, no new session work. A still-mapped entry's
    // ledger close may be next in the release loop, and a released session must
    // not re-open. Work already in flight holds its entry and never re-enters
    // here (the step's tail prune is handed its caller's entry), so the refusal
    // cannot abandon a drained boundary.
    if (closing) throw new RacoonsClosingError(sessionId);
    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      adoptBoundaryHost(existing, host);
      return existing;
    }
    const inFlight = openingSessions.get(sessionId);
    if (inFlight !== undefined) {
      // ADR-0104: the shared open keeps the signal its creator gave it (a
      // first open without one is not retrofitted). A waiter that carries a
      // host signal still must not hang past that signal's abort: it stops
      // waiting by name, while the creator's open runs on.
      const shared = await awaitSharedOpen(inFlight, signal);
      adoptBoundaryHost(shared, host);
      return shared;
    }
    const first = openSession(sessionId, host, signal);
    openingSessions.set(sessionId, first);
    try {
      return await first;
    } finally {
      openingSessions.delete(sessionId);
    }
  }

  /**
   * The one slow path: this session's engine, port and ledger, built and
   * installed under the `sessionFor` registration that precedes it.
   */
  async function openSession(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry> {
    const ownedLedger = options.openLedger === undefined;
    // ADR-0013: a durable plan carries `root`; it becomes this session's own
    // `sessions/<id>/ledger.sqlite` + `blobs/`. `':memory:'` opens the pair.
    // An unsafe id is refused here, through the same refusing ledger a failed
    // open installs (critic fix P3#8) — a retry can never fix the id.
    const derived = deriveTarget(sessionId);
    if ('target' in derived && storage.root !== undefined && !planned.has(sessionId)) {
      planned.add(sessionId);
      // The EFFECTIVE refined plan, journaled where the refinement happens
      // (critic fix P3#10): the mount line must never carry `<sessionId>`.
      journal('storage-plan', { sessionId, databasePath: derived.target.databasePath,
        blobRoot: derived.target.blobRoot, node: process.version });
    }
    const ledger = 'refusal' in derived
      ? refuseStorage(sessionId, derived.refusal)
      : await openOrRefuse(derived.target, sessionId);
    // A retryable open failure throws `RacoonsStorageRetryError` out of here
    // before any state is installed: the caller's next boundary retries, and no
    // half-built entry is ever visible to `sessions`.
    // ADR-0020 Decision 3 / ISSUE-058 item 2: the size floor is resolved here
    // because the model id reaches this package and never core. An explicit
    // `floorBytes` wins for every model; otherwise the route's model picks its
    // table entry (`floorForModel`), and a mount with no route falls back to the
    // measured default. The entry carries the number AND the provider/model it
    // came from (ISSUE-432); `refreshModelParameters` re-derives both at every
    // boundary, so a mid-session switch is not left on the old model's floor.
    const openingRoute = resolveRoute(host);
    const floorBytes = config.floorBytes
      ?? floorForModel(openingRoute?.model);
    const publications: unknown[] = [];
    let latestRequest: RacoonsApplicationRequest | null = null;
    const pendingAppends: RacoonsApplicationRequest[] = [];
    // The workspace root the recall source lane may read inside (ISSUE-053;
    // PRD §6.7). It is the host's own `header.cwd`, which dsh validates
    // absolute; a fake or older host that names none leaves the port with no
    // boundary, so a ledger miss stays `not-found`.
    const workspaceRoot = typeof host?.header?.cwd === 'string' && host.header.cwd.length > 0
      ? host.header.cwd : undefined;
    // This session's durable target, resolved before the port exists so the
    // publish callback can persist the pending-append intent at commit
    // (ISSUE-374). `':memory:'` (tests) and a refused id have no target: their
    // queue stays in-process, exactly the ISSUE-342 behaviour.
    const durable = 'target' in derived && derived.target.databasePath !== ':memory:'
      ? derived.target : null;
    // The copies this session's blocks landed: each landed copy's seq mapped to
    // the seq of the node it copied (ISSUE-691), read back from the finish rows
    // at open (ISSUE-743) and written by each landing block before its rows.
    // ONE map serves the transcript fold and the revert seam, so a copy has one
    // node id in both; with two, the port refused every apply after a block as
    // `stale-revision` (ISSUE-820).
    // The session's rebuild rows are read once here: the copy map reads them,
    // and the engine-row backfill below (ISSUE-817) reads them after the receipts.
    const rebuildRows: readonly RebuildRowRead[] = durable === null
      ? [] : readRebuildRows(durable, 0, journal, sessionId);
    const copyOriginBySeq: Map<number, number> = rebuildOriginMapOf(rebuildRows);
    // ISSUE-024: the revert seam is derived from the live host session, never
    // from a config flag, so `revertHistory` below can only be true when one
    // exists (ISSUE-010's capability-truth law). The seam closes over the host
    // object and reads its surface at apply time, so a later host mutation is
    // seen; only a mount that opens with no host stays revert-less for good.
    const seam = revertSessionFromHost(host, copyOriginBySeq, options.estimateMessage);
    // ISSUE-422: a fork/clone is the third case beside fresh and restart. The
    // host announces no fork event in the seam this mount reads, so the in-repo
    // identity is the durable state's own install record: state that names a
    // DIFFERENT session is a parent's copy carried to a child id. The child
    // inherits history the parent already settled, so it must not replay it,
    // re-ask it or apply the parent's owed work. State written before the
    // `sessionId` field existed reads as this session's own (a restart).
    const priorInstall: DurableInstall | null = durable === null
      ? null : readInstall(durable, journal, sessionId);
    const forkFrom = priorInstall !== null && priorInstall.sessionId !== undefined
      && priorInstall.sessionId !== sessionId ? priorInstall.sessionId : null;
    const forked = forkFrom !== null;
    // ISSUE-771: the batch a pass wrote as a durable fact before this process
    // started comes back into the hand-off map here, so the first request still
    // lands it. The fact names the session that built it, so a fork's copy of
    // the parent's fact reads as absent; a mount that finds no fact seeds
    // nothing, and the listener still writes nothing when the map is empty —
    // the fail-open state ADR-0086 names. A batch the caller already holds for
    // this session stays as given.
    if (durable !== null && options.rebuildHandoffs !== undefined
      && !options.rebuildHandoffs.has(sessionId)) {
      const handoffFact = readRebuildHandoff(durable, journal, sessionId);
      if (handoffFact !== null) {
        options.rebuildHandoffs.set(sessionId, handoffOfFact(handoffFact));
      }
    }
    // ISSUE-477 / ISSUE-478: the inherited-set proof and pending-clear marker in
    // their own file, so they survive the install identity's own failed write.
    // A record that names another session is the copied parent's and never
    // answers for this child.
    const priorPreinstall: DurablePreinstallRecord | null = durable === null
      ? null : readPreinstallRecord(durable);
    const ownPreinstall = priorPreinstall !== null && priorPreinstall.sessionId === sessionId
      ? priorPreinstall : null;
    // ISSUE-417: applied receipts a previous process minted. They let this
    // mount's `lookupReceipt` resolve a prepared ledger row the previous process
    // landed, so recovery does not read `unknown` and block forever. A fork
    // reads them too (ISSUE-438, ADR-0064): the copied ledger is the child's
    // record, and these receipts describe host writes on the inherited surface,
    // so they are valid answers for that ledger.
    const durableReceipts = durable === null ? [] : readDurableReceipts(durable, journal, sessionId);
    // ISSUE-436: a receipt whose intent the ledger already records as `applied`
    // is superseded crash-window state. Collect it at mount so a file written
    // before this fix shrinks too; the ledger, not the copy, is the record of
    // record (ADR-0015).
    const receiptsInForce = durable === null || durableReceipts.length === 0
      ? durableReceipts
      : await collectSettledReceipts(durable, durableReceipts, ledger, journal, sessionId);
    if (receiptsInForce.length > 0) {
      journal('receipts-resumed', { sessionId, count: receiptsInForce.length });
    }
    // ADR-0064 decision 2 (ISSUE-956): seed before judging — the receipts above
    // are in force now — then close this session's own prepared row that still
    // has no provable receipt exactly once, before the first pass can read
    // `ledgerStanddown`. A row a crash left behind must not make the session
    // inert for good; a row this process writes later is never seen here. The
    // step runs before the rebuild-row backfill below, so a row the open is
    // about to write for an already-landed block is never mistaken for an
    // orphan. The stored rebuild is the lane's exception: its open begin row is
    // its own durable record, and its repair at `agent/request` completes or
    // abandons the intent, so the settle step leaves those intents alone.
    const liveRebuildIntents = new Set(rebuildRows
      .filter(row => row.open).map(row => row.begin.intentId));
    await settlePreparedIntents({ sessionId, ledger, receipts: receiptsInForce,
      liveRebuildIntents, journal });
    // ISSUE-817: a block that landed before the ISSUE-812 fix left its applied
    // intent without the engine's own `prepared` row, and every pass after it
    // answered `recovery-pending`. The open writes that row once, before the
    // engine is built, so the first pass after the reopen runs. A row the
    // ledger already holds is left alone, so a ledger the fixed code wrote gains
    // nothing; a row that cannot be written is named and the next open retries.
    if (durable !== null) {
      await backfillRebuildEngineRows({ sessionId, storage: durable, ledger, clock, journal },
        rebuildRows.map(row => row.begin));
    }
    const port = createDshPort({ sessionId, clock,
      ...(seam === null ? {} : { revert: seam }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      // ISSUE-417: a previous process's applied receipts come back from the
      // mount's durable state, and every receipt this process mints is written
      // there at the host write, so a prepared ledger row can be resolved after
      // an unload instead of blocking recovery as `unknown` forever.
      ...(durable === null ? {} : {
        receipts: receiptsInForce,
        persistReceipt: (receipt: ApplyReceipt) => {
          writeDurableReceipt(durable, receipt, journal, sessionId);
        },
      }),
      publish: (request) => {
        const owned = request as unknown as RacoonsApplicationRequest;
        latestRequest = owned;
        // The port committed this append; queue it for the host publication a
        // boundary flushes (ISSUE-342). A failed publishAppend leaves it queued
        // so the next boundary retries rather than losing the records.
        pendingAppends.push(owned);
        // The intent is durable BEFORE the receipt commits (ISSUE-374): a
        // process death before the flush leaves a record the remount replays.
        if (durable !== null) {
          writePendingAppends(durable, durableAppendsOf(pendingAppends), journal, sessionId);
        }
        try { publications.push(structuredClone(request)); }
        catch { publications.push(request); }
        counters.publications += 1;
        journal('publish', publishFields(sessionId, owned));
      } });
    const capabilities = createDshCapabilities(seam !== null);
    // The seam is a capability; a *removal* needs no cache watermark. ADR-0012:
    // removal applies unconditionally, and an unknown cache has no fresh-zone
    // floor (`computeFreshZone` starts at 0), so the guard never refuses a cut
    // merely for being below a watermark. Only a real warm watermark can refuse
    // `cut-below-watermark`. The mount cannot derive one from dsh yet, so it
    // states the cache as `unknown` and lets the guard apply (ISSUE-024).
    // ISSUE-615: the mode this session runs in, so a run log always says whether
    // the verdict batch removes or only records. `record-only` stops the batch's
    // apply leg alone; the proof rules still apply on the at-rest pass, and the
    // mount's startup warn says the same sentence once.
    journal('capabilities', { sessionId, revertHistory: capabilities.revertHistory,
      floorBytes, enforcement: config.enforcement,
      reason: seam === null ? 'no-host-revert-seam' : 'host-session',
      cacheState: 'unknown' });
    // One config object per session, carrying this session's resolved floor, so
    // the engine and the default rules cannot read two different numbers.
    const sessionConfig = engineConfig(config, floorBytes);
    const engine = await RacoonsEngine.open({
      sessionId,
      capabilities: { ...capabilities },
      config: sessionConfig,
      clock,
      meter: new Meter(new CharHeuristicTokenMeter()),
      ledger,
      rules: createDefaultRules(sessionConfig) as readonly Rule[],
      port,
      onTelemetry: (event) => {
        journal('telemetry', { sessionId, event });
      },
    });
    // The manual forget queue (PRD §6.2; ISSUE-045 chunk D2). A `forget` tool
    // call resolves its request against the live snapshot and lands here; the
    // step and turn-end boundaries drain it through `applyForget`, so a forget
    // applies at the same seam every other removal does and never from inside a
    // host callback (which forbids appends). The queue is per session and lives
    // on the entry, so a second session can never apply another's request.
    // ISSUE-417: a request the tool answered "scheduled" for is written to the
    // durable mount state BEFORE that answer leaves, and a remount re-queues it
    // here, so an unload between the answer and the drain can never lose it.
    const pendingForgets: DshForgetScheduled[] = durable === null || forked ? []
      : readPendingForgets(durable, journal, sessionId).map(forgetFromDurable);
    if (pendingForgets.length > 0) {
      journal('forget-recovered', { sessionId, count: pendingForgets.length });
    }
    const adapter = createDshAdapter({ engine, port, clock,
      onForget: decision => {
        pendingForgets.push(decision);
        // The tool answers only after this write lands. A failed write rolls the
        // in-memory push back and throws, and the adapter refuses by name rather
        // than accept a request no remount could replay.
        if (durable !== null
          && !writePendingForgets(durable, pendingForgets.map(durableForgetOf), journal, sessionId)) {
          pendingForgets.pop();
          journal('forget-persist-error', { sessionId, eventId: decision.eventId,
            pending: pendingForgets.length });
          throw new Error('the queued forget could not be made durable');
        }
      },
      ...(seam === null ? {} : { revert: seam }) });
    // The round the last process completed, read back from this session's own
    // directory (ISSUE-022 chunk 6). `':memory:'` answers 0, so tests keep the
    // old per-process behaviour unless they opt into a durable root.
    if (durable !== null) targets.set(sessionId, durable);
    // ISSUE-414: the install boundary. Durable mount state that already exists
    // means this session's state is ours — a restart, and recovery runs exactly
    // as before. No durable state at all means this mount is being installed
    // into a session that may already hold history: it records the tool-result
    // node ids already on that surface as the install's inherited set. That set
    // is durable identity evidence for a later fork/clone mount (ISSUE-422,
    // ISSUE-477, ISSUE-478); it is NOT an eligibility gate. A result it names is
    // tableable and removable by a later pass exactly like a result this mount
    // observes land. An in-memory session has no durable state to read, so it
    // keeps the pre-414 behaviour (recover).
    let installGeneration: number | null = null;
    let preInstallNodeIds: ReadonlySet<string> = new Set<string>();
    let installBoundary: RacoonsSessionEntry['installBoundary'] = 'none';
    let retryInstallIdentity: (() => void) | null = null;
    let forkClearPending = false;
    // ISSUE-475: a latch the mount-time snapshot did not hold but the live file
    // did is the child's (or a peer's); the clear writes it back and the mount
    // adopts it once the clear lands, so the next boundary's latch write does
    // not publish the fresh in-memory latch over it.
    let keptForkTrigger: StoredTriggerState | null = null;
    let forkClearLanded = false;
    // ISSUE-1058: whether the recovery's append leg must wait for a fork clear.
    let forkClearOwed = false;
    let forkReborn = false;
    let recoveredFromLedger = false;
    if (durable !== null) {
      // ISSUE-437 / ISSUE-456 / ISSUE-457 / ISSUE-475: the copied durable state
      // still names the parent's owed work and the parent's round history.
      // Skipping the reads is not removing the facts, and the child's next
      // mount would be a restart that replays or inherits them as its own.
      // ISSUE-475: the inherited facts are captured ONCE, at mount. A retry
      // clears only what that snapshot still finds, so anything the child wrote
      // after mount (its own round, first-ask flag, accepted forget or append)
      // is never dropped and never reported as the parent's. Each clear's
      // result is read:
      // the drop line counts only facts whose write returned true, a failed
      // clear is named beside its file and count, and the fork withholds the
      // child's install identity until every fact is gone, so the next mount is
      // still a fork and never replays them. A failed count is retried at the
      // next boundary (no new cap; ADR-0060).
      interface ForkFactsSnapshot {
        readonly forgets: readonly DurableForget[];
        readonly appends: readonly DurableAppendRecord[];
        readonly round: number;
        readonly trigger: PruneWindowTriggerState | null;
        readonly tableAskFired: boolean;
        /** ADR-0101: the parent's T1 keeps, which a fork starts without (ISSUE-994). */
        readonly keptUnits: readonly T1KeptUnit[];
        /** ISSUE-1027 / ISSUE-1074: the parent's pending typed `/cremate`, unless the
         * record names this session (the child's own pre-mount write). */
        readonly typedPruneRequest: DurableTypedRequest | null;
        /** ISSUE-572: the header read was refused; the fact is owed, not absent. */
        readonly headerRefused: boolean;
      }
      let forkFacts: ForkFactsSnapshot | null = null;
      const captureForkFacts = (): ForkFactsSnapshot => {
        const header = readPruneHeaderFacts(durable, journal, sessionId);
        return {
          forgets: readPendingForgets(durable, journal, sessionId),
          appends: readPendingAppends(durable, journal, sessionId),
          round: header.round,
          trigger: header.trigger,
          headerRefused: header.refused,
          keptUnits: readKeptUnits(durable, journal, sessionId),
          typedPruneRequest: readTypedPruneRequest(durable, journal, sessionId),
          tableAskFired: readTableAskFired(durable, journal, sessionId),
        };
      };
      // The header facts are value-shaped, so "the parent's" cannot be told from
      // "the child's" by reading the file after the child has written. The
      // owed state is therefore carried across calls: a fact the mount-time
      // clear already reconciled is never attempted again (ISSUE-475).
      let owedHeader: { round: boolean; tableAskFired: boolean } | null = null;
      const clearForkFacts = (): { ok: boolean; remainder: ForkClearRemainder } => {
        const facts = forkFacts ??= captureForkFacts();
        owedHeader ??= { round: facts.round > 0 || facts.trigger !== null
          || facts.headerRefused || facts.keptUnits.length > 0,
          tableAskFired: facts.tableAskFired };
        // Forgets: remove only the records the mount-time snapshot holds.
        const currentForgets = readPendingForgets(durable, journal, sessionId);
        const parentForgetIds = new Set(facts.forgets.map(record => record.eventId));
        const parentForgets = currentForgets.filter(record => parentForgetIds.has(record.eventId));
        let droppedForgets = 0;
        if (parentForgets.length > 0
          && writePendingForgets(durable,
            currentForgets.filter(record => !parentForgetIds.has(record.eventId)),
            journal, sessionId, [...parentForgetIds])) {
          droppedForgets = parentForgets.length;
        }
        const forgetsLeft = parentForgets.length - droppedForgets;
        // Appends: same rule, keyed by the durable record id.
        const currentAppends = readPendingAppends(durable, journal, sessionId);
        const parentAppendIds = new Set(facts.appends.map(record => record.recordId));
        const parentAppends = currentAppends.filter(record => parentAppendIds.has(record.recordId));
        let droppedAppends = 0;
        if (parentAppends.length > 0
          && writePendingAppends(durable,
            currentAppends.filter(record => !parentAppendIds.has(record.recordId)),
            journal, sessionId, [...parentAppendIds])) {
          droppedAppends = parentAppends.length;
        }
        const appendsLeft = parentAppends.length - droppedAppends;
        // ISSUE-1027: the parent's pending typed `/cremate` names no session, so
        // the child's next mount (a restart) would replay it as its own. Clear
        // exactly the captured value: the token written with the request is its
        // durable identity (ISSUE-1037), so a request the child wrote after
        // mount is untouched even when its seq collides, and a failed write
        // keeps the fact owed. ISSUE-1074: the record names its writer, so a
        // request the child wrote before the first boundary is the child's own;
        // it is never cleared and never counted as the parent's.
        let droppedTyped = false;
        let typedLeft = false;
        if (facts.typedPruneRequest !== null) {
          const currentTyped = readTypedPruneRequest(durable, journal, sessionId);
          if (currentTyped !== null && currentTyped.token === facts.typedPruneRequest.token
            && currentTyped.owner !== sessionId) {
            if (writeTypedPruneRequest(durable, null, journal, sessionId)) droppedTyped = true;
            else typedLeft = true;
          }
        }
        // The parent's round, latch and first-ask flag are not the child's
        // (ISSUE-457). Each is cleared only while it is still owed and the file
        // still holds the snapshot's value, so a child that advanced one keeps
        // it (ISSUE-475).
        let droppedRound = false;
        let droppedLatch = false;
        let droppedKept = 0;
        let currentRound = 0;
        let roundLeft = 0;
        let keptLeft = 0;
        if (owedHeader.round) {
          currentRound = readPruneRound(durable, journal, sessionId);
          // ISSUE-572: a refused snapshot read is not proof the child advanced.
          // The fact stays owed and only a successful write retires it, so a
          // failed clear withholds the identity (ADR-0067).
          if (!facts.headerRefused && currentRound !== facts.round) {
            // The child advanced the ordinal: the parent's header is gone.
            owedHeader.round = false;
          } else {
            const currentTrigger = readPruneTriggerState(durable, journal, sessionId);
            // ISSUE-475: a latch the snapshot could read and the child wrote is
            // kept; only the value the fork captured may be cleared. ISSUE-572:
            // a latch the snapshot could not read is the parent's by position —
            // it sits in the copied file — so it is dropped with the round.
            const keepTrigger = facts.headerRefused ? null
              : sameTriggerState(currentTrigger, facts.trigger)
                ? null : currentTrigger;
            // ISSUE-994 / ADR-0101 decision 6: a fork starts with no keep
            // record. Clear exactly the rows the mount-time snapshot captured;
            // a row the child wrote after mount is written back untouched.
            const parentKeptIds = new Set(facts.keptUnits.map(unit => unit.unitId));
            const currentKept = readKeptUnits(durable, journal, sessionId);
            const parentKept = currentKept.filter(unit => parentKeptIds.has(unit.unitId));
            const keptAfter = currentKept.filter(unit => !parentKeptIds.has(unit.unitId));
            // ISSUE-1349 / ADR-0134 decision 1: the parent's latch is the child's
            // starting point — the child inherits the transcript those numbers
            // describe — so it is carried into the child's file, never zeroed. Only
            // the round ordinal, the kept units and the first-ask flag are the
            // parent's history and are dropped. A latch the mount-time snapshot
            // could not read stays the parent's by position and is dropped with the
            // round (ISSUE-572); a latch the child wrote after mount wins, as before.
            const carriedTrigger = keepTrigger ?? facts.trigger;
            if (writePruneRound(durable, 0, journal, sessionId, carriedTrigger,
              undefined, keptAfter, [...parentKeptIds], true)) {
              droppedRound = facts.headerRefused || facts.round > 0 || facts.trigger !== null;
              droppedLatch = facts.headerRefused
                ? currentTrigger !== null : false;
              droppedKept = parentKept.length;
              if (carriedTrigger !== null) keptForkTrigger = carriedTrigger;
              owedHeader.round = false;
            } else {
              roundLeft = facts.headerRefused ? 1
                : (facts.round > 0 ? 1 : 0) + (facts.trigger !== null ? 1 : 0);
              keptLeft = parentKept.length;
            }
          }
        }
        // ISSUE-508: the depth table's first-ask flag is the parent's history
        // too.
        let droppedTableAsk = false;
        let tableAskLeft = false;
        if (owedHeader.tableAskFired) {
          const currentTableAskFired = readTableAskFired(durable, journal, sessionId);
          if (!currentTableAskFired) {
            owedHeader.tableAskFired = false;
          } else if (writeTableAskFired(durable, false, journal, sessionId)) {
            droppedTableAsk = true;
            owedHeader.tableAskFired = false;
          } else {
            tableAskLeft = true;
          }
        }
        if (droppedForgets > 0 || droppedAppends > 0 || droppedRound
          || droppedTableAsk || droppedKept > 0 || droppedTyped) {
          journal('fork-state-dropped', { sessionId, parentSessionId: forkFrom,
            forgets: droppedForgets, appends: droppedAppends,
            ...(droppedRound ? { round: facts.headerRefused ? currentRound : facts.round,
              latch: droppedLatch } : {}),
            ...(keptForkTrigger !== null ? { latchCarried: true } : {}),
            ...(droppedKept > 0 ? { keptUnits: droppedKept } : {}),
            ...(droppedTyped ? { typedPruneRequest: true } : {}),
            ...(droppedTableAsk ? { tableAskFired: true } : {}) });
        }
        if (forgetsLeft > 0) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: MOUNT_STATE_FILE, fact: 'forgets', count: forgetsLeft });
        }
        if (appendsLeft > 0) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: PRUNE_ROUND_FILE, fact: 'appends', count: appendsLeft });
        }
        if (roundLeft > 0) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: PRUNE_ROUND_FILE, fact: 'round', count: roundLeft });
        }
        if (keptLeft > 0) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: PRUNE_ROUND_FILE, fact: 'keptUnits', count: keptLeft });
        }
        if (typedLeft) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: MOUNT_STATE_FILE, fact: 'typedPruneRequest', count: 1 });
        }
        if (tableAskLeft) {
          journal('fork-clear-failed', { sessionId, parentSessionId: forkFrom,
            file: PRUNE_ROUND_FILE, fact: 'tableAskFired', count: 1 });
        }
        // ISSUE-1401: the facts are reported by kind. Which of them may withhold
        // the child's install identity is `forkClearWithholdsIdentity`'s rule, not
        // this function's: content is work the child must never replay, while the
        // round ordinal, the latch and the first-ask flag are values the child's
        // own next boundary write overwrites.
        const remainder: ForkClearRemainder = {
          forgets: forgetsLeft, appends: appendsLeft, keptUnits: keptLeft,
          typedPruneRequest: typedLeft, round: roundLeft, tableAskFired: tableAskLeft,
        };
        return {
          ok: forgetsLeft === 0 && appendsLeft === 0 && keptLeft === 0
            && !typedLeft && roundLeft === 0 && !tableAskLeft,
          remainder,
        };
      };
      const surfaceToolIds = host === undefined ? []
        : surfaceTranscript(host, { sessionId }).items
          .filter(item => item.role === 'tool').map(item => item.id);
      let identity: DurableInstall;
      if (forked) {
        // ISSUE-422: the state names the parent. Every result on the inherited
        // surface was settled by the parent, so all of it is this child's
        // inherited set; the child records its own generation-1 identity over
        // the copy so a later mount of the child is a plain restart. The set is
        // identity evidence (which results the child inherited), never a skip:
        // a later prune pass may table and remove them like any other result.
        // ISSUE-478: a re-fork of a child that already ran here keeps the
        // inherited set its own first fork recorded. Recomputing it from the
        // surface would misreport the child's own results as inherited history.
        const restoredIds = ownPreinstall !== null ? [...ownPreinstall.ids] : surfaceToolIds;
        forkReborn = ownPreinstall !== null;
        if (ownPreinstall !== null && ownPreinstall.pendingClear) {
          journal('fork-clear-pending', { sessionId, parentSessionId: forkFrom,
            ids: restoredIds.length, file: PREINSTALL_RECORD_FILE });
        }
        installGeneration = 1;
        preInstallNodeIds = new Set(restoredIds);
        installBoundary = 'fork';
        identity = { generation: 1, installedAtMs: clock.nowMs(),
          preInstallNodeIds: restoredIds, sessionId };
        const clear = clearForkFacts();
        forkClearPending = !clear.ok;
        forkClearLanded = !forkClearPending;
        // ISSUE-1058: while a CONTENT fact is owed, every append record the copy
        // still holds is the parent's, so the recovery's append leg must wait for
        // the retry to land the clear before it replays anything.
        // ISSUE-1401: a header-only remainder no longer withholds the identity, so
        // the mount stops re-entering as a fork on a target that cannot take the
        // header write.
        forkClearOwed = forkClearWithholdsIdentity(clear.remainder);
        // The marker is independent of the withheld identity, so the next mount
        // knows both the inherited set and that the clear is still owed.
        writePreinstallRecord(durable, { sessionId, ids: restoredIds,
          pendingClear: forkClearOwed }, journal, sessionId);
      } else if (priorInstall === null) {
        // ISSUE-460: the failed-write retry lives only in the entry closure, so
        // a death before the boundary lands leaves no install identity. A ledger
        // row under THIS session id is proof the session already ran here (a
        // fork's copied rows carry the parent's id, so they never count). Trust
        // the ledger over the missing file: classify a restart, record the
        // inherited set, and name the fallback.
        // ISSUE-573: a ledger that could not be read is not proof of absence.
        // The only two answers left are restart or refuse, so it takes the
        // restart path (recovery stays on, nothing is promoted) and the journal
        // names the failed read instead of reporting a fresh install.
        const ledgerEvidence = await ledgerRowEvidence(ledger, sessionId);
        if (ledgerEvidence !== 'none') {
          // ISSUE-477: the inherited set the first mount computed is durable
          // proof independent of the install identity, so a death before that
          // identity lands still records the same set. Without that proof the
          // surface results cannot be shown to predate this session, so they are
          // recorded as the inherited set by name. Either way the set is
          // identity evidence, not an eligibility gate.
          const ids = ownPreinstall !== null ? [...ownPreinstall.ids] : surfaceToolIds;
          installGeneration = 1;
          preInstallNodeIds = new Set(ids);
          installBoundary = 'restart';
          identity = { generation: 1, installedAtMs: clock.nowMs(),
            preInstallNodeIds: ids, sessionId };
          recoveredFromLedger = true;
          journal('install-fallback', { sessionId,
            reason: ledgerEvidence === 'rows' ? 'ledger-rows' : 'ledger-unreadable',
            source: ownPreinstall !== null ? 'preinstall-record' : 'surface-unsafe',
            preInstall: ids.length });
          if (ownPreinstall === null) {
            writePreinstallRecord(durable, { sessionId, ids, pendingClear: false },
              journal, sessionId);
          }
        } else {
          // ISSUE-414: "pre-install" is what this mount never OBSERVED land. The
          // session/event observer has captured every result appended since the
          // plugin was applied, so every surface result predates this mount and
          // is recorded as the inherited set. The set is identity evidence
          // only: those results stay tableable and removable exactly like one
          // this mount observed land.
          const ids = host === undefined ? [] : surfaceTranscript(host, { sessionId }).items
            .filter(item => item.role === 'tool')
            .map(item => item.id);
          installGeneration = 1;
          preInstallNodeIds = new Set(ids);
          // ISSUE-422: history already present on a first mount is the fork shape
          // the host did not announce; NAMED `inherited` instead of guessed at.
          installBoundary = ids.length > 0 ? 'inherited' : 'fresh';
          identity = { generation: 1, installedAtMs: clock.nowMs(),
            preInstallNodeIds: ids, sessionId };
          // ISSUE-477: record the inherited set before the first pass, in its own
          // file, so a lost install write cannot erase it. The set is never read
          // as an eligibility gate; it survives as the fork/clone identity.
          writePreinstallRecord(durable, { sessionId, ids, pendingClear: false },
            journal, sessionId);
        }
      } else {
        installGeneration = priorInstall.generation + 1;
        preInstallNodeIds = new Set(priorInstall.preInstallNodeIds);
        installBoundary = 'restart';
        identity = { ...priorInstall, generation: installGeneration,
          sessionId: priorInstall.sessionId ?? sessionId };
      }
      const journalBoundary = (): void => {
        journal('install-boundary', { sessionId, generation: installGeneration,
          fresh: priorInstall === null, state: installBoundary,
          preInstall: preInstallNodeIds.size,
          ...(forkFrom === null ? {} : { parentSessionId: forkFrom }) });
      };
      const attemptedBoundary = installBoundary;
      if (forked && forkClearOwed) {
        // ISSUE-456: the child must not record its own install identity while a
        // parent CONTENT fact the fork could not clear still sits on the copy.
        // Keeping the parent's identity on disk makes the next mount a fork
        // again, which never replays inherited work, and the boundary retries the
        // clear until the content facts are gone (ADR-0065 Decision 2/3;
        // ISSUE-1401 keeps the header-only remainder out of this gate).
        journal('install-persist-error', { sessionId, state: attemptedBoundary,
          generation: identity.generation, retry: 'next-boundary',
          reason: 'fork-clear-pending' });
        retryInstallIdentity = () => {
          // ISSUE-1401: a header-only remainder is retried by the next write of
          // the round store, not by withholding the identity forever; only a
          // content fact keeps the retry here.
          if (forkClearWithholdsIdentity(clearForkFacts().remainder)) {
            journal('install-persist-error', { sessionId, state: attemptedBoundary,
              generation: identity.generation, retry: 'next-boundary',
              reason: 'fork-clear-pending' });
            return;
          }
          forkClearLanded = true;
          // ISSUE-1058: the parent's facts are gone, so the cold recovery may
          // replay whatever the child's own file now holds.
          forkClearOwed = false;
          if (writeInstall(durable, identity, journal, sessionId)) {
            journalBoundary();
            // ISSUE-478: the pending clear is done, so the marker no longer
            // says a fork still owes the parent's facts.
            markPreinstallReconciled(durable, journal, sessionId);
            retryInstallIdentity = null;
          } else {
            journal('install-persist-error', { sessionId, state: attemptedBoundary,
              generation: identity.generation, retry: 'next-boundary' });
          }
        };
      } else if (writeInstall(durable, identity, journal, sessionId)) {
        journalBoundary();
      } else {
        // ISSUE-439 / ADR-0065: a durable write that failed is never treated as
        // landed. The mount does not journal a boundary the file does not hold;
        // it fails closed and retries the identity at each boundary until it
        // lands. ISSUE-458: only a genuine restart (a prior install exists)
        // falls back to "this session's own state with the prior inherited set".
        // A first mount classified `inherited` or `fresh` keeps the set it just
        // computed — those ids were proved never observed, so the retried
        // identity records them as the inherited set. The set gates no
        // eligibility either way. ISSUE-1401: the verdict this branch records is
        // the `install-persist-error` row below and the retry it arms; a bookkeeping
        // boolean nothing read was deleted rather than left to look like a gate.
        if (!forked && priorInstall !== null) {
          installGeneration = priorInstall.generation + 1;
          preInstallNodeIds = new Set(priorInstall.preInstallNodeIds);
          installBoundary = 'restart';
          identity = { ...priorInstall, generation: installGeneration,
            installedAtMs: priorInstall.installedAtMs,
            preInstallNodeIds: [...preInstallNodeIds],
            sessionId: priorInstall.sessionId ?? sessionId };
        }
        journal('install-persist-error', { sessionId, state: attemptedBoundary,
          generation: identity.generation, retry: 'next-boundary' });
        retryInstallIdentity = () => {
          if (writeInstall(durable, identity, journal, sessionId)) {
            journalBoundary();
            retryInstallIdentity = null;
          } else {
            journal('install-persist-error', { sessionId, state: attemptedBoundary,
              generation: identity.generation, retry: 'next-boundary' });
          }
        };
      }
    }
    const persistedRound = durable === null || forked
      ? 0 : readPruneRound(durable, journal, sessionId);
    if (persistedRound > 0) {
      journal('prune-round-resumed', { sessionId, round: persistedRound });
    }
    const entry: RacoonsSessionEntry = { sessionId, engine, adapter, port, ledger, ownedLedger,
      publications, host: host ?? null, pruneRounds: persistedRound,
      pruneTrigger: new PruneWindowTrigger(config.contextWindowTokens,
        config.pruneThresholdTokens, config.tieredCompaction,
        { barTokens: config.windowlessT1BarTokens,
          escalationTokens: config.windowlessEscalationTokens }),
      windowTokens: config.contextWindowTokens,
      windowProvider: null,
      windowModel: null,
      windowUnresolved: new Set<string>(),
      lastWindowAsk: null,
      windowAskTurn: null,
      hostPointTokens: null,
      hostPointSource: 'documented-defaults',
      requestEstimate: null, usageSeen: new Set<string>(), pendingForgets, floorBytes,
      floorProvider: (config.floorBytes === undefined || config.floorBytes === null)
        ? (openingRoute?.provider ?? null) : null,
      floorModel: (config.floorBytes === undefined || config.floorBytes === null)
        ? (openingRoute?.model ?? null) : null,
      billedPromptTokens: null,
      lastAssistantOutputTokens: null,
      latchWindowStamp: null,
      latchBaselineScale: null,
      hostReadingSeen: false,
      hostReservedCompletionTokens: 0,
      hostDefaultMaxTokens: null,
      hostDefaultKey: null,
      hostReservedKnown: false,
      triggerView: () => triggerViewOf(entry),
      // ISSUE-508: the depth table's first-ask flag rides the round file. A
      // restart keeps the later 40 percent share; a fork starts false.
      tableAskFired: durable === null || forked
        ? false : readTableAskFired(durable, journal, sessionId),
      // ADR-0079: a withheld unit's verdict is durable, and its bytes stay, so
      // the ids a pass already judged come back on a restart. A fork keeps
      // them: the copied transcript carries the same bytes, so the same
      // judgment settles them.
      withheldUnitIds: durable === null
        ? new Set<string>() : new Set(readWithheldUnitIds(durable, journal, sessionId)),
      // ADR-0101: the same file carries the units a T1 pass kept whole, so a
      // restart's fold carries the same content. A fork starts empty.
      keptUnits: durable === null || forked
        ? new Map<string, T1KeptUnit>()
        : new Map(readKeptUnits(durable, journal, sessionId)
          .map(unit => [unit.unitId, unit] as const)),
      copyOriginBySeq,
      installGeneration,
      installBoundary, retryInstallIdentity,
      // ISSUE-1058: read live, so a retry that lands the clear and the recovery
      // of the same boundary see the same answer.
      get forkClearOwed() { return forkClearOwed; },
      compactionGeneration: 0, pruneWindows: 0,
      compactionRearmDeferred: false, t3RetainedPrefixAboveHostPoint: false,
      t3ArmWindowTokens: null,
      pendingAppends,
      appendsReplayed: false,
      ...(durable === null ? {} : { persistPendingAppends: (settledRecordIds) => {
        writePendingAppends(durable, durableAppendsOf(pendingAppends), journal, sessionId,
          settledRecordIds);
      } }),
      takePublication: () => { const value = latestRequest; latestRequest = null; return value; } };
    // ADR-0104: seed the reserved completion budget before the entry is visible
    // to the route, so the open state's host point agrees with the latch and the
    // probe instead of reading a header-only guess. A configured window resolves
    // the model default here through the same one-per-model/window cache the
    // boundary uses, so the first boundary adds no host call. If that answer is
    // unavailable, `hostReservedKnown` stays false and the point is deferred
    // rather than drawn as 134,464 and corrected later. Every boundary refreshes
    // the header override.
    if (host !== undefined) {
      const configured = config.contextWindowTokens;
      let defaultResolved = false;
      if (openingRoute !== null && openingRoute.provider.length > 0
        && openingRoute.model.length > 0 && configured !== null) {
        // ADR-0104: the host boundary's own signal reaches the seam here, so
        // a cancelled step's open does not wait on a model-info answer it no
        // longer owns. A seam that never settles is released by that abort.
        // ADR-0139: the mount's opening asks once and does not wait. The value
        // in force is applied here; a stored answer is taken at the next step's
        // policy apply.
        const resolved = await resolveModelDefault(entry, openingRoute, configured, signal);
        applyResolvedWindow(entry, openingRoute, configured, 'config',
          resolved.value, resolved.key);
        defaultResolved = resolved.key !== null;
      } else if (openingRoute !== null && openingRoute.provider.length > 0
        && openingRoute.model.length > 0) {
        // ADR-0139 decision 3: the pair in force at mount is asked once here, and
        // the ask is not waited for either: a host that never answers must not
        // hold a session open. The first boundary reads the cache; if the answer
        // is not in yet, that boundary stands aside as any unknown pair does.
        askWindowOnce(entry, openingRoute, signal);
      }
      entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(host, entry);
      entry.hostReservedKnown = headerMaxTokensOf(host) !== undefined || defaultResolved;
    }
    // The latch's post-pass state rides the round file (ISSUE-336): a remount
    // restores the baseline the last process left, so the first observation
    // after a restart is not counted as fresh growth past a stale zero. An
    // unreadable or absent state leaves the fresh latch untouched.
    const persistedTrigger = durable === null || forked
      ? null : readPruneTriggerState(durable, journal, sessionId);
    if (persistedTrigger !== null) {
      entry.pruneTrigger.restore(persistedTrigger);
      // ISSUE-894: the restored baseline's scale rides the state. A state
      // written before the scale existed reads as host tokens when it carries a
      // baseline (the steady-state shape live runs wrote); no baseline means no
      // scale to protect.
      entry.latchBaselineScale = persistedTrigger.scale
        ?? (persistedTrigger.lastFireUsage === null ? null : 'host');
      // ISSUE-1377 (survey fault 5): a restored baseline names the window and
      // model it was measured under. The first boundary whose window is known
      // revalidates the pair (applyBoundaryPolicy) and re-arms on a mismatch.
      entry.latchWindowStamp = persistedTrigger.lastFireUsage === null ? null : {
        windowTokens: persistedTrigger.windowTokens ?? null,
        model: persistedTrigger.windowModel ?? null,
      };
      journal('prune-trigger-resumed', { sessionId, ...persistedTrigger });
    }
    // ISSUE-475: the fork clear keeps a latch the child wrote after mount. The
    // mount adopts that latch once the clear lands, so the boundary's latch
    // write publishes the child's state instead of the fresh in-memory one.
    const adoptKeptForkTrigger = (): void => {
      if (!forkClearLanded || keptForkTrigger === null) return;
      entry.pruneTrigger.restore(keptForkTrigger);
      // ISSUE-894: the same scale rule the restart seed uses.
      entry.latchBaselineScale = keptForkTrigger.scale
        ?? (keptForkTrigger.lastFireUsage === null ? null : 'host');
      // ISSUE-1442: an adopted latch arrives with a baseline the fork clear
      // carried, after the child's window is already in force, so the pair seed
      // the restart path writes is the only chance the first boundary gets to
      // judge it. A carried latch with no baseline has no number to judge, so
      // nothing is stamped and no claim is made.
      entry.latchWindowStamp = keptForkTrigger.lastFireUsage === null ? null : {
        windowTokens: keptForkTrigger.windowTokens ?? null,
        model: keptForkTrigger.windowModel ?? null,
      };
      keptForkTrigger = null;
    };
    if (entry.retryInstallIdentity !== null) {
      const retry = entry.retryInstallIdentity;
      entry.retryInstallIdentity = () => { retry(); adoptKeptForkTrigger(); };
    } else {
      adoptKeptForkTrigger();
    }
    // ISSUE-1349 / ADR-0134 decision 3: dsh marks an ordinary fork by its stored
    // log's inherited prefix alone — the header says `isSeeded` and names no parent
    // — so a fork whose product folder is not the parent's copy has nothing to
    // carry. It starts the way a cold boundary does: the first reading is the
    // baseline, never a fire at the bar alone, which is the pass the owner saw after
    // one request (one live session of 2026-12-09, 1,491 inherited events).
    const inheritedEvents = host?.inheritedEventCount ?? 0;
    if (!forked && inheritedEvents > 0
      && entry.pruneTrigger.snapshot().lastFireUsage === null) {
      entry.pruneTrigger.noteColdBoundary();
      journal('fork-baseline-pending', { sessionId, inheritedEvents });
    }
    // ISSUE-901: a close that began while this open was awaiting must not
    // install an entry the release loop has already passed. Drop the observed
    // bookkeeping this open filled, close the ledger only this open owns (a
    // host-supplied ledger stays the host's), and refuse by name so no entry
    // and no owned handle survive the close.
    if (closing) {
      evictSessionState(sessionId);
      if (ownedLedger) await ledger.close().catch(() => {});
      throw new RacoonsClosingError(sessionId);
    }
    // ISSUE-947: a typed `/cremate` the previous process recorded but no
    // pre-step consumed is replayed here. A resumed host seeds the stored
    // message and never publishes it again, so this file is the only copy. A
    // fork starts with no request: the parent's pending command is not the
    // child's. The in-memory set wins: a request this process already observed
    // before the session opened is already waiting, so the durable copy is not
    // replayed and the restored line is not journaled twice.
    if (durable !== null && !forked && !pruneRequests.has(sessionId)) {
      const typed = readTypedPruneRequest(durable, journal, sessionId);
      if (typed !== null) {
        const dir = normalizeMountRoot(dirname(durable.databasePath));
        // ISSUE-1164: a record this process owes a clear for is condemned, not
        // replayed. The debt names it by identity, so the reopen performs the
        // clear the ending promised instead of feeding a paid pass.
        const owed = typedClearKey(dir, typed);
        if (owedTypedClears.has(owed)) {
          if (writeTypedPruneRequest(durable, null, journal, sessionId)) {
            owedTypedClears.delete(owed);
          }
        } else {
          pruneRequests.add(sessionId);
          // ISSUE-1127: the replay is this mount's capture of the record, so its
          // own pass may consume it; a peer's later write is left alone.
          capturedTypedRequests.set(sessionId, {
            ...(typed.token === undefined ? {} : { token: typed.token }),
            ...(typed.owner === undefined ? {} : { owner: typed.owner }),
            dir,
          });
          journal('prune-requested', { sessionId, seq: typed.seq, restored: true });
        }
      }
    }
    sessions.set(sessionId, entry);
    return entry;
  }

  /**
   * Sync the port's transcript from the live surface (optionally a prefix), then
   * report the ordinals. `completedThroughTurnOrdinal` may be raised by the
   * caller: at `agent/turn-stopping` the current turn is about to end, and the
   * core's `turn-end` at-rest reason exists for exactly that boundary.
   *
   * `surfaceCompletedThroughTurnOrdinal` is the surface's own last `turn/end`,
   * before that override: the host appends `turn/end` only after
   * `agent/turn-stopping`, so the turn is still being assembled there.
   */
  function syncTranscript(entry: RacoonsSessionEntry, session: DshMountSession,
    syncOptions: TranscriptSyncOptions = {}) {
    const callFacts = calls.get(entry.sessionId);
    const synced = surfaceTranscript(session, {
      ...syncOptions.beforeSeq === undefined ? {} : { beforeSeq: syncOptions.beforeSeq },
      sessionId: entry.sessionId,
      ...callFacts === undefined ? {} : { calls: callFacts },
      // ISSUE-691: the copies this mount's blocks landed read as their origins.
      copyOriginBySeq: entry.copyOriginBySeq,
    });
    entry.port.setTranscript(synced.items, synced.scopeItems);
    const completedThrough = syncOptions.completedThroughTurnOrdinal
      ?? synced.completedThroughTurnOrdinal;
    entry.port.updateState({
      currentTurnOrdinal: synced.currentTurnOrdinal,
      currentStepOrdinal: synced.currentStepOrdinal,
      completedThroughTurnOrdinal: completedThrough,
    });
    return { ...synced, completedThroughTurnOrdinal: completedThrough,
      surfaceCompletedThroughTurnOrdinal: synced.completedThroughTurnOrdinal };
  }

  /**
   * Sync the transcript and the ordinals in one call. The mount's engine passes
   * use this wrapper (ISSUE-022 chunk 5): a pass that planned and validated
   * against a transcript older than its ordinals could cut or refuse on stale
   * facts. `syncTranscript` alone stays a transcript/ordinal projection, so a
   * caller that drives its own engine pass keeps using it directly.
   *
   * ADR-0020: there is no protection feed. The automatic protection layer is
   * deleted, so a pass states the transcript and the cache/ordinal facts and
   * nothing else.
   */
  function syncPass(entry: RacoonsSessionEntry, session: DshMountSession,
    syncOptions: TranscriptSyncOptions = {}) {
    return syncTranscript(entry, session, syncOptions);
  }

  /**
   * Record the estimate of the request the next boundary will send, and return
   * it (G8, ISSUE-045 D1; ISSUE-022 chunk 6). It is the number a usage row is
   * reconciled against, and the prune trigger's reading only before the
   * first row has arrived (ISSUE-092: from then on the bar reads the host's
   * own billed prompt, because this estimate sees message text only and read
   * ~0.56 of the host meter on the 078 run).
   *
   * The estimate is the WHOLE request — main's captured system+tools prefix plus
   * the live transcript (ADR-0009 §Amendment 2026-10-24) — and the revision is
   * the port's own, so a reading names the state it belongs to.
   */
  function measureRequest(entry: RacoonsSessionEntry, snapshot: SessionSnapshot,
    prefix: RequestPrefix | null): ContentEstimate {
    const estimate = estimateContent(estimateMeter, snapshot, null, prefix);
    entry.requestEstimate = { revision: snapshot.revision, inputTokens: estimate.totalTokens };
    return estimate;
  }

  /**
   * Feed one step's usage row to the engine (G8, ISSUE-045 D1; PRD §6.9).
   *
   * Three outcomes, each journaled once per host event:
   *
   * - a usable reading → `engine.observe({kind:'usage', …})`, and the mount
   *   journals `usage-reconciled` with the meter's own reading;
   * - no row at all → `usage-missing`, no engine call: a step with no
   *   accounting is a fact, never a zero-token request;
   * - a row the meter would refuse → `usage-missing` with the refusal's own
   *   reason. Reconciliation is the meter's, and a value it rejects must not be
   *   dressed up as a reading it accepted.
   *
   * The estimate the row is measured against is the pre-step reading of the
   * request that produced it (`requestEstimate`), never a fresh estimate
   * computed after the fact: the point of `estimateErrorTokens` is which
   * estimate the provider's count disagrees with. Before any pre-step there is
   * no request this mount measured, so the row is journaled missing rather than
   * reconciled against a guess.
   */
  function observeUsage(session: DshMountSession, event: DshMountEvent): void {
    const requestId = usageRequestId(session.id, event.seq);
    const entry = sessions.get(session.id);
    // A mount that never opened this session's entry has no engine to feed, and
    // a host can emit a message before the first pre-step.
    if (entry === undefined) return;
    // A copy is not a request (ISSUE-865): a rebuild block's copy of an
    // assistant message carries no usage by design (ADR-0085 decision 3), so
    // its append is neither fed to the engine nor journaled missing. The
    // block's listener writes each copy's seq into the copy map before the
    // commit's first append (ISSUE-854); the repair's per-row hook does the
    // same before each repaired copy's append (ISSUE-861).
    if (entry.copyOriginBySeq.has(event.seq)) return;
    // Only append-origin messages are main's own requests; a replacement this
    // package appended (a receipt) carries no usage and must stay silent.
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return;
    if (entry.usageSeen.has(requestId)) return;
    entry.usageSeen.add(requestId);
    const read = readAssistantUsage(event);
    if (read === null) return;
    const measured = entry.requestEstimate;
    if (read.kind !== 'usage') {
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        ...(read.kind === 'invalid' ? { reason: read.reason } : {}) });
      return;
    }
    // ISSUE-909: an all-zero row is not a depth. The host said nothing about the
    // prompt's size, and feeding the zero as the bar's reading sets the
    // below-bar mark, so the next real reading fires with no growth. A row whose
    // counts are non-finite is already `invalid` above (the count reader keeps
    // safe non-negative integers only); a zero one is treated as missing here,
    // exactly like a step that reported no row, and the line names the zero.
    if (read.usage.inputTokens === 0) {
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        reason: 'zero-input-tokens' });
      return;
    }
    if (measured === null) {
      // No pre-step has run, so no request this mount measured exists to answer:
      // the reading would be authoritative about a request we never estimated,
      // and the meter's error count would compare two unrelated things. The
      // bar still takes the host's own depth reading (ISSUE-092): it is a valid
      // row, it just has no estimate to be reconciled against.
      entry.billedPromptTokens = read.usage.inputTokens;
      entry.lastAssistantOutputTokens = read.usage.outputTokens;
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        reason: 'no-request-estimate' });
      return;
    }
    try {
      entry.engine.observe({ kind: 'usage', requestId, revision: measured.revision,
        estimatedInputTokens: measured.inputTokens, usage: read.usage });
    } catch (error) {
      // The meter refuses an inconsistent row (a cached count above input). The
      // engine throws before emitting anything, so nothing was recorded — and
      // the bar does not take a row the meter rejected (ISSUE-092).
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        revision: measured.revision, reason: 'inconsistent-usage',
        message: error instanceof Error ? error.message : String(error) });
      return;
    }
    // ISSUE-092: the accepted row is the bar's reading — the host's billed
    // prompt, whole, cached share included.
    entry.billedPromptTokens = read.usage.inputTokens;
    // ISSUE-1372: the output this request produced is part of the surface the
    // host prices for the next one.
    entry.lastAssistantOutputTokens = read.usage.outputTokens;
    journal('usage-reconciled', { sessionId: session.id, seq: event.seq, requestId,
      revision: measured.revision,
      estimatedInputTokens: measured.inputTokens,
      inputTokens: read.usage.inputTokens,
      outputTokens: read.usage.outputTokens,
      cachedInputTokens: read.usage.cachedInputTokens });
  }

  /**
   * Observe one host event. Captures a `tool/call`'s facts, queues its
   * `tool/result` for the next pre-step, and feeds a step's usage row to the
   * engine's meter (G8, ISSUE-045 D1). Never appends: the host forbids it
   * inside this callback.
   *
   * Only append-origin results are captured (`surfaceOp === 'append'`), so the
   * mount never re-caps its own replacement.
   *
   * A failed result is captured for the transcript projection but never queued
   * for the entry seam: failure is not a cappable result (S7). The transcript
   * still carries it, so the episode tracker reads `failed: true` and no search
   * episode can call it a miss.
   */
  function observe(session: DshMountSession, event: DshMountEvent): void {
    // ISSUE-474: once `close()` starts, observation must not write. The host's
    // listeners stay attached through dispose, and the shutdown enumerates the
    // observed ids once; a late `tool/call`, `tool/result`, `/cremate` or
    // `session/end` would otherwise re-add an id that was already evicted after
    // the release loop passed it. Mirrors `sessionFor`'s refusal (ISSUE-416).
    if (closing) return;
    const data = isRecord(event.data) ? event.data : {};
    // A step's authoritative accounting (G8, ISSUE-045 D1; PRD §6.9). The host
    // attaches the model adapter's `usage` row to `assistant/message` and emits
    // no separate usage event, so this callback is the only place a real count
    // is visible. The reading goes to `engine.observe` — never to the estimate
    // lane — and the journal carries one line per request, whether a row
    // arrived (`usage-reconciled`) or not (`usage-missing`).
    if (event.type === 'assistant/message') {
      observeUsage(session, event);
      return;
    }
    if (event.type === 'tool/call' && typeof data['callId'] === 'string') {
      const list = calls.get(session.id) ?? new Map<string, CallFacts>();
      list.set(data['callId'], { name: data['name'], arguments: data['arguments'],
        ...(isCount(data['turn']) ? { turn: data['turn'] } : {}),
        ...(isCount(data['step']) ? { step: data['step'] } : {}) });
      calls.set(session.id, list);
      return;
    }
    // A turn closed. A `/cremate` command request whose marker that turn
    // claimed but whose pass never ran fails by name here (ISSUE-535), so the
    // card cannot wait on a turn that is already gone. A pass that ran already
    // took and settled its request, so this is a no-op for it.
    if (event.type === 'turn/end' && typeof data['turn'] === 'number') {
      failCremateTurn(session.id, data['turn']);
      return;
    }
    // The `/cremate` command (ISSUE-022 chunk 5; ADR-0068 adds the registered
    // command). The mount owns this trigger, not the engine's tool union: the
    // pass is mount state read by mount code, and a registered host tool would
    // have to fake an engine event to reach it. A message is observed here (no
    // append) and the pass runs at the next pre-step, which is already the
    // at-rest boundary a prune may use.
    if (event.type === 'user/message') {
      // A copy is not a new ask (ISSUE-750): a block's copy of a user message
      // keeps its origin's seq (ISSUE-691), so a copied `/cremate` message is
      // not read again as a typed request — the origin ask was read where it
      // was typed.
      if (sessions.get(session.id)?.copyOriginBySeq.has(event.seq)) return;
      const message = isRecord(data['message']) ? data['message'] : data;
      if (textOf(message['content']).trim() === PRUNE_COMMAND) {
        requestPrune(session.id, event.seq);
      }
      return;
    }
    // The native-compaction backstop (ISSUE-022 DoD; CRITIC-022 P1-1). The host
    // rewrites the surface on its own, so the latch's growth baseline no longer
    // describes the session: with the flag on, the end of a compaction re-arms
    // exactly as a completed pass does. This mount never suppresses, intercepts
    // or rewrites the host's compaction (owner ruling 2026-10-23, ISSUE-029);
    // the flag only decides whether the observation re-arms our own latch. The
    // observation is journaled either way, so a run shows that it happened.
    //
    // ISSUE-423: `compaction/start` is read too, when the host emits it, because
    // it is the earliest moment an in-flight ask's array is known to be gone.
    // Either phase bumps the compaction generation; an ask/apply window that is
    // open DEFERS the latch re-arm instead of taking it mid-flight, so a
    // compaction during one ask cannot arm a second above-bar ask while that
    // ask's apply runs (ADR-0050's backstop still fires, at the window's end).
    if (event.type === 'compaction/start' || event.type === 'compaction/end') {
      // Our own T2 fold borrows the host's boundary (ISSUE-1435). It is not a
      // host compaction: re-arming on it would take a second baseline, and the
      // journal would name our rebuild as the host's.
      if (isOwnCompactionEvent(event)) return;
      const phase = event.type === 'compaction/start' ? 'start' : 'end';
      const armed = config.nativeCompactionBackstop;
      const entry = sessions.get(session.id);
      // The oversized-T3 retained-prefix exception (ADR-0109, Accepted 2026-12-05;
      // owner, session 8de6b4f2, user message seq 1986): the T3 splice this step
      // landed with the post-T3 depth
      // at/above the host point the hijack was predicted at, which armed the
      // entry, and this host compaction is the one the arm names. The arm is
      // one-shot and the label is start-only: one `compaction/start` row at most
      // may carry `t3-retained-prefix-above-point`, so the end phase, a second
      // start and every ordinary native row observe it cleared.
      const retainedPrefix = entry !== undefined && retainedPrefixArmApplies(entry);
      // ISSUE-1401: the host's compaction is the arm's ordinary exit; an arm the
      // current window no longer matches is cleared here too, so no later row
      // carries a label for a surface this one never measured.
      if (entry !== undefined) lowerRetainedPrefixArm(entry);
      let generation: number | null = null;
      let rearmed = false;
      let deferred = false;
      if (entry !== undefined) {
        entry.compactionGeneration += 1;
        generation = entry.compactionGeneration;
        const window = openAskWindow(entry);
        if (window !== null) {
          entry.compactionRearmDeferred = true;
          deferred = true;
          journal('native-compaction-deferred', { sessionId: entry.sessionId,
            seq: event.seq, phase, generation, window, armed });
        } else if (phase === 'end' && armed) {
          // ISSUE-567: the billed prompt names the request the host compacted
          // away. The fresh latch's first reading must describe the surface
          // that is left, so the row is dropped and the boundary falls back to
          // its own estimate of the compacted surface.
          entry.billedPromptTokens = null;

          entry.lastAssistantOutputTokens = null;
          entry.pruneTrigger.noteNativeCompaction();
          // ADR-0104 decision 2: no baseline is set, and the baseline a pass
          // would leave is deferred to the first host-billed post-compaction
          // reading. The scale tag makes the existing ISSUE-894 guard wait for
          // that row (in this process too), so a local estimate never becomes
          // the host-scale baseline. A second cold boundary starts the deferral
          // without clearing the queue a host compaction already cleared. The
          // deferral is the tiered latch's rule; a single-tier mount has no
          // ladder and keeps the old local-baseline behaviour.
          if (config.tieredCompaction !== null && entry.pruneTrigger.enabled) {
            entry.pruneTrigger.noteColdBoundary();
            entry.latchBaselineScale = 'host';
            entry.hostReadingSeen = false;
          } else {
            entry.latchBaselineScale = null;
          }
          rearmed = true;
          // The re-arm is durable too (ISSUE-336): a restart after a native
          // compaction must not resurrect the pre-compaction baseline.
          const target = targets.get(session.id);
          if (target !== undefined) {
            writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
              triggerStateOf(entry));
          }
        }
      }
      journal('native-compaction', { sessionId: session.id, seq: event.seq,
        phase, generation, armed, rearmed,
        ...(deferred ? { deferred: true } : {}),
        ...(retainedPrefix && phase === 'start'
          ? { exception: 't3-retained-prefix-above-point' } : {}) });
      return;
    }
    // The session ended (ISSUE-350, ISSUE-418): its entry, capture and call
    // facts are dead state, but an in-flight boundary may still be reading them
    // — an ask that has not read its seed yet, a later `syncPass` pairing a
    // result with its call facts. So this branch evicts NOTHING: the release
    // path does, after the drain and the flush, once no work can read them.
    // Evicting here would turn a valid seed into a false `no-seed`.
    if (event.type === 'session/end') {
      // The drain+release appends, so it must not run inside this observer:
      // `endSession` yields out of the synchronous dispatch first, and never
      // rejects (every leg fails open), so starting it here is safe.
      void endSession(session);
      return;
    }
    return;
  }

  /** Observe one request the host dispatched; junk and our own asks are skipped. */
  function observeWire(options: unknown): void {
    // ISSUE-474: a request dispatched while `close()` runs must not re-add an
    // already-released session id to the main-wire store. See `observe`.
    if (closing) return;
    mainWire.note(options);
  }

  /**
   * The live surface projected into the seed shape — every live node, or the
   * nodes up to one result and no further (ISSUE-058 chunk P3d; ISSUE-553).
   *
   * Why a request capture is not enough: a capture holds a REQUEST, and the
   * assistant turn that made a tool call is a provider RESPONSE, not something
   * any request carries until the following step. So after a session's first
   * tool call, main's next dispatched request already ends with the prior
   * `tool` turn, and appending this result to that capture would put two `tool`
   * turns in a row — the fork's `role-conflict`, which the seed refuses as a
   * fail-open `no-seed` rather than a partial seed.
   *
   * A capture is also STALE after the product removes bytes: a turn-end
   * `forget` replaces surface nodes after that turn's last main request was
   * captured, so a fork from the capture would replay bytes the product already
   * took away. The prune lane therefore projects the WHOLE surface
   * (`stopNodeId === null`) as it stands when the ask is built, receipt and all
   * (ISSUE-553).
   *
   * Why the CUT matters where there is one: a step may land several results
   * (parallel tool calls) and the asks for them run one after another against
   * the surface as it stands at the END of the step. The ask is about the
   * result immediately above it (ADR-0022 §4), so an ask for all but the last
   * would otherwise sit under a LATER result. Cutting after this result's own
   * node gives every ask the wire state the host held when that result landed.
   *
   * It is not a second renderer: the surface nodes are re-wrapped in the host's
   * request-message shape and handed to `captureMainRequest`, the one projection
   * this package uses for a seed — the same role filter, the same text joining
   * and the same `[tool call <name> <args>]` rendering, so a surface seed and a
   * captured seed can never disagree about a shared turn.
   *
   * `system`, `tools` and the route come from the capture when one exists: they
   * are the request's fixed prefix, and the surface carries the prompt as a
   * leading `system/message` (the loop's `in-history` shape), which the
   * projection keeps where main put it. With no capture — a restarted mount has
   * observed no main request, because the session's earlier turns belong to the
   * previous process — the prefix comes from the host's logged request header
   * instead (`hostSeedPrefix`, ISSUE-606); when the host cannot supply it this
   * returns null and the caller keeps its fail-open `no-seed`.
   *
   * Returns null when the surface never reaches `stopNodeId` (a prefix that
   * cannot name its own end is not a seed for that result), yields no message at
   * all, holds a node the session holds no event for, or holds a `tool/result`
   * with no call id: an unprojectable surface is `no-seed`, never a partial
   * guess. A node type the seed does not carry (a compaction marker, a
   * `tool/call`, a turn edge) is skipped by name; only a node whose reply would
   * go missing refuses the whole projection. A raw-empty `system`, `developer`
   * or `assistant` node is skipped silently — the host projects it to no model
   * message — and a surface that yields no message after those skips is
   * `no-seed` (ISSUE-891).
   */
  function surfaceWire(session: DshMountSession, sessionId: string,
    stopNodeId: string | null,
  ): CapturedMainRequest | null {
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
    const captured = mainWire.last(sessionId);
    const prefix: SeedPrefix | null = captured !== null
      ? { system: captured.wire.system, tools: captured.wire.tools }
      : hostSeedPrefix(session, sessionId, nodes);
    if (prefix === null) return null;
    const messages: unknown[] = [];
    let reached = false;
    for (const seq of nodes) {
      const event = session.eventAt?.(seq);
      // A node with no event is a surface this projection cannot reach for
      // certain; the whole surface is no seed rather than a seed missing a turn.
      if (event === undefined) return null;
      const data = isRecord(event.data) ? event.data : {};
      if (event.type === 'tool/result') {
        const callId = callIdOf(event);
        // A result with no call id cannot be paired with its call, so dropping
        // it would leave an assistant tool-call with no reply — a partial seed.
        // `observe` already refuses to give such a result an identity above;
        // here the whole surface is no seed rather than a fork missing a turn.
        if (callId === null) return null;
        const message = isRecord(data['message']) ? data['message'] : {};
        // ADR-0010 / ISSUE-026: the ask sends main's own message objects, so the
        // seed carries the host's own projection of this node where the host can
        // make one. `deriveEventMessage` is what `session.deriveMessages()` runs
        // per node, and the object it returns is frozen and shared with the
        // loop's own request; the rebuilt record stays the fallback for a host
        // that states no projection seam (then the ask re-renders, as before).
        const derived = typeof session.deriveEventMessage === 'function'
          ? session.deriveEventMessage(event) : null;
        messages.push(isRecord(derived) ? derived
          : { role: 'tool', toolCallId: callId, content: message['content'] });
        if (stopNodeId !== null && resultNodeId(sessionId, callId) === stopNodeId) {
          reached = true;
          break;
        }
        continue;
      }
      const role = event.type === 'user/message' ? 'user'
        : event.type === 'assistant/message' ? 'assistant'
          : event.type === 'system/message' ? 'system'
            : event.type === 'developer/message' ? 'developer' : null;
      if (role === null) continue;
      const message = role === 'user' ? data : isRecord(data['message']) ? data['message'] : {};
      // ISSUE-891: a raw-empty `system`, `developer` or `assistant` node is the
      // host's own delete idiom (`writeEmptyRange`, src/port.ts:735), which
      // `deriveEventMessage` projects to NO model message. Pushing it would put
      // a contentless system message into the ask's prefix, and DeepSeek refuses
      // that as `empty in-history system update`. The check reads the RAW
      // content, never the seed's joined text: a thinking-only, image-only or
      // unserializable-tool-call assistant turn still carries content and stays.
      // A `user` node is kept unconditionally, exactly as the host keeps it.
      if (role !== 'user' && isRawEmptyContent(message['content'])) continue;
      const derivedRole = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event) : null;
      messages.push(isRecord(derivedRole) ? derivedRole : { role, content: message['content'] });
    }
    if (stopNodeId !== null && !reached) return null;
    if (messages.length === 0) return null;
    const history = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined;
    const projected = captureMainRequest({ sessionId, system: prefix.system,
      tools: prefix.tools, messages,
      ...(history === undefined ? {} : { toolHistory: history }),
      ...(captured === null || captured.provider === null ? {} : { provider: captured.provider }),
      ...(captured === null || captured.model === null ? {} : { model: captured.model }),
      // ISSUE-1281: the call parameters ride with the route. A surface seed takes
      // the reasoning level from the same capture it takes `provider`/`model`
      // from, so the ask grown from this fork sends the level main was sent with.
      ...(captured === null || captured.reasoningEffort === undefined
        ? {} : { reasoningEffort: captured.reasoningEffort }) });
    // ISSUE-891: a surface whose every message was skipped projects nothing; an
    // empty message list is no seed, never a fork with no conversation in it.
    return projected !== null && projected.wire.messages.length > 0 ? projected : null;
  }

  /**
   * The seed's fixed prefix from the host's own log when no main request has
   * been observed yet (ISSUE-606).
   *
   * Why a capture can be missing over a healthy surface: after a restart the
   * session's earlier turns were dispatched by the PREVIOUS process, so this
   * mount's `llm/stream` observer has seen nothing, and the first request of the
   * new process is the one that will carry the answer to this ask — a request
   * cannot seed itself. The host logs the prefix durably anyway: every request
   * appends its `request/header` (the call `config` plus the assembled tool
   * schemas), and `Session.requestHeader()` returns the latest one
   * (`@deepseek-ai/dsh-session` `lib/types/index.d.ts:311`; `EpochHeader` in
   * `lib/types/types.d.ts:223`) — the same read this mount already trusts for
   * the ask route (`./route.ts`).
   *
   * The system prompt is not in that header by design (`system?: never`): the
   * host carries it as the surface's node 0, a `system/message` event, which the
   * projection keeps where the host put it. The prompt is never guessed and the
   * system slot stays `''` — exactly what a captured loop-built request states,
   * because a loop-built request leaves the slot undefined and the prompt is the
   * leading message. ADR-0077: a surface whose node 0 is something else is
   * recorded on the `seed-prefix` line (`promptNode: false`) and seeded anyway.
   *
   * The prompt node and the tool list are FACTS the line records, not gates
   * (ADR-0077). A header that states no tools (or no `tools` key at all) seeds
   * `tools: []`: core hashes whatever array it is handed (`seedFork`,
   * packages/core/src/judge/fork.ts:161-183) and the projection already defaults
   * a missing list to `[]` (`captureMainRequest`, src/main-wire.ts:150-151). Only
   * a real absence refuses — no header at all, a throw from the host read, or a
   * tool entry that is not a named schema (a blank name or a non-record; a
   * partial list is not a tool list). Null means one `seed-prefix` line naming
   * the reason, and the caller keeps its named `no-seed`.
   */
  function hostSeedPrefix(session: DshMountSession, sessionId: string,
    nodes: readonly number[],
  ): SeedPrefix | null {
    const refuse = (reason: string): null => {
      journal('seed-prefix', { sessionId, source: 'request-header', reason });
      return null;
    };
    const head = nodes[0];
    const first = head === undefined ? undefined : session.eventAt?.(head);
    // ADR-0077: the prompt node is a fact about the surface, not a gate. The
    // system slot stays `''` either way, because the header carries no prompt.
    const promptNode = first !== undefined && first.type === 'system/message';
    let header: unknown;
    try {
      header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
    } catch (error) {
      return refuse(`header-threw: ${messageOf(error)}`);
    }
    // No header at all (an old or fake host) is a real absence: there is no
    // prefix to rebuild from, so this one still refuses.
    if (!isRecord(header)) return refuse('no-header');
    // ADR-0077: an absent or empty tool list is a fact about the host's request,
    // not a defect; only a list that is present and not well formed refuses.
    const tools = Array.isArray(header['tools']) ? header['tools'] : [];
    if (!tools.every(tool => isRecord(tool) && typeof tool['name'] === 'string'
      && tool['name'].trim() !== '')) {
      return refuse('malformed-tools');
    }
    journal('seed-prefix', { sessionId, source: 'request-header', tools: tools.length,
      promptNode });
    return { system: '', tools };
  }

  /**
   * The ask/apply window open right now, as the journal names it (ISSUE-501):
   * `prune` while a bulk pass and its applies run, or null. A compaction
   * observed inside the window does not re-arm the depth latch mid-flight.
   */
  function openAskWindow(entry: RacoonsSessionEntry): 'prune' | null {
    return entry.pruneWindows > 0 ? 'prune' : null;
  }

  /**
   * Take a compaction's deferred latch re-arm once no ask/apply window is open
   * (ISSUE-423). The re-arm is the shipped backstop (ADR-0050): the surface was
   * rewritten, so the prior baseline does not describe it. It runs here rather
   * than mid-ask, and rides the round file like the direct observation does.
   */
  function flushDeferredCompaction(entry: RacoonsSessionEntry): void {
    if (!entry.compactionRearmDeferred || openAskWindow(entry) !== null) return;
    entry.compactionRearmDeferred = false;
    if (!config.nativeCompactionBackstop) return;
    // ISSUE-567: same rule as the direct observation above — the pre-compaction
    // billed row does not describe the surface the host left behind.
    entry.billedPromptTokens = null;

    entry.lastAssistantOutputTokens = null;
    entry.pruneTrigger.noteNativeCompaction();
    if (config.tieredCompaction !== null && entry.pruneTrigger.enabled) {
      entry.pruneTrigger.noteColdBoundary();
      entry.latchBaselineScale = 'host';
      entry.hostReadingSeen = false;
    } else {
      entry.latchBaselineScale = null;
    }
    const target = targets.get(entry.sessionId);
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
        triggerStateOf(entry));
    }
  }

  /**
   * Why a paid ask must not run right now, read BEFORE the send by the prune
   * pass (ISSUE-426). One ledger read answers both healthy-or-not questions:
   *
   * - the read throws (the refusing ledger of a failed open) → `ledger-unavailable`;
   * - an unfinished `prepared` intent → `recovery-pending`: core's next pass
   *   would return `recovery-pending` and apply nothing, so the paid ask would
   *   be bought for an apply that cannot land.
   *
   * `null` means the ask may run. Any read failure is a standdown, never a
   * throw: the lane does nothing and later passes still run.
   */
  async function ledgerStanddown(entry: RacoonsSessionEntry):
  Promise<'ledger-unavailable' | 'recovery-pending' | null> {
    try {
      const prepared = new Set<string>();
      const finished = new Set<string>();
      for await (const row of entry.ledger.events(entry.sessionId)) {
        const event = row.event;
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

  /**
   * Open the host's native command card (ISSUE-372; ADR-0062 D1): `command/run`
   * under `ASK_CARD_NAME`, paired by a minted id. The returned handle settles it
   * with `command/done`, exactly once; ISSUE-404 moved the settle to the caller
   * so a pass can close the card only after its append/apply leg, with the whole
   * pass's outcome rather than the ask's alone.
   *
   * Both appends are log-only (no `surfaceOp`): the pair never enters the model
   * surface, takes no lock and opens no turn, the same shape the host's own
   * command executor writes. A card append that throws is contained — the ask
   * must still run and settle — so a failed open skips the close and a failed
   * close only warns.
   */
  function openAskCard(session: DshMountSession): {
    settle(kind: 'success' | 'error', text: string): void;
  } {
    const commandId = `cremator-ask-${randomUUID()}`;
    let opened = true;
    try {
      // `source` is the host event's required slot; its only variant is `user`.
      session.append('command/run', { commandId, name: ASK_CARD_NAME,
        source: { kind: 'user' } });
    } catch (error) {
      opened = false;
      const message = messageOf(error);
      // The card could not open, so there is nothing to close; the line names
      // that failure and the ask still runs and settles (ISSUE-429).
      journal('ask-card-error', { sessionId: session.id, phase: 'open', commandId, message });
      safeWarn(`ask card open: ${message}`);
    }
    let settled = false;
    return {
      settle(kind, text) {
        if (settled) return;
        settled = true;
        if (!opened) return;
        try {
          session.append('command/done', { commandId, kind, text });
        } catch (error) {
          const message = messageOf(error);
          // `cardKind` (not `kind`) carries the card outcome: `kind` is the
          // journal record's own discriminator and must not be overwritten.
          journal('ask-card-error', { sessionId: session.id, phase: 'close',
            commandId, cardKind: kind, message });
          safeWarn(`ask card close: ${message}`);
        }
      },
    };
  }

  /**
   * Run one prune pass (ISSUE-022 chunks 5–6): the snapshot and the transcript
   * come from the port; the ask goes through the host's own model seam. The round ordinal is persisted beside the session's ledger, so a
   * resumed process continues the count instead of starting at round 1.
   *
   * Record-only stays the structural default: a pass whose mount has no window
   * configured stands down BEFORE the ask (ADR-0078; ISSUE-620), because nothing
   * it could ask about can be applied. When a window IS configured the
   * enforcement mode decides — `apply` hands the merged document to the
   * engine's `{kind:'prune'}` input, which plans one checkpoint-revert for the
   * whole pass (one epoch break, ADR-0009); `record-only` still records.
   */
  async function runPrune(session: DshMountSession,
    existing?: RacoonsSessionEntry, signal?: AbortSignal): Promise<RecordOnlyPruneOutcome | null> {
    return (await runPrunePass(session, existing, signal)).outcome;
  }

  /**
   * One pass plus the command-card outcome for it (ISSUE-535). A `/cremate`
   * command's request is taken here, by marker message id, and its waiter is
   * settled on every exit — finished with the applied removal count, or failed
   * with the pass's own named failure — so the card can never outlive the pass.
   */
  async function runPrunePass(session: DshMountSession,
    existing?: RacoonsSessionEntry, signal?: AbortSignal,
    cremateMessageId?: string, autoTieredT1?: boolean): Promise<{
      readonly outcome: RecordOnlyPruneOutcome | null;
      readonly result: CrematePassResult;
    }> {
    const cremate = cremateMessageId === undefined
      ? undefined : takeCremate(session.id, cremateMessageId);
    let passResult: CrematePassResult =
      { status: 'failed', code: 'failed', message: 'the cremation pass did not settle' };
    try {
      const outcome = await runPruneOutcome(session, existing, signal,
        (result) => { passResult = result; }, autoTieredT1);
      return { outcome, result: passResult };
    } finally {
      settleCremate(cremate, passResult);
    }
  }

  /**
   * ADR-0100 / ADR-0122: the one tier-1 pass a tier-2 fold runs first. The host
   * point and the popover's `T2 cremate now` item call this same function, so
   * both price their fold on the same post-pass surface and both set their
   * baseline from it (ISSUE-1301). `ok` is the pass's own success bit; a pass
   * that fails or throws leaves the pre-pass reading in charge, exactly as
   * ADR-0099 decision 10 states.
   */
  async function runForcedTierOne(input: {
    readonly session: DshMountSession;
    readonly entry: RacoonsSessionEntry;
    readonly ordinals: { turn: number; step: number };
    readonly signal: AbortSignal | undefined;
    readonly prefix: Parameters<typeof measureRequest>[2];
    readonly fallbackWindow: number | null;
  }): Promise<ForcedT1Outcome> {
    const { session, entry, ordinals, signal, fallbackWindow } = input;
    let pass: CrematePassResult | null = null;
    let failure: string | null = null;
    try {
      const forced = await runPrunePass(session, entry, signal, undefined, true);
      pass = forced.result;
    } catch (error) {
      failure = messageOf(error);
    } finally {
      // `runPruneOutcome` closes its own lane; the hijack's lane stays open
      // until the fold or the summary lands.
      passRunning.add(session.id);
    }
    const ok = failure === null && pass?.status === 'finished';
    let postPassReading: number | null = null;
    let postPassSource: 'host' | 'fallback' | null = null;
    if (ok) {
      // The post-pass reading: the host's own meter over the surface the pass
      // left, with the mount's own estimate as the probe's fallback input. A
      // probe that cannot answer leaves the pre-pass reading in charge.
      try {
        const after = await entry.port.snapshot();
        const local = measureRequest(entry, after, input.prefix);
        const next = options.hostCompaction === undefined ? null
          : await options.hostCompaction(session,
            { reading: local.totalTokens, windowTokens: fallbackWindow }, signal);
        if (next !== null && next.found) {
          postPassReading = next.reading;
          postPassSource = next.source;
        }
      } catch {
        // No fresh reading; the hijack keeps the pre-pass one.
      }
    }
    journal('tier-hijack-t1', {
      sessionId: entry.sessionId, turn: ordinals.turn, step: ordinals.step,
      reason: 'hijack-forced',
      outcome: failure !== null ? 'error' : pass?.status ?? 'unknown',
      ...(pass?.status === 'finished' ? { removed: pass.removed } : {}),
      ...(pass?.status === 'failed' ? { code: pass.code, message: pass.message } : {}),
      ...(failure === null ? {} : { message: failure }),
      postPassReading,
    });
    return { ok, reading: postPassReading, source: postPassSource };
  }

/**
 * ISSUE-1376 (owner ruling, 2026-12-09): a fold lands as one replacement
 * message, not a reprint of every rebuilt row.
 *
 * The forced tier-1 pass a fold runs first (ADR-0100, ISSUE-1301) leaves its
 * judged verdicts in the hand-off, and the `agent/request` listener writes the
 * block those verdicts plan at the very request this fold's step then sends —
 * against the surface the fold has just replaced. Its receipt would span the
 * fold's own row and every copy after it would print again as a new node. The
 * fold's one replacement already covers the whole span those units stood in,
 * so the batch is spent here: gone from the map, and cleared from the durable
 * fact with the same unit ids so a reopen cannot re-arm it (ISSUE-771).
 */
function spendFoldedHandoff(sessionId: string,
  target: ResolvedRacoonsStorage | undefined): void {
  const pending = options.rebuildHandoffs?.get(sessionId);
  if (pending === undefined) return;
  options.rebuildHandoffs?.delete(sessionId);
  if (target !== undefined) {
    clearRebuildHandoff(target, sessionId,
      [...pending.verdicts.map(verdict => verdict.unitId), ...pending.removedUnits.keys()],
      journal);
  }
  journal('rebuild-fold-spent', { sessionId,
    verdicts: pending.verdicts.length, removedUnits: pending.removedUnits.size });
}

/**
 * ADR-0122 / ISSUE-1301: one tier-2 fold for the popover's `T2 cremate now`
 * item. The command's marker turn is the open turn the splice needs, so the
 * fold runs here exactly as the hijack's does, and since the owner's
 * 2026-12-08 ruling that means the whole of it: the forced tier-1 pass with its
 * ask, the dry quote on the post-pass reading, the same write test, the same
 * ledger and journal rows, and tier 3 when the fold misses. What a press still
 * does not get is the queue gate (the item folds whatever the tier state is);
 * the host's own compaction line is what that gate is for. ADR-0132 (the
 * owner's 2026-12-09 ruling) takes the tier-2 line out of the press's write
 * test as well: a press folds whatever the fold can fold, and the automatic
 * ladder keeps the line.
 */
async function runManualTier2(session: DshMountSession, entry: RacoonsSessionEntry,
  ordinals: { turn: number; step: number }, signal: AbortSignal | undefined,
  cremateMessageId: string): Promise<CrematePassResult> {
  const cremate = takeCremate(session.id, cremateMessageId);
  let result: CrematePassResult = { status: 'failed', code: 'failed',
    message: 'the fold did not settle' };
  try {
    const tiered = config.tieredCompaction;
    if (tiered === null) {
      result = { status: 'failed', code: 'failed',
        message: 'tiered compaction is off for this chat' };
      return result;
    }
    const windowTokens = config.contextWindowTokens ?? entry.windowTokens;
    if (windowTokens === null) {
      // The same refusal a tier-1 pass gives a chat with no window: nothing it
      // could fold to can be priced (ADR-0078, ISSUE-620).
      result = { status: 'failed', code: 'no-window', message: '' };
      return result;
    }
    syncPass(entry, session);
    const prefix = mainWire.last(entry.sessionId)?.wire ?? null;
    const snapshot = await entry.port.snapshot();
    const estimate = measureRequest(entry, snapshot, prefix);
    // The reading is the trigger's last host-billed observation when there is
    // one; a chat that never saw a host row prices its fold on its own surface.
    const billed = entry.billedPromptTokens;
    const reading = billed ?? estimate.totalTokens;
    // ADR-0129 decision 5: the host's own count after the fold, asked for the
    // fold's row only; a press starts no tier 3 from it.
    const hostCompaction = options.hostCompaction;
    const hostProbe = hostCompaction === undefined ? {} : {
      probeHostCount: (fallbackReading: number) => hostCompaction(session,
        { reading: fallbackReading, windowTokens }, signal),
    };
    passRunning.add(session.id);
    try {
      const outcome = await runHijackPoint({
        ...hostProbe,
        session, entry, tiered,
        turn: ordinals.turn, step: ordinals.step,
        reading, estimate, prefix,
        llm: options.llm,
        target: targets.get(entry.sessionId),
        journal, syncPass, measureRequest,
        ...(options.estimateMessage === undefined
          ? {} : { estimateMessage: options.estimateMessage }),
        ...(options.flush === undefined ? {} : { flush: options.flush }),
        ...(signal === undefined ? {} : { signal }),
        timeoutMs: config.judgeTimeoutMs,
        hijack: { reading, thresholdTokens: reading, windowTokens,
          source: billed === null ? 'fallback' : 'host' },
        // ISSUE-1301: the press runs the automatic tier 2 entire, so the forced
        // tier-1 pass is the host point's own function with the same arguments,
        // and the fold is priced on the post-pass reading it returns.
        runForcedT1: () => runForcedTierOne({ session, entry, ordinals, signal, prefix,
          fallbackWindow: config.contextWindowTokens ?? entry.windowTokens }),
        manual: { label: MANUAL_T2_LABEL },
      });
      const report = outcome.manual;
      if (report === undefined) return result;
      if (report.written) {
        // ISSUE-1376: the fold's one replacement is the whole write this step
        // makes; the batch the forced pass judged is spent with it.
        spendFoldedHandoff(entry.sessionId, targets.get(entry.sessionId));
        // ISSUE-1310 (owner ruling, 2026-12-09): the depth of the whole chat
        // is counted when the fold is priced — the fold text plus the kept
        // tail, on the counter that priced the fold — so the card waits for
        // no host reading. `postFoldTokens` is a priced projection, never that
        // depth. The saving is the fold's own price, off the quote alone.
        result = { status: 'folded', postTokens: report.wholeChatTokens,
          savedTokens: report.savedTokens, countSource: report.wholeChatTokensSource };
        return result;
      }
      // ISSUE-1301: a miss runs tier 3, as the automatic ladder's miss does, so
      // the card says what tier 3 left instead of that nothing happened.
      if (report.tier3 === 'written') {
        // ISSUE-1447: one press reports one measurement. The depth is the whole
        // chat the summary left, counted when the summary was written on the
        // fold card's population and meter; the saving is the summary's own
        // price. A press with no host reading says so instead of subtracting
        // the local estimate from the billed row.
        result = { status: 'summarized', postTokens: report.wholeChatTokens,
          savedTokens: report.savedTokens,
          countSource: report.wholeChatTokensSource,
          deferredHostReading: billed === null };
        return result;
      }
      result = { status: 'fold-skipped', text: manualFoldSkipText(report) };
      return result;
    } finally {
      passRunning.delete(session.id);
    }
  } finally {
    settleCremate(cremate, result);
  }
}
  /** The pass itself; `note` records its command-card outcome at every exit. */
  async function runPruneOutcome(session: DshMountSession,
    existing: RacoonsSessionEntry | undefined, signal: AbortSignal | undefined,
    note: (result: CrematePassResult) => void,
    autoTieredT1?: boolean): Promise<RecordOnlyPruneOutcome | null> {
    // Reached from `runStep` (which hands its own entry in, ISSUE-401/416) or
    // directly by a rig/test, where a retryable open surfaces as
    // `RacoonsStorageRetryError` to the caller — the same seam every other
    // boundary uses. Re-entering `sessionFor` here would hit the ISSUE-416
    // closing guard on a step that was already in flight at close.
    const entry = existing ?? await sessionFor(session.id, session, signal);
    // A direct `runPrune` may reach this path without a preceding `runStep`.
    // ADR-0071 needs the resolved window before the apply leg reads it.
    await refreshBoundaryWindow(entry, signal);
    // ADR-0130: one line per session names the two numbers a pass with no window
    // reads, so a run can tell a fallback bar from half a real window.
    if (entry.windowTokens === null && !entry.windowFallbackJournaled) {
      entry.windowFallbackJournaled = true;
      journal('prune-window-fallback', { sessionId: entry.sessionId,
        t1BarTokens: config.windowlessT1BarTokens,
        escalationTokens: config.windowlessEscalationTokens });
    }
    pruneRequests.delete(session.id);
    // ISSUE-947: the typed request is one-shot: the pass this boundary starts
    // consumes it, so its durable copy clears here even when the pass stands
    // down below. A later mount must not replay a request this pass settled.
    // ISSUE-1127: only the record this mount captured is this pass's request;
    // a peer mount's record is left for its own mount to consume.
    const consumed = durableTargetOf(entry.sessionId);
    const captured = capturedTypedRequests.get(entry.sessionId);
    if (consumed !== null && captured !== undefined) {
      // ISSUE-1166: the reader answers null for a refused document read too
      // (ISSUE-1165), so a null that could be one keeps the capture's token
      // and owner owed instead of reading as an absent record.
      const { current, refused } = readTypedPruneRequestTellingRefusal(consumed, journal,
        entry.sessionId);
      if (current !== null && isCapturedTypedRequest(entry.sessionId, current)) {
        // ISSUE-1159/1162: a refused clear is owed to this process; the release
        // retries it by the record's identity, not through this capture.
        if (!writeTypedPruneRequest(consumed, null, journal, entry.sessionId)) {
          oweTypedClear(entry.sessionId, consumed, current);
        }
      } else if (current === null && refused) {
        oweTypedClear(entry.sessionId, consumed, {
          seq: null,
          ...(captured.token === undefined ? {} : { token: captured.token }),
          ...(captured.owner === undefined ? {} : { owner: captured.owner }),
        });
      }
    }
    capturedTypedRequests.delete(entry.sessionId);
    syncPass(entry, session);
    const snapshot = await entry.port.snapshot();
    entry.pruneRounds += 1;
    // ISSUE-404: the card is opened only after the standdown check (a pass that
    // sends nothing has no ask to show) and settles in the `finally` below,
    // after the apply leg, with the whole pass's outcome. Its default is the
    // honest one: an unsettled pass is an error, never a success.
    let card: ReturnType<typeof openAskCard> | null = null;
    let pruneWindowOpen = false;
    // ADR-0079: the pass's outcome feeds the durable withheld ids in the
    // `finally`, whatever path the pass took after the merge.
    let passOutcome: RecordOnlyPruneOutcome | null = null;
    // ISSUE-1148: the units an applied removal dropped ride the pass-end
    // publish's `releasedUnitIds`, so the same write drops their keep rows.
    let releasedUnitIds: string[] = [];
    let cardText: { kind: 'success' | 'error'; text: string } =
      { kind: 'error', text: 'the cremation pass did not settle' };
    passRunning.add(session.id);
    try {
      // The paid ask is refused before it is sent when the write it depends on
      // cannot land (ISSUE-426): a refusing ledger or a recovery-pending intent
      // stands the pass down by name. The pass does nothing and later passes
      // still run (fail-open).
      const standdown = await ledgerStanddown(entry);
      if (standdown !== null) {
        journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
          reason: standdown });
        note({ status: 'failed', code: 'ask-refused',
          message: `the pass stood down: ${standdown}` });
        return null;
      }
      // ADR-0130 (owner ruling 2026-12-08): "you dont need a window to run a
      // pass". An unknown window no longer stands the pass down — the table runs,
      // the guard accepts the null window, and the apply leg applies the document
      // it is handed. Only the two lines that would have been sized by the window
      // read the configured fallback numbers instead.
      card = openAskCard(session);
      // ISSUE-423: the ask and its apply run inside the prune window. A
      // compaction observed here defers the latch's re-arm instead of clearing
      // the pass's baseline mid-flight; the ask's own generation decides whether
      // the document may still apply.
      const passGeneration = entry.compactionGeneration;
      // ISSUE-548: snapshot the host's own surface counters with the generation.
      const passSurface = surfaceStampOf(session);
      entry.pruneWindows += 1;
      pruneWindowOpen = true;
      const outcome: RecordOnlyPruneOutcome = await runRecordOnlyPrune({
          sessionId: entry.sessionId,
          snapshot,
          transcript: entry.port.transcript(),
          // ADR-0079: the scope items beside the surface, carrying an
          // arguments row's tool name and target from its `tool/call` row.
          scopeTranscript: entry.port.scopeTranscript(),
          round: entry.pruneRounds,
          barBytes: config.barBytes,
          episodeNoNewPathSteps: config.episodeNoNewPathSteps,
          // ADR-0079, ADR-0085, ADR-0088: unit scope, resolved once at mount.
          // `results` is the shipped scope; `expanded` adds the scope kinds where
          // `forgetall` is applied (rebuilt, receipted, recallable) and others stay withheld.
          askScope: config.pruneAskScope,
          // ADR-0081: the turn layout, resolved once at mount. The product
          // default is `single` (owner ruling 2026-11-30); `per-kind` runs one per kind.
          turns: config.pruneAskTurns,
          // ADR-0079 decision 8: an id this session already judged withheld is
          // not re-asked while its bytes stand. Read from the durable round
          // file at mount and updated by each pass below.
          withheldUnitIds: entry.withheldUnitIds,
          // The dedupe classes (ADR-0037; ISSUE-145; ISSUE-151). Both switches
          // ship off and are on only when the row turned them on.
          classes: {
            supersededByReread: config.dedupeSupersededByReread,
            callEcho: config.dedupeCallEcho,
          },
          // ISSUE-221: the bulk ask's grammar, resolved from the row; absent is
          // `3option`, the shipped contract byte for byte.
          grammar: config.pruneAskGrammar,
          // ISSUE-508: the session's first depth table states the 70 percent
          // share line; every later one 40. The flag moves only when a table ask
          // actually left the seam, and is persisted beside the round so a
          // restart's first table ask states the later share.
          firstTrigger: !entry.tableAskFired,
          onTableAskLeft: () => {
            if (entry.tableAskFired) return;
            entry.tableAskFired = true;
            const askTarget = targets.get(entry.sessionId);
            if (askTarget !== undefined) {
              writeTableAskFired(askTarget, true, journal, entry.sessionId);
            }
          },
          ...(options.llm === undefined ? {} : { llm: options.llm }),
          route: () => resolveRoute(entry.host ?? session),
          // ISSUE-553: the seed is a projection of the LIVE surface, not the
          // capture. A turn-end `forget` replaces the surface after that turn's
          // last main request was captured, so a fork from the capture would
          // replay bytes the product already removed. No capture, or a surface
          // the projection cannot reach, is the named `no-seed` path — never a
          // partial fork.
          seed: () => surfaceWire(session, entry.sessionId, null),
          journal,
          timeoutMs: config.judgeTimeoutMs,
          // ISSUE-405: the host's pre-step signal preempts a cancelled prune
          // turn instead of waiting out the deadline.
          ...(signal === undefined ? {} : { signal }),
        });
      if (outcome.refusedFor !== null) {
        // No request left the seam for this pass: the card names the refusal,
        // never the ask's success text.
        cardText = { kind: 'error', text: `cremation ask refused: ${outcome.refusedFor}` };
        note({ status: 'failed', code: 'ask-refused',
          message: `cremation ask refused: ${outcome.refusedFor}` });
      } else if (outcome.plan.askRows.length === 0) {
        // A pass with nothing to ask makes no model call. The card is still the
        // pass's visible trace, so it says exactly that (ISSUE-404).
        cardText = { kind: 'success', text: 'cremation pass: no ask was sent' };
      }
      // The apply leg (ISSUE-022 chunk 6; ADR-0009): one engine event for the
      // whole pass, so the guard validates once and the pass costs exactly one
      // checkpoint-revert. A mount with no window never reaches this line: the
      // pass stood down before the ask (ADR-0078; ISSUE-620). ISSUE-423: a
      // compaction during the ask invalidated the array this document planned
      // against, so it is refused by name instead of recording a receipt for
      // the pre-ask array.
      if (entry.compactionGeneration !== passGeneration) {
        cardText = { kind: 'error', text: 'cremation ask refused: compaction-generation-changed' };
        journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
          reason: 'compaction-generation-changed', passGeneration,
          compactionGeneration: entry.compactionGeneration });
        note({ status: 'failed', code: 'changed',
          message: 'cremation ask refused: compaction-generation-changed' });
        return null;
      }
      // ISSUE-548: the host's counters catch a rewrite that emitted no
      // compaction events. The pass itself appends nothing to the surface
      // between this snapshot and the apply, so any move here is external.
      if (passSurface !== null && surfaceAdvanced(session, passSurface)) {
        const now = surfaceStampOf(session);
        cardText = { kind: 'error', text: 'cremation ask refused: surface-generation-changed' };
        journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
          reason: 'surface-generation-changed',
          askReplaceGeneration: passSurface.replaceGeneration,
          replaceGeneration: now?.replaceGeneration ?? null,
          askContentGeneration: passSurface.contentGeneration,
          contentGeneration: now?.contentGeneration ?? null });
        note({ status: 'failed', code: 'changed',
          message: 'cremation ask refused: surface-generation-changed' });
        return null;
      }
      // ISSUE-1028: only a pass that survives BOTH staleness guards may settle.
      // The verdicts, the keeps, the durable round and the rebuild handoff all
      // read this slot, so a refused pass must leave it null: its answer was
      // judged against a surface that no longer stands.
      passOutcome = outcome;
      const applied = await applyPrunePass({ sessionId: entry.sessionId, engine: entry.engine,
        application: outcome.application, round: outcome.plan.round,
        windowTokens: entry.windowTokens, journal,
        // Read for the journal line only: the engine decides, and its answer is
        // what the line reports (CRITIC-022 P2 #8).
        enforcement: config.enforcement,
        revertHistory: entry.adapter.capabilities.revertHistory,
        // ISSUE-1427: the port keeps the refused revert's own code and
        // sentence; the line names them beside the engine's `unsupported`.
        refusal: () => entry.port.refusal?.() ?? null });
      // ISSUE-436: the pass's applied row supersedes the crash-window receipt.
      if (applied !== null && applied.status === 'applied') {
        collectSettledReceipt(entry, applied.intentId);
        // ADR-0101 decision 4: a unit this pass actually dropped stops being
        // kept, so a later fold reads its receipt as the receipt path and not
        // as content. Only an applied removal releases a keep; a refused or
        // cancelled plan leaves the unit live and the keep stands.
        for (const removal of outcome.application?.removals ?? []) {
          entry.keptUnits.delete(removal.unitId);
          releasedUnitIds.push(removal.unitId);
        }
      }
      // The command card counts what the apply leg actually landed: a pass the
      // engine skipped (record-only, nothing planned) removed nothing, whatever
      // the plan proposed. A mount with no window never reaches this line — the
      // pass stood down before the ask (ADR-0078; ISSUE-620) — so an unresolved
      // window is not a card outcome here any more.
      const planned = outcome.application?.removals.length ?? 0;
      if (outcome.refusedFor === null) {
        if (planned > 0 && applied === null) {
          note({ status: 'failed', code: 'failed',
            message: 'the apply leg produced no result' });
        } else {
          note({
            status: 'finished',
            removed: applied !== null && applied.status === 'applied' ? planned : 0,
            bytesRemoved: applied !== null && applied.status === 'applied'
              ? applied.removedBytes ?? 0 : 0,
          });
        }
      }
      if (outcome.refusedFor === null && outcome.plan.askRows.length > 0) {
        // The pass's own totals: rows still refused after the one re-ask, and
        // rows a halt left undecided (ISSUE-177 — a dead stream defers, it
        // does not refuse). Either means the ask did not fully settle.
        const totals = outcome.attempts?.pass;
        const unsettled = (totals?.finalRefusals ?? 0) + (totals?.deferred ?? 0);
        cardText = unsettled > 0
          ? { kind: 'error', text: 'the model left rows undecided' }
          : { kind: 'success', text: 'cremation ask settled' };
        // ISSUE-1087: a removal the apply landed outranks the ask residue. The
        // finished note above already named the applied count; this note must
        // not overwrite it with the "nothing was removed" sentence when a
        // halted ask also left rows undecided.
        const landed = applied !== null && applied.status === 'applied' && planned > 0;
        if (unsettled > 0 && !landed) note({ status: 'failed', code: 'ask-refused',
          message: 'the model left rows undecided' });
      }
      // ISSUE-462: the card reads the APPLY result too, not the ask totals
      // alone. Planned removals the engine refused did not settle, so the
      // visible trace names the status and the guard's own issue code.
      // `unchanged` is not an error: record-only is an explicit opt-out that
      // plans nothing.
      if (applied !== null && applied.status !== 'applied' && applied.status !== 'unchanged') {
        const codes = applied.validation?.ok === false
          ? applied.validation.issues.map(issue => String(issue.code)) : [];
        cardText = { kind: 'error', text: `cremation apply ${applied.status}`
          + (codes.length === 0 ? '' : `: ${codes.join(', ')}`) };
        note({ status: 'failed', code: 'failed', message: cardText.text });
      }
      return outcome;
    } catch (error) {
      // A caller bug inside core's planners is the only throw; a host must
      // still see its step finish, so it lands as a named record.
      journal('prune-error', { sessionId: entry.sessionId,
        message: error instanceof Error ? error.message : String(error) });
      // ISSUE-404: an apply/host failure is the card's outcome, not a
      // success that hides the failed leg.
      cardText = { kind: 'error', text: `cremation pass failed: ${messageOf(error)}` };
      note({ status: 'failed', code: 'failed', message: `cremation pass failed: ${messageOf(error)}` });
      return null;
    } finally {
      passRunning.delete(session.id);
      // ISSUE-816: the billed row names the surface before the pass. A pass that
      // removed bytes leaves it stale-high, so a request that fails after the
      // pass would set the next baseline from a depth the surface never had.
      // The pass end drops its own row exactly as a native compaction drops
      // its own (ISSUE-567, above): the next observation falls back to the
      // boundary's estimate of the surface the pass left.
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      // CRITIC-022 P1-1: a pass ends here whether it applied, refused or threw,
      // and every ending re-arms the latch. The next observation — the pass's
      // post-removal reading — is the new baseline, so the next fire needs one
      // re-arm bar of NEW growth past what the pass left, or a below-bar
      // excursion (ADR-0050 Amendment 2026-11-18). One pass (or one throw) can
      // no longer close the latch for the rest of the session. In tiered mode
      // every pass is a tier-1 pass — an automatic T1 and a manual `/cremate`
      // alike (owner ruling 2026-12-03, ISSUE-1000) — so the next billed reading
      // evaluates the 40% soft line for T2 escalation.
      const tieredLadderOn = config.tieredCompaction !== null
        && config.tieredCompaction.enabled;
      if (autoTieredT1 === true || tieredLadderOn) {
        entry.pruneTrigger.noteT1Completed();
      } else {
        entry.pruneTrigger.notePassCompleted();
      }
      // The round and the re-armed latch persist together (ISSUE-022 chunk 6;
      // ISSUE-336): the ordinal was consumed in memory above, so it lands even
      // when the pass threw. A write failure is journaled inside and never
      // fails the pass.
      const target = targets.get(entry.sessionId);
      // ISSUE-1029: this bookkeeping is in-memory state, not durable state. An
      // in-memory mount (or a refused storage id) must still remember what it
      // judged: otherwise a withheld unit is asked again at every pass and a
      // kept unit never reaches the tier-2 fold (ADR-0101).
      //
      // ADR-0079: each withheld verdict adds its unit id to the set; the id is
      // the content's identity, so a changed body yields a new id and is asked
      // again. Nothing about this is a removal — the verdict applied no bytes,
      // so there is no receipt, recall id or ledger row.
      for (const verdict of passOutcome?.application?.withheld ?? []) {
        entry.withheldUnitIds.add(verdict.unitId);
      }
      // ADR-0101: the units this pass kept whole ride the same record, so the
      // next fold (and a fold after a restart) carries their content. An
      // applied removal already deleted its own rows above.
      for (const kept of keptUnitsOfPass(passOutcome)) {
        entry.keptUnits.set(kept.unitId, kept);
      }
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          triggerStateOf(entry), [...entry.withheldUnitIds],
          [...entry.keptUnits.values()], releasedUnitIds);
      }
      // ISSUE-693: under the expanded scope the pass's judged verdicts on the
      // scope kinds ride to the `agent/request` listener in memory — the
      // hand-off ADR-0086 names — while the durable list above stays what it
      // is: a verdict leaves it only when an `applied` outcome names it. Each
      // verdict resolves to its unit through the pass's own plan and to its
      // bytes through the scope transcript, so the block's planner and archive
      // rows read the judged facts, never a re-render. Absent option, default
      // scope, no judged verdict, or a pass that never merged: the map is
      // untouched, and a still-pending batch survives a verdict-free pass.
      if (config.pruneAskScope === 'expanded' && passOutcome !== null
        && passOutcome.application !== null
        && options.rebuildHandoffs !== undefined) {
        const scopeItems = new Map(entry.port.scopeTranscript()
          .filter(item => item.kind === 'tool-call-arguments'
            || item.kind === 'assistant-reasoning'
            || item.kind === 'checkpoint-card')
          .map(item => [item.id, item]));
        // The call number each ask row showed the agent — the anchor's own
        // ordinal, so the block's receipt slot quotes the row's `(call #n)`.
        const shownOrdinal = new Map<string, number>();
        for (const table of passOutcome.plan.tables) {
          for (const row of table.rows) shownOrdinal.set(row.unit.id, row.anchor.callOrdinal);
        }
        const verdicts: RebuildPendingVerdict[] = [];
        const removedUnits = new Map<string, RebuildRemovedUnit>();
        for (const verdict of passOutcome.application.withheld ?? []) {
          if (verdict.kind !== 'tool-call-arguments'
            && verdict.kind !== 'assistant-reasoning'
            && verdict.kind !== 'checkpoint-card') continue;
          const unit = passOutcome.plan.units.find(given => given.id === verdict.unitId);
          const item = unit === undefined ? undefined : scopeItems.get(unit.nodeId);
          if (unit === undefined || item === undefined) continue;
          // The unit's exact bytes: the span the pass judged, cut from the
          // scope item's verbatim payload. A parent message id that names no
          // seq leaves the verdict unresolved (`no-visible-unit` at the block).
          const bytes = item.bytes.slice(unit.span.byteRange.startByte,
            unit.span.byteRange.endByteExclusive);
          const at = item.parentMessageId.lastIndexOf(':');
          const seq = at >= 0 ? Number(item.parentMessageId.slice(at + 1)) : Number.NaN;
          verdicts.push({ unitId: verdict.unitId, kind: verdict.kind,
            action: verdict.action,
            keepWhole: verdict.keepWhole,
            ...(verdict.kind === 'checkpoint-card' && item.kind === 'checkpoint-card'
              ? { sourceKind: item.sourceKind } : {}),
            nodeSeq: Number.isSafeInteger(seq) ? seq : null,
            digest: sha256Sync(bytes) });
          // Only a forgetall can become a removal, so only it carries the
          // judged facts an archive row and a receipt read.
          if (verdict.action === 'forgetall') {
            removedUnits.set(verdict.unitId, item.kind === 'tool-call-arguments'
              ? { kind: 'tool-call-arguments', unitId: verdict.unitId, nodeId: unit.nodeId,
                bytes, callId: item.callId,
                callOrdinal: shownOrdinal.get(verdict.unitId) ?? 1,
                toolName: item.toolName ?? null }
              : item.kind === 'assistant-reasoning'
                ? { kind: 'assistant-reasoning', unitId: verdict.unitId, nodeId: unit.nodeId,
                  bytes, blockOrdinals: [...item.blockOrdinals],
                  turnOrdinal: item.turnOrdinal, stepOrdinal: item.stepOrdinal }
                : { kind: 'checkpoint-card', unitId: verdict.unitId, nodeId: unit.nodeId,
                  bytes, sourceKind: item.sourceKind,
                  seq: Number.isSafeInteger(seq) ? seq : 0 });
          }
        }
        // One batch per pass, merged over a batch a refusal or an open begin
        // row left pending: every pending verdict of the session goes into one
        // block, so the next request pays one cold suffix for all of them. The
        // merged batch is also written as the durable fact (ISSUE-771), so a
        // process exit before the next request does not lose it.
        if (verdicts.length > 0) {
          const pending = options.rebuildHandoffs.get(entry.sessionId);
          const batch: RebuildHandoff = {
            verdicts: [...(pending?.verdicts ?? []), ...verdicts],
            removedUnits: new Map([...(pending?.removedUnits ?? []), ...removedUnits]),
          };
          options.rebuildHandoffs.set(entry.sessionId, batch);
          if (target !== undefined) {
            writeRebuildHandoff(target, handoffFactOf(entry.sessionId, batch), journal);
          }
        }
      }
      // ISSUE-423: the window is over on every path (applied, refused, threw).
      // A compaction that landed inside it takes its re-arm now, after the pass
      // left its own baseline, so no second ask was armed mid-pass. ISSUE-501: a
      // lane only closes its own window; the re-arm waits for every lane.
      if (pruneWindowOpen) entry.pruneWindows -= 1;
      flushDeferredCompaction(entry);
      // The card settles LAST (ISSUE-404): after the ask, the append and the
      // apply, with the pass's whole outcome. A standdown opened no card.
      card?.settle(cardText.kind, cardText.text);
    }
  }

  /**
   * Take the publication a pass produced, if the host still has to publish it.
   *
   * Only an append-mode application is a host publication. An entry application
   * is applied by the port's own rewind-and-append host write (ISSUE-058 /
   * ADR-0022 §12; ISSUE-502), and a revert splices the surface itself through the
   * derived seam (`port.applyRevert` → `applyValidatedRevert`) without ever
   * calling `publish`; taking either here would append what already landed
   * elsewhere. The journal recorded all of them (`publish`), so dropping the
   * taken value loses nothing.
   */
  function takeAppendRequest(entry: RacoonsSessionEntry): RacoonsApplicationRequest | null {
    const request = entry.takePublication();
    return request !== null && request.application.mode === 'append' ? request : null;
  }

  /** Run one at-rest pass. `turn-end` uses the engine's own turn-end reason. */
  async function runAtRest(entry: RacoonsSessionEntry, eventId: string,
    reason: 'step' | 'turn-end'): Promise<EngineResult> {
    counters.preSteps += 1;
    const result = reason === 'turn-end'
      ? await entry.engine.process({ kind: 'at-rest', eventId, reason: 'turn-end' })
      : await entry.adapter.onPreStep(eventId);
    // A refused apply answers the same `unchanged` as a no-plan pass (ISSUE-824):
    // the port's own word rides the line under its own field — `reason` is the
    // trigger cause — and only when the engine names one.
    journal('at-rest', { sessionId: entry.sessionId, eventId, reason,
      status: result.status, intentId: result.intentId,
      ...(result.reason === undefined ? {} : { applyReason: result.reason }),
      issues: result.validation?.ok === false ? result.validation.issues : [],
    });
    if (result.status === 'applied') collectSettledReceipt(entry, result.intentId);
    return result;
  }

  /**
   * Drop the durable copy of one receipt once the engine's own `applied` row is
   * durable (ISSUE-436). The receipt existed for the crash window before that
   * row (ISSUE-417); the port's live map still answers this process, while the
   * file tracks live obligations instead of every removal ever applied.
   */
  function collectSettledReceipt(entry: RacoonsSessionEntry, intentId: string | null): void {
    if (intentId === null) return;
    entry.port.settleDurableReceipt(intentId as IntentId);
    const target = targets.get(entry.sessionId);
    if (target !== undefined) {
      removeDurableReceipt(target, intentId, journal, entry.sessionId);
    }
  }

  /**
   * Apply every manual forget the `forget` tool queued (PRD §6.2; ISSUE-045
   * chunk D2). Runs at the step and turn-end boundaries, after the transcript
   * sync, so the engine plans and validates against the surface the host is
   * about to send.
   *
   * A request is drained BEFORE it is applied and never re-queued: the engine
   * dedupes by event id, so a request it already settled would answer the same
   * thing again, and keeping it queued would repeat the attempt at every later
   * boundary. Each outcome is journaled, so an operator can read why a forget
   * did not apply — including the `unsupported-capability` a build without the
   * revert seam records, which the adapter answers before queueing whenever it
   * can tell.
   */
  async function applyForgets(entry: RacoonsSessionEntry): Promise<EngineResult[]> {
    const outcomes: EngineResult[] = [];
    const drained = entry.pendingForgets.splice(0);
    for (const pending of drained) {
      let result: EngineResult;
      try {
        result = await entry.engine.process({ kind: 'forget', eventId: pending.eventId,
          request: pending.request });
      } catch (error) {
        // ISSUE-523 item 3: a thrown process applied nothing, so the request
        // goes back on the queue and its durable record stands. Clearing the
        // owed-forget fact here would lose an accepted forget that never
        // applied; the next boundary retries it, and the engine dedupes by
        // event id if the throw landed a partial write.
        entry.pendingForgets.push(pending);
        journal('forget-error', { sessionId: entry.sessionId, eventId: pending.eventId,
          unitId: pending.unitId, requeued: true,
          message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      journal('forget', { sessionId: entry.sessionId, eventId: pending.eventId,
        unitId: pending.unitId, path: pending.request.source,
        ranges: pending.request.ranges.length, status: result.status,
        intentId: result.intentId,
        issues: result.validation?.ok === false ? result.validation.issues : [] });
      if (result.status === 'applied') collectSettledReceipt(entry, result.intentId);
      outcomes.push(result);
    }
    // ISSUE-417: the queue is empty again, so the durable owed-forget fact goes
    // with it. A failed clear leaves the row for a remount to replay, and a
    // thrown process re-queued its request above, so the file keeps exactly the
    // requests that never applied; the engine dedupes by event id, so a replay
    // of an applied forget applies nothing.
    // Only a boundary that actually drained something rewrites the file; a
    // forget that landed during the drain was already persisted by the queue.
    // ISSUE-1125: the write names the rows this drain settled, so the store
    // keeps a peer mount's accepted rows it does not name.
    const requeued = new Set(entry.pendingForgets.map(pending => pending.eventId));
    const settledIds = drained.map(pending => pending.eventId)
      .filter(eventId => !requeued.has(eventId));
    const target = targets.get(entry.sessionId);
    if (drained.length > 0 && target !== undefined
      && !writePendingForgets(target, entry.pendingForgets.map(durableForgetOf), journal,
        entry.sessionId, settledIds)) {
      journal('forget-persist-error', { sessionId: entry.sessionId,
        pending: entry.pendingForgets.length });
    }
    return outcomes;
  }

  /**
   * Replay the durable pending-append intent (ISSUE-374): a committed append
   * the previous process never flushed died with its in-memory queue, but the
   * publish callback persisted the records at commit. Re-queue them as ONE
   * replay request in commit order; the boundary's `flushAppends` runs right
   * after this pass and `publishAppend` skips any record already on the
   * surface, so a record that landed before the death is never duplicated.
   *
   * Runs once per entry. A retry after a partial pass must not queue the same
   * replay twice, so the first boundary that reads the record sets the latch.
   */
  function replayOwedAppends(entry: RacoonsSessionEntry): void {
    if (entry.appendsReplayed) return;
    entry.appendsReplayed = true;
    const target = targets.get(entry.sessionId);
    if (target === undefined) return;
    // ISSUE-1058: this mount still owes a fork's clear, so every append record
    // the copy holds is the parent's. Replaying it would publish the parent's
    // owed work onto the child's surface (ISSUE-437/ISSUE-476), so the leg
    // waits for the clear retry that runs first at every boundary.
    if (entry.forkClearOwed) {
      entry.appendsReplayed = false;
      return;
    }
    // ISSUE-1401: a read that could not be completed is not "nothing owed".
    // `readPendingAppends` fails open to an empty list when the document refuses
    // or a record is malformed, and trusting that answer here would make the
    // latch above final: the applied-but-unpublished append would wait for a
    // restart. The latch is released instead, so the next boundary reads again.
    const records = readPendingAppendsOrNull(target, journal, entry.sessionId);
    if (records === null) {
      entry.appendsReplayed = false;
      return;
    }
    if (records.length > 0 && entry.pendingAppends.length === 0) {
      entry.pendingAppends.push(replayAppendRequest(records));
    }
  }

  /**
   * One step boundary: sync the transcript, deliver every queued result, then
   * run the at-rest pass. Publication is the caller's job, because only it holds
   * the live session.
   */
  async function runStep(session: DshMountSession,
    ordinals: { turn: number; step: number }, signal?: AbortSignal,
    cremateMessageId?: string, cremateTier: 't1' | 't2' = 't1'): Promise<StepOutcome> {
    // ADR-0122: which rung this step's command marker asked for. A tier-2
    // marker runs the fold, never a tier-1 table pass; every other step and
    // every other command keeps the tier-1 path it always had.
    // ISSUE-439: a mount whose install-identity write failed retries it at the
    // NEXT boundary, before any pass classifies the session (ADR-0065
    // Decision 4). The boundary that created the entry already attempted it.
    const known = sessions.has(session.id);
    const entry = await sessionFor(session.id, session, signal);
    // ADR-0126 decision 3: the oversized-T3 arm stands until the host's own
    // compaction consumes it (the first native row), never for one step: after a
    // tier-3 result over the tier-3 share that compaction is the next trigger,
    // and the label names it however many steps it takes.
    if (known) entry.retryInstallIdentity?.();
    replayOwedAppends(entry);
    // ADR-0071/0070/0104: put the latch on the routed model's own window before
    // the boundary observes it. A configured window is authoritative, but its
    // completion default is still resolved once for the host point.
    await refreshBoundaryWindow(entry, signal, ordinals.turn);
    // ADR-0104: the reserved completion budget follows the same header/config
    // source the host probe uses, so the boundary's host point matches the
    // host's own rule on this route.
    entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(session, entry);
    entry.hostReservedKnown = hostReservedCompletionTokensKnownOf(session, entry);
    // ADR-0106 decision 2: the mount is the only supplier of the point. The
    // latch clamps its effective tier line and tier-1 growth target to it; a
    // route change (window or reserved budget) recomputes it on the next
    // boundary, so the clamp needs no restart. Null is "no point resolved",
    // which leaves the pre-ADR-0106 bar and line unchanged.
    // ISSUE-1396: the same number goes to the dock; the probe's own point below
    // replaces it when the probe answers at host scale.
    noteHostPoint(entry, hostPointFor(entry), 'documented-defaults');
    // ISSUE-886: the session's policy gets its say before the ladder sees this
    // boundary. `enabled: false` stops automatic T1/T2/T3 here; the manual
    // `/cremate` and forget paths below do not read this flag.
    applyBoundaryPolicy(entry);
    // Retry any append an earlier boundary committed but never landed
    // (ISSUE-342): a failed publishAppend stays queued until it succeeds.
    try { flushAppends(session, entry, config, journal); }
    catch (error) {
      journal('append-publish-failed', { sessionId: entry.sessionId,
        pending: entry.pendingAppends.length,
        message: error instanceof Error ? error.message : String(error) });
    }
    // The at-rest pass plans against the surface as it stands at this boundary.
    syncPass(entry, session);
    const prefix = mainWire.last(entry.sessionId)?.wire ?? null;
    // ADR-0139: the gate reads the SAME store the mount's ask writes. An answer
    // that landed before this step put the pair's window in `modelWindows`; the
    // entry takes it here, so the step is never named unknown after the host
    // answered. No second store and no second read path: the mount and the
    // boundary both go through this map.
    if (entry.windowTokens === null) {
      const gateRoute = resolveRoute(entry.host);
      if (gateRoute !== null) {
        const stored = modelWindows.get(`${gateRoute.provider}\u0000${gateRoute.model}`);
        if (stored !== undefined) {
          const storedKey = modelDefaultKeyOf(gateRoute, stored);
          applyResolvedWindow(entry, gateRoute, stored, 'host-model-info',
            modelDefaultMaxTokens.get(storedKey) ?? 0, storedKey);
          // The policy's ratio is a share of the window in force, so the share is
          // re-applied to the number just taken: ADR-0112's line follows it.
          applyBoundaryPolicy(entry);
        }
      }
    }
    const windowReady = config.contextWindowTokens !== null || entry.windowTokens !== null;
    // An unknown window silences every automatic action on the route: no host
    // point can be computed, so no probe answers. It is named once per session.
    if (config.tieredCompaction !== null && !windowReady && !hijackWindowJournaled.has(session.id)) {
      hijackWindowJournaled.add(session.id);
      const route = resolveRoute(entry.host);
      journal('tier-hijack-off', { sessionId: entry.sessionId, turn: ordinals.turn,
        step: ordinals.step, reason: 'window-unknown', reading: null, threshold: null,
        source: null, window: null, windowSource: 'unknown',
        provider: route?.provider ?? null, model: route?.model ?? null });
    }
    // ISSUE-1372 / ADR-0133: the host point this boundary found due, kept past
    // the tiered block so the hijack gate below can name a refusal of it.
    let duePoint: HostCompactionPoint | null = null;

    const stepKey = `${String(ordinals.turn)}:${String(ordinals.step)}`;
    let tieredOutcome: TieredBoundaryOutcome | null = null;
    // ADR-0108 decision 1: the host probe's one answer for this step, resolved
    // before the tier-2 queue gate. The hijack point below reuses it when no
    // tier-1 pass ran, so a step asks the host once; a step whose pass ran needs
    // that pass's post-reading and re-probes there (ADR-0100).
    let stepHostPoint: HostCompactionPoint | null = null;
    // Manual forgets queued by the `forget` tool apply here, before the at-rest
    // pass plans anything (ISSUE-045 chunk D2). The queue is drained once per
    // boundary: a forget is one revert, and the engine dedupes by event id, so
    // two boundaries can never apply the same request twice.
    const forgets = await applyForgets(entry);
    // A pass that applied changed the surface the at-rest pass must plan
    // against, so the transcript is re-read.
    if (forgets.some(outcome => outcome.status === 'applied')) syncPass(entry, session);
    // ISSUE-1105: a manual forget that applied and removed bytes is an apply
    // that removed bytes, the same rule the at-rest drop below states
    // (ISSUE-1093): the parked row names the surface before the removal, and
    // this boundary's ladder and latch read after it. A forget that applied
    // nothing or rewrote zero bytes keeps the host row (ISSUE-092).
    if (forgets.some(outcome => outcome.status === 'applied'
      && (outcome.removedBytes ?? 0) > 0)) {
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      markBaselinePendingAfterDrop(entry);
    }
    const atRestId = eventIdFor(session.id, 'step',
      (Number(ordinals.turn) * 1_000_000) + Number(ordinals.step));
    let atRest: EngineResult | null = null;
    let appendRequest: RacoonsApplicationRequest | null = null;
    try {
      atRest = await runAtRest(entry, atRestId, 'step');
      appendRequest = takeAppendRequest(entry);
    } catch (error) {
      journal('at-rest-error', { sessionId: entry.sessionId, eventId: atRestId,
        message: error instanceof Error ? error.message : String(error) });
    }
    // ISSUE-1093: a pass that removed bytes invalidates the parked billed row
    // (ISSUE-816). An at-rest apply that removed bytes is such a pass: the row
    // names the surface before the removal, and this boundary's latch below
    // would read it as the depth the at-rest pass left. A pass that applied only
    // an append (a seal) or nothing removed no bytes, so the host row is still
    // the bar's steady-state source (ISSUE-092) and stays.
    if (atRest !== null && atRest.status === 'applied' && (atRest.removedBytes ?? 0) > 0) {
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      markBaselinePendingAfterDrop(entry);
    }
    // ADR-0009: the automatic pass fires after that boundary's at-rest pass and
    // judge. In tiered mode the ladder is that pass's observation, so it runs
    // here, after `applyForgets`/`runAtRest` and the row drop above: its reading
    // describes the surface the at-rest removal left, and a parked row the
    // removal invalidated is already gone (ISSUE-1093, ISSUE-1103). A per-step
    // dedup key prevents a retried `agent/pre-step` from splicing twice on the
    // same step.
    // ISSUE-1301 D1: the command step of a `T2 cremate now` press leaves the
    // ladder alone. A crossing this step wrote was counted
    // (`src/tiered-compaction.ts:655-674`) and then never served: the tier-2
    // branch below (`:6069-6086`) takes the step and the tier-1 branch
    // (`:6087`) never runs, so the crossing was spent without the pass it
    // stands for and the next ordinary step needed a full bar of new growth.
    // The press runs its own tier-1 pass inside the fold, exactly as the
    // automatic tier 2 does, and the next step observes the surface that pass
    // left.
    // ADR-0130: the automatic growth fire is measured against the fallback bar
    // when the window is unknown, so the observation runs without a window. The
    // fold hijack below still prices itself, and refuses by name when it cannot.
    const manualTier2Step = cremateTier === 't2' && cremateMessageId !== undefined;
    // ISSUE-1372 / ADR-0133: the tiered block's own refusals, so the three
    // that skip the probe below still leave a due host point named. The host
    // answers from its meter whatever reading the caller offers.
    const tieredGateOff = config.tieredCompaction === null || manualTier2Step ? null
      : !entry.pruneTrigger.autoEnabled ? 'automatic-trigger-off'
      : passRunning.has(session.id) ? 'pass-running'
      : tieredSplicedSteps.get(session.id) === stepKey ? 'step-already-spliced' : null;
    // An open host compaction holds the point: no probe runs and no gate is
    // reached, so the lock itself is named, once per open compaction.
    const openLock = config.tieredCompaction !== null && !manualTier2Step
      ? hostCompactionLockOf(session) : null;
    // ISSUE-1436: a boundary fire at or over the host point is the hijack's own
    // turn. The tiered block below fills this in; the pass branch and the
    // hijack gate read it so the forced pass and the fold run before the host's
    // compaction instead of an ordinary pass.
    let hostPointFire: { readonly reading: number; readonly thresholdTokens: number } | null = null;
    if (openLock !== null && hijackLockJournaled.get(session.id) !== openLock) {
      hijackLockJournaled.set(session.id, openLock);
      journal('tier-hijack-off', { sessionId: entry.sessionId, turn: ordinals.turn,
        step: ordinals.step, stepKey, reason: 'host-compaction-open', reading: null,
        threshold: null, source: null, lockSeq: openLock,
        window: config.contextWindowTokens ?? entry.windowTokens,
        windowSource: entry.windowTokens === null ? 'unknown' : 'host-model-info' });
    }
    if (tieredGateOff !== null && options.hostCompaction !== undefined
      && openLock === null) {
      try {
        const refused = await options.hostCompaction(session, { reading: 0,
          windowTokens: config.contextWindowTokens ?? entry.windowTokens }, signal);
        if (refused.found && refused.reading >= refused.thresholdTokens) duePoint = refused;
      } catch { /* the hijack gate's row carries the condition, not the probe */ }
    }
    if (config.tieredCompaction !== null && !manualTier2Step
      && entry.pruneTrigger.autoEnabled
      && !passRunning.has(session.id) && tieredSplicedSteps.get(session.id) !== stepKey) {
      const preSnapshot = await entry.port.snapshot();
      const preEstimate = measureRequest(entry, preSnapshot, prefix);
      // ADR-0108 decision 1: resolve the host's compaction point and the live
      // surface before the tier-2 queue gate. The probe's fallback input is this
      // step's local estimate of the surface, never the last billed row. A
      // compaction the host already has in flight is the existing lock
      // stand-down: no ask, and the hijack below still stands down with the
      // queue intact (ADR-0099 R-B).
      if (options.hostCompaction !== undefined && hostCompactionLockOf(session) === null) {
        try {
          stepHostPoint = await options.hostCompaction(session, {
            reading: preEstimate.totalTokens,
            windowTokens: config.contextWindowTokens ?? entry.windowTokens,
          }, signal);
        } catch (error) {
          // A probe that throws cannot name the point. The boundary keeps the
          // mount's point for the arm decision, and this line names the fallback
          // on every boundary that took it: the hijack's once-per-session line
          // is not the only trace, because a boundary that never queues tier 2
          // would otherwise leave no record (ISSUE-1181 D2).
          const reason = `host-probe-threw: ${messageOf(error)}`;
          stepHostPoint = { found: false, reason };
          journal('tier-probe-fallback', {
            sessionId: entry.sessionId, turn: ordinals.turn, step: ordinals.step,
            source: 'fallback', reason,
            estimatedTokens: preEstimate.totalTokens,
            window: config.contextWindowTokens ?? entry.windowTokens,
          });
        }
      }
      // ADR-0108 decision 2: a host-source answer at or over its own point is
      // the current surface, and the stale billed row (one request behind) may
      // not suppress the crossing or a fire it proves.
      const probePoint = stepHostPoint !== null && stepHostPoint.found
        ? stepHostPoint : null;
      // `pointDue` adopts the probe's threshold only for a host-scale answer.
      // It is not the reading gate: a fallback answer is the current local
      // estimate and may still raise the observation (ADR-0108 decision 2).
      const pointDue = probePoint !== null && probePoint.source === 'host'
        && probePoint.reading >= probePoint.thresholdTokens;
      if (pointDue) duePoint = probePoint;
      // ADR-0108 decision 1: the host's resolved point replaces the
      // documented-defaults one for this boundary's latch and ladder when the
      // probe answered at host scale. A host point lower than the mount's
      // default therefore arms or fires an earlier tier by design. A fallback
      // answer keeps the mount's own point: its fallback prices a zero
      // completion reserve, which is not the mount's resolved budget.
      const stepHostPointTokens = probePoint !== null && probePoint.source === 'host'
        ? probePoint.thresholdTokens : hostPointFor(entry);
      noteHostPoint(entry, stepHostPointTokens,
      probePoint !== null && probePoint.source === 'host' ? 'host' : 'documented-defaults');
      // ISSUE-894: the scale guard, before the ladder sees this boundary.
      const forcedBaseline = forceBaselineForFirstHostReading(entry);
      const awaitingHost = latchWaitForHostReading(entry);
      const billed = entry.billedPromptTokens;
      // ADR-0108 decision 2: a fallback answer reports the current surface, so
      // it may raise the stale billed row even though it does not adopt its own
      // threshold. A host-scale answer is admitted only when it is due, keeping
      // the existing host-source rule unchanged.
      const admittedProbe = (probePoint !== null
        && (probePoint.source === 'fallback' || pointDue)) ? probePoint : null;
      const reading = awaitingHost ? null
        : admittedProbe !== null
          ? Math.max(billed ?? 0, admittedProbe.reading)
          : billed ?? preEstimate.totalTokens;
      // ADR-0108: the observation's own scale when the probe raised it. A
      // fallback-raised reading is the mount's local estimate; a host probe or
      // a billed row is host scale.
      const suppliedProbe = reading !== null && admittedProbe !== null
        && admittedProbe.reading > (billed ?? 0) ? admittedProbe : null;
      const readingScale: 'host' | 'local' = suppliedProbe === null
        ? billed !== null || pointDue ? 'host' : 'local'
        : suppliedProbe.source === 'host' ? 'host' : 'local';
      const readingSource: 'local-estimate' | 'host-probe' | 'host-billed-prompt' =
        suppliedProbe === null
          ? billed !== null ? 'host-billed-prompt' : 'local-estimate'
          : suppliedProbe.source === 'host' ? 'host-probe' : 'local-estimate';
      const windowSource = windowSourceOf(config.contextWindowTokens, entry.windowTokens);
      passRunning.add(session.id);
      try {
        try {
          const hostPointTokens = stepHostPointTokens;
          tieredOutcome = await runTieredBoundary({
            entry,
            turn: ordinals.turn,
            step: ordinals.step,
            reading,
            estimate: preEstimate,
            prefix,
            windowSource,
            hostPointTokens,
            ...(reading === null ? {} : { readingScale, readingSource }),
            ...(forcedBaseline ? { firstHostReading: true } : {}),
            target: targets.get(entry.sessionId),
            journal,
          });
        } catch (error) {
          // A tiered boundary that threw leaves the step to the ordinary path
          // below; the journal names the failure and the step continues.
          journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
            step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        passRunning.delete(session.id);
      }
      // ISSUE-1436: the host's OWN reading is at or over its point, not merely
      // this boundary's reading over the point's threshold. A probe below its
      // threshold means the host is not at the point yet, whatever our estimate
      // says; that boundary keeps the ordinary pass.
      if (tieredOutcome?.pendingT1 === true && probePoint !== null
        && probePoint.reading >= probePoint.thresholdTokens) {
        hostPointFire = { reading: probePoint.reading,
          thresholdTokens: probePoint.thresholdTokens };
      }
    }
    // The bar's reading is observed at EVERY step boundary, whatever runs after
    // it (CRITIC-022 P2 #5). The old `else if` observed only on a step with
    // no `/cremate`, so a command step left the latch blind to its own reading and
    // the session's next crossing was judged against a stale baseline. The
    // crossing is journaled even when a manual pass also runs, and that pass
    // consumes it: `runPrune`'s finally re-arms the latch from its own reading,
    // so one step never runs two passes.
    //
    // The local reading is still measured here every boundary: it is the
    // estimate the NEXT request's usage row is reconciled against (G8,
    // ISSUE-045 D1), because this boundary ends with the state the host is about
    // to send and `assistant/message` for that request arrives after it. It is
    // NOT what the latch reads once a usage row exists (ISSUE-092, below).
    //
    // It is the WHOLE request: the fixed system+tools prefix of main's captured
    // request plus the live transcript (ADR-0009 §Amendment 2026-10-24). The
    // prefix is read from the capture's own `system` and `tools` fields — the
    // object the host dispatched — never re-rendered from config. A session
    // whose first main request is not captured yet has no prefix to count.
    //
    // What the number does NOT include is the receipt the caller appends after
    // this function returns (`publishAppend`), and — until the recompute below —
    // a cut this step's prune applied. The prune is recomputed because it
    // shrinks the transcript by design: charging its removed bytes to the
    // estimator would read as drift the meter never measured. The receipt is
    // left out and stated here: it is one short line, and the alternative is a
    // second snapshot on every step.
    const snapshotNow = await entry.port.snapshot();
    let estimate = measureRequest(entry, snapshotNow, prefix);
    let crossed = false;
    const pendingT1 = tieredOutcome?.pendingT1 === true;
    // ADR-0100: whether this boundary already ran a tier-1 pass, and whether that
    // pass finished. The hijack runs at most one pass per step, so it forces its
    // own pass only when this one did not run; a finished pass's probe reading
    // above is already the post-pass reading decision 6 compares.
    let prunePassRan = false;
    let prunePassFinished = false;
    if (config.tieredCompaction === null) {
      // ISSUE-092: the latch reads the host's billed prompt for the last
      // accounted request, with one step of staleness — the row for the request
      // in flight arrives after this boundary. The local estimate is only the
      // pre-first-usage fallback; it omits tool-call arguments and ran at ~0.56
      // of the host meter on the 078 run, so it cannot be the steady-state bar.
      // ADR-0071: an explicit bar alone arms the latch, but without a window the
      // apply leg cannot plan. Until the routed model's window resolves, no
      // automatic observation runs; the manual command still reports `no-window`.
      // ADR-0130: an unknown window no longer silences the latch: the fallback
      // bar arms it and measures the growth fire.
      const observing = entry.pruneTrigger.autoEnabled;
      const firstHostReading = observing ? forceBaselineForFirstHostReading(entry) : false;
      // ISSUE-894: a latch whose saved baseline is in host tokens waits for this
      // process's first host row; the local estimate is a different scale.
      const awaitingHost = observing && latchWaitForHostReading(entry);
      const reading = observing
        ? awaitingHost ? null : entry.billedPromptTokens ?? estimate.totalTokens : null;
      // The latch as it stands BEFORE this reading (ADR-0050, owner ruling 2026-11-30):
      // with the two stop lines it lets a journal show which condition, if any, stood
      // the pass down — the second one reads the baseline the last pass left.
      const latch = reading === null ? null : entry.pruneTrigger.snapshot();
      // ADR-0121: only a host-billed reading may lower the baseline; the local
      // estimate is the pre-first-usage fallback, not the host's low point.
      crossed = reading !== null
        && entry.pruneTrigger.observe(reading, { billed: entry.billedPromptTokens !== null });
      if (reading !== null) {
        const after = entry.pruneTrigger.snapshot();
        const consumedBaseline = latch !== null && latch.baselinePending && !after.baselinePending;
        noteLatchObservation(entry, { fired: crossed, baseline: consumedBaseline });
        // ISSUE-1136: an observation that sets the excursion mark is durable on
        // the same boundary, as the fire and baseline writes are. Without it a
        // restart restores the pre-excursion snapshot and the next above-bar
        // reading is judged as no-growth instead of a crossing.
        // ISSUE-1141: the observation that consumes a pass's baseline is durable
        // on the same boundary too, as the tiered sibling's baseline step is.
        // Without it a restart restores `baselinePending: true` and swallows the
        // next crossing as the baseline.
        if (consumedBaseline
          || (latch !== null && !latch.belowSinceFire && after.belowSinceFire)) {
          const target = targets.get(entry.sessionId);
          if (target !== undefined) {
            writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
              triggerStateOf(entry));
          }
        }
      }
      // The automatic prune trigger (ISSUE-022 chunk 6; ADR-0050 decision 1–3):
      // the SAME seam as the command, one boundary later. The latch fires on a
      // crossing and re-arms when a pass ends or a compaction lands (CRITIC-022
      // P1-1), so a grown session re-prunes only after one re-arm bar of new
      // content — never on every step. No explicit bar and no window means the
      // latch is disabled and nothing is scheduled (record-only, ADR-0008).
      //
      // The line is written on EVERY boundary that evaluates the bar, not only on
      // a fire: a live run that never crosses must still prove which depth source
      // the bar read throughout, and `crossed` separates an evaluation (false)
      // from a fire (true). One line per boundary because the bar reads once per
      // boundary; with no bar there is no reading and no line at all.
      if (reading !== null) {
        journal('prune-threshold', { sessionId: entry.sessionId, estimatedTokens: reading,
          billedPromptTokens: entry.billedPromptTokens,
          contentTokens: estimate.contentTokens, prefixTokens: estimate.prefixTokens,
          estimate: prefix === null ? 'content' : 'content+prefix',
          barReading: entry.billedPromptTokens === null ? 'local-estimate' : 'host-billed-prompt',
          threshold: entry.pruneTrigger.threshold,
          window: entry.windowTokens,
          windowSource: windowSourceOf(config.contextWindowTokens, entry.windowTokens),
          skipAt: entry.pruneTrigger.skipThreshold,
          postPassStopAt: entry.pruneTrigger.postPassStopThreshold,
          latch, crossed, ...(firstHostReading ? { firstHostReading: true } : {}) });
      } else if (awaitingHost) {
        // ISSUE-894: the resumed latch declined the local reading. The line
        // names the number it did not take, so a run shows the wait instead of
        // a silently missing boundary.
        journal('prune-threshold', { sessionId: entry.sessionId,
          estimatedTokens: estimate.totalTokens, billedPromptTokens: null,
          contentTokens: estimate.contentTokens, prefixTokens: estimate.prefixTokens,
          estimate: prefix === null ? 'content' : 'content+prefix',
          barReading: 'local-estimate',
          threshold: entry.pruneTrigger.threshold,
          window: entry.windowTokens,
          windowSource: windowSourceOf(config.contextWindowTokens, entry.windowTokens),
          skipAt: entry.pruneTrigger.skipThreshold,
          postPassStopAt: entry.pruneTrigger.postPassStopThreshold,
          latch: entry.pruneTrigger.snapshot(), crossed: false,
          deferred: 'awaiting-host-reading' });
      }
    }
    // A `/cremate` message seen during this step runs here, after the at-rest
    // pass: that pass leaves the entry's state settled, and a prune reads that
    // state without writing any.
    // A `/cremate` command's request is scoped to the turn that claims its
    // marker message (ISSUE-535), so it cannot be consumed by an earlier turn's
    // step; the typed trigger keeps the session-wide request above.
    const pendingCommand = cremateMessageId === undefined
      ? undefined : cremateRequestOf(session.id, cremateMessageId);
    const commandPrune = pendingCommand !== undefined;
    // ADR-0111 decision 5: a typed `/cremate` request is a manual pass too. It
    // must not be replaced by a T2 fold or a T3 summary on the same step; the
    // queued tier waits for the next ordinary step at the host's line.
    const manualRequested = pruneRequests.has(session.id) || commandPrune;
    // ISSUE-1263: a step-1 pass already running for this session owns the fork
    // prefix. A second boundary that starts one overwrites it under the first
    // pass's in-flight correction turn; every other entry into a pass refuses
    // the same way (`!passRunning`, `:3072`, `:3143`, `:5727`, `:6032`). The
    // forced pass inside a hijack (`:6229`) is unaffected: it runs after this
    // block, inside the hijack's own `passRunning` gate.
    // ISSUE-1266: a `/cremate` command registers its request while no pass runs
    // (`beginCremate`, `:3142`), so its boundary can arrive while another pass
    // holds the session. A card is settled by its own pass running, so a boundary
    // that runs no pass owes the command an answer of its own: the busy card the
    // command already gives when it is asked during a pass (`:3142`). The request
    // is taken and failed with code `busy` — nothing is queued, so the command
    // can be asked again once this pass ends.
    const passRunningHere = passRunning.has(session.id);
    /**
     * ADR-0129: the mount's own answer for the option. The latch already
     * declines to fire tier 1 while the queued tier 2 stands
     * (`observeTier` answers `queued-tier-2`), so this gate names the same
     * rule where the pass would otherwise run: with the option on, an armed
     * fold holds the automatic tier-1 pass back and the context rolls to the
     * host compaction point, where the hijack below runs the fold. A manual
     * request (`/cremate`, the popover's `T1 cremate now`) is not this gate.
     */
    const foldHoldsTierOne = !manualRequested
      && entry.pruneTrigger.tierTwoQueued
      && entry.pruneTrigger.stopAutoTriggerNearCompaction;
    // ISSUE-1372 / ADR-0133: the gate's own condition, so a due host point the
    // chain did not start on is named with what refused it. Without this line
    // the host's compaction is the only trace a stand-down leaves.
    // ISSUE-1436: hoisted above the pass branch so a fired boundary can send
    // the step to the hijack instead of spending the crossing on an ordinary
    // pass; the gate's own journal row stays below, where the due-point probe
    // and its fallback reading are known.
    const hijackGateOff = config.tieredCompaction === null ? 'tiered-compaction-off'
      : !entry.pruneTrigger.autoEnabled ? 'automatic-trigger-off'
      : !windowReady ? 'window-unknown'
      : passRunning.has(session.id) ? 'pass-running'
      : tieredSplicedSteps.get(session.id) === stepKey ? 'step-already-spliced'
      : cremateMessageId !== undefined ? 'cremate-command-step'
      : retainedPrefixArmApplies(entry) ? 't3-retained-prefix-above-host-point'
      : manualRequested ? 'manual-request' : null;
    // ISSUE-1436: the hijack takes a boundary fire only when it can run: the
    // gate is open and no host compaction is already in flight. A lock is the
    // one case where the ordinary pass still owns the step.
    const hostHijack = hostPointFire !== null && hijackGateOff === null
      && openLock === null;
    if (!passRunningHere && cremateTier === 't2' && commandPrune
      && cremateMessageId !== undefined) {
      // ADR-0122: the popover's `T2 cremate now` item. One fold in this
      // command's own turn, whatever the tier state is: no tier-1 pass first,
      // no queue needed, and no tier-3 summary when the fold misses the line.
      try {
        await runManualTier2(session, entry,
          { turn: ordinals.turn, step: ordinals.step }, signal, cremateMessageId);
      } catch (error) {
        cancelCremate(entry.sessionId, cremateMessageId,
          `cremation fold failed: ${messageOf(error)}`);
        journal('prune-error', { sessionId: entry.sessionId,
          message: error instanceof Error ? error.message : String(error) });
      }
      // The fold moved the surface the next request sends, so the estimate
      // below describes what the session now carries (ADR-0100 decision 6).
      const afterFold = await entry.port.snapshot();
      estimate = measureRequest(entry, afterFold, prefix);
    } else if (!passRunningHere && !foldHoldsTierOne
      && !hostHijack
      && (pruneRequests.has(session.id) || crossed || pendingT1 || commandPrune)) {
      prunePassRan = true;
      try {
        const pass = await runPrunePass(session, entry, signal, cremateMessageId, pendingT1);
        // ADR-0100 decision 6: a finished pass leaves the post-pass reading the
        // probe above reads, so the hijack may compare it to the 40% line.
        prunePassFinished = pass.result.status === 'finished';
        // A pass that applied changed the transcript the next request sends.
        // Re-read the estimate rather than leave the pre-pass number standing
        // (G8, ISSUE-045 D1): the row that answers the NEXT request is measured
        // against what that request will actually carry.
        const afterPrune = await entry.port.snapshot();
        estimate = measureRequest(entry, afterPrune, prefix);
      } catch (error) {
        if (cremateMessageId !== undefined) {
          cancelCremate(entry.sessionId, cremateMessageId,
            `cremation pass failed: ${messageOf(error)}`);
        }
        journal('prune-error', { sessionId: entry.sessionId,
          message: error instanceof Error ? error.message : String(error) });
      }
    } else if (passRunningHere && pendingCommand !== undefined) {
      // The pass this boundary would have run is off, so settle its command now
      // (ISSUE-1266). Same refusal the command gets while a pass runs: the
      // request is dropped with code `busy` and the card names the pass.
      cancelCremate(session.id, pendingCommand.messageId,
        'a cremation pass is already running', 'busy');
      journal('prune-requested', { sessionId: session.id, seq: undefined,
        source: 'command', messageId: pendingCommand.messageId,
        commandId: pendingCommand.commandId, busy: true });
    }
    // ADR-0129 decision 4: the tier-3 summary a written fold owes. The fold ran
    // at the host compaction point one step earlier and the host billed THIS
    // step's request on the folded surface, so the reading the ladder just
    // observed is the fold's measured result — the only reading that may buy the
    // paid summary, never a priced projection (decision 5). At or under the line
    // the latch released the hold at that same observation and nothing runs here.
    if (config.tieredCompaction !== null && entry.pruneTrigger.autoEnabled
      && entry.pruneTrigger.tierThreePending
      && !passRunning.has(session.id) && tieredSplicedSteps.get(session.id) !== stepKey
      && cremateMessageId === undefined && !manualRequested
      && !retainedPrefixArmApplies(entry)) {
      const measured = entry.pruneTrigger.snapshot().lastFireUsage;
      if (measured !== null) {
        passRunning.add(session.id);
        try {
          const outcome = await runQueuedTierThree({
            session,
            entry,
            tiered: config.tieredCompaction,
            turn: ordinals.turn,
            step: ordinals.step,
            reading: measured,
            readingScale: entry.latchBaselineScale === 'host' ? 'host' : 'local',
            estimate,
            prefix,
            llm: options.llm,
            target: targets.get(entry.sessionId),
            journal,
            syncPass,
            measureRequest,
            ...(options.estimateMessage === undefined
              ? {} : { estimateMessage: options.estimateMessage }),
            ...(options.flush === undefined ? {} : { flush: options.flush }),
            timeoutMs: config.judgeTimeoutMs,
            ...(signal === undefined ? {} : { signal }),
          });
          if (outcome.spliced) {
            // ISSUE-1376: a spliced span is one replacement message, and the
            // batch the forced pass judged stands inside it; spending it here
            // keeps the request this step sends from reprinting the rows.
            spendFoldedHandoff(entry.sessionId, targets.get(entry.sessionId));
            tieredSplicedSteps.set(session.id, stepKey);
            estimate = outcome.estimate;
          }
        } catch (error) {
          journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
            step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
        } finally {
          passRunning.delete(session.id);
        }
      }
    }
    // ADR-0099: the hijack point. The prepended listener is about to call
    // `next()`, which hands this pre-step to the host's own compaction
    // listener; that moment is the only place a queued tier 2 may run. If the
    // host's own rule says it would compact here, the hijack runs one forced
    // tier-1 pass first unless a pass already ran at this step (ADR-0100). A
      // post-pass reading at or below the 40% line ends the hijack with no fold
    // and no summary; a higher reading reaches the dry fold on the tier-1-pruned
      // surface, which is written at or below 40% or abandoned for tier 3 at once
    // on that same pre-fold surface — unpruned when the pass failed. Nothing
    // queued (or no prediction) leaves `next()` alone, so the host compacts as
    // it otherwise would.
    // ISSUE-1030 / ADR-0111: a manual `/cremate` step (typed request or command
    // marker) sends no model request right after its tier-1 pass. A fold or a
    // summary landed there would live in a step the command card does not
    // describe, so the queued tier waits for the next ordinary step at the
    // host's line.
    // ADR-0126 decision 3: a tier-3 result over the tier-3 share leaves the host's
    // own compaction as the next trigger (`t3RetainedPrefixAboveHostPoint` stands
    // until that compaction labels its start row), so the hijack stands down with
    // the queue intact: no fold and no second summary for the same cycle.
    // ADR-0129 decision 4: the chain runs at the point whether or not a tier 2 is
    // queued. The gate names the point, the locks and the step, and nothing about
    // the latch's hold: the point is a trigger (ADR-0126 decision 1) and decides
    // no tier, so a round that armed nothing still reaches the forced pass, the
    // fold and the measured tier-3 test. ADR-0099's `tierTwoQueued` term here was
    // the stand-down ADR-0126's Consequences left undecided; this record decides
    // it.
    // ISSUE-1372: the window state rides on every refusal row, known or not.
    // ISSUE-1404: one place names it, so a configured window is never drawn as a
    // default and the host's answer is never claimed for a config number.
    const windowSource = windowSourceOf(config.contextWindowTokens, entry.windowTokens)
      ?? 'unknown';
    if (hijackGateOff !== null && duePoint !== null) {
      journal('tier-hijack-off', { sessionId: entry.sessionId, turn: ordinals.turn,
        step: ordinals.step, stepKey, reason: hijackGateOff, reading: duePoint.reading,
        // Which flag the gate saw: the typed request's message id and the
        // command marker's id, or null for a flag this row's reason covers.
        flag: hijackGateOff === 'manual-request'
          ? (pruneRequests.has(session.id) ? 'typed-request' : 'command-marker') : hijackGateOff,
        requestId: pendingCommand?.messageId ?? null,
        threshold: duePoint.thresholdTokens, source: duePoint.source,
        window: config.contextWindowTokens ?? entry.windowTokens, windowSource,
        provider: entry.windowProvider ?? null, model: entry.windowModel ?? null });
    }
    if (config.tieredCompaction !== null && hijackGateOff === null) {
      const fallbackWindow = config.contextWindowTokens !== null
        ? config.contextWindowTokens : entry.windowTokens;
      // ISSUE-1372: the host prices the prompt of the request it is ABOUT to
      // send, which carries this request's billed prompt plus the output that
      // request produced. Pricing the point from the billed prompt alone leaves
      // it one assistant message short, so the step reads as charged when the
      // host is already over the point.
      const fallbackReading = pointReadingOf(
        entry.billedPromptTokens, entry.lastAssistantOutputTokens, estimate.totalTokens);
      // ADR-0099 R-B: the host's durable compaction lock. An unmatched
      // `compaction/start` is a compaction in flight (a manual one) or one a
      // killed process left behind; the host would fail this step's splice as
      // busy, so the hijack stands down with the queue intact and the host
      // compacts on its own.
      const lockSeq = hostCompactionLockOf(session);
      const lockHeld = lockSeq !== null;
      // ISSUE-1189: the host's own answer was taken before the tier decision, on
      // the surface this pre-step handed the host, and that answer is the
      // compaction point the host acts on after `next()`. A tier-1 pass that ran
      // at this boundary changed the surface a fresh probe would price, but not
      // the host's decision: a post-pass probe may not overrule a due pre-pass
      // answer and stand the hijack down where the host compacts. A pre-pass
      // answer that was not due is the only one a pass can make due, so the
      // fresh probe below stands unchanged for it (`!prunePassRan` above all).
      const carriedHostPoint: HostCompactionPoint | null = prunePassRan
        && stepHostPoint !== null && stepHostPoint.found
        && stepHostPoint.reading >= stepHostPoint.thresholdTokens
        ? stepHostPoint : null;
      let point: HostCompactionPoint;
      if (lockHeld) {
        journal('tier-hijack-lock', { sessionId: entry.sessionId, turn: ordinals.turn,
          step: ordinals.step, decision: 'stand-down', reason: 'compaction-in-progress',
          seq: lockSeq });
        point = { found: false, reason: 'compaction-in-progress' };
      } else if (carriedHostPoint !== null) {
        point = carriedHostPoint;
      } else if (!prunePassRan && stepHostPoint !== null) {
        // ADR-0108 decision 1/3: the pre-step already asked the host for this
        // step's point and surface before the tier decision. A step whose
        // tier-1 pass did not run reuses that one answer here instead of asking
        // twice; a pass that ran changed the surface, so the ask below is fresh.
        point = stepHostPoint;
      } else if (options.hostCompaction === undefined) {
        point = { found: false, reason: 'no-host-compaction-probe' };
      } else {
        try {
          point = await options.hostCompaction(session,
            { reading: fallbackReading, windowTokens: fallbackWindow }, signal);
        } catch (error) {
          point = { found: false, reason: `host-probe-threw: ${messageOf(error)}` };
        }
      }
      // ISSUE-1436: the boundary fired at or over the host point, so this
      // hijack owns the turn even when the probe's own answer was not due: the
      // probe prices the previous request, the boundary prices the surface this
      // step sends. The synthesized point carries that reading and the point it
      // reached; a lock stays the stand-down above, where the host is already
      // compacting and nothing here can win.
      if (!lockHeld && hostPointFire !== null && fallbackWindow !== null
        && !(point.found && point.reading >= point.thresholdTokens)) {
        point = { found: true, reading: hostPointFire.reading,
          thresholdTokens: hostPointFire.thresholdTokens,
          windowTokens: fallbackWindow, source: 'fallback',
          reason: 'host-point-reached' };
      }
      // ADR-0099 R-C: the host's pressure compaction prunes oversized tool
      // results first, re-measures, and stops when the trimmed depth is under
      // its threshold. The hijack runs the same deterministic step (no model
      // call; the service appends the rows) so it never pays for a tier 3
      // where the host would only have pruned. A missing service means that
      // host would not prune either.
      // ISSUE-1189: R-C stays the host's own prune, so it runs on a carried
      // answer too and its re-measure is the surface the host itself will price
      // (a prune is a removal, unlike the plain probe below, which only prices).
      let prunerPrice: HostCompactionPoint | null = null;
      if (point.found && point.reading >= point.thresholdTokens) {
        // ISSUE-1457: the host may publish the pruner after this mount is set up,
        // so the qualifying hijack reads the service now instead of the absence
        // captured at the mount. A host without one would not prune either, so
        // the hijack then proceeds on the depth reading alone.
        const hostToolResultPruner = options.hostToolResultPrunerOf?.()
          ?? options.hostToolResultPruner;
        if (hostToolResultPruner !== undefined) {
          let prunerError: string | null = null;
          try {
            await hostToolResultPruner.pruneSession(session);
            // The re-measure's fallback input is a fresh local estimate of the
            // pruned surface, never the pre-prune number (the host meter is the
            // primary reading; this is what a fallback host prices).
            let localReading = fallbackReading;
            try {
              const after = await entry.port.snapshot();
              localReading = measureRequest(entry, after, prefix).totalTokens;
            } catch { /* the pre-prune reading is the last truthful number */ }
            const remeasured = options.hostCompaction === undefined ? null
              : await options.hostCompaction(session,
                { reading: localReading, windowTokens: fallbackWindow }, signal);
            if (remeasured !== null && remeasured.found) {
              point = remeasured;
              prunerPrice = remeasured;
            }
          } catch (error) {
            // A failing host pruner is not this mount's failure: the hijack
            // proceeds on the prediction it already has.
            prunerError = `pruner-threw: ${messageOf(error)}`;
          }
          const prunedUnder = point.found && point.reading < point.thresholdTokens;
          journal('tier-hijack-prune', { sessionId: entry.sessionId, turn: ordinals.turn,
            step: ordinals.step, decision: prunedUnder ? 'stand-down' : 'proceed',
            reading: point.found ? point.reading : null,
            ...(point.found ? { thresholdTokens: point.thresholdTokens,
              windowTokens: point.windowTokens, source: point.source } : {}),
            ...(prunerError === null ? {} : { reason: prunerError }) });
        }
      }
      // ISSUE-1189: the carried answer decides the gate; the surface the pass
      // left is what the fold or the summary prices. The R-C re-measure answers
      // that when the host itself pruned; otherwise a second probe names that
      // surface and its own scale, so a local estimate is never labelled host. A
      // probe that cannot answer prices the mount's own post-pass estimate
      // rather than the pre-pass number, which describes a surface the host no
      // longer has and would misstate the 40% test either way.
      let pricedReading: number | null = null;
      let pricedSource: 'host' | 'fallback' | null = null;
      let pricedReason: string | undefined;
      if (carriedHostPoint !== null) {
        if (prunerPrice !== null) {
          pricedReading = prunerPrice.reading;
          pricedSource = prunerPrice.source;
        } else if (options.hostCompaction !== undefined) {
          try {
            const after = await options.hostCompaction(session,
              { reading: estimate.totalTokens, windowTokens: fallbackWindow }, signal);
            if (after.found) {
              pricedReading = after.reading;
              pricedSource = after.source;
            }
          } catch (error) {
            pricedReason = `host-probe-threw: ${messageOf(error)}`;
          }
          if (pricedReading === null) {
            pricedReading = estimate.totalTokens;
            pricedSource = 'fallback';
            pricedReason = pricedReason ?? 'host-probe-unfound';
          }
        }
      }
      if (lockHeld) {
        // The host's own compaction is the step's only compaction. The queue
        // stays queued and is not spent.
      } else if (!point.found) {
        // R7: the hijack moment cannot be detected. The host compacts on its
        // own; the one line per session names why.
        if (!hijackFallbackJournaled.has(session.id)) {
          hijackFallbackJournaled.add(session.id);
          journal('tier-hijack-fallback', { sessionId: entry.sessionId,
            turn: ordinals.turn, step: ordinals.step, reason: point.reason });
        }
      } else if (
        // ISSUE-1137: a resumed host-scale latch's ladder declined this same
        // local number as awaiting-host-reading, so a fallback prediction must
        // not spend the queue on it. The queue waits for a host reading and the
        // host's own compaction runs. A host-source prediction is unchanged.
        point.reading >= point.thresholdTokens
        && !(point.source === 'fallback' && latchWaitForHostReading(entry))
      ) {
        // The host's own rule says it would compact at this pre-step.
        // ISSUE-1189: a carried pre-pass answer is the gate's decision, and the
      // reading the fold and the 40% test use is the post-pass surface the
        // second probe named. The host's own threshold and window stand with
        // that decision; only the reading's scale follows its new source.
        const surfaced = carriedHostPoint !== null;
        const hijackReading = surfaced ? pricedReading ?? carriedHostPoint.reading : point.reading;
        const hijackSource: 'host' | 'fallback' = surfaced
          ? pricedSource ?? carriedHostPoint.source : point.source;
        const hijackReason = surfaced ? pricedReason : point.reason;
        const hijack: HijackPoint = {
          reading: hijackReading,
          thresholdTokens: point.thresholdTokens,
          windowTokens: point.windowTokens,
          source: hijackSource,
          ...(hijackReason === undefined ? {} : { reason: hijackReason }),
          ...(surfaced ? { gateReading: carriedHostPoint.reading } : {}),
        };
        // ADR-0129 decision 5: the host's own count after the fold, a
        // cross-check on the fold's row that decides nothing.
        const hostCompaction = options.hostCompaction;
        const hostProbe = hostCompaction === undefined ? {} : {
          probeHostCount: (fallbackReading: number) => hostCompaction(session,
            { reading: fallbackReading, windowTokens: fallbackWindow }, signal),
        };
        passRunning.add(session.id);
        try {
          const outcome = await runHijackPoint({
            ...hostProbe,
            session,
            entry,
            tiered: config.tieredCompaction,
            turn: ordinals.turn,
            step: ordinals.step,
            reading: hijackReading,
            estimate,
            prefix,
            llm: options.llm,
            target: targets.get(entry.sessionId),
            journal,
            syncPass,
            measureRequest,
            ...(options.estimateMessage === undefined
              ? {} : { estimateMessage: options.estimateMessage }),
            ...(options.flush === undefined ? {} : { flush: options.flush }),
            // ISSUE-895: the same configured ask deadline bounds the hijack's
            // T3 stream; `0` leaves both lanes without a timer.
            timeoutMs: config.judgeTimeoutMs,
            ...(signal === undefined ? {} : { signal }),
            hijack,
            // ADR-0100 decision 6: a finished pass at this boundary means the
            // reading above is its post-pass reading, so the hijack may end at
      // the 40% line without a fold.
            ...(prunePassFinished ? { t1PassFinished: true } : {}),
            // ADR-0100: the hijack runs one tier-1 pass first. A pass that
            // already ran at this boundary is that pass, so no second one is
            // forced; its host reading above is already the post-pass reading.
            // ISSUE-1301: the same function serves the `T2 cremate now` item,
            // so a press and the host point price their fold alike.
            ...(prunePassRan ? {} : {
              runForcedT1: () => runForcedTierOne({
                session, entry, ordinals, signal, prefix, fallbackWindow,
              }),
            }),
          });
          if (outcome.spliced) {
            tieredSplicedSteps.set(session.id, stepKey);
            estimate = outcome.estimate;
          }
        } catch (error) {
          journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
            step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
        } finally {
          passRunning.delete(session.id);
        }
      }
    }
    return { entry, atRest, appendRequest };
  }

  /**
   * The turn-end boundary: dsh appends `turn/end` after `agent/turn-stopping`
   * and no further pre-step follows in a one-shot run, so this is the last safe
   * place to seal an episode that just closed. Appending here is legal — the
   * dispatch is a serial hook, not the `session/event` observer.
   */
  async function runTurnEnd(session: DshMountSession, turn: number): Promise<TurnEndOutcome> {
    const known = sessions.has(session.id);
    const entry = await sessionFor(session.id, session);
    if (known) entry.retryInstallIdentity?.();
    replayOwedAppends(entry);
    // The turn-end boundary is the last chance to notice a route change in a
    // one-shot run; it re-arms and persists, but it never fires a pass
    // (ADR-0072).
    await refreshBoundaryWindow(entry, undefined, turn);
    try { flushAppends(session, entry, config, journal); }
    catch (error) {
      journal('append-publish-failed', { sessionId: entry.sessionId,
        pending: entry.pendingAppends.length,
        message: error instanceof Error ? error.message : String(error) });
    }
    syncPass(entry, session, { completedThroughTurnOrdinal: Number(turn) });
    // A forget queued during the turn's last step applies here too: in a
    // one-shot run no pre-step follows this boundary, so a request left queued
    // would never land (ISSUE-045 chunk D2). Draining before the at-rest pass
    // means a sealed episode sees the surface the removal left.
    const forgets = await applyForgets(entry);
    if (forgets.some(outcome => outcome.status === 'applied')) {
      syncPass(entry, session, { completedThroughTurnOrdinal: Number(turn) });
    }
    const eventId = eventIdFor(session.id, 'turn', Number(turn));
    let atRest: EngineResult | null = null;
    let appendRequest: RacoonsApplicationRequest | null = null;
    try {
      atRest = await runAtRest(entry, eventId, 'turn-end');
      appendRequest = takeAppendRequest(entry);
    } catch (error) {
      journal('at-rest-error', { sessionId: entry.sessionId, eventId,
        message: error instanceof Error ? error.message : String(error) });
    }
    // ISSUE-1106: the turn-end boundary is an apply boundary too. A manual
    // forget or at-rest pass here that removed bytes invalidates the parked
    // billed row exactly as the step boundary's applies do (ISSUE-1093,
    // ISSUE-1105): no reading follows in this turn, so without the drop the
    // next step's ladder/latch would read the depth the turn-end removal took
    // away. An apply that removed no bytes (a seal) keeps the host row
    // (ISSUE-092).
    if ((atRest !== null && atRest.status === 'applied' && (atRest.removedBytes ?? 0) > 0)
      || forgets.some(outcome => outcome.status === 'applied'
        && (outcome.removedBytes ?? 0) > 0)) {
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      markBaselinePendingAfterDrop(entry);
    }
    // The turn is closed and the next request follows this boundary: record the
    // estimate that request will be measured against (G8, ISSUE-045 D1).
    measureRequest(entry, await entry.port.snapshot(),
      mainWire.last(entry.sessionId)?.wire ?? null);
    return { entry, atRest, appendRequest };
  }

  /**
   * ISSUE-947: a session that truly ended has no next step, so a typed
   * `/cremate` it never ran dies with it (the in-memory set is dropped by the
   * eviction). ISSUE-893: a live teardown — `session/end`, `agent/disposed`,
   * `session/disposed` — is that same true ending, so the durable copy is
   * cleared here rather than in the entry-bound release, which an id that only
   * the store held never reaches. A plugin unload or host shutdown (`close`)
   * does NOT clear it: the next process is the one that must run it.
   */
  function clearEndedTypedRequest(sessionId: string): void {
    const ended = durableTargetOf(sessionId);
    if (ended !== null) {
      // ISSUE-1166: the reader answers null for a refused document read too
      // (ISSUE-1165), so a null that could be one must not read as absence.
      const { current, refused } = readTypedPruneRequestTellingRefusal(ended, journal, sessionId);
      // ISSUE-1127: the ending clears the record it captured; a live peer
      // mount's request lives on for its own mount.
      // ISSUE-1142: a record no live mount in this process captured can only be
      // a previous process's durable copy, so the true ending clears it, or a
      // later mount replays a paid pass for a dead session.
      // ISSUE-1154/1156: the live mounts are asked whether or not this mount
      // has the id open; a record only a closed mount left has no live owner
      // and clears too. No `sessions` map decides it.
      // ISSUE-1161: a capture counts by the record it holds, not by the map key
      // it sits under, so the ending mount's own capture of another id and a
      // peer's replay capture keyed by the opening id both preserve the record.
      const dir = normalizeMountRoot(dirname(ended.databasePath));
      if (current !== null && endingCondemnsRecord(sessionId, dir, current)) {
        // ISSUE-1159: a refused clear is owed to this process, whichever branch
        // served the record (ISSUE-1162), and the release retries it by the
        // record's identity (ISSUE-1163).
        if (!writeTypedPruneRequest(ended, null, journal, sessionId)) {
          oweTypedClear(sessionId, ended, current);
        }
      } else if (current === null && refused) {
        // ISSUE-1166: the ending's only look at an uncaptured record was
        // refused; the clear stays owed and identifies its record on retry.
        oweUnreadTypedClear(sessionId, ended);
      }
    }
    // A true ending has no next step: its queued request dies here, whichever
    // way the clear went. The capture goes too; an unwritten clear stays owed
    // in `owedTypedClears` (ISSUE-1159/1162).
    pruneRequests.delete(sessionId);
    capturedTypedRequests.delete(sessionId);
  }

  /**
   * Release one session's open state — the same per-entry release `close()`
   * uses (ISSUE-377): the entry leaves the open map, the owned ledger closes
   * (a close failure is swallowed, as at dispose), and the per-session call
   * facts, capture buffer, durable target and main-wire capture go with it.
   * Idempotent: an already-released or never-opened session returns false and
   * nothing closes twice. Lifecycle eviction only — no cap, no LRU, no
   * timeout (standing rule 7 / ADR-0060). The durable baseline stays on disk:
   * a reopen restores the round/latch (ISSUE-336) and replays any owed append
   * intent (ISSUE-374) through the ISSUE-341 recovery.
   */
  async function releaseSession(sessionId: string): Promise<boolean> {
    // ISSUE-1159/1162: a served record whose durable clear was refused is
    // retried at the release boundary, the next attempt this mount gets before
    // the life's state is dropped. ISSUE-1163: the debt is keyed by the record,
    // so a request still queued (`pruneRequests`) — which was never served and
    // is left for the next process (ISSUE-947) — does not skip the retry.
    retryOwedTypedClears(sessionId);
    const entry = sessions.get(sessionId);
    if (entry !== undefined) {
      sessions.delete(sessionId);
      // ISSUE-451: evict this life's maps BEFORE the ledger-close await. The
      // await yields, and the host may reopen the same id (ISSUE-374) into a
      // fresh entry; evicting afterwards would delete state that new life wrote.
      evictSessionState(sessionId);
      if (entry.ownedLedger) await entry.ledger.close().catch(() => {});
    } else {
      evictSessionState(sessionId);
    }
    return entry !== undefined;
  }

  /**
   * Evict every mount-wide map keyed by one session id (ISSUE-402, ISSUE-433,
   * ISSUE-434). Eviction is not gated on an open entry: `observe` fills the call
   * facts, prune request and main wire before any entry exists, and
   * the storage bookkeeping (`openFailures`, `unavailable`, `planned`) encodes
   * one session's lifecycle. A reopen therefore starts with no carried-over
   * state, a fresh retry allowance and its own named storage lines. Lifecycle
   * eviction only — no cap, no LRU, no timeout (standing rule 7 / ADR-0060).
   */
  function evictSessionState(sessionId: string): void {
    calls.delete(sessionId);
    targets.delete(sessionId);
    // A `/cremate` request is per-session state too (ISSUE-402): one recorded
    // and never consumed must not survive the eviction and fire a paid pass on
    // a later reopen of the same id. `runPrune` already cleared its own on
    // consumption, so an evicted-but-consumed request leaves nothing here.
    // ISSUE-1159/1163: a served record's refused clear is owed in
    // `owedTypedClears` by the record's identity, so this per-id eviction
    // cannot drop the debt with the capture.
    if (pruneRequests.has(sessionId)) capturedTypedRequests.delete(sessionId);
    pruneRequests.delete(sessionId);
    tieredSplicedSteps.delete(sessionId);
    // The one-line-per-life fallback marker is per-session state too
    // (ISSUE-1039): a reopened life journals its own hijack fallback line.
    hijackFallbackJournaled.delete(sessionId);
  hijackWindowJournaled.delete(sessionId);
  hijackLockJournaled.delete(sessionId);
    // A command card waiting on a vanished session fails by name instead of
    // waiting on state this eviction is releasing (ISSUE-535).
    abandonCremateWaits(sessionId, 'the session was released before the cremation pass ran');
    mainWire.evict(sessionId);
    openFailures.delete(sessionId);
    unavailable.delete(sessionId);
    planned.delete(sessionId);
  }

  /**
   * Every session id this mount holds state for, whether or not an entry was
   * ever opened (ISSUE-433). `observe` fills the call map before the first
   * pre-step, and `observeWire` can fill the main-wire store before any
   * `session/event`, so `close()` enumerates every one of them (ISSUE-455) and
   * not only `sessions`.
   */
  function observedSessionIds(): string[] {
    return [...new Set([...sessions.keys(), ...calls.keys(),
      ...targets.keys(), ...pruneRequests, ...capturedTypedRequests.keys(),
      ...cremateRequests.keys(), ...openFailures.keys(), ...unavailable, ...planned,
      ...mainWire.sessionIds(),
      ...[...owedTypedClears.values()].map((owed) => owed.sessionId)])];
  }

  /**
   * Register one boundary's work for the drain to await (ISSUE-397, ISSUE-401).
   * EVERY boundary registers its own promise and a settled promise removes only
   * its own registration, so two boundaries overlapping on one session (an ask
   * and a direct `runPrune`) are both held, in whatever order they settle.
   * Tracking work, never permission: a boundary that never started is not here.
   */
  function trackBoundary<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const promise = work();
    const inFlight = boundaries.get(sessionId) ?? new Set<Promise<unknown>>();
    boundaries.set(sessionId, inFlight);
    inFlight.add(promise);
    const settle = (): void => {
      inFlight.delete(promise);
      if (inFlight.size === 0 && boundaries.get(sessionId) === inFlight) {
        boundaries.delete(sessionId);
      }
    };
    void promise.then(settle, settle);
    return promise;
  }

  /**
   * Run one host tool call's ledger/durable work as a tracked boundary
   * (ISSUE-435). `forget` and `recall` touch the same ledger and durable state
   * as a step, so `endSession` and `close()` must wait them out before the
   * entry is released; otherwise a recall reads a closed ledger and a forget
   * writes after `session-evicted`. A call that starts once `close()` began is
   * refused by name instead of racing the release. Tracking work, never
   * permission; no cap or timeout (standing rule 7 / ADR-0060).
   */
  function runToolWork<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (closing) throw new RacoonsClosingError(sessionId);
    return trackBoundary(sessionId, work);
  }

  /**
   * Wait out every in-flight boundary of one session (ISSUE-397, ISSUE-401).
   * The loop re-checks because a settling boundary can hand off to another
   * tracked call; each ask is already bounded by its own declared ask deadline,
   * so the drain adds no cap or timeout of its own (standing rule 7 /
   * ADR-0060).
   */
  async function drainBoundaries(sessionId: string): Promise<void> {
    for (;;) {
      const inFlight = boundaries.get(sessionId);
      if (inFlight === undefined) return;
      const pending = [...inFlight];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /** The `close()` drain (ISSUE-401): every session's boundaries, re-checked. */
  async function drainAllBoundaries(): Promise<void> {
    for (;;) {
      const pending = [...boundaries.values()].flatMap((inFlight) => [...inFlight]);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /**
   * The `close()` drain for in-flight session ends (ISSUE-453). An end's
   * release is not a boundary: it can be parked inside `ledger.close()`, and a
   * shutdown that resolved before that settled would let an eviction line land
   * after close. Re-checked because the release loop can meet work registered
   * while it ran. No cap or timeout (standing rule 7 / ADR-0060).
   */
  async function drainEndings(): Promise<void> {
    for (;;) {
      const pending = [...endings.values()]
        .flatMap((live) => [...live].map((ending) => ending.promise));
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /**
   * Flush one session's committed-but-unpublished appends (ISSUE-342), fail-open
   * like every boundary. A session opened with no host has no surface to append
   * to, so its queue stays in-process (there is nothing to publish it to).
   * ISSUE-893: a LIVE teardown notification may hand the one session the host
   * still allows appends to, so the flush can run before the host detaches it.
   */
  function flushOwed(sessionId: string, liveSession?: DshMountSession): void {
    const entry = sessions.get(sessionId);
    if (entry === undefined) return;
    const session = liveSession ?? entry.host;
    if (session === null) return;
    try { flushAppends(session, entry, config, journal); }
    catch (error) {
      journal('append-publish-failed', { sessionId: entry.sessionId,
        pending: entry.pendingAppends.length,
        message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Wait out the other ends registered for one id (ISSUE-473). An end that
   * finds no mapped entry evicts the observed state and has nothing to release,
   * but an earlier life's release may still be parked inside `ledger.close()`;
   * its caller must not see the id as ended before that settles. The caller's
   * own registration is excluded so the wait cannot deadlock, and the loop
   * re-checks because the releases it awaits can hand off to another end. No
   * cap or timeout (standing rule 7 / ADR-0060).
   */
  async function drainOtherEndings(sessionId: string, own: SessionEnding): Promise<void> {
    for (;;) {
      const pending = [...(endings.get(sessionId) ?? [])]
        .filter((ending) => ending !== own)
        .map((ending) => ending.promise);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /**
   * The session-end drain+release (ISSUE-377). Yields out of the
   * `session/event` observer's synchronous dispatch first — the host forbids
   * appends inside it, and the drain appends. Flushes the committed-but-
   * unpublished appends through the ISSUE-342 path BEFORE releasing, so a
   * graceful end loses no committed records; a failed flush journals and
   * still releases (fail-open) — the durable intent (ISSUE-374) keeps the
   * owed records replayable on reopen. Buffered captures need no drain: the
   * surface still holds them and the ISSUE-341 recovery re-queues them at the
   * reopened entry's first boundary. A second call coalesces with the
   * in-flight eviction for the same mapped entry, so an awaiter settles the
   * same work; a life that does not coalesce (a reopen, or no mapped entry at
   * all) registers its own end beside every other live one (ISSUE-452,
   * ISSUE-473). EVERY in-flight boundary is awaited FIRST (ISSUE-397,
   * ISSUE-401): their tails run on the open entry and any appends they commit
   * belong to the flush below.
   */
  function endSession(session: DshMountSession,
    reason: 'session/end' | 'agent/disposed' | 'session/disposed' = 'session/end'): Promise<void> {
    const current = sessions.get(session.id);
    const inFlight = endings.get(session.id);
    // ISSUE-452: coalesce only with the end that owns the entry currently
    // mapped. A reopen installs a new life, whose own end must release it;
    // ISSUE-473: every other live end stays registered beside this one.
    if (inFlight !== undefined) {
      for (const ending of inFlight) {
        if (ending.entry === current) return ending.promise;
      }
    }
    const registration: SessionEnding = { entry: current, promise: Promise.resolve() };
    const live = endings.get(session.id) ?? new Set<SessionEnding>();
    const settle = (): void => {
      live.delete(registration);
      if (live.size === 0 && endings.get(session.id) === live) endings.delete(session.id);
    };
    const work = (async () => {
      await Promise.resolve();
      // ISSUE-893: a live teardown is a true ending, entry or not. The clear
      // runs outside the observer's synchronous dispatch (the yield above) and
      // covers an id that only the store held, which never reaches
      // `releaseSession`.
      clearEndedTypedRequest(session.id);
      // Wait out EVERY running boundary before the flush+release, not only the
      // first one registered (ISSUE-401). A failed boundary already journaled
      // its own error; the release still proceeds (fail-open), exactly as a
      // failed flush does.
      await drainBoundaries(session.id);
      const entry = sessions.get(session.id);
      if (entry === undefined) {
        // ISSUE-433: a session that never opened an entry still has observed
        // state (call facts, captures, a pending /cremate request, main wire,
        // storage bookkeeping). Evict it here; the release path is unreachable
        // for an id `sessions` does not hold. ISSUE-473: this end settles only
        // after any earlier release for the id settles too.
        evictSessionState(session.id);
        await drainOtherEndings(session.id, registration);
        return;
      }
      try { flushAppends(session, entry, config, journal); }
      catch (error) {
        journal('append-publish-failed', { sessionId: entry.sessionId,
          pending: entry.pendingAppends.length,
          message: error instanceof Error ? error.message : String(error) });
      }
      if (await releaseSession(session.id)) {
        journal('session-evicted', { sessionId: session.id, reason });
      }
    })().catch((error: unknown) => {
      // ISSUE-984: every teardown listener starts this end DETACHED (`void`),
      // so a release leg that throws would become an unhandled promise
      // rejection. The ordinary legs fail open by themselves; this names the
      // one that did not, and the `finally` below still settles the end.
      safeWarn(`session end (${reason}) for ${session.id}: ${messageOf(error)}`);
    }).finally(settle);
    registration.promise = work;
    live.add(registration);
    endings.set(session.id, live);
    return work;
  }

  /**
   * ISSUE-1395: a joined apply (ADR-0075) names the config it was built with.
   * The window is the one option whose change has a defined effect on a running
   * session: every line the ladder draws is a share of it. The mount adopts it
   * here and re-arms each live entry the way a model switch does (a cold
   * boundary: the next reading is the baseline and fires nothing). Every other
   * option still needs a restart, and the `mount-shared` line says so.
   */
  function adoptConfig(next: ResolvedRacoonsConfig): { changed: boolean; window: number | null } {
    const from = config.contextWindowTokens;
    const to = next.contextWindowTokens;
    if (from === to) return { changed: false, window: to };
    config = { ...config, contextWindowTokens: to };
    for (const entry of sessions.values()) {
      // ISSUE-1395: an entry that already runs with no window sees no change
      // in a clear; re-arming it would only clear state it never measured.
      if (to === null && entry.windowTokens === null) continue;
      entry.windowTokens = to;
      entry.pruneTrigger.setWindowTokens(to);
      entry.pruneTrigger.noteColdBoundary();
      const target = targets.get(entry.sessionId);
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          triggerStateOf(entry));
      }
      journal('window-changed', { sessionId: entry.sessionId, from, to,
        windowSource: 'config', reason: 'joined-config' });
      // ISSUE-1395: a clear does not have to end windowless. When the one
      // store already holds the pair's answer, the entry takes it here
      // (ADR-0139), the way the next boundary would, and the taken row rides
      // the resolution path. No stored answer leaves the entry windowless,
      // exactly as a session opened on a null config stands.
      if (to === null) takeStoredWindow(entry);
    }
    return { changed: true, window: to };
  }

  return { sessions, storageRoot: storage.root ?? null, counters, observedSessionIds, sessionFor,
    adoptConfig,
    // ISSUE-1421 (fault 3): read through to the config `adoptConfig` replaces,
    // never a value copied when a caller registered its route.
    get configWindowTokens(): number | null { return config.contextWindowTokens; },
    syncTranscript, observe, requestPrune,
    readSessionPolicy, readSessionPolicyForWindow, writeSessionPolicy, settingsResetsFor,
    readDefaults, readModelSettings: readModelSettingsRecord,
    modelWindows, storedWindowOf, storedCompletionDefaultOf,
    applySessionPolicyNow: (sessionId: string) => {
      const entry = sessions.get(sessionId);
      if (entry === undefined) return;
      // ADR-0139: an answer the store holds and this entry has not taken yet is
      // taken here first, the way the next step takes it. The policy's share is
      // a share of the window in force, and the reserved budget follows the same
      // answer. A read of the store only: nothing is asked and nothing waits.
      if (takeStoredWindow(entry) && entry.host !== null) {
        entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(entry.host, entry);
        entry.hostReservedKnown = hostReservedCompletionTokensKnownOf(entry.host, entry);
        // ISSUE-1396: recompute the point for the window just taken, unless a
        // host probe has already named a lower one for this same window.
        if (entry.hostPointSource !== 'host') {
          noteHostPoint(entry, hostPointFor(entry), 'documented-defaults');
        }
      }
      applyBoundaryPolicy(entry);
    },
    beginCremate, claimCremate, cancelCremate, abandonCremateWaits,
    observeWire,
    // Each public boundary registers its work so a concurrent `endSession`
    // waits it out before releasing (ISSUE-397). Internal calls (the tail
    // prune inside a step) ride the outer boundary's registration.
    runStep: (session: DshMountSession, ordinals: { turn: number; step: number },
      signal?: AbortSignal, cremateMessageId?: string, cremateTier?: 't1' | 't2') =>
      trackBoundary(session.id, () =>
        runStep(session, ordinals, signal, cremateMessageId, cremateTier)),
    runTurnEnd: (session: DshMountSession, turn: number) =>
      trackBoundary(session.id, () => runTurnEnd(session, turn)),
    runPrune: (session: DshMountSession, signal?: AbortSignal) =>
      trackBoundary(session.id, () => runPrune(session, undefined, signal)),
    runToolWork,
    emitJournal: journal,
    flushOwed,
    endSession,
    close: async () => {
      // A shutdown, not a release loop (ISSUE-416). The guard first, so a
      // pre-step or turn-end delivered during the awaits below is refused by
      // name instead of reopening a released session or opening a ledger
      // nothing closes. Then owed appends flush; running boundaries drain
      // (ISSUE-401) — their tails may commit more appends, so the flush is
      // repeated after the drain; only then does every entry leave through the
      // same release the session/end eviction uses (ISSUE-377).
      closing = true;
      typedRequests.releaseLiveCaptures();
      for (const sessionId of [...sessions.keys()]) flushOwed(sessionId);
      await drainAllBoundaries();
      // ISSUE-453: an in-flight session-end release is outside `boundaries`.
      // Await every one before releasing, so a gated ledger close can never
      // finish (and journal `session-evicted`) after close() resolved.
      await drainEndings();
      // ISSUE-433: every id with observed state is released, not only the ids
      // that opened an entry, so a shutdown leaves no map holding a dead id.
      for (const sessionId of observedSessionIds()) {
        flushOwed(sessionId);
        await releaseSession(sessionId);
      }
      // An end started while the release loop awaited settles before close too.
      await drainEndings();
    } };
}

/**
 * Flush the append applications the port committed but the host may not hold
 * yet (ISSUE-342), in commit order. A request leaves the queue only once
 * `publishAppend` succeeds; a transient throw propagates with the failed
 * request still at the head, so the next boundary retries it (idempotent by
 * record id) instead of letting the ledger claim applied while the surface
 * lacks the records. Once the queue drains, the durable intent is cleared
 * (ISSUE-374): a death mid-flush leaves the durable record standing, and the
 * replay skips whatever already landed, so clearing only at a full drain is
 * safe.
 *
 * ISSUE-523 item 2: a PERMANENT failure at the head is set aside instead of
 * stalling the rows behind it. A record the host can never accept (no record
 * id, or bytes that are not bytes) or a throw that states its own permanence
 * (`permanent: true`, or a `code` this mount treats as permanent) leaves the
 * queue with a named `append-publish-failed` row, and the flush carries on
 * with the next request. A transient throw still stops the flush: retrying is
 * what makes a durable intent durable.
 */
export function flushAppends(session: DshMountSession, entry: RacoonsSessionEntry,
  config: ResolvedRacoonsConfig, journal?: MountJournal): DshMountEvent[] {
  const events: DshMountEvent[] = [];
  let drained = false;
  // ISSUE-1125: the records this flush settles ride the persist call so the
  // store removes only them and keeps a peer mount's committed rows.
  const settledRecordIds: string[] = [];
  const noteSettled = (request: RacoonsApplicationRequest): void => {
    for (const record of request.application.appendRecords) {
      if (typeof record.recordId === 'string') settledRecordIds.push(record.recordId);
    }
  };
  const setAside = (request: RacoonsApplicationRequest, code: string, message: string): void => {
    entry.pendingAppends.shift();
    noteSettled(request);
    drained = true;
    journal?.('append-publish-failed', { sessionId: entry.sessionId, permanent: true, code,
      intentId: request.intent.intentId, pending: entry.pendingAppends.length, message });
  };
  while (entry.pendingAppends.length > 0) {
    const request = entry.pendingAppends[0];
    if (request === undefined) break;
    const poison = poisonAppendCodeOf(request);
    if (poison !== null) {
      setAside(request, poison, 'the request holds a record the host can never accept');
      continue;
    }
    try {
      events.push(...publishAppend(session, request, config));
    } catch (error) {
      const permanent = permanentAppendCodeOf(error);
      if (permanent === null) throw error;
      setAside(request, permanent, error instanceof Error ? error.message : String(error));
      continue;
    }
    entry.pendingAppends.shift();
    noteSettled(request);
    drained = true;
  }
  if (drained) entry.persistPendingAppends?.(settledRecordIds);
  return events;
}

/**
 * A contract defect in one queued request that no retry can fix: a record with
 * no id, or bytes that are not a byte array (ISSUE-523 item 2). Detected
 * BEFORE `publishAppend` so a poison row cannot land part of its list first.
 * `null` means the request is well-formed.
 */
function poisonAppendCodeOf(request: RacoonsApplicationRequest): string | null {
  for (const record of request.application.appendRecords) {
    if (typeof record.recordId !== 'string' || record.recordId.length === 0) {
      return 'append-record-no-id';
    }
    if (!(record.bytes instanceof Uint8Array)) return 'append-record-invalid-bytes';
  }
  return null;
}

/**
 * The code a thrown append states for itself when retrying cannot help, or
 * `null` for a transient host failure (ISSUE-523 item 2). The host is the only
 * party that knows a refusal is permanent, so it says so: `permanent: true`
 * with its own `code`, or one of the codes this mount reads as permanent. A
 * permission denial is not in that set: a restart may lift it, so it must state
 * `permanent: true` before the mount sets its records aside.
 */
function permanentAppendCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const value = error as { readonly permanent?: unknown; readonly code?: unknown };
  const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : null;
  if (value.permanent === true) return code ?? 'append-publish-permanent';
  return code !== null && PERMANENT_APPEND_CODES.has(code) ? code : null;
}

/**
 * Host refusal codes retrying cannot resolve: the surface cannot hold the
 * record, ever. A transient code (a lock, a busy file, a denial that a restart
 * may lift) is absent here on purpose and stays queued; such a failure must
 * state its own `permanent: true` to be set aside.
 */
const PERMANENT_APPEND_CODES: ReadonlySet<string> = new Set([
  'unsupported', 'invalid-argument', 'invalid-record',
]);

/**
 * The queue's replay payload (ISSUE-374): every owed record in commit order,
 * bytes as base64 so the durable JSON file stays lossless. Request boundaries
 * are not carried — `publishAppend` is idempotent per record id, so one flat
 * ordered list replays exactly what the queue owed.
 */
function durableAppendsOf(requests: readonly RacoonsApplicationRequest[]): DurableAppendRecord[] {
  const records: DurableAppendRecord[] = [];
  for (const request of requests) {
    for (const record of request.application.appendRecords) {
      records.push({ recordId: record.recordId,
        bytesBase64: Buffer.from(record.bytes).toString('base64') });
    }
  }
  return records;
}

/** One queued forget as the durable mount state stores it (ISSUE-417). */
function durableForgetOf(decision: DshForgetScheduled): DurableForget {
  return { eventId: decision.eventId, unitId: decision.unitId,
    source: decision.request.source, label: decision.request.label,
    ranges: decision.ranges.map(range => ({ ...range })) };
}

/**
 * What this session's own ledger says about whether it already ran here
 * (ISSUE-460). A fork's copied rows carry the parent's id, so only this
 * session's own past reads `rows`. ISSUE-573: a read failure answers
 * `unreadable`, never `none` — the caller must not read a ledger it could not
 * read as "no history" and classify a restart as a fresh install.
 */
async function ledgerRowEvidence(ledger: Ledger, sessionId: string):
Promise<'rows' | 'none' | 'unreadable'> {
  try {
    for await (const row of ledger.events(sessionId)) {
      if (row !== null) return 'rows';
    }
    return 'none';
  } catch {
    return 'unreadable';
  }
}

/**
 * ADR-0064 decision 2 (ISSUE-956): close this session's own prepared row that
 * the seeded receipts cannot resolve, exactly once, at the open boundary where
 * an `applied` row would be written. Core keeps its own rule ("unknown never
 * abandons in-process"); this step runs only while a session opens, so a row a
 * running pass writes is never settled here.
 *
 * The read and every append are separate, and a failure writes nothing for that
 * row: a read failure is named and the next open retries the whole step, and an
 * append failure is named and the next open retries that row. The `abandoned`
 * row is one ledger transaction, so an append that throws can never leave half
 * a close behind. Only this session's own rows are read: a fork's copied ledger
 * carries the parent's id and its `events(child)` is empty.
 *
 * The stored rebuild is the lane's exception (ISSUE-689/ISSUE-690): a prepared
 * intent named by a LIVE begin row is left to its own repair, which completes
 * the block (`applied`) or closes it (`abandoned`). Settling one here would
 * write a second outcome behind the repair's back. The skip is named so an
 * operator can tell it from a row the settle could not close.
 */
async function settlePreparedIntents(params: {
  readonly sessionId: string;
  readonly ledger: Ledger;
  readonly receipts: readonly ApplyReceipt[];
  /** Prepared intents whose open rebuild begin row still owns them. */
  readonly liveRebuildIntents: ReadonlySet<string>;
  readonly journal: MountJournal;
}): Promise<void> {
  const { sessionId, ledger, receipts, liveRebuildIntents, journal } = params;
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
    journal('prepared-settle-error', { sessionId, fact: 'prepared-read',
      message: messageOf(error) });
    return;
  }
  const seeded = new Set(receipts.map(receipt => receipt.intentId));
  for (const [intentId, atMs] of prepared) {
    if (finished.has(intentId) || seeded.has(intentId)) continue;
    if (liveRebuildIntents.has(intentId)) {
      // The rebuild lane's own repair decides this row; a settle close written
      // now would land a second outcome the repair never sees. The line names
      // the skip, so it is not mistaken for a row the settle could not close.
      journal('intent-settle-skipped', { sessionId, intentId,
        reason: 'rebuild-begin-open' });
      continue;
    }
    try {
      await ledger.append({ kind: 'abandoned', sessionId, intentId, atMs,
        eventKey: `mount-abandoned:${intentId}`,
        reason: 'A prepared intent had no durable tombstone when the mount read its state; '
          + 'closed once as abandoned' });
      journal('intent-abandoned', { sessionId, intentId, reason: 'no-durable-receipt' });
    } catch (error) {
      // The row stands untouched: the append is one transaction, and the next
      // open retries it. Never a fabricated `not-applied` and never a second
      // close for the same intent.
      journal('prepared-settle-error', { sessionId, fact: 'abandoned-write', intentId,
        message: messageOf(error) });
    }
  }
}

/**
 * Collect the durable receipts whose intents the ledger already records as
 * `applied` (ISSUE-436). A receipt exists for the crash window before that row
 * (ISSUE-417); once the row is durable the copy has no reader. A failed ledger
 * read keeps every receipt (fail-open) and the next mount retries the sweep.
 */
async function collectSettledReceipts(target: ResolvedRacoonsStorage,
  receipts: readonly ApplyReceipt[], ledger: Ledger, journal: MountJournal,
  sessionId: string): Promise<ApplyReceipt[]> {
  try {
    const applied = new Set<string>();
    for await (const row of ledger.events(sessionId)) {
      if (row.event.kind === 'applied') applied.add(row.event.receipt.intentId);
    }
    if (applied.size === 0) return [...receipts];
    for (const receipt of receipts) {
      if (applied.has(receipt.intentId)) {
        removeDurableReceipt(target, receipt.intentId, journal, sessionId);
      }
    }
    return receipts.filter(receipt => !applied.has(receipt.intentId));
  } catch {
    return [...receipts];
  }
}

/** One durable forget rebuilt as the queue's own record (ISSUE-417). */
function forgetFromDurable(record: DurableForget): DshForgetScheduled {
  return { status: 'scheduled', eventId: record.eventId as EventId,
    unitId: record.unitId as UnitId,
    request: { source: record.source,
      ranges: record.ranges.map(range => ({ ...range })), label: record.label },
    ranges: record.ranges.map(range => ({ ...range })) };
}

/**
 * One replay request over the recovered records (ISSUE-374). Only the fields
 * `publishAppend` reads are carried — the intent, receipts and archives of the
 * original application already committed to the ledger before the death; the
 * replay owes the host its records, nothing else.
 */
function replayAppendRequest(records: readonly DurableAppendRecord[]): RacoonsApplicationRequest {
  const request = { application: { mode: 'append',
    appendRecords: records.map(record => ({ recordId: record.recordId,
      bytes: new Uint8Array(Buffer.from(record.bytesBase64, 'base64')) })) } };
  return request as unknown as RacoonsApplicationRequest;
}

/**
 * Publish the append application the port just committed: every generated record
 * becomes one appended `user/message` carrying its rendered text.
 *
 * Idempotent by record id (ISSUE-342): a record already on the surface is skipped,
 * so a retry after a mid-list throw resumes at the record the host never received
 * rather than duplicating the ones that landed. The surface is the host's own
 * record of what it holds; a record's `source.recordId` is its stable identity.
 */
export function publishAppend(session: DshMountSession, request: RacoonsApplicationRequest,
  config: ResolvedRacoonsConfig): DshMountEvent[] {
  const landed = new Set<string>();
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'user/message') continue;
    const data = isRecord(event.data) ? event.data : {};
    const source = isRecord(data['source']) ? data['source'] : {};
    // ISSUE-574: the row was stamped with whatever `recordName` was in force
    // when it landed, and a replay may mount under a different one; recordId
    // alone is the stable identity the dedupe promises.
    if (typeof source['recordId'] === 'string') {
      landed.add(source['recordId']);
    }
  }
  const events: DshMountEvent[] = [];
  for (const record of request.application.appendRecords) {
    if (landed.has(record.recordId)) continue;
    const text = new TextDecoder().decode(record.bytes);
    events.push(session.append('user/message', {
      content: [{ type: 'text', text }],
      source: { kind: config.recordName, recordId: record.recordId },
      role: 'user',
      id: randomUUID(),
    }, { surfaceOp: 'append' }));
  }
  return events;
}

/**
 * The one live session this process is driving. dsh's turn-stopping hook may
 * carry no agent, and the headless profile runs exactly one session per process,
 * so the store's single live session is that turn's owner. More than one live
 * session means this hook cannot know which one ended: it refuses rather than
 * guess.
 */
export function singleLiveSession(ctx: DshMountContext): DshMountSession | undefined {
  const store = ctx.sessions;
  if (store === undefined || typeof store.list !== 'function') return undefined;
  const live = store.list();
  return live.length === 1 ? live[0] : undefined;
}

/**
 * The caller's session id as the host tool context can name it (ISSUE-415).
 * dsh hands the tool call's context to `execute`; the identity may ride on
 * `session`, `agent.session`, or a plain `sessionId`/`sessionID`. Any shape
 * that names one session resolves; no shape returns `undefined`, never a guess.
 */
function sessionIdFromContext(context: unknown): string | undefined {
  if (typeof context !== 'object' || context === null) return undefined;
  const value = context as {
    readonly session?: { readonly id?: unknown };
    readonly sessionId?: unknown;
    readonly sessionID?: unknown;
    readonly agent?: {
      readonly session?: { readonly id?: unknown };
      readonly sessionId?: unknown;
    };
  };
  for (const candidate of [value.session?.id, value.sessionId, value.sessionID,
    value.agent?.session?.id, value.agent?.sessionId]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

/** A named refusal: the `name` states the condition the caller must fix. */
function sessionError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/**
 * Re-queue every claimed message except one (ISSUE-535). A rejected pre-step
 * drops its whole claimed batch, so the mount puts the other messages back —
 * the same restore dsh's goal-round driver performs before it rejects a step.
 *
 * The restore must also reopen the driver, or the message waits for a second
 * user message that may never come: a wake submitted from inside the step is
 * not latched (the host records one only for an aborted or maintenance
 * phase), and its own `steer` contract says a rejected step leaves the input
 * parked until the next wake. So a host that names its quiescence
 * (`whenIdle`) gets each restored message queued as the ordinary follow-up
 * turn it would have opened anyway — once the rejected turn has closed, the
 * earliest moment a new turn can start. A stub host that names neither seam
 * keeps the plain queue insert, which preserves the original order.
 */
function restoreClaimed(agent: {
  readonly inbox?: { prepend?(target: string, message: unknown): void };
  send?(message: unknown, target: string, wakeup: boolean): void;
  followup?(message: unknown): void;
  whenIdle?(): Promise<void>;
} | undefined, messages: readonly unknown[] | undefined, skipId: string): void {
  const restored = (messages ?? []).filter((message) => {
    const id = isRecord(message) ? message['id'] : undefined;
    return typeof id !== 'string' || id !== skipId;
  });
  if (restored.length === 0) return;
  const whenIdle = agent?.whenIdle;
  const followup = agent?.followup;
  const send = agent?.send;
  if (typeof whenIdle === 'function' && typeof followup === 'function') {
    // The rejected step must not be held open, so the restore is scheduled:
    // when the activity quiesces, one follow-up turn per message runs the
    // work the rejected batch carried. A disposed agent rejects `whenIdle`;
    // nothing is queued then, exactly as a host that never stored the message.
    void whenIdle.call(agent).then(() => {
      for (const message of restored) {
        try { followup.call(agent, message); }
        catch { /* the host refused the turn; the message is lost, as before */ }
      }
    }, () => { /* the agent was disposed before its turn closed */ });
    return;
  }
  if (typeof send === 'function') {
    for (const message of restored) send.call(agent, message, 'next-step', true);
    return;
  }
  const prepend = agent?.inbox?.prepend;
  if (typeof prepend !== 'function') return;
  for (const message of [...restored].reverse()) prepend.call(agent?.inbox, 'next-step', message);
}

/**
 * The live agent a session id names, for the cremate route (ADR-0132). The
 * host registry is the authority: `ctx.agents.get` returns the exact live
 * Agent that `commands.execute` must run the line against. A stub host with
 * no such service, or a registry that has already dropped the entry, falls
 * back to the agents this apply saw at a pre-step — the same set the command
 * surface refresh re-lists.
 */
function liveAgentOf(ctx: DshMountContext, seenAgents: Iterable<unknown>,
  sessionId: string): unknown {
  let registry: unknown;
  try { registry = ctx.agents; }
  catch { registry = undefined; }
  if (registry === undefined && typeof ctx.get === 'function') {
    try { registry = ctx.get('agents'); }
    catch { registry = undefined; }
  }
  if (isRecord(registry)) {
    const get = registry['get'];
    if (typeof get === 'function') {
      try {
        const agent = get.call(registry, sessionId);
        if (agent !== undefined && agent !== null) return agent;
      } catch { /* a refusing registry falls back to the seen set */ }
    }
  }
  for (const agent of seenAgents) {
    if (!isRecord(agent)) continue;
    const session = agent['session'];
    if (isRecord(session) && String(session['id']) === sessionId) return agent;
  }
  return undefined;
}

/**
 * Run one slash-command line through the host registry, for the cremate
 * route. `execute` is read structurally because the adapter's registry type
 * names only the registration side; a host that has no executor refuses the
 * press instead of running anything.
 */
function executeCommandLine(registry: DshCommandRegistry | undefined,
  agent: unknown, line: string, signal: AbortSignal): Promise<unknown> {
  const execute = registry === undefined ? undefined
    : (registry as { execute?: unknown }).execute;
  if (typeof execute !== 'function') {
    return Promise.reject(new Error('this host has no command executor'));
  }
  const run = execute as (this: unknown, agent: unknown, line: string,
    attachments: readonly unknown[], signal: AbortSignal) => Promise<unknown>;
  return Promise.resolve(run.call(registry, agent, line, [], signal));
}

/** How many live sessions the host reports; a direct mount counts its own. */
function liveSessionCount(ctx: DshMountContext, mount: RacoonsMount): number {
  const store = ctx.sessions;
  if (store !== undefined && typeof store.list === 'function') return store.list().length;
  return mount.sessions.size;
}

/**
 * The mount entry a tool call answers from (ISSUE-415). The caller's own
 * session wins when the host context names one. Otherwise the single live
 * session is used, and a mount driven directly (no `ctx.sessions` store) still
 * answers from its only opened entry. More than one live session and no
 * identity is a refusal by name: the wrong session must never be mutated.
 */
function resolveLiveEntry(mount: RacoonsMount, ctx: DshMountContext,
  context: unknown, tool: 'forget' | 'recall'): RacoonsSessionEntry {
  const namedId = sessionIdFromContext(context);
  if (namedId !== undefined) {
    const entry = mount.sessions.get(namedId);
    if (entry !== undefined) return entry;
    throw sessionError('CrematorToolSessionError',
      `cremator: ${tool} refused: the tool context names session ${namedId},`
      + ' but the mount has no open entry for it');
  }
  const named = singleLiveSession(ctx);
  if (named !== undefined) {
    const entry = mount.sessions.get(named.id);
    if (entry !== undefined) return entry;
  }
  const live = liveSessionCount(ctx, mount);
  if (live > 1) {
    throw sessionError('CrematorAmbiguousSessionError',
      `cremator: ${tool} refused: ${String(live)} live sessions and no caller`
      + ' session in the host tool context; the call must name its session');
  }
  const only = mount.sessions.size === 1 ? [...mount.sessions.values()][0] : undefined;
  if (only !== undefined) return only;
  throw sessionError('CrematorToolSessionError',
    `cremator: ${tool} has no live session to read from`);
}

/**
 * The sessions an unnamed `agent/turn-stopping` must seal (ISSUE-415). With a
 * host store it is every live session; a mount driven directly (no store)
 * falls back to the host sessions it has open. Every returned session is
 * sealed — more than one is never a reason to skip, and the only empty result
 * is a genuinely session-less mount.
 */
function liveTurnEndSessions(mount: RacoonsMount, ctx: DshMountContext): DshMountSession[] {
  const store = ctx.sessions;
  if (store !== undefined && typeof store.list === 'function') return [...store.list()];
  const out: DshMountSession[] = [];
  for (const entry of mount.sessions.values()) if (entry.host !== null) out.push(entry.host);
  return out;
}

/**
 * The host tool registry, when the context provides one. Resolved through
 * `ctx.get` so an unavailable service is a miss, not a proxy throw.
 */
export function resolveToolHost(ctx: DshMountContext,
  fallback: DshToolHost | undefined): DshToolHost | undefined {
  if (fallback !== undefined) return fallback;
  let value: unknown;
  try {
    value = typeof ctx.get === 'function' ? ctx.get('tools') : undefined;
  } catch {
    return undefined;
  }
  if (value === undefined) {
    try { value = ctx.tools; } catch { return undefined; }
  }
  return isRecord(value) && typeof value['register'] === 'function'
    ? value as unknown as DshToolHost : undefined;
}

/**
 * Register the handler-backed tools and return one disposer.
 * `DSH_TOOL_SPECS` declares `forget` and `recall`, and both have execution
 * paths — every registered tool answers, and a recall that cannot answer answers
 * the one line `no stored copy` (design-protocol §4; ISSUE-045 chunk D2 added
 * the forget handler).
 *
 * The whole inventory registers at mount. ADR-0084 decision 5 used to withhold
 * the recall tool until the session had a stored copy; the owner's ruling of
 * 2026-12-07 replaced that gate — the tool stays in the list always, and
 * nothing in the prompt offers or encourages a recall.
 *
 * The host's `register` takes a `ToolDefinition` (schema plus a mandatory
 * `output` declaration), while the adapter's seam is `{ spec, execute }`. The
 * mapping lives here so the package still carries no dsh dependency, and so the
 * unregister the host returns is the only disposal contract this file relies on.
 *
 * Registration is all-or-nothing: a host that refuses a tool leaves none of the
 * set registered, so a mount can never advertise half its inventory.
 *
 * `execute` must return the projected output, never a raw ledger record: the
 * record carries `Uint8Array` bodies, and the host snapshots every tool value
 * as lossless JSON (`snapshotJsonValue`; non-JSON is `INVALID_TOOL_OUTPUT`).
 * `recallText` is the recall projection — verified bytes decoded as UTF-8, so it
 * is also the second hash check between the ledger and the model — and
 * `forgetAnswerText` is the forget projection: a scheduled request or the
 * lookup's own refusal, never archived bytes.
 */
export function registerPluginTools(host: DshToolHost, sources: DshToolSources): () => void {
  const registrations = createDshTools(sources);
  const registered: (() => void)[] = [];
  try {
    for (const tool of registrations) {
      registered.push(host.register(hostTool(tool) as never));
    }
  } catch (error) {
    for (const unregister of registered.reverse()) {
      try { unregister(); } catch { /* best effort on a failed mount */ }
    }
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const unregister of registered.reverse()) {
      try { unregister(); } catch { /* teardown only */ }
    }
  };
}

/**
 * The host's `ToolDefinition` as this package reads it: the adapter seam plus
 * the mandatory `output` declaration. Structural, so the package still carries
 * no dsh dependency.
 */
interface DshHostTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly output: {
    readonly schema: Readonly<Record<string, unknown>>;
    render(args: unknown, value: unknown): unknown;
  };
  execute(args: unknown, context?: unknown): Promise<unknown>;
}

/**
 * One registration as the host's `ToolDefinition`. `render` turns the canonical
 * JSON value into the one text block the model reads, so the raw value never
 * reaches it. The adapter's seam is `{spec, execute}`; the mandatory `output`
 * declaration is dsh's, so it lives here and not in `tools.ts`.
 */
function hostTool(tool: DshToolRegistration): DshHostTool {
  return {
    name: tool.spec.name,
    description: tool.spec.description,
    parameters: tool.spec.parameters,
    output: {
      // Both payloads are objects; this unconstrained schema accepts them.
      schema: {},
      render: (_args: unknown, value: unknown): unknown => tool.spec.name === 'forget'
        ? [{ type: 'text', text: forgetAnswerText(value) }] : recallAnswerBlocks(value),
    },
    execute: async (args: unknown, context?: unknown): Promise<unknown> =>
      tool.execute(args, context),
  };
}

/**
 * The recall answer's one text block: its restored body, every part of a
 * multi-part restore, or nothing. The projection (`tools.ts` `recallText`) sets
 * `text` only when exactly one part exists; a multi-part record has no single
 * body, so it renders as JSON naming each part separately — the same shape the
 * opencode mount's `recallOutputText` produces — and never a join (ADR-0003).
 */
function recallBodyText(value: unknown): string {
  if (!isRecord(value)) return '';
  if (typeof value['text'] === 'string') return value['text'];
  const parts = value['parts'];
  if (!Array.isArray(parts) || parts.length === 0) return '';
  return JSON.stringify({ recallId: value['recallId'], text: null,
    byteLength: value['byteLength'], parts });
}

/**
 * The delimited notice a recall answer adds when a durable fold or summary
 * proves the unit's span is covered (ISSUE-1315; ADR-0095 decision 7,
 * ADR-0012 decision 2). It names the covering record and says the bytes are
 * returned unchanged, so the notice reads as an annotation and never as part
 * of the restored bytes.
 */
function recallCoverageText(covering: DshRecallCovering): string {
  return '[cremator-coverage v1] the unit this recall id names is inside the span a durable '
    + `${covering.kind} covers (record ${covering.recordId}). The archived bytes are returned `
    + 'unchanged; coverage narrows the restorability guarantee, never the recall path.';
}

/** The one covering record a recall answer names, or null when it names none. */
function recallCoveringOfValue(value: unknown): DshRecallCovering | null {
  if (!isRecord(value)) return null;
  const covering = value['covering'];
  if (!isRecord(covering)) return null;
  const kind = covering['kind'];
  const recordId = covering['recordId'];
  if (kind !== 'tier-2 fold' && kind !== 'tier-3 summary') return null;
  if (typeof recordId !== 'string' || recordId.length === 0) return null;
  return { kind, recordId };
}

/**
 * The recall answer's content blocks: the restored body first, then — only when
 * the answer names a covering record — the coverage notice (ISSUE-1315). An
 * uncovered recall is the one block it always was, byte-identical.
 */
export function recallAnswerBlocks(value: unknown): readonly {
  readonly type: 'text'; readonly text: string }[] {
  const body = { type: 'text' as const, text: recallBodyText(value) };
  const covering = recallCoveringOfValue(value);
  return covering === null ? [body]
    : [body, { type: 'text', text: recallCoverageText(covering) }];
}

/**
 * One live mount in this process and how many applies hold it (ISSUE-424,
 * ISSUE-577; ADR-0075).
 */
interface ActivePluginMount {
  readonly mount: RacoonsMount;
  /**
   * The config the mount was constructed with. A joined apply wires its own
   * ctx's hooks, but its append flushing must follow the plan the mount was
   * built with, never the options it passed and could not change.
   */
  readonly config: ResolvedRacoonsConfig;
  /** Live applies on this mount; it closes when the last one releases. */
  shares: number;
  /**
   * The `/cremate` registration this mount owns (ISSUE-603). One per mount,
   * never one per apply: the command's lifetime is the mount's long-lived
   * scope, and a joined apply or a rebuilt surface refreshes that same entry
   * instead of seeding a second one.
   */
  command?: CommandSurfaceState;
}

/**
 * One mount's live `/cremate` registration (ISSUE-603). The host lists
 * commands per agent through `list(agent)` and refreshes that view when it
 * emits `commands/change`; the entry is made when the mount is created and
 * disposed only when the last holder closes the mount.
 */
interface CommandSurfaceState {
  /** The commands this surface registers: `/cremate`, then `/cremate-t2` (ADR-0122). */
  readonly commands: readonly DshCommand[];
  /** The live registrations' disposers; replaced, never kept past death. */
  unregister?: (() => void)[] | undefined;
}

/** Drop a surface's registration; a dead scope's disposer must not throw. */
function disposeCommandSurface(surface: CommandSurfaceState | undefined): void {
  if (surface === undefined) return;
  const dispose = surface.unregister;
  surface.unregister = undefined;
  if (dispose === undefined) return;
  for (const entry of dispose) {
    try { entry(); } catch { /* the entry died with its scope */ }
  }
}

/** Register a command set as one unit; roll back every success if a later add fails. */
function registerCommandSurface(surface: CommandSurfaceState,
  register: (command: DshCommand) => () => void): void {
  const unregister: (() => void)[] = [];
  try {
    for (const command of surface.commands) unregister.push(register(command));
  } catch (error) {
    disposeCommandSurface({ commands: surface.commands, unregister });
    throw error;
  }
  surface.unregister = unregister;
}

/**
 * The process-level registry (ISSUE-424, ISSUE-577; ADR-0075 decision 3): one
 * live mount per durable root, joined by every later apply. A mount's ledger
 * paths depend on the resolved root and the session id only — never on the
 * journal, the knobs or the bar — so two mounts over one root would open two
 * ledgers and two mount-state writers for the same session. A second apply
 * therefore gets the live mount, never a second one, and the mount closes when
 * its last holder releases. `':memory:'` has no durable identity and is not
 * tracked, so tests may apply as many memory mounts as they need.
 */
const activePluginMounts = new Map<string, ActivePluginMount>();

/**
 * The identity "same durable root" means for the registry (ADR-0066 decisions 1
 * and 3, ISSUE-498): the resolved storage root, normalized to the one directory
 * it names. No configuration option that leaves the ledger path alone splits
 * the key; the profile does, because its config row and its sessions are its
 * own (ISSUE-1378). `null` for a memory apply, which is never registered.
 */
function pluginApplyKey(storage: { databasePath: string; root?: string },
  profile: string | null): string | null {
  if (storage.databasePath === ':memory:') return null;
  // A host-supplied durable plan with no root keys on its own template path;
  // `resolveStorage` derives that template from the root, so one root still
  // yields one key.
  const root = storage.root === undefined ? storage.databasePath : normalizeMountRoot(storage.root);
  // ISSUE-1378: the storage root is shared across profiles while the config row
  // is per profile (ADR-0114), so two profiles over one root must not join one
  // mount and answer from the first profile's row. A host that names no profile
  // keeps the root-only key.
  return profile === null ? root : `${root}\u0000profile:${profile}`;
}

/**
 * The profile this apply runs in, when the host names one (ISSUE-1378). dsh
 * provides `profileContext` on every profile-launched tree: `dir` is that
 * profile's own directory, so two profiles sharing a storage root stay two
 * mounts even inside one process. Absent on a stub host, which keeps one mount
 * per root.
 */
function pluginProfileKey(ctx: DshMountContext): string | null {
  try {
    const info = ctx.get?.('profileContext');
    if (!isRecord(info)) return null;
    for (const field of ['dir', 'name'] as const) {
      const value = info[field];
      if (typeof value === 'string' && value !== '') return value;
    }
  } catch { /* a host without the seam keys on the root alone */ }
  return null;
}

/**
 * The stored rebuild's commit (ISSUE-687; ADR-0085).
 * The helpers below adapt the live host session into the commit's input; the
 * listener that uses them is registered in `apply` right after the pre-step
 * listener. The commit plans, builds, pre-checks and writes the block; this
 * layer only reads the log, prices the shadowed span, journals the outcome and
 * guards the retry.
 */

/** One pass over the log's read for the commit input. */
interface RebuildLogRead {
  readonly nodes: readonly RebuildNode[];
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly headerEvents: ReadonlyMap<number, RebuildHeaderEvent>;
  /** Call ids a `tool/ptc-dispatch*` event names: no copy rule covers them. */
  readonly programmaticCallIds: ReadonlySet<string>;
  /** Surface seqs an `image/offload` event names: a copy would carry the image. */
  readonly imageOffloadSeqs: ReadonlySet<number>;
  /** `compaction/start` rows with no matching `compaction/end` in the log. */
  readonly compactionsOpen: number;
}

/**
 * Read the log once the commit's planner reads it: every node the planner may
 * see in seq order, the origins the copies read, and the refusal inputs the
 * copy rules name. A node whose digest must match
 * a verdict is digested the same bytes the transcript fold judges — the
 * reasoning text the fold resends (`resendableReasoningOf`), and a `tool/call`
 * row's arguments payload (`argumentPayloadOf`) — so a verdict the pass took
 * resolves against this list.
 */
function rebuildLogOf(session: DshMountSession): RebuildLogRead {
  const surface = new Set(session.surface?.nodes ?? []);
  const length = typeof session.seq === 'number' ? session.seq : 0;
  const calls = new Map<string, { readonly seq: number; readonly name: string; readonly arguments: string }>();
  const programmaticCallIds = new Set<string>();
  const imageOffloadSeqs = new Set<number>();
  const headerEvents = new Map<number, RebuildHeaderEvent>();
  let compactionsOpen = 0;
  for (let seq = 0; seq < length; seq += 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === 'tool/call' && typeof data['callId'] === 'string') {
      const args = argumentPayloadOf(data['arguments']);
      calls.set(data['callId'], { seq, name: typeof data['name'] === 'string' ? data['name'] : '',
        ...(args === null ? { arguments: '' } : { arguments: args }) });
      continue;
    }
    if (event.type === 'tool/ptc-dispatch' || event.type === 'tool/ptc-dispatch-start') {
      if (typeof data['subCallId'] === 'string') programmaticCallIds.add(data['subCallId']);
      continue;
    }
    if (event.type === 'image/offload' && Array.isArray(data['targets'])) {
      for (const target of data['targets']) {
        if (isRecord(target) && typeof target['seq'] === 'number') imageOffloadSeqs.add(target['seq']);
      }
      continue;
    }
    if (event.type === 'request/header') { headerEvents.set(seq, { data: event.data }); continue; }
    if (event.type === 'compaction/start') { compactionsOpen += 1; continue; }
    if (event.type === 'compaction/end') { compactionsOpen = Math.max(0, compactionsOpen - 1); continue; }
  }
  const nodes: RebuildNode[] = [];
  const origins = new Map<number, RebuildOrigin>();
  for (let seq = 0; seq < length; seq += 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const data = isRecord(event.data) ? event.data : {};
    const visible = surface.has(seq);
    if (event.type === 'tool/call') {
      // Log-only, never on the surface — but the planner reads it: a copied
      // result needs its call's facts.
      if (typeof data['callId'] === 'string') {
        nodes.push({ type: 'tool/call', seq, callId: data['callId'],
          name: typeof data['name'] === 'string' ? data['name'] : '' });
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      const message = isRecord(data['message']) ? data['message'] : null;
      if (message === null) continue;
      const content = Array.isArray(message['content']) ? message['content'] : [];
      const toolCallIds = content.filter((block) => isRecord(block)
        && block['type'] === 'tool-call' && typeof block['id'] === 'string')
        .map((block) => block['id'] as string);
      // The two kinds' digests, over the bytes the fold judges: the resendable
      // reasoning text, and each declared call's `tool/call` payload. A call
      // with no readable payload is skipped by name, as the fold skips it.
      const unitDigests: string[] = [];
      const reasoning = resendableReasoningOf(message);
      if (reasoning !== null) unitDigests.push(sha256Sync(new TextEncoder().encode(reasoning.text)));
      for (const callId of toolCallIds) {
        const payload = calls.get(callId)?.arguments ?? null;
        if (payload !== null) unitDigests.push(sha256Sync(new TextEncoder().encode(payload)));
      }
      nodes.push({ type: 'assistant/message', seq, visible, contentBlocks: content.length,
        reasoningBlocks: reasoning?.blockOrdinals.length ?? 0, toolCallIds, unitDigests });
      origins.set(seq, { seq, type: 'assistant/message', message: message as RebuildMessage });
      continue;
    }
    if (event.type === 'tool/result') {
      const message = isRecord(data['message']) ? data['message'] : null;
      const callId = message !== null && typeof message['toolCallId'] === 'string'
        ? message['toolCallId'] : null;
      if (message === null || callId === null) continue;
      const content = Array.isArray(message['content']) ? message['content'] : [];
      nodes.push({ type: 'tool/result', seq, visible, callId, contentBlocks: content.length });
      origins.set(seq, {
        seq, type: 'tool/result', message: message as never,
        ...(data['error'] === undefined ? {} : { error: data['error'] }),
        ...(data['meta'] === undefined ? {} : { meta: data['meta'] }),
      });
      continue;
    }
    if (event.type === 'user/message' || event.type === 'system/message'
      || event.type === 'developer/message') {
      // A user row's data is the message itself; the other two wrap one.
      const message = event.type === 'user/message' ? data
        : isRecord(data['message']) ? data['message'] : null;
      if (message === null) continue;
      const content = Array.isArray(message['content']) ? message['content'] : [];
      // A replacement checkpoint card carries its source kind and text digest,
      // so a `checkpoint-card` verdict resolves to this exact surface node
      // (never an ordinary user message, append-origin, or CREMATOR's own
      // receipt/fold/summary). The same predicate harvest uses decides.
      const cardSourceKind = visible && event.type === 'user/message'
        ? checkpointCardSourceOf(message, event.surfaceOp) : null;
      const checkpoint = cardSourceKind === null
        ? null
        : { sourceKind: cardSourceKind,
            digest: sha256Sync(new TextEncoder().encode(textOf(content))) };
      nodes.push({ type: event.type, seq, visible, contentBlocks: content.length,
        ...(checkpoint === null ? {} : { checkpoint }) });
      if (event.type === 'user/message') {
        origins.set(seq, { seq, type: 'user/message', message: message as RebuildMessage });
        continue;
      }
      if (event.type === 'developer/message') {
        origins.set(seq, {
          seq, type: 'developer/message', message: message as RebuildMessage,
          ...(typeof data['headerSeq'] === 'number' ? { headerSeq: data['headerSeq'] } : {}),
        });
        continue;
      }
      origins.set(seq, { seq, type: 'system/message', message: message as RebuildMessage });
    }
  }
  return {
    nodes, origins, headerEvents, programmaticCallIds, imageOffloadSeqs, compactionsOpen,
  };
}

// The host compaction point's formula lives in `host-point.ts` (ADR-0104); the
// probe, the boundary target and the policy route share that one copy.

/** The host's routed policy: the exact provider/model override over its defaults. */
function hostCompactionPolicyOf(config: unknown, provider: string, model: string):
  { readonly ratio: number; readonly headroomTokens: number } | null {
  if (!isRecord(config)) return null;
  const baseRatio = config['thresholdRatio'];
  const baseHeadroom = config['headroomTokens'];
  if (typeof baseRatio !== 'number' || typeof baseHeadroom !== 'number') return null;
  let ratio = baseRatio;
  let headroomTokens = baseHeadroom;
  const policies = config['modelPolicies'];
  if (Array.isArray(policies)) {
    for (const policy of policies) {
      if (!isRecord(policy) || policy['provider'] !== provider || policy['model'] !== model) {
        continue;
      }
      if (typeof policy['thresholdRatio'] === 'number') ratio = policy['thresholdRatio'];
      if (typeof policy['headroomTokens'] === 'number') {
        headroomTokens = policy['headroomTokens'];
      }
      break;
    }
  }
  return { ratio, headroomTokens };
}

/**
 * ADR-0099 R-B: the seq of the host's unmatched `compaction/start` marker, or
 * null when no host compaction is in flight. The host appends that marker
 * synchronously as its lock and appends `compaction/end` on success; a failed
 * close deliberately leaves the start behind, and only a later
 * `session/end-seed` proves it belongs to an earlier lifecycle
 * (`docs/research/2026-11-24-dsh-native-compaction-seams.md` §3). The scan is
 * the mount's own, over the host's public reads (`session.seq`, `eventAt`): it
 * stops at the first of the three markers, so an end or a newer seed in front
 * of an old start means no lock.
 */
function hostCompactionLockOf(session: DshMountSession): number | null {
  const length = session.seq;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) return null;
  for (let seq = length - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    if (event.type === 'compaction/start') return seq;
    if (event.type === 'compaction/end' || event.type === 'session/end-seed') return null;
  }
  return null;
}

/**
 * ADR-0099: the host-compaction prediction the prepended pre-step runs. It
 * prefers the host's own seams — `tokenMeter.measure` over the live session,
 * the `compaction` service's resolved config, and the mount's one store for
 * the routed window and default completion, which the mount's own ask fills
 * from `llm.resolveModelInfo` — so the prediction is the host's own decision.
 *
 * ADR-0139 (owner ruling 2026-12-10): the probe asks the host for nothing and
 * waits for nothing. It reads the store through the two readers the mount
 * gives it. An unknown pair sends the ask once through the first reader, and
 * that step stands aside with no host point priced.
 *
 * When any of those cannot be reached it falls back to the mount's own reading
 * and window under the host's documented defaults, names the reason, and lets
 * the caller journal it; with no reading or no window it reports `found: false`
 * and the host compacts on its own.
 *
 * Verification only read the installed `dsh-compaction-basic` for these facts;
 * no host module is imported.
 */
export function createHostCompactionProbe(ctx: DshMountContext, llm: DshLlmService | undefined,
  storedWindowOf?: (provider: string, model: string) => number | null,
  storedDefaultMaxTokensOf?: (provider: string, model: string) => number | null):
  (session: DshMountSession, fallback: HostCompactionFallback,
    signal?: AbortSignal) => Promise<HostCompactionPoint> {
  return async (session, fallback, signal) => {
    let reason: string | null = null;
    try {
      const meter = ctx.get?.('tokenMeter');
      const compactor = ctx.get?.('compaction');
      const header = session.requestHeader?.();
      if (meter === undefined || !isRecord(meter) || typeof meter['measure'] !== 'function') {
        reason = 'no-host-meter';
      } else if (compactor === undefined || !isRecord(compactor)
        || !isRecord(compactor['config'])) {
        reason = 'no-host-compaction-config';
      } else if (header === undefined) {
        reason = 'no-request-header';
      } else {
        const config = isRecord(header.config) ? header.config : {};
        const route = providerModelOfHeader(config, header);
        if (route === null) {
          reason = 'no-host-route';
        } else if (storedWindowOf === undefined && llm?.resolveModelInfo === undefined) {
          reason = 'no-host-model-info';
        } else {
          const { provider, model } = route;
          // ADR-0139: the probe never asks the host and never waits. It reads the
          // one store the mount's ask writes; an unknown pair sends the ask once
          // through that reader, and this step stands aside with no host point
          // priced.
          const windowTokens = storedWindowOf === undefined ? null : storedWindowOf(provider, model);
          if (windowTokens === null) {
            return { found: false, reason: 'host-window-unknown' };
          }
          const policy = hostCompactionPolicyOf(compactor['config'], provider, model);
          if (policy === null) {
            reason = 'no-host-threshold-config';
          } else {
            const maxTokens = config['maxTokens'];
            // ADR-0139: the default completion comes from the same stored answer.
            // Until it lands the probe reads 0, as a host names no default.
            const storedDefault = storedDefaultMaxTokensOf === undefined
              ? null : storedDefaultMaxTokensOf(provider, model);
            const reserved = typeof maxTokens === 'number' ? maxTokens : storedDefault ?? 0;
            const threshold = hostPointOf({ windowTokens,
              reservedCompletionTokens: reserved, ratio: policy.ratio,
              headroomTokens: policy.headroomTokens });
            if (threshold === null) {
              reason = 'host-threshold-unreachable';
            } else {
              const measurement = (meter['measure'] as (live: unknown, requestHeader?: unknown) => unknown)
                (session, header);
              const reading = isRecord(measurement) && typeof measurement['totalTokens'] === 'number'
                ? measurement['totalTokens'] : null;
              if (reading === null || !Number.isFinite(reading)) {
                reason = 'no-host-reading';
              } else {
                return { found: true, reading, thresholdTokens: threshold,
                  windowTokens, source: 'host' };
              }
            }
          }
        }
      }
    } catch (error) {
      reason = `host-probe-threw: ${messageOf(error)}`;
    }

    const { reading, windowTokens } = fallback;
    if (reading === null || !Number.isFinite(reading) || reading <= 0) {
      return { found: false, reason: `${reason ?? 'host-unreachable'}+no-reading` };
    }
    if (windowTokens === null) {
      return { found: false, reason: `${reason ?? 'host-unreachable'}+no-window` };
    }
    const threshold = hostPointOf({ windowTokens, reservedCompletionTokens: 0 });
    if (threshold === null) {
      return { found: false, reason: `${reason ?? 'host-unreachable'}+host-threshold-unreachable` };
    }
    return { found: true, reading, thresholdTokens: threshold, windowTokens,
      source: 'fallback', reason: reason ?? 'host-unreachable' };
  };
}

/**
 * The provider/model a session's request header names, or null when it names
 * neither. Both the compaction probe and the policy route's existing-session
 * window read the same two slots: the header's `config` object first, then the
 * header's own top-level fields.
 */
function providerModelOfHeader(config: Readonly<Record<string, unknown>>,
  header: { readonly provider?: string; readonly model?: string }):
{ readonly provider: string; readonly model: string } | null {
  const provider = typeof config['provider'] === 'string' ? config['provider']
    : typeof header.provider === 'string' ? header.provider : null;
  const model = typeof config['model'] === 'string' ? config['model']
    : typeof header.model === 'string' ? header.model : null;
  return provider === null || model === null || provider === '' || model === ''
    ? null : { provider, model };
}

/**
 * ISSUE-1196: resolve the window of an existing host session for the policy
 * GET, lazily and without opening its ledger. The provider/model come from the
 * session's in-memory request header. The window is read from the mount's one
 * store, the same map the boundary reads, through the mount's own reader.
 *
 * ADR-0139: the resolver asks the host for nothing (`llm` is kept for the
 * caller's shape and is never read) and waits for nothing. An unknown pair
 * sends the ask once through the store's reader and answers null now; a later
 * GET reads the stored answer. Null is also returned for an absent session, an
 * absent header, a half route, or an answer with no window: the route reports
 * a percent-only view rather than inventing a window (ISSUE-1196).
 */
export function createExistingSessionWindowResolver(ctx: DshMountContext,
  llm: DshLlmService | undefined,
  modelWindows: Map<string, number> = new Map<string, number>(),
  storedWindowOf?: (provider: string, model: string) => number | null):
  (sessionId: string) => Promise<number | null> {
  return async sessionId => {
    try {
      const session = ctx.sessions?.list?.().find(candidate => candidate.id === sessionId);
      if (session === undefined) return null;
      const header = session.requestHeader?.();
      if (header === undefined) return null;
      const route = providerModelOfHeader(isRecord(header.config) ? header.config : {}, header);
      if (route === null) return null;
      const key = `${route.provider}\u0000${route.model}`;
      const cached = modelWindows.get(key);
      if (cached !== undefined) return cached;
      // ADR-0139: the resolver never asks the host and never waits. An unknown
      // pair goes through the mount's store reader, which sends the ask once and
      // answers unknown now.
      return storedWindowOf === undefined ? null : storedWindowOf(route.provider, route.model);
    } catch {
      return null;
    }
  };
}

/**
 * The host's own message estimate (`dsh-token-meter`'s `estimateMessage`), the
 * price row's source. The package exports no subpath
 * for it, so the resolve lands on the package's own `lib` folder and the file
 * is required by path. Any failure
 * prices nothing: the pressure trigger reads the meter's own projection either
 * way, and only the web bar leans on this number.
 */
function loadHostRebuildMeter(base: string): ((message: unknown) => number) | null {
  try {
    const require = createRequire(base);
    const main = require.resolve('@deepseek-ai/dsh-token-meter');
    const estimate = require(join(dirname(dirname(main)), 'lib', 'types', 'estimate.js')) as {
      estimateMessage?: (message: unknown) => number;
    };
    return typeof estimate.estimateMessage === 'function' ? estimate.estimateMessage : null;
  } catch {
    return null;
  }
}

/** The meter's price over the shadowed nodes, through the host's own projection. */
function rebuildPriceOf(session: DshMountSession, shadowedSeqs: readonly number[],
  estimateMessage: ((message: unknown) => number) | null): number {
  if (estimateMessage === null || typeof session.deriveEventMessage !== 'function') return 0;
  let total = 0;
  for (const seq of shadowedSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    const message = session.deriveEventMessage(event);
    if (message === null || message === undefined) continue;
    total += estimateMessage(message);
  }
  return total;
}

/**
 * The host meter's price, strict about what it cannot read (ISSUE-1425).
 * `rebuildPriceOf` answers 0 for a missing projection because the commit's
 * price row is best-effort; a revert or content-fix price row that claimed 0
 * would leave the context bar at its old number, so this throws by name and
 * the caller refuses the append instead.
 */
function strictHostPriceOf(session: DshMountSession, shadowedSeqs: readonly number[],
  estimateMessage: (message: unknown) => number): number {
  if (typeof session.deriveEventMessage !== 'function') {
    throw new Error('the host has no message projection');
  }
  const derive = session.deriveEventMessage;
  let total = 0;
  for (const seq of shadowedSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) {
      throw new Error(`the host has no event at seq ${String(seq)}`);
    }
    const message = derive.call(session, event);
    total += message === null || message === undefined ? 0 : estimateMessage(message);
  }
  return total;
}

/** The session facade the block writes through: the live surface and one append. */
function rebuildHostSessionOf(session: DshMountSession): RebuildHostSession {
  return {
    surfaceNodes: () => [...(session.surface?.nodes ?? [])],
    append: (type: Parameters<DshMountSession['append']>[0], data: unknown,
      intent?: RebuildAppendIntent) =>
      session.append(type, data, intent === undefined ? undefined : intent as Record<string, unknown>),
  };
}

/**
 * The commit's whole input, read from the live session at one firing. The
 * input does not plan: the commit plans once, after its route check, and the
 * predicted copy seqs are read from that plan (ISSUE-854). The price is asked
 * for over the commit's own plan span (ISSUE-844), which the route may
 * narrow. The readers come resolved or not at all: absent, the commit refuses
 * `precheck-unavailable` and nothing is written.
 */
function rebuildCommitInput(session: DshMountSession, facts: {
  readonly turn: number;
  readonly step: number;
  readonly signal?: AbortSignal;
  readonly handoff: RebuildHandoff;
  readonly readers?: HostRebuildReaders;
  readonly estimateMessage: ((message: unknown) => number) | null;
  /** The copies already on the surface resolve verdicts to their origins (ISSUE-691). */
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  /** The session's ledger rows (ISSUE-743): the begin row, the archive rows and `applied`. */
  readonly ledger?: RebuildLedgerHooks;
}, log: RebuildLogRead, flush: () => Promise<void>): RebuildCommitInput {
  // The surface's own order (ISSUE-747): the plan follows it, and the tail
  // check compares the live list against it.
  const surfaceSeqs = [...(session.surface?.nodes ?? [])];
  const input: RebuildCommitInput = {
    nodes: log.nodes,
    programmaticCallIds: log.programmaticCallIds,
    imageOffloadSeqs: log.imageOffloadSeqs,
    nativeCompactionOpen: log.compactionsOpen > 0,
    ...(facts.copyOriginBySeq === undefined ? {} : { copyOriginBySeq: facts.copyOriginBySeq }),
    verdicts: facts.handoff.verdicts,
    sessionId: session.id,
    entryLength: typeof session.seq === 'number' ? session.seq : 0,
    turn: facts.turn,
    step: facts.step,
    shadowedTokenCount: shadowedSeqs => rebuildPriceOf(session, shadowedSeqs, facts.estimateMessage),
    origins: log.origins,
    removedUnits: facts.handoff.removedUnits,
    newMessageId: randomUUID,
    surfaceSeqs,
    headerEvents: log.headerEvents,
    // The stored log itself (ISSUE-747): the pre-check rehearses on it, as
    // the reload reads it. Absent on a session this mount cannot read by seq.
    ...(session.eventAt === undefined ? {} : {
      stored: {
        eventAt: (seq: number) => session.eventAt?.(seq),
        length: typeof session.seq === 'number' ? session.seq : 0,
        sessionId: session.id,
        inheritedEventCount: session.inheritedEventCount ?? 0,
      },
    }),
    ...(facts.readers === undefined ? {} : { readers: facts.readers }),
    session: rebuildHostSessionOf(session),
    flush,
    ...(facts.ledger === undefined ? {} : { ledger: facts.ledger }),
    ...(facts.signal === undefined ? {} : { signal: facts.signal }),
  };
  return input;
}

/**
 * The outcome mapped onto the journal lines. One
 * `rebuild-withheld` line per verdict the block leaves out; `rebuild-applied`
 * names the fork point (`lastSeqBeforeBlock`, one below the log length at
 * entry — the fork boundary is inclusive), the block's last seq, how many units
 * it removed and the recall id of each (ISSUE-866: the ledger holds every one,
 * and the bench's ledger gates read them here); a refusal
 * names its reason, `stage: 'begin'` or `'finish'` when the begin row stays
 * open for the repair, and, when it is final, one `rebuild-withheld` line
 * more per verdict still handed to the planner, under the refusal's code
 * (ADR-0085 decision 8); an abort names itself on `rebuild-skipped`; a
 * `no-plan` outcome names itself on `rebuild-no-plan`, carrying how many
 * withheld lines the firing wrote and the unit kinds that left no plan
 * (ISSUE-1282). Returns the applied step's fork point, for the
 * `agent/request-error` line.
 */
function journalRebuildOutcome(sessionId: string, turn: number, step: number,
  entrySeq: number, result: RebuildCommitResult, journal: MountJournal):
  { readonly lastSeqBeforeBlock: number } | null {
  for (const verdict of result.withheld) {
    journal('rebuild-withheld', { sessionId, turn, step, unitId: verdict.unitId,
      unitKind: verdict.kind, action: verdict.action, reason: verdict.reason });
  }
  const outcome = result.outcome;
  const lastSeqBeforeBlock = Math.max(0, entrySeq - 1);
  if (outcome.kind === 'applied') {
    journal('rebuild-applied', { sessionId, turn, step, lastSeqBeforeBlock,
      lastSeq: outcome.landed.at(-1)?.seq ?? lastSeqBeforeBlock,
      removed: outcome.block.archives.length,
      recallIds: outcome.block.archives.map((archive) => archive.recall.id) });
    return { lastSeqBeforeBlock };
  }
  if (outcome.kind === 'refused') {
    journal('rebuild-refused', { sessionId, turn, step, reason: outcome.reason,
      ...(outcome.stage === undefined ? {} : { stage: outcome.stage }) });
    // A final refusal spends the batch: every verdict still handed to the
    // planner and not named above gets one withheld line under the refusal's
    // own code, and its id stays on the withheld list (ADR-0085 decision 8;
    // ISSUE-843). The list is empty on every other refusal.
    for (const verdict of outcome.withheld) {
      journal('rebuild-withheld', { sessionId, turn, step, unitId: verdict.unitId,
        unitKind: verdict.unitKind, action: verdict.action, reason: outcome.reason });
    }
  }
  if (outcome.kind === 'no-plan') {
    // Nothing was planned, so the withheld lines above are the block's whole
    // work: the row names how many of them this firing wrote and which unit
    // kinds left no plan, so a reader tells this round from a refusal and from
    // a firing that wrote nothing (ISSUE-1282).
    journal('rebuild-no-plan', { sessionId, turn, step,
      withheld: result.withheld.length,
      kinds: [...new Set(result.withheld.map((verdict) => verdict.kind))] });
  }
  if (outcome.kind === 'aborted') {
    journal('rebuild-skipped', { sessionId, turn, step, reason: 'aborted' });
  }
  return null;
}

/**
 * Record the copies a landed block wrote (ISSUE-691): each copy's landed seq
 * maps to the seq of the node it copied, so the pass reads the copy as that
 * node — its node id and its step. The first two rows are the price event and
 * the replacement; the rest are the plan's copies in append order.
 */
function notePlannedCopies(entry: RacoonsSessionEntry, landed: readonly RebuildLandedRow[],
  copies: readonly PlannedCopy[]): void {
  for (const row of landed) {
    const copy = row.index >= COPY_ROW_OFFSET ? copies[row.index - COPY_ROW_OFFSET] : undefined;
    if (copy === undefined) continue;
    entry.copyOriginBySeq.set(row.seq, copy.kind === 'tool-call' ? copy.callSeq : copy.seq);
  }
}

/**
 * Take back the copy entries a block never landed on (ISSUE-822). They are
 * set just before the commit's first append, from the plan it runs (ISSUE-854),
 * at the seqs the rows are predicted to land at.
 * A block that stops short — refused, aborted, no plan, or a throw — writes
 * none or only some of them, and the host's next rows land at the rest. A
 * stale entry then reads a new message as a copy of an old node: a wrong node
 * id and step, a typed ask dropped as if it were a copy, and a later pass the
 * guard refuses as `adjacency-changed`. Only a row the commit itself appended
 * keeps its entry; a cut block's landed copies still need theirs until the
 * repair records them.
 */
function forgetUnlandedCopies(entry: RacoonsSessionEntry, predicted: readonly number[],
  appended: ReadonlySet<number>): void {
  for (const seq of predicted) {
    if (!appended.has(seq)) entry.copyOriginBySeq.delete(seq);
  }
}

/**
 * The commit's input with each append the commit makes noted by landed seq
 * (ISSUE-822). What the block wrote is the one fact that tells a landed copy
 * from a predicted seq the host's next row takes, and a throw carries no
 * outcome to read it from.
 */
function notingAppends(input: RebuildCommitInput, appended: Set<number>): RebuildCommitInput {
  const host = input.session;
  return { ...input, session: {
    surfaceNodes: host.surfaceNodes,
    append: (type, data, intent) => {
      const landed = host.append(type, data, intent);
      appended.add(landed.seq);
      return landed;
    },
  } };
}

/**
 * The same record for a repaired block: the begin row's planned rows carry the
 * origins. A content fix stands for the result copy the host closed (ISSUE-826).
 */
function noteRepairedCopies(entry: RacoonsSessionEntry, landed: readonly RebuildLandedRow[],
  rows: readonly RebuildPlannedRowRecord[]): void {
  for (const row of landed) {
    const origin = rows[row.index]?.originSeq;
    if (row.index >= COPY_ROW_OFFSET && origin !== undefined && origin !== null) {
      entry.copyOriginBySeq.set(row.seq, origin);
    }
  }
}

/**
 * The copies a prior process's blocks landed, read back when the entry opens
 * (ISSUE-743): each finish row's landed seq mapped to the seq of the node it
 * copied, so a restart reads an old copy as its origin instead of a new unit
 * with the committing step's ordinals (ISSUE-691). Takes the rebuild rows the
 * open already read: the same rows feed the engine-row backfill at open
 * (ISSUE-817).
 */
function rebuildOriginMapOf(rows: readonly RebuildRowRead[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const row of rows) {
    if (row.finish === null) continue;
    for (const landed of row.finish.landed) {
      if (landed.originSeq !== null) map.set(landed.seq, landed.originSeq);
    }
  }
  return map;
}

/**
 * A verdict whose removal is stored leaves the withheld list: released in
 * memory, and written back with the same round write
 * the pass uses, so a restart does not resurrect the id. A session with no
 * durable target releases in memory only. A failed write only journals.
 */
function releaseAppliedVerdicts(entry: RacoonsSessionEntry, target: ResolvedRacoonsStorage | null,
  journal: MountJournal, sessionId: string, unitIds: readonly string[]): void {
  if (unitIds.length === 0) return;
  for (const unitId of unitIds) {
    entry.withheldUnitIds.delete(unitId);
    // ADR-0101: a dropped unit stops being kept, so the T2 fold reads its
    // receipt as the receipt path instead of carrying content back.
    entry.keptUnits.delete(unitId);
  }
  if (target !== null) {
    // ISSUE-1150: the release changed no latch fact, so it publishes none; the
    // file's latch — the pass that wrote it, this mount's or a peer's — stays.
    writePruneRound(target, entry.pruneRounds, journal, sessionId,
      undefined, [...entry.withheldUnitIds], [...entry.keptUnits.values()], unitIds);
  }
}

/**
 * ISSUE-940: one live mount's web routes. The first apply that reaches a web
 * server registers them; every apply that joins the mount shares them, and the
 * last holder's unload removes them. Per mount, never per apply: a joined
 * apply used to collide with the first holder's route, and the first holder's
 * unload then took the counter and the policy dock away from the holders that
 * remained.
 */
interface MountWebRoutes {
  /** Live applies whose web server reached these routes. */
  holders: number;
  /** The registered routes' disposers; set once, emptied by the last holder. */
  disposers: (() => void)[];
  /** Whether a holder already attempted the registration. */
  registered: boolean;
}

const mountWebRoutes = new WeakMap<RacoonsMount, MountWebRoutes>();

/**
 * Hold this apply's share of the mount's web routes. The first share attempts
 * the registration; the returned release disposes the routes only when the
 * last share goes. A share is taken even when a registration returned no
 * disposer, so the count stays the count of holders.
 */
function shareMountWebRoutes(mount: RacoonsMount,
  register: () => readonly (() => void)[]): () => void {
  let held = mountWebRoutes.get(mount);
  if (held === undefined) {
    held = { holders: 0, disposers: [], registered: false };
    mountWebRoutes.set(mount, held);
  }
  const shared = held;
  if (!shared.registered) {
    shared.registered = true;
    shared.disposers = [...register()];
  }
  shared.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    shared.holders -= 1;
    if (shared.holders > 0) return;
    mountWebRoutes.delete(mount);
    for (const dispose of shared.disposers.splice(0)) {
      try { dispose(); } catch { /* the route died with its scope */ }
    }
  };
}

/**
 * ISSUE-1455: one live apply's share of the mount's tool registration. The share
 * is taken even when another holder owns the registration; the returned release
 * is this scope's cleanup.
 */
interface MountToolHolder {
  /** The apply or service scope that holds this share. */
  readonly scope: DshMountContext;
  /** Whether this holder's scope has already released its share. */
  released: boolean;
}

/** The journal and registration writers the wiring supplies to a tool share. */
interface MountToolHooks {
  /** Attempt the one registration; returns its disposer. */
  readonly register: () => () => void;
  /** The first holder registered the inventory. */
  readonly registered: () => void;
  /** A later holder shares the live registration. */
  readonly shared: () => void;
  /** The owning holder unloaded and the registration passed to a remaining one. */
  readonly holderReleased: (remaining: number) => void;
  /** A registration attempt was refused; the mount stays fail-open. */
  readonly error: (error: unknown) => void;
}

/** The one live tool registration a mount holds, shared by every holder. */
interface MountTools {
  /** The registry the registration was made against. */
  readonly toolHost: DshToolHost;
  /** Every live holder of this mount's tools, in join order. */
  readonly holders: MountToolHolder[];
  /** The holder whose scope currently owns the live registration. */
  owner: MountToolHolder | null;
  /** The live registration's disposer; null when nothing is registered. */
  unregister: (() => void) | null;
  /** The hooks of the holder that made the live registration. */
  hooks: MountToolHooks | null;
}

const mountTools = new WeakMap<RacoonsMount, MountTools>();

/**
 * ISSUE-1455: hold this apply's share of the mount's tool registration. The first
 * share attempts the registration; every later share reuses it. When the owning
 * holder's scope unloads while another holder remains, the registration is handed
 * to that holder instead of being removed; only the last holder's release undoes
 * it. A mount therefore keeps one usable inventory for as long as one apply holds
 * it, including when the optional tools service arrives after startup.
 */
function shareMountTools(mount: RacoonsMount, toolHost: DshToolHost,
  scope: DshMountContext, hooks: MountToolHooks): () => void {
  let held = mountTools.get(mount);
  if (held === undefined) {
    held = { toolHost, holders: [], owner: null, unregister: null, hooks: null };
    mountTools.set(mount, held);
  }
  const shared = held;
  const holder: MountToolHolder = { scope, released: false };
  shared.holders.push(holder);
  if (shared.unregister !== null) {
    // A holder that joins after the registration shares it by name: the host's
    // registry already carries the inventory, and a second attempt would collide.
    shared.hooks?.shared();
  } else {
    try {
      shared.unregister = hooks.register();
      shared.owner = holder;
      shared.hooks = hooks;
      hooks.registered();
    } catch (error) {
      hooks.error(error);
    }
  }
  return () => {
    if (holder.released) return;
    holder.released = true;
    const at = shared.holders.indexOf(holder);
    if (at >= 0) shared.holders.splice(at, 1);
    const remaining = shared.holders.length;
    if (shared.unregister !== null && shared.owner === holder && remaining > 0) {
      // The owning scope unloaded; the registration stays live and passes to the
      // next holder. That holder's release becomes the one that removes it.
      shared.owner = shared.holders[0] ?? null;
      shared.hooks?.holderReleased(remaining);
    }
    if (remaining > 0) return;
    mountTools.delete(mount);
    if (shared.unregister === null) return;
    const unregister = shared.unregister;
    shared.unregister = null;
    shared.owner = null;
    try { unregister(); } catch { /* the registry died with its scope */ }
  };
}

/**
 * Create the shipped mount plugin. The returned object is the Cordis plugin
 * itself: `{ name, inject, apply }`.
 *
 * `apply(ctx, config)` merges the patch row's config over the factory defaults,
 * so a `--patch` row can tune thresholds without code.
 */
export function createRacoonsPlugin(options: RacoonsPluginOptions = {}): {
  readonly name: string;
  readonly inject: readonly string[];
  readonly Config: typeof racoonsConfigSchema;
  apply(ctx: DshMountContext, config?: RacoonsPluginConfig): Promise<void>;
} {
  const nowMs = options.nowMs ?? (() => Date.now());
  return {
    name: CREMATOR_PLUGIN_NAME,
    inject: CREMATOR_PLUGIN_INJECT,
    // ISSUE-1201 / ADR-0114: the row's schema, so the host can apply a change to
    // `sessionDefaults` in place and offer the config page's fields.
    Config: racoonsConfigSchema,
    async apply(ctx, rawConfig) {
      const warn = (message: string): void => {
        try { ctx.logger?.warn?.(`racoons: ${message}`); } catch { /* logging only */ }
      };
      // The row in force: the entry's own options first, the host's row over it.
      const hostConfig = { ...options.config, ...rawConfig };
      /**
       * ISSUE-629: a misspelled top-level key, and an `enforcement` stated twice
       * with two different values, are named once here rather than resolved
       * silently. Both are startup statements about the config, so they come
       * before the resolver can refuse a value: the operator sees the typo even
       * when a neighbouring value does not parse.
       */
      warnConfigSpellings(hostConfig, warn);
      /**
       * ISSUE-1201 / ADR-0114: the all-sessions defaults. The row's
       * `sessionDefaults` is declared volatile, so the value here is a live
       * reference: `.get()` answers what the row holds now, and a value the
       * popover or the config page saved a moment ago reaches the next boundary
       * and the next route answer without a remount. A field a hand edit left
       * out of range is named once and not used, never clamped into a setting
       * nobody chose; a value that is not a set of fields at all is named once
       * as well, so the operator learns why every field reads "not set".
       */
      const rawDefaults: unknown =
        (hostConfig as Readonly<Record<string, unknown>>)[SESSION_DEFAULTS_CONFIG_KEY];
      const readDefaults = createSessionDefaultsReader(rawDefaults, warn);
      /**
       * ISSUE-1201: one write path for the all-sessions defaults - the host's
       * config editor, on the row this plugin already runs as (ADR-0114
       * decision 4). The row's `Config` declares `sessionDefaults` volatile, so
       * the edit applies in place: the mount keeps running, and the next
       * boundary and the config page read the new object. A profile with no
       * editor, or a row that is not in the patch, cannot take the write; the
       * route names that refusal and the old object stays.
       */
      const saveSessionDefaults = async (values: StoredSessionDefaults): Promise<void> => {
        const entry = ctx.fiber?.entry;
        const editor = ctx.get?.('configEditor');
        const edit = isRecord(editor) ? editor['edit'] : undefined;
        if (entry === undefined || typeof edit !== 'function') {
          throw new Error('the host config editor is not available in this profile');
        }
        const stored: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(values)) {
          if (value !== undefined) stored[key] = value;
        }
        const write = edit as (target: unknown,
          patch: (current: unknown) => unknown) => Promise<unknown>;
        await write.call(editor, entry, (current: unknown) => ({
          ...(isRecord(current) ? current : {}),
          [SESSION_DEFAULTS_CONFIG_KEY]: stored,
        }));
      };
      /**
       * ISSUE-1381 owner ruling: before the defaults page reads the row, reset
       * only the fields that cannot be defaults and keep every valid one. The
       * write is the page's own save path, so the row that answers next agrees.
       */
      const repairDefaults = async (): Promise<readonly string[]> => {
        const repaired = repairSessionDefaults(rawDefaults);
        if (repaired.resets.length === 0) return [];
        try {
          await saveSessionDefaults(repaired.stored);
        } catch (error) {
          // A profile with no config editor cannot reset the row. The page then
          // keeps the old refused-field wording instead of failing the read.
          warn(`could not reset the session defaults: ${messageOf(error)}`);
          return [];
        }
        return repaired.resets.map(reset => reset.message);
      };
      /**
       * ISSUE-1375 / ADR-0140: the per-model record. Declared volatile beside
       * `sessionDefaults`, so a save applies in place; the reader names a
       * refused field once and keeps the rest answering.
       */
      const rawModelSettings: unknown =
        (hostConfig as Readonly<Record<string, unknown>>)[MODEL_SETTINGS_CONFIG_KEY];
      const readModelSettingsRecord = createModelSettingsReader(rawModelSettings, warn);
      /**
       * ISSUE-1375 / ADR-0140 decision 4: `subagent/start` names the child and
       * its parent; one map holds the pair until `subagent/end` clears it. A
       * host without those events leaves it empty, so the override has nothing
       * to inherit and the child resolves by its own model.
       */
      const subagentParents = new Map<string, string>();
      /**
       * ISSUE-1375 decision 8: the host's model catalog, read-only. One call to
       * `listProviders` and one per provider to `listModels`; a host without the
       * seam answers no list, and the popover then shows the empty-list sentence
       * so the record is edited in the file.
       */
      // The last list the mount asked for; a route read that is not an open
      // answers from it and never lists (ADR-0140 decision 8).
      let lastModelKeys: readonly string[] = Object.freeze([]);
      const listModelKeys = async (): Promise<readonly string[]> => {
        const host = llm;
        if (host?.listProviders === undefined || host.listModels === undefined) return [];
        const keys: string[] = [];
        for (const provider of host.listProviders()) {
          if (provider === null || typeof provider.id !== 'string' || provider.id === '') continue;
          let models: readonly DshLlmModelEntry[];
          try {
            models = await host.listModels.call(host, provider.id);
          } catch {
            continue;
          }
          for (const model of models) {
            if (model === null || model.id === '') continue;
            keys.push(`${provider.id}/${model.id}`);
          }
        }
        lastModelKeys = Object.freeze(keys);
        return lastModelKeys;
      };
      /**
       * ISSUE-1375 / ADR-0140: one write path for the per-model record, the
       * host's config editor on the row this plugin already runs as, exactly as
       * `saveSessionDefaults`. Volatile means the edit applies in place.
       */
      const saveModelSettings = async (values: ModelSettings): Promise<void> => {
        const entry = ctx.fiber?.entry;
        const editor = ctx.get?.('configEditor');
        const edit = isRecord(editor) ? editor['edit'] : undefined;
        if (entry === undefined || typeof edit !== 'function') {
          throw new Error('the host config editor is not available in this profile');
        }
        const write = edit as (target: unknown,
          patch: (current: unknown) => unknown) => Promise<unknown>;
        await write.call(editor, entry, (current: unknown) => ({
          ...(isRecord(current) ? current : {}),
          [MODEL_SETTINGS_CONFIG_KEY]: values,
        }));
      };
      // No capability argument (ADR-0078): a bar with no window source is named
      // at the mount, so nothing here decides whether the row is configurable.
      const config = resolvePluginConfig(hostConfig);
      const storage = resolveStorage(options.storage, config.crematorStorageRoot);
      // ISSUE-1428 / ADR-0144: a supplied sink stands; otherwise a durable mount
      // writes each record under the session it names (or the mount journal for
      // a record that names none). The old shared file is never opened.
      const journalSink = options.journal
        ?? (storage.root === undefined ? undefined : createSessionJournalSink(storage.root));
      /**
       * ISSUE-424 / ISSUE-577 / ADR-0075: one live mount per durable root. The
       * registry is read before any session opens a ledger, so a second apply
       * can never construct a second ledger for the same session; the second
       * apply JOINS the live mount instead of being refused (ADR-0075 decision
       * 2: never refuse or block). The host's fiber unload releases this
       * holder, and the last release closes the mount.
       * ISSUE-1378: a profile is part of the key, so two profiles over one
       * storage root never join: each answers from its own config row.
       */
      const registryKey = pluginApplyKey(storage, pluginProfileKey(ctx));
      const joined = registryKey === null ? undefined : activePluginMounts.get(registryKey);
      // A host-supplied ledger wins; otherwise the default plan is durable
      // (ADR-0013) and `':memory:'` only appears when a test asks for it.
      const ledgerSource = options.openLedger !== undefined ? 'host'
        : storage.databasePath === ':memory:' ? 'memory' : 'durable';
      // The host's model seam: the same `llm` service dsh-compaction-basic
      // drives. Absent, the bulk prune's ask journals its own off-line instead
      // of pretending it asked (ADR-0028).
      const llm = ctx.llm ?? undefined;
      // ISSUE-1375 / ADR-0140: the one read at the mount. It is not kept: the
      // popover's open asks again through the route, and a cache between the
      // two would answer a list the host no longer holds. A host whose seam
      // throws is named here once, at the start.
      if (llm?.listProviders !== undefined) {
        void listModelKeys().catch((error: unknown) => {
          warn('the model list could not be read at the mount: ' + String(error));
        });
      }
      const hostBase = options.rebuildHostBase ?? process.argv[1] ?? '';
      const cachedHostMeter = loadHostRebuildMeter(hostBase);
      // ADR-0099: the host's own compaction prediction for the hijack point.
      const hostCompaction = createHostCompactionProbe(ctx, llm,
        (provider, model) => mount.storedWindowOf(provider, model),
        (provider, model) => mount.storedCompletionDefaultOf(provider, model));
      // ADR-0099 R-C: the host's optional deterministic tool-result pruner. A
      // host without the service would not prune either, so the hijack then
      // proceeds on the depth reading alone.
      // ISSUE-1457: the service is read at the qualifying hijack, not once here:
      // a plugin activated after this mount can still publish it, and a host that
      // never does has no pruner to use.
      const hostToolResultPrunerOf = (): DshToolResultPruner | undefined => {
        const hostPruner = ctx.get?.('toolResultPruner');
        return isRecord(hostPruner) && typeof hostPruner['pruneSession'] === 'function'
          ? hostPruner as unknown as DshToolResultPruner : undefined;
      };
      const flushSession = ctx.sessions?.flush !== undefined
        ? async (session: DshMountSession): Promise<void> => {
          await ctx.sessions?.flush?.(session);
        }
        : undefined;
      /**
       * The wiring's own journal for a flush's set-aside row (ISSUE-523 item 2).
       * The mount keeps its journal private; this one reaches the same sink the
       * mount was given and swallows a sink failure exactly as the mount does.
       */
      const wiringJournal: MountJournal = (kind, fields): void => {
        const emit = journalSink;
        if (emit === undefined) return;
        // ISSUE-899: fields first, so the record's own kind and stamp always win.
        try { emit(Object.freeze({ ...fields, kind, atMs: nowMs() }) as RacoonsJournalRecord); }
        catch { /* a sink must never alter outcomes */ }
      };
      let mount: RacoonsMount;
      /**
       * The plan the wiring below flushes against: the live mount's own when
       * this apply joined, the resolved config when it created the mount. A
       * joined apply's options cannot change a mount that already exists; the
       * `mount-shared` line names that they were not adopted.
       */
      let wiringConfig: ResolvedRacoonsConfig;
      if (joined !== undefined) {
        joined.shares += 1;
        mount = joined.mount;
        wiringConfig = joined.config;
        // ISSUE-1395: the window is the one option whose change has a defined
        // effect on a running session, so a joined apply hands it to the mount
        // and the mount re-arms. Every other option still needs a restart; the
        // `mount-shared` line names that they were not adopted.
        const adopted = mount.adoptConfig(config);
        if (adopted.changed) {
          wiringConfig = { ...joined.config, contextWindowTokens: adopted.window };
        }
      } else {
        mount = createRacoonsMount({ config, storage, clock: { nowMs },
          readDefaults,
          readModelSettings: readModelSettingsRecord,
          subagentParentOf: (sessionId: string): string | null =>
            subagentParents.get(sessionId) ?? null,
          ...llm === undefined ? {} : { llm },
          ...options.judgeRoute === undefined ? {} : { judgeRoute: options.judgeRoute },
          ...options.rebuildHandoffs === undefined
            ? {} : { rebuildHandoffs: options.rebuildHandoffs },
          ...options.openLedger === undefined ? {} : { openLedger: options.openLedger },
          ...journalSink === undefined ? {} : { journal: journalSink },
          ...flushSession === undefined ? {} : { flush: flushSession },
          ...cachedHostMeter !== null ? { estimateMessage: cachedHostMeter }
            : options.estimateMessage === undefined ? {}
              : { estimateMessage: options.estimateMessage },
          hostCompaction,
          hostToolResultPrunerOf,
          warn });
        wiringConfig = config;
        if (registryKey !== null) {
          activePluginMounts.set(registryKey, { mount, config, shares: 1 });
        }
      }
      /**
       * ISSUE-615: `record-only` is the verdict batch's opt-out, not a global
       * one — the deterministic proof rules still remove on the at-rest pass.
       * Nothing said so at runtime, and the name reads as "nothing is applied",
       * so the mode is named once at startup (and on every session's
       * `capabilities` line). `wiringConfig` is the plan in force: an apply that
       * joined a live mount adopted that mount's own configuration.
       */
      if (wiringConfig.enforcement === 'record-only') {
        warn('enforcement is record-only: automatic context removal for the model\'s decisions '
          + 'is recorded but not applied, while deterministic proof removals '
          + '(stale reads and superseded reads) still apply at rest');
      }
      /**
       * Display-only seam for the composer dock counter: one same-origin GET
       * that sums this session's applied-removal bytes from the live ledger.
       * A profile with no webserver, or a client that loads before this mount,
       * simply gets no route and the dock renders "-"; neither is an error.
       */
      try {
        ctx.inject?.(['webServer'], scoped => {
          try {
            const webServer = scoped.get?.('webServer');
            if (webServer === undefined || webServer === null) return;
            // ISSUE-940: the routes belong to the live mount, not to the first
            // apply that happens to reach a webserver. The first holder
            // registers both; a joined apply shares them; only the last
            // holder's unload removes them.
            const release = shareMountWebRoutes(mount, () => {
              const disposers: (() => void)[] = [];
              const disposeCounter = registerCrematedRoute(webServer, mount, {
                warn,
                journal: fields => mount.emitJournal('route-registration-error', fields),
              });
              if (disposeCounter !== null) disposers.push(disposeCounter);
              // ISSUE-886: the same seam carries the per-session policy; the
              // composer dock's settings menu reads and writes through it.
              // ISSUE-958: a registrar that throws is named once, with the
              // error text, instead of silently leaving the dock dead.
              const disposePolicy = registerPolicyRoute(webServer, {
                sessions: mount.sessions,
                storageRoot: storage.root ?? null,
                // ISSUE-1421 (fault 3, the route-side residual of ISSUE-1395):
                // a joined apply changes the mount's config after this object is
                // built, so the route reads the window at the ask, not a copy.
                get configWindowTokens(): number | null { return mount.configWindowTokens; },
                tiered: wiringConfig.tieredCompaction !== null,
                config: {
                  pruneThresholdTokens: wiringConfig.pruneThresholdTokens,
                  tieredCompaction: wiringConfig.tieredCompaction,
                },
                // ISSUE-1196: an existing host session has no live entry until
                // its first request, so the GET asks this lazy resolver for the
                // window its request header names. ADR-0139: the resolver reads
                // the mount's one store through the mount's own reader, so a GET
                // asks the host at most once per pair and waits for nothing.
                // Nothing scans or opens a ledger until a GET names one session.
                resolveWindowTokens:
                  createExistingSessionWindowResolver(ctx, llm, mount.modelWindows,
                    (provider, model) => mount.storedWindowOf(provider, model)),
                readPolicy: sessionId => mount.readSessionPolicy(sessionId),
                readPolicyForWindow: (sessionId, windowTokens) =>
                  mount.readSessionPolicyForWindow(sessionId, windowTokens),
                settingsResets: (sessionId, consume) =>
                  mount.settingsResetsFor(sessionId, consume),
                savePolicy: (sessionId, policy) => mount.writeSessionPolicy(sessionId, policy),
                readDefaults: () => mount.readDefaults(),
                readModelSettings: () => mount.readModelSettings(),
                modelKeys: listModelKeys,
                readModelKeys: () => lastModelKeys,
                // ISSUE-1375 / ADR-0140 decision 6: the override reads the
                // parent's settings when `subagent/start` named one.
                parentSessionOf: (sessionId: string) => subagentParents.get(sessionId) ?? null,
                saveModelSettings,
                // ISSUE-1377 (survey fault 2): a bar saved here reaches the
                // live latch now, not at the next boundary.
                applyPolicyNow: sessionId => mount.applySessionPolicyNow(sessionId),
                saveDefaults: saveSessionDefaults,
                repairDefaults,
              }, {
                warn,
                journal: fields => mount.emitJournal('route-registration-error', fields),
              });
              if (disposePolicy !== null) disposers.push(disposePolicy);
              // ADR-0132: the popover's third road. A press whose chat has an
              // open turn cannot reach the command seam, so this route
              // resolves the live agent the session id names and runs the
              // same command line, which queues the marker turn in that chat.
              // ISSUE-940: like the two routes above it belongs to the live
              // mount, not to the first apply that reached a webserver.
              const disposeCremate = registerCremateRoute(webServer, {
                agentFor: sessionId => liveAgentOf(ctx, seenAgents, sessionId),
                execute: (agent, line, signal) =>
                  executeCommandLine(commands, agent, line, signal),
              }, {
                warn,
                journal: fields => mount.emitJournal('route-registration-error', fields),
              });
              if (disposeCremate !== null) disposers.push(disposeCremate);
              return disposers;
            });
            scoped.effect?.(() => release, 'racoons.web-routes');
          } catch { /* display only: never refuse the mount for a counter */ }
        });
      } catch { /* a host without inject keeps the mount */ }
      /**
       * ISSUE-578 / ADR-0075: record this mount under the root's `mounts/`
       * folder, so another process on the same folder can see it exists. The
       * create never collides and never refuses; an unwritable folder is
       * journaled and the mount continues without a record — no mount is
       * admitted on the strength of a record, and the shared ledger's own
       * write lock (`mount-state.ts`) is what keeps two mounts' facts apart.
       */
      let mountRecord: MountRecordFile | null = null;
      if (storage.root !== undefined) {
        mountRecord = joinMountRecords(storage.root);
        if (mountRecord === null) {
          mount.emitJournal('mount-record-error', { storageRoot: storage.root,
            reason: 'the mounts folder or its record could not be written; '
              + 'mounting without a record' });
        }
      }
      /** Live mount records this process can see on the root, this one included. */
      const liveMountRecords = storage.root === undefined
        ? 0 : readMountRecords(storage.root).length;
      /**
       * The `/cremate` surface this apply holds (ISSUE-603), assigned below
       * when the host has a command registry. It lives on the mount record, so
       * the last holder's release is what disposes it.
       */
      let ownedSurface: CommandSurfaceState | undefined;
      /**
       * ISSUE-577: a second apply of one root holds the same mount, so its
       * unload must not close the ledgers the other holder is still using —
       * only the last release closes anything. Registered before the wiring, so
       * an apply that throws partway still releases its holder when the host
       * unloads the fiber (ISSUE-424's cleanup rule). ISSUE-578: this holder's
       * own mount record goes with it, whatever the share count says.
       */
      ctx.effect?.(() => async () => {
        try {
          if (registryKey !== null) {
            const held = activePluginMounts.get(registryKey);
            if (held !== undefined && held.mount === mount) {
              held.shares -= 1;
              if (held.shares > 0) return;
              activePluginMounts.delete(registryKey);
            }
          }
          // The command's lifetime is the mount's; it goes before the mount it
          // calls into, and only when this holder is the one closing.
          disposeCommandSurface(ownedSurface);
          await mount.close();
        } finally {
          if (mountRecord !== null) releaseMountRecord(mountRecord);
        }
      }, 'racoons.close()');
      if (joined !== undefined) {
        // ISSUE-577 / ADR-0075: name the join and that this apply's options
        // were not adopted, so a differing knob reads as a join, never as a
        // mount that silently followed the second configuration.
        mount.emitJournal('mount-shared', {
          status: 'reused', scope: 'process',
          shares: joined.shares,
          // The line names the configured ROOT, never a derived path (the
          // `mounted` line's rule).
          ...storage.root === undefined
            ? { storage: storage.databasePath } : { storageRoot: storage.root },
          // ISSUE-578: the mount records this process can see, this one
          // included, and this mount's own record when it has one.
          mounts: liveMountRecords,
          ...mountRecord === null ? {} : { record: mountRecord.path },
        });
      } else {
        // Typed, not cast: `kind` must be a member of the closed journal
        // vocabulary, so the mount line can never drift from the union
        // (CRITIC-022 P3 #14).
        const mountedLine: RacoonsJournalRecord = Object.freeze({
          kind: 'mounted', atMs: nowMs(),
          episodeNoNewPathSteps: config.episodeNoNewPathSteps, barBytes: config.barBytes,
          enforcement: config.enforcement,
          // The mount line names the configured ROOT, never a derived path: the
          // literal `<sessionId>` is not a path any session uses (critic fix
          // P3#10). Each session's effective plan is journaled as `storage-plan`
          // where the refinement happens.
          ...storage.root === undefined
            ? { storage: storage.databasePath } : { storageRoot: storage.root },
          // ISSUE-578: the mount records this process can see, this one
          // included, and this mount's own record when it has one.
          mounts: liveMountRecords,
          ...mountRecord === null ? {} : { record: mountRecord.path },
          // ADR-0013 ruling 8: runtime evidence comes from inside the mount.
          ledgerSource, node: process.version,
          judgeTimeoutMs: config.judgeTimeoutMs,
          // ISSUE-022 chunks 5–6; ADR-0050 decision 2: both entry points are wired.
          // `command` is the `/cremate` message; `threshold` is the automatic trigger,
          // armed by an explicit `pruneThresholdTokens` bar or, on the deprecated
          // compatibility path, by the window's half. The two flags below name what
          // the apply leg will actually do with a pass, so an `unchanged` in a later
          // line is readable from this one (CRITIC-022 P2 #8, P2 #11).
          prune: config.contextWindowTokens === null && config.pruneThresholdTokens === null
            ? 'command' : 'command+threshold',
          window: config.contextWindowTokens,
          windowSource: config.contextWindowTokens === null ? 'unresolved' : 'config',
          pruneThreshold: config.pruneThresholdTokens,
          // What the threshold counts (ISSUE-092): the host's own billed prompt
          // from the last `usage` row (`input + cacheRead + cacheWrite`), one step
          // stale, because the local estimate omitted tool-call arguments and ran
          // at ~0.56 of the host meter on the 078 run. Before the first usage row
          // the local whole-request estimate is the fallback, and each
          // `prune-threshold` line says which reading it took.
          estimate: 'host-billed-prompt',
          nativeCompactionBackstop: config.nativeCompactionBackstop,
          ...(config.tieredCompaction === null ? {} : { tieredCompaction: config.tieredCompaction }),
        });
        // The mounted line rides the mount's swallowing wrapper (ISSUE-430): a
        // throwing sink is contained exactly as every other line is, so it cannot
        // reject the plugin apply.
        mount.emitJournal(mountedLine.kind, { ...mountedLine });
      }

      registerMountToolSurface({
        mount, ctx, configuredToolHost: options.tools, warn,
        resolveLiveEntry, recallCoveringOf, shareMountTools, registerPluginTools,
        resolveToolHost,
      });

      // The host command menu's `/cremate` (ADR-0068, ISSUE-535). A command
      // handler runs outside a turn, and the host's session format accepts a
      // `tool/result` surface replacement only inside one, so the handler owns
      // no pass: it registers a request for a CREMATOR marker message and opens
      // the marker turn through `agent.followup`. The turn's pre-step runs the
      // pass inside it, then rejects the marker step (no model request, no
      // `/cremate` text on the surface), and the handler returns the card the
      // pass settled. A host without a command registry mounts unchanged; the
      // typed-message path still works.
      const commands = ctx.commands;
      /**
       * ISSUE-603: the host keys a command to the plugin's long-lived context
       * and lists commands per agent (`commands.list(agent)`), so a permission
       * change that rebuilds an agent's command surface can drop the entry.
       * The registration therefore belongs to the MOUNT, not to one apply or
       * one session: it is made once when the mount is created, re-checked only
       * when the host announces `commands/change` (the same refresh native
       * commands rely on), and disposed when the last holder closes the mount.
       * A registry with no `list` is an older host, where the first
       * registration stands because the surface cannot be read back.
       */
      let ensureCremateCommand: ((agent?: unknown) => boolean) | undefined;
      /**
       * Re-register without the presence check (ISSUE-603). The client keeps a
       * per-session catalog snapshot and only re-pulls it on `commands/change`,
       * which the host emits on a layer mutation. A permission change emits
       * none of its triggers, so a stale snapshot must be forced to re-pull.
       */
      let forceCremateCommand: (() => void) | undefined;
      /**
       * Set only when the host has no usable `commands/change` subscription:
       * the pre-step is then the one remaining place to notice a dropped entry.
       */
      let refreshOnPreStep = false;
      /**
       * The agents this apply has seen (ISSUE-603). The host's
       * `commands/change` is emitted with no payload, so these are the agents
       * a refresh can re-list; a step names them as turns run.
       */
      const seenAgents = new Set<unknown>();
      if (commands !== undefined && typeof commands.register === 'function') {
        const surface: CommandSurfaceState = joined?.command ?? {
          commands: [CREMATE_COMMAND_NAME, CREMATE_T2_COMMAND_NAME].map(name =>
            createCremateCommand({
              ...(name === CREMATE_T2_COMMAND_NAME ? { tier: 't2' as const } : {}),
              begin: (sessionId, messageId, commandId) =>
                mount.beginCremate(sessionId, messageId, commandId),
              cancel: (sessionId, messageId, message) =>
                mount.cancelCremate(sessionId, messageId, message),
            })),
        };
        ownedSurface = surface;
        // One surface per mount: a joined apply refreshes this entry and never
        // seeds a second one.
        if (joined !== undefined) joined.command = surface;
        else if (registryKey !== null) {
          const created = activePluginMounts.get(registryKey);
          if (created !== undefined) created.command = surface;
        }
        /** Whether the host's list for this agent already carries `/cremate`. */
        const listedFor = (agent: unknown): boolean | undefined => {
          if (typeof commands.list !== 'function') return undefined;
          try {
            const listed = commands.list(agent);
            if (!Array.isArray(listed)) return undefined;
            // ADR-0122: the surface carries both manual commands, so a list that
            // misses either one is not the surface this apply wants.
            return surface.commands.every(command =>
              listed.some(entry => entry?.name === command.name));
          } catch {
            // A refused listing says nothing either way about the surface.
            return undefined;
          }
        };
        /**
         * A registration emits `commands/change` from inside itself, so a guard
         * is what stops the refresh from re-entering its own registration.
         */
        let refreshingCommands = false;
        /** Returns `true` only when this call disposed and registered again. */
        ensureCremateCommand = (agent?: unknown): boolean => {
          // No agent names no surface: at apply the entry is written once.
          const present = agent === undefined ? undefined : listedFor(agent);
          if (present === true) return false;
          // With no readable surface, a second register could double the entry,
          // so an unreadable host keeps its one registration.
          if (present === undefined && surface.unregister !== undefined) return false;
          if (refreshingCommands) return false;
          refreshingCommands = true;
          try {
            disposeCommandSurface(surface);
            try {
              registerCommandSurface(surface, command => commands.register(command));
            } catch (error) {
              // A refused registration is a missing menu entry, never a failed
              // mount; the typed message still reaches the same pass.
              warn(`command registration: ${error instanceof Error ? error.message : String(error)}`);
            }
            return true;
          } finally {
            refreshingCommands = false;
          }
        };
        ensureCremateCommand();
        /**
         * ISSUE-603: a permission change leaves the client's catalog snapshot
         * stale or empty, and the client re-pulls only on `commands/change`.
         * The host emits that on a layer mutation, so the live entry is
         * disposed and registered again — the presence check is deliberately
         * skipped, because "already present" is exactly the state the client
         * cannot see.
         */
        forceCremateCommand = (): void => {
          if (refreshingCommands) return;
          refreshingCommands = true;
          try {
            disposeCommandSurface(surface);
            try {
              registerCommandSurface(surface, command => commands.register(command));
            } catch (error) {
              warn(`command re-registration: ${error instanceof Error ? error.message : String(error)}`);
            }
          } finally {
            refreshingCommands = false;
          }
        };
        // A rebuilt surface is announced by name on the host's own event. It
        // carries no payload, so the agents to re-list are the ones a step has
        // already named. This is a refresh notification, not a second
        // registration path: each pass reads `list(agent)` first and does
        // nothing when the command is present.
        try {
          ctx.on('commands/change', () => {
            // The refresh registers again, and that registration emits this
            // same event from inside the guard: the running refresh answers it.
            if (refreshingCommands) return;
            for (const agent of seenAgents) {
              try {
                // One re-registration re-pulls the client's catalog, so the
                // remaining agents keep their entry as it is.
                if (ensureCremateCommand?.(agent) === true) break;
              }
              catch (error) {
                warn(`command refresh: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          });
        } catch (error) {
          // Without the event seam, the pre-step must carry the refresh.
          refreshOnPreStep = true;
          warn(`command change hook: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // ISSUE-603: the client's per-session catalog snapshot re-pulls only on
      // `commands/change`, and a permission change fires none of its triggers,
      // so a stale or empty snapshot persists. A forced re-registration is the
      // public way to emit `commands/change`. This host carries the change only
      // as session event types, never on the event bus, so the `session/event`
      // listener below is the one path that sees it. An approval policy change
      // is the same surface change as far as the client's snapshot goes.
      const surfaceChangeEvents: readonly string[] =
        ['permission/preset', 'sandbox/mode', 'approval/policy'];
      const forceOnSurfaceChange = (): void => {
        try { forceCremateCommand?.(); }
        catch (error) {
          warn(`command force: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      // Observe only. Appending here reenters the host's publication boundary.
      ctx.on('session/event', (session: DshMountSession, event: DshMountEvent) => {
        try { mount.observe(session, event); }
        catch (error) {
          warn(`observe ${String(event?.type)}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (typeof event?.type === 'string' && surfaceChangeEvents.includes(event.type)) {
          forceOnSurfaceChange();
        }
      });

      // A `/cremate` command request is bound to the turn that claims its
      // marker message (ISSUE-535). The claim names the turn, so a turn that
      // closes without the pass fails the card by name instead of leaving it
      // pending; a discarded or disposed request fails the same way.
      ctx.on('agent/inbox/claimed', (payload: {
        agent?: { session?: DshMountSession };
        message?: { id?: unknown };
        turn?: number;
      }) => {
        const session = payload?.agent?.session;
        const id = payload?.message?.id;
        if (session === undefined || typeof id !== 'string'
          || typeof payload?.turn !== 'number') return;
        mount.claimCremate(String(session.id), id, payload.turn);
      });
      ctx.on('agent/inbox/discarded', (payload: {
        agent?: { session?: DshMountSession };
        message?: { id?: unknown };
      }) => {
        const session = payload?.agent?.session;
        const id = payload?.message?.id;
        if (session === undefined || typeof id !== 'string') return;
        mount.cancelCremate(String(session.id), id,
          'the command was discarded before its turn ran');
      });
      ctx.on('agent/disposed', (payload: {
        agent?: { session?: DshMountSession };
      }) => {
        const session = payload?.agent?.session;
        if (session === undefined) return;
        const sessionId = String(session.id);
        mount.abandonCremateWaits(sessionId,
          'the agent was disposed before the cremation pass ran');
        // ISSUE-893: the host announces the agent's disposal BEFORE it detaches
        // the session, so this is the last moment an append is legal. Flush the
        // owed records here, then start the same drain+release `session/end`
        // uses WITHOUT awaiting it: the drain waits out every in-flight
        // boundary, and its own tail flush reports fail-open if the session is
        // gone by then. The durable intent keeps anything the tail could not
        // publish replayable.
        mount.flushOwed(sessionId, session);
        void mount.endSession(session, 'agent/disposed');
      });
      // ISSUE-893: the installed host writes no `session/end` surface event; it
      // announces teardown as `session/disposed` after the store deletes the
      // row. Appends are refused by then, so this listener releases without a
      // flush; it is also the one path that evicts an id which only the store
      // held (`observe` filled maps before any entry opened). A second
      // disposal, or one arriving during an in-flight release, coalesces
      // through `endSession`'s registry.
      ctx.on('session/disposed', (session: DshMountSession) => {
        if (session === undefined || typeof session.id !== 'string') return;
        void mount.endSession(session, 'session/disposed');
      });

      // ISSUE-1375 / ADR-0140: the host names a subagent's parent at its start
      // and clears the pair at its end. This map is the only thing the override
      // reads; a host without these events leaves it empty and the child
      // resolves by its own model.
      ctx.on('subagent/start', (info: { sessionId?: unknown; parentSessionId?: unknown }) => {
        const child = typeof info?.sessionId === 'string' ? info.sessionId : null;
        const parent = typeof info?.parentSessionId === 'string' ? info.parentSessionId : null;
        if (child === null || parent === null || child === parent) return;
        subagentParents.set(child, parent);
        mount.emitJournal('subagent-parent', { sessionId: child, parentSessionId: parent });
      });
      ctx.on('subagent/end', (info: { sessionId?: unknown }) => {
        if (typeof info?.sessionId === 'string') subagentParents.delete(info.sessionId);
      });

      // Main's outgoing request, captured where the runtime dispatches it
      // (ISSUE-026 chunk 3 / ADR-0010). The waterfall listener must call
      // `next()`: it is an observer, never an interceptor. The host hands over
      // the request OBJECT, not the provider's HTTP body — the mount journals
      // which shape a seed came from and never claims byte-exactness.
      ctx.on('llm/stream', (options: unknown, next: () => AsyncIterable<unknown>) => {
        try { mount.observeWire(options); }
        catch (error) {
          warn(`request capture: ${error instanceof Error ? error.message : String(error)}`);
        }
        return next();
      });

      // ISSUE-694 (ADR-0086 decision 5): one watch entry per session whose
      // last pass left a pending verdict. `handoff` is the batch the round was
      // armed for, `opened` says the host wrote a `step/start` since, and
      // `dispatched` says an `agent/request` dispatch reached the listener
      // since. No count and no timer: the presence of one step the listener
      // never saw is the whole condition, and the round journals
      // `rebuild-hook-missing` once.
      const hookWatch = new Map<string, {
        handoff: RebuildHandoff;
        opened: boolean;
        dispatched: boolean;
        journaled: boolean;
      }>();

      // ISSUE-549: the stop line (70% of the window) assumes the latch observes a step before
      // the host's own compactor runs. Cordis orders listeners by registration,
      // and the two plugins' activation order is a boot-time race (the base
      // composition says row order carries no load semantics), so this listener
      // prepends. It still calls `next()` on every ordinary step, so the host
      // compactor runs after it; only the command's marker step returns without
      // `next()`, and that step never enters the model.
      ctx.on('agent/pre-step', async (payload: {
        agent?: {
          session?: DshMountSession;
          inbox?: { prepend?(target: string, message: unknown): void };
          send?(message: unknown, target: string, wakeup: boolean): void;
          followup?(message: unknown): void;
          whenIdle?(): Promise<void>;
        };
        messages?: readonly unknown[];
        turn?: number;
        step?: number;
        signal?: AbortSignal;
      }, next: () => unknown) => {
        // ISSUE-603: the step names the agent, which is what a payload-less
        // `commands/change` cannot. Only without that event seam does the step
        // also refresh; with the event available a permission edge costs the
        // step nothing but the set insert.
        if (payload.agent !== undefined && ensureCremateCommand !== undefined) {
          seenAgents.add(payload.agent);
        }
        if (refreshOnPreStep) {
          try { ensureCremateCommand?.(payload.agent); }
          catch (error) {
            warn(`command re-registration: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const session = payload.agent?.session;
        if (session === undefined) return next();
        // A host (or a rig) may name any value in the `signal` slot. Only a
        // real `AbortSignal` may reach `AbortSignal.any`, so the boundary
        // validates it and falls back to no signal rather than throwing the
        // step out on a malformed payload.
        const signal = payload.signal instanceof AbortSignal ? payload.signal : undefined;
        const turn = Number(payload.turn ?? 0);
        const step = Number(payload.step ?? 0);
        // ISSUE-694 (ADR-0086 decision 5): the last step opened and no
        // dispatch reached the listener, while a verdict of the armed round is
        // still pending — the whole condition is one such step, so this
        // pre-step names it once and the round stays silent after. A step this
        // listener handed to the host set `opened`; a dispatch the observer
        // below saw cleared `dispatched` at the step's start; a rejected
        // `/cremate` marker step never writes `step/start`, so it sets neither
        // and raises nothing.
        const hookState = hookWatch.get(session.id);
        if (hookState !== undefined) {
          if (!hookState.journaled && hookState.opened && !hookState.dispatched
            && (options.rebuildHandoffs?.get(session.id)?.verdicts.length ?? 0) > 0) {
            wiringJournal('rebuild-hook-missing', { sessionId: session.id, turn, step });
            hookState.journaled = true;
          }
          hookState.dispatched = false;
        }
        // A command's marker message is claimed by exactly one step (ISSUE-535).
        // That step is where the command's pass runs, inside the open turn. The
        // marker is read BEFORE the rebuild-open early return (ISSUE-903): a
        // marker step that returns `next()` without handling the marker would
        // carry the command's text into a paid model request and leave its card
        // waiting for a pass that never ran.
        const marker = cremateMarkerOf(payload.messages);
        // ISSUE-743: an open rebuild row means a block was cut before its finish
        // row. The pass would plan behind a half surface and its own rows would
        // land between the cut and the repair, so this step skips by name; the
        // repair at `agent/request` finishes or abandons the row first.
        if (storage.root !== undefined) {
          // ISSUE-818: this read goes through the storage refusal path like the
          // other mount-state reads: an id the storage refuses (not a safe
          // directory name) skips the read, and the ordinary open below refuses
          // by name (`storage-unavailable`, the refusing ledger). A storage
          // refusal is never thrown into the host step; any other error is.
          let rebuildStorage: ResolvedRacoonsStorage | null = null;
          try {
            rebuildStorage = resolveSessionStorage(storage.root, session.id);
          } catch (error) {
            if (!(error instanceof RacoonsStorageError)) throw error;
          }
          if (rebuildStorage !== null) {
            const logLength = typeof session.seq === 'number' ? session.seq : 0;
            const openRow = readRebuildRows(rebuildStorage, logLength, wiringJournal, session.id)
              .find(row => row.open);
            if (openRow !== undefined) {
              wiringJournal('prune-off', { sessionId: session.id, turn, step,
                reason: 'rebuild-open' });
              if (marker === undefined) {
                // The step still opens: the host writes its `step/start`, so the
                // watch counts it (ISSUE-694).
                const openState = hookWatch.get(session.id);
                if (openState !== undefined) openState.opened = true;
                return next();
              }
              // ISSUE-903: the command's marker never reaches the model and its
              // card settles by name. The rejection is the same one the normal
              // marker path uses (drop the marker, re-queue every other claimed
              // message); a rejected step writes no `step/start`, so the watch
              // is not marked open.
              mount.cancelCremate(String(session.id), marker.id,
                'the pass did not run because a stored rebuild row is open', 'failed');
              restoreClaimed(payload.agent, payload.messages, marker.id);
              return { kind: 'reject' };
            }
          }
        }
        try {
          const stepResult = await mount.runStep(session,
            { turn, step },
            signal, marker?.id, marker?.tier);
          if (stepResult.appendRequest !== null) {
            try { flushAppends(session, stepResult.entry, wiringConfig, wiringJournal); }
            catch (error) {
              warn(`append publish: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        } catch (error) {
          if (marker !== undefined) {
            mount.cancelCremate(String(session.id), marker.id,
              `cremation pass could not start: ${messageOf(error)}`);
          }
          // A retryable storage open already warned inside the mount; the
          // boundary is simply skipped and the next one tries again.
          if (!(error instanceof RacoonsStorageRetryError)) {
            const message = error instanceof Error ? error.message : String(error);
            warn(`pre-step: ${message}`);
            // ISSUE-1372 / ADR-0133: the step the host ran without this mount
            // is named in the journal, not only in the host's warning log.
            wiringJournal('prune-error', { sessionId: session.id, turn, step,
              source: 'pre-step', message });
          }
        }
        // ISSUE-694: a pass whose verdicts stand hands the round to the watch.
        // The hand-off object only changes when a pass judged anew, so a
        // surviving batch keeps its round and journals at most its one line.
        // An ordinary step then opens — the host writes its `step/start` —
        // while a rejected marker step never does.
        const armedHandoff = options.rebuildHandoffs?.get(session.id);
        let armedState = hookWatch.get(session.id);
        if (armedHandoff !== undefined && armedHandoff.verdicts.length > 0
          && armedHandoff !== armedState?.handoff) {
          armedState = { handoff: armedHandoff, opened: false, dispatched: false,
            journaled: false };
          hookWatch.set(session.id, armedState);
        }
        if (armedState !== undefined && marker === undefined) armedState.opened = true;
        if (marker === undefined) return next();
        // The pass is done; the marker step never enters the model. The host
        // drops the claimed marker message, and every other claimed message is
        // re-queued for the next step (dsh's goal-round driver does the same),
        // so rejecting this turn loses no user work.
        restoreClaimed(payload.agent, payload.messages, marker.id);
        return { kind: 'reject' };
      }, { prepend: true });

      // ISSUE-694: the watch's alive mark. Any dispatch that reaches the hook,
      // ours or not, clears the round's `dispatched`, so a step that sent its
      // request is never mistaken for a step the listener never saw. Appended,
      // so the mark lands after the chain ran; it writes nothing and returns
      // `next()`'s own outcome.
      ctx.on('agent/request', (payload: {
        agent?: { session?: DshMountSession };
      }, next: () => unknown) => {
        const marked = payload.agent?.session;
        const markedState = marked === undefined ? undefined : hookWatch.get(marked.id);
        if (markedState !== undefined) markedState.dispatched = true;
        return next();
      });

      // The stored rebuild's commit (ISSUE-687): the block
      // rides the deprecated `agent/request` hook, `{ prepend: true }`. The
      // commit calls `next()` before anything else
      // and returns its config on every path, so the request the loop builds
      // reads the block and a refusal never leaves the step dead. Verdicts
      // arrive through the in-memory hand-off; until
      // ISSUE-693 fills it after a pass, a firing finds none and writes
      // nothing — the fail-open state ADR-0086 names.
      // ISSUE-963: dsh 0.2.3-alpha.3 marks `agent/request` deprecated, but it
      // still runs existing listeners; the call-config replacement below has no
      // replacement API.
      const rebuiltSteps = new Map<string, { stepKey: string; lastSeqBeforeBlock: number }>();
      ctx.on('agent/request', async (payload: {
        agent?: { session?: DshMountSession };
        turn?: number;
        step?: number;
        signal?: AbortSignal;
      }, next: () => unknown) => {
        const session = payload.agent?.session;
        if (session === undefined) return next();
        const turn = Number(payload.turn ?? 0);
        const step = Number(payload.step ?? 0);
        // The repair (ISSUE-689, ISSUE-690) runs first: an
        // open begin row from a dead process is finished at the session's first
        // request, inside the first open step, in any process. Foreign rows
        // after the cut end the block in `rebuild-abandoned`; a repair that
        // lacks the judged facts a cut before the replacement needs writes
        // nothing and leaves the row open for the next request. The entry's
        // own state rides the commit: the copy map (ISSUE-691) and the
        // withheld list. The pre-step that normally
        // opens the entry has run by request time in the host's loop; a
        // dispatch that arrives without it opens the entry here, the same
        // factory the pre-step uses. A failed open leaves the commit without
        // the entry: the block still writes, the map and the release wait for
        // the next dispatch (fail-open).
        // ISSUE-901: this open is a tracked per-session boundary, like every
        // tool call and step boundary. A close that starts while it awaits sees
        // it in the drain and cannot orphan the entry and its ledger; a close
        // that started first refuses the work by name (`RacoonsClosingError`,
        // caught below), and `openSession` re-checks the guard before
        // installing anything.
        let sessionEntry = mount.sessions.get(session.id);
        if (sessionEntry === undefined) {
          try {
            sessionEntry = await mount.runToolWork(session.id,
              () => mount.sessionFor(session.id, session));
          } catch { sessionEntry = undefined; }
        }
        // ISSUE-818: a storage refusal (an unsafe session id) leaves the target
        // null — the named refusal below carries the storage's own code — and
        // any other error still throws.
        let repairStorage: ResolvedRacoonsStorage | null = null;
        let repairStorageRefusal: string | null = null;
        if (storage.root !== undefined) {
          try {
            repairStorage = resolveSessionStorage(storage.root, session.id);
          } catch (error) {
            if (!(error instanceof RacoonsStorageError)) throw error;
            repairStorageRefusal = error.code;
          }
        }
        if (sessionEntry !== undefined && repairStorage !== null) {
          const logLength = typeof session.seq === 'number' ? session.seq : 0;
          const openRow = readRebuildRows(repairStorage, logLength, wiringJournal, session.id)
            .find(row => row.open && row.finish === null);
          if (openRow !== undefined) {
            const repairLog = rebuildLogOf(session);
            const repairReaders = loadHostRebuildReaders(options.rebuildHostBase ?? process.argv[1] ?? '');
            const repairSignal = payload.signal instanceof AbortSignal ? payload.signal : undefined;
            // ISSUE-861: the copy-origin entry is set before each copy append,
            // at the seq the row lands at — the append publishes
            // `session/event` at once, so a copied `/cremate` must already read
            // as a copy when the typed-request reading sees it. A row that
            // never landed loses its predicted entry (ISSUE-822): the host's
            // next row would otherwise read as that copy.
            const repairPredicted: number[] = [];
            const repairAppended = new Set<number>();
            const repairMeter = cachedHostMeter ?? options.estimateMessage ?? null;
            const repairResult = await repairRebuild({
              sessionId: session.id,
              begin: openRow.begin,
              nodes: repairLog.nodes,
              origins: repairLog.origins,
              removedUnits: options.rebuildHandoffs?.get(session.id)?.removedUnits
                ?? new Map<string, RebuildRemovedUnit>(),
              newMessageId: randomUUID,
              turn, step,
              ...(repairSignal === undefined ? {} : { signal: repairSignal }),
              // ISSUE-1425: the content fix prices the false result it
              // replaces with the host's own meter, or skips by name.
              ...(repairMeter === null ? {} : {
                shadowedTokenCount: (seqs: readonly number[]) =>
                  strictHostPriceOf(session, seqs, repairMeter),
              }),
              session: {
                surfaceNodes: () => [...(session.surface?.nodes ?? [])],
                eventAt: (seq: number) => session.eventAt?.(seq),
                logLength,
                append: (type: Parameters<DshMountSession['append']>[0], data: unknown,
                  intent?: RebuildAppendIntent) => {
                  const landed = session.append(type, data,
                    intent === undefined ? undefined : intent as Record<string, unknown>);
                  repairAppended.add(landed.seq);
                  return landed;
                },
              },
              // The per-row hook: the entry exists before the append that
              // publishes the row (ISSUE-861).
              beforeCopyAppend: (seq: number, originSeq: number) => {
                sessionEntry.copyOriginBySeq.set(seq, originSeq);
                repairPredicted.push(seq);
              },
              flush: async () => { await ctx.sessions?.flush?.(session); },
              headerEvents: repairLog.headerEvents,
              // The stored log itself (ISSUE-747): the repair's pre-check
              // rehearses on it as the commit's does. Absent on a session this
              // mount cannot read by seq.
              ...(session.eventAt === undefined ? {} : {
                stored: {
                  eventAt: (seq: number) => session.eventAt?.(seq),
                  length: logLength,
                  sessionId: session.id,
                  inheritedEventCount: session.inheritedEventCount ?? 0,
                },
              }),
              ...(repairReaders === null ? {} : { readers: repairReaders }),
              ledger: rebuildRepairLedger({
                sessionId: session.id, storage: repairStorage, ledger: sessionEntry.ledger,
                clock: { nowMs }, journal: wiringJournal,
              }, openRow.begin),
            }, next).finally(() => {
              forgetUnlandedCopies(sessionEntry, repairPredicted, repairAppended);
            });
            journalRepairOutcome(session.id, turn, step, openRow.begin,
              repairResult.outcome, wiringJournal);
            const repairOutcome = repairResult.outcome;
            // The replacement landed: the block is whole, or a foreign row
            // ended it after the removal is stored. Its landed copies keep
            // their origins (ISSUE-691) and its verdicts leave the withheld
            // list, as `rebuild-applied` does (ADR-0085 decision 9).
            if (repairOutcome.kind === 'repaired'
              || (repairOutcome.kind === 'abandoned' && repairOutcome.landed.length >= 2)) {
              noteRepairedCopies(sessionEntry, [
                ...repairOutcome.landed, ...repairOutcome.contentFixed], openRow.begin.rows);
              releaseAppliedVerdicts(sessionEntry, repairStorage, wiringJournal, session.id,
                openRow.begin.removals.map(removal => removal.unitId));
            }
            if (repairResult.outcome.kind !== 'skipped') return repairResult.config;
            // The pass does not run while a begin row is open: the repair
            // above wrote nothing, and a new block would plan
            // behind a half surface. The skip is named; the next request
            // repairs again first. The repair already called `next()`, so its
            // config is returned: one call per dispatch.
            wiringJournal('prune-off', { sessionId: session.id, turn, step,
              reason: 'rebuild-open' });
            return repairResult.config;
          }
        }
        const stepKey = `${String(turn)}:${String(step)}`;
        // The retry guard: the event fires again on every
        // retry of the same step; the step this listener rebuilt writes
        // nothing more and journals once per extra firing.
        const rebuilt = rebuiltSteps.get(session.id);
        if (rebuilt !== undefined && rebuilt.stepKey === stepKey) {
          wiringJournal('rebuild-skipped', { sessionId: session.id, turn, step,
            reason: 'same-step' });
          return next();
        }
        const handoff = options.rebuildHandoffs?.get(session.id);
        if (handoff === undefined || handoff.verdicts.length === 0) return next();
        // ISSUE-743: a block needs the ledger row (the session entry's ledger)
        // and the durable root its files live under. Without either, the block
        // is refused by name: nothing is appended, nothing is journaled as
        // applied, and no verdict is released.
        if (sessionEntry === undefined || repairStorage === null) {
          const reason = sessionEntry === undefined
            ? 'no-session-entry' : repairStorageRefusal ?? 'no-storage-root';
          // ISSUE-858: a missing durable target — no root, or a session id the
          // storage refuses — is a mount fact no later append can change, so
          // this refusal is final: it spends the batch the way a final planner
          // refusal does (ADR-0085 decision 8), one `rebuild-withheld` line per
          // verdict under the refusal's code and the entry gone from the
          // hand-off map. `no-session-entry` alone is not one — an open that
          // failed can succeed on a later request — so it keeps the batch.
          const final = repairStorage === null;
          journalRebuildOutcome(session.id, turn, step,
            typeof session.seq === 'number' ? session.seq : 0, {
              config: undefined, withheld: [],
              outcome: { kind: 'refused', reason, final, withheld: final
                ? handoff.verdicts.map(verdict => ({
                  unitId: verdict.unitId, unitKind: verdict.kind, action: verdict.action,
                })) : [] },
            }, wiringJournal);
          if (final) options.rebuildHandoffs?.delete(session.id);
          return next();
        }
        // The log length at entry: `lastSeqBeforeBlock` reads one below it —
        // the fork boundary is inclusive.
        const entrySeq = typeof session.seq === 'number' ? session.seq : 0;
        const readers = loadHostRebuildReaders(options.rebuildHostBase);
        const input = rebuildCommitInput(session, {
          turn, step, ...(payload.signal instanceof AbortSignal
            ? { signal: payload.signal } : {}),
          handoff,
          ...(readers === null ? {} : { readers }),
          estimateMessage: cachedHostMeter,
          copyOriginBySeq: sessionEntry.copyOriginBySeq,
          ledger: rebuildLedgerHooks({
            sessionId: session.id, storage: repairStorage, ledger: sessionEntry.ledger,
            clock: { nowMs }, journal: wiringJournal,
          }),
        }, rebuildLogOf(session), async () => {
          await ctx.sessions?.flush?.(session);
        });
        // A copy's append publishes `session/event` at once, so the
        // typed-request reading must already see the copy as a copy (ISSUE-750).
        // The seqs are predicted from the plan the commit runs (ISSUE-854),
        // through `beforeAppend`: a plan made here would stand before the
        // route check, and a route that withholds a reasoning verdict leaves
        // the commit one copy more than that plan (ISSUE-845), the last copy
        // one seq past the last predicted one. The rows land in one fixed
        // order from `entrySeq` (the tail check holds it), and the copies
        // start at `COPY_ROW_OFFSET`, the layout `notePlannedCopies` reads
        // back; it re-sets the landed truth after the commit. A predicted seq
        // is NOT inert when the block stops short: the host's next row lands
        // there and reads as a copy (ISSUE-822), so `forgetUnlandedCopies`
        // takes back every entry the commit did not land on, on each of its
        // exits.
        const predicted: number[] = [];
        const appended = new Set<number>();
        let commitResult: RebuildCommitResult;
        try {
          commitResult = await commitRebuild({
            ...notingAppends(input, appended),
            beforeAppend: plan => {
              for (const [index, copy] of plan.copies.entries()) {
                const seq = entrySeq + COPY_ROW_OFFSET + index;
                sessionEntry.copyOriginBySeq.set(seq, copy.kind === 'tool-call' ? copy.callSeq : copy.seq);
                predicted.push(seq);
              }
            },
          }, next);
        } catch (error) {
          forgetUnlandedCopies(sessionEntry, predicted, appended);
          throw error;
        }
        forgetUnlandedCopies(sessionEntry, predicted, appended);
        // ISSUE-858: the pre-check's one cannot-clear refusal is final even
        // though the commit classes only the planner's codes so. The host's
        // readers load from the same tree on the next request, so
        // `precheck-unavailable` now means the same then; it rides the
        // commit's refused outcome as final here, and the existing spend path
        // below writes one withheld line per verdict still handed over and
        // drops the batch.
        const outcome = commitResult.outcome.kind === 'refused'
          && !commitResult.outcome.final
          && isFinalPrecheckRefusal(commitResult.outcome.reason)
          ? { ...commitResult.outcome, final: true,
            withheld: handoff.verdicts
              .filter(verdict => !commitResult.withheld.some(
                (line) => line.unitId === verdict.unitId))
              .map(verdict => ({ unitId: verdict.unitId,
                unitKind: verdict.kind, action: verdict.action })) }
          : commitResult.outcome;
        const applied = journalRebuildOutcome(session.id, turn, step, entrySeq,
          { ...commitResult, outcome }, wiringJournal);
        if (applied !== null) rebuiltSteps.set(session.id, { stepKey, ...applied });
        // The block landed whole: each copy keeps its origin (ISSUE-691), and a
        // verdict whose removal is stored leaves the withheld list.
        // The copies and the released verdicts are the commit's own plan's
        // (ISSUE-825, ISSUE-842): on a route that withholds a reasoning
        // verdict, the commit plans over other messages than a plan made
        // before the route check would, and the landed rows are copies of
        // those messages.
        if (commitResult.outcome.kind === 'applied') {
          // ISSUE-1109: the block's removals land here, not at the pass that
          // planned them. A retried block can land after a usage row an
          // intervening refused attempt let park, and that row names the
          // surface before the removal — ISSUE-816's rule at this apply. A
          // block that landed no bytes keeps the row (ISSUE-092).
          const removedBytes = commitResult.outcome.block.archives.reduce((sum, archive) =>
            sum + archive.recall.parts.reduce((partSum, part) =>
              partSum + part.removedRanges.reduce((count, span) =>
                count + span.range.endByteExclusive - span.range.startByte, 0), 0), 0);
          if (removedBytes > 0) {
            sessionEntry.billedPromptTokens = null;

            sessionEntry.lastAssistantOutputTokens = null;
            markBaselinePendingAfterDrop(sessionEntry);
            // ISSUE-1401: this rebuild removed bytes, so the surface the tier-3
            // arm measured is smaller than the one the arm described. The arm
            // names a retained prefix over the share; the ladder's own next
            // reading re-tests that, rather than a verdict nothing re-checks.
            // A rebuild that removes nothing leaves the arm standing: the host's
            // compaction is still the next trigger, and a second summary for the
            // same cycle is exactly what ADR-0126 decision 3 forbids.
            lowerRetainedPrefixArm(sessionEntry);
          }
          notePlannedCopies(sessionEntry, commitResult.outcome.landed, commitResult.outcome.plan.copies);
          releaseAppliedVerdicts(sessionEntry, repairStorage,
            wiringJournal, session.id,
            commitResult.outcome.plan.removals.map(removal => removal.unitId));
        }
        // The batch is spent when nothing of it can land again: an applied
        // block released its verdicts, a resolved-withheld verdict keeps
        // no plan, and a final refusal can never pass (ADR-0085 decision 8;
        // ISSUE-843) — the planner's `FINAL_REFUSALS` or the pre-check's
        // `FINAL_PRECHECK_REFUSALS` (ISSUE-858) — its verdicts got their
        // withheld lines above and their ids stay on the withheld list. Any
        // other refusal or an abort keeps the batch for the next request,
        // planned again then. The durable fact follows the map entry
        // (ISSUE-771): a kept batch keeps its fact, so a later process can
        // still land it.
        if (outcome.kind === 'applied'
          || outcome.kind === 'no-plan'
          || (outcome.kind === 'refused' && outcome.final)) {
          options.rebuildHandoffs?.delete(session.id);
          if (repairStorage !== null) {
            // ISSUE-1151: the fact may hold a peer mount's batch too, so the
            // clear removes the unit ids this mount's own map entry spent and
            // keeps every row it did not name.
            clearRebuildHandoff(repairStorage, session.id,
              handoff.verdicts.map(verdict => verdict.unitId), wiringJournal);
          }
        }
        return commitResult.config;
      }, { prepend: true });

      // The failed request a block prepared: journal the
      // fork point and the failure code, return what `next()` gives, and write
      // no row — the listener owns no recovery.
      ctx.on('agent/request-error', async (payload: {
        agent?: { session?: DshMountSession };
        turn?: number;
        step?: number;
        failure?: { code?: unknown };
      }, next: () => unknown) => {
        const session = payload.agent?.session;
        const turn = Number(payload.turn ?? 0);
        const step = Number(payload.step ?? 0);
        const rebuilt = session === undefined ? undefined : rebuiltSteps.get(session.id);
        if (session !== undefined && rebuilt !== undefined
          && rebuilt.stepKey === `${String(turn)}:${String(step)}`) {
          wiringJournal('rebuild-request-failed', { sessionId: session.id, turn, step,
            lastSeqBeforeBlock: rebuilt.lastSeqBeforeBlock,
            ...(typeof payload.failure?.code === 'string' ? { code: payload.failure.code } : {}) });
        }
        return await next();
      });
      // The last seal opportunity in a one-shot run: the loop appends `turn/end`
      // right after this serial hook, and no pre-step follows. Dispatching a
      // serial hook is not the `session/event` boundary, so appending is legal.
      ctx.on('agent/turn-stopping', async (payload: {
        turn?: number;
        agent?: { session?: DshMountSession };
      }) => {
        const named = payload.agent?.session;
        // A payload that names its agent seals that one; an unnamed payload
        // seals every live session, so more than one is never a silent no-op
        // (ISSUE-415). Only a session-less mount yields no work.
        const sessions = named !== undefined ? [named] : liveTurnEndSessions(mount, ctx);
        for (const session of sessions) {
          try {
            const turnResult = await mount.runTurnEnd(session, Number(payload.turn ?? 0));
            if (turnResult.appendRequest !== null) {
              try { flushAppends(session, turnResult.entry, wiringConfig, wiringJournal); }
              catch (error) {
                warn(`turn-end append publish: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          } catch (error) {
            if (!(error instanceof RacoonsStorageRetryError)) {
              warn(`turn-end: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      });
    },
  };
}

/**
 * The default plugin instance a `file:///` patch row can name directly.
 *
 * ISSUE-1373 / ISSUE-693 / ADR-0086: the hand-off map the bench rig passes
 * (`dev/dsh-rig/rig-plugin.mjs:220`), built the same way — one map per mounted
 * process. Absent, the pass fills nothing and the `agent/request` listener
 * writes no block: a default mount then stored the ask's `forgetall` verdicts on
 * arguments and reasoning as ids that could never act, where ADR-0085's Law
 * applies them on every mount. A mount that passes its own map is unchanged.
 */
export default createRacoonsPlugin({ rebuildHandoffs: new Map() });
