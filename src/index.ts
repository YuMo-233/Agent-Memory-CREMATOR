export const PACKAGE_NAME = 'cremator-dsh';

export { PROVIDES_COMPACTION_SERVICE } from './compaction-service.js';
export {
  SETUP_HELP, SETUP_REFUSAL, discoverProfiles, resolveHarnessHome, runSetup,
} from './setup.js';
export type {
  ProfileSetup, SetupFileChange, SetupOptions, SetupResult,
} from './setup.js';
export { buildPresetOverride } from './setup-preset.js';
export type { PresetEdit, PresetOverride } from './setup-preset.js';

export default {
  name: 'cremator-bundle-probe',
  apply() {},
};

export {
  DSH_CAPABILITIES, DSH_FULL_SEAM_CAPABILITIES, createDshCapabilities,
} from './capabilities.js';
export { classifyDshTool, deriveToolEvidence } from './evidence.js';
export type { DshEvidenceInput, DshPathObservation, DshResultFacts } from './evidence.js';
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
export { BULK_CODE_OF } from './judge-tables.js';
export {
  decideForget, forgetAnswer, forgetAnswerText, forgetEventId, forgetUnavailable, readForgetArgs,
} from './forget-tool.js';
export type {
  DshForgetDecision, DshForgetRefusal, DshForgetScheduled, DshForgetValue,
} from './forget-tool.js';
export { dshRetentionOf } from './retention.js';
export type { DshRetentionCode, DshRetentionVerdict } from './retention.js';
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
export {
  CREMATOR_STORAGE_DIRECTORY, RacoonsStorageError, RacoonsStorageRetryError,
  STORAGE_OPEN_ATTEMPTS,
} from './storage.js';
export { CREMATOR_JOURNAL_KINDS } from './journal-kinds.js';
export type { RacoonsJournalKind } from './journal-kinds.js';
export { RefusingLedger, createRefusingLedger } from './refusing-ledger.js';
export type { RefusingLedgerOptions } from './refusing-ledger.js';
export type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountContext, DshMountEvent,
  DshMountSession, PrefetchNodeStamp, PrefetchSettlement, PrunePrefetch,
  RacoonsApplicationRequest, RacoonsJournalRecord, RacoonsJournalSink,
  RacoonsLedgerFactory, RacoonsMount, RacoonsPluginConfig, RacoonsPluginOptions,
  RacoonsSessionEntry, RacoonsStorageOptions, ResolvedRacoonsConfig, ResolvedRacoonsStorage,
} from './plugin.js';
export type { RacoonsStorageErrorCode } from './storage.js';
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
export type { ForkPrefix } from './fork-prefix.js';
export { JudgeRouteError, judgeRouteOf, normalizeJudgeRoute } from './route.js';
export type { JudgeRoute, JudgeRouteField } from './route.js';
export type { MountJournal } from './journal-kinds.js';
export { PRUNE_COMMAND, callFactsOf, runRecordOnlyPrune } from './prune.js';
export type {
  PruneRefusalReason, PruneSummaryTrace, RecordOnlyPruneOptions, RecordOnlyPruneOutcome,
} from './prune.js';
export { applyPrunePass } from './prune-apply.js';
export type { PruneApplyEngine, PruneApplyOptions } from './prune-apply.js';
export { PruneWindowTrigger, t1PrefetchTargetsOf } from '@cremator/core';
export type { T1PrefetchTargets } from '@cremator/core';
export { PRUNE_ROUND_FILE, readPruneRound, readPruneTriggerState,
  readWithheldUnitIds, writePruneRound } from './prune-round-store.js';
export { DSH_PARITY_CHECKLIST } from './parity.js';
export type { DshParityRow } from './parity.js';
export { WireRequestParseError, canonicalWireRequest, parseWireRequest } from './wire-request.js';
export type { WireRequestParseErrorCode } from './wire-request.js';
