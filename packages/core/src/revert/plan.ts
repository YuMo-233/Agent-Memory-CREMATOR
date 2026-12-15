import type { NodeId, NoteId, Revision } from "../types/identity.js";
import { chooseRevertCut } from "./cost.js";
import type { RevertAppend, RevertChoice, RevertInput, RevertNodeAppend, RevertPlan } from "./types.js";

export interface RevertPlanInput extends RevertInput {
  readonly baseRevision: Revision;
  readonly noteId: (index: number) => NoteId;
}

export function chooseRevert(input: RevertInput): RevertChoice | null {
  return chooseRevertCut(input);
}

export function planRevertApplication(input: RevertPlanInput): RevertPlan | null {
  const choice = chooseRevert(input);
  if (choice === null) return null;
  const cutIndex = choice.cutIndex;
  const survivors: NodeId[] = [];
  const appends: RevertAppend[] = [];
  const perNode: RevertNodeAppend[] = [];
  let anchor: NodeId | null = cutIndex > 0 ? (input.nodes[cutIndex - 1]?.nodeId ?? null) : null;
  for (let index = cutIndex; index < input.nodes.length; index++) {
    const item = input.nodes[index];
    if (item === undefined) break;
    if (!input.forgotten.has(index)) {
      survivors.push(item.nodeId);
      anchor = item.nodeId;
      continue;
    }
    const noteId = input.noteId(index);
    if (typeof noteId !== "string" || noteId.length === 0) {
      throw new Error(`The id of the tombstone for index ${index} must be a non-empty string`);
    }
    appends.push({ afterNodeId: anchor, noteId });
    perNode.push({ nodeId: item.nodeId, noteId });
  }
  return {
    cutIndex,
    survivors,
    appends,
    perNode,
    cost: choice.cost,
    baseRevision: input.baseRevision,
  };
}
