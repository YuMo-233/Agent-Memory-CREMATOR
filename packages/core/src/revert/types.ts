import type { NodeId, NoteId, Revision } from "../types/identity.js";

export interface RevertItem {
  readonly id: NodeId;
  readonly nodeId: NodeId;
  readonly byteLength: number;
  readonly freedByteLength?: number;
}

export interface RevertAppend {
  readonly afterNodeId: NodeId | null;
  readonly noteId: NoteId;
}

export interface RevertNodeAppend {
  readonly nodeId: NodeId;
  readonly noteId: NoteId;
}

export interface RevertCost {
  readonly cutIndex: number;
  readonly freedBytes: number;
  readonly keptBytes: number;
  readonly receiptBytes: number;
  readonly netFreedBytes: number;
}

export interface RevertChoice {
  readonly cutIndex: number;
  readonly cost: RevertCost;
}

export interface RevertPlan {
  readonly cutIndex: number;
  readonly survivors: readonly NodeId[];
  readonly appends: readonly RevertAppend[];
  readonly perNode: readonly RevertNodeAppend[];
  readonly cost: RevertCost;
  readonly baseRevision: Revision;
}

export interface RevertInput {
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly forgottenNodeIds?: ReadonlyMap<number, NodeId>;
  readonly freshStart: number;
  readonly receiptBytes: (index: number) => number;
  readonly minCutFreedBytes: number;
}
