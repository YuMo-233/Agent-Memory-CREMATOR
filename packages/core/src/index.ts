export const PACKAGE_NAME = '@cremator/core';

export type {
  Bytes, Sha256, SessionId, Revision, NodeId, ToolCallId, EpisodeId, RuleId,
  RemovalId, NoteId, RecallId, IntentId, EventId, UnitId, ByteRange, LineRange,
  SourceRef, SourceRange, SearchTarget,
} from './types/identity.js';
export type {
  ToolEvidence, PathEvidence, TranscriptNodeBase, MessageNode, MessageProvenance,
  ToolResultNode, RacoonsRecordNode, ToolCallArgumentsNode, AssistantReasoningNode,
  CheckpointCardNode, TranscriptNode, ColdBoundary, CacheState,
  FreshZone, RetentionEvidence, SessionSnapshot, CapabilityFlags, Clock,
  PathCoverageFact,
} from './types/transcript.js';
export type {
  ApiUsage, UsageObservation, MeterReading, ForcedLossObservation,
  HarnessObservation, TelemetryBase, TelemetryEvent, TelemetrySink,
} from './types/telemetry.js';
export type {
  Thresholds, FreshZoneConfig, ProtocolConfig, RacoonsConfig, AnchorMode,
  PruneAskGrammar, PrunePlanGrammar, PruneAskScope, PruneAskTurns, DedupeConfig,
} from './config.js';
export {
  DEFAULT_CONFIG, DEFAULT_FLOOR_BYTES, FLOOR_BYTES_BY_MODEL, floorForModel, validateConfig,
} from './config.js';

export {
  toBytes, fromBytes, equalBytes, concatBytes, sliceBytes,
  byteLengthOf, canonicalManifestBytes, canonicalBytesWithByteArrays,
} from './util/bytes.js';
export { sha256, sha256Sync } from './util/hash.js';
export {
  splitLineOffsets, lineCount, byteRangeForLines, complementByteRanges,
} from './util/lines.js';

export type { TokenMeter } from './meter/token-meter.js';
export { CharHeuristicTokenMeter } from './meter/token-meter.js';
export { Meter } from './meter/meter.js';
export type { PathCoverage } from './meter/coverage.js';
export { CoverageMeter } from './meter/coverage.js';
export type { FakeTokenMeterOptions } from './meter/fake-token-meter.js';
export { FakeTokenMeter } from './meter/fake-token-meter.js';
export type { Episode, EpisodeCloseReason, EpisodeTrackerOptions, EpisodeDetectionInput } from './episodes/types.js';
export { EpisodeTracker } from './episodes/tracker.js';
export type {
  RemovedSource, Removal, Note, CapOp, SealOp, VerdictOp,
  Operation, RulePlan, RuleContext, Rule,
} from './rules/types.js';
export type { ProofKind, ProofOp, ProofRuleId } from './rules/types.js';
export { PROOF_RULE_IDS } from './rules/types.js';
export { SealRule } from './rules/seal.js';
export { SupersededReadRule } from './rules/superseded.js';
export { createDefaultRules } from './rules/defaults.js';
export {
  ANCHOR_NO_SPACE_TAIL_CODE_POINTS, ANCHOR_QUOTE_MAX_CODE_POINTS,
  ANCHOR_QUOTE_MAX_WORDS, ANCHOR_QUOTE_MIN_CODE_POINTS, ENTRY_ASK_MIN_QUOTE_LINES,
  anchorsAt, blankBandNotice, oneLineAnchors, quoteCountOf,
  quoteLineTail, tailCodePoints,
} from './rules/anchors.js';
export {
  RECALL_TOOL_DESCRIPTION, MODEL_FACING_STRINGS, receiptLine,
  PRUNE_ASK_SYSTEM_PROMPT, PRUNE_ASK_TWO_OPTION_SYSTEM_PROMPT,
  KEEP_WHOLE_RULE, KEEP_WHOLE_SUMMARY,
  PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET,
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_SLOT, ENTRY_ASK_END_ANCHOR,
} from './rules/assets.js';
export type {
  ValidationCode, ValidationIssue, RetainedCopy, Replacement,
  RenderedRecord, ValidatedApplication, ValidatedRevert, ValidationInput,
  ValidationResult, GuardOptions,
} from './guard/types.js';
export { Guard } from './guard/guard.js';
export type { BlobStore } from './ledger/blob-store.js';
export { MemoryBlobStore } from './ledger/memory-blob-store.js';
export { FileBlobStore } from './ledger/file-blob-store.js';
export type {
  HashedRange, RecallManifestPart, RecallManifest, RecallPart, RecallRecord,
  ArchiveRecord, PreparedIntent, ApplyReceipt, LedgerEventBase, LedgerEvent,
  LedgerEntry, Ledger, PreparableApplication, PreparedApplication, SqliteLedgerOptions, LedgerErrorCode,
  RecallOptions, LedgerSourceReader, SourceFallbackRequest, LedgerArchive, HydratedLedger,
} from './ledger/types.js';
export { LedgerError } from './ledger/types.js';
export { normalizeRecallId } from './ledger/recall-id.js';
export { SqliteLedger } from './ledger/sqlite-ledger.js';
export { decodeEntry } from './ledger/event-store.js';
export { readRecentJournal } from './ledger/journal-tail.js';
export type { IndexedRecall, IndexedSourceReader } from './ledger/source-reader.js';
export { FileSourceReader, asIndexedSourceReader } from './ledger/source-reader.js';
export type {
  ArchiveTableName, ArchiveTableSpec, ArchiveRow, ArchiveBlob, LedgerArchiveDocument,
} from './ledger/export-file.js';
export { ARCHIVE_KIND, ARCHIVE_VERSION, ARCHIVE_TABLES, parseArchiveDocument } from './ledger/export-file.js';

