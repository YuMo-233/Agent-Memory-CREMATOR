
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

export const OPENCODE_PLUGIN_NAME = 'cremator-opencode';

export const OPENCODE_SUBAGENT_TOOL = 'subagent';

export const OPENCODE_PRUNE_COMMAND = 'cremate';

export const OPENCODE_TEST_EXCLUDE_TOOLS: readonly string[] = Object.freeze([OPENCODE_SUBAGENT_TOOL]);

export const OPENCODE_ASK_RETRY = 'next revision at most once';

export const OPENCODE_ASK_REFUSED_RETRY =
  'one correction turn that states the refusal; a second refusal is final; '
  + 'an action the prompt does not offer is terminal';

export const OPENCODE_ASK_TIMEOUT_MS = 300_000;

export const MAX_PLATFORM_TIMER_MS = 2_147_483_647;

export const OPENCODE_MOUNT_SEAMS: readonly string[] = Object.freeze([
  'session.hook.context',
  'event.subscribe',
  'tool.hook.execute.after',
  'tool.transform',
]);

export type OpencodeJournalKind =
  | 'mounted'
  | 'mount-shared'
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
  | 'idle-hook'
  | 'prune-threshold'
  | 'prune-plan'
  | 'baseline-window-changed'
  | 'prune-outcome'
  | 'window-unresolved'
  | 'trigger-inert'
  | 'command-error'
  | 'command-registration'
  | 'cremate'
  | 'cremate-command'
  | 'request-saved'
  | 'request-save-error'
  | 'request-restored'
  | 'request-dropped'
  | 'ask'
  | 'ask-error'
  | 'ask-apply'
  | 'ask-retained'
  | 'ask-cancel'
  | 'commit'
  | 'transform'
  | 'transform-error'
  | 'ask-abandoned'
  | 'ask-close'
  | 'ask-standdown'
  | 'install'
  | 'install-persist-error'
  | 'forget-banked-partial'
  | 'l1-banked-partial'
  | 'compaction-deferred'
  | 'compaction-stale'
  | 'receipts-resumed'
  | 'intent-abandoned'
  | 'ask-state-resumed'
  | 'ask-state-dropped'
  | 'mount-state-error'
  | 'model-change'
  | 'reverted'
  | 'request-only'
  | 'request-only-error'
  | 'window-withheld'
  | 'window-planned'
  | 'window-refused'
  | 'window-applied'
  | 'window-unchanged'
  | 'window-failed'
  | 'window-unavailable'
  | 'window-not-replayed'
  | 'window-steer-applied'
  | 'tier-replay-refused'
  | 'tier-cold-boundary'
  | 'tier-replay'
  | 'tier-deferred'
  | 't3-sentinel-miss'
  | 'tier-window-resolved'
  | 't2-folded'
  | 't2-fold-skipped'
  | 't2-fold-record-cleared'
  | 'tier-hijack'
  | 'tier-hijack-fallback'
  | 'tier-hijack-t1'
  | 't3-summarized'
  | 't3-summary-skipped'
  | 't3-compact-ask'
  | 'tier-bar-unreachable'
  | 'model-settings-refused'
  | 'fork-open';

export interface OpencodeJournalRecord {
  readonly kind: OpencodeJournalKind;
  readonly atMs: number;
  readonly [field: string]: unknown;
}

export type OpencodeJournalSink = (record: OpencodeJournalRecord) => void;

export function opencodeStepEventId(
  sessionId: string, revision: string, rewrites: number,
): string {
  return rewrites === 0
    ? `oc:${sessionId}:step:${revision}`
    : `oc:${sessionId}:step:${revision}#${String(rewrites + 1)}`;
}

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
      if (now === undefined) continue;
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
      if (now === undefined) continue;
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

async function ledgerHasAnyEvent(ledger: Ledger, sessionId: string): Promise<boolean> {
  try {
    for await (const _ of ledger.events(sessionId)) return true;
    return false;
  } catch {
    return true;
  }
}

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

export interface OpencodeRequestEstimate {
  readonly revision: string;
  readonly inputTokens: number;
}

export interface OpencodeTierWireFields {
  readonly wireTokens: number | null;
  readonly wireRowStale?: boolean;
}

export function wireRowIsStale(
  rowRevision: string | null | undefined,
  liveRevision: string | null,
): boolean | undefined {
  if (rowRevision === null || rowRevision === undefined) return undefined;
  return rowRevision !== liveRevision;
}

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

export type OpencodeAskVerdicts = Map<UnitId, WireAnswer>;

export interface OpencodeSessionEntry {
  readonly sessionId: string;
  parentSessionId: string | null;
  parentLookupFailed: boolean;
  readonly ledger: Ledger;
  readonly port: OpencodeMountPort;
  appliedPlans: OpencodeAppliedPlanIndex;
  readonly engine: RacoonsEngine;
  readonly meter: Meter;
  readonly pruneTrigger: PruneWindowTrigger;
  windowTokens: number | null;
  windowUnresolvedJournalled: boolean;
  tierBarUnreachableJournalled: boolean;
  tiers: DurableTierState;
  restoredBaselineStamp: OpencodeBaselineWindowStamp | null;
  cremated: DurableCremated;
  t3InFlight: OpencodeT3InFlight | null;
  lastShippedRevision: string | null;
  lastShippedLocalEstimate: number | null;
  parametersDerivedFrom: OpencodeModelRef | null;
  observedModel: OpencodeModelRef | null;
  readonly dedupeClasses: DedupeClasses;
  readonly askScope?: OpencodeAskScope;
  readonly ownedLedger: boolean;
  lastMessages: readonly OpencodeMessage[] | null;
  readonly requestPath: string | null;
  savedRequestRevision: string | null;
  readonly pendingEstimates: (OpencodeRequestEstimate | null)[];
  droppedEstimates: number;
  meterRowStale: boolean;
  meterRowStaleInputTokens: number | null;
  readonly usageSeen: Set<string>;
  readonly askedUnitIds: Set<UnitId>;
  readonly askedRevisions: Set<string>;
  readonly retriedUnitIds: Set<UnitId>;
  readonly refusedRetriedUnitIds: Set<UnitId>;
  readonly askVerdicts: OpencodeAskVerdicts;
  readonly durableAskVerdicts: Map<UnitId, DurableAskVerdict>;
  readonly keptUnits: Map<UnitId, DurableKeptUnit>;
  readonly persistAskState: () => void;
  readonly persistTierState: () => void;
  readonly addCrematedBytes: (delta: CrematedByteDelta) => void;
  readonly collectSettledReceipt: (intentId: string | null) => void;
  readonly seenNodeIds: Set<NodeId>;
  pendingSeenNodeIds: Set<NodeId>;
  stepAskFired: boolean;
  queueArmedThisStep: boolean;
  askInFlight: boolean;
  askSettled: Promise<void> | null;
  askWaitDeadlineAtMs: number | null;
  applySettled: Promise<void> | null;
  abandonedAsks: number;
  abandonedAsksConsumed: number;
  askInterrupts: Set<(reason: string) => void>;
  readonly abandonedAskPromptDigests: Set<string>;
  askStepRowsSeen: boolean;
  askFires: number;
  passRound: number;
  passRemovalsApplied: boolean;
  deferredApply: boolean;
  deferredFailures: number;
  deferredT1Pass: boolean;
  completedThroughTurnOrdinal: number | null;
  applyingClosedEpisodeNodes: ReadonlySet<NodeId> | null;
  lastPrefix: RequestPrefix | null;
  readonly installState: 'fresh' | 'restart' | 'fork' | 'no-durable-state';
  compactionGeneration: number;
  hostCompactionGeneration: number;
  askGeneration: number;
  verdictGeneration: number | null;
  applyInFlight: boolean;
  compactionRearmDeferred: boolean;
  requestOnlyGate: Promise<void> | null;
  compactionHookInFlight: boolean;
  compactionHookOwnStartSeen: boolean;
  foldAwaitingHostRecord: boolean;
  windowPending: PendingWindowUnit[];
  readonly windowAsk: WindowRecordAskState;
  windowLanded: PendingWindowUnit[];
  readonly forkParentLedger: Ledger | null;
  windowReceiptBytes: Map<UnitId, number>;
  windowFailed: boolean;
  reasoningRouteRefused: boolean;
}

export interface OpencodeModelRef {
  readonly provider: string | null;
  readonly model: string | null;
  readonly variant: string | null;
}

export interface OpencodeMountOptions {
  readonly storage?: OpencodeStorageOptions;
  readonly workspaceRoot?: string;
  readonly openLedger?: (target: StorageTarget, clock: Clock) => Promise<Ledger>;
  readonly createPort?: (options: OpencodePortOptions) => OpencodeMountPort;
  readonly journal?: OpencodeJournalSink;
  readonly journalFile?: string;
  readonly nowMs?: () => number;
  readonly excludeTools?: readonly string[];
  readonly contextWindowTokens?: number | null;
  readonly pruneThresholdTokens?: number | null;
 readonly tieredCompaction?: OpencodeTieredCompactionInput;
  readonly modelSettings?: OpencodeModelSettings | null;
  readonly resolveModelWindow?: (
    ref: OpencodeModelRef,
    sessionId: string,
  ) => number | null | Promise<number | null>;
  readonly dedupeClasses?: DedupeClasses;
  readonly askGrammar?: OpencodeAskGrammar;
  readonly askScope?: OpencodeAskScope;
  readonly askGenerate?: (
    input: OpencodeGenerateInput,
  ) => Promise<OpencodeGenerateOutput>;
  readonly sessionCompact?: (
    input: OpencodeCompactInput,
  ) => Promise<OpencodeCompactOutput>;
  readonly sessionContext?: (
    input: { readonly sessionID: string },
  ) => Promise<unknown>;
  readonly sessionGet?: (
    input: { readonly sessionID: string },
  ) => Promise<unknown>;
  readonly askTimeoutMs?: number;
}

export interface OpencodeMountPort extends ApplicationPort {
  observe(
    messages: readonly OpencodeMessage[], options?: OpencodePortSnapshotOptions,
  ): SessionSnapshot;
  commit(): boolean;
  recallReader?(): LedgerSourceReader | null;
  clearCompletedTurnFact?(): void;
  lastCommitKind?(): OpencodeCommitKind | null;
  refusal?(): OpencodeApplyRefusal | null;
  appliedPlanIndex?(): OpencodeAppliedPlanIndex;
}

export type OpencodeCremateReason =
  | 'closing' | 'no-session' | 'no-array' | 'ask-off' | 'ask-in-flight'
  | 'ask-standdown' | 'no-rows' | 'claimed-unit' | 'error'
  | 'request-unreadable' | 'table' | 'no-fire' | 'claimed-revision'
  | 'ask-failed'
  | 'busy'
  | 'ordered' | 'tiered-off' | 'no-window';

export interface OpencodeCremateResult {
  readonly fired: boolean;
  readonly reason: OpencodeCremateReason;
  readonly rows: number;
}

export interface OpencodeMount {
  readonly sessions: Map<string, OpencodeSessionEntry>;
  readonly tool: OpencodeToolDefinition;
  transform(
    sessionId: string, messages: readonly OpencodeMessage[],
    context?: Pick<OpencodeSessionContext, 'system' | 'tools' | 'model'> | null,
  ): Promise<void>;
  requestOnly(
    kind: OpencodeRequestOnlyKind, input: OpencodeSessionContext,
  ): Promise<void>;
  event(
    event: OpencodeHostEvent,
    options?: { readonly idleAskOnEvent?: boolean },
  ): Promise<void>;
  afterTool(input: OpencodeAfterToolInput): Promise<void>;
  cremate(sessionId: string): Promise<OpencodeCremateResult>;
  cremateT2(sessionId: string): Promise<OpencodeCremateResult>;
  policyGet(sessionId: string): OpencodePolicyView;
  policySet(sessionId: string, draft: unknown): OpencodePolicyView;
  policySetDefaults(sessionId: string, draft: unknown): OpencodePolicyView;
  setRpcEmitter(emit: OpencodeRpcEvents['emit'] | null): void;
  idle(sessionId: string): Promise<void>;
  idleAskOnEvent: boolean;
  readonly disposed: boolean;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createFileJournalSink(path: string): OpencodeJournalSink {
  let ready = false;
  return (record) => {
    try {
      if (!ready) {
        mkdirSync(dirname(path), { recursive: true });
        ready = true;
      }
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {  }
  };
}

export const OPENCODE_MOUNT_DIRECTORY = 'mounts';

export interface MountRootHolder {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

export interface MountRootLock {
  readonly path: string;
  readonly token: string;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null
    && (error as { readonly code?: unknown }).code === code;
}

function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return hasErrorCode(error, 'EPERM'); }
}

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
    try { unlinkSync(temp); } catch {  }
    return failed(path, error);
  }
  return { path, token };
}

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

