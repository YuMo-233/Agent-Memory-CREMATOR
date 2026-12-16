/**
 * The stored rebuild's commit: the one call that writes into a session — plan,
 * build, pre-check, the begin row, the tail check and the block's appends, or
 * a refusal by name (ISSUE-686). The hook that calls it and the ledger rows it
 * waits on live in their own modules — this one defines the two ledger
 * callbacks, fills the begin event's edits from the judged units, and defaults
 * them to doing nothing; the real hooks live in `src/rebuild-state.ts`.
 *
 * The order is ADR-0085 decision 1's, and each step's safety rule sits with it:
 *
 * - `next()` runs before anything else and its config comes back: the loop
 *   builds the request from the session after the waterfall returns, so an
 *   append made after `next()` still rides into that request. Every path
 *   returns the config; a listener that does not leaves the step dead.
 * - A refused plan, a disagreement between the log's visible nodes and the
 *   planned surface (`unsupported-node`), a failed build, a refused pre-check
 *   and a failed begin row all sit before the first append: nothing is
 *   written, the verdicts stay withheld, and the outcome names the reason.
 *   Only a planner refusal can be final (`FINAL_REFUSALS`, ADR-0085 decision
 *   8): its outcome also carries the verdicts still handed to the planner,
 *   for the withheld lines the listener writes before it spends the batch.
 *   Every other refusal keeps the batch for the next request.
 * - The begin row is the last wait (the ledger's `prepare` is awaited), so the
 *   tail check runs after it: the live surface must still be the seqs the plan
 *   was built from, in the same order, or the block is refused `tail-moved`
 *   with the dsh log untouched and the begin row open.
 * - Right before the first append the caller's `beforeAppend` reads the plan
 *   the block writes (ISSUE-854): every refusal is behind it. The appends
 *   then run in one fixed order with no `await` between them:
 *   the price row, the replacement, then the copies. A row
 *   that cites a row of the same block takes the seq that row landed at. A
 *   throw before the first append is caught and refused; a throw between the
 *   first and the last is rethrown, never swallowed — the host writes the
 *   step's error results and the repair reads the cut. The handler never
 *   returns with a half-written log.
 * - After the last append the dsh rows are whole: the flush, then the finish
 *   row. A throw there is caught — the step goes on, the begin row stays open,
 *   and the outcome carries `stage: finish` for the repair.
 */

import { sha256Sync, toBytes } from '@cremator/core';
import { buildRebuild, COPY_ROW_OFFSET } from './rebuild-events.js';
import type {
  RebuildBlock, RebuildOrigin, RebuildRemovedUnit, RebuildRow, RebuildRowType,
} from './rebuild-events.js';
import { planRebuild } from './rebuild-plan.js';
import type {
  PlannedCopy, PlannedRemoval, RebuildNode, RebuildPendingVerdict, RebuildPlan,
  RebuildVerdictAction, RebuildVerdictKind, RebuildWithheldVerdict,
} from './rebuild-plan.js';
import { isFinalPrecheckRefusal, precheckRebuild } from './rebuild-precheck.js';
import type {
  HostRebuildReaders, RebuildHeaderEvent, RebuildStoredEvent, RebuildStoredLog,
} from './rebuild-precheck.js';
import type { RebuildBeginRecord, RebuildUnitRecord } from './mount-state.js';

/** The append intent the host's `session.append` takes: the block's two surface operations. */
export interface RebuildAppendIntent {
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
  readonly sourceEventSeqs?: readonly number[];
}

/**
 * The host's session, narrowed to the two reads and the one write the block
 * makes. The hook adapts it from `agent.session`; the
 * tests fake it.
 */
export interface RebuildHostSession {
  /** The live surface seqs, in model order, read at each call. */
  readonly surfaceNodes: () => readonly number[];
  /** One append; the landed event's seq is the log length it landed at. */
  readonly append: (type: RebuildRowType, data: unknown,
    intent?: RebuildAppendIntent) => { readonly seq: number };
}

/** One row that landed, with the seq it landed at. */
export interface RebuildLandedRow {
  /** The row's index in the block's `rows`. */
  readonly index: number;
  readonly kind: RebuildRow['kind'];
  readonly type: RebuildRowType;
  readonly seq: number;
}

/**
 * One removed unit's edits for the begin row: which call, which
 * blocks. The commit fills them from the judged units; the begin row merges
 * them with the plan's removal and the block's archive rows.
 */
export interface RebuildLedgerEdit {
  readonly unitId: string;
  /** The call whose arguments the edit removes; null for a reasoning edit. */
  readonly callId: string | null;
  /** The message content indices a reasoning edit drops, whole. */
  readonly blockOrdinals: readonly number[];
}

/** What the begin callback receives: everything the begin row records. */
export interface RebuildLedgerBegin {
  readonly sessionId: string;
  readonly plan: RebuildPlan;
  readonly block: RebuildBlock;
  /** The removed units' edits, in the plan's removal order. */
  readonly edits: readonly RebuildLedgerEdit[];
  /** The removed units' judged facts, in the plan's removal order: what the repair rebuilds from. */
  readonly units: readonly RebuildRemovedUnit[];
  /** The log's length at entry: the seq the block's first row lands at. */
  readonly entryLength: number;
}

/** What the finish callback receives: the landed seqs, each with its row index. */
export interface RebuildLedgerFinish {
  readonly landed: readonly RebuildLandedRow[];
}

/**
 * The two ledger callbacks the commit waits on: the begin row before the tail
 * check, the finish row after the flush. The real ones live in
 * `src/rebuild-state.ts`; the default does nothing.
 */
export interface RebuildLedgerHooks {
  readonly begin: (event: RebuildLedgerBegin) => Promise<void>;
  readonly finish: (event: RebuildLedgerFinish) => Promise<void>;
}

/** The ledger hooks' default: begin and finish do nothing. */
export const NO_LEDGER: RebuildLedgerHooks = {
  begin: () => Promise.resolve(),
  finish: () => Promise.resolve(),
};