export type { UnitSpan, UnitSegmenter, ProcessingUnit, UnitKind } from './units/types.js';
export { UNIT_KINDS } from './units/types.js';
export { WholeResultSegmenter } from './units/segmenter.js';
export type { UnitTrackerOptions } from './units/tracker.js';
export { UnitTracker, unitIdFor, unitRemoval } from './units/tracker.js';
export type { ForgetResolution, ForgetLookupInput } from './units/lookup.js';
export { resolveForget, receiptRangesFor } from './units/lookup.js';
export type { Invalidation, InvalidationInput } from './units/invalidation.js';
export { computeInvalidation, withoutStaleCoverage } from './units/invalidation.js';
export type {
  Verdict, VerdictAction, VerdictBatch, VerdictState, KeptLineSpan,
  KeepAllVerdict, KeepLinesVerdict, ForgetAllVerdict, ForgetLinesVerdict,
} from './verdicts/types.js';
export {
  RECEIPT_LABEL_CHAR_LIMIT, enforcedLabelLimit, normalizeLabel, labelIssue,
} from './verdicts/labels.js';
export type {
  RevertItem, RevertAppend, RevertCost, RevertChoice, RevertPlan, RevertInput, RevertNodeAppend,
} from './revert/types.js';

export type { JudgeOutcome, VerdictTrackerOptions } from './verdicts/tracker.js';
export { VerdictTracker } from './verdicts/tracker.js';
export type { VerdictPlanInput, VerdictRemoval } from './verdicts/plan.js';
export {
  planVerdictApplication, VERDICT_RULE_ID, deriveVerdictRemoval, normalizeKeptSpans,
  complementLineSpans, receiptLabelFor,
} from './verdicts/plan.js';
export type { WireAnswer, WireStamp, WireVerdictErrorCode } from './verdicts/wire.js';
export { parseWireVerdict, WireVerdictError } from './verdicts/wire.js';
export type { CanonicalActionKey } from './verdicts/action-keys.js';
export { CANONICAL_ACTION_KEYS, normalizeActionKey } from './verdicts/action-keys.js';
export type { EntryAnswer } from './verdicts/entry-wire.js';

export type { ConversationRole, ConversationTurn } from './judge/assembly.js';
export { renderHistory, TURN_SEPARATOR } from './judge/assembly.js';

