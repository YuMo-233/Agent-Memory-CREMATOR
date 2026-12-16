import type { NodeId, ToolCallId, UnitId } from "../../types/identity.js";
import type { TranscriptNode } from "../../types/transcript.js";
import type { ProcessingUnit } from "../../units/types.js";

export type DedupeClass =
  | "superseded-by-reread"
  | "call-echo"
  | "launch-receipt"
  | "harness-copy";

export const DEDUPE_CLASSES = [
  "superseded-by-reread",
  "call-echo",
  "launch-receipt",
  "harness-copy",
] as const satisfies readonly DedupeClass[];

export interface DedupeClasses {
  readonly supersededByReread?: boolean;
  readonly callEcho?: boolean;
  readonly launchReceipt?: boolean;
  readonly harnessCopy?: boolean;
}

export interface DedupeInput {
  readonly units: readonly ProcessingUnit[];
  readonly nodes: readonly TranscriptNode[];
  readonly classes: DedupeClasses;
  readonly removedNodeIds?: ReadonlySet<NodeId>;
}

export interface SupersededByRereadFact {
  readonly kind: "superseded-by-reread";
  readonly pathKey: string;
  readonly witnessIndex: number;
}

export interface CallEchoFact {
  readonly kind: "call-echo";
  readonly callId: ToolCallId;
  readonly witnessIndex: number;
}

export type DedupeFact = SupersededByRereadFact | CallEchoFact;

export interface DedupeProof {
  readonly rule: DedupeClass;
  readonly identityKey: string;
  readonly witnessNodeId: NodeId;
  readonly witnessUnitId: UnitId | null;
  readonly fact: DedupeFact;
}

export interface DedupeRemoval {
  readonly unitId: UnitId;
  readonly rule: DedupeClass;
  readonly proof: DedupeProof;
}

export type DedupeRefusalReason =
  | "call-echo-arguments-absent"
  | "call-echo-arguments-invalid"
  | "call-echo-result-invalid"
  | "call-echo-request-list-absent"
  | "call-echo-result-list-absent"
  | "call-echo-list-differs"
  | "call-echo-previous-state"
  | "call-echo-result-adds-state"
  | "call-echo-result-omits-arguments"
  | "call-echo-result-differs"
  | "call-echo-not-whole-result"
  | "call-echo-request-not-live";

export interface DedupeRefusal {
  readonly unitId: UnitId;
  readonly rule: DedupeClass;
  readonly reason: DedupeRefusalReason;
}

export interface DedupePlan {
  readonly removals: readonly DedupeRemoval[];
  readonly counts: Readonly<Record<DedupeClass, number>>;
  readonly refusals: readonly DedupeRefusal[];
}
