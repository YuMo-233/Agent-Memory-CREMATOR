import { readCallEcho } from "../prune/dedupe/call-echo.js";
import { answeredCallIds, writtenBetween } from "../prune/dedupe/superseded-by-reread.js";
import type { ProofKind, Removal, RulePlan } from "../rules/types.js";
import type { LineRange } from "../types/identity.js";
import type { TranscriptNode, ToolResultNode } from "../types/transcript.js";
import { hitSpellings, writtenAfterRead } from "../units/invalidation.js";
import { UnitTracker } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import { writePathSpellings } from "../units/writes.js";
import { equal } from "./bytes.js";
import type { CheckContext, Report } from "./context.js";
import { reporter } from "./context.js";
export function checkProofs(c: CheckContext, plans: readonly RulePlan[]): void {
  const units = paidUnits(c);
  const removedNodeIds = removedNodesOf(plans);
  for (const plan of plans) {
    plan.operations.forEach((op, index) => {
      if (op.kind !== "proof") return;
      const report = reporter(c, plan.ruleId, index);
      const unit = units.get(op.unitId);
      if (unit === undefined) {
        report("proof-unproven", "A proof names no unit the snapshot holds");
        return;
      }
      const removal = plan.removals.find(candidate => candidate.id === op.removalId);
      if (removal === undefined || !isOwnSpan(removal, unit)) {
        report("proof-unproven", "A proof removal must archive exactly the unit's own span", unit.nodeId);
        return;
      }
      const node = c.nodes.get(unit.nodeId);
      if (node === undefined || node.kind !== "tool-result") {
        report("proof-unproven", "A proof names no authoritative node", unit.nodeId);
        return;
      }
      if (!provesBytes(c, node, unit, op.proofKind, removedNodeIds)) {
        report("proof-unproven", PROOF_REFUSALS[op.proofKind], node.id);
      }
      const note = plan.notes.find(candidate => candidate.id === op.noteId);
      if (note === undefined || note.kind !== "proof-receipt") return;
      checkReceipt(note, unit, report);
    });
  }
}

function removedNodesOf(plans: readonly RulePlan[]): ReadonlySet<string> {
  const nodes = new Set<string>();
  for (const plan of plans) {
    for (const removal of plan.removals) {
      for (const source of removal.sources) nodes.add(source.source.nodeId);
    }
  }
  return nodes;
}

function paidUnits(c: CheckContext): ReadonlyMap<string, ProcessingUnit> {
  const tracker = new UnitTracker({
    sessionId: c.value.snapshot.sessionId,
    barBytes: c.value.config.protocol.barBytes,
  });
  return new Map(tracker.units(c.value.snapshot).map(unit => [unit.id, unit]));
}

function isOwnSpan(removal: Removal, unit: ProcessingUnit): boolean {
  if (removal.sources.length !== 1) return false;
  const only = removal.sources[0];
  if (only === undefined || only.ranges.length !== 1) return false;
  const range = only.ranges[0];
  return only.source.nodeId === unit.nodeId
    && only.source.sha256 === unit.source.sha256
    && only.source.byteLength === unit.source.byteLength
    && range !== undefined
    && range.startByte === unit.span.byteRange.startByte
    && range.endByteExclusive === unit.span.byteRange.endByteExclusive;
}

function provesBytes(
  c: CheckContext, node: ToolResultNode, unit: ProcessingUnit,
  kind: ProofKind, removedNodeIds: ReadonlySet<string>,
): boolean {
  const index = c.value.snapshot.nodes.findIndex(candidate => candidate.id === node.id);
  if (index < 0) return false;
  if (kind === "call-echo") {
    return echoesRequestArgument(c, node, unit, index, removedNodeIds);
  }
  if (node.evidence.kind !== "read") return false;
  switch (kind) {
    case "stale-read": return writtenAfterRead(node, index, c.value.snapshot.nodes);
    case "superseded-read": return rereadLater(c, node, unit, index, removedNodeIds);
    case "superseded-by-reread": return fullReadLater(c, node, index, removedNodeIds);
  }
}

const PROOF_REFUSALS: Readonly<Record<ProofKind, string>> = {
  "stale-read": "No later write to this read's path proves its bytes stale",
  "superseded-read": "No later read of this target holds the same bytes, so nothing is superseded",
  "superseded-by-reread": "No later whole-file read of this path makes this snapshot an older copy",
  "call-echo": "No live request and exact argument echo prove this result adds nothing to its call",
};

