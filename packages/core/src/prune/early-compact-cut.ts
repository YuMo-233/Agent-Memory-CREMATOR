
export interface CutNode {
  readonly seq: number;
  readonly type:
    | 'assistant/message'
    | 'user/message'
    | 'system/message'
    | 'developer/message'
    | 'tool/result';
  readonly hasReasoning: boolean;
  readonly contentBlocks: number;
  readonly advertisedCalls: number;
  readonly isPriorSummary?: boolean;
}

export interface CutInput {
  readonly nodes: readonly CutNode[];
  readonly keepReasoningTurns: number;
}

export type CutResult =
  | {
    readonly ok: true;
    readonly startIdx: number;
    readonly cutIdx: number;
    readonly cutBasis: 'reasoning-turns' | 'assistant-turns';
    readonly keptTurns: number;
  }
  | {
    readonly ok: false;
    readonly reason: 'not-enough-turns' | 'cut-empty' | 'span-unbalanced';
  };

function isTrailingControlNode(node: CutNode, index: number): boolean {
  if (node.type === 'developer/message') return true;
  if (node.type === 'system/message' && index > 0) return true;
  return false;
}

function deltaOf(node: CutNode): number {
  if (node.type === 'assistant/message') return node.advertisedCalls;
  if (node.type === 'tool/result') return -1;
  return 0;
}

function isSpanBalanced(
  nodes: readonly CutNode[],
  startIdx: number,
  cutIdx: number,
): boolean {
  let prefixDelta = 0;
  for (let i = 0; i < cutIdx; i += 1) {
    prefixDelta += deltaOf(nodes[i]!);
  }
  if (prefixDelta !== 0) return false;

  let spanDelta = 0;
  for (let i = startIdx; i < cutIdx; i += 1) {
    spanDelta += deltaOf(nodes[i]!);
    if (spanDelta < 0) return false;
  }
  return spanDelta === 0;
}

export function planEarlyCompactCut(input: CutInput): CutResult {
  const { nodes, keepReasoningTurns } = input;
  const firstCompactableIdx = nodes[0]?.type === 'system/message' ? 1 : 0;

  let startIdx = firstCompactableIdx;
  while (startIdx < nodes.length && nodes[startIdx]?.isPriorSummary === true) {
    startIdx += 1;
  }

  const reasoningIndices: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.type === 'assistant/message' && node.hasReasoning) {
      reasoningIndices.push(i);
    }
  }

  let qualifying: number[];
  let cutBasis: 'reasoning-turns' | 'assistant-turns';
  if (reasoningIndices.length > 0) {
    qualifying = reasoningIndices;
    cutBasis = 'reasoning-turns';
  } else {
    qualifying = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      if (node.type === 'assistant/message' && node.contentBlocks > 0) {
        qualifying.push(i);
      }
    }
    cutBasis = 'assistant-turns';
  }

  if (qualifying.length < keepReasoningTurns) {
    return { ok: false, reason: 'not-enough-turns' };
  }

  let cutIdx = qualifying[qualifying.length - keepReasoningTurns]!;

  while (cutIdx > startIdx && isTrailingControlNode(nodes[cutIdx - 1]!, cutIdx - 1)) {
    cutIdx -= 1;
  }

  if (cutIdx <= startIdx) {
    return { ok: false, reason: 'cut-empty' };
  }

  while (cutIdx > startIdx) {
    while (cutIdx > startIdx && isTrailingControlNode(nodes[cutIdx - 1]!, cutIdx - 1)) {
      cutIdx -= 1;
    }
    if (cutIdx <= startIdx) {
      return { ok: false, reason: 'span-unbalanced' };
    }
    if (isSpanBalanced(nodes, startIdx, cutIdx)) {
      return {
        ok: true,
        startIdx,
        cutIdx,
        cutBasis,
        keptTurns: keepReasoningTurns,
      };
    }
    cutIdx -= 1;
  }

  return { ok: false, reason: 'span-unbalanced' };
}