/** The commit's whole input: the plan's reads, the block's facts, the host facade, the hooks. */
export interface RebuildCommitInput {
  /** Every node the planner may see, in seq order. */
  readonly nodes: readonly RebuildNode[];
  /** Call ids dispatched programmatically: no copy rule covers them. */
  readonly programmaticCallIds: ReadonlySet<string>;
  /** Surface seqs an `image/offload` event names. */
  readonly imageOffloadSeqs: ReadonlySet<number>;
  /** A native compaction is in flight; the plan refuses whole. */
  readonly nativeCompactionOpen: boolean;
  /**
   * The landed seq of a copy mapped to its origin's seq (ISSUE-691). A verdict
   * the pass tabled names the origin, so the commit's own planning resolves it
   * to the live copy. Absent, every verdict names a live seq.
   */
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  /** The batch: every pending verdict this firing hands over. */
  readonly verdicts: readonly RebuildPendingVerdict[];
  /** The session the manifests name. */
  readonly sessionId: string;
  /** The log's length at entry: the seq the block's first row lands at. */
  readonly entryLength: number;
  /** The turn and step open at the commit: the listener's own payload. */
  readonly turn: number;
  readonly step: number;
  /**
   * The meter's price over the shadowed nodes it is given. The commit asks
   * once, over its own plan's span (ISSUE-844).
   */
  readonly shadowedTokenCount: (shadowedSeqs: readonly number[]) => number;
  /** The origin events the copies read, by log seq. */
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  /** The removed units' judged facts, by unit id. */
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
  /** The new message ids; the host's own mint is `randomUUID`. */
  readonly newMessageId: () => string;
  /**
   * The host's surface, in model order, node 0 first: the plan is ordered by
   * it, the tail check compares the live list against it, and the pre-check
   * rehearses behind the seqs that stand before the boundary.
   */
  readonly surfaceSeqs: readonly number[];
  /** The `request/header` events the rows' `headerSeq` fields cite, by log seq. */
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  /** The host's readers; when they are not given, every plan is refused. */
  readonly readers?: HostRebuildReaders;
  /**
   * The stored log itself, when the caller can read it: the pre-check
   * rehearses the block on it, the way the reload reads it (ISSUE-747).
   * Absent, the pre-check rehearses on its synthetic log.
   */
  readonly stored?: RebuildStoredLog;
  /** The host facade the block writes through. */
  readonly session: RebuildHostSession;
  /** The flush after the last append (`ctx.sessions.flush(session)`). */
  readonly flush: () => Promise<void>;
  /**
   * Called once with the plan the block is about to write, after the tail
   * check and before the first append (ISSUE-854): every refusal sits before
   * it, so a block that does not land predicts nothing. The copies and their
   * seqs are read from this plan, which is the plan the rows were built from.
   */
  readonly beforeAppend?: (plan: RebuildPlan) => void;
  /** The ledger rows; absent means the default that does nothing. */
  readonly ledger?: RebuildLedgerHooks;
  /** The waterfall payload's signal; aborted appends nothing. */
  readonly signal?: AbortSignal;
}

/**
 * The commit's outcome, named for the journal line the hook writes (ISSUE-687;
 * ADR-0085 decision 9): `applied` after the finish row, `no-plan` when no verdict survived
 * (the listener names it on `rebuild-no-plan`, ISSUE-1282),
 * `aborted`, or `refused` with the reason — `stage: begin` when a good begin
 * row is open on disk (`tail-moved`, a throw on the first append) and
 * `stage: finish` when the throw came after the last append; either way the
 * begin row stays open for the repair.
 *
 * An `applied` outcome carries the plan the commit planned with (ISSUE-825):
 * the landed rows are copies of that plan's nodes.
 *
 * A `refused` outcome carries `final` (ADR-0085 decision 8; ISSUE-843): true
 * when the planner refused for a reason no later append can clear. A final
 * refusal also carries `withheld`, one entry per verdict the planner was
 * handed and did not already withhold by name — the listener writes one
 * `rebuild-withheld` line per entry under the refusal's code, then spends the
 * batch. The list is empty on every other refusal.
 */
export type RebuildCommitOutcome =
  | { readonly kind: 'applied'; readonly block: RebuildBlock; readonly landed: readonly RebuildLandedRow[];
    readonly plan: RebuildPlan }
  | { readonly kind: 'no-plan' }
  | { readonly kind: 'aborted' }
  | {
    readonly kind: 'refused';
    readonly reason: string;
    readonly stage?: 'begin' | 'finish';
    readonly final: boolean;
    readonly withheld: readonly RebuildFinalWithheld[];
  };

/** One verdict a final refusal withholds for good: the `rebuild-withheld` line's own fields. */
export interface RebuildFinalWithheld {
  readonly unitId: string;
  readonly unitKind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
}

/** The commit's result: the config `next()` returned, the batch's withheld verdicts, the outcome. */
export interface RebuildCommitResult {
  readonly config: unknown;
  readonly withheld: readonly RebuildWithheldVerdict[];
  readonly outcome: RebuildCommitOutcome;
}

/**
 * Run the one block a batch asks for, or refuse by name. `next` is the
 * waterfall's own next: it is called first and its config is returned on every
 * path. Resolves on every path but one — a throw between the first and the
 * last append, which is rethrown for the host's step-failure recovery.
 */
export async function commitRebuild(input: RebuildCommitInput,
  next: () => unknown): Promise<RebuildCommitResult> {
  // next() before any append: the config comes back from the rest
  // of the chain and rides out on every path below.
  const config = await next();

  if (input.signal?.aborted === true) {
    return { config, withheld: [], outcome: { kind: 'aborted' } };
  }

  // Every verdict the caller hands over is planned, whatever the provider and
  // whatever the transport (ISSUE-1246): a verdict on reasoning is an ordinary
  // verdict. What the planner withholds, and nothing before it, is the batch's
  // withheld list.
  const withheld: RebuildWithheldVerdict[] = [];

  const planned = planRebuild({
    nodes: input.nodes,
    programmaticCallIds: input.programmaticCallIds,
    imageOffloadSeqs: input.imageOffloadSeqs,
    nativeCompactionOpen: input.nativeCompactionOpen,
    ...(input.copyOriginBySeq === undefined ? {} : { copyOriginBySeq: input.copyOriginBySeq }),
    // The surface's own order (ISSUE-747): the span and the copies follow it.
    surfaceSeqs: input.surfaceSeqs,
    verdicts: input.verdicts,
  });
  withheld.push(...planned.withheld);
  if (!planned.ok) {
    return { config, withheld, outcome: { kind: 'refused', reason: planned.reason,
      final: planned.final,
      withheld: planned.final ? withheldForGood(input.verdicts, planned.withheld) : [] } };
  }
  // No surviving verdict, no block: nothing written, nothing refused — the
  // withheld lines and the listener's `rebuild-no-plan` row are the record
  // (ISSUE-1282).
  if (planned.plan === null) {
    return { config, withheld, outcome: { kind: 'no-plan' } };
  }

  const prepared = prepare(input, planned.plan);
  if (!prepared.ok) {
    return { config, withheld, outcome: { kind: 'refused', reason: prepared.reason,
      final: false, withheld: [] } };
  }

  // The begin row, the last wait before the first append.
  // The edits come from the judged units; buildRebuild already verified every
  // removal's unit is present, so a miss here is a caller bug like any other
  // and rides out as the refusal's reason.
  try {
    await (input.ledger ?? NO_LEDGER).begin({
      sessionId: input.sessionId, plan: planned.plan, block: prepared.block,
      edits: planned.plan.removals.map(removal => editOf(input.removedUnits, removal)),
      units: planned.plan.removals.map(removal => unitOf(input.removedUnits, removal)),
      entryLength: input.entryLength,
    });
  } catch (error) {
    return { config, withheld, outcome: { kind: 'refused', reason: messageOf(error),
      final: false, withheld: [] } };
  }

  // The tail check, after that wait: another writer in it would make the
  // planned seqs wrong. The dsh log is still untouched; the begin
  // row is open on disk, and the outcome names it.
  if (!sameSeqs(input.session.surfaceNodes(), input.surfaceSeqs)) {
    return {
      config, withheld,
      outcome: { kind: 'refused', reason: 'tail-moved', stage: 'begin',
        final: false, withheld: [] },
    };
  }

  // The caller reads the plan the block is about to write (ISSUE-854): every
  // refusal is above, so nothing is predicted for a block that does not land.
  input.beforeAppend?.(planned.plan);

  // The block, in one fixed order, no `await` between the appends: each
  // row's landed seq fills the next row's `ownSources` in —
  // the price row under the replacement, the `tool/call` copy under its result.
  const landed: RebuildLandedRow[] = [];
  const seqs: number[] = [];
  try {
    for (const [index, row] of prepared.block.rows.entries()) {
      const seq = appendRow(input.session, row, seqs);
      seqs.push(seq);
      landed.push({ index, kind: row.kind, type: row.type, seq });
    }
  } catch (error) {
    // Before the first append this is still a refusal; between the first and
    // the last the throw is rethrown, never swallowed. The
    // begin row is open on disk either way, and the refusal names it.
    if (landed.length === 0) {
      return {
        config, withheld,
        outcome: { kind: 'refused', reason: messageOf(error), stage: 'begin',
          final: false, withheld: [] },
      };
    }
    throw error;
  }

  // After the last append the dsh rows are whole: the flush, then the finish
  // row. A throw here is caught — the step goes on, the begin row stays open,
  // and the repair finishes the block.
  try {
    await input.flush();
    await (input.ledger ?? NO_LEDGER).finish({ landed });
  } catch (error) {
    return {
      config, withheld,
      outcome: { kind: 'refused', reason: messageOf(error), stage: 'finish',
        final: false, withheld: [] },
    };
  }

  return { config, withheld,
    outcome: { kind: 'applied', block: prepared.block, landed, plan: planned.plan } };
}