function rereadLater(
  c: CheckContext, node: ToolResultNode, unit: ProcessingUnit, index: number,
  removedNodeIds: ReadonlySet<string>,
): boolean {
  const target = node.evidence.target;
  if (target === null || target.key.length === 0) return false;
  const { startByte, endByteExclusive } = unit.span.byteRange;
  const removed = node.bytes.slice(startByte, endByteExclusive);
  const nodes = c.value.snapshot.nodes;
  for (let at = index + 1; at < nodes.length; at++) {
    const later: TranscriptNode | undefined = nodes[at];
    if (later === undefined || later.kind !== "tool-result" || later.evidence.kind !== "read") continue;
    if (removedNodeIds.has(later.id)) continue;
    const other = later.evidence.target;
    if (other === null || other.key !== target.key) continue;
    const candidate = later.bytes.slice(startByte, endByteExclusive);
    if (candidate.length === removed.length && equal(candidate, removed)) return true;
  }
  return false;
}

function fullReadLater(
  c: CheckContext, node: ToolResultNode, index: number,
  removedNodeIds: ReadonlySet<string>,
): boolean {
  const target = node.evidence.target;
  if (target === null || target.key.length === 0) return false;
  const readSpellings = hitSpellings(node);
  const nodes = c.value.snapshot.nodes;
  const answered = answeredCallIds(nodes);
  for (let at = nodes.length - 1; at > index; at--) {
    const later: TranscriptNode | undefined = nodes[at];
    if (later === undefined || later.kind !== "tool-result" || later.evidence.kind !== "read") continue;
    if (!isWholeFileRead(later, target.key)) continue;
    if (removedNodeIds.has(later.id)) continue;
    if (writtenAfterRead(later, at, nodes)) continue;
    if (writtenBetween(nodes, index, at, readSpellings, answered)) continue;
    return true;
  }
  return false;
}

function echoesRequestArgument(
  c: CheckContext, node: ToolResultNode, unit: ProcessingUnit, index: number,
  removedNodeIds: ReadonlySet<string>,
): boolean {
  if (unit.span.byteRange.startByte !== 0
    || unit.span.byteRange.endByteExclusive !== node.bytes.length) return false;
  const argumentsBytes = node.callArguments;
  if (argumentsBytes === undefined || argumentsBytes.length === 0) return false;
  if (!requestMessageLive(c.value.snapshot.nodes, index, node.callId, removedNodeIds)) {
    return false;
  }
  return readCallEcho(argumentsBytes, node.bytes).kind === "ok";
}

function requestMessageLive(
  nodes: readonly TranscriptNode[], before: number, callId: string,
  removedNodeIds: ReadonlySet<string>,
): boolean {
  for (let at = before - 1; at >= 0; at--) {
    const node = nodes[at];
    if (node === undefined || node.kind !== "message" || node.role !== "assistant") continue;
    if (!node.toolCallIds.includes(callId)) continue;
    if (removedNodeIds.has(node.id)) continue;
    return true;
  }
  return false;
}

function isWholeFileRead(node: ToolResultNode, pathKey: string): boolean {
  const target = node.evidence.target;
  if (target === null || target.key !== pathKey) return false;
  const observation = node.evidence.paths.find(path => path.pathKey === pathKey);
  return observation !== undefined
    && observation.outcome === "hit" && observation.coverage === "full";
}

function checkReceipt(
  note: Extract<RulePlan["notes"][number], { kind: "proof-receipt" }>,
  unit: ProcessingUnit, report: Report,
): void {
  if (note.path !== (unit.path ?? unit.nodeId)) {
    report("invalid-note", "A proof tombstone names a path other than its unit's", unit.nodeId);
  }
  if (!sameLines(note.ranges, receiptRanges(unit))) {
    report("invalid-note", "A proof tombstone names ranges other than the burned span", unit.nodeId);
  }
}

function receiptRanges(unit: ProcessingUnit): readonly LineRange[] {
  const { byteRange } = unit.span;
  const wholeNode = byteRange.startByte === 0 && byteRange.endByteExclusive === unit.source.byteLength;
  if (wholeNode || unit.span.lineRange === null) return [];
  return [unit.span.lineRange];
}

function sameLines(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  return a.length === b.length && a.every((range, index) => {
    const other = b[index];
    return other !== undefined && range.startLine === other.startLine
      && range.endLineInclusive === other.endLineInclusive;
  });
}
