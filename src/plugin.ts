import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  CharHeuristicTokenMeter, DEFAULT_CONFIG, DEFAULT_FLOOR_BYTES, DEFAULT_TIERED_COMPACTION,
  Meter, RacoonsEngine, UnitTracker,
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
import { CREMATE_COMMAND_NAME, createCremateCommand, cremateMarkerOf,
  cremationRemovalText } from './cremate-command.js';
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
  resolvePruneThresholdTokens, t1PrefetchTargetsOf } from '@cremator/core';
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

export const CREMATOR_PLUGIN_NAME = 'cremator';

const ASK_CARD_NAME = 'Cremating memory trash';

export const CREMATOR_PLUGIN_INJECT: readonly string[] = Object.freeze(['llm', 'sessions', 'commands']);

export class RacoonsClosingError extends Error {
  constructor(sessionId: string) {
    super(`cremator: mount is closing; refusing new work for session ${sessionId}`);
    this.name = 'RacoonsClosingError';
  }
}

export type RacoonsEnforcement = NonNullable<ProtocolConfig['enforcement']>;

export interface RacoonsProtocolConfig {
  readonly enforcement?: RacoonsEnforcement;
}

export interface RacoonsPluginConfig {
  readonly capBytes?: number;
  readonly capHeadBytes?: number | null;
  readonly episodeNoNewPathSteps?: number | null;
  readonly sealMaxLatencyTurns?: 0 | 1;
  readonly barBytes?: number;
  readonly floorBytes?: number;
  readonly dedupeSupersededByReread?: boolean;
  readonly dedupeCallEcho?: boolean;
  readonly pruneAskGrammar?: PrunePlanGrammar;
  readonly pruneAskScope?: PruneAskScope;
  readonly pruneAskTurns?: PruneAskTurns;
  readonly prunePrefetch?: boolean;
  readonly prunePrefetchRatio?: number;
  readonly prunePrefetchWaitMs?: number;
  readonly minCutFreedBytes?: number;
  readonly anchors?: AnchorMode;
  readonly enforcement?: RacoonsEnforcement;
  readonly protocol?: RacoonsProtocolConfig;
  readonly recordName?: string;
  readonly judgeTimeoutMs?: number;
  readonly crematorStorageRoot?: string;
  readonly contextWindowTokens?: number | null;
  readonly pruneThresholdTokens?: number;
  readonly windowlessT1BarTokens?: number;
  readonly windowlessEscalationTokens?: number;
  readonly nativeCompactionBackstop?: boolean;
  readonly tieredCompaction?: Partial<TieredCompactionConfig> | boolean;
}

export interface ResolvedRacoonsConfig {
  readonly episodeNoNewPathSteps: number | null;
  readonly sealMaxLatencyTurns: 0 | 1;
  readonly barBytes: number;
  readonly minCutFreedBytes: number;
  readonly enforcement: RacoonsEnforcement;
  readonly recordName: string;
  readonly anchors: AnchorMode;
  readonly judgeTimeoutMs: number;
  readonly crematorStorageRoot: string;
  readonly contextWindowTokens: number | null;
  readonly pruneThresholdTokens: number | null;
  readonly windowlessT1BarTokens: number;
  readonly windowlessEscalationTokens: number;
  readonly nativeCompactionBackstop: boolean;
  readonly floorBytes: number | null;
  readonly dedupeSupersededByReread: boolean;
  readonly dedupeCallEcho: boolean;
  readonly pruneAskGrammar: PrunePlanGrammar;
  readonly pruneAskScope: PruneAskScope;
  readonly pruneAskTurns: PruneAskTurns;
  readonly prunePrefetch: boolean;
  readonly prunePrefetchRatio: number;
  readonly prunePrefetchWaitMs: number;
  readonly tieredCompaction: TieredCompactionConfig | null;
}

export { CREMATOR_JOURNAL_KINDS } from './journal-kinds.js';
export type { RacoonsJournalKind } from './journal-kinds.js';
import type { MountJournal, RacoonsJournalKind } from './journal-kinds.js';

export interface RacoonsJournalRecord {
  readonly kind: RacoonsJournalKind;
  readonly atMs: number;
  readonly [field: string]: unknown;
}

export type RacoonsJournalSink = (record: RacoonsJournalRecord) => void;

export type RacoonsLedgerFactory = (sessionId: string) => Promise<Ledger>;

export interface RacoonsPluginOptions {
  readonly config?: RacoonsPluginConfig;
  readonly storage?: RacoonsStorageOptions;
  readonly openLedger?: RacoonsLedgerFactory;
  readonly journal?: RacoonsJournalSink;
  readonly tools?: DshToolHost;
  readonly nowMs?: () => number;
  readonly judgeRoute?: JudgeRoute;
  readonly estimateMessage?: (message: unknown) => number;
  readonly rebuildHostBase?: string;
  readonly rebuildHandoffs?: Map<string, RebuildHandoff>;
}

export interface RebuildHandoff {
  readonly verdicts: readonly RebuildPendingVerdict[];
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
}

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

export interface DshMountSession {
  readonly id: string;
  readonly seq?: number;
  readonly surface?: { readonly nodes?: readonly number[];
    readonly replaceGeneration?: number;
    readonly contentGeneration?: number };
  eventAt?(seq: number): DshMountEvent | undefined;
  readonly inheritedEventCount?: number;
  append(type: string, data: unknown, options?: Record<string, unknown>): DshMountEvent;
  requestHeader?(): {
    readonly provider?: string;
    readonly model?: string;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly tools?: readonly unknown[];
  } | undefined;
  toolHistory?(): unknown;
  header?: { readonly cwd?: string };
  deriveEventMessage?(event: DshMountEvent): unknown;
}

export interface DshMountEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

export interface DshToolResultPruner {
  pruneSession(session: DshMountSession): unknown;
}

interface SeedPrefix {
  readonly system: string;
  readonly tools: readonly unknown[];
}

export interface DshMountContext {
  on(event: string, listener: (...args: never[]) => unknown,
    options?: { readonly prepend?: boolean }): unknown;
  effect?(register: () => (() => unknown) | void, label?: string): unknown;
  logger?: { warn?(message: string): void };
  sessions?: {
    list?(): readonly DshMountSession[];
    flush?(session: DshMountSession): Promise<unknown>;
  };
  llm?: DshLlmService;
  commands?: DshCommandRegistry;
  agents?: {
    get?(id: string): unknown;
  };
  tools?: DshToolHost;
  get?(name: string): unknown;
  fiber?: { readonly entry?: unknown };
  inject?(deps: readonly string[], callback: (ctx: DshMountContext) => unknown): unknown;
}

export interface DshLlmService {
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<DshLlmModelInfo>;
  listProviders?(): readonly DshLlmProviderInfo[];
  listModels?(provider: string): Promise<readonly DshLlmModelEntry[]>;
}

export interface DshLlmProviderInfo {
  readonly id: string;
  readonly name?: string;
}

export interface DshLlmModelEntry {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
}

export interface DshLlmModelInfo {
  readonly context?: { readonly contextWindow?: number };
  readonly defaultMaxTokens?: number;
}

export interface HostCompactionFallback {
  readonly reading: number | null;
  readonly windowTokens: number | null;
}

export type HostCompactionPoint =
  | {
      readonly found: true;
      readonly reading: number;
      readonly thresholdTokens: number;
      readonly windowTokens: number;
      readonly source: 'host' | 'fallback';
      readonly reason?: string;
    }
  | { readonly found: false; readonly reason: string };

export interface DshLlmStreamOptions {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly Readonly<Record<string, unknown>>[];
  readonly maxTokens?: number;
  readonly reasoningEffort?: unknown;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly [field: string]: unknown;
}

export type DshLlmChunk =
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'finish'; readonly reason: string; readonly [field: string]: unknown }
  | { readonly type: string; readonly [field: string]: unknown };

interface CallFacts {
  readonly name?: unknown;
  readonly arguments?: unknown;
  readonly turn?: number;
  readonly step?: number;
}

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

export type PrefetchSettlement =
  | { readonly status: 'ready'; readonly outcome: RecordOnlyPruneOutcome }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'failed'; readonly message: string };

export interface PrefetchNodeStamp {
  readonly id: string;
  readonly sha256: string;
  readonly kind: string;
  readonly turnOrdinal: number;
  readonly stepOrdinal: number;
}

export interface PrunePrefetch {
  readonly baseRound: number;
  readonly round: number;
  readonly generation: number;
  readonly reading: number;
  readonly readingBilled: boolean;
  readonly baseline: number | null;
  readonly fireAt: number;
  readonly prefetchAt: number;
  readonly windowTokens: number | null;
  readonly windowProvider: string | null;
  readonly windowModel: string | null;
  readonly threshold: number | null;
  readonly tierLineTokens: number | null;
  readonly controller: AbortController;
  readonly buffered: { readonly kind: RacoonsJournalKind; readonly fields: Record<string, unknown> }[];
  readonly nodes: readonly PrefetchNodeStamp[];
  readonly scopeNodes: readonly PrefetchNodeStamp[];
  tableAskLeft: boolean;
  windowOpen: boolean;
  applying: boolean;
  cancelled: boolean;
  cancelReason: string | null;
  applyDone: Promise<void> | null;
  resolveApply: (() => void) | null;
  completion: Promise<void> | null;
  settlement: PrefetchSettlement | null;
}

export interface RacoonsSessionEntry {
  readonly sessionId: string;
  prefetch?: PrunePrefetch | null;
  prefetchRetryAt?: number | null;
  prefetchCompletions?: Set<Promise<void>>;
  passOwner?: symbol | null;
  readonly engine: RacoonsEngine;
  readonly adapter: DshAdapter;
  readonly port: DshApplicationPort;
  readonly ledger: Ledger;
  readonly ownedLedger: boolean;
  readonly publications: unknown[];
  host: DshMountSession | null;
  pruneRounds: number;
  readonly pruneTrigger: PruneWindowTrigger;
  windowTokens: number | null;
  windowFallbackJournaled?: boolean;
  windowProvider: string | null;
  windowModel: string | null;
  readonly windowUnresolved: Set<string>;
  lastWindowAsk: string | null;
  windowAskTurn: number | null;
  hostPointTokens: number | null;
  hostPointSource: 'host' | 'documented-defaults';
  requestEstimate: { readonly revision: string; readonly inputTokens: number } | null;
  billedPromptTokens: number | null;
  lastAssistantOutputTokens: number | null;
  latchWindowStamp: { readonly windowTokens: number | null; readonly model: string | null } | null;
  latchBaselineScale: 'host' | 'local' | null;
  hostReadingSeen: boolean;
  hostReservedCompletionTokens: number;
  hostDefaultMaxTokens: number | null;
  hostDefaultKey: string | null;
  hostReservedKnown: boolean;
  triggerView(): PolicyTriggerView;
  readonly usageSeen: Set<string>;
  readonly pendingForgets: DshForgetScheduled[];
  floorBytes: number;
  floorProvider: string | null;
  floorModel: string | null;
  tableAskFired: boolean;
  readonly withheldUnitIds: Set<string>;
  readonly keptUnits: Map<string, T1KeptUnit>;
  readonly copyOriginBySeq: Map<number, number>;
  readonly installGeneration: number | null;
  readonly installBoundary: 'fresh' | 'inherited' | 'fork' | 'restart' | 'none';
  retryInstallIdentity: (() => void) | null;
  readonly forkClearOwed: boolean;
  compactionGeneration: number;
  pruneWindows: number;
  compactionRearmDeferred: boolean;
  t3RetainedPrefixAboveHostPoint: boolean;
  t3ArmWindowTokens: number | null;
  readonly pendingAppends: RacoonsApplicationRequest[];
  readonly persistPendingAppends?: (settledRecordIds?: readonly string[]) => void;
  appendsReplayed: boolean;
  takePublication(): RacoonsApplicationRequest | null;
}

function markBaselinePendingAfterDrop(entry: RacoonsSessionEntry): void {
  if (entry.latchBaselineScale !== 'host') return;
  const state = entry.pruneTrigger.snapshot();
  if (!state.baselinePending) {
    entry.pruneTrigger.deferBaseline();
  }
}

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

interface SessionEnding {
  readonly entry: RacoonsSessionEntry | undefined;
  promise: Promise<void>;
}

export function baselineStampChanged(
  stamp: { readonly windowTokens: number | null; readonly model: string | null },
  windowTokens: number, model: string | null): boolean {
  if (stamp.windowTokens === null) return false;
  if (stamp.windowTokens !== windowTokens) return true;
  return stamp.model !== null && stamp.model !== model;
}

export interface RacoonsMount {
  readonly sessions: Map<string, RacoonsSessionEntry>;
  readonly storageRoot: string | null;
  readonly counters: { preSteps: number; publications: number };
  readSessionPolicy(sessionId: string): SessionPolicy;
  readSessionPolicyForWindow(sessionId: string, windowTokens: number | null): SessionPolicy;
  settingsResetsFor(sessionId: string, consume: boolean): readonly string[];
  writeSessionPolicy(sessionId: string, policy: SessionPolicy | null): void;
  readDefaults(): SessionDefaults;
  readModelSettings(): ModelSettings;
  applySessionPolicyNow(sessionId: string): void;
  adoptConfig(next: ResolvedRacoonsConfig): { changed: boolean; window: number | null };
  readonly configWindowTokens: number | null;
  readonly modelWindows: Map<string, number>;
  storedWindowOf(provider: string, model: string): number | null;
  storedCompletionDefaultOf(provider: string, model: string): number | null;
  observedSessionIds(): readonly string[];
  sessionFor(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry>;
  syncTranscript(entry: RacoonsSessionEntry, session: DshMountSession,
    options?: TranscriptSyncOptions): ReturnType<typeof surfaceTranscript>;
  observe(session: DshMountSession, event: DshMountEvent): void;
  requestPrune(sessionId: string, seq?: number): void;
  beginCremate(sessionId: string, messageId: string,
    commandId: string | undefined): CremateWait | null;
  claimCremate(sessionId: string, messageId: string, turn: number): void;
  cancelCremate(sessionId: string, messageId: string, message: string,
    code?: 'cancelled' | 'failed'): void;
  abandonCremateWaits(sessionId: string, message: string): void;
  observeWire(options: unknown): void;
  runStep(session: DshMountSession, ordinals: { turn: number; step: number },
    signal?: AbortSignal, cremateMessageId?: string,
    cremateTier?: 't1' | 't2'): Promise<StepOutcome>;
  runTurnEnd(session: DshMountSession, turn: number): Promise<TurnEndOutcome>;
  runPrune(session: DshMountSession, signal?: AbortSignal): Promise<RecordOnlyPruneOutcome | null>;
  runToolWork<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
  emitJournal(kind: RacoonsJournalKind, fields: Record<string, unknown>): void;
  flushOwed(sessionId: string, session?: DshMountSession): void;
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

function nestedEnforcementOf(config: RacoonsPluginConfig): unknown {
  const protocol: unknown = config.protocol;
  if (!isRecord(protocol)) return undefined;
  return protocol['enforcement'];
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('cremator: the boundary was aborted');
}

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

interface SurfaceStamp {
  readonly replaceGeneration: number;
  readonly contentGeneration: number;
}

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

function surfaceAdvanced(session: DshMountSession, stamp: SurfaceStamp): boolean {
  const now = surfaceStampOf(session);
  return now === null
    || now.replaceGeneration !== stamp.replaceGeneration
    || now.contentGeneration !== stamp.contentGeneration;
}

function validNodeStamp(stamp: { readonly id: unknown; readonly sha256: unknown;
  readonly kind: unknown; readonly turnOrdinal: unknown;
  readonly stepOrdinal: unknown }): boolean {
  return typeof stamp.id === 'string' && stamp.id.length > 0
    && typeof stamp.sha256 === 'string' && stamp.sha256.length > 0
    && typeof stamp.kind === 'string' && stamp.kind.length > 0
    && typeof stamp.turnOrdinal === 'number' && Number.isSafeInteger(stamp.turnOrdinal)
    && stamp.turnOrdinal >= 0
    && typeof stamp.stepOrdinal === 'number' && Number.isSafeInteger(stamp.stepOrdinal)
    && stamp.stepOrdinal >= 0;
}

function nodePrefixIntact(recorded: readonly PrefetchNodeStamp[],
  actual: readonly { readonly id: string; readonly sha256: string;
    readonly kind: string; readonly turnOrdinal: number;
    readonly stepOrdinal: number }[]): boolean {
  if (!Array.isArray(actual) || actual.length < recorded.length) return false;
  for (let index = 0; index < recorded.length; index += 1) {
    const expected = recorded[index]!;
    const seen = actual[index]!;
    if (!validNodeStamp(expected) || !validNodeStamp(seen)) return false;
    if (seen.id !== expected.id || seen.sha256 !== expected.sha256
      || seen.kind !== expected.kind || seen.turnOrdinal !== expected.turnOrdinal
      || seen.stepOrdinal !== expected.stepOrdinal) return false;
  }
  return true;
}

export function sameTriggerState(a: StoredTriggerState | null,
  b: StoredTriggerState | null): boolean {
  if (a === null || b === null) return a === b;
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
  const keepReasoningTurns =
    raw['keepReasoningTurns'] ?? DEFAULT_TIERED_COMPACTION.keepReasoningTurns;
  if (!isCount(keepReasoningTurns) || keepReasoningTurns < 1) {
    throw new Error('cremator: tieredCompaction.keepReasoningTurns must be a positive safe integer');
  }
  const carryCheckpoints =
    raw['carryCheckpoints'] ?? DEFAULT_TIERED_COMPACTION.carryCheckpoints;
  if (typeof carryCheckpoints !== 'boolean') {
    throw new Error('cremator: tieredCompaction.carryCheckpoints must be a boolean');
  }
  return Object.freeze({
    ...DEFAULT_TIERED_COMPACTION,
    enabled: true,
    pruneThresholdTokens,
    t2PostPassRatio,
    tierLineRatio,
    keepReasoningTurns,
    carryCheckpoints,
  });
}

export function resolvePluginConfig(raw: RacoonsPluginConfig | undefined,
  capabilities: { readonly hostModelInfo?: boolean } = {}): ResolvedRacoonsConfig {
  const config: RacoonsPluginConfig = isRecord(raw) ? raw : {};
  const episodeNoNewPathSteps = config.episodeNoNewPathSteps === undefined
    ? null : config.episodeNoNewPathSteps;
  const sealMaxLatencyTurns = config.sealMaxLatencyTurns ?? 1;
  const barBytes = config.barBytes ?? 512;
  const floorBytes = config.floorBytes ?? null;
  const dedupeSupersededByReread = config.dedupeSupersededByReread ?? false;
  const dedupeCallEcho = config.dedupeCallEcho ?? false;
  const pruneAskGrammar = config.pruneAskGrammar ?? 'nokeepall';
  const tieredCompaction = resolveTieredCompaction(config.tieredCompaction);
  const pruneAskScope = config.pruneAskScope
    ?? (tieredCompaction !== null ? 'expanded' : 'results');
  const pruneAskTurns = config.pruneAskTurns ?? 'single';
  const prunePrefetch = config.prunePrefetch ?? false;
  if (typeof prunePrefetch !== 'boolean') {
    throw new Error('cremator: prunePrefetch must be a boolean');
  }
  const rawPrefetchRatio = config.prunePrefetchRatio;
  let prunePrefetchRatio = 0.8;
  if (rawPrefetchRatio !== undefined) {
    if (typeof rawPrefetchRatio !== 'number' || !Number.isFinite(rawPrefetchRatio)
      || rawPrefetchRatio <= 0 || rawPrefetchRatio >= 1) {
      throw new Error('cremator: prunePrefetchRatio must be a number in (0, 1)');
    }
    prunePrefetchRatio = rawPrefetchRatio;
  }
  const rawPrefetchWaitMs = config.prunePrefetchWaitMs;
  let prunePrefetchWaitMs = 10_000;
  if (rawPrefetchWaitMs !== undefined) {
    if (!isCount(rawPrefetchWaitMs)) {
      throw new Error('cremator: prunePrefetchWaitMs must be a non-negative safe integer');
    }
    if (rawPrefetchWaitMs > MAX_ASK_DEADLINE_MS) {
      throw new Error('cremator: prunePrefetchWaitMs must not exceed the platform timer range '
        + `(${String(MAX_ASK_DEADLINE_MS)} ms); a larger delay would fire at 1 ms`);
    }
    prunePrefetchWaitMs = rawPrefetchWaitMs;
  }
  const minCutFreedBytes = config.minCutFreedBytes ?? 4096;
  const enforcement: unknown = config.enforcement ?? nestedEnforcementOf(config) ?? 'apply';
  const recordName = config.recordName ?? 'racoons/negation';
  const anchors = config.anchors ?? 'off';
  const judgeTimeoutMs = config.judgeTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  const crematorStorageRoot = config.crematorStorageRoot ?? defaultStorageRoot();
  const contextWindowTokens = resolveContextWindowTokens(config.contextWindowTokens);
  const explicitPruneThreshold = resolvePruneThresholdTokens(config.pruneThresholdTokens);
  const pruneThresholdTokens = explicitPruneThreshold !== null
    ? explicitPruneThreshold
    : tieredCompaction !== null
      ? tieredCompaction.pruneThresholdTokens
      : null;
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
    prunePrefetch, prunePrefetchRatio, prunePrefetchWaitMs,
    tieredCompaction,
  });
}

