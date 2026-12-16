/**
 * The stored rebuild's planner: one batch's pending verdicts plus the log's
 * current shape in, the block's copy list (or a named refusal) out. Pure — it
 * appends nothing, prices nothing and imports no host package (ISSUE-683).
 * The commit that writes the plan and the rows it writes live in their own
 * modules.
 *
 * The surface list is the host's own order, handed in as `surfaceSeqs`: the
 * span is the surface's slice from the boundary to the tail, in that order —
 * the order the host's reader names the span in (ISSUE-747). A native
 * compaction's replacement carries a later seq at an earlier surface
 * position, so the log's order would name a node the surface places before
 * the boundary. Absent, the visible nodes stand in seq order.
 *
 * The boundary is the earliest changed visible node: the first of their nodes
 * on the surface. Resolution is per verdict and
 * fail-open (`rebuild-withheld`, one reason per verdict): an answer other than
 * `forgetall` never joins the batch — a keep of the whole unit is
 * `keep-whole`, a real partial keep-span is `partial-answer` (ISSUE-810); a
 * verdict the pass resolved to no node has `no-visible-unit`; a node the
 * surface no longer shows is `no-longer-visible`; a node whose unit bytes no
 * longer match the judged digest is `unit-changed`. When no verdict survives
 * there is no block and nothing to refuse: the per-verdict lines are the whole
 * record.
 *
 * The copies are planned from the surface list, never from the seq range: a
 * range can hold a shadowed original beside the result that replaced it, and
 * only the replaced form is copied, once. The boundary
 * message itself is the first copy, in its changed form — the units the batch
 * removes ride on its copy and on any later copy that holds one. A tool result
 * copy is planned even when its content is empty: a result is always a wire
 * message, while an assistant, system or developer node with no content block
 * sends none and gets no copy.
 *
 * A plan that breaks a host rule is refused whole (`rebuild-refused`) and
 * every verdict of the firing stays withheld. Three refusals are final
 * (`FINAL_REFUSALS`, ADR-0085 decision 8): no later append makes that plan
 * pass, so each verdict still handed to the planner gets one
 * `rebuild-withheld` line under the refusal's code and the batch is spent —
 * node 0 is never in the range (`boundary-is-node-0`), the edge before the
 * cut must be pairing-balanced (`boundary-unbalanced`), and a node the copy
 * rules do not cover — a programmatic tool call, a not-started result, a node
 * an `image/offload` event names — refuses by name (`unsupported-node`). The
 * others keep the batch for the next request: the whole surface must be
 * pairing-balanced (`tail-unbalanced`), and an open native compaction refuses
 * before anything else (`native-compaction-open`).
 * The tail-moved check needs the live surface at write time and belongs to the
 * commit, not to this module.
 */

/** The scope kinds a stored rebuild removes (ADR-0079; ADR-0085, plus checkpoint cards). */
export type RebuildVerdictKind =
  | 'tool-call-arguments'
  | 'assistant-reasoning'
  | 'checkpoint-card';

/** The ask's actions, as the pass's withheld list carries them. */
export type RebuildVerdictAction = 'keepall' | 'keeplines' | 'forgetlines' | 'forgetall';

/**
 * One pending verdict handed to the planner: the pass's own withheld verdict
 * plus the node the pass's scope item named. `nodeSeq` is the parent assistant
 * message's seq (`dsh:<session>:message:<seq>`); null when the pass resolved no
 * node. `digest` is the sha256 of the unit's bytes when the pass judged it.
 */
export interface RebuildPendingVerdict {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
  readonly nodeSeq: number | null;
  readonly digest: string;
  /**
   * Whether a non-`forgetall` answer is a keep of the unit's whole span — a
   * `keepall`, or a `keeplines` covering every line — threaded from the pass's
   * withheld verdict (ISSUE-810). Absent reads as "not a whole keep", except
   * that a literal `keepall` is whole by its own name.
   */
  readonly keepWhole?: boolean;
  /**
   * A checkpoint-card verdict's declared producer kind. The planner matches it
   * together with the text digest, so a verdict can never name a different
   * card that happens to carry the same text.
   */
  readonly sourceKind?: string;
}

/**
 * Why one verdict stays withheld; the `rebuild-withheld` line's reason. Every
 * one of them comes from the planner, which never reads the provider or the
 * transport (ISSUE-1246). The last three are the final refusals' codes: the
 * planner never withholds by them, the commit names the verdicts a final
 * refusal spends the batch with, and the listener writes their lines.
 */
