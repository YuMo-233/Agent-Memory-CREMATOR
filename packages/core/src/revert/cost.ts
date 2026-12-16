import type { ByteRange, NodeId } from "../types/identity.js";
import type { RevertChoice, RevertCost, RevertInput, RevertItem } from "./types.js";

export interface RevertCostInput {
  readonly nodes: readonly RevertItem[];
  readonly forgotten: ReadonlySet<number>;
  readonly cutIndex: number;
  readonly receiptBytes: (index: number) => number;
}

export function revertCost(input: RevertCostInput): RevertCost {
  assertItems(input.nodes);
  const cutIndex = input.cutIndex;
  if (!Number.isSafeInteger(cutIndex) || cutIndex < 0 || cutIndex > input.nodes.length) {
    throw new Error(`Revert cut index ${cutIndex} is outside the transcript`);
  }
  const sums = suffixSums(input.nodes, input.forgotten, input.receiptBytes, cutIndex);
  const freedBytes = sums.freed[cutIndex] ?? 0;
  const keptBytes = sums.kept[cutIndex] ?? 0;
  const receiptBytes = sums.receipts[cutIndex] ?? 0;
  return {
    cutIndex,
    freedBytes,
    keptBytes,
    receiptBytes,
    netFreedBytes: freedBytes - keptBytes - receiptBytes,
  };
}

export function chooseRevertCut(input: RevertInput): RevertChoice | null {
  const nodes = input.nodes;
  assertItems(nodes);
  assertForgottenIndices(nodes, input.forgotten, input.forgottenNodeIds);
  if (!Number.isSafeInteger(input.minCutFreedBytes) || input.minCutFreedBytes < 0) {
    throw new Error("minCutFreedBytes must be a non-negative safe integer");
  }
  const freshStart = normalizeFreshStart(input.freshStart, nodes.length);
  const sums = suffixSums(nodes, input.forgotten, input.receiptBytes, freshStart);
  let best: RevertChoice | null = null;
  for (let cutIndex = freshStart; cutIndex < nodes.length; cutIndex++) {
    if (!input.forgotten.has(cutIndex)) continue;
    const freedBytes = sums.freed[cutIndex] ?? 0;
    const keptBytes = sums.kept[cutIndex] ?? 0;
    const receiptBytes = sums.receipts[cutIndex] ?? 0;
    const cost: RevertCost = {
      cutIndex,
      freedBytes,
      keptBytes,
      receiptBytes,
      netFreedBytes: freedBytes - keptBytes - receiptBytes,
    };
    if (cost.freedBytes < input.minCutFreedBytes) continue;
    if (cost.netFreedBytes <= 0) continue;
    if (best === null || cost.netFreedBytes > best.cost.netFreedBytes) {
      best = { cutIndex, cost };
    }
  }
  return best;
}

interface SuffixSums {
  readonly freed: readonly number[];
  readonly kept: readonly number[];
  readonly receipts: readonly number[];
}

function suffixSums(
  nodes: readonly RevertItem[],
  forgotten: ReadonlySet<number>,
  receiptBytes: (index: number) => number,
  fromIndex: number,
): SuffixSums {
  const length = nodes.length;
  const freed = new Array<number>(length + 1).fill(0);
  const kept = new Array<number>(length + 1).fill(0);
  const receipts = new Array<number>(length + 1).fill(0);
  for (let index = length - 1; index >= fromIndex; index--) {
    const item = nodes[index];
    if (item === undefined) continue;
    const isForgotten = forgotten.has(index);
    const freedHere = isForgotten ? freedBytesOfItem(item) : 0;
    freed[index] = (freed[index + 1] ?? 0) + freedHere;
    kept[index] = (kept[index + 1] ?? 0) + (item.byteLength - freedHere);
    receipts[index] = (receipts[index + 1] ?? 0)
      + (isForgotten ? receiptFor(receiptBytes, index) : 0);
  }
  return { freed, kept, receipts };
}

export function freedBytesOf(ranges: readonly ByteRange[]): number {
  let total = 0;
  for (const range of ranges) {
    if (!Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByteExclusive)
      || range.endByteExclusive < range.startByte) {
      throw new Error("A removal range must be integral and must not run backwards");
    }
    total += range.endByteExclusive - range.startByte;
  }
  if (!Number.isSafeInteger(total)) {
    throw new Error("A removal's freed bytes must be a safe integer");
  }
  return total;
}

function freedBytesOfItem(item: RevertItem): number {
  const freed = item.freedByteLength ?? item.byteLength;
  if (!Number.isSafeInteger(freed) || freed < 0 || freed > item.byteLength) {
    throw new Error(`Revert item ${item.nodeId} frees ${freed} of its ${item.byteLength} bytes`);
  }
  return freed;
}

function receiptFor(receiptBytes: (index: number) => number, index: number): number {
  const bytes = receiptBytes(index);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`The tombstone for index ${index} must have a non-negative safe byte count`);
  }
  return bytes;
}

function assertItems(nodes: readonly RevertItem[]): void {
  for (const item of nodes) {
    if (!Number.isSafeInteger(item.byteLength) || item.byteLength < 0) {
      throw new Error(`Revert item ${item.nodeId} has an invalid byte length`);
    }
  }
}

function assertForgottenIndices(
  nodes: readonly RevertItem[],
  forgotten: ReadonlySet<number>,
  forgottenNodeIds: ReadonlyMap<number, NodeId> | undefined,
): void {
  for (const index of forgotten) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= nodes.length) {
      throw new Error(`Forgotten index ${index} is outside the transcript`);
    }
    if (forgottenNodeIds === undefined) continue;
    const declared = forgottenNodeIds.get(index);
    if (declared === undefined) {
      throw new Error(`Forgotten index ${index} has no declared node identity`);
    }
    const actual = nodes[index]?.nodeId;
    if (actual !== declared) {
      throw new Error(`Forgotten index ${index} names ${actual}, not the declared ${declared}`);
    }
  }
}

function normalizeFreshStart(freshStart: number, length: number): number {
  if (!Number.isSafeInteger(freshStart)) {
    throw new Error("freshStart must be a safe integer");
  }
  return Math.min(Math.max(freshStart, 0), length);
}