/**
 * The steps before the first append that can throw: the block's build and its
 * pre-check. A refusal or a throw out of here writes nothing, so both come
 * back as one named reason.
 */
function prepare(input: RebuildCommitInput, plan: RebuildPlan):
  { readonly ok: true; readonly block: RebuildBlock }
  | { readonly ok: false; readonly reason: string } {
  try {
    const block = buildRebuild({
      plan,
      sessionId: input.sessionId,
      turn: input.turn,
      step: input.step,
      shadowedTokenCount: input.shadowedTokenCount(plan.shadowedSeqs),
      origins: input.origins,
      removedUnits: input.removedUnits,
      newMessageId: input.newMessageId,
    });
    // The surface before the span, node 0 first: the planned surface up to the
    // boundary. A boundary off the planned surface is a caller bug and throws.
    const boundaryIndex = input.surfaceSeqs.indexOf(plan.boundarySeq);
    if (boundaryIndex <= 0) {
      throw new Error('cremator: the boundary is not on the planned surface');
    }
    const check = precheckRebuild({
      rows: block.rows, turn: input.turn, step: input.step,
      leadingSurfaceSeqs: input.surfaceSeqs.slice(0, boundaryIndex),
      ...(input.headerEvents === undefined ? {} : { headerEvents: input.headerEvents }),
      ...(input.readers === undefined ? {} : { readers: input.readers }),
      ...(input.stored === undefined ? {} : { stored: input.stored }),
    });
    if (!check.ok) return { ok: false, reason: check.code };
    return { ok: true, block };
  } catch (error) {
    return { ok: false, reason: messageOf(error) };
  }
}

/**
 * One row's append: the row's intent carries its surface operation and its
 * sources — the named seqs plus the landed seqs its `ownSources` cite. A row
 * that cites a row that has not landed is a caller bug and throws.
 */
function appendRow(session: RebuildHostSession, row: RebuildRow,
  seqs: readonly number[]): number {
  const own = row.ownSources.map(rowId => {
    const seq = seqs[rowId];
    if (seq === undefined) {
      throw new Error(`cremator: row ${String(rowId)} has not landed`);
    }
    return seq;
  });
  const sourceEventSeqs = row.sourceEventSeqs.length + own.length === 0
    ? undefined
    : [...row.sourceEventSeqs, ...own];
  const intent: RebuildAppendIntent = {
    ...(row.surfaceOp === null ? {} : { surfaceOp: row.surfaceOp }),
    ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
  };
  return session.append(row.type, row.data,
    Object.keys(intent).length === 0 ? undefined : intent).seq;
}

/** The tail check's comparison: same seqs, same order. */
function sameSeqs(live: readonly number[], planned: readonly number[]): boolean {
  return live.length === planned.length && live.every((seq, index) => seq === planned[index]);
}

/**
 * The verdicts a final refusal withholds for good (ADR-0085 decision 8): each
 * verdict the planner was handed that it did not withhold by name.
 */
function withheldForGood(routed: readonly RebuildPendingVerdict[],
  planned: readonly RebuildWithheldVerdict[]): readonly RebuildFinalWithheld[] {
  return routed
    .filter(verdict => !planned.some(entry => entry.unitId === verdict.unitId))
    .map(verdict => ({ unitId: verdict.unitId, unitKind: verdict.kind, action: verdict.action }));
}

/** One removed unit's edits for the begin row: the call it removes or the blocks it drops. */
function editOf(units: ReadonlyMap<string, RebuildRemovedUnit>,
  removal: PlannedRemoval): RebuildLedgerEdit {
  const unit = unitOf(units, removal);
  if (unit.kind === 'tool-call-arguments') {
    return { unitId: removal.unitId, callId: unit.callId, blockOrdinals: [] };
  }
  if (unit.kind === 'assistant-reasoning') {
    return { unitId: removal.unitId, callId: null, blockOrdinals: [...unit.blockOrdinals] };
  }
  // A checkpoint card is dropped whole as its own message copy: no call and
  // no content block is edited.
  return { unitId: removal.unitId, callId: null, blockOrdinals: [] };
}

/** One removed unit's judged facts; a unit the caller did not hand over is a caller bug and throws. */
function unitOf(units: ReadonlyMap<string, RebuildRemovedUnit>,
  removal: PlannedRemoval): RebuildRemovedUnit {
  const unit = units.get(removal.unitId);
  if (unit === undefined) {
    throw new Error(`cremator: no decided facts for removed unit ${removal.unitId}`);
  }
  return unit;
}

/** The message an Error carries, or its string form. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The removed units the repair rebuilds the block from: each removal's
 * record in the begin row, the facts the committing process judged on. A
 * row written before the records were kept falls back to the caller's
 * units for that removal.
 */
function removedUnitsOf(input: RebuildRepairInput): ReadonlyMap<string, RebuildRemovedUnit> {
  const units = new Map<string, RebuildRemovedUnit>();
  for (const removal of input.begin.removals) {
    if (removal.unit === undefined) {
      const unit = input.removedUnits?.get(removal.unitId);
      if (unit !== undefined) units.set(removal.unitId, unit);
      continue;
    }
    units.set(removal.unitId, unitOfRecord(removal.unit));
  }
  return units;
}

