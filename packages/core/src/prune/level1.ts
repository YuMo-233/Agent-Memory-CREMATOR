import type { UnitId } from "../types/identity.js";
import type { ToolResultNode } from "../types/transcript.js";
import { sliceBytes } from "../util/bytes.js";
import { sha256Sync } from "../util/hash.js";
import type { ProcessingUnit } from "../units/types.js";
import { planClosedEpisodes, planDuplicates, planStaleRereads } from "./level1-families.js";
import type { LocatedUnit } from "./level1-families.js";
import { gateRemovals, l1Claims } from "./survivors.js";
import type { RemovalCancellation } from "./survivors.js";
import type { Level1PruneInput, Level1PrunePlan, Level1Removal, Level1Rule } from "./types.js";

export const LEVEL1_RULES = [
  "stale-exact-reread",
  "closed-episode",
  "byte-identical-duplicates",
] as const;

export function planLevel1Prune(input: Level1PruneInput): Level1PrunePlan {
  const nodes = new Map<string, ToolResultNode>();
  for (const node of input.nodes) {
    if (node.kind === "tool-result" && !nodes.has(node.id)) nodes.set(node.id, node);
  }

  const located: LocatedUnit[] = [];
  const ordered: ProcessingUnit[] = [];
  const seen = new Set<UnitId>();
  for (const unit of input.units) {
    if (seen.has(unit.id)) continue;
    seen.add(unit.id);
    ordered.push(unit);
    const found = locate(unit, nodes.get(unit.nodeId));
    if (found !== null) located.push(found);
  }

  const removed = new Map<UnitId, Level1Removal>();

  planClosedEpisodes(located, input.episodes, removed);
  planStaleRereads(located, removed);
  planDuplicates(located, removed);

  const raw: Level1Removal[] = [];
  for (const unit of ordered) {
    const removal = removed.get(unit.id);
    if (removal !== undefined) raw.push(removal);
  }
  const cancellations: readonly RemovalCancellation<Level1Rule>[] =
    gateRemovals(located.map(entry => ({
      unitId: entry.unit.id, contentSha256: entry.contentSha256,
      byteLength: entry.content.length, content: entry.content,
    })), l1Claims(raw));
  const cancelled = new Set(cancellations.map(entry => entry.unitId));

  const removals: Level1Removal[] = [];
  const kept: UnitId[] = [];
  for (const unit of ordered) {
    const removal = cancelled.has(unit.id) ? undefined : removed.get(unit.id);
    if (removal === undefined) kept.push(unit.id);
    else removals.push(removal);
  }
  return { removals, kept, cancellations };
}

function locate(unit: ProcessingUnit, node: ToolResultNode | undefined): LocatedUnit | null {
  if (node === undefined) return null;
  if (unit.source.sha256 !== node.sha256) return null;
  if (unit.source.byteLength !== node.bytes.length) return null;
  const { startByte, endByteExclusive } = unit.span.byteRange;
  if (
    !Number.isSafeInteger(startByte) ||
    !Number.isSafeInteger(endByteExclusive) ||
    startByte < 0 ||
    endByteExclusive <= startByte ||
    endByteExclusive > node.bytes.length
  ) {
    return null;
  }
  const content = sliceBytes(node.bytes, startByte, endByteExclusive);
  return { unit, node, content, contentSha256: sha256Sync(content) };
}
