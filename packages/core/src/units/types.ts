import type {
  ByteRange,
  LineRange,
  NodeId,
  SourceRef,
  UnitId,
} from "../types/identity.js";
import type { TranscriptNode } from "../types/transcript.js";

export interface UnitSpan {
  readonly byteRange: ByteRange;
  readonly lineRange: LineRange | null;
}

/**
 * The node kind a unit was cut from. A `tool-result` unit is removable; the
 * scope kinds are tableable but withheld on dsh (ADR-0079).
 */
export const UNIT_KINDS = [
  "tool-result", "tool-call-arguments", "assistant-reasoning", "checkpoint-card",
] as const;

export type UnitKind = (typeof UNIT_KINDS)[number];

export interface UnitSegmenter {
  split(node: TranscriptNode, barBytes: number): readonly UnitSpan[];
}

export interface ProcessingUnit {
  readonly id: UnitId;
  readonly nodeId: NodeId;
  readonly kind: UnitKind;
  readonly source: SourceRef;
  readonly path: string | null;
  readonly span: UnitSpan;
  readonly byteLength: number;
  readonly apply?: "withheld";
}