function sweepCrashedMountRecords(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const holder = readMountRootHolder(path);
    if (holder !== null && processAlive(holder.pid)) continue;
    try { unlinkSync(path); } catch {  }
  }
}

function mountRecordProblem(path: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `cremator: cannot record the mount at ${path}: ${reason}`;
}

export function releaseMountRoot(lock: MountRootLock): void {
  const holder = readMountRootHolder(lock.path);
  if (holder === null || holder.token !== lock.token) return;
  try { unlinkSync(lock.path); } catch {  }
}

interface ActiveMount {
  readonly mount: OpencodeMount;
  readonly policy: SharedMountPolicy;
  shares: number;
}

const activeMounts = new Map<string, ActiveMount>();

function mountRegistryKey(selection: StorageSelection): string | null {
  return selection.kind === 'durable' ? normalizeMountRoot(selection.root) : null;
}

function normalizeMountRoot(root: string): string {
  const lexical = resolve(stripWindowsExtendedPrefix(root));
  const trimmed = process.platform === 'win32' ? trimWindowsComponents(lexical) : lexical;
  return canonicalDirectory(trimmed);
}

function stripWindowsExtendedPrefix(root: string): string {
  if (process.platform !== 'win32') return root;
  if (root.startsWith('\\\\?\\UNC\\')) return `\\\\${root.slice('\\\\?\\UNC\\'.length)}`;
  if (root.startsWith('\\\\?\\')) return root.slice('\\\\?\\'.length);
  return root;
}

function trimWindowsComponents(resolvedPath: string): string {
  const parsed = parse(resolvedPath);
  const rest = resolvedPath.slice(parsed.root.length);
  if (rest.length === 0) return resolvedPath;
  const parts = rest.split(/[\\/]+/u)
    .map(part => part.replace(/[. ]+$/u, ''))
    .filter(part => part.length > 0);
  return parts.length === 0 ? parsed.root : join(parsed.root, ...parts);
}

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
        return process.platform === 'win32' ? lexical.toLowerCase() : lexical;
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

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
    if (parent === current) return process.platform === 'win32';
    current = parent;
  }
}

function sameFileIdentity(left: string, right: string): boolean {
  const a = statSync(left, { bigint: true });
  const b = statSync(right, { bigint: true });
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function askGrammarOf(value: unknown): OpencodeAskGrammar | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === OPENCODE_ASK_GRAMMAR) return value;
  throw new TypeError(`cremator: crematorAskGrammar is ${JSON.stringify(value)}; `
    + `the only grammar this build measures is "${OPENCODE_ASK_GRAMMAR}"`);
}

function askScopeOf(value: unknown): OpencodeAskScope | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'results' || value === 'expanded') return value;
  throw new TypeError(`cremator: crematorAskScope is ${JSON.stringify(value)}; `
    + 'the only scopes this build mounts are "results" and "expanded"');
}

function askTimeoutMsOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') {
    throw new TypeError(`cremator: crematorAskTimeoutMs is ${JSON.stringify(value)}; `
      + 'askTimeoutMs must be a number of milliseconds');
  }
  return value;
}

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
  const tieredRaw = options['crematorTieredCompaction'];
  const tieredCompaction = tieredRaw === undefined ? undefined
    : resolveOpencodeTieredCompaction(tieredRaw) ?? false;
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

function sameModelRef(left: OpencodeModelRef, right: OpencodeModelRef): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.variant === right.variant;
}

function modelKeyOf(ref: OpencodeModelRef | null): string | null {
  if (ref === null || (ref.provider === null && ref.model === null)) return null;
  return `${ref.provider ?? ''}|${ref.model ?? ''}|${ref.variant ?? ''}`;
}

export interface OpencodeBaselineWindowStamp {
  readonly windowTokens: number;
  readonly model: string | null;
}

function baselineWindowStampOf(tiers: DurableTierState): OpencodeBaselineWindowStamp | null {
  return tiers.windowTokens === undefined
    ? null
    : { windowTokens: tiers.windowTokens, model: tiers.windowModel ?? null };
}

function baselineWindowMoved(
  stamp: OpencodeBaselineWindowStamp, windowTokens: number, model: string | null,
): boolean {
  if (stamp.windowTokens !== windowTokens) return true;
  return stamp.model !== null && stamp.model !== model;
}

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

let windowRecordSeq = 0;
function mintRecordId(): string {
  return `msg_racoons_window_${String(++windowRecordSeq)}_${randomUUID()}`;
}

const disposedToolResult = Object.freeze({
  content: 'cremator: this mount has been disposed; no ledger is open',
});

