
import type { NodeId, UnitId } from "../types/identity.js";
import type {
  AssistantReasoningNode, CheckpointCardNode, ToolCallArgumentsNode, ToolResultNode,
} from "../types/transcript.js";
import type { ProcessingUnit } from "../units/types.js";
import { ENTRY_ASK_MIN_QUOTE_LINES, quoteCountOf } from "../rules/anchors.js";
import { assignCallOrdinals, buildPruneAnchor, isRefusedPruneAnchor } from "./anchor.js";
import type { PruneAnchorOptions, PruneCallFacts, PruneRowDetail } from "./anchor.js";
import type { PruneAskRow } from "./ask-message.js";

export {
  nextTable,
  PRUNE_ASK_FINAL_LINE, PRUNE_ASK_TABLE_HEADING, renderPruneAskRows, renderPruneAskTable,
} from "./ask-message.js";
export type {
  NextTableOptions, PruneAskRow, PruneAskTable,
} from "./ask-message.js";

/**
 * The node kinds that live in `SessionSnapshot.scopeNodes` (ADR-0079): one
 * call's argument payload, one assistant turn's resendable reasoning, and one
 * replacement checkpoint card on the surface.
 */
export type PruneScopeNode =
  | ToolCallArgumentsNode
  | AssistantReasoningNode
  | CheckpointCardNode;

export interface PruneAskItem {
  readonly unit: ProcessingUnit;
  readonly node?: ToolResultNode | PruneScopeNode;
  readonly callFacts?: PruneCallFacts;
  readonly changedSinceRead?: boolean;
}

export type PruneAskAnchorOptions = Omit<
  PruneAnchorOptions, "callFacts" | "callOrdinal" | "rowDetail"
>;

function kindOptionsOf(
  item: PruneAskItem,
): Pick<PruneAnchorOptions, "callFacts" | "oneLineBody" | "rowDetail"> {
  switch (item.unit.kind) {
    case "tool-result":
      return {};
    case "tool-call-arguments":
      return {
        oneLineBody: true,
        callFacts: { toolName: item.callFacts?.toolName ?? "arguments" },
      };
    case "assistant-reasoning":
      return {
        oneLineBody: true,
        callFacts: { toolName: "reasoning" },
        ...(item.node === undefined ? {} : {
          rowDetail: {
            turnOrdinal: item.node.turnOrdinal,
            stepOrdinal: item.node.stepOrdinal,
          } satisfies PruneRowDetail,
        }),
      };
    case "checkpoint-card":
      return {
        callFacts: { toolName: item.callFacts?.toolName ?? "checkpoint" },
        ...(item.node === undefined ? {} : {
          rowDetail: {
            turnOrdinal: item.node.turnOrdinal,
            stepOrdinal: item.node.stepOrdinal,
          } satisfies PruneRowDetail,
        }),
      };
  }
}

export function buildPruneAskRows(
  items: readonly PruneAskItem[],
  options: PruneAskAnchorOptions = {},
): readonly PruneAskRow[] {
  const shapes = items.map(item => kindOptionsOf(item));
  const facts = new Map<NodeId, PruneCallFacts>();
  const nodes: ToolResultNode[] = [];
  for (const [at, item] of items.entries()) {
    const shaped = shapes[at];
    const callFacts = shaped?.callFacts ?? item.callFacts;
    if (callFacts !== undefined && !facts.has(item.unit.nodeId)) {
      facts.set(item.unit.nodeId, callFacts);
    }
    if (item.node !== undefined && item.node.kind === "tool-result") nodes.push(item.node);
  }
  const ordinals = assignCallOrdinals(items.map(item => item.unit), nodes, { callFacts: facts });

  const seen = new Set<UnitId>();
  const rows: PruneAskRow[] = [];
  for (const [position, item] of items.entries()) {
    if (seen.has(item.unit.id)) {
      throw new RangeError(`A cremation ask names unit ${item.unit.id} twice.`);
    }
    seen.add(item.unit.id);
    const shaped = shapes[position] ?? {};
    const callFacts = shaped.callFacts ?? item.callFacts;
    const anchor = buildPruneAnchor(item.unit, item.node, {
      ...options,
      ...shaped,
      callOrdinal: ordinals.get(item.unit.id) ?? 1,
      ...(callFacts === undefined ? {} : { callFacts }),
    });
    rows.push({
      index: position + 1, unit: item.unit, anchor,
      ...(item.changedSinceRead === true ? { changedSinceRead: true } : {}),
    });
  }
  return rows;
}

export function isPruneAskRowTableable(row: PruneAskRow): boolean {
  return !isRefusedPruneAnchor(row.anchor)
    && quoteCountOf(row.anchor.anchors) >= ENTRY_ASK_MIN_QUOTE_LINES;
}
