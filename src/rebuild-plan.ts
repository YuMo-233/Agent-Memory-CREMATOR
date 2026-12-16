
/** The scope kinds a stored rebuild removes (ADR-0079; ADR-0085, plus checkpoint cards). */
export type RebuildVerdictKind =
  | 'tool-call-arguments'
  | 'assistant-reasoning'
  | 'checkpoint-card';

export type RebuildVerdictAction = 'keepall' | 'keeplines' | 'forgetlines' | 'forgetall';

export interface RebuildPendingVerdict {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
  readonly nodeSeq: number | null;
  readonly digest: string;
  readonly keepWhole?: boolean;
  /**
   * A checkpoint-card verdict's declared producer kind. The planner matches it
   * together with the text digest, so a verdict can never name a different
   * card that happens to carry the same text.
   */
  readonly sourceKind?: string;
}

export type RebuildWithheldReason =
  | 'no-visible-unit'
  | 'no-longer-visible'
  | 'unit-changed'
  | 'keep-whole'
  | 'partial-answer'
  | 'unsupported-node'
  | 'boundary-is-node-0'
  | 'boundary-unbalanced';

export interface RebuildWithheldVerdict {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
  readonly reason: RebuildWithheldReason;
}

export type RebuildRefusalCode =
  | 'native-compaction-open'
  | 'boundary-is-node-0'
  | 'boundary-unbalanced'
  | 'tail-unbalanced'
  | 'unsupported-node';

export const FINAL_REFUSALS: ReadonlySet<RebuildRefusalCode> = new Set<RebuildRefusalCode>([
  'unsupported-node', 'boundary-is-node-0', 'boundary-unbalanced',
]);

export type RebuildNode =

  | {
    readonly type: 'assistant/message';
    readonly seq: number;
    readonly visible: boolean;
    readonly contentBlocks: number;
    readonly reasoningBlocks?: number;
    readonly toolCallIds: readonly string[];
    readonly unitDigests: readonly string[];
  }

  | {
    readonly type: 'tool/call';
    readonly seq: number;
    readonly callId: string;
    readonly name: string;
  }

  | {
    readonly type: 'tool/result';
    readonly seq: number;
    readonly visible: boolean;
    readonly callId: string;
    readonly contentBlocks: number;
  }

  | {
    readonly type: 'user/message' | 'system/message' | 'developer/message';
    readonly seq: number;
    readonly visible: boolean;
    readonly contentBlocks: number;
    readonly checkpoint?: { readonly sourceKind: string; readonly digest: string };
  };

export interface RebuildPlanInput {
  readonly nodes: readonly RebuildNode[];
  readonly programmaticCallIds: ReadonlySet<string>;
  readonly imageOffloadSeqs: ReadonlySet<number>;
  readonly nativeCompactionOpen: boolean;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  readonly surfaceSeqs?: readonly number[];
  readonly verdicts: readonly RebuildPendingVerdict[];
}

export function resolvedOriginSeq(seq: number,
  copyOriginBySeq?: ReadonlyMap<number, number>): number {
  let at = seq;
  for (;;) {
    const origin = copyOriginBySeq?.get(at);
    if (origin === undefined) return at;
    at = origin;
  }
}

export type PlannedCopy =

  | {
    readonly kind: 'assistant';
    readonly seq: number;
    readonly toolCallIds: readonly string[];
    readonly removedUnitIds: readonly string[];
  }

  | {
    readonly kind: 'tool-call';
    readonly callId: string;
    readonly callSeq: number;
    readonly name: string;
  }

  | {
    readonly kind: 'tool-result';
    readonly seq: number;
    readonly callId: string;
    readonly callSeq: number;
  }

  | {
    readonly kind: 'message';
    readonly role: 'user' | 'system' | 'developer';
    readonly seq: number;
  };

export interface PlannedRemoval {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly nodeSeq: number;
  readonly digest: string;
}

export interface RebuildPlan {
  readonly boundarySeq: number;
  readonly shadowedRange: { readonly start: number; readonly end: number };
  readonly shadowedSeqs: readonly number[];
  readonly copies: readonly PlannedCopy[];
  readonly removals: readonly PlannedRemoval[];
}