export function createOpencodeMount(options: OpencodeMountOptions = {}): OpencodeMount {
  const tiered = resolveOpencodeTieredCompaction(options.tieredCompaction);
  const hostCompaction = resolveHostCompactionConfig({
    directory: options.workspaceRoot ?? null,
    env: process.env,
  });
  const hostPointForWindow = (windowTokens: number | null): number | null =>
    windowTokens === null ? null
      : capTokensFromHostPoint(windowTokens,
        hostPointTokensOf(windowTokens, hostCompaction.buffer));
  const hostPointOfWindow = (windowTokens: number | null): number | null =>
    windowTokens === null ? null
      : hostPointTokensOf(windowTokens, hostCompaction.buffer);
  const explicitGrammar = askGrammarOf(options.askGrammar);
  const checkedGrammar = explicitGrammar === null && tiered !== null
    ? OPENCODE_ASK_GRAMMAR : explicitGrammar;
  const askGrammar = checkedGrammar === null ? undefined : checkedGrammar;
  const askScope = askScopeOf(options.askScope)
    ?? (tiered === null ? undefined : 'expanded');
  if (askGrammar !== undefined && typeof options.askGenerate !== 'function') {
    throw new TypeError('cremator: askGrammar needs the host session.generate seam; '
      + 'no askGenerate was supplied');
  }
  const sessionCompact = tiered !== null || typeof options.sessionCompact !== 'function'
    ? undefined : options.sessionCompact;
  const sessionContext = typeof options.sessionContext === 'function'
    ? options.sessionContext : undefined;
  const sessionGet = typeof options.sessionGet === 'function'
    ? options.sessionGet : undefined;
  const contextWindowTokens = resolveContextWindowTokens(options.contextWindowTokens ?? null);
  const pruneThresholdTokens = resolvePruneThresholdTokens(
    options.pruneThresholdTokens
      ?? (tiered === null ? null : tiered.pruneThresholdTokens));
  const triggerInert = askGrammar === undefined
    && (contextWindowTokens !== null || pruneThresholdTokens !== null);
  const askTimeoutMs = askTimeoutMsOf(options.askTimeoutMs) ?? OPENCODE_ASK_TIMEOUT_MS;
  if (!Number.isFinite(askTimeoutMs) || askTimeoutMs < 0) {
    throw new Error('cremator: askTimeoutMs must be a non-negative millisecond count');
  }
  if (askTimeoutMs > MAX_PLATFORM_TIMER_MS) {
    throw new Error('cremator: askTimeoutMs must not exceed the platform timer range '
      + `(${String(MAX_PLATFORM_TIMER_MS)} ms); a larger delay would fire at 1 ms`);
  }
  const dedupeClasses = dedupeClassesOf(options.dedupeClasses);
  const clock: Clock = { nowMs: options.nowMs ?? (() => Date.now()) };
  const selection = resolveStorage(options.storage);
  const emit: OpencodeJournalSink = options.journal
    ?? (selection.kind === 'durable'
      ? createSessionJournalSink(selection.root)
      : (options.journalFile === undefined ? () => {} : createFileJournalSink(options.journalFile)));
  const journal = (kind: OpencodeJournalKind, fields: Record<string, unknown>): void => {
    try {
      emit(Object.freeze({ ...fields, kind, atMs: clock.nowMs() }));
    } catch {  }
  };
  if (pruneThresholdTokens !== null && contextWindowTokens === null
    && !(tiered !== null && options.resolveModelWindow !== undefined)) {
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
  if (triggerInert) {
    journal('trigger-inert', {
      scope: 'mount', reason: 'no-ask-grammar',
      contextWindowTokens, pruneThresholdTokens,
      message: 'crematorContextWindowTokens/crematorPruneThresholdTokens configure the ask '
        + 'lane; with no crematorAskGrammar nothing can fire, so the trigger is inert',
    });
  }
  const registryKey = mountRegistryKey(selection);
  if (registryKey !== null) {
    const live = activeMounts.get(registryKey);
    if (live !== undefined) {
      live.shares += 1;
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
  const mountLock = registryKey === null ? null : joinMountRoot(registryKey, message => {
    journal('mount-record-error', {
      storageRoot: selection.kind === 'durable' ? selection.root : registryKey,
      message,
    });
  });
  const liveMounts = registryKey === null ? 1
    : Math.max(1, readMountRootHolders(registryKey).length);
  const sessions = new Map<string, OpencodeSessionEntry>();
  const manualCompactions = new Set<string>();
  const openingSessions = new Map<string, Promise<OpencodeSessionEntry | null>>();
  let closing = false;
  let disposeComplete = false;
  let rpcEmit: OpencodeRpcEvents['emit'] | null = null;
  const cremateInFlight = new Set<string>();
  function emitRpcEvent(
    name: string, data: Readonly<Record<string, unknown>>,
  ): void {
    const emit = rpcEmit;
    if (emit === null) return;
    try {
      void Promise.resolve(emit(name, data)).catch(() => {});
    } catch {  }
  }
  let signalClose: () => void = () => {};
  const closed = new Promise<void>((resolve) => { signalClose = resolve; });
  const inFlight = new Set<Promise<unknown>>();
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
  async function drainInFlight(except?: Promise<unknown>): Promise<void> {
    for (;;) {
      const pending = [...inFlight].filter(work => work !== except);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }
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
  const released = new Set<string>();
  async function releaseSession(sessionId: string): Promise<boolean> {
    const entry = sessions.get(sessionId);
    if (entry === undefined) return false;
    sessions.delete(sessionId);
    released.add(sessionId);
    if (entry.ownedLedger) await entry.ledger.close().catch(() => {});
    return true;
  }
  const unavailable = new Set<string>();
  let idleAskOnEvent = true;
  const estimateMeter = new Meter(new CharHeuristicTokenMeter());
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

  async function sessionFor(
    sessionId: string, allowReopen = false,
  ): Promise<OpencodeSessionEntry | null> {
    if (closing) return null;
    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      if (existing.parentLookupFailed) void reaskParentOf(existing);
      return existing;
    }
    if (!allowReopen && released.has(sessionId)) return null;
    const opening = openingSessions.get(sessionId);
    if (opening !== undefined) return await opening;
    const first = openSession(sessionId);
    openingSessions.set(sessionId, first);
    try {
      return await first;
    } finally {
      openingSessions.delete(sessionId);
    }
  }

  const reaskInFlight = new Set<string>();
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
      if (sessions.get(entry.sessionId) === entry) {
        entry.parentLookupFailed = false;
        journal('fork-open', { sessionId: entry.sessionId,
          parentSessionId: entry.parentSessionId, adopted: 0,
          reason: 'session-get-recovered' });
      }
    } catch {
    } finally {
      reaskInFlight.delete(entry.sessionId);
    }
  }

  async function openSession(sessionId: string): Promise<OpencodeSessionEntry | null> {
    let target: StorageTarget;
    try {
      target = sessionStorage(selection, sessionId);
    } catch (error) {
      refuseStorage(sessionId, error);
      return null;
    }
    const freshInstall = target.kind === 'durable' && !existsSync(target.databasePath);
    const open = options.openLedger ?? openLedger;
    let ledger: Ledger;
    try {
      ledger = await open(target, clock);
    } catch (error) {
      refuseStorage(sessionId, error);
      return null;
    }
    unavailable.delete(sessionId);
    released.delete(sessionId);
    journal('storage-plan', { sessionId, databasePath: target.databasePath,
      blobRoot: target.blobRoot, node: process.version });
    let installRefused = false;
    const priorInstall = target.kind === 'durable'
      ? readDurableInstall(target, message => {
        installRefused = true;
        journal('mount-state-error', { sessionId, fact: 'install', message });
      })
      : null;
    const forked = priorInstall !== null && priorInstall.sessionId !== sessionId;
    const forkFrom = forked ? priorInstall?.sessionId ?? null : null;
    const forkUnidentified = target.kind === 'durable' && !freshInstall
      && forkFrom === null && !(await ledgerHasAnyEvent(ledger, sessionId));
    const installState: OpencodeSessionEntry['installState'] = forked
      ? 'fork'
      : freshInstall ? 'fresh'
        : target.kind === 'durable' ? 'restart' : 'no-durable-state';
    const installGeneration = installRefused
      ? (priorInstall?.generation ?? null) : forked || priorInstall === null
        ? 1 : priorInstall.generation + 1;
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
    let seededAppliedPlans: readonly OpencodeAppliedPlan[] = [];
    try {
      seededAppliedPlans = await opencodeAppliedPlansFromLedger(ledger, sessionId);
    } catch (error) {
      journal('mount-state-error', { sessionId, fact: 'applied-plans',
        message: error instanceof Error ? error.message : String(error) });
    }
    let receiptsRefused = false;
    const durableReceipts = target.kind === 'durable'
      ? readDurableReceipts(target, message => {
        receiptsRefused = true;
        journal('mount-state-error', { sessionId, fact: 'receipts', message });
      }, message => journal('mount-state-error', { sessionId, fact: 'receipts', message }))
      : [];
    const receiptsInForce = durableReceipts.length === 0
      ? durableReceipts
      : await collectSettledReceipts(target, durableReceipts, ledger, sessionId);
    if (receiptsInForce.length > 0) {
      journal('receipts-resumed', { sessionId, count: receiptsInForce.length });
    }
    if (target.kind === 'durable') {
      if (receiptsRefused) {
        journal('mount-state-error', { sessionId, fact: 'prepared-seed',
          message: 'the durable receipts record was refused; prepared intents are not judged '
            + 'against it on this open' });
      } else {
        await settlePreparedIntents({ ledger, receipts: receiptsInForce, sessionId });
      }
    }
    const capabilities: CapabilityFlags = { ...declared };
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
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    });
    const meter = new Meter(new CharHeuristicTokenMeter());
    const engine = await RacoonsEngine.open({
      sessionId,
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
          appliedBy: 'the next agent-loop transform; the ask request itself removes nothing',
          floorBytes: OPENCODE_ASK_FLOOR_BYTES,
          retry: OPENCODE_ASK_RETRY,
          reload: 'the ask identity (revision claims, unit claims and unapplied verdicts) is '
            + 'written to durable state; a reload restores it' } }) });
    const durableAsk = target.kind === 'durable'
      ? readDurableAskState(target, message => journal('mount-state-error',
        { sessionId, fact: 'ask', message }))
      : null;
    const seededAsk = askGrammar === undefined || forked ? null : durableAsk;
    let forkFactsCleared = true;
    if (forked && durableAsk !== null) {
      const cleared = writeDurableAskState(target, {
        revisions: [], askedUnitIds: [], retriedUnitIds: [], refusedRetriedUnitIds: [],
        verdicts: [], deferredApply: false, deferredFailures: 0, askFires: 0,
        keptUnits: [],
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
        askFires: durableAsk.askFires,
        keptUnits: durableAsk.keptUnits,
        windowLanded: [],
        windowPending: [],
      });
      if (!cleared.ok) {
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
    let forkParentLedger: Ledger | null = null;
    let forkParentId: string | null = null;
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
            if (meta['racoonsWindow'] !== undefined) return false;
            return meta['racoonsTier'] === undefined;
          });
        }
      } catch {
      }
    }
    if (forked && target.kind === 'durable') {
      const cleared = clearDurableTierState(target);
      if (!cleared.ok) {
        forkFactsCleared = false;
        journal('mount-state-error', { sessionId, fact: 'tiers',
          message: cleared.message ?? 'unknown write failure' });
      }
    }
    const hostCompactionMovedTiers = unseenHostCompaction;
    if (hostCompactionMovedTiers && target.kind === 'durable') {
      const cleared = clearDurableLadderState(target);
      if (!cleared.ok) {
        journal('mount-state-error', { sessionId, fact: 'tiers',
          message: cleared.message ?? 'unknown write failure' });
      }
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
    if (target.kind === 'durable' && !installRefused) {
      if (!forkFactsCleared) {
        journal('mount-state-error', { sessionId, fact: 'install',
          message: 'the inherited ask or tier facts could not be cleared; the child identity is '
            + 'withheld so the next open still reads a fork' });
      } else {
        const inherited = forked || priorInstall === null
          ? [] : [...priorInstall.preInstallNodeIds];
        const written = writeDurableInstall(target, {
          generation: installGeneration ?? 1,
          installedAtMs: priorInstall?.installedAtMs ?? clock.nowMs(),
          preInstallNodeIds: inherited,
          sessionId,
        });
        if (!written.ok) {
          journal('install-persist-error', { sessionId, state: installState,
            generation: installGeneration ?? 1, retry: 'next-open',
            message: written.message ?? 'unknown write failure' });
        } else {
          journalInstall();
        }
      }
    } else if (target.kind !== 'durable') {
      journalInstall();
    }
    const restoredTiers: DurableTierState | null = hostCompactionMovedTiers
      ? null : durableTiersAtOpen;
    const initialTiers: DurableTierState = hostCompactionMovedTiers
      ? emptyTierState() : restoredTiers ?? emptyTierState();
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
      try {
        pruneTrigger.restore(restoredTiers.trigger);
        restoredTriggerOk = true;
      } catch (error) {
        journal('mount-state-error', { sessionId, fact: 'trigger',
          message: error instanceof Error ? error.message : String(error) });
      }
    }
    const restoredBaselineStamp = restoredTriggerOk && restoredTiers !== null
      ? baselineWindowStampOf(restoredTiers) : null;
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
            askFires: entry.askFires,
            keptUnits: [...entry.keptUnits.values()],
            windowLanded: [...entry.windowLanded],
            windowPending: [...entry.windowPending]
              .filter(unit => !entry.askVerdicts.has(unit.unitId)),
          } satisfies DurableAskState)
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
        entry.cremated = next;
        if (target.kind !== 'durable') return;
        const written = writeDurableCremated(target, next);
        if (!written.ok) {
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
      verdictGeneration: restoredVerdicts.length > 0 ? 0 : null,
      applyInFlight: false, compactionRearmDeferred: false,
      requestOnlyGate: null,
      compactionHookInFlight: false, compactionHookOwnStartSeen: false,
      foldAwaitingHostRecord: false,
      windowPending: [...(seededAsk?.windowPending ?? [])],
      windowAsk: newWindowRecordAskState(),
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
    applyPolicy(entry);
    maybeJournalTierBarUnreachable(entry);
    mountedEntry = entry;
    sessions.set(sessionId, entry);
    return entry;
  }

  function feedStepEnded(sessionId: string, data: Readonly<Record<string, unknown>>): void {
    const entry = sessions.get(sessionId);
    if (entry !== undefined) entry.reasoningRouteRefused = false;
    const row = stepEndedRow(data);
    if (row === null) return;
    feedStepRow(sessionId, data, row);
  }

  function feedStepRow(
    sessionId: string, data: Readonly<Record<string, unknown>>, row: OpencodeStepUsageRow,
  ): void {
    const requestKind = requestKindOf(data);
    const entry = sessions.get(sessionId);
    const t3Row = requestKind === 'unstated' && entry !== undefined
      && entry.t3InFlight !== null;
    if (isAskStepRequest(data)
      || (requestKind === 'unstated' && entry !== undefined && entry.askInFlight)
      || t3Row) {
      if (entry !== undefined) {
        if (!t3Row) entry.askStepRowsSeen = true;
        if (!entry.usageSeen.has(row.messageId)) entry.usageSeen.add(row.messageId);
      }
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: t3Row ? 't3-request' : 'ask-request', requestKind });
      return;
    }
    if (entry !== undefined && entry.abandonedAsks > 0 && entry.askStepRowsSeen
      && requestKind === 'unstated') {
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
    const keepUnpairedReading = (inputTokens: number): void => {
      if (!entry.meterRowStale) return;
      entry.meterRowStale = false;
      entry.meterRowStaleInputTokens = inputTokens;
    };
    if (entry.droppedEstimates > 0) {
      entry.droppedEstimates -= 1;
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'estimate-dropped', requestKind });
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
    if (!(row.usage.inputTokens > 0)) {
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'zero-input', requestKind });
      return;
    }
    if (measured === null || measured === undefined) {
      journal('usage-missing', { sessionId, messageId: row.messageId,
        reason: 'no-request-estimate', requestKind });
      keepUnpairedReading(row.usage.inputTokens);
      return;
    }
    const usage: OpencodeUsageRow = row;
    try {
      entry.engine.observe(usageObservation(usage, measured.revision, measured.inputTokens));
    } catch (error) {
      journal('usage-missing', { sessionId, messageId: row.messageId,
        revision: measured.revision, reason: 'inconsistent-usage', requestKind,
        message: error instanceof Error ? error.message : String(error) });
      return;
    }
    entry.meterRowStale = false;
    entry.meterRowStaleInputTokens = null;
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
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      estimateErrorTokens: reading?.estimateErrorTokens ?? null,
      cachedInputShare: reading?.cachedInputShare ?? null,
      reasoningTokens: usage.reasoningTokens,
      costUsd: usage.costUsd });
  }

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
    const row = stepEndedRow(data);
    if (row !== null) feedStepRow(sessionId, data, row);
  }

  function promoteShippedNodes(entry: OpencodeSessionEntry): void {
    for (const nodeId of entry.pendingSeenNodeIds) entry.seenNodeIds.add(nodeId);
    entry.pendingSeenNodeIds.clear();
  }

  function recordShippedNodes(entry: OpencodeSessionEntry, shipped: SessionSnapshot): void {
    entry.pendingSeenNodeIds.clear();
    for (const node of shipped.nodes) entry.pendingSeenNodeIds.add(node.id);
    for (const node of shipped.scopeNodes ?? []) entry.pendingSeenNodeIds.add(node.id);
  }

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

  function dropHeldRequest(
    entry: OpencodeSessionEntry | undefined, sessionId: string,
  ): void {
    const dropped = entry?.lastMessages?.length ?? 0;
    if (entry !== undefined) {
      entry.lastMessages = null;
      entry.savedRequestRevision = null;
    }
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

  function observeDepth(
    entry: OpencodeSessionEntry, snapshot?: SessionSnapshot | null,
    prefix: RequestPrefix | null = entry.lastPrefix,
  ): boolean {
    if (entry.windowTokens === null) return false;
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
    const billed = unpaired !== null || measured !== null;
    const latch = entry.pruneTrigger.snapshot();
    const decision = entry.pruneTrigger.observeTier(reading, { billed });
    const crossed = decision.fired;
    const firstHostReading = billed && latch.baselineFromEstimate === true
      && decision.reason === 'baseline';
    journal('prune-threshold', {
      sessionId: entry.sessionId, estimatedTokens: reading,
      barReading: measured === null && unpaired === null ? 'local-estimate' : 'host-meter',
      ...(firstHostReading ? { firstHostReading: true } : {}),
      estimate: measured === null && unpaired === null
        ? (prefix === null ? 'content' : 'content+prefix') : 'host-meter',
      ...(contentTokens === null ? {} : { contentTokens, prefixTokens }),
      threshold: entry.pruneTrigger.threshold,
      bar: entry.pruneTrigger.threshold,
      skipAt: entry.pruneTrigger.skipThreshold,
      postPassStopAt: entry.pruneTrigger.postPassStopThreshold,
      latch,
      window: entry.windowTokens,
      derivedFrom: entry.parametersDerivedFrom,
      crossed,
    });
    return crossed;
  }

  function maybeJournalTierBarUnreachable(entry: OpencodeSessionEntry): void {
    void entry;
  }

  async function observeModel(entry: OpencodeSessionEntry, model: unknown): Promise<void> {
    const ref = modelProvenanceOf(model);
    if (ref === null) return;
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
      if (tiered !== null && contextWindowTokens === null && entry.windowTokens === null
        && options.resolveModelWindow !== undefined) {
        const hostWindow = ref.provider === null || ref.model === null
          ? null : await options.resolveModelWindow(ref, entry.sessionId);
        if (hostWindow !== null && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
          entry.windowTokens = hostWindow;
          entry.pruneTrigger.setWindowTokens(hostWindow);
          entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
          applyPolicy(entry);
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
      if (tiered !== null && contextWindowTokens === null && entry.windowTokens === null
        && options.resolveModelWindow !== undefined) {
        const hostWindow = ref.provider === null || ref.model === null
          ? null : await options.resolveModelWindow(ref, entry.sessionId);
        if (hostWindow !== null && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
          entry.windowTokens = hostWindow;
          entry.pruneTrigger.setWindowTokens(hostWindow);
          entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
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
    if (sameModelRef(derivedFrom, ref)
      && !(tiered !== null && contextWindowTokens === null && entry.windowTokens === null)) {
      return;
    }
    entry.reasoningRouteRefused = false;
    const derivedBar = pruneThresholdTokens === null;
    const stale = entry.windowTokens === null ? []
      : [...(derivedBar ? ['bar'] : []), 'window'];
    const hostWindow = options.resolveModelWindow === undefined
      || ref.provider === null || ref.model === null
      ? null : await options.resolveModelWindow(ref, entry.sessionId);
    if (tiered !== null) {
      if (contextWindowTokens === null && hostWindow !== null
        && Number.isSafeInteger(hostWindow) && hostWindow > 0) {
        const windowChanged = entry.windowTokens !== hostWindow;
        entry.windowTokens = hostWindow;
        entry.pruneTrigger.setWindowTokens(hostWindow);
        entry.pruneTrigger.setHostPointTokens(hostPointOfWindow(hostWindow));
        applyPolicy(entry);
        entry.parametersDerivedFrom = ref;
        journal('tier-window-resolved', {
          sessionId: entry.sessionId, scope: 'model-switch', window: hostWindow, ...ref,
        });
        if (windowChanged) entry.tierBarUnreachableJournalled = false;
        maybeJournalTierBarUnreachable(entry);
      } else if (contextWindowTokens === null && options.resolveModelWindow !== undefined) {
        entry.windowTokens = null;
        entry.pruneTrigger.setWindowTokens(null);
        entry.pruneTrigger.setHostPointTokens(null);
        applyPolicy(entry);
        journalWindowUnresolved();
      }
      entry.pruneTrigger.noteColdBoundary();
      entry.tiers = {
        ...entry.tiers,
        trigger: entry.pruneTrigger.snapshot(),
        liveRevision: null,
        wirePerLocal: null,
      };
      entry.persistTierState();
    } else {
      entry.pruneTrigger.noteColdBoundary();
      entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
      entry.persistTierState();
      entry.meterRowStale = true;
    }
    journal('model-change', {
      sessionId: entry.sessionId, from: previous, to: ref,
      generate: 'host-resolved',
      stale,
      derivedFrom,
      parameters: {
        window: { value: entry.windowTokens, derivedFrom },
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

  function revalidateRestoredBaseline(entry: OpencodeSessionEntry): void {
    const stamp = entry.restoredBaselineStamp;
    if (stamp === null || entry.windowTokens === null) return;
    entry.restoredBaselineStamp = null;
    const model = modelKeyOf(entry.observedModel);
    if (!baselineWindowMoved(stamp, entry.windowTokens, model)) return;
    entry.pruneTrigger.noteColdBoundary();
    entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
    journal('baseline-window-changed', {
      sessionId: entry.sessionId,
      fromWindow: stamp.windowTokens, toWindow: entry.windowTokens,
      fromModel: stamp.model, toModel: model,
      reason: 'restart-scale-changed',
    });
  }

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
    const withReceipts = insertReasoningReceipts(result.messages, removals,
      result.outcomes, entry.sessionId);
    if (withReceipts !== messages) {
      (messages as OpencodeMessage[]).splice(0, messages.length, ...withReceipts);
    }
    let applied = 0; let missing = 0; let changed = 0; let reasoningRefused = 0;
    let keepDeleted = false;
    for (const [unitId, outcome] of result.outcomes) {
      if (outcome.kind === 'applied') {
        applied += 1;
        keepDeleted = entry.keptUnits.delete(unitId) || keepDeleted;
      } else if (outcome.kind === 'no-longer-visible') missing += 1;
      else if (outcome.kind === 'unit-changed') changed += 1;
      else reasoningRefused += 1;
    }
    if (keepDeleted) entry.persistAskState();
    journal('window-unavailable', { sessionId: entry.sessionId, requestKind, case: laneCase,
      units: entry.windowPending.length, applied, missing, changed,
      ...(reasoningRefused > 0 ? { reasoningRefused } : {}),
      ...windowFallbackUnitFields(entry.windowPending) });
    return applied > 0;
  }

  function applyLandedWindowFallbackOnRequest(
    entry: OpencodeSessionEntry, messages: readonly OpencodeMessage[],
    requestKind: 'step' | OpencodeRequestOnlyKind,
    landedBefore: ReadonlySet<string> | null = null,
  ): readonly PendingWindowUnit[] {
    const candidates = landedBefore === null ? entry.windowLanded
      : entry.windowLanded.filter(unit => landedBefore.has(unit.unitId));
    if (candidates.length === 0) return [];
    const removals = candidates.map(unit => ({ unit, label: unit.label ?? null }));
    const result = applyWindowUnitRemovals(messages, removals,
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
    const withReceipts = insertReasoningReceipts(result.messages, removals,
      result.outcomes, entry.sessionId);
    if (withReceipts !== result.messages) {
      (messages as OpencodeMessage[]).splice(0, messages.length, ...withReceipts);
    }
    const returnedToPending = requestKind === 'step';
    if (returnedToPending) {
      const caughtIds = new Set(caught.map(unit => unit.unitId));
      entry.windowPending.push(...caught);
      entry.windowLanded = entry.windowLanded.filter(unit => !caughtIds.has(unit.unitId));
      entry.persistAskState();
    }
    journal('window-not-replayed', { sessionId: entry.sessionId, requestKind,
      returnedToPending, units: caught.length,
      ...windowFallbackUnitFields(caught) });
    return caught;
  }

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

  function coldTierBoundary(entry: OpencodeSessionEntry, reason: string): void {
    entry.pruneTrigger.noteColdBoundary();
    entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
    entry.keptUnits.clear();
    entry.persistAskState();
    entry.completedThroughTurnOrdinal = null;
    entry.port.clearCompletedTurnFact?.();
    journal('tier-cold-boundary', { sessionId: entry.sessionId, reason });
  }

  async function transformStep(
    sessionId: string, messages: readonly OpencodeMessage[],
    context: Pick<OpencodeSessionContext, 'system' | 'tools' | 'model'> | null = null,
  ): Promise<void> {
    if (closing) return;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      journal('transform', { reason: 'no-session' });
      return;
    }
    const entry = await sessionFor(sessionId, true);
    if (entry === null) return;
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch {  }
    }
    try {
      await observeModel(entry, context?.model);
    } catch (error) {
      journal('transform-error', { sessionId,
        message: error instanceof Error ? error.message : String(error) });
    }
    revalidateRestoredBaseline(entry);
    if (entry.askInFlight) {
      journal('transform', { sessionId, reason: 'ask-in-flight' });
      return;
    }
    if (entry.t3InFlight !== null) {
      journal('transform', { sessionId, reason: 't3-in-flight' });
      return;
    }
    const abandonedPrompt = abandonedAskPrompt(entry, messages);
    if (abandonedPrompt !== null) {
      journal('ask-abandoned', { sessionId, promptSha256: abandonedPrompt,
        messageCount: messages.length, reason: 'ask-request' });
      return;
    }
    entry.lastMessages = messages;
    entry.lastPrefix = requestPrefixOf(context ?? {});
    const prefix = entry.lastPrefix;
    entry.stepAskFired = false;
    entry.queueArmedThisStep = false;
    promoteShippedNodes(entry);
    const observeRequest = (array: readonly OpencodeMessage[]): SessionSnapshot =>
      entry.port.observe(array, entry.completedThroughTurnOrdinal === null
        ? {} : { completedThroughTurnOrdinal: entry.completedThroughTurnOrdinal });
    let shippedRevision: string | null = null;
    try {
      let tierOutcome: TierBoundaryOutcome | null = null;
      if (tiered !== null) {
        const replay = replayTierState(messages, entry.tiers);
        let ladderRefused = false;
        if (!replay.ok) {
          ladderRefused = true;
          journal('tier-replay-refused', {
            sessionId, reason: replay.reason, detail: replay.detail,
          });
          if (replay.reason === 'tier-anchor-moved' || replay.reason === 'invalid-span') {
            coldTierBoundary(entry, replay.reason);
          }
        } else if (replay.applied) {
          (messages as OpencodeMessage[]).splice(0, messages.length, ...replay.messages);
        }
        if (!ladderRefused) {
          if (entry.deferredApply) {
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
                  (next as { t2ArmUnserved?: boolean }).t2ArmUnserved = true;
                }
                entry.tiers = next;
                entry.persistTierState();
              },
              journal: (kind, fields) => {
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
            if (outcome.spliced) {
              entry.completedThroughTurnOrdinal = null;
              entry.port.clearCompletedTurnFact?.();
            }
          }
        }
      }
      if (tierOutcome !== null && tierOutcome.owedSummary !== null) {
        await summarizeOwedAtRequest(entry, messages as OpencodeMessage[],
          tierOutcome.owedSummary);
      }
      let observed = observeRequest(messages);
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
      if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
      if (result.status === 'applied' && (result.removedBytes ?? 0) > 0) {
        entry.meterRowStale = true;
      }
      const landedBefore = new Set(entry.windowLanded.map(unit => unit.unitId));
      if (askGrammar !== undefined) {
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
        const deferred = entry.deferredApply;
        const post = observeRequest(messages);
        const crossed = deferred
          ? false
          : (tiered !== null
            ? tierOutcome?.t1Crossed === true
            : (entry.pruneTrigger.enabled ? observeDepth(entry, post, prefix) : true));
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
          if (entry.pruneTrigger.enabled) {
            const noSend = outcome === 'no-table' || outcome === 'claimed-revision'
              || outcome === 'claimed-unit' || outcome === 'ask-in-flight';
            if (noSend
              && (entry.seenNodeIds.size === 0 || buildThrew || standdown !== null)) {
              entry.pruneTrigger.notePassSkipped();
            } else if (tiered !== null && tierOutcome?.t1Crossed === true) {
              entry.pruneTrigger.noteT1Completed();
              entry.meterRowStale = true;
            } else {
              entry.pruneTrigger.notePassCompleted();
              entry.meterRowStale = true;
            }
          }
        }
        let deferredRemoved = false;
        const bankedThisFiring: PendingWindowUnit[] = [];
        if (batch !== null) {
          const snap = observeRequest(messages);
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
              onWithheld: async (outcome) => {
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
              onApplied: ({ removals, bytes, wholeBytes, keptLines, droppedLines }) => {
                entry.addCrematedBytes(t1CrematedDelta(bytes));
                emitRpcEvent(CREMATE_RPC_EVENT_APPLIED, {
                  [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
                  [CREMATE_RPC_FIELD_REMOVALS]: removals,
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
        if (deferred) {
          const verdictsRemain = entry.askVerdicts.size > 0;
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
            if (entry.deferredT1Pass && tiered !== null) {
              entry.pruneTrigger.noteT1Completed();
            } else {
              entry.pruneTrigger.notePassCompleted();
            }
            entry.meterRowStale = true;
            entry.deferredT1Pass = false;
          }
        } else if (batch !== null) {
          const verdictsRemain = entry.askVerdicts.size > 0;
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
        entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
        if (tiered === null) entry.persistTierState();
        entry.persistAskState();
      }
      const fallbackApplied = applyWindowFallbackOnRequest(entry, messages, 'step');
      const replayApplied =
        applyLandedWindowFallbackOnRequest(entry, messages, 'step', landedBefore).length > 0;
      const shipped: SessionSnapshot = committed || fallbackApplied || replayApplied
        ? observeRequest(messages) : await entry.port.snapshot();
      shippedRevision = shipped.revision;
      entry.lastShippedRevision = shipped.revision;
      entry.lastShippedLocalEstimate = tiered === null
        ? null : estimateMessagesTokens(messages);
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
      if (tiered !== null) entry.lastMessages = [...messages];
      persistRequest(entry, sessionId, messages, shippedRevision);
    }
  }

  async function setOwnWindowRecordResult(
    entry: OpencodeSessionEntry, input: OpencodeSessionContext,
  ): Promise<boolean> {
    const claim: WindowRecordClaim = await claimOwnWindowRecord({
      sessionId: entry.sessionId, state: entry.windowAsk,
      ...(sessionContext === undefined ? {} : { sessionContext }),
    });
    if (!claim.ours) return false;
    const slot = input as { result?: unknown };
    const arrayUnchanged = (): Record<string, unknown> => ({
      summary: '',
      native: { messages: JSON.parse(JSON.stringify(input.messages)) },
      metadata: { racoonsWindow: 'unchanged' },
    });
    const closeClaim = (): void => {
      entry.windowAsk.askedRecordId = null;
      entry.windowAsk.refusedRecordId = entry.windowAsk.recordId;
      entry.windowAsk.requested = false;
    };
    try {
      const hookModel = modelProvenanceOf(input.model);
      if (entry.observedModel === null || hookModel === null) {
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'session-model-unknown',
          ...(hookModel === null ? {} : { hookModel }),
          ...(entry.observedModel === null ? {} : { sessionModel: entry.observedModel }) });
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      if (!sameModelRef(hookModel, entry.observedModel)) {
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'compaction-model-differs',
          hookModel, sessionModel: entry.observedModel });
        entry.windowAsk.stoodDown = true;
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      if (entry.windowPending.length === 0) {
        journal('window-refused', { sessionId: entry.sessionId, recordId: claim.recordId,
          way: claim.way, reason: 'no-pending-units' });
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      const built = buildStoredRemovalWindow(input.messages,
        entry.windowPending.map(unit => ({ unit, label: unit.label ?? null })),
        { sessionId: entry.sessionId,
          ...(entry.reasoningRouteRefused ? { reasoningRouteRefused: true } : {}) });
      entry.windowReceiptBytes = new Map<UnitId, number>(built.receiptBytes);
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
        closeClaim();
        slot.result = arrayUnchanged();
        return true;
      }
      slot.result = { summary: built.summary, native: { messages: built.window },
        metadata: { racoonsWindow: 'stored-removal' } };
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
        entry.keptUnits.delete(unit.unitId);
      }
      entry.persistAskState();
    }
    entry.windowAsk.requested = false;
    entry.windowAsk.recordId = null;
    entry.windowAsk.askedRecordId = null;
    entry.windowFailed = false;
    entry.windowAsk.refusedRecordId = null;
    journal(cause === 'unchanged' ? 'window-unchanged' : 'window-applied', {
      sessionId: entry.sessionId, recordId,
      units: windowLandedUnits(pending,
        cause === 'unchanged' ? new Map<UnitId, number>() : entry.windowReceiptBytes),
      cause, generation: entry.compactionGeneration,
    });
    return cause;
  }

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
    const keepID = typeof cutEndMsg.id === 'string' && cutEndMsg.id.length > 0
      ? cutEndMsg.id : null;
    if (keepID === null) return skip('anchor-failed');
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
    const afterLocal = Math.max(0,
      estimateMessagesTokens(messages) - shadowedTokenCount + replacementTokenCount);
    const afterScaled = Math.round(afterLocal * (nextTiers.wirePerLocal ?? 1));
    entry.compactionGeneration += 1;
    entry.pruneTrigger.noteTierSpliceCompleted(afterScaled);
    entry.tiers = {
      ...nextTiers, trigger: entry.pruneTrigger.snapshot(), liveRevision: null,
    };
    entry.persistTierState();
    entry.addCrematedBytes(landedCrematedDelta(
      't3', nextTiers.summaries[nextTiers.summaries.length - 1]));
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
      entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
      entry.persistTierState();
    }
  }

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
      const removedLocalTokens = Math.max(0, localBefore - estimateMessagesTokens(messages));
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
      if (batch === null) {
        return finish(true, Math.round(localBefore * scale), { asked: false });
      }

      let answers: ReadonlyMap<UnitId, WireAnswer> = new Map();
      let asked = false;
      if (batch.prompt !== null && !suppressAsk) {
        if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
          return finish(false, prePassReading, { asked: false, code: 'compaction-stale' });
        }
        const sent = await askPass(entry, 'compaction', batch);
        answers = sent.answers;
        asked = sent.outcome === 'fired';
        if (sent.outcome === 'attempted' || sent.outcome === 'ask-in-flight') {
          return finish(false, prePassReading, {
            asked, askOutcome: sent.outcome, code: sent.outcome,
          });
        }
      }
      if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
        return finish(false, prePassReading, { asked, code: 'compaction-stale' });
      }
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
            onApplied: ({ bytes }) => {
              entry.addCrematedBytes(t1CrematedDelta(bytes));
            },
          });
        } catch (error) {
          return finish(false, prePassReading, {
            asked, code: 'apply', message: error instanceof Error ? error.message : String(error),
          });
        }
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
      if (entry.hostCompactionGeneration === startedHostCompactionGeneration) {
        entry.pruneTrigger.noteT1Completed();
        entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
        entry.persistTierState();
      }
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch {  }
      }
    }
  }

  async function classifyCompactionCall(
    entry: OpencodeSessionEntry, hookMessages: readonly OpencodeMessage[] | null,
  ): Promise<'full' | 'prefix'> {
    const last = hookMessages === null ? undefined : hookMessages[hookMessages.length - 1];
    if (last === undefined || sessionContext === undefined) return 'prefix';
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
      return typeof rowId === 'string' && rowId.length > 0 && rowId === anchorId
        ? 'full' : 'prefix';
    }
    return 'prefix';
  }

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

  async function answerCompactionWithQueuedFold(
    entry: OpencodeSessionEntry, input: OpencodeSessionContext,
  ): Promise<'answered' | 'pass-applied' | 'unchanged'> {
    if (manualCompactions.has(entry.sessionId)) return 'unchanged';
    if (tiered === null) return 'unchanged';
    const sessionId = entry.sessionId;
    const startedHostCompactionGeneration = entry.hostCompactionGeneration;
    const windowTokens = entry.windowTokens;
    const softLine = entry.pruneTrigger.t2SoftLine;
    const hostMessages = Array.isArray(input.messages)
      ? input.messages as OpencodeMessage[] : null;
    const firstHookMessageId = hostMessages !== null && hostMessages[0] !== undefined
      && typeof hostMessages[0].id === 'string' && hostMessages[0].id.length > 0
      ? hostMessages[0].id : null;
    const localEstimate = hostMessages === null ? 0 : estimateMessagesTokens(hostMessages);
    const scale = entry.tiers.wirePerLocal ?? 1;
    const fallback = (reason: string): 'unchanged' => {
      journal('tier-hijack-fallback', {
        sessionId, requestKind: 'compaction', reason,
        ...(windowTokens === null ? {} : { window: windowTokens }),
        ...(softLine === null ? {} : { softLine }),
        t2Queued: entry.pruneTrigger.tierTwoQueued,
        ...(entry.tiers.manualT2 === true ? { manualT2: true } : {}),
      });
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
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch {  }
      }
    }

    if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
      return fallback('compaction-stale');
    }
    if (!preludeOk) return fallback('prelude-failed');
    const manualFold = entry.tiers.manualT2 === true;
    entry.pruneTrigger.consumeT2Queue();
    entry.queueArmedThisStep = false;
    if (manualFold) {
      entry.tiers = { ...entry.tiers, manualT2: false };
      journal('cremate-command', { sessionId, item: MANUAL_T2_LABEL, tier: 't2',
        decision: 'fold', order: 'fold-at-next-compaction', queued: true });
    }
    entry.tiers = {
      ...entry.tiers, t2ArmUnserved: false,
      trigger: entry.pruneTrigger.snapshot(),
    };
    entry.persistTierState();
    const pass = await runForcedT1Pass(
      entry, messages, scale, reading, startedHostCompactionGeneration,
      entry.stepAskFired);
    if (entry.hostCompactionGeneration !== startedHostCompactionGeneration) {
      journal('tier-hijack-fallback', {
        sessionId, requestKind: 'compaction', reason: 'compaction-stale',
        generation: entry.hostCompactionGeneration,
        startedGeneration: startedHostCompactionGeneration,
      });
      return pass.ok ? 'pass-applied' : 'unchanged';
    }
    const postPassReading = pass.reading;
    const postPassLocalEstimate = estimateMessagesTokens(messages);
    let foldOnlyReason: 'prefix-call' | 'invalid-window' | null = null;
    let foldOnlyCall: 'full' | 'prefix' | null = null;
    let tierOneSufficed = false;
    if (pass.ok && postPassReading < softLine) {
      const callKind = await classifyCompactionCall(entry, hostMessages);
      if (!manualFold && callKind === 'full' && providerPairedMessages(messages)) {
        if (firstHookMessageId === null) {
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
    const afterFallthrough = (answered: boolean): 'answered' | 'pass-applied' | 'unchanged' =>
      answered ? 'answered' : pass.ok ? 'pass-applied' : 'unchanged';
    const skipAndSummarize = async (
      reason: string, extra: Record<string, unknown> = {},
    ): Promise<'answered' | 'pass-applied' | 'unchanged'> => {
      skip(reason, extra);
      return afterFallthrough(
        await summarizeAtHijack(entry, input, messages, startedHostCompactionGeneration));
    };
    const concludeFold = skipAndSummarize;
    const extraReasoningMessageIds = reasoningMessageIdsOf(entry);
    const cut = planOpencodeTierCut(messages, tiered.keepReasoningTurns,
      extraReasoningMessageIds === undefined ? {} : { extraReasoningMessageIds });
    if (!cut.ok) return concludeFold(cut.reason);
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
    const postFoldTokens = Math.max(0, postPassReading - saving);
    const t3SoftLine = entry.pruneTrigger.t3SoftLine;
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
    entry.addCrematedBytes(landedCrematedDelta('t2', nextTiers.fold));
    entry.completedThroughTurnOrdinal = null;
    entry.port.clearCompletedTurnFact?.();
    entry.foldAwaitingHostRecord = true;
    (input as { result?: unknown }).result = {
      summary: text,
      metadata: { keepID, racoonsTier: 'folded' },
    };
    return 'answered';
  }

  async function waitForAskAndApply(
    entry: OpencodeSessionEntry,
  ): Promise<{ readonly settled: boolean; readonly waitedMs: number; readonly boundMs: number }> {
    const startedAtMs = clock.nowMs();
    const askDeadlineAtMs = entry.askInFlight ? entry.askWaitDeadlineAtMs : null;
    let boundMs = askDeadlineAtMs === null
      ? OPENCODE_ASK_TIMEOUT_MS
      : Math.max(0, askDeadlineAtMs - startedAtMs);
    let deadlineAtMs = startedAtMs + boundMs;
    const sleepFor = (ms: number): Promise<void> => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, Math.floor(ms)));
      timer.unref?.();
    });
    const waitWithin = async (promise: Promise<void>): Promise<boolean> => Promise.race([
      promise.then(() => true),
      sleepFor(deadlineAtMs - clock.nowMs()).then(() => false),
    ]);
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
    if (closing) return;
    const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
    const skip = (reason: OpencodeRequestOnlyReason, extra: Record<string, unknown> = {}): void => {
      journal('request-only', { sessionId: sessionId.length === 0 ? null : sessionId,
        requestKind: kind, applied: false, reason, ...extra });
    };
    if (sessionId.length === 0) { skip('no-session'); return; }
    let entry = sessions.get(sessionId);
    if (entry === undefined) {
      const opened = await sessionFor(sessionId);
      if (opened !== null) entry = opened;
    }
    if (entry === undefined) {
      if (tiered !== null && kind === 'compaction' && Array.isArray(input.messages)) {
        let coldTiers: DurableTierState | null = null;
        try {
          const target = sessionStorage(selection, sessionId);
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
    if (kind === 'generate' && entry.t3InFlight !== null && Array.isArray(input.messages)) {
      if (matchAndApplyT3GenerateHook(entry.t3InFlight, input.messages as OpencodeMessage[])) {
        journal('tier-replay', { sessionId, via: 'generate', kind: 't3' });
        return;
      }
      journal('t3-sentinel-miss', { sessionId,
        reason: 'the live T3 prompt is not this generate request; the summary fails closed '
          + 'as prefix-unconfirmed and this request continues as a request-only generate '
          + '(settled removals may still apply)' });
    }
    let ours = false;
    if (kind === 'compaction') {
      ours = await setOwnWindowRecordResult(entry, input);
    }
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
      skip('ask-waited', {
        waitedMs: waited.waitedMs, boundMs: waited.boundMs, retryable: false,
      });
    }
    if (entry.requestOnlyGate !== null) { skip('busy', { active: 'request-only' }); return; }
    if (entry.applyInFlight) { skip('busy', { active: 'apply' }); return; }
    if (entry.askInFlight && kind !== 'generate') { skip('busy', { active: 'ask' }); return; }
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
        journal('tier-replay-refused', {
          sessionId, requestKind: kind, reason: replay.reason, detail: replay.detail,
        });
      }
    }
    if (kind === 'compaction' && !ours) {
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
        ...(entry.windowTokens === null
          ? { contentEstimate: window } : { window: entry.windowTokens }),
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.committed === undefined ? {} : { committed: outcome.committed }),
        ...(outcome.staleVerdicts ? { staleVerdicts: true } : {}),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        ...(outcome.origins === undefined ? {} : { origins: outcome.origins }),
        ...(outcome.refusal === undefined ? {} : { refusal: {
          code: outcome.refusal.code, reason: outcome.refusal.reason,
          detail: outcome.refusal.detail,
        } }),
      });
      applyWindowFallbackOnRequest(entry, messages, kind);
      applyLandedWindowFallbackOnRequest(entry, messages, kind);
    } catch (error) {
      journal('request-only-error', { sessionId, requestKind: kind, stage: 'apply',
        message: error instanceof Error ? error.message : String(error) });
    } finally {
      entry.requestOnlyGate = null;
      release();
      if (entry.lastMessages !== null && entry.lastMessages !== messages) {
        try { entry.port.observe(entry.lastMessages); } catch {  }
      }
    }
  }

  function sha256Of(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  }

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

