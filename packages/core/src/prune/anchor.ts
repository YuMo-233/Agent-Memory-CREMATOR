import type { NodeId, UnitId } from "../types/identity.js";
import type { ToolEvidence, ToolResultNode } from "../types/transcript.js";
import type { ProcessingUnit } from "../units/types.js";
import { buildPruneAnchors } from "./anchor-positions.js";
import type { PruneAnchorShareOptions } from "./anchor-positions.js";


export const PRUNE_ANCHOR_REFUSALS = [
  "missing-node",
  "source-hash-mismatch",
  "source-length-mismatch",
  "span-out-of-bounds",
  "undecodable-unit",
] as const;

export {
  PRUNE_ANCHOR_POSITION_A, PRUNE_ANCHOR_POSITION_B,
} from "./anchor-positions.js";

export type PruneAnchorRefusal = (typeof PRUNE_ANCHOR_REFUSALS)[number];

export interface PruneAnchorNode {
  readonly id: NodeId;
  readonly turnOrdinal: number;
  readonly stepOrdinal: number;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly byteLength: number;
  readonly evidence?: ToolEvidence;
}

export interface PruneCallFacts {
  readonly toolName?: string;
  readonly targetPath?: string;
}

export interface PruneRowDetail {
  readonly turnOrdinal: number;
  readonly stepOrdinal: number;
}

export interface PruneAnchorOptions extends PruneAnchorShareOptions {
  readonly callFacts?: PruneCallFacts;
  readonly callOrdinal?: number;
  readonly rowDetail?: PruneRowDetail;
}

export interface PruneAnchor {
  readonly kind: string;
  readonly path?: string;
  readonly callOrdinal: number;
  readonly rowDetail?: PruneRowDetail;
  readonly anchors: readonly string[];
}

export interface RefusedPruneAnchor {
  readonly kind: string;
  readonly path?: string;
  readonly callOrdinal: number;
  readonly rowDetail?: PruneRowDetail;
  readonly refusal: PruneAnchorRefusal;
}

export type PruneAnchorResult = PruneAnchor | RefusedPruneAnchor;

export function isRefusedPruneAnchor(
  anchor: PruneAnchorResult,
): anchor is RefusedPruneAnchor {
  return "refusal" in anchor;
}

export function buildPruneAnchor(
  unit: ProcessingUnit,
  node: PruneAnchorNode | undefined,
  options: PruneAnchorOptions = {},
): PruneAnchorResult {
  const ordinal = options.callOrdinal ?? 1;
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new RangeError("callOrdinal must be a positive safe integer.");
  }
  const rowDetail = checkedRowDetail(options.rowDetail);
  const call = describeCall(node, options.callFacts);
  const head = {
    kind: call.kind,
    ...(call.path === null ? {} : { path: call.path }),
    callOrdinal: ordinal,
    ...(rowDetail === undefined ? {} : { rowDetail }),
  };

  const located = locateContent(unit, node);
  if ("refusal" in located) return { ...head, refusal: located.refusal };
  const built = buildPruneAnchors(located.content, options);
  if ("refusal" in built) return { ...head, refusal: built.refusal };
  return { ...head, anchors: built.anchors };
}

export function assignCallOrdinals(
  units: readonly ProcessingUnit[],
  nodes: readonly ToolResultNode[],
  options: { readonly callFacts?: ReadonlyMap<NodeId, PruneCallFacts> } = {},
): ReadonlyMap<UnitId, number> {
  const byId = new Map<NodeId, ToolResultNode>();
  for (const node of nodes) {
    if (node.kind === "tool-result" && !byId.has(node.id)) byId.set(node.id, node);
  }
  const counts = new Map<string, number>();
  const ordinals = new Map<UnitId, number>();
  for (const unit of units) {
    if (ordinals.has(unit.id)) continue;
    const call = describeCall(byId.get(unit.nodeId), options.callFacts?.get(unit.nodeId));
    const key = `${call.kind}\u0000${call.path ?? ""}`;
    const ordinal = (counts.get(key) ?? 0) + 1;
    counts.set(key, ordinal);
    ordinals.set(unit.id, ordinal);
  }
  return ordinals;
}

function describeCall(
  node: PruneAnchorNode | undefined,
  facts: PruneCallFacts | undefined,
): { readonly kind: string; readonly path: string | null } {
  return {
    kind: textOrNull(facts?.toolName) ?? node?.evidence?.kind ?? "other",
    path: textOrNull(facts?.targetPath) ?? textOrNull(node?.evidence?.target?.key),
  };
}

function checkedRowDetail(detail: PruneRowDetail | undefined): PruneRowDetail | undefined {
  if (detail === undefined) return undefined;
  const ordinal = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
  if (!ordinal(detail.turnOrdinal) || !ordinal(detail.stepOrdinal)) {
    throw new RangeError("A row detail's turnOrdinal and stepOrdinal must be non-negative safe integers.");
  }
  return { turnOrdinal: detail.turnOrdinal, stepOrdinal: detail.stepOrdinal };
}

function textOrNull(value: string | undefined): string | null {
  return value !== undefined && value.trim().length > 0 ? value : null;
}

type LocatedContent =
  | { readonly content: Uint8Array }
  | { readonly refusal: PruneAnchorRefusal };

function locateContent(
  unit: ProcessingUnit,
  node: PruneAnchorNode | undefined,
): LocatedContent {
  if (node === undefined) return { refusal: "missing-node" };
  if (unit.source.sha256 !== node.sha256) return { refusal: "source-hash-mismatch" };
  if (unit.source.byteLength !== node.bytes.byteLength) {
    return { refusal: "source-length-mismatch" };
  }
  const { startByte, endByteExclusive } = unit.span.byteRange;
  if (
    !Number.isSafeInteger(startByte) ||
    !Number.isSafeInteger(endByteExclusive) ||
    startByte < 0 ||
    endByteExclusive < startByte ||
    endByteExclusive > node.bytes.byteLength
  ) {
    return { refusal: "span-out-of-bounds" };
  }
  return { content: node.bytes.subarray(startByte, endByteExclusive) };
}