export type RebuildPlanOutcome =
  | {
    readonly ok: true;
    readonly plan: RebuildPlan | null;
    readonly withheld: readonly RebuildWithheldVerdict[];
  }
  | {
    readonly ok: false;
    readonly reason: RebuildRefusalCode;
    readonly final: boolean;
    readonly withheld: readonly RebuildWithheldVerdict[];
  };

interface CallFacts {
  readonly seq: number;
  readonly name: string;
}

type RebuildSurfaceNode = Exclude<RebuildNode, { type: 'tool/call' }>;

function refuse(reason: RebuildRefusalCode,
  withheld: readonly RebuildWithheldVerdict[]): RebuildPlanOutcome {
  return { ok: false, reason, final: FINAL_REFUSALS.has(reason), withheld };
}

export function planRebuild(input: RebuildPlanInput): RebuildPlanOutcome {
  if (input.nativeCompactionOpen) {
    return refuse('native-compaction-open', []);
  }

  const calls = new Map<string, CallFacts>();
  for (const node of input.nodes) {
    if (node.type === 'tool/call') calls.set(node.callId, { seq: node.seq, name: node.name });
  }
  const nodeBySeq = new Map(input.nodes
    .filter((node): node is RebuildSurfaceNode => node.type !== 'tool/call' && node.visible)
    .map(node => [node.seq, node]));
  const visible: RebuildSurfaceNode[] = input.surfaceSeqs === undefined
    ? [...nodeBySeq.values()]
    : input.surfaceSeqs.flatMap((seq): RebuildSurfaceNode[] => {
      const node = nodeBySeq.get(seq);
      return node === undefined ? [] : [node];
    });
  const visibleBySeq = new Map(visible.map(node => [node.seq, node]));
  const liveByOrigin = new Map<number, number>();
  for (const seq of visibleBySeq.keys()) {
    const origin = resolvedOriginSeq(seq, input.copyOriginBySeq);
    if (origin !== seq) liveByOrigin.set(origin, seq);
  }

  const withheld: RebuildWithheldVerdict[] = [];
  const removals: PlannedRemoval[] = [];
  const removalIndexByUnit = new Map<string, number>();
  const withhold = (verdict: RebuildPendingVerdict,
    reason: RebuildWithheldReason): void => {
    withheld.push({ unitId: verdict.unitId, kind: verdict.kind,
      action: verdict.action, reason });
  };
  for (const verdict of input.verdicts) {
    if (verdict.action !== 'forgetall') {
      withhold(verdict, verdict.action === 'keepall' || verdict.keepWhole === true
        ? 'keep-whole' : 'partial-answer');
      continue;
    }
    if (verdict.nodeSeq === null) {
      withhold(verdict, 'no-visible-unit');
      continue;
    }
    const liveSeq = visibleBySeq.has(verdict.nodeSeq)
      ? verdict.nodeSeq : liveByOrigin.get(verdict.nodeSeq);
    if (liveSeq === undefined) {
      withhold(verdict, 'no-longer-visible');
      continue;
    }
    const node = visibleBySeq.get(liveSeq);
    if (node === undefined) {
      withhold(verdict, 'no-longer-visible');
      continue;
    }
    // The node stands where the pass left it, but its unit bytes do not: an
    // edit between the pass and this request, or a unit an earlier block
    // already removed. The verdict stays withheld either way. A checkpoint
    // verdict matches only a replacement card of the same text digest, never
    // an ordinary user message.
    if (!matchesVerdictNode(node, verdict)) {
      withhold(verdict, 'unit-changed');
      continue;
    }
    const removal = { unitId: verdict.unitId, kind: verdict.kind,
      nodeSeq: liveSeq, digest: verdict.digest };
    const judged = removalIndexByUnit.get(verdict.unitId);
    if (judged === undefined) {
      removalIndexByUnit.set(verdict.unitId, removals.length);
      removals.push(removal);
    } else {
      removals[judged] = removal;
    }
  }

  if (visible.length !== nodeBySeq.size) {
    return refuse('unsupported-node', withheld);
  }

  if (removals.length === 0) {
    return { ok: true, plan: null, withheld };
  }

  const boundaryIndex = Math.min(...removals.map(removal =>
    visible.findIndex(node => node.seq === removal.nodeSeq)));
  const boundarySeq = visible[boundaryIndex]?.seq ?? -1;

  if (boundaryIndex <= 0) {
    return refuse('boundary-is-node-0', withheld);
  }

  const balancedBefore = visible.slice(0, boundaryIndex)
    .reduce((count, node) => count + pairingDelta(node), 0);
  if (balancedBefore !== 0) {
    return refuse('boundary-unbalanced', withheld);
  }

  const copies = planCopies(visible, boundaryIndex, removals, calls, input);
  if (copies === null) {
    return refuse('unsupported-node', withheld);
  }

  const balancedAfter = visible
    .reduce((count, node) => count + pairingDelta(node), 0);
  if (balancedAfter !== 0) {
    return refuse('tail-unbalanced', withheld);
  }

  const span = visible.slice(boundaryIndex);
  const shadowedSeqs = span.map(node => node.seq);
  return {
    ok: true,
    plan: {
      boundarySeq,
      shadowedRange: { start: boundarySeq, end: span[span.length - 1]?.seq ?? boundarySeq },
      shadowedSeqs,
      copies,
      removals,
    },
    withheld,
  };
}