export type {
  ForkErrorCode, WireFork, WireMessage, WireRequest, WireTool,
} from './judge/fork.js';
export {
  ForkError, appendAsk, appendMessage, appendVerdict, forkErrorMessage,
  hashMessage, hashMessages, hashSystem, hashTools, seedFork, wireRequestHash,
} from './judge/fork.js';

export type { RevertPlanInput } from './revert/plan.js';
export { chooseRevert, planRevertApplication } from './revert/plan.js';
export { revertBytes } from './guard/application.js';


export type {
  Level1Rule, StaleExactRereadProof, ClosedEpisodeProof,
  ByteIdenticalDuplicatesProof, Level1Proof, Level1Removal, Level1PrunePlan,
  Level1PruneInput,
} from './prune/types.js';
export { LEVEL1_RULES, planLevel1Prune } from './prune/level1.js';

export {
  DEFAULT_TIERED_COMPACTION, PruneWindowTrigger, effectiveTierLineOf, postPassStopThresholdOf,
  resolveContextWindowTokens, resolvePruneThresholdTokens, skipThresholdOf, t1FireTargetOf, t1StoodDownOf,
  t1PrefetchTargetsOf, tierLineFromShare,
} from './prune/window-trigger.js';
export type {
  BaselineReason, PruneWindowTriggerState, T1FireTarget, T1PrefetchTargets, Tier, TierDecision,
  TieredCompactionConfig, TriggerPolicyOverrides,
} from './prune/window-trigger.js';

export type { CutInput, CutNode, CutResult } from './prune/early-compact-cut.js';
export { planEarlyCompactCut } from './prune/early-compact-cut.js';
export type { FoldItem } from './prune/t2-fold.js';
export { renderFoldedContext } from './prune/t2-fold.js';
export { summaryInstruction, summaryPartOf, wrapSummary } from './prune/t3-summary.js';

export type {
  PruneAnchor, PruneAnchorNode, PruneAnchorOptions, PruneAnchorRefusal, PruneAnchorResult,
  PruneCallFacts, PruneRowDetail, RefusedPruneAnchor,
} from './prune/anchor.js';
export {
  PRUNE_ANCHOR_REFUSALS, assignCallOrdinals, buildPruneAnchor, isRefusedPruneAnchor,
  PRUNE_ANCHOR_POSITION_A, PRUNE_ANCHOR_POSITION_B,
} from './prune/anchor.js';
export type {
  PruneAnchorSet, PruneAnchorShareOptions,
} from './prune/anchor-positions.js';
export {
  buildPruneAnchors, pruneAnchorPositions,
} from './prune/anchor-positions.js';

export type {
  NextTableOptions, PruneAskAnchorOptions, PruneAskItem, PruneAskRow, PruneAskTable,
  PruneScopeNode,
} from './prune/ask.js';
export {
  buildPruneAskRows, isPruneAskRowTableable, nextTable,
  PRUNE_ASK_FINAL_LINE, PRUNE_ASK_TABLE_HEADING, renderPruneAskRows, renderPruneAskTable,
} from './prune/ask.js';
export type { PruneAskRenderOptions } from './prune/ask-message.js';
export {
  isTwoVerdictGrammar, PRUNE_ASK_NOKEEPALL_FINAL_LINE, pruneAskFinalLineOf,
  pruneAskSystemPromptOf,
} from './prune/ask-message.js';
export type {
  PruneAskTurn, PruneAskTurnKind, PruneAskTurnOptions,
} from './prune/ask-turns.js';
export {
  bulkTableRowsOf, PRUNE_ASK_TURN_KINDS, rowLineCountOf, tableAskTurns,
} from './prune/ask-turns.js';