/** One stored unit record as the builder reads it: the bytes decoded, the slot facts as stored. */
function unitOfRecord(record: RebuildUnitRecord): RebuildRemovedUnit {
  const bytes = new Uint8Array(Buffer.from(record.bytesBase64, 'base64'));
  if (record.kind === 'tool-call-arguments') {
    return {
      kind: 'tool-call-arguments', unitId: record.unitId, nodeId: record.nodeId, bytes,
      callId: record.callId ?? '', callOrdinal: record.callOrdinal ?? 0,
      toolName: record.toolName ?? null,
    };
  }
  if (record.kind === 'assistant-reasoning') {
    return {
      kind: 'assistant-reasoning', unitId: record.unitId, nodeId: record.nodeId, bytes,
      blockOrdinals: record.blockOrdinals ?? [], turnOrdinal: record.turnOrdinal ?? 0,
      stepOrdinal: record.stepOrdinal ?? 0,
    };
  }
  return {
    kind: 'checkpoint-card', unitId: record.unitId, nodeId: record.nodeId, bytes,
    sourceKind: record.sourceKind ?? '', seq: record.seq ?? 0,
  };
}

/**
 * The clean-cut repair (ISSUE-689): a crash or a throw cut
 * the block mid-write, nothing else landed after it, and the begin row stands
 * open. At the session's next `agent/request`, inside the first open step, the
 * repair takes stock of the log from the begin row's last shadowed seq, finishes
 * the block from the begin row's planned rows, and closes the row:
 *
 * - Rows of ours are matched from the log by the begin row's digests — the
 *   landed rows' data is verbatim in the log, so the digest says which planned
 *   rows landed. The host's resume closers for the crashed turn (one false
 *   `tool/result` per re-advertised call without its result copy, then
 *   `step/end`, then `turn/end`) are expected and are not foreign rows.
 * - A false "interrupted" result for a copied call is not answered with a
 *   second result: its content is replaced with the real one, one row, the
 *   error flag staying (the host allows only content to change on a
 *   `tool/result` replacement).
 * - The planned rows that never landed are appended in order, under the open
 *   step; then the flush, the finish row and the ledger's `applied` row.
 * - Nothing of ours landed: the row is closed and the ledger writes
 *   `abandoned`; the verdicts stay withheld and the next request plans a new
 *   block.
 * - A foreign row after the cut (ISSUE-690) — a later turn's
 *   surface row, a `compaction/start`, a compaction checkpoint — ends the
 *   block: the outcome is `rebuild-abandoned`, no copy is appended behind the
 *   foreign row, and a false "interrupted" result still on the surface gets
 *   its real content while one shadowed by a compaction is left alone. The
 *   ledger writes `applied` once the replacement landed (the removal is
 *   stored) and `abandoned` when nothing of ours or only the price row did —
 *   the verdicts are released exactly when the row reads `applied`.
 *
 * The judged units are read from the begin row, the facts the committing
 * process judged on: a repair runs in any process, and the hand-off the
 * commit read from is gone with the one that died. The receipt a cut before
 * the replacement needs is rebuilt from the same judged facts.
 */
export interface RebuildRepairSession extends RebuildHostSession {
  /** One stored log event by seq, the envelope included; the stock-taking's and the pre-check's read. */
  readonly eventAt: (seq: number) => RebuildStoredEvent | undefined;
  /** The log's length; its seqs run 0 through one below it. */
  readonly logLength: number;
}

/** The repair's ledger side: the finish row and the `applied` row, or the `abandoned` row. */
export interface RebuildRepairLedger {
  readonly complete: (landed: readonly RebuildLandedRow[]) => Promise<void>;
  readonly abandon: (reason: string) => Promise<void>;
}

/** The repair ledger's default: complete and abandon do nothing. */
export const NO_REPAIR_LEDGER: RebuildRepairLedger = {
  complete: () => Promise.resolve(),
  abandon: () => Promise.resolve(),
};

/** The repair's whole input: the open begin row, the log's read, the host facade. */
export interface RebuildRepairInput {
  readonly sessionId: string;
  /** The open begin row, read from `mount-state.json` by the caller. */
  readonly begin: RebuildBeginRecord;
  /** Every node the planner may see, in seq order (the log's current read). */
  readonly nodes: readonly RebuildNode[];
  /** The origin events the copies read, by log seq. */
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  /**
   * The removed units' judged facts, by unit id. The repair reads the units
   * the commit judged on from the begin row; these stand in for a row
   * written before the begin row kept them.
   */
  readonly removedUnits?: ReadonlyMap<string, RebuildRemovedUnit>;
  /** The new message ids; a fresh counter mints the ids the block planned. */
  readonly newMessageId: () => string;
  /** The step open at the repair: the appended rows ride under it. */
  readonly turn: number;
  readonly step: number;
  /** The host facade the repair reads and writes through. */
  readonly session: RebuildRepairSession;
  /**
   * The host meter over exactly these surface seqs, as a price row claims them
   * (ISSUE-1425). A content fix appends a `compaction/prune` row immediately
   * before its replacement; absent, null, or a non-finite/negative number
   * refuses the fix by name (`price-unavailable`) rather than claim free
   * content and leave the context bar unchanged.
   */
  readonly shadowedTokenCount?: (seqs: readonly number[]) => number | null;
  /** The flush after the last append. */
  readonly flush: () => Promise<void>;
  /** The `request/header` events the rows' `headerSeq` fields cite, by log seq. */
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  /** The host's readers for the pre-check; absent, the repair skips by name. */
  readonly readers?: HostRebuildReaders;
  /**
   * The stored log the repair lands on: the host's session read by seq, from
   * the log's first row through the rows the repair appends. Given, the
   * pre-check rehearses on it as the commit's does (ISSUE-747); absent, on the
   * fabricated skeleton.
   */
  readonly stored?: RebuildStoredLog;
  /**
   * Called once for each copy row right before its append, with the seq the
   * row is about to land at and its origin's seq (ISSUE-861). The append
   * publishes `session/event` at once, so the caller's copy-origin entry must
   * already exist when the event fires: registered only after the repair
   * returned, a copied `/cremate` read as a new ask.
   */
  readonly beforeCopyAppend?: (seq: number, originSeq: number) => void;
  /** The ledger rows; absent means the default that does nothing. */
  readonly ledger?: RebuildRepairLedger;
  /** The waterfall payload's signal; aborted skips by name and writes nothing. */
  readonly signal?: AbortSignal;
}

/**
 * The repair's outcome, named for the journal line the hook writes.
 *
 * `contentFixed` is each false result the repair replaced, as the planned
 * result-copy row it stands for: the row's index and the seq the fix landed at
 * (ISSUE-826). The fix carries the origin's content in the host's own row, so
 * the pass reads it as a copy of that origin; without the entry it stamps the
 * row with the failed step's ordinals, ahead of the copies that keep theirs.
 */
