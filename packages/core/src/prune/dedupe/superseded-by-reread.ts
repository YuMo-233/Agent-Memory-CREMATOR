import type { NodeId, UnitId } from "../../types/identity.js";
import type { TranscriptNode, ToolResultNode } from "../../types/transcript.js";
import type { ProcessingUnit } from "../../units/types.js";
import { writePathSpellings } from "../../units/writes.js";
import { hitSpellings, writtenAfterRead } from "../../units/invalidation.js";
import { readPathKey } from "./identity.js";
import type { DedupeRemoval, SupersededByRereadFact } from "./types.js";

export function planSupersededByReread(
  units: readonly ProcessingUnit[], nodes: readonly TranscriptNode[],
  removedNodeIds: ReadonlySet<NodeId> = new Set(),
): readonly DedupeRemoval[] {
  const positions = nodePositions(nodes);
  const unitByNode = new Map<NodeId, UnitId>();
  for (const unit of units) if (!unitByNode.has(unit.nodeId)) unitByNode.set(unit.nodeId, unit.id);
  const answered = answeredCallIds(nodes);

  const removals: DedupeRemoval[] = [];
  for (const unit of units) {
    const index = positions.get(unit.nodeId);
    if (index === undefined) continue;
    const node = nodes[index];
    if (node === undefined) continue;
    const pathKey = readPathKey(node);
    if (pathKey === null) continue;
    if (node.kind !== "tool-result") continue;
    const readSpellings = hitSpellings(node);
    if (readSpellings.length === 0) continue;
    const witnessIndex = survivingRead(nodes, index, pathKey, readSpellings, removedNodeIds, answered);
    if (witnessIndex === null) continue;
    const witness = nodes[witnessIndex];
    if (witness === undefined) continue;
    const fact: SupersededByRereadFact = { kind: "superseded-by-reread", pathKey, witnessIndex };
    removals.push({
      unitId: unit.id,
      rule: "superseded-by-reread",
      proof: {
        rule: "superseded-by-reread",
        identityKey: pathKey,
        witnessNodeId: witness.id,
        witnessUnitId: unitByNode.get(witness.id) ?? null,
        fact,
      },
    });
  }
  return removals;
}

function nodePositions(nodes: readonly TranscriptNode[]): ReadonlyMap<NodeId, number> {
  const positions = new Map<NodeId, number>();
  nodes.forEach((node, index) => {
    if (!positions.has(node.id)) positions.set(node.id, index);
  });
  return positions;
}

function survivingRead(
  nodes: readonly TranscriptNode[], after: number, pathKey: string,
  readSpellings: readonly string[],
  removedNodeIds: ReadonlySet<NodeId>, answered: ReadonlySet<string>,
): number | null {
  for (let at = nodes.length - 1; at > after; at -= 1) {
    const node = nodes[at];
    if (node === undefined) continue;
    if (!isFullReadOf(node, pathKey)) continue;
    if (removedNodeIds.has(node.id)) continue;
    if (writtenAfterRead(node, at, nodes)) continue;
    if (writtenBetween(nodes, after, at, readSpellings, answered)) continue;
    return at;
  }
  return null;
}

function isFullReadOf(node: TranscriptNode, pathKey: string): node is ToolResultNode {
  if (node.kind !== "tool-result" || node.evidence.kind !== "read") return false;
  const target = node.evidence.target;
  if (target === null || target.key !== pathKey) return false;
  const observation = node.evidence.paths.find(path => path.pathKey === pathKey);
  if (observation === undefined) return false;
  return observation.outcome === "hit" && observation.coverage === "full";
}

export function writtenBetween(
  nodes: readonly TranscriptNode[], from: number, to: number, readSpellings: readonly string[],
  answered: ReadonlySet<string> = answeredCallIds(nodes),
): boolean {
  const read = new Set(readSpellings);
  for (let at = from + 1; at < to; at += 1) {
    const node = nodes[at];
    if (node === undefined) continue;
    if (node.kind === "tool-result") {
      if (node.evidence.kind === "other") return true;
      if (node.evidence.kind === "write") {
        for (const key of writePathSpellings(node)) if (read.has(key)) return true;
      }
      continue;
    }
    if (node.kind === "message" && node.role === "assistant") {
      for (const callId of node.toolCallIds) {
        if (!answered.has(callId)) return true;
      }
    }
  }
  return false;
}

export function answeredCallIds(nodes: readonly TranscriptNode[]): ReadonlySet<string> {
  const answered = new Set<string>();
  for (const node of nodes) {
    if (node.kind === "tool-result") answered.add(node.callId);
  }
  return answered;
}
