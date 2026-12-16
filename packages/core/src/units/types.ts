import type {
  ByteRange,
  LineRange,
  NodeId,
  SourceRef,
  UnitId,
} from "../types/identity.js";
import type { TranscriptNode } from "../types/transcript.js";

/** The byte span a unit covers and its line form when the content is line-addressable. */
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

/** One node kind a unit may be cut from. */
export type UnitKind = (typeof UNIT_KINDS)[number];

/**
 * Splits one candidate node into processing units. Implementations are pure:
 * the same node and bar always yield the same spans, in transcript byte order.
 */
export interface UnitSegmenter {
  split(node: TranscriptNode, barBytes: number): readonly UnitSpan[];
}

/**
 * The unit of judgment, removal and recall (PRD §6.2). It carries identity and
 * location only; the bytes stay in the transcript node the `source` names.
 */
export interface ProcessingUnit {
  readonly id: UnitId;
  readonly nodeId: NodeId;
  /** The kind of node the unit covers; the tracker sets it. */
  readonly kind: UnitKind;
  /** Exact node hash and byte length, ready for `Removal.sources` unchanged. */
  readonly source: SourceRef;
  /** First hit path of the node evidence; null when the harness named no path. */
  readonly path: string | null;
  readonly span: UnitSpan;
  readonly byteLength: number;
  /**
   * `"withheld"` means the unit may be judged but its answer is never applied:
   * dsh cannot rewrite the assistant message the bytes live in (ADR-0079).
   * Absent means removable, which keeps every existing fixture valid.
   */
  readonly apply?: "withheld";
}