export type RebuildWithheldReason =
  | 'no-visible-unit'
  | 'no-longer-visible'
  | 'unit-changed'
  | 'keep-whole'
  | 'partial-answer'
  | 'unsupported-node'
  | 'boundary-is-node-0'
  | 'boundary-unbalanced';

/** One verdict the block leaves out, with its named reason. */
export interface RebuildWithheldVerdict {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
  readonly reason: RebuildWithheldReason;
}

/** Why the whole plan is refused; the `rebuild-refused` line's reason. */
export type RebuildRefusalCode =
  | 'native-compaction-open'
  | 'boundary-is-node-0'
  | 'boundary-unbalanced'
  | 'tail-unbalanced'
  | 'unsupported-node';

/**
 * The refusals no later append can clear (ADR-0085 decision 8; ISSUE-843):
 * the one class table. The planner reads it to set a refusal's `final`; the
 * listener reads that flag and never a reason string. A final refusal spends
 * the batch — one `rebuild-withheld` line under the code per verdict still
 * handed to the planner, the id staying on the withheld list — where every
 * other refusal keeps the batch for the next request.
 */
export const FINAL_REFUSALS: ReadonlySet<RebuildRefusalCode> = new Set<RebuildRefusalCode>([
  'unsupported-node', 'boundary-is-node-0', 'boundary-unbalanced',
]);

/**
 * One log node the planner reads, in seq order. Visible nodes are the surface
 * the model is sent; `tool/call` rows are log-only but name the call facts a
 * result copy cites. The planner needs no other row: programmatic dispatches
 * arrive as `programmaticCallIds` and offloaded nodes as `imageOffloadSeqs`,
 * both resolved by the caller from the log.
 */
export type RebuildNode =

  /** An assistant message: its block count, the calls it advertises and the digests of the units it currently holds. */
  | {
    readonly type: 'assistant/message';
    readonly seq: number;
    readonly visible: boolean;
    readonly contentBlocks: number;
    readonly reasoningBlocks?: number;
    readonly toolCallIds: readonly string[];
    readonly unitDigests: readonly string[];
  }

  /** The log-only call row a copied result needs before it: the result copy cites its call's facts. */
  | {
    readonly type: 'tool/call';
    readonly seq: number;
    readonly callId: string;
    readonly name: string;
  }

  /** A tool result; `contentBlocks` may be 0 and the copy is planned anyway. */
  | {
    readonly type: 'tool/result';
    readonly seq: number;
    readonly visible: boolean;
    readonly callId: string;
    readonly contentBlocks: number;
  }

  /**
   * A user, system or developer message, verbatim except for the empty-content
   * rule. A replacement checkpoint card (`user/message` with a non-user source
   * kind and a replacement surfaceOp) also carries its source kind and text
   * digest, so a `checkpoint-card` verdict can match this exact card node.
   */
  | {
    readonly type: 'user/message' | 'system/message' | 'developer/message';
    readonly seq: number;
    readonly visible: boolean;
    readonly contentBlocks: number;
    readonly checkpoint?: { readonly sourceKind: string; readonly digest: string };
  };

/** The planner's whole input: the log's shape, the two refusal inputs and the batch. */
export interface RebuildPlanInput {
  /** Every node the planner may see, in seq order. */
  readonly nodes: readonly RebuildNode[];
  /** Call ids dispatched programmatically (`tool/ptc-dispatch*`): no copy rule covers them. */
  readonly programmaticCallIds: ReadonlySet<string>;
  /** Surface seqs an `image/offload` event names: a copy would carry the image again. */
  readonly imageOffloadSeqs: ReadonlySet<number>;
  /** A native compaction is in flight; nothing may be written until it closes. */
  readonly nativeCompactionOpen: boolean;
  /**
   * The seq a landed copy carries mapped to the seq of the node it copies
   * (ISSUE-691). A verdict the pass tabled names the origin seq — the node id
   * the copy keeps — so the planner resolves it to the live copy before the
   * visibility and digest checks. Absent, every verdict names a live seq.
   */
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  /** The host's surface, in model order from node 0; absent, the visible nodes stand in seq order. */
  readonly surfaceSeqs?: readonly number[];
  /** The batch: every pending verdict this firing hands over. */
  readonly verdicts: readonly RebuildPendingVerdict[];
}

/**
 * The seq a node stands for: the node's own seq, or — when the map names it a
 * copy — the seq of the node it came from, through every hop (ISSUE-691). Each
 * hop reads an earlier seq (a copy lands after its origin), so the chain is
 * finite and ends at a node that is no one's copy.
 */
export function resolvedOriginSeq(seq: number,
  copyOriginBySeq?: ReadonlyMap<number, number>): number {
  let at = seq;
  for (;;) {
    const origin = copyOriginBySeq?.get(at);
    if (origin === undefined) return at;
    at = origin;
  }
}

