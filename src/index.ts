export const PACKAGE_NAME = 'cremator-dsh';

// ADR-0083 decision 6: the one flag the wrapper branch flips when this package
// provides dsh's `compaction` service. The setup command refuses to disable
// native compaction while it is false.
export { PROVIDES_COMPACTION_SERVICE } from './compaction-service.js';
// The install-time setup command (ADR-0083): the profile/preset edit plan, its
// help text, and the one preset-override builder. Exported so a test or a rig
// drives the same plan the bin drives.
export {
  SETUP_HELP, SETUP_REFUSAL, discoverProfiles, resolveHarnessHome, runSetup,
} from './setup.js';
export type {
  ProfileSetup, SetupFileChange, SetupOptions, SetupResult,
} from './setup.js';
export { buildPresetOverride } from './setup-preset.js';
export type { PresetEdit, PresetOverride } from './setup-preset.js';

/**
 * Inert Loader entry. dsh's client-module scanner ignores rows whose `name` is
 * a package subpath such as `cremator-dsh/plugin`; this bare-name row exists
 * only so the package is scanned for its `dsh.client` manifest. It does nothing
 * and deliberately imports no host module.
 */
export default {
  name: 'cremator-bundle-probe',
  apply() {},
};

export {
  DSH_CAPABILITIES, DSH_FULL_SEAM_CAPABILITIES, createDshCapabilities,
} from './capabilities.js';
export { classifyDshTool, deriveToolEvidence } from './evidence.js';
export type { DshEvidenceInput, DshPathObservation, DshResultFacts } from './evidence.js';
// Host usage → core `ApiUsage` (PRD §6.9, gap G8; ISSUE-045 chunk D1). The
// disjoint-bucket arithmetic is the host's own contract restated once; a rig
// that feeds `engine.observe` itself reads it instead of re-deriving it.
export { readAssistantUsage, usageRequestId } from './usage.js';
export type { DshUsageRead, DshUsageSource } from './usage.js';
export {
  toCoreEnvelope, fromCoreEnvelope, toCoreTranscript, fromCoreTranscript, createDshRecord,
} from './envelope.js';
export type {
  DshEnvelope, DshTranscriptItem, DshMessageItem, DshToolResultItem, DshRecordItem,
  DshScopeItem, DshToolCallArgumentsItem, DshAssistantReasoningItem, DshCheckpointCardItem,
} from './envelope.js';
export { DshApplicationPort, createDshPort } from './port.js';
export type { DshPortOptions, DshSessionState } from './port.js';
export {
  applyValidatedRevert, NO_PARTIAL_KEEPS, partialKeepsFromArchives, planRevertAppend,
  planRevertPerNode, revertPlanSha256,
} from './revert.js';
export type {
  DshAppendDecision, DshAppendPlan, DshAppendRefusal, DshAppendSequence, DshAppendableType,
  DshContentBlock, DshPartialKeep, DshPartialKeepSet, DshPriceRow, DshRevertAppend, DshRevertOutcome,
  DshRevertRefusalCode, DshRevertSession, DshSequenceDecision, DshSurfaceIntent, DshSurfaceNode,
  DshSurfaceType,
} from './revert.js';
export {
  DSH_RECALL_TOOL_NAME, DSH_TOOL_SPECS, RECALL_MISSING_LINE, createDshRecallTool, createDshTools,
  dshToolSpecs, recallMissing, recallText, registerDshTools,
} from './tools.js';
export type { DshRecallMissing } from './tools.js';
export type {
  DshRecallOutput, DshRecallPart, DshToolHost, DshToolRegistration, DshToolSources,
} from './tools.js';
// The bulk reply's refusal map (ISSUE-508): the `jsonl-20` line reader's finer
// codes mapped onto the closed vocabulary the pass counts. Exported so a replay
// or rig reads a bulk reply with the product's own table instead of a copy; the
// finer code still rides as the row's `detail`.
export { BULK_CODE_OF } from './judge-tables.js';
// The manual forget tool (ISSUE-045 chunk D2): argument mapping, the
// snapshot-side decision and the answer projection. Exported so a rig can drive
// each leg without a live mount.
export {
  decideForget, forgetAnswer, forgetAnswerText, forgetEventId, forgetUnavailable, readForgetArgs,
} from './forget-tool.js';
export type {
  DshForgetDecision, DshForgetRefusal, DshForgetScheduled, DshForgetValue,
} from './forget-tool.js';
// The retention rules every removal path clears (ISSUE-519; ADR-0084 adds the
// receipt-shape rule). Exported so a rig can read the verdict a unit would get
// without driving a mount.
export { dshRetentionOf } from './retention.js';
export type { DshRetentionCode, DshRetentionVerdict } from './retention.js';
// The receipt shape ADR-0084 decision 3 keeps out of every ask table.
export { RECEIPT_LINE_PREFIX, isReceiptShapeText } from './receipt-shape.js';
export { createDshAdapter } from './adapter.js';
export type {
  DshAdapter, DshAdapterOptions, DshAdapterPort, DshEngine,
} from './adapter.js';
export {
  CREMATOR_PLUGIN_INJECT, CREMATOR_PLUGIN_NAME, createRacoonsMount, createRacoonsPlugin,
  defaultStorageRoot, engineConfig as pluginEngineConfig, racoonsPluginConfigKeys,
  resolvePluginConfig, resolveSessionStorage, resolveStorage as resolvePluginStorage,
} from './plugin.js';
// ADR-0084 decision 1: the versioned default root, and the storage seam's own
// typed failures. The stored-copy predicate left with the offer gate: recall is
// always in the tool list, so nothing asks whether a session holds a copy.
export {
  CREMATOR_STORAGE_DIRECTORY, RacoonsStorageError, RacoonsStorageRetryError,
  STORAGE_OPEN_ATTEMPTS,
} from './storage.js';
// The closed journal vocabulary (CRITIC-022 P3 #14): a host or a rig can check
// a line's kind against it instead of against a literal it half-remembers.
export { CREMATOR_JOURNAL_KINDS } from './journal-kinds.js';
export type { RacoonsJournalKind } from './journal-kinds.js';
export { RefusingLedger, createRefusingLedger } from './refusing-ledger.js';
export type { RefusingLedgerOptions } from './refusing-ledger.js';
export type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountContext, DshMountEvent,
  DshMountSession, RacoonsApplicationRequest, RacoonsJournalRecord, RacoonsJournalSink,
  RacoonsLedgerFactory, RacoonsMount, RacoonsPluginConfig, RacoonsPluginOptions,
  RacoonsSessionEntry, RacoonsStorageOptions, ResolvedRacoonsConfig, ResolvedRacoonsStorage,
} from './plugin.js';
export type { RacoonsStorageErrorCode } from './storage.js';
// ISSUE-1428 / ADR-0144: each session's journal file, the mount's journal, and
// a bounded reader that opens only the named session's file.
export {
  MOUNT_JOURNAL_FILE, RECENT_JOURNAL_RECORDS, SESSION_JOURNAL_FILE,
  createSessionJournalSink, mountJournalPath, readRecentMountJournal, readRecentSessionJournal,
  sessionJournalPath,
} from './journal-file.js';
export { revertSessionFromHost } from './mount-revert.js';
export { DEFAULT_ASK_TIMEOUT_MS, askWire, isRacoonsAskRequest } from './llm-ask.js';
export type {
  AskFailure, StreamAnswer, StreamAskOptions, StreamFailureReason, StreamOutcome, StreamRefusal,
} from './llm-ask.js';
export { captureMainRequest, createMainWireCapture } from './main-wire.js';
export type { CapturedMainRequest, MainWireCapture } from './main-wire.js';
// The host route the bulk prune's ask reads. The seam file it used to live in is
// gone with the judge.
export { JudgeRouteError, judgeRouteOf, normalizeJudgeRoute } from './route.js';
export type { JudgeRoute, JudgeRouteField } from './route.js';
export type { MountJournal } from './journal-kinds.js';
export { PRUNE_COMMAND, callFactsOf, runRecordOnlyPrune } from './prune.js';
export type {
  PruneRefusalReason, PruneSummaryTrace, RecordOnlyPruneOptions, RecordOnlyPruneOutcome,
} from './prune.js';
// The prune apply leg (ISSUE-022 chunk 6): one bridge from a settled pass to the
// engine's `{kind:'prune'}` input, the half-window crossing latch, and the
// persisted round. Exported so a rig or a host can drive each seam directly.
export { applyPrunePass } from './prune-apply.js';
export type { PruneApplyEngine, PruneApplyOptions } from './prune-apply.js';
export { PruneWindowTrigger } from '@cremator/core';
export { PRUNE_ROUND_FILE, readPruneRound, readPruneTriggerState,
  readWithheldUnitIds, writePruneRound } from './prune-round-store.js';
export { DSH_PARITY_CHECKLIST } from './parity.js';
export type { DshParityRow } from './parity.js';
export { WireRequestParseError, canonicalWireRequest, parseWireRequest } from './wire-request.js';
export type { WireRequestParseErrorCode } from './wire-request.js';