export type RebuildRepairOutcome =
  | { readonly kind: 'repaired'; readonly landed: readonly RebuildLandedRow[];
      readonly contentFixedSeqs: readonly number[];
      readonly contentFixed: readonly RebuildLandedRow[] }
  | {
    readonly kind: 'abandoned';
    readonly reason: string;
    /** The rows of ours the cut left in the log; two or more mean the replacement landed. */
    readonly landed: readonly RebuildLandedRow[];
    /** The foreign row that ended the block; absent for a clean cut. */
    readonly foreign?: { readonly seq: number; readonly type: string };
    /** The origins the repair took off the surface and left off. */
    readonly offSurfaceSeqs: readonly number[];
    readonly contentFixedSeqs: readonly number[];
    readonly contentFixed: readonly RebuildLandedRow[];
    /** The error that stopped the false-result content fixes; journaled when present. */
    readonly hostClosedError?: string;
  }
  | { readonly kind: 'skipped'; readonly reason: string };

/** The repair's result: the config `next()` returned, and the outcome. */
export interface RebuildRepairResult {
  readonly config: unknown;
  readonly outcome: RebuildRepairOutcome;
}

/** The journal sink the repair's lines are written through. */
export type RebuildRepairJournal =
  (kind: 'rebuild-repaired' | 'rebuild-abandoned' | 'rebuild-skipped',
    fields: Record<string, unknown>) => void;

/**
 * The repair's journal lines: one `rebuild-repaired` line, with the
 * landed count — `landed: 0` when nothing of ours landed and the ledger wrote
 * `abandoned` — one `rebuild-abandoned` line when foreign rows ended the block,
 * naming the reason, the rows of ours that landed and the origin seqs that
 * stay off the surface, or `rebuild-skipped` with the reason when the repair
 * wrote nothing by rule. A repaired line carries the applied line's range and
 * ids (ISSUE-872): `lastSeqBeforeBlock` is the last seq before the block and
 * `lastSeq` its last landed row (both the fork seq when nothing landed), with
 * the removed units' `removed` count and `recallIds`.
 */
export function journalRepairOutcome(sessionId: string, turn: number, step: number,
  begin: RebuildBeginRecord, outcome: RebuildRepairOutcome, journal: RebuildRepairJournal): void {
  const forkSeq = (begin.entryLength ?? begin.lastSeq + 1) - 1;
  const blockLastSeq = (landed: readonly RebuildLandedRow[]) => landed.at(-1)?.seq ?? forkSeq;
  const removed = begin.removals.length;
  const recallIds = begin.removals.map((removal) => removal.recallId);
  if (outcome.kind === 'repaired') {
    journal('rebuild-repaired', { sessionId, turn, step, landed: outcome.landed.length,
      boundarySeq: begin.boundarySeq, lastSeqBeforeBlock: forkSeq,
      lastSeq: blockLastSeq(outcome.landed), removed, recallIds });
    return;
  }
  if (outcome.kind === 'abandoned') {
    if (outcome.foreign === undefined) {
      journal('rebuild-repaired', { sessionId, turn, step, landed: 0,
        boundarySeq: begin.boundarySeq, lastSeqBeforeBlock: forkSeq,
        lastSeq: forkSeq, removed, recallIds });
      return;
    }
    journal('rebuild-abandoned', { sessionId, turn, step, reason: outcome.reason,
      boundarySeq: begin.boundarySeq, lastSeq: forkSeq,
      landed: outcome.landed.length,
      offSurfaceSeqs: [...outcome.offSurfaceSeqs],
      contentFixedSeqs: [...outcome.contentFixedSeqs],
      ...(outcome.hostClosedError === undefined
        ? {} : { hostClosedError: outcome.hostClosedError }) });
    return;
  }
  journal('rebuild-skipped', { sessionId, turn, step, reason: outcome.reason });
}

/** One host closer the crashed turn left: a false result, a step end, a turn end. */
interface RebuildCloser {
  readonly seq: number;
  readonly event: { readonly type: string; readonly data?: unknown };
}

/**
 * One planned result copy the host answered: the row that answers it now and
 * whether that answer already carries the origin's content. A repair that
 * lands its content fix and dies before the rest leaves that fix in the log;
 * the next repair must read it as the answer, not replace it again (ISSUE-1064).
 */
interface HostClosedRow {
  /** The closer's seq, still on the surface. */
  readonly seq: number;
  /** True when the closer's content is already the origin's: an earlier fix landed. */
  readonly alreadyFixed: boolean;
}

/**
 * Run the clean-cut repair, or skip by name. `next` is called first and its
 * config is returned on every path, as the commit's does.
 */