/** Whether one visible node is the unit a verdict judged: same kind family and digest. */
function matchesVerdictNode(node: RebuildSurfaceNode, verdict: RebuildPendingVerdict): boolean {
  if (node.type === 'assistant/message') {
    return (verdict.kind === 'assistant-reasoning' || verdict.kind === 'tool-call-arguments')
      && node.unitDigests.includes(verdict.digest);
  }
  if (node.type === 'user/message' && verdict.kind === 'checkpoint-card') {
    return node.checkpoint !== undefined && verdict.sourceKind !== undefined
      && node.checkpoint.sourceKind === verdict.sourceKind
      && node.checkpoint.digest === verdict.digest;
  }
  return false;
}

/** The host's pairing delta for one visible node: +1 per advertised call, −1 per result. */
function pairingDelta(node: RebuildNode): number {
  if (node.type === 'assistant/message') return node.toolCallIds.length;
  if (node.type === 'tool/result') return -1;
  return 0;
}

function planCopies(visible: readonly RebuildSurfaceNode[], boundaryIndex: number,
  removals: readonly PlannedRemoval[], calls: ReadonlyMap<string, CallFacts>,
  input: RebuildPlanInput): readonly PlannedCopy[] | null {
  const removedBySeq = new Map<number, string[]>();
  const reasoningRemovalSeqs = new Set<number>();
  const checkpointRemovalSeqs = new Set<number>();
  for (const removal of removals) {
    const ids = removedBySeq.get(removal.nodeSeq);
    if (ids === undefined) removedBySeq.set(removal.nodeSeq, [removal.unitId]);
    else ids.push(removal.unitId);
    if (removal.kind === 'assistant-reasoning') reasoningRemovalSeqs.add(removal.nodeSeq);
    if (removal.kind === 'checkpoint-card') checkpointRemovalSeqs.add(removal.nodeSeq);
  }

  const copies: PlannedCopy[] = [];
  for (const node of visible.slice(boundaryIndex)) {
    if (input.imageOffloadSeqs.has(node.seq)) return null;

    if (node.type === 'assistant/message') {
      if (node.contentBlocks === 0) continue;
      if (node.contentBlocks
        - (reasoningRemovalSeqs.has(node.seq) ? node.reasoningBlocks ?? 0 : 0) <= 0) continue;
      copies.push({ kind: 'assistant', seq: node.seq, toolCallIds: node.toolCallIds,
        removedUnitIds: removedBySeq.get(node.seq) ?? [] });
      continue;
    }

    if (node.type === 'tool/result') {
      if (input.programmaticCallIds.has(node.callId)) return null;
      const call = calls.get(node.callId);
      if (call === undefined) return null;
      copies.push({ kind: 'tool-call', callId: node.callId, callSeq: call.seq, name: call.name });
      copies.push({ kind: 'tool-result', seq: node.seq, callId: node.callId, callSeq: call.seq });
      continue;
    }

    // A removed checkpoint card is dropped whole: its text is banked in the
    // ledger archive and named by its receipt line, never copied again.
    if (node.type === 'user/message' && checkpointRemovalSeqs.has(node.seq)) continue;
    const role = node.type === 'user/message' ? 'user'
      : node.type === 'system/message' ? 'system' : 'developer';
    if (role !== 'user' && node.contentBlocks === 0) continue;
    copies.push({ kind: 'message', role, seq: node.seq });
  }
  return copies;
}
