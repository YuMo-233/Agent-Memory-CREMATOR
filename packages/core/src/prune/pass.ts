
import type { Episode } from "../episodes/types.js";
import type { PrunePlanGrammar } from "../config.js";
import type { NodeId, UnitId } from "../types/identity.js";
import type {
  AssistantReasoningNode, CheckpointCardNode, ToolCallArgumentsNode, ToolResultNode,
  TranscriptNode,
} from "../types/transcript.js";
import type { ProcessingUnit } from "../units/types.js";
import { holdsFileBytes, writtenAfterRead } from "../units/invalidation.js";
import { byteLengthOf } from "../util/bytes.js";
import type { WireStamp } from "../verdicts/wire.js";
import type { PruneCallFacts } from "./anchor.js";
import { buildPruneAskRows, nextTable, renderPruneAskTable } from "./ask.js";
import type { PruneAskItem, PruneAskRow, PruneAskTable } from "./ask.js";
import { planDedupe } from "./dedupe/index.js";
import { DEDUPE_CLASSES } from "./dedupe/types.js";
import type { DedupeClass, DedupeClasses, DedupePlan } from "./dedupe/types.js";
import { planLevel1Prune } from "./level1.js";
import { dedupeClaims, gateRemovals, l1Claims, locateContents, planCancellations, contentIdentities } from "./survivors.js";
import type { PlanCancellation, RemovalCancellation, UnitContent } from "./survivors.js";
import type { Level1PrunePlan } from "./types.js";

export interface PrunePassInput {
  readonly units: readonly ProcessingUnit[];
  readonly nodes: readonly ToolResultNode[];
  readonly transcriptNodes?: readonly TranscriptNode[];
  readonly scopeNodes?: readonly TranscriptNode[];
  readonly episodes: readonly Episode[];
  readonly callFacts?: ReadonlyMap<NodeId, PruneCallFacts>;
  readonly round: number;
  readonly classes: DedupeClasses;
  readonly withheldUnitIds?: ReadonlySet<UnitId>;
  readonly grammar?: PrunePlanGrammar;
}

export interface PrunePassPlan {
  readonly round: number;
  readonly grammar: PrunePlanGrammar;
  readonly l1: Level1PrunePlan;
  readonly dedupe: DedupePlan;
  readonly askRows: readonly PruneAskRow[];
  readonly tables: readonly PruneAskTable[];
  readonly stamps: ReadonlyMap<number, WireStamp>;
  readonly units: readonly ProcessingUnit[];
  readonly contents: readonly UnitContent[];
  readonly cancellations: readonly PlanCancellation[];
  readonly askOnly: ReadonlySet<UnitId>;
  readonly alreadyWithheld: readonly UnitId[];
}

export function planPrunePass(input: PrunePassInput): PrunePassPlan {
  const { round } = input;
  if (!Number.isSafeInteger(round) || round < 0) {
    throw new RangeError("round must be a non-negative safe integer.");
  }
  const exemptNodeIds = new Set<NodeId>();
  const exemptCallIds = new Set<string>();
  for (const node of input.nodes) {
    if (input.callFacts?.get(node.id)?.toolName !== "skill") continue;
    exemptNodeIds.add(node.id);
    exemptCallIds.add(node.callId);
  }
  for (const node of input.scopeNodes ?? []) {
    if (node.kind === "tool-call-arguments" && exemptCallIds.has(node.callId)) {
      exemptNodeIds.add(node.id);
    }
  }
  const units: ProcessingUnit[] = [];
  const seen = new Set<UnitId>();
  for (const unit of input.units) {
    if (seen.has(unit.id)) continue;
    seen.add(unit.id);
    if (exemptNodeIds.has(unit.nodeId)) continue;
    units.push(unit);
  }
  const removable = units.filter(unit => unit.apply !== "withheld");
  const askOnly = new Set<UnitId>();
  for (const unit of units) if (unit.apply === "withheld") askOnly.add(unit.id);
  const l1 = planLevel1Prune({ units: removable, nodes: input.nodes, episodes: input.episodes });
  const keptUnits = new Set(l1.kept);
  const byId = new Map(units.map(unit => [unit.id, unit] as const));
  const l1RemovedNodes = new Set<NodeId>();
  for (const removal of l1.removals) {
    const unit = byId.get(removal.unitId);
    if (unit !== undefined) l1RemovedNodes.add(unit.nodeId);
  }
  const rawDedupe = planDedupe({
    units: removable.filter(unit => keptUnits.has(unit.id)),
    nodes: input.transcriptNodes ?? input.nodes,
    classes: input.classes,
    removedNodeIds: l1RemovedNodes,
  });

  const copies = locateContents(removable, input.nodes);
  const unionCancellations = gateRemovals(copies, [
    ...l1Claims(l1.removals),
    ...dedupeClaims(rawDedupe),
  ]);
  const cancelledIds = new Set(unionCancellations.map(entry => entry.unitId));

  const l1Plan: Level1PrunePlan = rebuildL1(l1, units, cancelledIds);
  const dedupe = rebuildDedupe(rawDedupe, cancelledIds);
  const deduped = new Set(dedupe.removals.map(removal => removal.unitId));
  const nodes = new Map<NodeId, ToolResultNode>();
  for (const node of input.nodes) {
    if (node.kind === "tool-result" && !nodes.has(node.id)) nodes.set(node.id, node);
  }

  const items: PruneAskItem[] = [];
  const judgedWithheld = input.withheldUnitIds;
  // The scope node each scope unit quotes (ADR-0079). Keyed by node id so a
  // mixed transcript still resolves each unit to its own bytes; a unit whose
  // node the caller did not supply is still asked, with a `missing-node` anchor.
  const scopeNodeById = new Map<NodeId,
    ToolCallArgumentsNode | AssistantReasoningNode | CheckpointCardNode>();
  for (const node of input.scopeNodes ?? []) {
    if ((node.kind === "tool-call-arguments" || node.kind === "assistant-reasoning"
      || node.kind === "checkpoint-card")
      && !scopeNodeById.has(node.id)) {
      scopeNodeById.set(node.id, node);
    }
  }
  const alreadyWithheld: UnitId[] = [];
  const keptIds = new Set(l1Plan.kept);
  const transcript = input.transcriptNodes ?? input.nodes;
  const transcriptIndex = new Map<NodeId, number>();
  transcript.forEach((node, at) => { if (!transcriptIndex.has(node.id)) transcriptIndex.set(node.id, at); });
  const changedRead = (unit: ProcessingUnit): boolean => {
    const at = transcriptIndex.get(unit.nodeId);
    const node = at === undefined ? undefined : transcript[at];
    if (at === undefined || node === undefined || node.kind !== "tool-result") return false;
    return holdsFileBytes(node) && writtenAfterRead(node, at, transcript);
  };
  for (const unit of units) {
    if (unit.apply === "withheld") {
      if (judgedWithheld !== undefined && judgedWithheld.has(unit.id)) {
        alreadyWithheld.push(unit.id);
        continue;
      }
      const node = scopeNodeById.get(unit.nodeId);
      const facts = input.callFacts?.get(unit.nodeId);
      items.push({
        unit,
        ...(node === undefined ? {} : { node }),
        ...(facts === undefined ? {} : { callFacts: facts }),
      });
      continue;
    }
    if (!keptIds.has(unit.id)) continue;
    if (deduped.has(unit.id)) continue;
    const node = nodes.get(unit.nodeId);
    const facts = input.callFacts?.get(unit.nodeId);
    items.push({
      unit,
      ...(node === undefined ? {} : { node }),
      ...(facts === undefined ? {} : { callFacts: facts }),
      ...(changedRead(unit) ? { changedSinceRead: true } : {}),
    });
  }
  const askRows = buildPruneAskRows(items);
  const stamps = new Map<number, WireStamp>();
  for (const row of askRows) {
    stamps.set(row.index, { unitId: row.unit.id, answeredInRound: round });
  }
  return {
    round, grammar: input.grammar ?? "nokeepall",
    l1: l1Plan, dedupe, askRows, stamps, units,
    askOnly, alreadyWithheld,
    contents: contentIdentities(copies),
    cancellations: planCancellations(unionCancellations),
    tables: buildAskTables(askRows),
  };
}