/** One planned copy, in surface order. Seqs are origins; the writer lands new ones. */
export type PlannedCopy =

  /** An assistant message, changed where the batch removes one of its units. */
  | {
    readonly kind: 'assistant';
    readonly seq: number;
    readonly toolCallIds: readonly string[];
    readonly removedUnitIds: readonly string[];
  }

  /** The log-only call row a result copy needs before it: the copy cites its call's facts. */
  | {
    readonly kind: 'tool-call';
    readonly callId: string;
    readonly callSeq: number;
    readonly name: string;
  }

  /** A tool result, in its current (possibly replaced) form, empty content included. */
  | {
    readonly kind: 'tool-result';
    readonly seq: number;
    readonly callId: string;
    readonly callSeq: number;
  }

  /** A user, system or developer message, verbatim. */
  | {
    readonly kind: 'message';
    readonly role: 'user' | 'system' | 'developer';
    readonly seq: number;
  };

/** One removal the block applies, with the node its bytes were judged on. */
export interface PlannedRemoval {
  readonly unitId: string;
  readonly kind: RebuildVerdictKind;
  readonly nodeSeq: number;
  readonly digest: string;
}

/** The block's plan: the boundary, the shadowed span and every copy in log order. */
export interface RebuildPlan {
  /** The earliest changed visible node: the assistant message holding the first verdict's unit. */
  readonly boundarySeq: number;
  /** The shadowed surface span, boundary through the last visible node. */
  readonly shadowedRange: { readonly start: number; readonly end: number };
  /** The visible seqs in the span, in the surface's own order; node 0 is never among them. */
  readonly shadowedSeqs: readonly number[];
  /** The boundary message first, then every visible node after it on the surface, in the surface's own order. */
  readonly copies: readonly PlannedCopy[];
  /** The forgetall verdicts the block applies; a unit two verdicts name appears once, under the later verdict. */
  readonly removals: readonly PlannedRemoval[];
}

/** The planner's outcome: a plan, a named refusal, or no block at all. */
export type RebuildPlanOutcome =
  | {
    readonly ok: true;
    /** Null when no verdict survived resolution: no block, nothing refused. */
    readonly plan: RebuildPlan | null;
    readonly withheld: readonly RebuildWithheldVerdict[];
  }
  | {
    readonly ok: false;
    readonly reason: RebuildRefusalCode;
    /** One of `FINAL_REFUSALS`: no later append makes this plan pass. */
    readonly final: boolean;
    readonly withheld: readonly RebuildWithheldVerdict[];
  };

interface CallFacts {
  readonly seq: number;
  readonly name: string;
}

/** The nodes that can stand on the surface: every log node but the log-only call row. */
type RebuildSurfaceNode = Exclude<RebuildNode, { type: 'tool/call' }>;

/** The planner's refusal, `final` when its reason is one of `FINAL_REFUSALS`. */
function refuse(reason: RebuildRefusalCode,
  withheld: readonly RebuildWithheldVerdict[]): RebuildPlanOutcome {
  return { ok: false, reason, final: FINAL_REFUSALS.has(reason), withheld };
}

/**
 * Plan the one block a batch of pending verdicts asks for, or refuse by name.
 * Pure: it reads the given shapes and returns; the caller owns the journal
 * lines, the ledger rows and every append.
 */