export async function repairRebuild(input: RebuildRepairInput,
  next: () => unknown): Promise<RebuildRepairResult> {
  const config = await next();

  if (input.signal?.aborted === true) {
    return { config, outcome: { kind: 'skipped', reason: 'aborted' } };
  }

  const stock = takeStock(input);
  if (!stock.ok) {
    return { config, outcome: { kind: 'skipped', reason: stock.reason } };
  }

  // The foreign-row abandonment (ISSUE-690): the session ran
  // on after the cut, or the host compacted. No copy is appended behind the
  // foreign row; the false results for copied calls that are still on the
  // surface get their real content, one row each; the ledger writes `applied`
  // once the replacement landed (the removal is stored), `abandoned` when
  // nothing of ours or only the price row did. The verdicts are released
  // exactly when the row reads `applied`.
  if (stock.foreign !== null) {
    let closedByHost: ReadonlyMap<number, HostClosedRow> = new Map();
    let hostClosedError: string | undefined;
    try {
      closedByHost = hostClosedRows(input, planOf(input.begin, input.nodes), stock,
        input.begin.rows.length);
    } catch (error) {
      // A planned row the log cannot resolve names no false result to fix; the
      // abandonment itself never waits on the content fixes. The reason rides
      // the journal line so the false text does not stay unexplained.
      hostClosedError = messageOf(error);
    }
    const contentFixedSeqs: number[] = [];
    const contentFixed: RebuildLandedRow[] = [];
    const fixedRows = new Set<number>();
    try {
      for (const [rowIndex, closed] of closedByHost) {
        const originSeq = input.begin.rows[rowIndex]?.originSeq ?? null;
        const fixed = closed.alreadyFixed
          ? closed.seq
          : originSeq === null ? undefined
            : replaceInterruptedContent(input, originSeq, closed.seq);
        if (fixed === undefined) continue;
        if (!closed.alreadyFixed) contentFixedSeqs.push(fixed);
        contentFixed.push(contentFixedRow(rowIndex, fixed));
        fixedRows.add(rowIndex);
      }
    } catch (error) {
      // A refused fix is the host's answer, not a reason to abandon twice: the
      // false text stays and the line names why (ISSUE-1064).
      hostClosedError ??= messageOf(error);
    }
    const offSurfaceSeqs = offSurfaceSeqsOf(input.begin, stock, fixedRows);
    const reason = `foreign ${stock.foreign.type} at seq ${String(stock.foreign.seq)}`;
    try {
      if (stock.landed.length >= 2) {
        await input.flush();
        await (input.ledger ?? NO_REPAIR_LEDGER).complete([...stock.landed, ...contentFixed]);
      } else {
        await (input.ledger ?? NO_REPAIR_LEDGER).abandon(reason);
      }
    } catch (error) {
      return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
    }
    return { config, outcome: { kind: 'abandoned', reason, foreign: stock.foreign,
      landed: stock.landed, offSurfaceSeqs, contentFixedSeqs, contentFixed,
      ...(hostClosedError === undefined ? {} : { hostClosedError }) } };
  }

  // Nothing of ours landed: close the row and abandon the intent. The verdicts
  // stay withheld; the next request plans a new block.
  if (stock.landed.length === 0) {
    try {
      await (input.ledger ?? NO_REPAIR_LEDGER).abandon('nothing landed');
    } catch (error) {
      return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
    }
    return { config, outcome: { kind: 'abandoned', reason: 'nothing landed',
      landed: [], offSurfaceSeqs: [], contentFixedSeqs: [], contentFixed: [] } };
  }

  // The block is rebuilt whole and only the rows past the landed prefix are
  // appended: the landed rows' data is in the log verbatim, and a rebuilt row
  // re-mints the ids the block planned, in the same order it planned them.
  let block: RebuildBlock;
  let closedByHost: ReadonlyMap<number, HostClosedRow>;
  try {
    const plan = planOf(input.begin, input.nodes);
    block = buildRebuild({
      plan, sessionId: input.sessionId, turn: input.turn, step: input.step,
      shadowedTokenCount: 0, origins: input.origins, removedUnits: removedUnitsOf(input),
      newMessageId: input.newMessageId,
    });
    closedByHost = hostClosedRows(input, plan, stock, block.rows.length);
  } catch (error) {
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }

  // The rows the repair appends go through the host's readers before the
  // first append, as the commit's did. The block is rehearsed whole: a row's
  // own sources name block rows by index, and every row the repair appends
  // is one of them, behind the prefix that already landed. Given the stored
  // log, the rehearsal runs on it as the commit's does (ISSUE-747): the rows
  // that landed keep their stored seqs, the rows the host closed never land,
  // and the rest land after the log.
  const landedSeqs: number[] = [];
  for (const row of stock.landed) landedSeqs[row.index] = row.seq;
  const skipped = skippedRowsOf(input.begin, closedByHost, stock.landed.length);
  const check = precheckRebuild({
    rows: block.rows, turn: input.turn, step: input.step,
    leadingSurfaceSeqs: input.session.surfaceNodes()
      .filter(seq => seq < input.begin.boundarySeq),
    ...(input.headerEvents === undefined ? {} : { headerEvents: input.headerEvents }),
    ...(input.readers === undefined ? {} : { readers: input.readers }),
    ...(input.stored === undefined
      ? {} : { stored: input.stored, landedSeqs, skippedRows: [...skipped] }),
  });
  if (!check.ok) {
    // ISSUE-1065: a pre-check refusal in the final class cannot clear inside
    // one process (ISSUE-858), and a begin row whose replacement never landed
    // has nothing durable to roll forward. The repair closes that row here —
    // the ledger's `abandoned` row and the finish row, the close a clean cut
    // with nothing landed takes — and names the refusal; the next request
    // plans a new block, whose own final refusal spends the batch. A block
    // whose replacement landed is half-written: closing it would lose the kept
    // nodes the replacement shadows, so it stays open for a human gate.
    if (isFinalPrecheckRefusal(check.code) && stock.landed.length < 2) {
      try {
        await (input.ledger ?? NO_REPAIR_LEDGER).abandon(check.code);
      } catch (error) {
        return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
      }
    }
    return { config, outcome: { kind: 'skipped', reason: check.code } };
  }

  // The false "interrupted" results first, one row each: the real content over
  // the host's result, everything else the host wrote left as it is. A row an
  // earlier repair already fixed keeps its fix's seq — it rides the finish row
  // below so the durable origin map keeps it, but is not appended again
  // (ISSUE-1064).
  const contentFixedSeqs: number[] = [];
  const contentFixed: RebuildLandedRow[] = [];
  try {
    for (const [rowIndex, closed] of closedByHost) {
      const originSeq = input.begin.rows[rowIndex]?.originSeq ?? null;
      const fixed = closed.alreadyFixed
        ? closed.seq
        : originSeq === null ? undefined
          : replaceInterruptedContent(input, originSeq, closed.seq);
      if (fixed === undefined) {
        return { config, outcome: { kind: 'skipped', reason: 'the false result is not on the log' } };
      }
      if (!closed.alreadyFixed) contentFixedSeqs.push(fixed);
      contentFixed.push(contentFixedRow(rowIndex, fixed));
    }
  } catch (error) {
    // A host refusal of a content fix is a retryable skip, like the append
    // loop below: the row stays open and the next request takes stock again.
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }

  const seqs: number[] = [];
  for (const row of stock.landed) seqs[row.index] = row.seq;
  const appended: RebuildLandedRow[] = [];
  // The seq the next append lands at (ISSUE-861): the rows the repair appends
  // run in one fixed order from the log's length, and the content fixes are
  // the first of them. The hook needs it BEFORE the append, because the
  // append's `session/event` fires inside the call.
  const lastFixed = contentFixed[contentFixed.length - 1];
  let nextSeq = lastFixed === undefined ? input.session.logLength : lastFixed.seq + 1;
  try {
    for (let index = stock.landed.length; index < block.rows.length; index += 1) {
      if (skipped.has(index)) continue;
      const row = block.rows[index];
      if (row === undefined) {
        throw new Error(`cremator: the begin row's plan holds no row ${String(index)}`);
      }
      const originSeq = input.begin.rows[index]?.originSeq;
      if (input.beforeCopyAppend !== undefined && index >= COPY_ROW_OFFSET
        && originSeq !== undefined && originSeq !== null) {
        input.beforeCopyAppend(nextSeq, originSeq);
      }
      const seq = appendRow(input.session, row, seqs);
      nextSeq = seq + 1;
      seqs[index] = seq;
      appended.push({ index, kind: row.kind, type: row.type, seq });
    }
  } catch (error) {
    // A throw mid-repair leaves what landed in the log and the row open: the
    // next request's repair takes stock again and appends only the rest.
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }

  try {
    await input.flush();
    // The fixes ride the finish row last (ISSUE-826): they landed after the
    // copies, and the finish row's last seq is what reads the row as closed.
    await (input.ledger ?? NO_REPAIR_LEDGER).complete([...stock.landed, ...appended, ...contentFixed]);
  } catch (error) {
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }
  return {
    config,
    outcome: { kind: 'repaired', landed: [...stock.landed, ...appended], contentFixedSeqs,
      contentFixed },
  };
}

/**
 * One content fix as the planned result-copy row it stands for (ISSUE-826): the
 * host's false result answered that copy's call, and the fix put the copy's own
 * content back over it, so the landed seq is that row's.
 */
function contentFixedRow(rowIndex: number, seq: number): RebuildLandedRow {
  return { index: rowIndex, kind: 'result-copy', type: 'tool/result', seq };
}