export function racoonsPluginConfigKeys(): readonly string[] {
  return Object.freeze([...Object.keys(resolvePluginConfig({})), 'capBytes', 'capHeadBytes']);
}

const NESTED_PROTOCOL_KEY = 'protocol';

export function unknownConfigKeys(raw: unknown): readonly string[] {
  const config: Readonly<Record<string, unknown>> = isRecord(raw) ? raw : {};
  const accepted = new Set([...racoonsPluginConfigKeys(), NESTED_PROTOCOL_KEY,
    SESSION_DEFAULTS_CONFIG_KEY, MODEL_SETTINGS_CONFIG_KEY]);
  return Object.freeze(Object.keys(config).filter((key) => !accepted.has(key)).sort());
}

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

export function engineConfig(config: ResolvedRacoonsConfig, floorBytes?: number): RacoonsConfig {
  const thresholds: Thresholds = {
    capBytes: DEFAULT_CONFIG.thresholds.capBytes,
    capHeadBytes: DEFAULT_CONFIG.thresholds.capHeadBytes,
    episodeNoNewPathSteps: config.episodeNoNewPathSteps,
    sealMaxLatencyTurns: config.sealMaxLatencyTurns,
  };
  const freshZone: FreshZoneConfig = { maxNodes: null, maxBytes: null };
  const protocol: ProtocolConfig = {
    ...DEFAULT_CONFIG.protocol,
    barBytes: config.barBytes,
    minCutFreedBytes: config.minCutFreedBytes,
    enforcement: config.enforcement,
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

function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((block) => isRecord(block) && block['type'] === 'text'
    && typeof block['text'] === 'string').map((block) => block['text'] as string).join('');
}

function inputOf(argumentsText: unknown): Readonly<Record<string, unknown>> {
  if (typeof argumentsText !== 'string' || argumentsText === '') return {};
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function callIdOf(event: DshMountEvent): string | null {
  const data = isRecord(event.data) ? event.data : {};
  const message = isRecord(data['message']) ? data['message'] : {};
  const source = isRecord(message['source']) ? message['source'] : {};
  if (typeof source['callId'] === 'string') return source['callId'];
  return typeof message['toolCallId'] === 'string' ? message['toolCallId'] : null;
}

function provenanceOf(message: Readonly<Record<string, unknown>>): MessageProvenance | null {
  const source = isRecord(message['source']) ? message['source'] : {};
  const kind = source['kind'];
  return typeof kind === 'string' && kind.length > 0 ? { sourceKind: kind } : null;
}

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

function readCoveredLines(meta: Readonly<Record<string, unknown>>): number | null {
  const lines = meta['lines'];
  if (!Array.isArray(lines) || lines.length === 0) return null;
  if (!isCount(meta['offset']) || meta['offset'] < 1) return null;
  return lines.length;
}

export function resultFactsFromMeta(
  toolName: string, input: Readonly<Record<string, unknown>>, meta: unknown,
): DshResultFacts {
  const scope = typeof input['path'] === 'string' && input['path'].length > 0 ? input['path'] : null;
  const fallback = scope ?? (isRecord(meta) && typeof meta['path'] === 'string' ? meta['path'] : null) ?? '.';
  const observed = (): DshPathObservation[] => {
    const path = targetFromInput(toolName, input);
    return path === null ? [] : [{ path: path.key }];
  };
  if (!isRecord(meta)) return { complete: false, failed: false, paths: observed() };
  if (classifyDshTool(toolName) === 'read') {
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

export function eventIdFor(sessionId: string, kind: string, seq: number | string): string {
  return `dsh:${sessionId}:${kind}:${String(seq)}`;
}

export function resultNodeId(sessionId: string, callId: string): string {
  return `dsh:${sessionId}:result:${callId}`;
}

export function currentResultSeq(session: DshMountSession, callId: string): number | null {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  for (const seq of [...nodes].reverse()) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'tool/result') continue;
    if (callIdOf(event) === callId) return seq;
  }
  return null;
}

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

function argumentPayloadOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const RESENDABLE_REASONING_FIELDS: readonly string[] = [
  'reasoning', 'reasoning_content', 'reasoning_text',
];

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
  const response = replay['response'];
  const messages = aligned && source['kind'] === 'model' && isRecord(response)
    && response['kind'] === 'deepseek-messages' && response['version'] === 1
    && typeof source['model'] === 'string' && response['model'] === source['model'];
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
  if (!messages && !resendable) return null;
  return {
    text: carried.map(part => part.text).join('\n'),
    blockOrdinals: carried.map(part => part.ordinal),
  };
}

function ownOrdinal(event: DshMountEvent,
  stepAt: ReadonlyMap<string, number>): { turn: number; step: number } | null {
  const data = isRecord(event.data) ? event.data : {};
  if (!isCount(data['turn']) || !isCount(data['step'])) return null;
  const step = stepAt.get(`${String(data['turn'])}:${String(data['step'])}`);
  return step === undefined ? null : { turn: data['turn'], step };
}

function inheritedOrdinal(event: DshMountEvent,
  ordinalAt: ReadonlyMap<number, { turn: number; step: number }>,
  copyOriginBySeq?: ReadonlyMap<number, number>): { turn: number; step: number } | null {
  const op = event.surfaceOp;
  if (!isRecord(op)) return null;
  const startSeq = op['startSeq'];
  return isCount(startSeq)
    ? ordinalAt.get(resolvedOriginSeq(startSeq, copyOriginBySeq)) ?? null : null;
}

function callOrdinalOf(call: CallFacts | null,
  stepAt: ReadonlyMap<string, number>): { turn: number; step: number } | null {
  if (call === null || !isCount(call.turn) || !isCount(call.step)) return null;
  const step = stepAt.get(`${String(call.turn)}:${String(call.step)}`);
  return step === undefined ? null : { turn: call.turn, step };
}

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

export function surfaceTranscript(session: DshMountSession, options: {
  beforeSeq?: number;
  sessionId?: string;
  calls?: ReadonlyMap<string, CallFacts>;
  copyOriginBySeq?: ReadonlyMap<number, number>;
} = {}): {
  items: DshTranscriptItem[];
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
  const stepAt = new Map<string, number>();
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
        if (payload === null) continue;
        const id = `dsh:${sessionId}:arguments:${callId}`;
        if (scopeSeen.has(id)) continue;
        scopeSeen.add(id);
        const callAt = (origin === seq ? callOrdinalOf(declared, stepAt) : null) ?? at;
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

export function createRacoonsMount(options: {
  readonly config: ResolvedRacoonsConfig;
  readonly storage: ResolvedRacoonsStorage;
  readonly openLedger?: RacoonsLedgerFactory;
  readonly journal?: RacoonsJournalSink;
  readonly clock?: Clock;
  readonly llm?: DshLlmService;
  readonly judgeRoute?: JudgeRoute;
  readonly mainWire?: MainWireCapture;
  readonly rebuildHandoffs?: Map<string, RebuildHandoff>;
  readonly warn?: (message: string) => void;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly hostCompaction?: (session: DshMountSession,
    fallback: HostCompactionFallback, signal?: AbortSignal) => Promise<HostCompactionPoint>;
  readonly hostToolResultPruner?: DshToolResultPruner;
  readonly hostToolResultPrunerOf?: (sessionId: string) => DshToolResultPruner | undefined;
  readonly readDefaults?: () => SessionDefaults;
  readonly readModelSettings?: () => ModelSettings;
  readonly subagentParentOf?: (sessionId: string) => string | null;
}): RacoonsMount {
  const { storage } = options;
  let config: ResolvedRacoonsConfig = options.config;
  const clock: Clock = options.clock ?? { nowMs: () => Date.now() };
  const readDefaults = options.readDefaults ?? (() => EMPTY_SESSION_DEFAULTS);
  const readModelSettingsRecord = options.readModelSettings ?? (() => EMPTY_MODEL_SETTINGS);
  const subagentParentOf = options.subagentParentOf ?? ((): string | null => null);
  const emit = options.journal ?? (() => {});
  const journal = (kind: RacoonsJournalKind, fields: Record<string, unknown>): void => {
    try {
      emit(Object.freeze({ ...fields, kind, atMs: clock.nowMs() }) as RacoonsJournalRecord);
    } catch {  }
  };
  const safeWarn = (message: string): void => {
    try { options.warn?.(message); } catch {  }
  };
  if (config.pruneThresholdTokens !== null && config.contextWindowTokens === null
      && typeof options.llm?.resolveModelInfo !== 'function') {
    journal('window-unresolved', {
      scope: 'mount', provider: null, model: null,
      reason: 'no-model-info-seam',
      pruneThresholdTokens: config.pruneThresholdTokens,
      message: 'pruneThresholdTokens has no window source: the host exposes no '
        + 'llm.resolveModelInfo seam, so automatic cremations stay off and the '
        + 'manual pass reports no-window',
    });
  }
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
  const windowResolution = createWindowResolution({
    config: () => config,
    journal,
    llm: options.llm,
    resolveRoute,
    engineConfig,
    sessions,
    targetOf: (sessionId) => targets.get(sessionId),
    applyBoundaryPolicy,
    onBoundaryChange: (entry) => {
      cancelPrefetch(entry, 'window-or-model-changed');
      entry.prefetchRetryAt = null;
    },
  });
  const {
    modelWindows, modelDefaultMaxTokens, storedWindowOf, storedCompletionDefaultOf,
    refreshModelParameters,
    refreshBoundaryWindow, resolveModelDefault, applyResolvedWindow, askWindowOnce,
    takeStoredWindow, modelDefaultKeyOf,
  } = windowResolution;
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
  function readSessionPolicyForWindow(sessionId: string,
    windowTokens: number | null): SessionPolicy {
    if (storage.root === undefined) throw new SessionPolicyUnavailable();
    const stored = policyStore.readDetailed(storage.root, sessionId);
    const repaired = repairSessionPolicyForWindow(stored.policy, windowTokens);
    const bar = stored.policy.pruneThresholdTokens;
    if (bar !== undefined && windowTokens !== null && bar > windowTokens) {
      noteSessionBarRefused(sessionId, windowTokens,
        `the session's T1 bar ${String(bar)} is above its context window ${String(windowTokens)}; the boundary reset it to the default`);
    }
    const resets = [...stored.resets, ...repaired.resets];
    if (resets.length === 0) return repaired.policy;
    noteSettingsReset(sessionId, resets);
    try {
      if (isEmptySessionPolicy(repaired.policy)) writeSessionPolicy(sessionId, null);
      else writeSessionPolicy(sessionId, repaired.policy);
    } catch (error) {
      safeWarn(`could not write reset settings for ${sessionId}: ${messageOf(error)}`);
    }
    return repaired.policy;
  }
  const modelSettingsRefused = new Set<string>();
  const sessionBarRefused = new Set<string>();
  const modelSettingsSizeRefused = new Set<string>();
  function noteSessionBarRefused(sessionId: string, windowTokens: number | null,
    message: string): void {
    if (sessionBarRefused.has(sessionId)) return;
    sessionBarRefused.add(sessionId);
    safeWarn(message);
    journal('session-bar-refused', { sessionId, window: windowTokens, message });
  }
  function modelKeyOf(sessionId: string): string | null {
    const live = sessions.get(sessionId);
    if (live === undefined || live.windowProvider === null || live.windowModel === null) {
      return null;
    }
    return `${live.windowProvider}/${live.windowModel}`;
  }
  function applyBoundaryPolicy(entry: RacoonsSessionEntry): void {
    revalidateRestoredBaseline(entry);
    const record = readModelSettingsRecord();
    const parentId = record.subagentsInheritParent ? subagentParentOf(entry.sessionId) : null;
    const refused = (message: string, source: 'session' | 'model'): void => {
      if (source === 'session') {
        noteSessionBarRefused(entry.sessionId, entry.windowTokens, message);
        return;
      }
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
      if (!modelSettingsRefused.has(entry.sessionId)) {
        modelSettingsRefused.add(entry.sessionId);
        safeWarn(messageOf(error));
      }
      entry.pruneTrigger.applySessionPolicy(null);
    }
  }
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
  const openingSessions = new Map<string, Promise<RacoonsSessionEntry>>();
  const calls = new Map<string, Map<string, CallFacts>>();
  const pruneRequests = new Set<string>();

  const passRunning = new Set<string>();
  const passClaims = new Map<symbol, RacoonsSessionEntry>();
  const claimPass = (entry: RacoonsSessionEntry): symbol => {
    const token = Symbol(entry.sessionId);
    passClaims.set(token, entry);
    entry.passOwner = token;
    passRunning.add(entry.sessionId);
    return token;
  };
  const releasePass = (entry: RacoonsSessionEntry, token: symbol): void => {
    if (passClaims.get(token) !== entry) return;
    passClaims.delete(token);
    let remaining: symbol | null = null;
    for (const [other, owner] of passClaims) {
      if (owner === entry) { remaining = other; break; }
    }
    if (entry.passOwner === token) entry.passOwner = remaining;
    if (remaining === null) passRunning.delete(entry.sessionId);
  };
  const reservePass = (entry: RacoonsSessionEntry): symbol | null => {
    if (passRunning.has(entry.sessionId)) return null;
    return claimPass(entry);
  };
  const tieredSplicedSteps = new Map<string, string>();
  const hijackFallbackJournaled = new Set<string>();
const hijackWindowJournaled = new Set<string>();
const hijackLockJournaled = new Map<string, number>();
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
  const mainWire: MainWireCapture = options.mainWire ?? createMainWireCapture();
  const counters = { preSteps: 0, publications: 0 };
  const unavailable = new Set<string>();
  const openFailures = new Map<string, number>();
  const planned = new Set<string>();
  const targets = new Map<string, ResolvedRacoonsStorage>();
  const endings = new Map<string, Set<SessionEnding>>();
  const boundaries = new Map<string, Set<Promise<unknown>>>();
  let closing = false;
  const closeAbort = new AbortController();
  const endingAborts = new Map<string, AbortController>();
  function endingAbortOf(sessionId: string): AbortController {
    let controller = endingAborts.get(sessionId);
    if (controller === undefined) {
      controller = new AbortController();
      endingAborts.set(sessionId, controller);
    }
    return controller;
  }
  const estimateMeter = new Meter(new CharHeuristicTokenMeter());

  function refuseStorage(sessionId: string, failure: {
    readonly code: string; readonly path: string | null; readonly message: string;
    readonly storagePath: string;
  }): Ledger {
    if (!unavailable.has(sessionId)) {
      unavailable.add(sessionId);
      journal('storage-unavailable', { sessionId, code: failure.code, path: failure.path,
        node: process.version, storage: failure.storagePath, message: failure.message });
    }
    return createRefusingLedger({ code: failure.code, path: failure.path, message: failure.message });
  }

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
        storagePath: storage.root,
      } };
    }
  }

  function adoptBoundaryHost(entry: RacoonsSessionEntry, host?: DshMountSession): void {
    if (host !== undefined) {
      entry.host = host;
      const nextSeam = revertSessionFromHost(host, entry.copyOriginBySeq,
        options.estimateMessage);
      const nextRoot = typeof host.header?.cwd === 'string' && host.header.cwd.length > 0
        ? host.header.cwd : undefined;
      entry.port.updateHostSeams(nextSeam, nextRoot);
    }
    refreshModelParameters(entry);
  }

  async function sessionFor(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry> {
    if (closing) throw new RacoonsClosingError(sessionId);
    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      adoptBoundaryHost(existing, host);
      return existing;
    }
    const inFlight = openingSessions.get(sessionId);
    if (inFlight !== undefined) {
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

  async function openSession(sessionId: string, host?: DshMountSession,
    signal?: AbortSignal): Promise<RacoonsSessionEntry> {
    const ownedLedger = options.openLedger === undefined;
    const derived = deriveTarget(sessionId);
    if ('target' in derived && storage.root !== undefined && !planned.has(sessionId)) {
      planned.add(sessionId);
      journal('storage-plan', { sessionId, databasePath: derived.target.databasePath,
        blobRoot: derived.target.blobRoot, node: process.version });
    }
    const ledger = 'refusal' in derived
      ? refuseStorage(sessionId, derived.refusal)
      : await openOrRefuse(derived.target, sessionId);
    const openingRoute = resolveRoute(host);
    const floorBytes = config.floorBytes
      ?? floorForModel(openingRoute?.model);
    const publications: unknown[] = [];
    let latestRequest: RacoonsApplicationRequest | null = null;
    const pendingAppends: RacoonsApplicationRequest[] = [];
    const workspaceRoot = typeof host?.header?.cwd === 'string' && host.header.cwd.length > 0
      ? host.header.cwd : undefined;
    const durable = 'target' in derived && derived.target.databasePath !== ':memory:'
      ? derived.target : null;
    const rebuildRows: readonly RebuildRowRead[] = durable === null
      ? [] : readRebuildRows(durable, 0, journal, sessionId);
    const copyOriginBySeq: Map<number, number> = rebuildOriginMapOf(rebuildRows);
    const seam = revertSessionFromHost(host, copyOriginBySeq, options.estimateMessage);
    const priorInstall: DurableInstall | null = durable === null
      ? null : readInstall(durable, journal, sessionId);
    const forkFrom = priorInstall !== null && priorInstall.sessionId !== undefined
      && priorInstall.sessionId !== sessionId ? priorInstall.sessionId : null;
    const forked = forkFrom !== null;
    if (durable !== null && options.rebuildHandoffs !== undefined
      && !options.rebuildHandoffs.has(sessionId)) {
      const handoffFact = readRebuildHandoff(durable, journal, sessionId);
      if (handoffFact !== null) {
        options.rebuildHandoffs.set(sessionId, handoffOfFact(handoffFact));
      }
    }
    const priorPreinstall: DurablePreinstallRecord | null = durable === null
      ? null : readPreinstallRecord(durable);
    const ownPreinstall = priorPreinstall !== null && priorPreinstall.sessionId === sessionId
      ? priorPreinstall : null;
    const durableReceipts = durable === null ? [] : readDurableReceipts(durable, journal, sessionId);
    const receiptsInForce = durable === null || durableReceipts.length === 0
      ? durableReceipts
      : await collectSettledReceipts(durable, durableReceipts, ledger, journal, sessionId);
    if (receiptsInForce.length > 0) {
      journal('receipts-resumed', { sessionId, count: receiptsInForce.length });
    }
    const liveRebuildIntents = new Set(rebuildRows
      .filter(row => row.open).map(row => row.begin.intentId));
    await settlePreparedIntents({ sessionId, ledger, receipts: receiptsInForce,
      liveRebuildIntents, journal });
    if (durable !== null) {
      await backfillRebuildEngineRows({ sessionId, storage: durable, ledger, clock, journal },
        rebuildRows.map(row => row.begin));
    }
    const port = createDshPort({ sessionId, clock,
      ...(seam === null ? {} : { revert: seam }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(durable === null ? {} : {
        receipts: receiptsInForce,
        persistReceipt: (receipt: ApplyReceipt) => {
          writeDurableReceipt(durable, receipt, journal, sessionId);
        },
      }),
      publish: (request) => {
        const owned = request as unknown as RacoonsApplicationRequest;
        latestRequest = owned;
        pendingAppends.push(owned);
        if (durable !== null) {
          writePendingAppends(durable, durableAppendsOf(pendingAppends), journal, sessionId);
        }
        try { publications.push(structuredClone(request)); }
        catch { publications.push(request); }
        counters.publications += 1;
        journal('publish', publishFields(sessionId, owned));
      } });
    const capabilities = createDshCapabilities(seam !== null);
    journal('capabilities', { sessionId, revertHistory: capabilities.revertHistory,
      floorBytes, enforcement: config.enforcement,
      reason: seam === null ? 'no-host-revert-seam' : 'host-session',
      cacheState: 'unknown' });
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
    const pendingForgets: DshForgetScheduled[] = durable === null || forked ? []
      : readPendingForgets(durable, journal, sessionId).map(forgetFromDurable);
    if (pendingForgets.length > 0) {
      journal('forget-recovered', { sessionId, count: pendingForgets.length });
    }
    const adapter = createDshAdapter({ engine, port, clock,
      onForget: decision => {
        pendingForgets.push(decision);
        if (durable !== null
          && !writePendingForgets(durable, pendingForgets.map(durableForgetOf), journal, sessionId)) {
          pendingForgets.pop();
          journal('forget-persist-error', { sessionId, eventId: decision.eventId,
            pending: pendingForgets.length });
          throw new Error('the queued forget could not be made durable');
        }
      },
      ...(seam === null ? {} : { revert: seam }) });
    if (durable !== null) targets.set(sessionId, durable);
    let installGeneration: number | null = null;
    let preInstallNodeIds: ReadonlySet<string> = new Set<string>();
    let installBoundary: RacoonsSessionEntry['installBoundary'] = 'none';
    let retryInstallIdentity: (() => void) | null = null;
    let forkClearPending = false;
    let keptForkTrigger: StoredTriggerState | null = null;
    let forkClearLanded = false;
    let forkClearOwed = false;
    let forkReborn = false;
    let recoveredFromLedger = false;
    if (durable !== null) {
      interface ForkFactsSnapshot {
        readonly forgets: readonly DurableForget[];
        readonly appends: readonly DurableAppendRecord[];
        readonly round: number;
        readonly trigger: PruneWindowTriggerState | null;
        readonly tableAskFired: boolean;
        readonly keptUnits: readonly T1KeptUnit[];
        readonly typedPruneRequest: DurableTypedRequest | null;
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
      let owedHeader: { round: boolean; tableAskFired: boolean } | null = null;
      const clearForkFacts = (): { ok: boolean; remainder: ForkClearRemainder } => {
        const facts = forkFacts ??= captureForkFacts();
        owedHeader ??= { round: facts.round > 0 || facts.trigger !== null
          || facts.headerRefused || facts.keptUnits.length > 0,
          tableAskFired: facts.tableAskFired };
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
        let droppedRound = false;
        let droppedLatch = false;
        let droppedKept = 0;
        let currentRound = 0;
        let roundLeft = 0;
        let keptLeft = 0;
        if (owedHeader.round) {
          currentRound = readPruneRound(durable, journal, sessionId);
          if (!facts.headerRefused && currentRound !== facts.round) {
            owedHeader.round = false;
          } else {
            const currentTrigger = readPruneTriggerState(durable, journal, sessionId);
            const keepTrigger = facts.headerRefused ? null
              : sameTriggerState(currentTrigger, facts.trigger)
                ? null : currentTrigger;
            const parentKeptIds = new Set(facts.keptUnits.map(unit => unit.unitId));
            const currentKept = readKeptUnits(durable, journal, sessionId);
            const parentKept = currentKept.filter(unit => parentKeptIds.has(unit.unitId));
            const keptAfter = currentKept.filter(unit => !parentKeptIds.has(unit.unitId));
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
        forkClearOwed = forkClearWithholdsIdentity(clear.remainder);
        writePreinstallRecord(durable, { sessionId, ids: restoredIds,
          pendingClear: forkClearOwed }, journal, sessionId);
      } else if (priorInstall === null) {
        const ledgerEvidence = await ledgerRowEvidence(ledger, sessionId);
        if (ledgerEvidence !== 'none') {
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
          const ids = host === undefined ? [] : surfaceTranscript(host, { sessionId }).items
            .filter(item => item.role === 'tool')
            .map(item => item.id);
          installGeneration = 1;
          preInstallNodeIds = new Set(ids);
          installBoundary = ids.length > 0 ? 'inherited' : 'fresh';
          identity = { generation: 1, installedAtMs: clock.nowMs(),
            preInstallNodeIds: ids, sessionId };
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
        journal('install-persist-error', { sessionId, state: attemptedBoundary,
          generation: identity.generation, retry: 'next-boundary',
          reason: 'fork-clear-pending' });
        retryInstallIdentity = () => {
          if (forkClearWithholdsIdentity(clearForkFacts().remainder)) {
            journal('install-persist-error', { sessionId, state: attemptedBoundary,
              generation: identity.generation, retry: 'next-boundary',
              reason: 'fork-clear-pending' });
            return;
          }
          forkClearLanded = true;
          forkClearOwed = false;
          if (writeInstall(durable, identity, journal, sessionId)) {
            journalBoundary();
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
      prefetch: null, prefetchRetryAt: null, passOwner: null,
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
      tableAskFired: durable === null || forked
        ? false : readTableAskFired(durable, journal, sessionId),
      withheldUnitIds: durable === null
        ? new Set<string>() : new Set(readWithheldUnitIds(durable, journal, sessionId)),
      keptUnits: durable === null || forked
        ? new Map<string, T1KeptUnit>()
        : new Map(readKeptUnits(durable, journal, sessionId)
          .map(unit => [unit.unitId, unit] as const)),
      copyOriginBySeq,
      installGeneration,
      installBoundary, retryInstallIdentity,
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
    if (host !== undefined) {
      const configured = config.contextWindowTokens;
      let defaultResolved = false;
      if (openingRoute !== null && openingRoute.provider.length > 0
        && openingRoute.model.length > 0 && configured !== null) {
        const resolved = await resolveModelDefault(entry, openingRoute, configured, signal);
        applyResolvedWindow(entry, openingRoute, configured, 'config',
          resolved.value, resolved.key);
        defaultResolved = resolved.key !== null;
      } else if (openingRoute !== null && openingRoute.provider.length > 0
        && openingRoute.model.length > 0) {
        askWindowOnce(entry, openingRoute, signal);
      }
      entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(host, entry);
      entry.hostReservedKnown = headerMaxTokensOf(host) !== undefined || defaultResolved;
    }
    const persistedTrigger = durable === null || forked
      ? null : readPruneTriggerState(durable, journal, sessionId);
    if (persistedTrigger !== null) {
      entry.pruneTrigger.restore(persistedTrigger);
      entry.latchBaselineScale = persistedTrigger.scale
        ?? (persistedTrigger.lastFireUsage === null ? null : 'host');
      entry.latchWindowStamp = persistedTrigger.lastFireUsage === null ? null : {
        windowTokens: persistedTrigger.windowTokens ?? null,
        model: persistedTrigger.windowModel ?? null,
      };
      journal('prune-trigger-resumed', { sessionId, ...persistedTrigger });
    }
    const adoptKeptForkTrigger = (): void => {
      if (!forkClearLanded || keptForkTrigger === null) return;
      entry.pruneTrigger.restore(keptForkTrigger);
      entry.latchBaselineScale = keptForkTrigger.scale
        ?? (keptForkTrigger.lastFireUsage === null ? null : 'host');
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
    const inheritedEvents = host?.inheritedEventCount ?? 0;
    if (!forked && inheritedEvents > 0
      && entry.pruneTrigger.snapshot().lastFireUsage === null) {
      entry.pruneTrigger.noteColdBoundary();
      journal('fork-baseline-pending', { sessionId, inheritedEvents });
    }
    if (closing) {
      evictSessionState(sessionId);
      if (ownedLedger) await ledger.close().catch(() => {});
      throw new RacoonsClosingError(sessionId);
    }
    if (durable !== null && !forked && !pruneRequests.has(sessionId)) {
      const typed = readTypedPruneRequest(durable, journal, sessionId);
      if (typed !== null) {
        const dir = normalizeMountRoot(dirname(durable.databasePath));
        const owed = typedClearKey(dir, typed);
        if (owedTypedClears.has(owed)) {
          if (writeTypedPruneRequest(durable, null, journal, sessionId)) {
            owedTypedClears.delete(owed);
          }
        } else {
          pruneRequests.add(sessionId);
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

  function syncTranscript(entry: RacoonsSessionEntry, session: DshMountSession,
    syncOptions: TranscriptSyncOptions = {}) {
    const callFacts = calls.get(entry.sessionId);
    const synced = surfaceTranscript(session, {
      ...syncOptions.beforeSeq === undefined ? {} : { beforeSeq: syncOptions.beforeSeq },
      sessionId: entry.sessionId,
      ...callFacts === undefined ? {} : { calls: callFacts },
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

  function syncPass(entry: RacoonsSessionEntry, session: DshMountSession,
    syncOptions: TranscriptSyncOptions = {}) {
    return syncTranscript(entry, session, syncOptions);
  }

  function measureRequest(entry: RacoonsSessionEntry, snapshot: SessionSnapshot,
    prefix: RequestPrefix | null): ContentEstimate {
    const estimate = estimateContent(estimateMeter, snapshot, null, prefix);
    entry.requestEstimate = { revision: snapshot.revision, inputTokens: estimate.totalTokens };
    return estimate;
  }

  function observeUsage(session: DshMountSession, event: DshMountEvent): void {
    const requestId = usageRequestId(session.id, event.seq);
    const entry = sessions.get(session.id);
    if (entry === undefined) return;
    if (entry.copyOriginBySeq.has(event.seq)) return;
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
    if (read.usage.inputTokens === 0) {
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        reason: 'zero-input-tokens' });
      return;
    }
    if (measured === null) {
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
      journal('usage-missing', { sessionId: session.id, seq: event.seq, requestId,
        revision: measured.revision, reason: 'inconsistent-usage',
        message: error instanceof Error ? error.message : String(error) });
      return;
    }
    entry.billedPromptTokens = read.usage.inputTokens;
    entry.lastAssistantOutputTokens = read.usage.outputTokens;
    journal('usage-reconciled', { sessionId: session.id, seq: event.seq, requestId,
      revision: measured.revision,
      estimatedInputTokens: measured.inputTokens,
      inputTokens: read.usage.inputTokens,
      outputTokens: read.usage.outputTokens,
      cachedInputTokens: read.usage.cachedInputTokens });
  }

  function observe(session: DshMountSession, event: DshMountEvent): void {
    if (closing) return;
    const data = isRecord(event.data) ? event.data : {};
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
    if (event.type === 'turn/end' && typeof data['turn'] === 'number') {
      failCremateTurn(session.id, data['turn']);
      return;
    }
    if (event.type === 'user/message') {
      if (sessions.get(session.id)?.copyOriginBySeq.has(event.seq)) return;
      const message = isRecord(data['message']) ? data['message'] : data;
      if (textOf(message['content']).trim() === PRUNE_COMMAND) {
        requestPrune(session.id, event.seq);
      }
      return;
    }
    if (event.type === 'compaction/start' || event.type === 'compaction/end') {
      if (isOwnCompactionEvent(event)) return;
      const phase = event.type === 'compaction/start' ? 'start' : 'end';
      const armed = config.nativeCompactionBackstop;
      const entry = sessions.get(session.id);
      const retainedPrefix = entry !== undefined && retainedPrefixArmApplies(entry);
      if (entry !== undefined) lowerRetainedPrefixArm(entry);
      let generation: number | null = null;
      let rearmed = false;
      let deferred = false;
      if (entry !== undefined) {
        cancelPrefetch(entry, 'native-compaction');
        entry.compactionGeneration += 1;
        generation = entry.compactionGeneration;
        const window = openAskWindow(entry);
        if (window !== null) {
          if (phase === 'end' && armed) entry.compactionRearmDeferred = true;
          deferred = true;
          journal('native-compaction-deferred', { sessionId: entry.sessionId,
            seq: event.seq, phase, generation, window, armed });
        } else if (phase === 'end' && armed) {
          entry.compactionRearmDeferred = false;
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
          rearmed = true;
          const target = targets.get(session.id);
          if (target !== undefined) {
            writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
              triggerStateOf(entry));
          }
        } else if (phase === 'end') {
          entry.compactionRearmDeferred = false;
        }
      }
      journal('native-compaction', { sessionId: session.id, seq: event.seq,
        phase, generation, armed, rearmed,
        ...(deferred ? { deferred: true } : {}),
        ...(retainedPrefix && phase === 'start'
          ? { exception: 't3-retained-prefix-above-point' } : {}) });
      return;
    }
    if (event.type === 'session/end') {
      void endSession(session);
      return;
    }
    return;
  }

  function observeWire(options: unknown): void {
    if (closing) return;
    mainWire.note(options);
  }

  function surfaceWire(session: DshMountSession, sessionId: string,
    stopNodeId: string | null, seedJournal: MountJournal = journal,
  ): CapturedMainRequest | null {
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
    const captured = mainWire.last(sessionId);
    const prefix: SeedPrefix | null = captured !== null
      ? { system: captured.wire.system, tools: captured.wire.tools }
      : hostSeedPrefix(session, sessionId, nodes, seedJournal);
    if (prefix === null) return null;
    const messages: unknown[] = [];
    let reached = false;
    for (const seq of nodes) {
      const event = session.eventAt?.(seq);
      if (event === undefined) return null;
      const data = isRecord(event.data) ? event.data : {};
      if (event.type === 'tool/result') {
        const callId = callIdOf(event);
        if (callId === null) return null;
        const message = isRecord(data['message']) ? data['message'] : {};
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
      ...(captured === null || captured.reasoningEffort === undefined
        ? {} : { reasoningEffort: captured.reasoningEffort }) });
    return projected !== null && projected.wire.messages.length > 0 ? projected : null;
  }

  function hostSeedPrefix(session: DshMountSession, sessionId: string,
    nodes: readonly number[], seedJournal: MountJournal = journal,
  ): SeedPrefix | null {
    const refuse = (reason: string): null => {
      seedJournal('seed-prefix', { sessionId, source: 'request-header', reason });
      return null;
    };
    const head = nodes[0];
    const first = head === undefined ? undefined : session.eventAt?.(head);
    const promptNode = first !== undefined && first.type === 'system/message';
    let header: unknown;
    try {
      header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
    } catch (error) {
      return refuse(`header-threw: ${messageOf(error)}`);
    }
    if (!isRecord(header)) return refuse('no-header');
    const tools = Array.isArray(header['tools']) ? header['tools'] : [];
    if (!tools.every(tool => isRecord(tool) && typeof tool['name'] === 'string'
      && tool['name'].trim() !== '')) {
      return refuse('malformed-tools');
    }
    seedJournal('seed-prefix', { sessionId, source: 'request-header', tools: tools.length,
      promptNode });
    return { system: '', tools };
  }

  function openAskWindow(entry: RacoonsSessionEntry): 'prune' | null {
    return entry.pruneWindows > 0 ? 'prune' : null;
  }

  function flushDeferredCompaction(entry: RacoonsSessionEntry): void {
    if (!entry.compactionRearmDeferred || openAskWindow(entry) !== null) return;
    entry.compactionRearmDeferred = false;
    if (!config.nativeCompactionBackstop) return;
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

  function openAskCard(session: DshMountSession): {
    settle(kind: 'success' | 'error', text: string): void;
  } {
    const commandId = `cremator-ask-${randomUUID()}`;
    let opened = true;
    try {
      session.append('command/run', { commandId, name: ASK_CARD_NAME,
        source: { kind: 'user' } });
    } catch (error) {
      opened = false;
      const message = messageOf(error);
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
          journal('ask-card-error', { sessionId: session.id, phase: 'close',
            commandId, cardKind: kind, message });
          safeWarn(`ask card close: ${message}`);
        }
      },
    };
  }

  function armRebuildHandoffs(entry: RacoonsSessionEntry,
    passOutcome: RecordOnlyPruneOutcome | null): void {
    if (config.pruneAskScope !== 'expanded' || passOutcome === null
      || passOutcome.application === null
      || options.rebuildHandoffs === undefined) return;
    const scopeItems = new Map(entry.port.scopeTranscript()
      .filter(item => item.kind === 'tool-call-arguments'
        || item.kind === 'assistant-reasoning'
        || item.kind === 'checkpoint-card')
      .map(item => [item.id, item]));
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
    if (verdicts.length === 0) return;
    const target = targets.get(entry.sessionId);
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

  function releasePrefetchWindow(entry: RacoonsSessionEntry,
    prefetch: PrunePrefetch): void {
    if (!prefetch.windowOpen) return;
    prefetch.windowOpen = false;
    entry.pruneWindows = Math.max(0, entry.pruneWindows - 1);
    flushDeferredCompaction(entry);
  }

  function prefetchRetryPoint(prefetch: { readonly reading: number;
    readonly fireAt: number }, currentReading?: number | null): number {
    const base = currentReading !== undefined && currentReading !== null
      ? Math.max(prefetch.reading, currentReading) : prefetch.reading;
    const span = Math.max(1, prefetch.fireAt - base);
    return Math.min(prefetch.fireAt, base + Math.max(1, Math.ceil(span / 3)));
  }

  function replayPrefetchDiagnostics(prefetch: PrunePrefetch): void {
    const diagnostic = new Set<RacoonsJournalKind>([
      'prune-off', 'prune-unseeded', 'prune-seed-refused', 'prune-seed',
      'prune-plan', 'prune-retained', 'prune-ask', 'prune-table',
      'prune-correction', 'prune-skip', 'prune-send-refused',
    ]);
    for (const event of prefetch.buffered) {
      if (diagnostic.has(event.kind)) journal(event.kind, event.fields);
    }
  }

  function cancelPrefetch(entry: RacoonsSessionEntry, reason: string): void {
    const prefetch = entry.prefetch ?? null;
    if (prefetch === null) return;
    if (prefetch.applying) {
      prefetch.cancelled = true;
      if (prefetch.cancelReason === null) prefetch.cancelReason = reason;
      prefetch.controller.abort();
      journal('prune-prefetch-cancel', { sessionId: entry.sessionId, round: prefetch.round,
        reason, during: 'apply' });
      return;
    }
    entry.prefetch = null;
    entry.prefetchRetryAt = null;
    releasePrefetchWindow(entry, prefetch);
    replayPrefetchDiagnostics(prefetch);
    if (prefetch.settlement === null) {
      prefetch.controller.abort();
      journal('prune-prefetch-cancel', { sessionId: entry.sessionId, round: prefetch.round,
        reason });
    } else {
      journal('prune-prefetch-discarded', { sessionId: entry.sessionId, round: prefetch.round,
        reason });
    }
  }

  function startPrefetch(session: DshMountSession, entry: RacoonsSessionEntry,
    input: { readonly snapshot: SessionSnapshot; readonly reading: number;
      readonly readingBilled: boolean;
      readonly fireAt: number; readonly prefetchAt: number }): void {
    const llm = options.llm;
    if (llm === undefined) return;
    const baseRound = entry.pruneRounds;
    const round = baseRound + 1;
    const generation = entry.compactionGeneration;
    const prefetch: PrunePrefetch = { baseRound, round, generation,
      reading: input.reading, readingBilled: input.readingBilled,
      baseline: entry.pruneTrigger.snapshot().lastFireUsage,
      fireAt: input.fireAt, prefetchAt: input.prefetchAt,
      windowTokens: config.contextWindowTokens ?? entry.windowTokens,
      windowProvider: entry.windowProvider, windowModel: entry.windowModel,
      threshold: entry.pruneTrigger.barTokens,
      tierLineTokens: entry.pruneTrigger.tierLineTokens,
      controller: new AbortController(), buffered: [],
      nodes: input.snapshot.nodes.map(node => ({ id: node.id, sha256: node.sha256,
        kind: node.kind, turnOrdinal: node.turnOrdinal, stepOrdinal: node.stepOrdinal })),
      scopeNodes: (input.snapshot.scopeNodes ?? []).map(node => ({
        id: node.id, sha256: node.sha256, kind: node.kind,
        turnOrdinal: node.turnOrdinal, stepOrdinal: node.stepOrdinal })),
      tableAskLeft: false,
      windowOpen: true, applying: false, cancelled: false, cancelReason: null,
      applyDone: null, resolveApply: null, completion: null, settlement: null };
    entry.prefetch = prefetch;
    entry.prefetchRetryAt = null;
    entry.pruneWindows += 1;
    journal('prune-prefetch-start', { sessionId: entry.sessionId, round,
      reading: input.reading, prefetchAt: input.prefetchAt, fireAt: input.fireAt,
      generation });
    const bufferedJournal: MountJournal = (kind, fields): void => {
      prefetch.buffered.push({ kind, fields });
    };
    let pending: Promise<RecordOnlyPruneOutcome>;
    try {
      pending = runRecordOnlyPrune({
        sessionId: entry.sessionId,
        snapshot: input.snapshot,
        transcript: entry.port.transcript(),
        scopeTranscript: entry.port.scopeTranscript(),
        round,
        barBytes: config.barBytes,
        episodeNoNewPathSteps: config.episodeNoNewPathSteps,
        askScope: config.pruneAskScope,
        turns: config.pruneAskTurns,
        withheldUnitIds: new Set(entry.withheldUnitIds),
        classes: {
          supersededByReread: config.dedupeSupersededByReread,
          callEcho: config.dedupeCallEcho,
        },
        grammar: config.pruneAskGrammar,
        firstTrigger: !entry.tableAskFired,
        onTableAskLeft: () => {
          if (prefetch.controller.signal.aborted || entry.prefetch !== prefetch) return;
          prefetch.tableAskLeft = true;
        },
        rememberPrefix: false,
        llm,
        route: () => resolveRoute(entry.host ?? session),
        seed: () => surfaceWire(session, entry.sessionId, null, bufferedJournal),
        journal: bufferedJournal,
        timeoutMs: config.judgeTimeoutMs,
        signal: prefetch.controller.signal,
      });
    } catch (error) {
      if (entry.prefetch === prefetch) entry.prefetch = null;
      entry.prefetchRetryAt = prefetchRetryPoint(prefetch);
      journal('prune-prefetch-discarded', { sessionId: entry.sessionId, round,
        reason: 'start-threw', message: messageOf(error) });
      releasePrefetchWindow(entry, prefetch);
      return;
    }
    const completion = pending.then(outcome => {
      if (prefetch.controller.signal.aborted) return;
      prefetch.settlement = outcome.refusedFor === null
        ? { status: 'ready', outcome }
        : { status: 'refused', reason: outcome.refusedFor };
      if (outcome.refusedFor === null) {
        journal('prune-prefetch-ready', { sessionId: entry.sessionId, round,
          askRows: outcome.plan.askRows.length, asks: outcome.asks,
          withheld: outcome.application?.withheld?.length ?? 0 });
      }
    }, error => {
      if (prefetch.controller.signal.aborted) return;
      prefetch.settlement = { status: 'failed', message: messageOf(error) };
    }).then(() => undefined, () => undefined);
    prefetch.completion = completion;
    const completions = entry.prefetchCompletions
      ?? (entry.prefetchCompletions = new Set<Promise<void>>());
    completions.add(completion);
    void completion.then(() => { completions.delete(completion); },
      () => { completions.delete(completion); });
  }

  function maybeStartPrefetch(input: {
    readonly session: DshMountSession;
    readonly entry: RacoonsSessionEntry;
    readonly snapshot: SessionSnapshot;
    readonly reading: number | null;
    readonly readingBilled: boolean;
    readonly stepKey: string;
    readonly windowReady: boolean;
    readonly manualRequested: boolean;
    readonly pendingT1: boolean;
    readonly crossed: boolean;
    readonly foldHoldsTierOne: boolean;
    readonly hostHijack: boolean;
    readonly passRunningHere: boolean;
  }): void {
    const { session, entry } = input;
    if (!config.prunePrefetch) return;
    if ((entry.prefetch ?? null) !== null) return;
    if (input.reading === null || input.manualRequested || input.pendingT1
      || input.crossed) return;
    if (input.foldHoldsTierOne || input.hostHijack || input.passRunningHere) return;
    if (!entry.pruneTrigger.autoEnabled) return;
    if (!Array.isArray(input.snapshot.nodes)) return;
    if (tieredSplicedSteps.get(session.id) === input.stepKey) return;
    if (options.llm === undefined) return;
    let routeReady = false;
    try {
      const route = resolveRoute(entry.host ?? session);
      routeReady = route !== null && route.provider.trim() !== '' && route.model.trim() !== '';
    } catch { routeReady = false; }
    if (!routeReady) return;
    const state = entry.pruneTrigger.snapshot();
    if (state.baselinePending || entry.pruneTrigger.t1StoodDown) return;
    if (config.tieredCompaction !== null
      && (entry.pruneTrigger.tierTwoQueued || entry.pruneTrigger.tierThreePending)) return;
    const windowTokens = config.contextWindowTokens ?? entry.windowTokens;
    const targets = t1PrefetchTargetsOf(state.lastFireUsage, entry.pruneTrigger.barTokens,
      windowTokens, entry.pruneTrigger.tierLineTokens, config.prunePrefetchRatio);
    if (targets === null) return;
    if (entry.prefetchRetryAt !== undefined && entry.prefetchRetryAt !== null) {
      if (entry.prefetchRetryAt > targets.fireAt) {
        entry.prefetchRetryAt = null;
      } else if (input.reading < entry.prefetchRetryAt) {
        return;
      }
    }
    if (input.reading < targets.prefetchAt || input.reading >= targets.fireAt) return;
    startPrefetch(session, entry, { snapshot: input.snapshot, reading: input.reading,
      readingBilled: input.readingBilled,
      fireAt: targets.fireAt, prefetchAt: targets.prefetchAt });
  }

  function awaitPrefetchWait(prefetch: PrunePrefetch, waitMs: number,
    signal: AbortSignal | undefined, sessionId: string): Promise<'settled' | 'timeout'
      | 'aborted' | 'closing' | 'unavailable' | 'incomplete'> {
    if (prefetch.settlement !== null) return Promise.resolve('settled');
    const completion = prefetch.completion;
    if (completion === null) return Promise.resolve('unavailable');
    const closeSignal = closeAbort.signal;
    const endingSignal = endingAbortOf(sessionId).signal;
    const prefetchSignal = prefetch.controller.signal;
    if (closeSignal.aborted || endingSignal.aborted) return Promise.resolve('closing');
    if (signal?.aborted === true) return Promise.resolve('aborted');
    if (prefetchSignal.aborted) return Promise.resolve('incomplete');
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: 'settled' | 'timeout' | 'aborted' | 'closing'
        | 'incomplete'): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        closeSignal.removeEventListener('abort', onClose);
        endingSignal.removeEventListener('abort', onClose);
        prefetchSignal.removeEventListener('abort', onDetach);
        resolve(outcome);
      };
      const onAbort = (): void => { finish('aborted'); };
      const onClose = (): void => { finish('closing'); };
      const onDetach = (): void => { finish('incomplete'); };
      timer = setTimeout(() => { finish('timeout'); }, waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      closeSignal.addEventListener('abort', onClose, { once: true });
      endingSignal.addEventListener('abort', onClose, { once: true });
      prefetchSignal.addEventListener('abort', onDetach, { once: true });
      void completion.then(() => {
        if (prefetch.settlement !== null) finish('settled');
        else if (closeSignal.aborted || endingSignal.aborted) finish('closing');
        else if (signal?.aborted === true) finish('aborted');
        else finish('incomplete');
      });
    });
  }

  async function consumePrefetch(session: DshMountSession, entry: RacoonsSessionEntry,
    consumeOptions: { readonly firedNow: boolean;
      readonly safePoint: 'step' | 'turn-end';
      readonly reading?: number | null;
      readonly billed?: boolean;
      readonly blocked?: string | null;
      readonly signal?: AbortSignal }): Promise<{ readonly applied: boolean;
        readonly finished: boolean }> {
    const none = { applied: false, finished: false } as const;
    const prefetch = entry.prefetch ?? null;
    if (prefetch === null) return none;
    if (prefetch.settlement === null) {
      const settlementOf = (): PrefetchSettlement | null => prefetch.settlement;
      const waitAllowed = config.prunePrefetch && consumeOptions.safePoint === 'step'
        && consumeOptions.blocked !== 'fold-holds-t1'
        && (consumeOptions.firedNow || consumeOptions.blocked === 'host-point')
        && config.prunePrefetchWaitMs > 0;
      const abortReasonOf = (): 'aborted' | 'closing' | null =>
        closeAbort.signal.aborted || endingAbortOf(entry.sessionId).signal.aborted ? 'closing'
          : consumeOptions.signal?.aborted === true ? 'aborted' : null;
      let aborted = waitAllowed ? abortReasonOf() : null;
      if (waitAllowed) {
        const wantMs = config.prunePrefetchWaitMs;
        const startedAt = clock.nowMs();
        const waited = aborted === null
          ? await awaitPrefetchWait(prefetch, wantMs, consumeOptions.signal, entry.sessionId)
          : aborted;
        aborted = abortReasonOf()
          ?? (waited === 'aborted' || waited === 'closing' ? waited : null);
        const observed = settlementOf();
        const outcome = aborted !== null ? aborted
          : observed !== null ? observed.status : waited;
        journal('prune-prefetch-wait', { sessionId: entry.sessionId, round: prefetch.round,
          reason: consumeOptions.firedNow ? 'tier-one-fired' : 'host-point',
          wantMs, waitedMs: Math.max(0, clock.nowMs() - startedAt), outcome,
          settledStatus: observed === null ? null : observed.status });
        if (entry.prefetch !== prefetch) return none;
      }
      if (aborted !== null || settlementOf() === null) {
        if (consumeOptions.firedNow) cancelPrefetch(entry, 'tier-one-fired');
        else if (consumeOptions.blocked !== undefined && consumeOptions.blocked !== null) {
          cancelPrefetch(entry, consumeOptions.blocked);
        }
        return none;
      }
    }
    const settlement = prefetch.settlement;
    if (settlement === null) return none;
    const currentReading = consumeOptions.reading === undefined
      ? null : consumeOptions.reading;
    const discard = (reason: string, details: Record<string, unknown> = {},
      retry: 'backoff' | 'never' | 'clear' = 'backoff'): { readonly applied: false;
        readonly finished: false } => {
      if (entry.prefetch !== prefetch) return none;
      entry.prefetch = null;
      entry.prefetchRetryAt = retry === 'backoff'
        ? prefetchRetryPoint(prefetch, currentReading)
        : retry === 'never' ? prefetch.fireAt : null;
      releasePrefetchWindow(entry, prefetch);
      replayPrefetchDiagnostics(prefetch);
      journal('prune-prefetch-discarded', { sessionId: entry.sessionId, round: prefetch.round,
        reason, safePoint: consumeOptions.safePoint, ...details });
      return none;
    };
    const boundaryChanged = (): boolean => entry.windowTokens !== prefetch.windowTokens
      || entry.windowProvider !== prefetch.windowProvider
      || entry.windowModel !== prefetch.windowModel
      || entry.pruneTrigger.barTokens !== prefetch.threshold
      || entry.pruneTrigger.tierLineTokens !== prefetch.tierLineTokens
      || !entry.pruneTrigger.autoEnabled;
    const t1StateBlocked = (): string | null => {
      if (consumeOptions.firedNow) return null;
      const state = entry.pruneTrigger.snapshot();
      if (state.baselinePending || entry.pruneTrigger.t1StoodDown) return 't1-state-changed';
      if (config.tieredCompaction !== null
        && (entry.pruneTrigger.tierTwoQueued || entry.pruneTrigger.tierThreePending)) {
        return 'tier-queue-changed';
      }
      return null;
    };
    // A settled refusal is classified before blocked gates so permanent reasons keep
    // their fire-point retry instead of being masked as a transient block.
    if (settlement.status !== 'ready') {
      const reason = settlement.status === 'refused'
        ? settlement.reason : settlement.message;
      const permanent = settlement.status === 'refused'
        && (reason === 'no-seed' || reason === 'seed-refused'
          || reason === 'not-configured' || reason === 'no-llm-service'
          || reason === 'invalid-timeout');
      return discard(settlement.status, { message: reason },
        permanent ? 'never' : 'backoff');
    }
    // A ready prefetch is already paid for. At a host point or a fired T1 it is
    // consumed instead of discarded, so the hijack path does not ask the model again.
    if (consumeOptions.blocked !== undefined && consumeOptions.blocked !== null) {
      const consumeReady = consumeOptions.firedNow
        || consumeOptions.blocked === 'host-point';
      if (!consumeReady) return discard(consumeOptions.blocked, {}, 'clear');
    }
    if (entry.compactionGeneration !== prefetch.generation) {
      return discard('compaction-generation-changed', {}, 'clear');
    }
    if (entry.pruneRounds !== prefetch.baseRound) {
      return discard('round-changed', {}, 'clear');
    }
    if (boundaryChanged()) {
      return discard('window-or-policy-changed', {}, 'clear');
    }
    if (!consumeOptions.firedNow
      && entry.pruneTrigger.snapshot().lastFireUsage !== prefetch.baseline) {
      return discard('baseline-changed', {}, 'clear');
    }
    const blockedState = t1StateBlocked();
    if (blockedState !== null) return discard(blockedState, {}, 'backoff');
    const outcome = settlement.outcome;
    if (outcome.application === null) {
      return discard('no-application', {}, 'never');
    }
    const application = outcome.application;
    const snapshotMismatch = (snapshot: SessionSnapshot): Record<string, unknown> | null => {
      const snapshotNodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
      const scopeNodes = Array.isArray(snapshot.scopeNodes) ? snapshot.scopeNodes : [];
      if (!nodePrefixIntact(prefetch.nodes, snapshotNodes)
        || !nodePrefixIntact(prefetch.scopeNodes, scopeNodes)) {
        return { detail: 'prefix-moved' };
      }
      const units = new UnitTracker({
        sessionId: entry.sessionId, barBytes: config.barBytes }).units(snapshot);
      const present = new Set(units.map(unit => unit.id));
      const referenced = new Set<string>();
      for (const removal of application.removals) referenced.add(removal.unitId);
      for (const withheld of application.withheld ?? []) referenced.add(withheld.unitId);
      for (const kept of application.kept) referenced.add(kept);
      for (const whole of application.wholeKeeps ?? []) referenced.add(whole.unitId);
      const missing = [...referenced].filter(id => !present.has(id));
      if (missing.length > 0) {
        return { detail: 'unit-missing', missing: missing.length };
      }
      return null;
    };
    if (passRunning.has(entry.sessionId)) return none;
    const passToken = claimPass(entry);
    try {
      if (entry.prefetch !== prefetch) return none;
      if (entry.compactionGeneration !== prefetch.generation) {
        return discard('compaction-generation-changed', {}, 'clear');
      }
      if (entry.pruneRounds !== prefetch.baseRound) {
        return discard('round-changed', {}, 'clear');
      }
      if (boundaryChanged()) {
        return discard('window-or-policy-changed', {}, 'clear');
      }
      if (!consumeOptions.firedNow
        && entry.pruneTrigger.snapshot().lastFireUsage !== prefetch.baseline) {
        return discard('baseline-changed', {}, 'clear');
      }
      const blockedNow = t1StateBlocked();
      if (blockedNow !== null) return discard(blockedNow, {}, 'backoff');
      let currentSnapshot: SessionSnapshot;
      try {
        currentSnapshot = await entry.port.snapshot();
      } catch (error) {
        return discard('snapshot-error', { message: messageOf(error) }, 'backoff');
      }
      if (entry.prefetch !== prefetch) return none;
      const mismatch = snapshotMismatch(currentSnapshot);
      if (mismatch !== null) return discard('surface-changed', mismatch);
      const standdown = await ledgerStanddown(entry);
      if (entry.prefetch !== prefetch) return none;
      if (standdown !== null) {
        return discard('ledger-standdown', { message: standdown });
      }
      if (entry.compactionGeneration !== prefetch.generation) {
        return discard('compaction-generation-changed', {}, 'clear');
      }
      if (entry.pruneRounds !== prefetch.baseRound) {
        return discard('round-changed', {}, 'clear');
      }
      if (boundaryChanged()) {
        return discard('window-or-policy-changed', {}, 'clear');
      }
      if (!consumeOptions.firedNow
        && entry.pruneTrigger.snapshot().lastFireUsage !== prefetch.baseline) {
        return discard('baseline-changed', {}, 'clear');
      }
      const blockedAfter = t1StateBlocked();
      if (blockedAfter !== null) return discard(blockedAfter, {}, 'backoff');
      let postStanddown: SessionSnapshot;
      try {
        postStanddown = await entry.port.snapshot();
      } catch (error) {
        return discard('snapshot-error', { message: messageOf(error) }, 'backoff');
      }
      if (entry.prefetch !== prefetch) return none;
      const mismatchAfter = snapshotMismatch(postStanddown);
      if (mismatchAfter !== null) return discard('surface-changed', mismatchAfter);
      prefetch.applying = true;
      prefetch.applyDone = new Promise<void>(resolve => {
        prefetch.resolveApply = resolve;
      });
      const round = prefetch.round;
      const applyBuffered: { readonly kind: RacoonsJournalKind;
        readonly fields: Record<string, unknown> }[] = [];
      const applyJournal: MountJournal = (kind, fields): void => {
        applyBuffered.push({ kind, fields });
      };
      let applied: Awaited<ReturnType<typeof applyPrunePass>> = null;
      try {
        applied = await applyPrunePass({ sessionId: entry.sessionId, engine: entry.engine,
          application: outcome.application, round, windowTokens: entry.windowTokens,
          journal: applyJournal,
          enforcement: config.enforcement,
          revertHistory: entry.adapter.capabilities.revertHistory,
          refusal: () => entry.port.refusal?.() ?? null });
      } catch (error) {
        applyJournal('prune-apply-error', { sessionId: entry.sessionId, round,
          message: messageOf(error) });
      }
      prefetch.applying = false;
      const target = targets.get(entry.sessionId);
      const generationChanged = entry.compactionGeneration !== prefetch.generation;
      const boundaryNow = boundaryChanged();
      const cancelledDuringApply = prefetch.cancelled;
      const cancelReason = prefetch.cancelReason;
      const triggerUpdated = !generationChanged && !boundaryNow && !cancelledDuringApply;
      if (entry.prefetch === prefetch) entry.prefetch = null;
      entry.prefetchRetryAt = null;
      entry.pruneRounds = round;
      for (const event of prefetch.buffered) journal(event.kind, event.fields);
      for (const event of applyBuffered) journal(event.kind, event.fields);
      if (prefetch.tableAskLeft && !entry.tableAskFired) {
        entry.tableAskFired = true;
        const askTarget = targets.get(entry.sessionId);
        if (askTarget !== undefined) {
          writeTableAskFired(askTarget, true, journal, entry.sessionId);
        }
      }
      const releasedUnitIds: string[] = [];
      if (applied !== null && applied.status === 'applied') {
        collectSettledReceipt(entry, applied.intentId);
        for (const removal of outcome.application.removals) {
          entry.keptUnits.delete(removal.unitId);
          releasedUnitIds.push(removal.unitId);
        }
      }
      entry.billedPromptTokens = null;
      entry.lastAssistantOutputTokens = null;
      const baselineReading = currentReading !== null
        ? Math.max(prefetch.reading, currentReading) : prefetch.reading;
      const baselineBilled = consumeOptions.billed ?? prefetch.readingBilled;
      const tieredLadderOn = config.tieredCompaction !== null
        && config.tieredCompaction.enabled;
      if (triggerUpdated) {
        if (consumeOptions.firedNow) {
          if (tieredLadderOn) entry.pruneTrigger.noteT1Completed();
          else entry.pruneTrigger.notePassCompleted();
        } else if (tieredLadderOn) {
          entry.pruneTrigger.noteT1PrefetchApplied(baselineReading, baselineBilled);
        } else {
          entry.pruneTrigger.notePrefetchPassApplied(baselineReading, baselineBilled);
        }
        entry.latchBaselineScale = baselineBilled ? 'host' : 'local';
        if (baselineBilled) entry.hostReadingSeen = true;
      }
      for (const verdict of outcome.application.withheld ?? []) {
        entry.withheldUnitIds.add(verdict.unitId);
      }
      for (const kept of keptUnitsOfPass(outcome)) {
        entry.keptUnits.set(kept.unitId, kept);
      }
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          triggerStateOf(entry), [...entry.withheldUnitIds],
          [...entry.keptUnits.values()], releasedUnitIds);
      }
      armRebuildHandoffs(entry, outcome);
      const planned = outcome.application.removals.length;
      let finished = true;
      if (planned > 0 && applied === null) finished = false;
      if (applied !== null && applied.status !== 'applied'
        && applied.status !== 'unchanged') finished = false;
      const totals = outcome.attempts?.pass;
      const unsettled = (totals?.finalRefusals ?? 0) + (totals?.deferred ?? 0);
      const landed = applied !== null && applied.status === 'applied' && planned > 0;
      if (outcome.plan.askRows.length > 0 && unsettled > 0 && !landed) finished = false;
      journal('prune-prefetch-applied', { sessionId: entry.sessionId, round,
        safePoint: consumeOptions.safePoint, firedNow: consumeOptions.firedNow,
        reading: prefetch.reading, fireAt: prefetch.fireAt,
        withheld: outcome.application.withheld?.length ?? 0,
        removals: planned,
        appliedStatus: applied === null ? null : applied.status,
        finished,
        triggerUpdated,
        ...(triggerUpdated ? {} : {
          ...(generationChanged ? { generationChanged: true } : {}),
          ...(boundaryNow ? { boundaryChanged: true } : {}),
          ...(cancelledDuringApply
            ? { cancelledDuringApply: true, cancelReason } : {}),
        }) });
      return { applied: true, finished };
    } finally {
      prefetch.applying = false;
      if (entry.prefetch === prefetch) entry.prefetch = null;
      releasePrefetchWindow(entry, prefetch);
      releasePass(entry, passToken);
      const resolveApply = prefetch.resolveApply;
      prefetch.resolveApply = null;
      prefetch.applyDone = null;
      if (resolveApply !== null) resolveApply();
    }
  }

  async function runPrune(session: DshMountSession,
    existing?: RacoonsSessionEntry, signal?: AbortSignal): Promise<RecordOnlyPruneOutcome | null> {
    return (await runPrunePass(session, existing, signal)).outcome;
  }

  async function runPrunePass(session: DshMountSession,
    existing?: RacoonsSessionEntry, signal?: AbortSignal,
    cremateMessageId?: string, autoTieredT1?: boolean, heldByCaller?: boolean): Promise<{
      readonly outcome: RecordOnlyPruneOutcome | null;
      readonly result: CrematePassResult;
    }> {
    const cremate = cremateMessageId === undefined
      ? undefined : takeCremate(session.id, cremateMessageId);
    let passResult: CrematePassResult =
      { status: 'failed', code: 'failed', message: 'the cremation pass did not settle' };
    try {
      const outcome = await runPruneOutcome(session, existing, signal,
        (result) => { passResult = result; }, autoTieredT1, heldByCaller);
      return { outcome, result: passResult };
    } finally {
      settleCremate(cremate, passResult);
    }
  }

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
      const forced = await runPrunePass(session, entry, signal, undefined, true, true);
      pass = forced.result;
    } catch (error) {
      failure = messageOf(error);
    }
    const ok = failure === null && pass?.status === 'finished';
    let postPassReading: number | null = null;
    let postPassSource: 'host' | 'fallback' | null = null;
    if (ok) {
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
      result = { status: 'failed', code: 'no-window', message: '' };
      return result;
    }
    syncPass(entry, session);
    const prefix = mainWire.last(entry.sessionId)?.wire ?? null;
    const snapshot = await entry.port.snapshot();
    const estimate = measureRequest(entry, snapshot, prefix);
    const billed = entry.billedPromptTokens;
    const reading = billed ?? estimate.totalTokens;
    const hostCompaction = options.hostCompaction;
    const hostProbe = hostCompaction === undefined ? {} : {
      probeHostCount: (fallbackReading: number) => hostCompaction(session,
        { reading: fallbackReading, windowTokens }, signal),
    };
    const passToken = reservePass(entry);
    if (passToken === null) {
      journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
        reason: 'pass-running' });
      result = { status: 'failed', code: 'busy',
        message: 'another cremation pass is already running' };
      return result;
    }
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
        runForcedT1: () => runForcedTierOne({ session, entry, ordinals, signal, prefix,
          fallbackWindow: config.contextWindowTokens ?? entry.windowTokens }),
        manual: { label: MANUAL_T2_LABEL },
      });
      const report = outcome.manual;
      if (report === undefined) return result;
      if (report.written) {
        spendFoldedHandoff(entry.sessionId, targets.get(entry.sessionId));
        result = { status: 'folded', postTokens: report.wholeChatTokens,
          savedTokens: report.savedTokens, countSource: report.wholeChatTokensSource };
        return result;
      }
      if (report.tier3 === 'written') {
        result = { status: 'summarized', postTokens: report.wholeChatTokens,
          savedTokens: report.savedTokens,
          countSource: report.wholeChatTokensSource,
          deferredHostReading: billed === null };
        return result;
      }
      result = { status: 'fold-skipped', text: manualFoldSkipText(report) };
      return result;
    } finally {
      releasePass(entry, passToken);
    }
  } finally {
    settleCremate(cremate, result);
  }
}
  async function runPruneOutcome(session: DshMountSession,
    existing: RacoonsSessionEntry | undefined, signal: AbortSignal | undefined,
    note: (result: CrematePassResult) => void,
    autoTieredT1?: boolean, heldByCaller?: boolean): Promise<RecordOnlyPruneOutcome | null> {
    const entry = existing ?? await sessionFor(session.id, session, signal);
    await refreshBoundaryWindow(entry, signal);
    if (entry.windowTokens === null && !entry.windowFallbackJournaled) {
      entry.windowFallbackJournaled = true;
      journal('prune-window-fallback', { sessionId: entry.sessionId,
        t1BarTokens: config.windowlessT1BarTokens,
        escalationTokens: config.windowlessEscalationTokens });
    }
    const pendingApply = entry.prefetch?.applying === true
      ? entry.prefetch.applyDone : null;
    cancelPrefetch(entry, 'synchronous-pass');
    if (pendingApply !== null) await pendingApply;
    entry.prefetchRetryAt = null;
    pruneRequests.delete(session.id);
    const consumed = durableTargetOf(entry.sessionId);
    const captured = capturedTypedRequests.get(entry.sessionId);
    if (consumed !== null && captured !== undefined) {
      const { current, refused } = readTypedPruneRequestTellingRefusal(consumed, journal,
        entry.sessionId);
      if (current !== null && isCapturedTypedRequest(entry.sessionId, current)) {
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
    let card: ReturnType<typeof openAskCard> | null = null;
    let pruneWindowOpen = false;
    let passOutcome: RecordOnlyPruneOutcome | null = null;
    let releasedUnitIds: string[] = [];
    let removalFeedback = cremationRemovalText(0, 0);
    let cardText: { kind: 'success' | 'error'; text: string } =
      { kind: 'error', text: 'the cremation pass did not settle' };
    const passToken = heldByCaller === true ? claimPass(entry) : reservePass(entry);
    if (passToken === null) {
      journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
        reason: 'pass-running' });
      note({ status: 'failed', code: 'busy',
        message: 'another cremation pass is already running' });
      return null;
    }
    try {
      const standdown = await ledgerStanddown(entry);
      if (standdown !== null) {
        journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
          reason: standdown });
        note({ status: 'failed', code: 'ask-refused',
          message: `the pass stood down: ${standdown}` });
        return null;
      }
      card = openAskCard(session);
      const passGeneration = entry.compactionGeneration;
      const passSurface = surfaceStampOf(session);
      entry.pruneWindows += 1;
      pruneWindowOpen = true;
      const outcome: RecordOnlyPruneOutcome = await runRecordOnlyPrune({
          sessionId: entry.sessionId,
          snapshot,
          transcript: entry.port.transcript(),
          scopeTranscript: entry.port.scopeTranscript(),
          round: entry.pruneRounds,
          barBytes: config.barBytes,
          episodeNoNewPathSteps: config.episodeNoNewPathSteps,
          askScope: config.pruneAskScope,
          turns: config.pruneAskTurns,
          withheldUnitIds: entry.withheldUnitIds,
          classes: {
            supersededByReread: config.dedupeSupersededByReread,
            callEcho: config.dedupeCallEcho,
          },
          grammar: config.pruneAskGrammar,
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
          seed: () => surfaceWire(session, entry.sessionId, null),
          journal,
          timeoutMs: config.judgeTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        });
      if (outcome.refusedFor !== null) {
        cardText = { kind: 'error', text: `cremation ask refused: ${outcome.refusedFor}` };
        note({ status: 'failed', code: 'ask-refused',
          message: `cremation ask refused: ${outcome.refusedFor}` });
      } else if (outcome.plan.askRows.length === 0) {
        cardText = { kind: 'success', text: 'cremation pass: no ask was sent' };
      }
      if (entry.compactionGeneration !== passGeneration) {
        cardText = { kind: 'error', text: 'cremation ask refused: compaction-generation-changed' };
        journal('prune-off', { sessionId: entry.sessionId, round: entry.pruneRounds,
          reason: 'compaction-generation-changed', passGeneration,
          compactionGeneration: entry.compactionGeneration });
        note({ status: 'failed', code: 'changed',
          message: 'cremation ask refused: compaction-generation-changed' });
        return null;
      }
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
      passOutcome = outcome;
      const applied = await applyPrunePass({ sessionId: entry.sessionId, engine: entry.engine,
        application: outcome.application, round: outcome.plan.round,
        windowTokens: entry.windowTokens, journal,
        enforcement: config.enforcement,
        revertHistory: entry.adapter.capabilities.revertHistory,
        refusal: () => entry.port.refusal?.() ?? null });
      if (applied !== null && applied.status === 'applied') {
        collectSettledReceipt(entry, applied.intentId);
        for (const removal of outcome.application?.removals ?? []) {
          entry.keptUnits.delete(removal.unitId);
          releasedUnitIds.push(removal.unitId);
        }
      }
      const planned = outcome.application?.removals.length ?? 0;
      const landed = applied !== null && applied.status === 'applied' ? planned : 0;
      const landedBytes = applied !== null && applied.status === 'applied'
        ? applied.removedBytes ?? 0 : 0;
      removalFeedback = cremationRemovalText(landed, landedBytes);
      if (outcome.refusedFor === null) {
        if (planned > 0 && applied === null) {
          note({ status: 'failed', code: 'failed',
            message: 'the apply leg produced no result' });
        } else {
          note({ status: 'finished', removed: landed, bytesRemoved: landedBytes });
        }
      }
      if (outcome.refusedFor === null && outcome.plan.askRows.length > 0) {
        const totals = outcome.attempts?.pass;
        const unsettled = (totals?.finalRefusals ?? 0) + (totals?.deferred ?? 0);
        cardText = unsettled > 0
          ? { kind: 'error', text: 'the model left rows undecided' }
          : { kind: 'success', text: 'cremation ask settled' };
        if (unsettled > 0 && landed === 0) note({ status: 'failed', code: 'ask-refused',
          message: 'the model left rows undecided' });
      }
      if (applied !== null && applied.status !== 'applied' && applied.status !== 'unchanged') {
        const codes = applied.validation?.ok === false
          ? applied.validation.issues.map(issue => String(issue.code)) : [];
        cardText = { kind: 'error', text: `cremation apply ${applied.status}`
          + (codes.length === 0 ? '' : `: ${codes.join(', ')}`) };
        note({ status: 'failed', code: 'failed', message: cardText.text });
      }
      return outcome;
    } catch (error) {
      journal('prune-error', { sessionId: entry.sessionId,
        message: error instanceof Error ? error.message : String(error) });
      cardText = { kind: 'error', text: `cremation pass failed: ${messageOf(error)}` };
      note({ status: 'failed', code: 'failed', message: `cremation pass failed: ${messageOf(error)}` });
      return null;
    } finally {
      releasePass(entry, passToken);
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      const tieredLadderOn = config.tieredCompaction !== null
        && config.tieredCompaction.enabled;
      if (autoTieredT1 === true || tieredLadderOn) {
        entry.pruneTrigger.noteT1Completed();
      } else {
        entry.pruneTrigger.notePassCompleted();
      }
      const target = targets.get(entry.sessionId);
      for (const verdict of passOutcome?.application?.withheld ?? []) {
        entry.withheldUnitIds.add(verdict.unitId);
      }
      for (const kept of keptUnitsOfPass(passOutcome)) {
        entry.keptUnits.set(kept.unitId, kept);
      }
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          triggerStateOf(entry), [...entry.withheldUnitIds],
          [...entry.keptUnits.values()], releasedUnitIds);
      }
      armRebuildHandoffs(entry, passOutcome);
      if (pruneWindowOpen) entry.pruneWindows -= 1;
      flushDeferredCompaction(entry);
      card?.settle(cardText.kind, `${cardText.text}; ${removalFeedback}`);
    }
  }

  function takeAppendRequest(entry: RacoonsSessionEntry): RacoonsApplicationRequest | null {
    const request = entry.takePublication();
    return request !== null && request.application.mode === 'append' ? request : null;
  }

  async function runAtRest(entry: RacoonsSessionEntry, eventId: string,
    reason: 'step' | 'turn-end'): Promise<EngineResult> {
    counters.preSteps += 1;
    const result = reason === 'turn-end'
      ? await entry.engine.process({ kind: 'at-rest', eventId, reason: 'turn-end' })
      : await entry.adapter.onPreStep(eventId);
    journal('at-rest', { sessionId: entry.sessionId, eventId, reason,
      status: result.status, intentId: result.intentId,
      ...(result.reason === undefined ? {} : { applyReason: result.reason }),
      issues: result.validation?.ok === false ? result.validation.issues : [],
    });
    if (result.status === 'applied') collectSettledReceipt(entry, result.intentId);
    return result;
  }

  function collectSettledReceipt(entry: RacoonsSessionEntry, intentId: string | null): void {
    if (intentId === null) return;
    entry.port.settleDurableReceipt(intentId as IntentId);
    const target = targets.get(entry.sessionId);
    if (target !== undefined) {
      removeDurableReceipt(target, intentId, journal, entry.sessionId);
    }
  }

  async function applyForgets(entry: RacoonsSessionEntry): Promise<EngineResult[]> {
    const outcomes: EngineResult[] = [];
    const drained = entry.pendingForgets.splice(0);
    for (const pending of drained) {
      let result: EngineResult;
      try {
        result = await entry.engine.process({ kind: 'forget', eventId: pending.eventId,
          request: pending.request });
      } catch (error) {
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

  function replayOwedAppends(entry: RacoonsSessionEntry): void {
    if (entry.appendsReplayed) return;
    entry.appendsReplayed = true;
    const target = targets.get(entry.sessionId);
    if (target === undefined) return;
    if (entry.forkClearOwed) {
      entry.appendsReplayed = false;
      return;
    }
    const records = readPendingAppendsOrNull(target, journal, entry.sessionId);
    if (records === null) {
      entry.appendsReplayed = false;
      return;
    }
    if (records.length > 0 && entry.pendingAppends.length === 0) {
      entry.pendingAppends.push(replayAppendRequest(records));
    }
  }

  async function runStep(session: DshMountSession,
    ordinals: { turn: number; step: number }, signal?: AbortSignal,
    cremateMessageId?: string, cremateTier: 't1' | 't2' = 't1'): Promise<StepOutcome> {
    const known = sessions.has(session.id);
    const entry = await sessionFor(session.id, session, signal);
    if (known) entry.retryInstallIdentity?.();
    replayOwedAppends(entry);
    await refreshBoundaryWindow(entry, signal, ordinals.turn);
    entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(session, entry);
    entry.hostReservedKnown = hostReservedCompletionTokensKnownOf(session, entry);
    noteHostPoint(entry, hostPointFor(entry), 'documented-defaults');
    applyBoundaryPolicy(entry);
    try { flushAppends(session, entry, config, journal); }
    catch (error) {
      journal('append-publish-failed', { sessionId: entry.sessionId,
        pending: entry.pendingAppends.length,
        message: error instanceof Error ? error.message : String(error) });
    }
    syncPass(entry, session);
    const prefix = mainWire.last(entry.sessionId)?.wire ?? null;
    if (entry.windowTokens === null) {
      const gateRoute = resolveRoute(entry.host);
      if (gateRoute !== null) {
        const stored = modelWindows.get(`${gateRoute.provider}\u0000${gateRoute.model}`);
        if (stored !== undefined) {
          const storedKey = modelDefaultKeyOf(gateRoute, stored);
          applyResolvedWindow(entry, gateRoute, stored, 'host-model-info',
            modelDefaultMaxTokens.get(storedKey) ?? 0, storedKey);
          applyBoundaryPolicy(entry);
        }
      }
    }
    const windowReady = config.contextWindowTokens !== null || entry.windowTokens !== null;
    if (config.tieredCompaction !== null && !windowReady && !hijackWindowJournaled.has(session.id)) {
      hijackWindowJournaled.add(session.id);
      const route = resolveRoute(entry.host);
      journal('tier-hijack-off', { sessionId: entry.sessionId, turn: ordinals.turn,
        step: ordinals.step, reason: 'window-unknown', reading: null, threshold: null,
        source: null, window: null, windowSource: 'unknown',
        provider: route?.provider ?? null, model: route?.model ?? null });
    }
    let duePoint: HostCompactionPoint | null = null;

    const stepKey = `${String(ordinals.turn)}:${String(ordinals.step)}`;
    let tieredOutcome: TieredBoundaryOutcome | null = null;
    let stepHostPoint: HostCompactionPoint | null = null;
    let prefetchReading: number | null = null;
    let prefetchReadingBilled = false;
    const forgets = await applyForgets(entry);
    if (forgets.some(outcome => outcome.status === 'applied')) syncPass(entry, session);
    if (forgets.some(outcome => outcome.status === 'applied'
      && (outcome.removedBytes ?? 0) > 0)) {
      cancelPrefetch(entry, 'surface-dropped');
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
    if (atRest !== null && atRest.status === 'applied' && (atRest.removedBytes ?? 0) > 0) {
      cancelPrefetch(entry, 'surface-dropped');
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      markBaselinePendingAfterDrop(entry);
    }
    const manualTier2Step = cremateTier === 't2' && cremateMessageId !== undefined;
    const tieredGateOff = config.tieredCompaction === null || manualTier2Step ? null
      : !entry.pruneTrigger.autoEnabled ? 'automatic-trigger-off'
      : passRunning.has(session.id) ? 'pass-running'
      : tieredSplicedSteps.get(session.id) === stepKey ? 'step-already-spliced' : null;
    let openLock = config.tieredCompaction !== null && !manualTier2Step
      ? hostCompactionLockOf(session) : null;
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
      } catch {  }
    }
    if (config.tieredCompaction !== null && !manualTier2Step
      && entry.pruneTrigger.autoEnabled
      && !passRunning.has(session.id) && tieredSplicedSteps.get(session.id) !== stepKey) {
      const preSnapshot = await entry.port.snapshot();
      const preEstimate = measureRequest(entry, preSnapshot, prefix);
      if (options.hostCompaction !== undefined && hostCompactionLockOf(session) === null) {
        try {
          stepHostPoint = await options.hostCompaction(session, {
            reading: preEstimate.totalTokens,
            windowTokens: config.contextWindowTokens ?? entry.windowTokens,
          }, signal);
        } catch (error) {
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
      const probePoint = stepHostPoint !== null && stepHostPoint.found
        ? stepHostPoint : null;
      const pointDue = probePoint !== null && probePoint.source === 'host'
        && probePoint.reading >= probePoint.thresholdTokens;
      if (pointDue) duePoint = probePoint;
      const stepHostPointTokens = probePoint !== null && probePoint.source === 'host'
        ? probePoint.thresholdTokens : hostPointFor(entry);
      noteHostPoint(entry, stepHostPointTokens,
      probePoint !== null && probePoint.source === 'host' ? 'host' : 'documented-defaults');
      const forcedBaseline = forceBaselineForFirstHostReading(entry);
      const awaitingHost = latchWaitForHostReading(entry);
      const billed = entry.billedPromptTokens;
      const admittedProbe = (probePoint !== null
        && (probePoint.source === 'fallback' || pointDue)) ? probePoint : null;
      const reading = awaitingHost ? null
        : admittedProbe !== null
          ? Math.max(billed ?? 0, admittedProbe.reading)
          : billed ?? preEstimate.totalTokens;
      prefetchReading = reading;
      const suppliedProbe = reading !== null && admittedProbe !== null
        && admittedProbe.reading > (billed ?? 0) ? admittedProbe : null;
      const readingScale: 'host' | 'local' = suppliedProbe === null
        ? billed !== null || pointDue ? 'host' : 'local'
        : suppliedProbe.source === 'host' ? 'host' : 'local';
      prefetchReadingBilled = readingScale === 'host';
      const readingSource: 'local-estimate' | 'host-probe' | 'host-billed-prompt' =
        suppliedProbe === null
          ? billed !== null ? 'host-billed-prompt' : 'local-estimate'
          : suppliedProbe.source === 'host' ? 'host-probe' : 'local-estimate';
      const windowSource = windowSourceOf(config.contextWindowTokens, entry.windowTokens);
      const passToken = reservePass(entry);
      if (passToken !== null) {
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
          journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
            step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
        } finally {
          releasePass(entry, passToken);
        }
      }
      if (tieredOutcome?.pendingT1 === true && probePoint !== null
        && probePoint.reading >= probePoint.thresholdTokens) {
        hostPointFire = { reading: probePoint.reading,
          thresholdTokens: probePoint.thresholdTokens };
      }
    }
    const snapshotNow = await entry.port.snapshot();
    let estimate = measureRequest(entry, snapshotNow, prefix);
    let crossed = false;
    const pendingT1 = tieredOutcome?.pendingT1 === true;
    let prunePassRan = false;
    let prunePassFinished = false;
    if (config.tieredCompaction === null) {
      const observing = entry.pruneTrigger.autoEnabled;
      const firstHostReading = observing ? forceBaselineForFirstHostReading(entry) : false;
      const awaitingHost = observing && latchWaitForHostReading(entry);
      const reading = observing
        ? awaitingHost ? null : entry.billedPromptTokens ?? estimate.totalTokens : null;
      prefetchReading = reading;
      prefetchReadingBilled = entry.billedPromptTokens !== null;
      const latch = reading === null ? null : entry.pruneTrigger.snapshot();
      crossed = reading !== null
        && entry.pruneTrigger.observe(reading, { billed: entry.billedPromptTokens !== null });
      if (reading !== null) {
        const after = entry.pruneTrigger.snapshot();
        const consumedBaseline = latch !== null && latch.baselinePending && !after.baselinePending;
        noteLatchObservation(entry, { fired: crossed, baseline: consumedBaseline });
        if (consumedBaseline
          || (latch !== null && !latch.belowSinceFire && after.belowSinceFire)) {
          const target = targets.get(entry.sessionId);
          if (target !== undefined) {
            writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
              triggerStateOf(entry));
          }
        }
      }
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
    const pendingCommand = cremateMessageId === undefined
      ? undefined : cremateRequestOf(session.id, cremateMessageId);
    const commandPrune = pendingCommand !== undefined;
    let manualRequested = pruneRequests.has(session.id) || commandPrune;
    let passRunningHere = passRunning.has(session.id);
    let foldHoldsTierOne = !manualRequested
      && entry.pruneTrigger.tierTwoQueued
      && entry.pruneTrigger.stopAutoTriggerNearCompaction;
    let hijackGateOff = config.tieredCompaction === null ? 'tiered-compaction-off'
      : !entry.pruneTrigger.autoEnabled ? 'automatic-trigger-off'
      : !windowReady ? 'window-unknown'
      : passRunning.has(session.id) ? 'pass-running'
      : tieredSplicedSteps.get(session.id) === stepKey ? 'step-already-spliced'
      : cremateMessageId !== undefined ? 'cremate-command-step'
      : retainedPrefixArmApplies(entry) ? 't3-retained-prefix-above-host-point'
      : manualRequested ? 'manual-request' : null;
    let hostHijack = hostPointFire !== null && hijackGateOff === null
      && openLock === null;
    let hijackPointDue = config.tieredCompaction !== null
      && hijackGateOff === null && openLock === null
      && (hostHijack
        || (duePoint !== null && duePoint.reading >= duePoint.thresholdTokens
          && !(duePoint.source === 'fallback' && latchWaitForHostReading(entry)))
        || (stepHostPoint !== null && stepHostPoint.found
          && stepHostPoint.reading >= stepHostPoint.thresholdTokens
          && !(stepHostPoint.source === 'fallback' && latchWaitForHostReading(entry))));
    let prefetchApplied = false;
    let prefetchFinished = false;
    const hadPrefetch = (entry.prefetch ?? null) !== null;
    if (config.prunePrefetch && !passRunningHere) {
      if (manualRequested) {
        cancelPrefetch(entry, 'manual-request');
      } else {
        const consumed = await consumePrefetch(session, entry, {
          firedNow: pendingT1 || crossed,
          safePoint: 'step',
          reading: prefetchReading,
          billed: prefetchReadingBilled,
          blocked: foldHoldsTierOne ? 'fold-holds-t1'
            : hijackPointDue ? 'host-point' : null,
          ...(signal === undefined ? {} : { signal }),
        });
        prefetchApplied = consumed.applied;
        prefetchFinished = consumed.finished;
      }
      if (prefetchApplied) {
        prunePassRan = true;
        prunePassFinished = prefetchFinished;
        const landed = takeAppendRequest(entry);
        if (landed !== null) appendRequest = landed;
        const afterPrefetch = await entry.port.snapshot();
        estimate = measureRequest(entry, afterPrefetch, prefix);
        // Re-read the host point against the post-apply reading instead of
        // carrying a pre-apply probe that may already have been above the line.
        stepHostPoint = null;
        duePoint = null;
        hostPointFire = null;
        if (options.hostCompaction !== undefined && signal?.aborted !== true
          && config.tieredCompaction !== null && !manualTier2Step
          && entry.pruneTrigger.autoEnabled && !passRunning.has(session.id)
          && tieredSplicedSteps.get(session.id) !== stepKey
          && hostCompactionLockOf(session) === null) {
          const refreshedWindow = config.contextWindowTokens !== null
            ? config.contextWindowTokens : entry.windowTokens;
          try {
            const refreshed = await options.hostCompaction(session, {
              reading: estimate.totalTokens, windowTokens: refreshedWindow,
            }, signal);
            if (refreshed.found && refreshed.reading >= refreshed.thresholdTokens) {
              stepHostPoint = refreshed;
              if (refreshed.source === 'host') duePoint = refreshed;
              hostPointFire = { reading: refreshed.reading,
                thresholdTokens: refreshed.thresholdTokens };
            }
          } catch {
            // A failed re-probe leaves the host point cleared for this step.
          }
        }
      } else if (!hadPrefetch && (entry.prefetch ?? null) === null) {
        maybeStartPrefetch({
          session, entry, snapshot: snapshotNow, reading: prefetchReading,
          readingBilled: prefetchReadingBilled, stepKey,
          windowReady, manualRequested, pendingT1, crossed,
          foldHoldsTierOne, hostHijack: hijackPointDue, passRunningHere,
        });
      }
    }
    if (closing || endingAborts.get(session.id)?.signal.aborted === true) {
      throw new RacoonsClosingError(session.id);
    }
    manualRequested = pruneRequests.has(session.id) || commandPrune;
    passRunningHere = passRunning.has(session.id);
    foldHoldsTierOne = !manualRequested && entry.pruneTrigger.tierTwoQueued
      && entry.pruneTrigger.stopAutoTriggerNearCompaction;
    openLock = config.tieredCompaction !== null && !manualTier2Step
      ? hostCompactionLockOf(session) : null;
    hijackGateOff = config.tieredCompaction === null ? 'tiered-compaction-off'
      : !entry.pruneTrigger.autoEnabled ? 'automatic-trigger-off'
      : !windowReady ? 'window-unknown'
      : passRunning.has(session.id) ? 'pass-running'
      : tieredSplicedSteps.get(session.id) === stepKey ? 'step-already-spliced'
      : cremateMessageId !== undefined ? 'cremate-command-step'
      : retainedPrefixArmApplies(entry) ? 't3-retained-prefix-above-host-point'
      : manualRequested ? 'manual-request' : null;
    hostHijack = hostPointFire !== null && hijackGateOff === null && openLock === null;
    hijackPointDue = config.tieredCompaction !== null && hijackGateOff === null
      && openLock === null
      && (hostHijack
        || (duePoint !== null && duePoint.reading >= duePoint.thresholdTokens
          && !(duePoint.source === 'fallback' && latchWaitForHostReading(entry)))
        || (stepHostPoint !== null && stepHostPoint.found
          && stepHostPoint.reading >= stepHostPoint.thresholdTokens
          && !(stepHostPoint.source === 'fallback' && latchWaitForHostReading(entry))));
    if (!passRunningHere && cremateTier === 't2' && commandPrune
      && cremateMessageId !== undefined) {
      try {
        await runManualTier2(session, entry,
          { turn: ordinals.turn, step: ordinals.step }, signal, cremateMessageId);
      } catch (error) {
        cancelCremate(entry.sessionId, cremateMessageId,
          `cremation fold failed: ${messageOf(error)}`);
        journal('prune-error', { sessionId: entry.sessionId,
          message: error instanceof Error ? error.message : String(error) });
      }
      const afterFold = await entry.port.snapshot();
      estimate = measureRequest(entry, afterFold, prefix);
    } else if (!passRunningHere && !foldHoldsTierOne
      && !hostHijack && !prefetchApplied
      && (pruneRequests.has(session.id) || crossed || pendingT1 || commandPrune)) {
      prunePassRan = true;
      try {
        const pass = await runPrunePass(session, entry, signal, cremateMessageId, pendingT1);
        prunePassFinished = pass.result.status === 'finished';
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
      cancelCremate(session.id, pendingCommand.messageId,
        'a cremation pass is already running', 'busy');
      journal('prune-requested', { sessionId: session.id, seq: undefined,
        source: 'command', messageId: pendingCommand.messageId,
        commandId: pendingCommand.commandId, busy: true });
    }
    if (config.tieredCompaction !== null && entry.pruneTrigger.autoEnabled
      && entry.pruneTrigger.tierThreePending
      && !passRunning.has(session.id) && tieredSplicedSteps.get(session.id) !== stepKey
      && cremateMessageId === undefined && !manualRequested
      && !retainedPrefixArmApplies(entry)) {
      const measured = entry.pruneTrigger.snapshot().lastFireUsage;
      if (measured !== null) {
        cancelPrefetch(entry, 'compaction-spliced');
        entry.prefetchRetryAt = null;
        const passToken = reservePass(entry);
        if (passToken !== null) {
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
              cancelPrefetch(entry, 'compaction-spliced');
              spendFoldedHandoff(entry.sessionId, targets.get(entry.sessionId));
              tieredSplicedSteps.set(session.id, stepKey);
              estimate = outcome.estimate;
            }
          } catch (error) {
            journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
              step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
          } finally {
            releasePass(entry, passToken);
          }
        }
      }
    }
    const windowSource = windowSourceOf(config.contextWindowTokens, entry.windowTokens)
      ?? 'unknown';
    if (hijackGateOff !== null && duePoint !== null) {
      journal('tier-hijack-off', { sessionId: entry.sessionId, turn: ordinals.turn,
        step: ordinals.step, stepKey, reason: hijackGateOff, reading: duePoint.reading,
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
      const fallbackReading = pointReadingOf(
        entry.billedPromptTokens, entry.lastAssistantOutputTokens, estimate.totalTokens);
      const lockSeq = hostCompactionLockOf(session);
      const lockHeld = lockSeq !== null;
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
      if (!lockHeld && hostPointFire !== null && fallbackWindow !== null
        && !(point.found && point.reading >= point.thresholdTokens)) {
        point = { found: true, reading: hostPointFire.reading,
          thresholdTokens: hostPointFire.thresholdTokens,
          windowTokens: fallbackWindow, source: 'fallback',
          reason: 'host-point-reached' };
      }
      let prunerPrice: HostCompactionPoint | null = null;
      if (point.found && point.reading >= point.thresholdTokens) {
        const hostToolResultPruner = options.hostToolResultPrunerOf?.(session.id)
          ?? options.hostToolResultPruner;
        if (hostToolResultPruner !== undefined) {
          let prunerError: string | null = null;
          try {
            await hostToolResultPruner.pruneSession(session);
            let localReading = fallbackReading;
            try {
              const after = await entry.port.snapshot();
              localReading = measureRequest(entry, after, prefix).totalTokens;
            } catch {  }
            const remeasured = options.hostCompaction === undefined ? null
              : await options.hostCompaction(session,
                { reading: localReading, windowTokens: fallbackWindow }, signal);
            if (remeasured !== null && remeasured.found) {
              point = remeasured;
              prunerPrice = remeasured;
            }
          } catch (error) {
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
      } else if (!point.found) {
        if (!hijackFallbackJournaled.has(session.id)) {
          hijackFallbackJournaled.add(session.id);
          journal('tier-hijack-fallback', { sessionId: entry.sessionId,
            turn: ordinals.turn, step: ordinals.step, reason: point.reason });
        }
      } else if (
        point.reading >= point.thresholdTokens
        && !(point.source === 'fallback' && latchWaitForHostReading(entry))
      ) {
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
        const hostCompaction = options.hostCompaction;
        const hostProbe = hostCompaction === undefined ? {} : {
          probeHostCount: (fallbackReading: number) => hostCompaction(session,
            { reading: fallbackReading, windowTokens: fallbackWindow }, signal),
        };
        cancelPrefetch(entry, 'host-point');
        const passToken = reservePass(entry);
        if (passToken !== null) {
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
              timeoutMs: config.judgeTimeoutMs,
              ...(signal === undefined ? {} : { signal }),
              hijack,
              ...(prunePassFinished ? { t1PassFinished: true } : {}),
              ...(prunePassRan ? {} : {
                runForcedT1: () => runForcedTierOne({
                  session, entry, ordinals, signal, prefix, fallbackWindow,
                }),
              }),
            });
            if (outcome.spliced) {
              cancelPrefetch(entry, 'compaction-spliced');
              tieredSplicedSteps.set(session.id, stepKey);
              estimate = outcome.estimate;
            }
          } catch (error) {
            journal('prune-error', { sessionId: entry.sessionId, turn: ordinals.turn,
              step: ordinals.step, message: error instanceof Error ? error.message : String(error) });
          } finally {
            releasePass(entry, passToken);
          }
        }
      }
    }
    return { entry, atRest, appendRequest };
  }

  async function runTurnEnd(session: DshMountSession, turn: number): Promise<TurnEndOutcome> {
    const known = sessions.has(session.id);
    const entry = await sessionFor(session.id, session);
    if (known) entry.retryInstallIdentity?.();
    replayOwedAppends(entry);
    await refreshBoundaryWindow(entry, undefined, turn);
    try { flushAppends(session, entry, config, journal); }
    catch (error) {
      journal('append-publish-failed', { sessionId: entry.sessionId,
        pending: entry.pendingAppends.length,
        message: error instanceof Error ? error.message : String(error) });
    }
    syncPass(entry, session, { completedThroughTurnOrdinal: Number(turn) });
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
    if ((atRest !== null && atRest.status === 'applied' && (atRest.removedBytes ?? 0) > 0)
      || forgets.some(outcome => outcome.status === 'applied'
        && (outcome.removedBytes ?? 0) > 0)) {
      cancelPrefetch(entry, 'surface-dropped');
      entry.billedPromptTokens = null;

      entry.lastAssistantOutputTokens = null;
      markBaselinePendingAfterDrop(entry);
    }
    if (config.prunePrefetch && (entry.prefetch ?? null) !== null) {
      const consumed = await consumePrefetch(session, entry, {
        firedNow: false, safePoint: 'turn-end',
        reading: entry.billedPromptTokens,
        billed: entry.billedPromptTokens !== null,
      });
      if (consumed.applied) {
        syncPass(entry, session, { completedThroughTurnOrdinal: Number(turn) });
        const landed = takeAppendRequest(entry);
        if (landed !== null) appendRequest = landed;
      }
    }
    measureRequest(entry, await entry.port.snapshot(),
      mainWire.last(entry.sessionId)?.wire ?? null);
    return { entry, atRest, appendRequest };
  }

  function clearEndedTypedRequest(sessionId: string): void {
    const ended = durableTargetOf(sessionId);
    if (ended !== null) {
      const { current, refused } = readTypedPruneRequestTellingRefusal(ended, journal, sessionId);
      const dir = normalizeMountRoot(dirname(ended.databasePath));
      if (current !== null && endingCondemnsRecord(sessionId, dir, current)) {
        if (!writeTypedPruneRequest(ended, null, journal, sessionId)) {
          oweTypedClear(sessionId, ended, current);
        }
      } else if (current === null && refused) {
        oweUnreadTypedClear(sessionId, ended);
      }
    }
    pruneRequests.delete(sessionId);
    capturedTypedRequests.delete(sessionId);
  }

  async function releaseSession(sessionId: string): Promise<boolean> {
    retryOwedTypedClears(sessionId);
    const entry = sessions.get(sessionId);
    if (entry !== undefined) {
      cancelPrefetch(entry, 'session-evicted');
      const pendingApply = entry.prefetch?.applying === true
        ? entry.prefetch.applyDone : null;
      if (pendingApply !== null) await pendingApply.catch(() => {});
      const completions = entry.prefetchCompletions;
      if (completions !== undefined && completions.size > 0) {
        await Promise.allSettled([...completions]);
      }
      sessions.delete(sessionId);
      evictSessionState(sessionId);
      if (entry.ownedLedger) await entry.ledger.close().catch(() => {});
    } else {
      evictSessionState(sessionId);
    }
    return entry !== undefined;
  }

  function evictSessionState(sessionId: string): void {
    calls.delete(sessionId);
    targets.delete(sessionId);
    if (pruneRequests.has(sessionId)) capturedTypedRequests.delete(sessionId);
    pruneRequests.delete(sessionId);
    tieredSplicedSteps.delete(sessionId);
    hijackFallbackJournaled.delete(sessionId);
  hijackWindowJournaled.delete(sessionId);
  hijackLockJournaled.delete(sessionId);
    abandonCremateWaits(sessionId, 'the session was released before the cremation pass ran');
    mainWire.evict(sessionId);
    openFailures.delete(sessionId);
    unavailable.delete(sessionId);
    planned.delete(sessionId);
    endingAborts.delete(sessionId);
  }

  function observedSessionIds(): string[] {
    return [...new Set([...sessions.keys(), ...calls.keys(),
      ...targets.keys(), ...pruneRequests, ...capturedTypedRequests.keys(),
      ...cremateRequests.keys(), ...openFailures.keys(), ...unavailable, ...planned,
      ...mainWire.sessionIds(),
      ...[...owedTypedClears.values()].map((owed) => owed.sessionId)])];
  }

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

  function runToolWork<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (closing) throw new RacoonsClosingError(sessionId);
    return trackBoundary(sessionId, work);
  }

  async function drainBoundaries(sessionId: string): Promise<void> {
    for (;;) {
      const inFlight = boundaries.get(sessionId);
      if (inFlight === undefined) return;
      const pending = [...inFlight];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async function drainAllBoundaries(): Promise<void> {
    for (;;) {
      const pending = [...boundaries.values()].flatMap((inFlight) => [...inFlight]);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async function drainEndings(): Promise<void> {
    for (;;) {
      const pending = [...endings.values()]
        .flatMap((live) => [...live].map((ending) => ending.promise));
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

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

  async function drainOtherEndings(sessionId: string, own: SessionEnding): Promise<void> {
    for (;;) {
      const pending = [...(endings.get(sessionId) ?? [])]
        .filter((ending) => ending !== own)
        .map((ending) => ending.promise);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  function endSession(session: DshMountSession,
    reason: 'session/end' | 'agent/disposed' | 'session/disposed' = 'session/end'): Promise<void> {
    const current = sessions.get(session.id);
    const inFlight = endings.get(session.id);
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
      clearEndedTypedRequest(session.id);
      endingAborts.get(session.id)?.abort();
      await drainBoundaries(session.id);
      const entry = sessions.get(session.id);
      if (entry === undefined) {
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
      safeWarn(`session end (${reason}) for ${session.id}: ${messageOf(error)}`);
    }).finally(settle);
    registration.promise = work;
    live.add(registration);
    endings.set(session.id, live);
    return work;
  }

  function adoptConfig(next: ResolvedRacoonsConfig): { changed: boolean; window: number | null } {
    const from = config.contextWindowTokens;
    const to = next.contextWindowTokens;
    if (from === to) return { changed: false, window: to };
    config = { ...config, contextWindowTokens: to };
    for (const entry of sessions.values()) {
      if (to === null && entry.windowTokens === null) continue;
      cancelPrefetch(entry, 'window-changed');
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
      if (to === null) takeStoredWindow(entry);
    }
    return { changed: true, window: to };
  }

  return { sessions, storageRoot: storage.root ?? null, counters, observedSessionIds, sessionFor,
    adoptConfig,
    get configWindowTokens(): number | null { return config.contextWindowTokens; },
    syncTranscript, observe, requestPrune,
    readSessionPolicy, readSessionPolicyForWindow, writeSessionPolicy, settingsResetsFor,
    readDefaults, readModelSettings: readModelSettingsRecord,
    modelWindows, storedWindowOf, storedCompletionDefaultOf,
    applySessionPolicyNow: (sessionId: string) => {
      const entry = sessions.get(sessionId);
      if (entry === undefined) return;
      cancelPrefetch(entry, 'policy-changed');
      if (takeStoredWindow(entry) && entry.host !== null) {
        entry.hostReservedCompletionTokens = hostReservedCompletionTokensOf(entry.host, entry);
        entry.hostReservedKnown = hostReservedCompletionTokensKnownOf(entry.host, entry);
        if (entry.hostPointSource !== 'host') {
          noteHostPoint(entry, hostPointFor(entry), 'documented-defaults');
        }
      }
      applyBoundaryPolicy(entry);
    },
    beginCremate, claimCremate, cancelCremate, abandonCremateWaits,
    observeWire,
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
      closing = true;
      closeAbort.abort();
      typedRequests.releaseLiveCaptures();
      for (const sessionId of [...sessions.keys()]) flushOwed(sessionId);
      await drainAllBoundaries();
      await drainEndings();
      for (const sessionId of observedSessionIds()) {
        flushOwed(sessionId);
        await releaseSession(sessionId);
      }
      await drainEndings();
    } };
}

export function flushAppends(session: DshMountSession, entry: RacoonsSessionEntry,
  config: ResolvedRacoonsConfig, journal?: MountJournal): DshMountEvent[] {
  const events: DshMountEvent[] = [];
  let drained = false;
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

function poisonAppendCodeOf(request: RacoonsApplicationRequest): string | null {
  for (const record of request.application.appendRecords) {
    if (typeof record.recordId !== 'string' || record.recordId.length === 0) {
      return 'append-record-no-id';
    }
    if (!(record.bytes instanceof Uint8Array)) return 'append-record-invalid-bytes';
  }
  return null;
}

function permanentAppendCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const value = error as { readonly permanent?: unknown; readonly code?: unknown };
  const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : null;
  if (value.permanent === true) return code ?? 'append-publish-permanent';
  return code !== null && PERMANENT_APPEND_CODES.has(code) ? code : null;
}

const PERMANENT_APPEND_CODES: ReadonlySet<string> = new Set([
  'unsupported', 'invalid-argument', 'invalid-record',
]);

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

function durableForgetOf(decision: DshForgetScheduled): DurableForget {
  return { eventId: decision.eventId, unitId: decision.unitId,
    source: decision.request.source, label: decision.request.label,
    ranges: decision.ranges.map(range => ({ ...range })) };
}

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

async function settlePreparedIntents(params: {
  readonly sessionId: string;
  readonly ledger: Ledger;
  readonly receipts: readonly ApplyReceipt[];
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
      journal('prepared-settle-error', { sessionId, fact: 'abandoned-write', intentId,
        message: messageOf(error) });
    }
  }
}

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

function forgetFromDurable(record: DurableForget): DshForgetScheduled {
  return { status: 'scheduled', eventId: record.eventId as EventId,
    unitId: record.unitId as UnitId,
    request: { source: record.source,
      ranges: record.ranges.map(range => ({ ...range })), label: record.label },
    ranges: record.ranges.map(range => ({ ...range })) };
}

function replayAppendRequest(records: readonly DurableAppendRecord[]): RacoonsApplicationRequest {
  const request = { application: { mode: 'append',
    appendRecords: records.map(record => ({ recordId: record.recordId,
      bytes: new Uint8Array(Buffer.from(record.bytesBase64, 'base64')) })) } };
  return request as unknown as RacoonsApplicationRequest;
}

export function publishAppend(session: DshMountSession, request: RacoonsApplicationRequest,
  config: ResolvedRacoonsConfig): DshMountEvent[] {
  const landed = new Set<string>();
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'user/message') continue;
    const data = isRecord(event.data) ? event.data : {};
    const source = isRecord(data['source']) ? data['source'] : {};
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

export function singleLiveSession(ctx: DshMountContext): DshMountSession | undefined {
  const store = ctx.sessions;
  if (store === undefined || typeof store.list !== 'function') return undefined;
  const live = store.list();
  return live.length === 1 ? live[0] : undefined;
}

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

function sessionError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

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
    void whenIdle.call(agent).then(() => {
      for (const message of restored) {
        try { followup.call(agent, message); }
        catch {  }
      }
    }, () => {  });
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

function liveAgentOf(ctx: DshMountContext, seenAgents: ReadonlyMap<string, unknown>,
  sessionId: string): unknown {
  const current = seenAgents.get(sessionId);
  if (current !== undefined) return current;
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
      } catch {  }
    }
  }
  return undefined;
}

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

function liveSessionCount(ctx: DshMountContext, mount: RacoonsMount): number {
  const store = ctx.sessions;
  if (store !== undefined && typeof store.list === 'function') return store.list().length;
  return mount.sessions.size;
}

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

function liveTurnEndSessions(mount: RacoonsMount, ctx: DshMountContext): DshMountSession[] {
  const store = ctx.sessions;
  if (store !== undefined && typeof store.list === 'function') return [...store.list()];
  const out: DshMountSession[] = [];
  for (const entry of mount.sessions.values()) if (entry.host !== null) out.push(entry.host);
  return out;
}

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

export function registerPluginTools(host: DshToolHost, sources: DshToolSources): () => void {
  const registrations = createDshTools(sources);
  const registered: (() => void)[] = [];
  try {
    for (const tool of registrations) {
      registered.push(host.register(hostTool(tool) as never));
    }
  } catch (error) {
    for (const unregister of registered.reverse()) {
      try { unregister(); } catch {  }
    }
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const unregister of registered.reverse()) {
      try { unregister(); } catch {  }
    }
  };
}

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

function hostTool(tool: DshToolRegistration): DshHostTool {
  return {
    name: tool.spec.name,
    description: tool.spec.description,
    parameters: tool.spec.parameters,
    output: {
      schema: {},
      render: (_args: unknown, value: unknown): unknown => tool.spec.name === 'forget'
        ? [{ type: 'text', text: forgetAnswerText(value) }] : recallAnswerBlocks(value),
    },
    execute: async (args: unknown, context?: unknown): Promise<unknown> =>
      tool.execute(args, context),
  };
}

function recallBodyText(value: unknown): string {
  if (!isRecord(value)) return '';
  if (typeof value['text'] === 'string') return value['text'];
  const parts = value['parts'];
  if (!Array.isArray(parts) || parts.length === 0) return '';
  return JSON.stringify({ recallId: value['recallId'], text: null,
    byteLength: value['byteLength'], parts });
}

function recallCoverageText(covering: DshRecallCovering): string {
  return '[cremator-coverage v1] the unit this recall id names is inside the span a durable '
    + `${covering.kind} covers (record ${covering.recordId}). The archived bytes are returned `
    + 'unchanged; coverage narrows the restorability guarantee, never the recall path.';
}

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

export function recallAnswerBlocks(value: unknown): readonly {
  readonly type: 'text'; readonly text: string }[] {
  const body = { type: 'text' as const, text: recallBodyText(value) };
  const covering = recallCoveringOfValue(value);
  return covering === null ? [body]
    : [body, { type: 'text', text: recallCoverageText(covering) }];
}

interface ActivePluginMount {
  readonly mount: RacoonsMount;
  readonly config: ResolvedRacoonsConfig;
  shares: number;
  command?: CommandSurfaceState;
}

interface CommandSurfaceState {
  readonly commands: readonly DshCommand[];
  unregister?: (() => void)[] | undefined;
}

function disposeCommandSurface(surface: CommandSurfaceState | undefined): void {
  if (surface === undefined) return;
  const dispose = surface.unregister;
  surface.unregister = undefined;
  if (dispose === undefined) return;
  for (const entry of dispose) {
    try { entry(); } catch {  }
  }
}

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

const activePluginMounts = new Map<string, ActivePluginMount>();

function pluginApplyKey(storage: { databasePath: string; root?: string },
  profile: string | null): string | null {
  if (storage.databasePath === ':memory:') return null;
  const root = storage.root === undefined ? storage.databasePath : normalizeMountRoot(storage.root);
  return profile === null ? root : `${root}\u0000profile:${profile}`;
}

function pluginProfileKey(ctx: DshMountContext): string | null {
  try {
    const info = ctx.get?.('profileContext');
    if (!isRecord(info)) return null;
    for (const field of ['dir', 'name'] as const) {
      const value = info[field];
      if (typeof value === 'string' && value !== '') return value;
    }
  } catch {  }
  return null;
}


interface RebuildLogRead {
  readonly nodes: readonly RebuildNode[];
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly headerEvents: ReadonlyMap<number, RebuildHeaderEvent>;
  readonly programmaticCallIds: ReadonlySet<string>;
  readonly imageOffloadSeqs: ReadonlySet<number>;
  readonly compactionsOpen: number;
}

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

function compactionServiceOf(ctx: DshMountContext, agent: unknown,
  name: 'compaction' | 'toolResultPruner'): unknown {
  if (agent !== undefined) {
    try {
      const presets = ctx.get?.('agentPresets');
      if (isRecord(presets) && typeof presets['serviceFor'] === 'function') {
        const scoped: unknown = presets['serviceFor'](agent, name);
        if (scoped != null) return scoped;
      }
    } catch {  }
  }
  return ctx.get?.(name);
}

export function createHostCompactionProbe(ctx: DshMountContext, llm: DshLlmService | undefined,
  storedWindowOf?: (provider: string, model: string) => number | null,
  storedDefaultMaxTokensOf?: (provider: string, model: string) => number | null,
  seenAgents: ReadonlyMap<string, unknown> = new Map()):
  (session: DshMountSession, fallback: HostCompactionFallback,
    signal?: AbortSignal) => Promise<HostCompactionPoint> {
  return async (session, fallback, signal) => {
    let reason: string | null = null;
    let reserved = 0;
    try {
      const header = session.requestHeader?.();
      const config = isRecord(header?.config) ? header.config : {};
      const route = header === undefined ? null : providerModelOfHeader(config, header);
      const maxTokens = config['maxTokens'];
      reserved = typeof maxTokens === 'number' ? maxTokens : route === null
        ? 0 : storedDefaultMaxTokensOf?.(route.provider, route.model) ?? 0;
      const meter = ctx.get?.('tokenMeter');
      const agent = liveAgentOf(ctx, seenAgents, session.id);
      const compactor = compactionServiceOf(ctx, agent, 'compaction');
      if (meter === undefined || !isRecord(meter) || typeof meter['measure'] !== 'function') {
        reason = 'no-host-meter';
      } else if (compactor === undefined || !isRecord(compactor)
        || !isRecord(compactor['config'])) {
        reason = 'no-host-compaction-config';
      } else if (header === undefined) {
        reason = 'no-request-header';
      } else {
        if (route === null) {
          reason = 'no-host-route';
        } else if (storedWindowOf === undefined && llm?.resolveModelInfo === undefined) {
          reason = 'no-host-model-info';
        } else {
          const { provider, model } = route;
          const windowTokens = storedWindowOf === undefined ? null : storedWindowOf(provider, model);
          if (windowTokens === null) {
            return { found: false, reason: 'host-window-unknown' };
          }
          const policy = hostCompactionPolicyOf(compactor['config'], provider, model);
          if (policy === null) {
            reason = 'no-host-threshold-config';
          } else {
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
    const threshold = hostPointOf({ windowTokens, reservedCompletionTokens: reserved });
    if (threshold === null) {
      return { found: false, reason: `${reason ?? 'host-unreachable'}+host-threshold-unreachable` };
    }
    return { found: true, reading, thresholdTokens: threshold, windowTokens,
      source: 'fallback', reason: reason ?? 'host-unreachable' };
  };
}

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
      return storedWindowOf === undefined ? null : storedWindowOf(route.provider, route.model);
    } catch {
      return null;
    }
  };
}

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

function rebuildHostSessionOf(session: DshMountSession): RebuildHostSession {
  return {
    surfaceNodes: () => [...(session.surface?.nodes ?? [])],
    append: (type: Parameters<DshMountSession['append']>[0], data: unknown,
      intent?: RebuildAppendIntent) =>
      session.append(type, data, intent === undefined ? undefined : intent as Record<string, unknown>),
  };
}

function rebuildCommitInput(session: DshMountSession, facts: {
  readonly turn: number;
  readonly step: number;
  readonly signal?: AbortSignal;
  readonly handoff: RebuildHandoff;
  readonly readers?: HostRebuildReaders;
  readonly estimateMessage: ((message: unknown) => number) | null;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  readonly ledger?: RebuildLedgerHooks;
}, log: RebuildLogRead, flush: () => Promise<void>): RebuildCommitInput {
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
    for (const verdict of outcome.withheld) {
      journal('rebuild-withheld', { sessionId, turn, step, unitId: verdict.unitId,
        unitKind: verdict.unitKind, action: verdict.action, reason: outcome.reason });
    }
  }
  if (outcome.kind === 'no-plan') {
    journal('rebuild-no-plan', { sessionId, turn, step,
      withheld: result.withheld.length,
      kinds: [...new Set(result.withheld.map((verdict) => verdict.kind))] });
  }
  if (outcome.kind === 'aborted') {
    journal('rebuild-skipped', { sessionId, turn, step, reason: 'aborted' });
  }
  return null;
}

function notePlannedCopies(entry: RacoonsSessionEntry, landed: readonly RebuildLandedRow[],
  copies: readonly PlannedCopy[]): void {
  for (const row of landed) {
    const copy = row.index >= COPY_ROW_OFFSET ? copies[row.index - COPY_ROW_OFFSET] : undefined;
    if (copy === undefined) continue;
    entry.copyOriginBySeq.set(row.seq, copy.kind === 'tool-call' ? copy.callSeq : copy.seq);
  }
}

function forgetUnlandedCopies(entry: RacoonsSessionEntry, predicted: readonly number[],
  appended: ReadonlySet<number>): void {
  for (const seq of predicted) {
    if (!appended.has(seq)) entry.copyOriginBySeq.delete(seq);
  }
}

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

function noteRepairedCopies(entry: RacoonsSessionEntry, landed: readonly RebuildLandedRow[],
  rows: readonly RebuildPlannedRowRecord[]): void {
  for (const row of landed) {
    const origin = rows[row.index]?.originSeq;
    if (row.index >= COPY_ROW_OFFSET && origin !== undefined && origin !== null) {
      entry.copyOriginBySeq.set(row.seq, origin);
    }
  }
}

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

function releaseAppliedVerdicts(entry: RacoonsSessionEntry, target: ResolvedRacoonsStorage | null,
  journal: MountJournal, sessionId: string, unitIds: readonly string[]): void {
  if (unitIds.length === 0) return;
  for (const unitId of unitIds) {
    entry.withheldUnitIds.delete(unitId);
    entry.keptUnits.delete(unitId);
  }
  if (target !== null) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId,
      undefined, [...entry.withheldUnitIds], [...entry.keptUnits.values()], unitIds);
  }
}