export type {
  PruneCorrectionInput, PruneCorrectionReason,
} from './prune/correction-message.js';
export {
  PRUNE_CORRECTION_COMPOSITE, pruneCorrectionMessage,
} from './prune/correction-message.js';
export type {
  ParsePruneAnswerOptions, PruneAnswerParse, PruneAnswerRejection,
  PruneAnswerRejectionCode, PruneAnswerRefusalCode, PruneAnswerRow,
  PruneAnswerRowAnswered, PruneAnswerRowRefused,
} from './prune/ask-answer.js';
export { parsePruneAnswer, PRUNE_ANSWER_REFUSAL_CODES } from './prune/ask-answer.js';
export type { TwoVerdictAnswer, WireTwoVerdictAnswer } from './prune/two-verdict.js';
export {
  normalizeTwoVerdictAnswer, normalizeWireTwoVerdictAnswer,
  TWO_VERDICT_GATE_CODE, TWO_VERDICT_GATE_MESSAGE,
} from './prune/two-verdict.js';

export type {
  PlanCarryOverOptions, PruneCarryDeferred, PruneCarryEntry, PruneCarryFinal,
  PruneCarryOverPlan,
} from './prune/ask-carry.js';
export {
  planCarryOver, PRUNE_ASK_REASK_ROUNDS,
} from './prune/ask-carry.js';
export type { PrunePassAttemptTotals, PruneTableAttempt } from './prune/attempts.js';
export { summarizePassAttempts, summarizeTableAttempt } from './prune/attempts.js';

export type { PrunePassInput, PrunePassPlan } from './prune/pass.js';
export { estimatePassTokens, planPrunePass } from './prune/pass.js';
export type {
  CallEchoFact, DedupeClass, DedupeClasses, DedupeFact, DedupeInput, DedupePlan,
  DedupeProof, DedupeRefusal, DedupeRefusalReason, DedupeRemoval,
  SupersededByRereadFact,
} from './prune/dedupe/index.js';
export { DEDUPE_CLASSES, planDedupe, readPathKey } from './prune/dedupe/index.js';
export type {
  PruneDedupeRemoval, PruneL1Removal, PruneL2Removal, PrunePassApplication,
  PrunePassRejection, PrunePassRefusal, PruneRemoval, PruneWholeKeep, PruneWithheldVerdict,
} from './prune/pass-merge.js';
export type { PrunePassAnswerInput } from './prune/pass-answers.js';
export { applyPruneAnswers } from './prune/pass-answers.js';

export type {
  PruneAttemptTelemetry, PruneRecordedFields, PruneRemovalAction,
} from './prune/record.js';
export { pruneRecordOf, PRUNE_REMOVAL_ACTIONS } from './prune/record.js';

export type {
  AppliedRemoval, Epoch, EpochCall, EpochDecision, EpochSameTurnGroup,
} from './epochs/types.js';
export {
  appliedSetAt, canonicalRanges, canonicalRemovalSet, normalizeDecision,
  normalizeDecisions, removalPoint,
} from './epochs/removal.js';
export { epochsFor } from './epochs/epochs.js';

export type {
  EngineInput, ForgetRequest, ApplyRequest, ApplyResult, ReceiptLookup, ApplicationPort,
  Disposable, ToolSpec, HarnessAdapter, EngineResult, EngineOptions, PassInvalidation,
} from './engine/types.js';
export { RacoonsEngine } from './engine/engine.js';
export { estimateContent, estimatedContentTokens } from './engine/protocol.js';
export type { ContentEstimate, RequestPrefix } from './engine/protocol.js';
export { recoverPending } from './engine/recovery.js';
export { summarize, TranscriptTelemetry } from './engine/telemetry.js';
export type { TranscriptReading } from './engine/telemetry.js';

export type { BulkTableRow } from './prune/bulk-table-ask.js';
export { bulkTableAskMessage } from './prune/bulk-table-ask.js';
export type {
  Jsonl20Reading, Jsonl20RefusalCode, Jsonl20Rejection, Jsonl20RowRefusalCode, Jsonl20RowResult,
} from './prune/jsonl-20-answer.js';
export {
  JSONL_20_CLOSING_PREFIX, JSONL_20_REFUSAL_CODES,
  jsonl20AnswerLinesOf, readJsonl20NoKeepallAnswer,
} from './prune/jsonl-20-answer.js';
