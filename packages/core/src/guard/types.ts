import type { RacoonsConfig } from "../config.js";
import type { EngineInput } from "../engine/types.js";
import type { ArchiveRecord, Ledger } from "../ledger/types.js";
import type { RevertAppend, RevertCost, RevertNodeAppend } from "../revert/types.js";
import type { RulePlan } from "../rules/types.js";
import type {
  ByteRange, Bytes, EpisodeId, EventId, NodeId, RecallId,
  Revision, RuleId, SessionId, Sha256, SourceRef, UnitId,
} from "../types/identity.js";
import type { CapabilityFlags, SessionSnapshot } from "../types/transcript.js";

export type { ArchiveRecord } from "../ledger/types.js";
export type ValidationCode =
  | "invalid-plan" | "stale-revision" | "wrong-session" | "wrong-rule"
  | "unknown-source" | "source-hash-mismatch" | "source-length-mismatch"
  | "invalid-range" | "overlapping-removals" | "conflicting-operations"
  | "unaccounted-removal" | "unused-removal" | "invalid-note"
  | "outside-fresh-zone" | "pairing-changed"
  | "adjacency-changed" | "retained-bytes-changed" | "invalid-line-range"
  | "unsupported-capability" | "episode-open" | "episode-not-sealed"
  | "episode-evidence-missing" | "hit-removal" | "late-seal"
  | "cold-boundary-required" | "recall-manifest-mismatch"
  | "invalid-generated-record"
  | "unknown-unit" | "incomplete-verdicts" | "label-too-long"
  | "descriptor-too-long" | "invalid-line-span" | "cut-below-watermark"
  | "proof-unproven"
  | "edit-outside-coverage"
  | "unresolved-request"
  | "ledger-io";

export interface ValidationIssue {
  readonly code: ValidationCode;
  readonly ruleId: RuleId | null;
  readonly operationIndex: number | null;
  readonly nodeId: NodeId | null;
  readonly detail: string;
}
export interface UnappliedDecision {
  readonly unitId: UnitId;
  readonly action: string;
  readonly keepsWhole: boolean;
}
export interface RetainedCopy {
  readonly sourceRange: ByteRange;
  readonly outputRange: ByteRange;
}
export interface Replacement {
  readonly source: SourceRef;
  readonly bytes: Bytes;
  readonly sha256: Sha256;
  readonly retainedCopies: readonly RetainedCopy[];
  readonly generatedRanges: readonly ByteRange[];
  readonly evidenceRecallId: RecallId | null;
}
export interface RenderedRecord {
  readonly recordId: string;
  readonly bytes: Bytes;
  readonly sha256: Sha256;
}

declare const guardValidated: unique symbol;
export interface ValidatedRevert {
  readonly unitIds: readonly UnitId[];
  readonly cutIndex: number;
  readonly survivors: readonly NodeId[];
  readonly appends: readonly RevertAppend[];
  readonly perNode: readonly RevertNodeAppend[];
  readonly cost: RevertCost;
  readonly baseRevision: Revision;
  readonly planSha256: Sha256;
}
export interface ValidatedApplication {
  readonly [guardValidated]: true;
  readonly sessionId: SessionId;
  readonly eventId: EventId;
  readonly baseRevision: Revision;
  readonly phase: "at-rest";
  readonly mode: "append" | "rewrite" | "rehydrate" | "revert";
  readonly applicationSha256: Sha256;
  readonly replacements: readonly Replacement[];
  readonly appendRecords: readonly RenderedRecord[];
  readonly archives: readonly ArchiveRecord[];
  readonly sealedEpisodeIds: readonly EpisodeId[];
  readonly createdAtMs: number;
  readonly revert?: ValidatedRevert;
}
export interface ValidationInput {
  readonly input: EngineInput;
  readonly snapshot: SessionSnapshot;
  readonly capabilities: CapabilityFlags;
  readonly config: RacoonsConfig;
  readonly plans: readonly RulePlan[];
  readonly sealedEpisodeIds: readonly EpisodeId[];
  readonly nowMs: number;
}
export type ValidationResult =
  | { readonly ok: true; readonly application: ValidatedApplication;
      readonly unapplied?: readonly UnappliedDecision[] }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };
export interface GuardOptions {
  readonly ledger: Ledger;
}
export type { Guard } from "./guard.js";