/**
 * The host's bookkeeping rows a resume writes before the repair appends, named
 * from its own vocabulary — members of the installed session package's
 * `KNOWN_SESSION_EVENT_TYPES` (the set generated from its `SessionEventMap`;
 * `lib/types/known-event-types.js`), not string guesses:
 *
 * - `session/end-seed`: written once at session construction, the resume's
 *   plain marker (`lib/types/index.js:548-549`) and the fork's
 *   `{ inherited: true }` one (`lib/types/fork.js:21-26`).
 * - `agent/inbox/spliced`: the loop's durable inbox projection row, written
 *   when the queued message leaves the inbox at the new turn's start
 *   (`dsh-agent-loop` `lib/index.js:198`), before `step/start`.
 *
 * Neither is a surface row and neither carries a seq-changing surface
 * operation. They are not closers either: that list feeds `hostClosedRows`.
 */
const SESSION_BOOKKEEPING_TYPES: ReadonlySet<string> = new Set([
  'session/end-seed',
  'agent/inbox/spliced',
]);

/**
 * The stock-taking: the log rows from the entry length the begin row carries
 * matched against the planned rows in order, the host's own rows after them,
 * and the first foreign row — the session ran on after the cut, or the host
 * compacted (ISSUE-690). The committing step's own rows sit between the last
 * shadowed node and the block, so the scan starts at the block, not at the
 * node. The scan stops at the foreign row: no row of ours can sit behind it,
 * the block's appends never interleave with a foreign one.
 */
function takeStock(input: RebuildRepairInput):
  | { readonly ok: true; readonly landed: readonly RebuildLandedRow[];
      readonly closers: readonly RebuildCloser[];
      readonly foreign: { readonly seq: number; readonly type: string } | null }
  | { readonly ok: false; readonly reason: string } {
  const landed: RebuildLandedRow[] = [];
  const closers: RebuildCloser[] = [];
  let plannedIndex = 0;
  let foreign: { readonly seq: number; readonly type: string } | null = null;
  // A row written before ISSUE-743 carries no entry length: one past the last
  // shadowed seq is the oldest scan this lane wrote.
  const entryLength = input.begin.entryLength ?? input.begin.lastSeq + 1;
  for (let seq = entryLength; seq < input.session.logLength; seq += 1) {
    const event = input.session.eventAt(seq);
    if (event === undefined) {
      return { ok: false, reason: `the log holds no event at seq ${String(seq)}` };
    }
    const planned = input.begin.rows[plannedIndex];
    if (planned !== undefined && event.type === planned.type
      && sha256Sync(toBytes(JSON.stringify([event.type, event.data]))) === planned.digest) {
      landed.push({
        index: plannedIndex, kind: planned.kind as RebuildRow['kind'],
        type: planned.type as RebuildRowType, seq,
      });
      plannedIndex += 1;
      continue;
    }
    // The host's bookkeeping rows, written before the repair appends: the
    // seed row at session construction, the inbox splice at the new turn's
    // start. After one cut they end the scan's rows of ours; after a second
    // one can sit between them, and passing it is what lets the repair append
    // only the rest.
    if (SESSION_BOOKKEEPING_TYPES.has(event.type)) continue;
    // A price row is log-only, never a surface move (ISSUE-1425). A content
    // fix that landed before a later cut leaves its price row here, adjacent
    // to the fixed result; skipping it lets the next repair see the fix as the
    // closer it already is (ISSUE-1064) instead of abandoning on a foreign row.
    // A host compaction's own surface replacement behind it is still foreign.
    if (event.type === 'compaction/prune') continue;
    // The host's own rows after the cut: the resume closers — one false error
    // result per re-advertised call without its result copy, then `step/end`,
    // then `turn/end` — and the turn and step the repair's own request runs
    // under. They are never foreign.
    if (event.type === 'step/end' || event.type === 'turn/end'
      || event.type === 'turn/start' || event.type === 'step/start'
      || (event.type === 'tool/result' && isRecord(event.data)
        && event.data['error'] !== undefined)) {
      closers.push({ seq, event });
      continue;
    }
    foreign = { seq, type: event.type };
    break;
  }
  return { ok: true, landed, closers, foreign };
}

/**
 * The origin seqs that stay off the surface after a foreign-row abandonment:
 * the planned surface rows past the landed prefix, whose kept
 * nodes the replacement shadowed and no copy brought back. Empty while the
 * replacement never landed — the originals are still on the surface — and a
 * false result the content fix restored is not a loss, so its row is not named.
 */
function offSurfaceSeqsOf(begin: RebuildBeginRecord,
  stock: Extract<ReturnType<typeof takeStock>, { ok: true }>,
  fixedRows: ReadonlySet<number>): readonly number[] {
  if (stock.landed.length < 2) return [];
  return begin.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => index >= stock.landed.length
      && row.kind !== 'call-copy' && row.originSeq !== null && !fixedRows.has(index))
    .map(({ row }) => row.originSeq as number);
}

/**
 * The planned result copies a host closer answered: each one whose assistant
 * copy landed but whose own result copy did not — the call was re-advertised,
 * so the host's resume wrote one false error result for it. The map is the
 * planned row's index to the false result's seq.
 */
function hostClosedRows(input: RebuildRepairInput, plan: RebuildPlan, stock: Extract<
  ReturnType<typeof takeStock>, { ok: true }>, rowCount: number): ReadonlyMap<number, HostClosedRow> {
  const closed = new Map<number, HostClosedRow>();
  const usedSeqs = new Set<number>();
  // Only a closer still on the surface can answer its row (ISSUE-1064): the
  // seq an earlier content fix replaced is not on it, and replacing that seq
  // again is a row the host refuses.
  const surface = new Set(input.session.surfaceNodes());
  for (const [copyIndex, copy] of plan.copies.entries()) {
    if (copy.kind !== 'tool-result') continue;
    const rowIndex = copyIndex + COPY_ROW_OFFSET;
    if (rowIndex >= rowCount || rowIndex < stock.landed.length) continue;
    const assistant = lastAssistantCopy(plan.copies, copyIndex, copy.callId);
    if (assistant === undefined || assistant.rowIndex >= stock.landed.length) continue;
    const closer = stock.closers.find(({ seq, event }) => !usedSeqs.has(seq)
      && surface.has(seq)
      && event.type === 'tool/result' && isRecord(event.data)
      && isRecord(event.data['message'])
      && event.data['message']['toolCallId'] === copy.callId);
    if (closer === undefined) {
      throw new Error(`cremator: the host closed no result for ${copy.callId}`);
    }
    usedSeqs.add(closer.seq);
    closed.set(rowIndex, { seq: closer.seq,
      alreadyFixed: contentIsOrigin(input, copy, closer) });
  }
  return closed;
}

/**
 * Whether a closer already carries the planned result copy's content: an
 * earlier repair's fix landed and the seq it replaced is gone. The fix keeps
 * the host's error flag (only content may change), so the content is the whole
 * tell (ISSUE-1064).
 */