interface MountWebRoutes {
  holders: number;
  disposers: (() => void)[];
  registered: boolean;
}

const mountWebRoutes = new WeakMap<RacoonsMount, MountWebRoutes>();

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
      try { dispose(); } catch {  }
    }
  };
}

interface MountToolHolder {
  readonly scope: DshMountContext;
  released: boolean;
}

interface MountToolHooks {
  readonly register: () => () => void;
  readonly registered: () => void;
  readonly shared: () => void;
  readonly holderReleased: (remaining: number) => void;
  readonly error: (error: unknown) => void;
}

interface MountTools {
  readonly toolHost: DshToolHost;
  readonly holders: MountToolHolder[];
  owner: MountToolHolder | null;
  unregister: (() => void) | null;
  hooks: MountToolHooks | null;
}

const mountTools = new WeakMap<RacoonsMount, MountTools>();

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
      shared.owner = shared.holders[0] ?? null;
      shared.hooks?.holderReleased(remaining);
    }
    if (remaining > 0) return;
    mountTools.delete(mount);
    if (shared.unregister === null) return;
    const unregister = shared.unregister;
    shared.unregister = null;
    shared.owner = null;
    try { unregister(); } catch {  }
  };
}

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
    Config: racoonsConfigSchema,
    async apply(ctx, rawConfig) {
      const warn = (message: string): void => {
        try { ctx.logger?.warn?.(`racoons: ${message}`); } catch {  }
      };
      const hostConfig = { ...options.config, ...rawConfig };
      warnConfigSpellings(hostConfig, warn);
      const rawDefaults: unknown =
        (hostConfig as Readonly<Record<string, unknown>>)[SESSION_DEFAULTS_CONFIG_KEY];
      const readDefaults = createSessionDefaultsReader(rawDefaults, warn);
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
      const repairDefaults = async (): Promise<readonly string[]> => {
        const repaired = repairSessionDefaults(rawDefaults);
        if (repaired.resets.length === 0) return [];
        try {
          await saveSessionDefaults(repaired.stored);
        } catch (error) {
          warn(`could not reset the session defaults: ${messageOf(error)}`);
          return [];
        }
        return repaired.resets.map(reset => reset.message);
      };
      const rawModelSettings: unknown =
        (hostConfig as Readonly<Record<string, unknown>>)[MODEL_SETTINGS_CONFIG_KEY];
      const readModelSettingsRecord = createModelSettingsReader(rawModelSettings, warn);
      const subagentParents = new Map<string, string>();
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
      const config = resolvePluginConfig(hostConfig);
      const storage = resolveStorage(options.storage, config.crematorStorageRoot);
      const journalSink = options.journal
        ?? (storage.root === undefined ? undefined : createSessionJournalSink(storage.root));
      const registryKey = pluginApplyKey(storage, pluginProfileKey(ctx));
      const joined = registryKey === null ? undefined : activePluginMounts.get(registryKey);
      const ledgerSource = options.openLedger !== undefined ? 'host'
        : storage.databasePath === ':memory:' ? 'memory' : 'durable';
      const llm = ctx.llm ?? undefined;
      if (llm?.listProviders !== undefined) {
        void listModelKeys().catch((error: unknown) => {
          warn('the model list could not be read at the mount: ' + String(error));
        });
      }
      const hostBase = options.rebuildHostBase ?? process.argv[1] ?? '';
      const cachedHostMeter = loadHostRebuildMeter(hostBase);
      const seenAgents = new Map<string, unknown>();
      const hostCompaction = createHostCompactionProbe(ctx, llm,
        (provider, model) => mount.storedWindowOf(provider, model),
        (provider, model) => mount.storedCompletionDefaultOf(provider, model),
        seenAgents);
      const hostToolResultPrunerOf = (sessionId: string): DshToolResultPruner | undefined => {
        const agent = liveAgentOf(ctx, seenAgents, sessionId);
        const hostPruner = compactionServiceOf(ctx, agent, 'toolResultPruner');
        return isRecord(hostPruner) && typeof hostPruner['pruneSession'] === 'function'
          ? hostPruner as unknown as DshToolResultPruner : undefined;
      };
      const flushSession = ctx.sessions?.flush !== undefined
        ? async (session: DshMountSession): Promise<void> => {
          await ctx.sessions?.flush?.(session);
        }
        : undefined;
      const wiringJournal: MountJournal = (kind, fields): void => {
        const emit = journalSink;
        if (emit === undefined) return;
        try { emit(Object.freeze({ ...fields, kind, atMs: nowMs() }) as RacoonsJournalRecord); }
        catch {  }
      };
      let mount: RacoonsMount;
      let wiringConfig: ResolvedRacoonsConfig;
      if (joined !== undefined) {
        joined.shares += 1;
        mount = joined.mount;
        wiringConfig = joined.config;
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
      if (wiringConfig.enforcement === 'record-only') {
        warn('enforcement is record-only: automatic context removal for the model\'s decisions '
          + 'is recorded but not applied, while deterministic proof removals '
          + '(stale reads and superseded reads) still apply at rest');
      }
      try {
        ctx.inject?.(['webServer'], scoped => {
          try {
            const webServer = scoped.get?.('webServer');
            if (webServer === undefined || webServer === null) return;
            const release = shareMountWebRoutes(mount, () => {
              const disposers: (() => void)[] = [];
              const disposeCounter = registerCrematedRoute(webServer, mount, {
                warn,
                journal: fields => mount.emitJournal('route-registration-error', fields),
              });
              if (disposeCounter !== null) disposers.push(disposeCounter);
              const disposePolicy = registerPolicyRoute(webServer, {
                sessions: mount.sessions,
                storageRoot: storage.root ?? null,
                get configWindowTokens(): number | null { return mount.configWindowTokens; },
                tiered: wiringConfig.tieredCompaction !== null,
                config: {
                  pruneThresholdTokens: wiringConfig.pruneThresholdTokens,
                  tieredCompaction: wiringConfig.tieredCompaction,
                },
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
                parentSessionOf: (sessionId: string) => subagentParents.get(sessionId) ?? null,
                saveModelSettings,
                applyPolicyNow: sessionId => mount.applySessionPolicyNow(sessionId),
                saveDefaults: saveSessionDefaults,
                repairDefaults,
              }, {
                warn,
                journal: fields => mount.emitJournal('route-registration-error', fields),
              });
              if (disposePolicy !== null) disposers.push(disposePolicy);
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
          } catch {  }
        });
      } catch {  }
      let mountRecord: MountRecordFile | null = null;
      if (storage.root !== undefined) {
        mountRecord = joinMountRecords(storage.root);
        if (mountRecord === null) {
          mount.emitJournal('mount-record-error', { storageRoot: storage.root,
            reason: 'the mounts folder or its record could not be written; '
              + 'mounting without a record' });
        }
      }
      const liveMountRecords = storage.root === undefined
        ? 0 : readMountRecords(storage.root).length;
      let ownedSurface: CommandSurfaceState | undefined;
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
          disposeCommandSurface(ownedSurface);
          await mount.close();
        } finally {
          if (mountRecord !== null) releaseMountRecord(mountRecord);
        }
      }, 'racoons.close()');
      if (joined !== undefined) {
        mount.emitJournal('mount-shared', {
          status: 'reused', scope: 'process',
          shares: joined.shares,
          ...storage.root === undefined
            ? { storage: storage.databasePath } : { storageRoot: storage.root },
          mounts: liveMountRecords,
          ...mountRecord === null ? {} : { record: mountRecord.path },
        });
      } else {
        const mountedLine: RacoonsJournalRecord = Object.freeze({
          kind: 'mounted', atMs: nowMs(),
          episodeNoNewPathSteps: config.episodeNoNewPathSteps, barBytes: config.barBytes,
          enforcement: config.enforcement,
          ...storage.root === undefined
            ? { storage: storage.databasePath } : { storageRoot: storage.root },
          mounts: liveMountRecords,
          ...mountRecord === null ? {} : { record: mountRecord.path },
          ledgerSource, node: process.version,
          judgeTimeoutMs: config.judgeTimeoutMs,
          prune: config.contextWindowTokens === null && config.pruneThresholdTokens === null
            ? 'command' : 'command+threshold',
          window: config.contextWindowTokens,
          windowSource: config.contextWindowTokens === null ? 'unresolved' : 'config',
          pruneThreshold: config.pruneThresholdTokens,
          estimate: 'host-billed-prompt',
          nativeCompactionBackstop: config.nativeCompactionBackstop,
          ...(config.tieredCompaction === null ? {} : { tieredCompaction: config.tieredCompaction }),
        });
        mount.emitJournal(mountedLine.kind, { ...mountedLine });
      }

      registerMountToolSurface({
        mount, ctx, configuredToolHost: options.tools, warn,
        resolveLiveEntry, recallCoveringOf, shareMountTools, registerPluginTools,
        resolveToolHost,
      });

      const commands = ctx.commands;
      let ensureCremateCommand: ((agent?: unknown) => boolean) | undefined;
      let forceCremateCommand: (() => void) | undefined;
      let refreshOnPreStep = false;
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
        if (joined !== undefined) joined.command = surface;
        else if (registryKey !== null) {
          const created = activePluginMounts.get(registryKey);
          if (created !== undefined) created.command = surface;
        }
        const listedFor = (agent: unknown): boolean | undefined => {
          if (typeof commands.list !== 'function') return undefined;
          try {
            const listed = commands.list(agent);
            if (!Array.isArray(listed)) return undefined;
            return surface.commands.every(command =>
              listed.some(entry => entry?.name === command.name));
          } catch {
            return undefined;
          }
        };
        let refreshingCommands = false;
        ensureCremateCommand = (agent?: unknown): boolean => {
          const present = agent === undefined ? undefined : listedFor(agent);
          if (present === true) return false;
          if (present === undefined && surface.unregister !== undefined) return false;
          if (refreshingCommands) return false;
          refreshingCommands = true;
          try {
            disposeCommandSurface(surface);
            try {
              registerCommandSurface(surface, command => commands.register(command));
            } catch (error) {
              warn(`command registration: ${error instanceof Error ? error.message : String(error)}`);
            }
            return true;
          } finally {
            refreshingCommands = false;
          }
        };
        ensureCremateCommand();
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
        try {
          ctx.on('commands/change', () => {
            if (refreshingCommands) return;
            for (const agent of seenAgents.values()) {
              try {
                if (ensureCremateCommand?.(agent) === true) break;
              }
              catch (error) {
                warn(`command refresh: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          });
        } catch (error) {
          refreshOnPreStep = true;
          warn(`command change hook: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const surfaceChangeEvents: readonly string[] =
        ['permission/preset', 'sandbox/mode', 'approval/policy'];
      const forceOnSurfaceChange = (): void => {
        try { forceCremateCommand?.(); }
        catch (error) {
          warn(`command force: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      ctx.on('session/event', (session: DshMountSession, event: DshMountEvent) => {
        try { mount.observe(session, event); }
        catch (error) {
          warn(`observe ${String(event?.type)}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (typeof event?.type === 'string' && surfaceChangeEvents.includes(event.type)) {
          forceOnSurfaceChange();
        }
      });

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
        if (seenAgents.get(sessionId) === payload.agent) seenAgents.delete(sessionId);
        mount.abandonCremateWaits(sessionId,
          'the agent was disposed before the cremation pass ran');
        mount.flushOwed(sessionId, session);
        void mount.endSession(session, 'agent/disposed');
      });
      ctx.on('session/disposed', (session: DshMountSession) => {
        if (session === undefined || typeof session.id !== 'string') return;
        seenAgents.delete(session.id);
        void mount.endSession(session, 'session/disposed');
      });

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

      ctx.on('llm/stream', (options: unknown, next: () => AsyncIterable<unknown>) => {
        try { mount.observeWire(options); }
        catch (error) {
          warn(`request capture: ${error instanceof Error ? error.message : String(error)}`);
        }
        return next();
      });

      const hookWatch = new Map<string, {
        handoff: RebuildHandoff;
        opened: boolean;
        dispatched: boolean;
        journaled: boolean;
      }>();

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
        const session = payload.agent?.session;
        if (session !== undefined) seenAgents.set(session.id, payload.agent);
        if (refreshOnPreStep) {
          try { ensureCremateCommand?.(payload.agent); }
          catch (error) {
            warn(`command re-registration: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (session === undefined) return next();
        const signal = payload.signal instanceof AbortSignal ? payload.signal : undefined;
        const turn = Number(payload.turn ?? 0);
        const step = Number(payload.step ?? 0);
        const hookState = hookWatch.get(session.id);
        if (hookState !== undefined) {
          if (!hookState.journaled && hookState.opened && !hookState.dispatched
            && (options.rebuildHandoffs?.get(session.id)?.verdicts.length ?? 0) > 0) {
            wiringJournal('rebuild-hook-missing', { sessionId: session.id, turn, step });
            hookState.journaled = true;
          }
          hookState.dispatched = false;
        }
        const marker = cremateMarkerOf(payload.messages);
        if (storage.root !== undefined) {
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
                const openState = hookWatch.get(session.id);
                if (openState !== undefined) openState.opened = true;
                return next();
              }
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
          if (!(error instanceof RacoonsStorageRetryError)) {
            const message = error instanceof Error ? error.message : String(error);
            warn(`pre-step: ${message}`);
            wiringJournal('prune-error', { sessionId: session.id, turn, step,
              source: 'pre-step', message });
          }
        }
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
        restoreClaimed(payload.agent, payload.messages, marker.id);
        return { kind: 'reject' };
      }, { prepend: true });

      ctx.on('agent/request', (payload: {
        agent?: { session?: DshMountSession };
      }, next: () => unknown) => {
        const marked = payload.agent?.session;
        const markedState = marked === undefined ? undefined : hookWatch.get(marked.id);
        if (markedState !== undefined) markedState.dispatched = true;
        return next();
      });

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
        let sessionEntry = mount.sessions.get(session.id);
        if (sessionEntry === undefined) {
          try {
            sessionEntry = await mount.runToolWork(session.id,
              () => mount.sessionFor(session.id, session));
          } catch { sessionEntry = undefined; }
        }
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
              beforeCopyAppend: (seq: number, originSeq: number) => {
                sessionEntry.copyOriginBySeq.set(seq, originSeq);
                repairPredicted.push(seq);
              },
              flush: async () => { await ctx.sessions?.flush?.(session); },
              headerEvents: repairLog.headerEvents,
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
            if (repairOutcome.kind === 'repaired'
              || (repairOutcome.kind === 'abandoned' && repairOutcome.landed.length >= 2)) {
              noteRepairedCopies(sessionEntry, [
                ...repairOutcome.landed, ...repairOutcome.contentFixed], openRow.begin.rows);
              releaseAppliedVerdicts(sessionEntry, repairStorage, wiringJournal, session.id,
                openRow.begin.removals.map(removal => removal.unitId));
            }
            if (repairResult.outcome.kind !== 'skipped') return repairResult.config;
            wiringJournal('prune-off', { sessionId: session.id, turn, step,
              reason: 'rebuild-open' });
            return repairResult.config;
          }
        }
        const stepKey = `${String(turn)}:${String(step)}`;
        const rebuilt = rebuiltSteps.get(session.id);
        if (rebuilt !== undefined && rebuilt.stepKey === stepKey) {
          wiringJournal('rebuild-skipped', { sessionId: session.id, turn, step,
            reason: 'same-step' });
          return next();
        }
        const handoff = options.rebuildHandoffs?.get(session.id);
        if (handoff === undefined || handoff.verdicts.length === 0) return next();
        if (sessionEntry === undefined || repairStorage === null) {
          const reason = sessionEntry === undefined
            ? 'no-session-entry' : repairStorageRefusal ?? 'no-storage-root';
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
        if (commitResult.outcome.kind === 'applied') {
          const removedBytes = commitResult.outcome.block.archives.reduce((sum, archive) =>
            sum + archive.recall.parts.reduce((partSum, part) =>
              partSum + part.removedRanges.reduce((count, span) =>
                count + span.range.endByteExclusive - span.range.startByte, 0), 0), 0);
          if (removedBytes > 0) {
            sessionEntry.billedPromptTokens = null;

            sessionEntry.lastAssistantOutputTokens = null;
            markBaselinePendingAfterDrop(sessionEntry);
            lowerRetainedPrefixArm(sessionEntry);
          }
          notePlannedCopies(sessionEntry, commitResult.outcome.landed, commitResult.outcome.plan.copies);
          releaseAppliedVerdicts(sessionEntry, repairStorage,
            wiringJournal, session.id,
            commitResult.outcome.plan.removals.map(removal => removal.unitId));
        }
        if (outcome.kind === 'applied'
          || outcome.kind === 'no-plan'
          || (outcome.kind === 'refused' && outcome.final)) {
          options.rebuildHandoffs?.delete(session.id);
          if (repairStorage !== null) {
            clearRebuildHandoff(repairStorage, session.id,
              handoff.verdicts.map(verdict => verdict.unitId), wiringJournal);
          }
        }
        return commitResult.config;
      }, { prepend: true });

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
      ctx.on('agent/turn-stopping', async (payload: {
        turn?: number;
        agent?: { session?: DshMountSession };
      }) => {
        const named = payload.agent?.session;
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

export default createRacoonsPlugin({ rebuildHandoffs: new Map() });
