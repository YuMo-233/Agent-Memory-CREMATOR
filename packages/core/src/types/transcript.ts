import type {
  ByteRange,
  Bytes,
  LineRange,
  NodeId,
  RecallId,
  Revision,
  SearchTarget,
  SessionId,
  Sha256,
  SourceRef,
  ToolCallId,
} from "./identity.js";

export interface ToolEvidence {
  readonly kind: "read" | "search" | "glob" | "write" | "other";
  readonly target: SearchTarget | null;
  readonly paths: readonly PathEvidence[];
  readonly source: SourceRef;
  readonly sourceRecallId: RecallId | null;
  readonly failed?: boolean;
}

export interface PathEvidence {
  readonly pathKey: string;
  readonly displayPath: string;
  readonly title: string | null;
  readonly lineCount: number | null;
  readonly byteLength: number | null;
  readonly outcome: "hit" | "miss" | "unknown";
  readonly coverage?: "full" | "partial";
}

export interface TranscriptNodeBase {
  readonly id: NodeId;
  readonly turnOrdinal: number;
  readonly stepOrdinal: number;
  readonly bytes: Bytes;
  readonly sha256: Sha256;
  readonly byteLength: number;
}

export interface MessageProvenance {
  readonly sourceKind: string;
  readonly familyId?: string;
}

export interface MessageNode extends TranscriptNodeBase {
  readonly kind: "message";
  readonly role: "system" | "developer" | "user" | "assistant";
  readonly toolCallIds: readonly ToolCallId[];
  readonly provenance?: MessageProvenance;
}

export interface ToolResultNode extends TranscriptNodeBase {
  readonly kind: "tool-result";
  readonly callId: ToolCallId;
  readonly callArguments?: Bytes;
  readonly evidence: ToolEvidence;
  readonly embeddedRecords: readonly ByteRange[];
}

export interface RacoonsRecordNode extends TranscriptNodeBase {
  readonly kind: "racoons-record";
  readonly recordId: string;
}

export interface ToolCallArgumentsNode extends TranscriptNodeBase {
  readonly kind: "tool-call-arguments";
  readonly callId: ToolCallId;
  readonly parentMessageNodeId: NodeId;
}

export interface AssistantReasoningNode extends TranscriptNodeBase {
  readonly kind: "assistant-reasoning";
  readonly parentMessageNodeId: NodeId;
  readonly blockOrdinals: readonly number[];
}

/**
 * One replacement checkpoint card on the surface, as a scope node of its own:
 * a `user/message` whose `surfaceOp` replaced a range (not an append) and whose
 * declared `source.kind` is not `user`. `bytes` are the card's visible text.
 *
 * A scope node, never a `MessageNode`: the card's surface message stays in
 * `nodes`, while this node lives in `SessionSnapshot.scopeNodes` so the
 * surface-aligned revert list keeps its exact length. `parentMessageNodeId` is
 * the surface message node the card's bytes live in; it is where the card's
 * identity and log seq resolve.
 */
export interface CheckpointCardNode extends TranscriptNodeBase {
  readonly kind: "checkpoint-card";
  readonly sourceKind: string;
  readonly parentMessageNodeId: NodeId;
}

export type TranscriptNode =
  | MessageNode
  | ToolResultNode
  | RacoonsRecordNode
  | ToolCallArgumentsNode
  | AssistantReasoningNode
  | CheckpointCardNode;

export interface ColdBoundary {
  readonly kind: "resume" | "idle-past-ttl" | "model-switch";
  readonly observedAtMs: number;
}

export type CacheState =
  | {
      readonly kind: "warm";
      readonly watermarkNodeIndex: number;
    }
  | {
      readonly kind: "cold";
      readonly boundary: ColdBoundary;
    }
  | {
      readonly kind: "unknown";
    };

export interface FreshZone {
  readonly startNodeIndex: number;
  readonly endNodeIndexExclusive: number;
}

export interface PathCoverageFact {
  readonly pathKey: string;
  readonly bytes: number;
  readonly hitBytes: number;
  readonly missBytes: number;
  readonly unknownBytes: number;
  readonly observations: number;
}

export interface RetentionEvidence {
  readonly kind: "cross-reference" | "access";
  readonly source: SourceRef;
  readonly keepLines: readonly LineRange[];
  readonly witnessNodeIds: readonly NodeId[];
}

export interface SessionSnapshot {
  readonly sessionId: SessionId;
  readonly revision: Revision;
  readonly currentTurnOrdinal: number;
  readonly completedThroughTurnOrdinal: number;
  readonly currentStepOrdinal: number;
  readonly nodes: readonly TranscriptNode[];
  readonly scopeNodes?: readonly TranscriptNode[];
  readonly cache: CacheState;
  readonly retentionEvidence: readonly RetentionEvidence[];
  readonly pathCoverage?: readonly PathCoverageFact[];
}

export interface CapabilityFlags {
  readonly mutateResult: boolean;
  readonly rewriteHistory: boolean;
  readonly revertHistory?: boolean;
  readonly atRest: boolean;
  readonly liveTokens: boolean;
  readonly log: boolean;
  readonly appendRecords: boolean;
  readonly rehydrateOnResume: boolean;
}

export interface Clock {
  nowMs(): number;
}