export function planRebuild(input: RebuildPlanInput): RebuildPlanOutcome {
  // Native compaction in flight cannot overlap the block: refuse before any
  // verdict is read, so no line claims a plan was possible.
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
  // The visible nodes in the surface's own order, when the caller read it:
  // each surface seq's node in its surface place. A surface seq no visible
  // node answers is not a node the planner may see.
  const visible: RebuildSurfaceNode[] = input.surfaceSeqs === undefined
    ? [...nodeBySeq.values()]
    : input.surfaceSeqs.flatMap((seq): RebuildSurfaceNode[] => {
      const node = nodeBySeq.get(seq);
      return node === undefined ? [] : [node];
    });
  const visibleBySeq = new Map(visible.map(node => [node.seq, node]));
  // A verdict names the seq the pass tabled, which for a copied node is its
  // origin (ISSUE-691): the live seq that resolves to it is where the bytes
  // stand now. An origin still live under its own seq resolves as itself.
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
    // A non-`forgetall` answer never joins the batch, whatever its node did;
    // one withheld line per such verdict on the scope kinds. The reason says
    // what happened: a keep of the whole unit is `keep-whole`, and only a
    // real partial keep-span is `partial-answer` (ISSUE-810). The unit stays
    // either way.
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
    // One line per forgotten unit: two verdicts can name one unit when the
    // pass judged it twice, and the later judgment wins — the unit joins the
    // removals once, under the later verdict's facts.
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

  // Both counts come from the one surface list: `nodeBySeq` takes the visible
  // nodes, `visible` walks the surface seqs and drops those no node answers.
  // Only a seq the surface names twice can make them disagree, so a repeat
  // refuses the plan (ISSUE-737, ISSUE-746).
  if (visible.length !== nodeBySeq.size) {
    return refuse('unsupported-node', withheld);
  }

  // No surviving verdict, no boundary, no block: the per-verdict lines above
  // are the whole record and nothing is refused. The listener names this
  // outcome on its own `rebuild-no-plan` row (ISSUE-1282).
  if (removals.length === 0) {
    return { ok: true, plan: null, withheld };
  }

  // The boundary is a position on the surface: in the surface's order a
  // later seq can stand earlier, so the position decides, not the seq.
  const boundaryIndex = Math.min(...removals.map(removal =>
    visible.findIndex(node => node.seq === removal.nodeSeq)));
  const boundarySeq = visible[boundaryIndex]?.seq ?? -1;

  // Node 0 is never in the range: only a `system/message` over exactly that
  // node may replace it, and a prune must name the span without it.
  if (boundaryIndex <= 0) {
    return refuse('boundary-is-node-0', withheld);
  }

  // Both edges of the cut must be pairing-balanced: the
  // fold counts advertised calls, minus one per result, over the visible
  // surface — the host's own rule, mirrored without its session object.
  const balancedBefore = visible.slice(0, boundaryIndex)
    .reduce((count, node) => count + pairingDelta(node), 0);
  if (balancedBefore !== 0) {
    return refuse('boundary-unbalanced', withheld);
  }

  const copies = planCopies(visible, boundaryIndex, removals, calls, input);
  if (copies === null) {
    return refuse('unsupported-node', withheld);
  }

  // The tail must answer every call the range advertises: a copied call left
  // without its copied result makes the next load refuse the log.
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
      // The span holds the boundary itself, so it is never empty and its last
      // seq is the range's end.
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

/**
 * The copies, in surface order: the boundary message first (its removed units
 * riding on it), then every visible node after it. Returns null when the range
 * holds a node no copy rule covers — the caller refuses `unsupported-node`.
 */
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
    // A node an `image/offload` event names is keyed by its seq; a copy's new
    // seq would carry the image again.
    if (input.imageOffloadSeqs.has(node.seq)) return null;

    if (node.type === 'assistant/message') {
      // "No content block, no copy": an assistant node without content sends
      // no wire message. A reasoning removal drops every reasoning block of
      // its message at once, so a node whose only block is that reasoning
      // keeps nothing either.
      if (node.contentBlocks === 0) continue;
      if (node.contentBlocks
        - (reasoningRemovalSeqs.has(node.seq) ? node.reasoningBlocks ?? 0 : 0) <= 0) continue;
      copies.push({ kind: 'assistant', seq: node.seq, toolCallIds: node.toolCallIds,
        removedUnitIds: removedBySeq.get(node.seq) ?? [] });
      continue;
    }

    if (node.type === 'tool/result') {
      // A programmatic call has no `tool/call` row to copy, and a result
      // without one at all is a not-started repair result; the host's reader
      // refuses both shapes, so the plan refuses them first.
      if (input.programmaticCallIds.has(node.callId)) return null;
      const call = calls.get(node.callId);
      if (call === undefined) return null;
      // The call row rides before its result, in the log's own pairing order: the
      // assistant message, its `tool/call`, its tool result.
      copies.push({ kind: 'tool-call', callId: node.callId, callSeq: call.seq, name: call.name });
      // A result is always a wire message, empty content included: the copy
      // is planned even when `contentBlocks` is 0.
      copies.push({ kind: 'tool-result', seq: node.seq, callId: node.callId, callSeq: call.seq });
      continue;
    }

    // A removed checkpoint card is dropped whole: its text is banked in the
    // ledger archive and named by its receipt line, never copied again.
    if (node.type === 'user/message' && checkpointRemovalSeqs.has(node.seq)) continue;
    const role = node.type === 'user/message' ? 'user'
      : node.type === 'system/message' ? 'system' : 'developer';
    // The empty-content rule covers assistant, system and developer nodes
    // only; a user copy is planned verbatim.
    if (role !== 'user' && node.contentBlocks === 0) continue;
    copies.push({ kind: 'message', role, seq: node.seq });
  }
  return copies;
}