function rebuildL1(
  plan: Level1PrunePlan, units: readonly ProcessingUnit[],
  cancelled: ReadonlySet<UnitId>,
): Level1PrunePlan {
  if (cancelled.size === 0) return plan;
  const removed = new Set(plan.removals.map(removal => removal.unitId));
  if (![...cancelled].some(unitId => removed.has(unitId))) return plan;
  const order = new Map(units.map((unit, index) => [unit.id, index] as const));
  const back: UnitId[] = [];
  for (const unitId of cancelled) if (removed.has(unitId)) back.push(unitId);
  const backSet = new Set(back);
  const kept = [...plan.kept, ...back]
    .sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
  return {
    removals: plan.removals.filter(removal => !backSet.has(removal.unitId)),
    kept,
    cancellations: plan.cancellations,
  };
}

function rebuildDedupe(plan: DedupePlan, cancelled: ReadonlySet<UnitId>): DedupePlan {
  const kept = plan.removals.filter(removal => !cancelled.has(removal.unitId));
  if (kept.length === plan.removals.length) return plan;
  const counts: Record<DedupeClass, number> = Object.fromEntries(
    DEDUPE_CLASSES.map(name => [name, 0] as const),
  ) as Record<DedupeClass, number>;
  for (const removal of kept) counts[removal.rule] += 1;
  return { removals: kept, counts, refusals: plan.refusals };
}

function buildAskTables(rows: readonly PruneAskRow[]): readonly PruneAskTable[] {
  return rows.length === 0 ? [] : [nextTable(rows)];
}

export function estimatePassTokens(
  plan: PrunePassPlan, cancelled: ReadonlySet<UnitId> = new Set(),
): {
  readonly l1RemovalsBytes: number;
  readonly dedupeRemovalsBytes: number;
  readonly askTableTokens: number;
  readonly total: number;
} {
  const byId = new Map(plan.units.map(unit => [unit.id, unit] as const));
  let l1RemovalsBytes = 0;
  for (const removal of plan.l1.removals) {
    if (cancelled.has(removal.unitId)) continue;
    l1RemovalsBytes += byId.get(removal.unitId)?.byteLength ?? 0;
  }
  let dedupeRemovalsBytes = 0;
  for (const removal of plan.dedupe.removals) {
    if (cancelled.has(removal.unitId)) continue;
    dedupeRemovalsBytes += byId.get(removal.unitId)?.byteLength ?? 0;
  }
  const askTableTokens = plan.tables.reduce(
    (sum, table) => sum + Math.ceil(byteLengthOf(renderPruneAskTable(
      table.rows, undefined, { grammar: plan.grammar })) / 4),
    0,
  );
  return { l1RemovalsBytes, dedupeRemovalsBytes, askTableTokens,
    total: Math.ceil(l1RemovalsBytes / 4) + Math.ceil(dedupeRemovalsBytes / 4) + askTableTokens };
}