function contentIsOrigin(input: RebuildRepairInput,
  copy: Extract<PlannedCopy, { kind: 'tool-result' }>, closer: RebuildCloser): boolean {
  const origin = input.origins.get(copy.seq);
  const data = closer.event.data;
  if (origin === undefined || origin.type !== 'tool/result' || !isRecord(data)) return false;
  const message = data['message'];
  if (!isRecord(message)) return false;
  return JSON.stringify(message['content']) === JSON.stringify(origin.message.content);
}

/** The nearest assistant copy before a result copy that advertises its call. */
function lastAssistantCopy(copies: readonly PlannedCopy[], before: number, callId: string):
  { readonly rowIndex: number } | undefined {
  for (let index = before - 1; index >= 0; index -= 1) {
    const copy = copies[index];
    if (copy !== undefined && copy.kind === 'assistant' && copy.toolCallIds.includes(callId)) {
      return { rowIndex: index + COPY_ROW_OFFSET };
    }
  }
  return undefined;
}

/**
 * The planned rows the repair does not append: each result copy the host's
 * closer answered, and that row's own `tool/call` copy when it did not land.
 * The host answered the call from the assistant copy alone, so a call row
 * landing behind its result ends the call's lifecycle twice — the host's next
 * start refuses the log.
 */
function skippedRowsOf(begin: RebuildBeginRecord, closedByHost: ReadonlyMap<number, HostClosedRow>,
  landedCount: number): ReadonlySet<number> {
  const skipped = new Set(closedByHost.keys());
  for (const rowIndex of closedByHost.keys()) {
    const callRow = rowIndex - 1;
    if (callRow >= landedCount && begin.rows[callRow]?.kind === 'call-copy') {
      skipped.add(callRow);
    }
  }
  return skipped;
}

/**
 * The one row that fixes a false result: the host's data verbatim, the real
 * content of the planned copy's origin in its message's place, replaced over
 * that one node. The host allows only content to change, so the error flag
 * stays.
 */
function replaceInterruptedContent(input: RebuildRepairInput, originSeq: number,
  falseSeq: number): number | undefined {
  const event = input.session.eventAt(falseSeq);
  const origin = input.origins.get(originSeq);
  if (event === undefined || !isRecord(event.data) || !isRecord(event.data['message'])
    || origin === undefined || origin.type !== 'tool/result') {
    return undefined;
  }
  const falseData = event.data;
  const falseMessage = falseData['message'] as Record<string, unknown>;
  const data = { ...falseData,
    message: { ...falseMessage, content: origin.message.content } };
  // ISSUE-1425: the host folds the replacement below at
  // `estimate(replacement) - claim.tokens`; without the claim it folds at zero.
  const meter = input.shadowedTokenCount;
  if (meter === undefined) {
    throw new Error(`price-unavailable: no host meter for the false result at seq ${String(falseSeq)}`);
  }
  let count: number | null;
  try {
    count = meter.call(input, [falseSeq]);
  } catch (error) {
    throw new Error(`price-unavailable: ${messageOf(error)}`);
  }
  if (count === null || !Number.isFinite(count) || count < 0) {
    throw new Error(`price-unavailable: the host meter gave ${String(count)} for seq ${String(falseSeq)}`);
  }
  // Adjacent, with no await between: the fold expires the claim on any other row.
  input.session.append('compaction/prune', {
    shadowedRange: { start: falseSeq, end: falseSeq },
    shadowedSeqs: [falseSeq],
    shadowedTokenCount: count,
  });
  return input.session.append('tool/result', data, {
    surfaceOp: { op: 'replace', startSeq: falseSeq, endSeq: falseSeq },
    sourceEventSeqs: [falseSeq],
  }).seq;
}

/**
 * The plan the begin row records, read back from the log's shapes: the copies'
 * ids, names and roles stand where the plan found them, and a removed unit
 * rides on the assistant copy at its node seq. A row the log does not name is
 * a caller bug and throws.
 */
function planOf(begin: RebuildBeginRecord, nodes: readonly RebuildNode[]): RebuildPlan {
  const nodeBySeq = new Map(nodes.map(node => [node.seq, node]));
  const removals: PlannedRemoval[] = begin.removals.map(removal => ({
    unitId: removal.unitId, kind: removal.kind as RebuildVerdictKind,
    nodeSeq: removal.nodeSeq, digest: removal.digest,
  }));
  const callSeqByCallId = new Map<string, number>();
  for (const row of begin.rows) {
    if (row.kind !== 'call-copy' || row.originSeq === null) continue;
    const node = nodeBySeq.get(row.originSeq);
    if (node === undefined || node.type !== 'tool/call') {
      throw new Error(`cremator: no tool/call origin at seq ${String(row.originSeq)}`);
    }
    callSeqByCallId.set(node.callId, row.originSeq);
  }
  const copies: PlannedCopy[] = begin.rows.map((row, index): PlannedCopy | null => {
    if (index < COPY_ROW_OFFSET) return null;
    const seq = row.originSeq;
    if (seq === null) {
      throw new Error(`cremator: the planned row ${String(index)} holds no origin seq`);
    }
    if (row.kind === 'assistant-copy') {
      const node = nodeBySeq.get(seq);
      if (node === undefined || node.type !== 'assistant/message') {
        throw new Error(`cremator: no assistant origin at seq ${String(seq)}`);
      }
      return {
        kind: 'assistant', seq, toolCallIds: node.toolCallIds,
        removedUnitIds: removals.filter(removal => removal.nodeSeq === seq)
          .map(removal => removal.unitId),
      };
    }
    if (row.kind === 'call-copy') {
      const node = nodeBySeq.get(seq);
      if (node === undefined || node.type !== 'tool/call') {
        throw new Error(`cremator: no tool/call origin at seq ${String(seq)}`);
      }
      return { kind: 'tool-call', callId: node.callId, callSeq: seq, name: node.name };
    }
    if (row.kind === 'result-copy') {
      const node = nodeBySeq.get(seq);
      if (node === undefined || node.type !== 'tool/result') {
        throw new Error(`cremator: no tool result origin at seq ${String(seq)}`);
      }
      const callSeq = callSeqByCallId.get(node.callId);
      if (callSeq === undefined) {
        throw new Error(`cremator: no planned call copy for ${node.callId}`);
      }
      return { kind: 'tool-result', seq, callId: node.callId, callSeq };
    }
    const node = nodeBySeq.get(seq);
    if (node === undefined
      || (node.type !== 'user/message' && node.type !== 'system/message'
        && node.type !== 'developer/message')) {
      throw new Error(`cremator: no message origin at seq ${String(seq)}`);
    }
    return {
      kind: 'message',
      role: node.type === 'user/message' ? 'user'
        : node.type === 'system/message' ? 'system' : 'developer',
      seq,
    };
  }).filter((copy): copy is PlannedCopy => copy !== null);
  return {
    boundarySeq: begin.boundarySeq,
    shadowedRange: { start: begin.boundarySeq, end: begin.lastSeq },
    shadowedSeqs: [...begin.shadowedSeqs],
    copies, removals,
  };
}

/** A plain object check, the shape the log's data is read through. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