type OpencodeAskOrigin = 'step' | 'idle' | 'command' | 'compaction';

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

  type AskOutcome = 'fired' | 'attempted' | 'no-table' | 'claimed-revision'
    | 'claimed-unit' | 'ask-in-flight';

  function unitClaimSuppressed(batch: OpencodeAskBatch | null): boolean {
    return batch !== null && batch.rows.length === 0 && batch.dropped.asked > 0;
  }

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
    if (entry.askInFlight) return { outcome: 'ask-in-flight', answers: new Map() };
    if (entry.askedRevisions.has(batch.revision)) {
      return { outcome: 'claimed-revision', answers: new Map() };
    }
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

  function settleCompactionRearm(entry: OpencodeSessionEntry): void {
    if (!entry.compactionRearmDeferred || entry.askInFlight || entry.applyInFlight) return;
    entry.compactionRearmDeferred = false;
    if (!entry.pruneTrigger.enabled) return;
    entry.pruneTrigger.noteNativeCompaction();
    entry.pruneTrigger.noteColdBoundary();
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
    entry.askedRevisions.add(batch.revision);
    for (const unitId of batch.unitIds) entry.askedUnitIds.add(unitId);
    entry.persistAskState();
    entry.askGeneration = entry.hostCompactionGeneration;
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
      grammar: askGrammar,
      promptGrammar: OPENCODE_ASK_PROMPT_GRAMMAR,
      generation: entry.askGeneration,
      round: batch.round,
      cadence: entry.pruneTrigger.enabled ? 'depth' : 'per-revision',
      rowCount: batch.rows.length, indices: [...batch.indices],
      unitIds: [...batch.unitIds], promptSha256, promptChars: batch.prompt?.length ?? 0,
      floorBytes: batch.floorBytes, dropped: batch.dropped,
      retry: OPENCODE_ASK_RETRY, refusedRetry: OPENCODE_ASK_REFUSED_RETRY,
      timeoutMs: askTimeoutMs,
    };
    const releaseForRetry = (): void => {
      for (const unitId of batch.unitIds) {
        if (entry.retriedUnitIds.has(unitId)) continue;
        entry.askedUnitIds.delete(unitId);
        entry.retriedUnitIds.add(unitId);
      }
    };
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
      entry.persistAskState();
      return { outcome: 'attempted', answers: new Map() };
    };
    let text = '';
    let usage: OpencodeUsageRow | null = null;
    const countUnreadableFire = (): void => {
      entry.askFires += 1;
      entry.persistAskState();
    };
    try {
      const call = generate({ sessionID: entry.sessionId, prompt: batch.prompt ?? '' });
      const abandon = (): void => {
        entry.abandonedAsks += 1;
        const settled = (): void => {
          if (entry.abandonedAsksConsumed > 0) entry.abandonedAsksConsumed -= 1;
          else entry.abandonedAsks -= 1;
        };
        void call.then(settled, settled);
      };
      const raced = await (async () => {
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
        abandon();
        journal('ask-close', {
          ...claimed, stage: 'close', durationMs: clock.nowMs() - startedAtMs,
          applied: false, requestKind: 'ask',
          abandonedPromptSha256: promptSha256,
        });
        return { outcome: 'attempted', answers: new Map() };
      }
      if (race.status === 'timeout') {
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
      usage = generateUsageRow(answer, `ask:${String(entry.askFires + 1)}`);
    } catch (error) {
      return fail('generate', error instanceof Error ? error.message : String(error));
    }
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
    entry.askFires += 1;
    const outcome = bookkeepAnswers(entry, batch, parsed);
    if (entry.askVerdicts.size > 0) entry.verdictGeneration = entry.askGeneration;
    entry.persistAskState();
    const answers = new Map<UnitId, WireAnswer>();
    for (const row of parsed) {
      if (row.status !== 'answered') continue;
      const action = row.answer.verdict.action;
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
      parsed: parsed.map(row => row.status === 'answered'
        ? { index: row.index, status: row.status, action: row.answer.verdict.action }
        : { index: row.index, status: row.status, code: row.code,
          ...(row.detail === undefined ? {} : { detail: row.detail }) }),
      durationMs: clock.nowMs() - startedAtMs,
      applied: false,
      requestKind: 'ask',
      usage: usage === null
        ? null : { ...usage.usage, reasoningTokens: usage.reasoningTokens },
      cacheReadTokens: usage?.cacheReadTokens ?? null,
      cacheWriteTokens: usage?.cacheWriteTokens ?? null,
      costUsd: usage?.costUsd ?? null,
      usageSource: usage === null ? 'unmeasured-host' : 'host-generate',
    });
    if (outcome.refused.length > 0) {
      const corrected = await sendCorrectionTurn(
        entry, batch, outcome.refused, claimed, generate, startedAtMs);
      for (const [unitId, answer] of corrected) answers.set(unitId, answer);
    }
    return { outcome: 'fired', answers };
  }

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
          entry.durableAskVerdicts.set(unitId, {
            unitId, nodeId: unit.nodeId, answer: row.answer,
          });
        } else if (action === 'keepall') {
          entry.askedUnitIds.delete(unitId);
          kept.push({ index: row.index, unitId, action: 'keepall' });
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
      retried: rows.map(row => ({ index: row.index, unitId: row.unit.id })),
    };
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
    if (entry.askVerdicts.size > 0) entry.verdictGeneration = entry.askGeneration;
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

  type AskRace<T> =
    | { readonly status: 'answered'; readonly value: T }
    | { readonly status: 'interrupted' }
    | { readonly status: 'timeout' }
    | { readonly status: 'closed' }
    | { readonly status: 'rejected'; readonly error: unknown };

  function askWithinDeadline<T>(
    value: Promise<T>, timeoutMs: number, closeSignal: Promise<void>,
    interruptSignal?: Promise<void>,
  ): Promise<AskRace<T>> {
    const settled: Promise<AskRace<T>> = value.then(
      resolved => ({ status: 'answered' as const, value: resolved }),
      error => ({ status: 'rejected' as const, error }));
    const racers: Promise<AskRace<T>>[] = [settled];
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
  type RequestRestore =
    | { readonly kind: 'none' }
    | { readonly kind: 'restored'; readonly entry: OpencodeSessionEntry }
    | { readonly kind: 'refused' };

  async function restoreRequest(sessionId: string): Promise<RequestRestore> {
    let target: StorageTarget;
    try {
      target = sessionStorage(selection, sessionId);
    } catch {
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
async function cremateT2(sessionId: string): Promise<OpencodeCremateResult> {
  const refusal = (reason: OpencodeCremateReason): OpencodeCremateResult => {
    journal('cremate-command', { sessionId: sessionId === '' ? null : sessionId,
      item: MANUAL_T2_LABEL, tier: 't2', decision: 'order',
      order: 'fold-at-next-compaction', reason });
    return { fired: false, reason, rows: 0 };
  };
  if (closing) return refusal('closing');
  if (cremateInFlight.has(sessionId)) return refusal('busy');
  const entry = sessionId === '' ? undefined : sessions.get(sessionId);
  if (entry === undefined) return refusal('no-session');
  if (tiered === null) return refusal('tiered-off');
  entry.tiers = { ...entry.tiers, manualT2: true, t2ArmUnserved: true,
    trigger: entry.pruneTrigger.snapshot() };
  entry.persistTierState();
  journal('cremate-command', { sessionId, item: MANUAL_T2_LABEL, tier: 't2',
    decision: 'order', order: 'fold-at-next-compaction', queued: false,
    window: entry.windowTokens, softLine: entry.pruneTrigger.t2SoftLine });
  return { fired: false, reason: 'ordered', rows: 0 };
}

  async function runCremate(sessionId: string): Promise<OpencodeCremateResult> {
    const refuse = (reason: OpencodeCremateReason): OpencodeCremateResult => {
      emitRpcEvent(CREMATE_RPC_EVENT_FAILED, {
        [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
        [CREMATE_RPC_FIELD_REASON]: reason,
      });
      return { fired: false, reason, rows: 0 };
    };
    if (closing) {
      if (!disposeComplete) {
        journal('cremate', { sessionId: sessionId || null, fired: false, reason: 'closing' });
      }
      return refuse('closing');
    }
    let entry = sessions.get(sessionId);
    if ((entry === undefined || entry.lastMessages === null) && askGrammar !== undefined) {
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
    let tabledNothing = false;
    try {
      if (entry.applyInFlight) {
        skipped = true;
        journal('cremate', { sessionId, fired: false, reason: 'busy', active: 'apply' });
        return refuse('busy');
      }
      if (entry.requestOnlyGate !== null) {
        try { await entry.requestOnlyGate; } catch {  }
      }
      if (entry.askInFlight || entry.t3InFlight !== null) {
        skipped = true;
        journal('cremate', { sessionId, fired: false, reason: 'ask-in-flight' });
        return refuse('ask-in-flight');
      }
      const standdown = await opencodeAskStanddown(entry.ledger, entry.sessionId);
      if (standdown !== null) {
        skipped = true;
        journalAskStanddown(entry, 'command', standdown);
        return refuse('ask-standdown');
      }
      entry.passRound += 1;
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
        journal('cremate', { sessionId, fired: false, reason: 'error' });
        return refuse('error');
      }
      if (batch === null || batch.prompt === null) {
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
      emitRpcEvent(CREMATE_RPC_EVENT_STARTED, {
        [CREMATE_RPC_FIELD_SESSION_ID]: sessionId,
        [CREMATE_RPC_FIELD_TRIGGER]: CREMATE_RPC_TRIGGER_MANUAL,
      });
      const sent = await askPass(entry, 'command', batch);
      const fired = sent.outcome === 'fired' && sent.answers.size > 0;
      deferred = fired;
      let reason: OpencodeCremateReason;
      if (sent.outcome === 'fired') reason = fired ? 'table' : 'no-fire';
      else if (sent.outcome === 'attempted') reason = 'ask-failed';
      else if (sent.outcome === 'claimed-revision' || sent.outcome === 'ask-in-flight') {
        reason = sent.outcome;
      } else if (sent.outcome === 'claimed-unit') reason = 'claimed-unit';
      else {
        reason = 'no-rows';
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
        entry.deferredT1Pass = tiered !== null;
      } else if (!skipped && entry.pruneTrigger.enabled && !buildThrew) {
        if (tabledNothing) {
          entry.pruneTrigger.notePassSkipped();
        } else {
          if (tiered !== null) entry.pruneTrigger.noteT1Completed();
          else entry.pruneTrigger.notePassCompleted();
          entry.meterRowStale = true;
        }
      }
    }
  }

  async function idleAsk(
    entry: OpencodeSessionEntry, sessionId: string,
  ): Promise<SessionSnapshot | null> {
    if (entry.lastMessages === null) return null;
    if (entry.applyInFlight) {
      journal('at-rest', { sessionId, reason: 'busy', status: 'skipped', active: 'apply' });
      return null;
    }
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch {  }
    }
    if (askGrammar === undefined || entry.stepAskFired) return null;
    let idleSnapshot: SessionSnapshot | null = null;
    let crossed = false;
    let sent: { readonly outcome: AskOutcome;
      readonly answers: ReadonlyMap<UnitId, WireAnswer> } | null = null;
    let buildThrew = false;
    let standdown: OpencodeAskStanddownReason | null = null;
    try {
      revalidateRestoredBaseline(entry);
      idleSnapshot = entry.port.observe(entry.lastMessages);
      crossed = tiered !== null ? false
        : (entry.pruneTrigger.enabled ? observeDepth(entry, idleSnapshot, entry.lastPrefix) : true);
      if (crossed) {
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
            sent = { outcome: 'claimed-unit', answers: new Map() };
          }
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
      journal('ask-error', { sessionId, origin: 'idle', stage: 'idle',
        message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (crossed && entry.pruneTrigger.enabled) {
        if (sent !== null && sent.outcome === 'fired' && sent.answers.size > 0) {
          entry.deferredApply = true;
          entry.deferredFailures = 0;
        } else if (sent === null
          && (entry.seenNodeIds.size === 0 || buildThrew || standdown !== null)) {
          entry.pruneTrigger.notePassSkipped();
        } else {
          entry.pruneTrigger.notePassCompleted();
        }
      }
    }
    return idleSnapshot;
  }

  async function idlePass(
    sessionId: string, askOnEvent: boolean = idleAskOnEvent,
  ): Promise<void> {
    if (closing) {
      if (!disposeComplete) {
        journal('at-rest', { sessionId, reason: 'closing', status: 'skipped' });
      }
      return;
    }
    const entry = sessions.get(sessionId);
    if (entry === undefined || entry.lastMessages === null) return;
    if (entry.applyInFlight) {
      journal('at-rest', { sessionId, reason: 'busy', status: 'skipped', active: 'apply' });
      return;
    }
    if (entry.requestOnlyGate !== null) {
      try { await entry.requestOnlyGate; } catch {  }
      if (closing) return;
    }
    const idleSnapshot = askOnEvent && !entry.askInFlight && entry.t3InFlight === null
      ? await idleAsk(entry, sessionId) : null;
    try {
      const observed = idleSnapshot ?? entry.port.observe(entry.lastMessages);
      if (!entry.askInFlight && entry.t3InFlight === null) {
        entry.completedThroughTurnOrdinal = Math.max(
          entry.completedThroughTurnOrdinal ?? -1, observed.currentTurnOrdinal);
      }
      const eventId = `oc:${sessionId}:idle:${observed.revision}`;
      journal('at-rest', { sessionId, eventId, reason: 'turn-end', status: 'observed' });
      journal('commit', { sessionId, eventId, committed: false, reason: 'no-array' });
    } catch (error) {
      journal('at-rest-error', { sessionId,
        message: error instanceof Error ? error.message : String(error) });
    }
  }
  async function idleHookAsk(sessionId: string): Promise<void> {
    if (closing) {
      if (!disposeComplete) {
        journal('at-rest', { sessionId, reason: 'closing', status: 'skipped' });
      }
      return;
    }
    const entry = sessions.get(sessionId);
    if (entry === undefined || entry.lastMessages === null) return;
    if (entry.askInFlight || entry.t3InFlight !== null) return;
    await idleAsk(entry, sessionId);
  }
  async function event(
    value: OpencodeHostEvent, idleEventAsks: boolean = idleAskOnEvent,
  ): Promise<void> {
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
    if (type === 'session.revert.staged' || type === 'session.revert.committed') {
      const entry = sessions.get(sessionId);
      if (entry !== undefined) {
        entry.completedThroughTurnOrdinal = null;
        entry.port.clearCompletedTurnFact?.();
        if (type === 'session.revert.committed') {
          if (tiered !== null) {
            entry.hostCompactionGeneration += 1;
            entry.pruneTrigger.noteColdBoundary();
            entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
            entry.keptUnits.clear();
            entry.persistAskState();
          } else {
            entry.pruneTrigger.noteColdBoundary();
            entry.meterRowStale = true;
            entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
            entry.keptUnits.clear();
            entry.persistTierState();
            entry.persistAskState();
          }
        }
      }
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
      if (phase === 'started') {
        if (data['reason'] === 'manual') manualCompactions.add(sessionId);
        else manualCompactions.delete(sessionId);
      } else if (phase === 'ended' || phase === 'failed') {
        manualCompactions.delete(sessionId);
      }
      if (entry !== undefined && (phase === 'started' || phase === 'ended')) {
        entry.compactionGeneration += 1;
      }
      let recordSettled = false;
      if (entry !== undefined && entry.windowAsk.recordId !== null) {
        const recordId = entry.windowAsk.recordId;
        if (phase === 'ended') {
          const landing = await settleWindowRecordLanding(entry);
          const ownEndedSpent = entry.windowAsk.endedRecordId === recordId;
          recordSettled = !ownEndedSpent
            && (landing.verdict === 'running'
              || (landing.verdict === 'landed' && landing.newest)
              || (landing.verdict === 'unconfirmed'
                && entry.windowAsk.startedRecordId === recordId));
          if (recordSettled || entry.windowAsk.startedRecordId === recordId) {
            entry.windowAsk.endedRecordId = recordId;
          } else if (!ownEndedSpent && landing.verdict === 'unconfirmed') {
            entry.windowAsk.endedRecordId = recordId;
            entry.windowAsk.unconfirmedEndedRecordId = recordId;
          }
        } else if (phase === 'failed' && data['inputID'] === recordId) {
          failWindowRecord(entry);
          recordSettled = true;
        } else if ((phase === 'started' || phase === 'delta')
          && data['inputID'] === recordId) {
          entry.windowAsk.startedRecordId = recordId;
          if (phase === 'started'
            && entry.windowAsk.unconfirmedEndedRecordId === recordId) {
            entry.windowAsk.unconfirmedEndedRecordId = null;
            if (entry.windowAsk.endedRecordId === recordId) {
              entry.windowAsk.endedRecordId = null;
            }
          }
          recordSettled = true;
        }
      }
      if (entry !== undefined && (phase === 'started' || phase === 'ended') && !recordSettled) {
        const ownStartOfHook = phase === 'started' && entry.compactionHookInFlight
          && !entry.compactionHookOwnStartSeen;
        if (ownStartOfHook) entry.compactionHookOwnStartSeen = true;
        else entry.hostCompactionGeneration += 1;
      }
      if (phase === 'ended') {
        if (entry !== undefined) {
          entry.meterRowStale = true;
          entry.foldAwaitingHostRecord = false;
        }
        dropHeldRequest(entry, sessionId);
      }
      if (!recordSettled) {
        if (entry !== undefined && phase === 'failed' && entry.foldAwaitingHostRecord) {
          entry.foldAwaitingHostRecord = false;
          const dropped = entry.tiers.fold;
          entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
          entry.persistTierState();
          journal('t2-fold-record-cleared', { sessionId, reason: 'compaction-failed',
            ...(dropped === null ? {} : { textLength: dropped.text.length,
              shadowedCount: dropped.shadowedCount }) });
        }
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
            if (tiered !== null) {
              entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
              entry.keptUnits.clear();
              entry.persistAskState();
            } else {
              entry.tiers = { ...entry.tiers, trigger: entry.pruneTrigger.snapshot() };
              entry.keptUnits.clear();
              entry.persistTierState();
              entry.persistAskState();
            }
            entry.completedThroughTurnOrdinal = null;
            entry.port.clearCompletedTurnFact?.();
          } else {
            entry.pruneTrigger.noteNativeCompaction();
            if (entry.pruneTrigger.enabled) {
              entry.pruneTrigger.noteColdBoundary();
            }
            entry.completedThroughTurnOrdinal = null;
            entry.port.clearCompletedTurnFact?.();
            if (tiered !== null) {
              entry.tiers = { ...emptyTierState(), trigger: entry.pruneTrigger.snapshot() };
              entry.keptUnits.clear();
              entry.persistAskState();
            } else {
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
  }

  async function afterTool(input: OpencodeAfterToolInput): Promise<void> {
    if (closing) return;
    const sessionId = typeof input.sessionID === 'string' ? input.sessionID : '';
    const callId = typeof input.id === 'string' ? input.id : '';
    const tool = typeof input.tool === 'string' ? input.tool : '';
    journal('tool-observed', { sessionId, tool, callId,
      ...(tool === OPENCODE_RECALL_TOOL_NAME
        ? { answered: input.status === 'completed' } : {}) });
  }

  function contextFreeSession(): string {
    if (sessions.size === 1) return [...sessions.keys()][0] as string;
    if (sessions.size > 1) {
      throw new Error(`cremator: necromancy refused: ${String(sessions.size)} live sessions and `
        + 'no caller session in the host tool context; the call must name its session');
    }
    throw new Error('cremator: necromancy has no live session to read from');
  }

  async function recallRecord(
    id: Parameters<Ledger['recall']>[0], contextSessionId: string | null,
  ) {
    const sessionId = contextSessionId ?? contextFreeSession();
    const entry = await sessionFor(sessionId);
    if (entry === null) throw new Error('cremator: recall has no ledger for this session');
    return opencodeRecallThroughFork(entry)(id);
  }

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
    ...(options.journalFile === undefined ? {}
      : selection.kind === 'durable' ? { journalArchive: options.journalFile }
        : { journalFile: options.journalFile }),
    ...(mountLock === null ? {} : { record: mountLock.path }),
    mounts: liveMounts,
    tools: tool.name,
    excludeTools: [...(options.excludeTools ?? [])],
    askGrammar: askGrammar ?? null,
    ...(askGrammar === undefined ? {} : {
      askFloorBytes: OPENCODE_ASK_FLOOR_BYTES,
      askRetry: OPENCODE_ASK_RETRY,
      askRefusedRetry: OPENCODE_ASK_REFUSED_RETRY,
      askTimeoutMs,
      trigger: { bar: pruneThresholdTokens, window: contextWindowTokens,
        skipAt: skipThresholdOf(contextWindowTokens),
        postPassStopAt: postPassStopThresholdOf(contextWindowTokens) },
      dedupeClasses: { ...(options.dedupeClasses ?? {}) },
    }),
    ...(tiered === null ? {} : { tieredCompaction: tiered }),
    revertHistory: declared.revertHistory === true, node: process.version });

  const policies = new OpencodeSessionPolicyStore();
  const policyDefaults = new OpencodePolicyDefaultsStore();
  const policyMount = (): OpencodePolicyMount | null => tiered === null ? null : {
    enabled: tiered.enabled,
    pruneThresholdTokens: tiered.pruneThresholdTokens,
    t2PostPassRatio: tiered.t2PostPassRatio,
    tierLineRatio: tiered.tierLineRatio,
  };
  const policyTarget = (sessionId: string): StorageTarget =>
    sessionPolicyTarget(sessionStorage(selection, sessionId), sessionId);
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
          foldArmed: trigger !== null
            && (trigger.t2Queued === true || entry?.tiers.manualT2 === true),
          stoodDown: entry !== undefined && entry.pruneTrigger.t1Held,
      }),
      settingsSource: source.source,
    };
  };
  const applyPolicyRefused = new Set<string>();
  const applyPolicy = (entry: OpencodeSessionEntry): void => {
    if (tiered === null) return;
    const defaults = policyDefaults.read(selection);
    const source = policySourceOf(entry.sessionId);
    let sourceRecord = source.record;
    let effective = withDefaults(sourceRecord, defaults);
    let modelEntry: OpencodeModelSettingsEntry | null = null;
    let modelKey: string | null = null;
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
          t1Percent: sized && sourceRecord.t1Percent === null ? null : effective.t1Percent,
        };
      }
    }
    let overrides;
    try {
      overrides = overridesOf(effective, entry.windowTokens, policyMount(), modelEntry);
    } catch (error) {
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
  const policySetDefaultsOf = (sessionId: string, draft: unknown): OpencodePolicyView => {
    const record = isRecord(draft) ? draft : {};
    if (record['clear'] === true) {
      policyDefaults.clear(selection);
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
      const view = policyViewOf(sessionId);
      next = {
        autoPrune: view.autoPrune,
        t1Percent: view.effectivePercent?.t1 ?? current.t1Percent,
        t2Percent: view.effectivePercent?.t2 ?? current.t2Percent,
        t3Percent: view.effectivePercent?.t3 ?? current.t3Percent,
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
      if (closing) return Promise.resolve();
      let work: Promise<void> | undefined;
      const eventData = isRecord(value?.data) ? value.data : {};
      const eventSessionId = typeof eventData['sessionID'] === 'string'
        ? eventData['sessionID'] : null;
      work = track((async () => {
        await event(value, options?.idleAskOnEvent ?? idleAskOnEvent);
        if (value?.type !== 'session.deleted') return;
        const data = isRecord(value.data) ? value.data : {};
        const sessionId = typeof data['sessionID'] === 'string' ? data['sessionID'] : null;
        if (sessionId === null) return;
        const entry = sessions.get(sessionId);
        if (entry !== undefined && entry.askInterrupts.size > 0) {
          for (const interrupt of entry.askInterrupts) interrupt('session.deleted');
          entry.askInterrupts.clear();
        }
        const pending = [...inFlight].filter(item => item !== work
          && inFlightSession.get(item) === sessionId);
        if (pending.length === 0) {
          const evicted = await releaseSession(sessionId);
          dropHeldRequest(entry, sessionId);
          if (evicted) {
            journal('session-evicted', { sessionId, reason: 'session.deleted' });
          }
          return;
        }
        const eviction = (async (): Promise<void> => {
          await drainSessionInFlight(sessionId, work);
          const evicted = await releaseSession(sessionId);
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
      if (registryKey !== null) {
        const held = activeMounts.get(registryKey);
        if (held !== undefined && held.mount === mount) {
          held.shares -= 1;
          if (held.shares > 0) return;
          activeMounts.delete(registryKey);
        }
      }
      closing = true;
      signalClose();
      await drainInFlight();
      for (const sessionId of [...sessions.keys()]) await releaseSession(sessionId);
      if (mountLock !== null) releaseMountRoot(mountLock);
      disposeComplete = true;
    },
  };
  if (registryKey !== null) {
    activeMounts.set(registryKey, { mount, shares: 1, policy: sharedMountPolicyOf(options) });
  }
  return mount;
}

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
  const tiered = resolveOpencodeTieredCompaction(options.tieredCompaction);
  return {
    excludeTools: [...(options.excludeTools ?? [])].sort(),
    askGrammar: askGrammarOf(options.askGrammar)
      ?? (tiered === null ? null : OPENCODE_ASK_GRAMMAR),
    askScope: askScopeOf(options.askScope) ?? (tiered === null ? null : 'expanded'),
    tieredCompaction: tiered,
    contextWindowTokens: options.contextWindowTokens ?? null,
    pruneThresholdTokens: options.pruneThresholdTokens
      ?? (tiered !== null ? tiered.pruneThresholdTokens : null),
    dedupeClasses: canonicalDedupeClasses(options.dedupeClasses),
    askTimeoutMs: options.askTimeoutMs ?? null,
  };
}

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

interface SharedMountLease {
  readonly id: string;
  readonly directory: string | null;
  readonly sink: OpencodeJournalSink | null;
  readonly sinkKey: string | null;
  readonly askGenerate: ((input: OpencodeGenerateInput) => Promise<OpencodeGenerateOutput>) | null;
  readonly sessionCompact:
    ((input: OpencodeCompactInput) => Promise<OpencodeCompactOutput>) | null;
  readonly sessionContext:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | null;
  readonly sessionGet:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | null;
  readonly resolveModelWindow:
    ((ref: OpencodeModelRef, sessionId: string) =>
      number | null | Promise<number | null>) | null;
  rpcEmit: OpencodeRpcEvents['emit'] | null;
  idleHookRegistered: boolean;
  disposed: boolean;
}

interface SharedMountGroup {
  readonly root: string;
  readonly policy: SharedMountPolicy;
  readonly leases: Map<string, SharedMountLease>;
  readonly sinks: Map<string, { sink: OpencodeJournalSink; count: number }>;
  readonly sessionLease: Map<string, string>;
  mount: OpencodeMount | null;
  closing: boolean;
  closePromise: Promise<void> | null;
}

interface SharedMountGlobals {
  readonly groups: Map<string, SharedMountGroup>;
  leaseSeq: number;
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

function sharedLocationKey(directory: string): string {
  const lexical = resolve(stripWindowsExtendedPrefix(directory));
  return process.platform === 'win32' ? lexical.toLowerCase() : lexical;
}

function sharedLocationKeyOf(
  location: OpencodePluginContext['location'],
): string | null {
  if (!isRecord(location)) return null;
  const directory = location['directory'];
  return typeof directory === 'string' && directory.length > 0
    ? sharedLocationKey(directory) : null;
}

function sharedEventLocationKey(event: OpencodeHostEvent): string | null {
  const location = event['location'];
  if (!isRecord(location)) return null;
  const directory = location['directory'];
  return typeof directory === 'string' && directory.length > 0
    ? sharedLocationKey(directory) : null;
}

function sharedPrimaryLease(group: SharedMountGroup): SharedMountLease | null {
  for (const lease of group.leases.values()) return lease;
  return null;
}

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

function sharedAcceptsSessionHook(
  group: SharedMountGroup, lease: SharedMountLease, sessionId: string,
): boolean {
  const owner = group.sessionLease.get(sessionId);
  if (owner !== undefined) return owner === lease.id;
  return sharedPrimaryLease(group) === lease;
}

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

function sharedEmit(
  group: SharedMountGroup, record: OpencodeJournalRecord,
): void {
  for (const { sink } of group.sinks.values()) {
    try { sink(record); } catch {  }
  }
}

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

function sharedContextFor(
  group: SharedMountGroup, input: { readonly sessionID: string },
): Promise<unknown> {
  const owner = group.sessionLease.get(input.sessionID);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const context = lease?.sessionContext ?? sharedPrimaryLease(group)?.sessionContext;
  if (context === undefined || context === null) return Promise.resolve(null);
  return context(input);
}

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
  group: SharedMountGroup, ref: OpencodeModelRef, sessionId: string,
): number | null | Promise<number | null> {
  const owner = group.sessionLease.get(sessionId);
  const lease = owner === undefined ? undefined : group.leases.get(owner);
  const resolveWindow = lease?.resolveModelWindow
    ?? sharedPrimaryLease(group)?.resolveModelWindow ?? null;
  return resolveWindow === null ? null : resolveWindow(ref, sessionId);
}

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

function sharedDetachLease(group: SharedMountGroup, lease: SharedMountLease): void {
  lease.disposed = true;
  group.leases.delete(lease.id);
  sharedRemoveSink(group, lease);
  for (const [sessionId, owner] of group.sessionLease) {
    if (owner === lease.id) group.sessionLease.delete(sessionId);
  }
}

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

async function sharedAcquire(
  params: {
    readonly root: string;
    readonly options: OpencodeMountOptions;
    readonly lease: Omit<SharedMountLease, 'disposed' | 'idleHookRegistered'>;
  },
): Promise<{ readonly group: SharedMountGroup; readonly lease: SharedMountLease }> {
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
      journal: record => { sharedEmit(group, record); },
      ...(params.options.askGrammar !== undefined || tiered !== null
        ? { askGenerate: (input) => sharedGenerateFor(group, input) } : {}),
      ...(params.options.sessionCompact === undefined
        && params.lease.sessionCompact === null
        ? {} : { sessionCompact: (input) => sharedCompactFor(group, input) }),
      ...(params.options.sessionContext === undefined
        && params.lease.sessionContext === null
        ? {} : { sessionContext: (input) => sharedContextFor(group, input) }),
      ...(params.options.sessionGet === undefined
        && params.lease.sessionGet === null
        ? {} : { sessionGet: (input) => sharedGetFor(group, input) }),
      resolveModelWindow: (ref, sessionId) => sharedResolveWindowFor(group, ref, sessionId),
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

export function createOpencodePlugin(options: OpencodeMountOptions = {}): OpencodePluginDefinition {
  const toolRegistrations = new WeakMap<
    OpencodePluginContext, Map<string, { target: OpencodeMount }>
  >();
  return Object.freeze({
    id: OPENCODE_PLUGIN_NAME,
    setup: async (context: OpencodePluginContext) => {
      const merged: OpencodeMountOptions = { ...mountOptionsFromHost(context.options), ...options,
        ...(options.workspaceRoot === undefined
          && typeof context.location?.directory === 'string'
          && context.location.directory.length > 0
          ? { workspaceRoot: context.location.directory } : {}) };
      const tiered = resolveOpencodeTieredCompaction(merged.tieredCompaction);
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
      const sessionCompact = tiered !== null ? undefined
        : merged.sessionCompact
          ?? (typeof context.session.compact === 'function'
            ? context.session.compact.bind(context.session) : undefined);
      const sessionContext = merged.sessionContext
        ?? (typeof context.session.context === 'function'
          ? context.session.context.bind(context.session) : undefined);
      const sessionGet = merged.sessionGet
        ?? (typeof context.session.get === 'function'
          ? context.session.get.bind(context.session) : undefined);
      const catalog = context.model;
      let catalogWindowMap: Map<string, number> | null = null;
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
      const selection = resolveStorage(merged.storage);
      const sink: OpencodeJournalSink | null = merged.journal
        ?? (selection.kind === 'durable'
          ? createSessionJournalSink(selection.root)
          : (merged.journalFile === undefined ? null
            : createFileJournalSink(merged.journalFile)));
      const emit: OpencodeJournalSink = (record) => {
        try { sink?.(record); } catch {  }
      };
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
      const inert = (): boolean => mount.disposed || (lease?.disposed ?? false);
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
      let iterator: AsyncIterator<OpencodeHostEvent> | null = null;
      let rpcRegistration: { dispose?: () => Promise<void> | void } | null = null;
      let stopped = false;
      let loop: Promise<void> | null = null;
      const stopLoop = async (): Promise<void> => {
        stopped = true;
        try { await iterator?.return?.(); } catch {  }
        if (loop === null) return;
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
          try {
            emit(Object.freeze({ kind: 'tool-error', atMs: Date.now(),
              reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch {  }
        }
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
            if (isRecord(registration) && typeof registration['dispose'] === 'function') {
              rpcRegistration = { dispose: registration['dispose'] as () => Promise<void> | void };
            }
            try {
              emit(Object.freeze({ kind: 'command-registration', atMs: Date.now(),
                status: 'registered', name: 'cremate-rpc' }));
            } catch {  }
          } catch (error) {
            try {
              emit(Object.freeze({ kind: 'command-error', atMs: Date.now(),
                reason: 'rpc-register-failed',
                message: error instanceof Error ? error.message : String(error) }));
            } catch {  }
          }
        } else {
          try {
            emit(Object.freeze({ kind: 'command-registration', atMs: Date.now(),
              status: 'absent', reason: 'no-rpc-seam', name: 'cremate-rpc' }));
          } catch {  }
        }
        const types = [
          'session.idle',
          'session.deleted',
          'session.step.ended',
          'session.step.failed',
          'session.execution.interrupted',
          'session.compaction.started',
          'session.compaction.delta',
          'session.compaction.ended',
          'session.compaction.failed',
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
              if (group !== null && lease !== null
                && !sharedAcceptsEvent(group, lease, next.value)) continue;
              await mount.event(next.value, group !== null && lease !== null
                ? { idleAskOnEvent: !lease.idleHookRegistered } : undefined);
              if (next.value.type === 'session.deleted') {
                const data = isRecord(next.value.data) ? next.value.data : {};
                const deleted = typeof data['sessionID'] === 'string' ? data['sessionID'] : '';
                if (deleted.length > 0) group?.sessionLease.delete(deleted);
              }
            }
          } catch (error) {
            try {
              emit(Object.freeze({ kind: 'event-error', atMs: Date.now(),
                message: error instanceof Error ? error.message : String(error) }));
            } catch {  }
          }
        })();
        await context.session.hook('context', async (input: OpencodeSessionContext) => {
          if (inert()) return;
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
              ...(input.model === undefined ? {} : { model: input.model }),
            };
          await mount.transform(input.sessionID, input.messages, requestContext);
        });
        try {
          await context.session.hook('compaction',
            async (input: OpencodeCompactionContext) => {
              if (inert()) return;
              const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
              if (group !== null && lease !== null
                && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
              await mount.requestOnly('compaction', input);
            });
        } catch (error) {
          try {
            emit(Object.freeze({ kind: 'request-only-error', atMs: Date.now(),
              hook: 'compaction', reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch {  }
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
          } catch {  }
        }
        try {
          await context.session.hook('experimental.idle', async (input: OpencodeIdleHookInput) => {
            if (inert()) return;
            const sessionId = typeof input?.sessionID === 'string' ? input.sessionID : '';
            if (group !== null && lease !== null
              && !sharedAcceptsSessionHook(group, lease, sessionId)) return;
            await mount.idle(sessionId);
          });
          if (lease !== null) lease.idleHookRegistered = true;
          mount.idleAskOnEvent = false;
          try {
            emit(Object.freeze({ kind: 'idle-hook', atMs: Date.now(),
              registered: true, askPath: 'hook' }));
          } catch {  }
        } catch (error) {
          try {
            emit(Object.freeze({ kind: 'idle-hook-error', atMs: Date.now(),
              reason: 'register-failed',
              message: error instanceof Error ? error.message : String(error) }));
          } catch {  }
        }
      } catch (error) {
        try {
          await rpcRegistration?.dispose?.();
        } catch {  }
        rpcRegistration = null;
        detach();
        try { await stopLoop(); } finally { await closeMount().catch(() => {}); }
        throw error;
      }
      return async () => {
        try {
          await rpcRegistration?.dispose?.();
        } catch {  }
        rpcRegistration = null;
        detach();
        try { await stopLoop(); } finally { await closeMount(); }
      };
    },
  });
}

export default createOpencodePlugin();
