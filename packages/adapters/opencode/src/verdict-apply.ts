/**
 * The ask lane's apply step: the verdicts and settled removals one session
 * already holds, written onto one request array (ISSUE-509; ADR-0054; ADR-0074).
 *
 * Extracted from `plugin.ts` unchanged; that file re-exports every symbol here,
 * so the adapter's import surface is the same through either path. Two applies
 * live here. `applyOpencodeAskVerdicts` merges one pass's stored `forgetall` and
 * partial `keeplines` verdicts with the pass's own L1 and dedupe proofs through
 * core's single `{kind: 'prune'}` path. `applyOpencodeSettledRemovals` re-applies
 * the removals a session already settled to a request the agent loop did not
 * build (a host compaction summary, and the ask's own generate request).
 *
 * Both mint their event id from the ledger's applied count at the base revision
 * (`opencodeAskEventId`, `opencodeRequestOnlyEventId`, `appliedRewritesAt`) and
 * release a survivor-gate cancellation through one rule
 * (`releaseCancelledUnits`). Neither asks, reads depth, or moves the meter: the
 * mount owns those, and this module applies only what another lane decided.
 */

import { applyPruneAnswers } from '@cremator/core';
import type {
  Ledger, NodeId, ProcessingUnit, PruneAskRow, PrunePassApplication, PrunePassPlan,
  PruneRemoval, PruneWithheldVerdict, SessionSnapshot, UnitId, WireAnswer,
} from '@cremator/core';
import { opencodeBankedRemovalOf, opencodeLiveResults, opencodeRetentionOf } from './apply.js';
import type { OpencodeAppliedPlanIndex } from './apply.js';
import { buildOpencodePassPlan, isSeenUnit } from './ask.js';
import type { OpencodeMessage, OpencodeTextPart } from './host.js';
import type { OpencodeJournalKind, OpencodeSessionEntry } from './plugin.js';
import type { OpencodeApplyRefusal } from './port.js';
import { OPENCODE_RECORD_PREFIX } from './snapshot.js';

/**
 * The event id one ask apply carries (ADR-0054 decision 5). Its own `ask`
 * namespace, never the step lane's: the at-rest event at that revision owns
 * `oc:<session>:step:<revision>`, and a shared id would return that event's
 * `unchanged` or receipt instead of applying the ask's removals.
 *
 * `rewrites` is the same durable count the step lane reads, taken at the
 * apply-time revision (the array observed after the at-rest commit, not the
 * ask's base): a rebuilt request at that revision gets a new suffix, so a
 * second apply is a new pass rather than a replay of the first.
 */
export function opencodeAskEventId(
  sessionId: string, revision: string, rewrites: number,
): string {
  return rewrites === 0
    ? `oc:${sessionId}:ask:${revision}`
    : `oc:${sessionId}:ask:${revision}#${String(rewrites + 1)}`;
}

/**
 * The event id one request-only apply carries (ADR-0074). Its own
 * `request:<kind>` namespace, never the step or ask lane's: the normal request
 * at the same revision owns `oc:<session>:ask:<revision>`, and a shared id
 * would let one lane's `unchangedEvents` mark or applied count answer for the
 * other. `rewrites` is the same durable applied count at this revision, so a
 * rebuilt compaction or generate request is a new pass rather than a replay of
 * the first (the host rebuilds every request; `rewriteHistory: false`).
 */
export function opencodeRequestOnlyEventId(
  sessionId: string, kind: OpencodeRequestOnlyKind, revision: string, rewrites: number,
): string {
  const base = `oc:${sessionId}:request:${kind}:${revision}`;
  return rewrites === 0 ? base : `${base}#${String(rewrites + 1)}`;
}

/**
 * How many plans the ledger has already applied at this exact base revision,
 * read through the public `Ledger` seam. A restarted process counts the same
 * rewrites a live one does: `rehydrateOnResume: false` loses the port's
 * in-process index, never this durable count.
 *
 * An applied receipt at this revision is also the cheap content check: a
 * receipt's result revision always differs from its base (`receiptMatches`),
 * so an application at this revision necessarily removed something and left a
 * different array. An incoming array still at this revision is therefore the
 * *before* copy — the host's original, not the pass's result — and needs the
 * pass again. No node scan is needed; the count is the durable fact.
 *
 * **Cost (ISSUE-300 item 18): O(passes) per call, O(passes²) over a segment.**
 * The ledger writes one applied event per pass, and under `rewriteHistory:
 * false` the host rebuilds every request, so a stored removal is re-applied and
 * an applied row lands per request, not per crossing. The walk is therefore
 * O(passes) per call and O(passes²) over a segment, and it runs once per request
 * boundary plus once per ask apply — never per removal.
 *
 * Measured on `dev/bench/opencode-ledger-scale.mjs` at the 105-task length
 * (1,050 requests = 105 × 10, from the lane's measured 95 consecutive pairs
 * over 10 tasks), with one stored verdict re-applied per request: 1,049
 * applied rows, 5,245 ledger events, and a worst whole-ledger walk of 5,241
 * events (54.6 ms; 65.3 ms when four removals are re-applied per request). The
 * scan is accepted at that size: the worst walk is tens of milliseconds against
 * a model request of seconds, and the pass count, not the removal count, sets
 * it. A cache was rejected because the ledger is the durable record of record:
 * a second mount on the same storage, or a plugin reload, would make an
 * in-memory count stale, and the invalidation rule costs more than the walk at
 * this size. The `ask-apply` journal's own growth (one line per removal per
 * request) is measured and named as a follow-up in the audit record; this scan
 * does not change it.
 *
 * Exported for the bound tests (ISSUE-300 item 18): a 10,000-event ledger is
 * walked once, and the mount's calls do not grow with the removal count.
 */
export async function appliedRewritesAt(
  ledger: Ledger, sessionId: string, revision: string,
): Promise<number> {
  let rewrites = 0;
  for await (const { event } of ledger.events(sessionId)) {
    if (event.kind === 'applied' && event.receipt.baseRevision === revision) rewrites += 1;
  }
  return rewrites;
}

/** One pass apply's inputs: the session, the post-at-rest array and its window. */
export interface OpencodeAskApplyInput {
  readonly entry: OpencodeSessionEntry;
  /** The request array the host handed in, after the at-rest commit. */
  readonly messages: readonly OpencodeMessage[];
  /** The snapshot of `messages` taken after the at-rest commit. */
  readonly snapshot: SessionSnapshot;
  /**
   * The configured host context window when one is set; otherwise the whole
   * request estimate computed after the at-rest commit. The apply is skipped
   * unless this is a positive safe integer; the guard refuses a non-positive
   * window, so the mount never passes `null` or `0`.
   */
  readonly window: number;
  /**
   * The configured host window when the mount has one, or null in the
   * per-revision lane. `window` above may be an estimate there; the journal
   * uses this field to name the host window honestly and to put the estimate
   * under `contentEstimate` instead (ISSUE-300 item 14).
   */
  readonly hostWindow?: number | null;
  /**
   * The pass this apply settles. The transform builds it once for the table and
   * the apply; a direct caller (a test, a rig) may omit it and one is built
   * from `snapshot` at `round`.
   */
  readonly plan?: PrunePassPlan | null;
  /** The pass round when `plan` is omitted; defaults to the entry's next round. */
  readonly round?: number;
  /**
   * The accepted answers from this fire, already gated by
   * `readOpencodeAskAnswer`: a `forgetall` and a partial `keeplines` are
   * re-encoded here and become removals (the partial apply path owns how); a
   * `keepall` removes nothing. The raw reply text is never handed to the core
   * merge, so an action the prompt did not teach cannot slip through the
   * adapter's gate.
   */
  readonly answers?: ReadonlyMap<UnitId, WireAnswer>;
  /**
   * Plan rows the ledger already banked and the table therefore did not ask
   * (ISSUE-300 item 6). Each is re-applied as a whole-unit `forgetall` with a
   * blank summary, so a prior removal stays in effect after a restart without a
   * new question; the port reuses the receipt line its recall id already names.
   */
  readonly bankedRows?: readonly PruneAskRow[];
  /**
   * The mounted port's applied-plan index. Defaults to `entry.appliedPlans`,
   * the map the mount captured from the port's own derivation; a caller that
   * holds the index itself (a test, a rig) may pass it here instead.
   */
  readonly appliedPlans?: OpencodeAppliedPlanIndex;
  /**
   * ADR-0100: the forced tier-1 pass at the compaction hook may be handed a
   * prefix of the transcript. A stored verdict whose unit this array cannot
   * address (absent, or not yet shipped by a request) is then skipped and kept
   * — absence from a prefix is not proof the unit is gone — exactly as the
   * request-only apply treats it. The request-time apply leaves this off: there
   * the array is the whole request, so absence settles the unit.
   */
  readonly keepAbsentVerdicts?: boolean;
  readonly journal: (kind: OpencodeJournalKind, fields: Record<string, unknown>) => void;
  /**
   * ADR-0073: told once, after the `ask-apply` rows, when this apply landed a
   * judged (`l2`) removal that is new to it. A banked row is a re-application
   * of a removal an earlier apply already landed, and L1/dedupe removals
   * recompute on every rebuilt request under `rewriteHistory: false`, so
   * neither counts as new here. Observation only: a throwing sink never
   * changes the apply's outcome.
   */
  readonly onApplied?: (applied: {
    readonly removals: number;
    /**
     * The engine's removed bytes: every new judged removal counted by its whole
     * unit length (ISSUE-1170's reading). It is not the card's figure.
     */
    readonly bytes: number;
    /**
     * ISSUE-1361: the byte length of this apply's whole-unit removals alone, and
     * the lines its partial keeps kept and dropped. All three are absent when
     * every removal was whole; the card prints a partial unit's share in lines
     * instead of its size.
     */
    readonly wholeBytes?: number;
    readonly keptLines?: number;
    readonly droppedLines?: number;
  }) => void;
  /**
   * ADR-0088 (ISSUE-719): the judged scope verdicts this pass withheld, read
   * off the merged document right after the verdicts land. The mount banks
   * each whole-unit `forgetall` on the two kinds as a pending unit in the
   * ledger (the storage step of the stored-removal route); the record ask is a
   * later ticket's work. A throw is journaled and never fails the apply.
   */
  readonly onWithheld?: (outcome: {
    readonly withheld: readonly PruneWithheldVerdict[];
    readonly answers: ReadonlyMap<UnitId, WireAnswer>;
    readonly units: readonly { readonly id: UnitId; readonly nodeId: NodeId }[];
  }) => void | Promise<void>;
}

/**
 * The release a survivor-gate cancellation makes (ISSUE-300 items 5 and 8):
 * every cancellation drops its stored verdict, and when the unit HAD a stored
 * verdict the cancellation releases it from the permanent claim and the
 * retry/refusal records too, whatever lane planned the removal. A verdict on a
 * unit no cancellation drops is not this call's business: a cancellation for a
 * unit with no stored verdict releases nothing, because no ask claim is being
 * un-settled. An `l1`/dedupe cancellation of a verdict-holding unit must not
 * keep the claim: the verdict is gone, so a later crossing has to be able to
 * ask the unit again. Exported so the one release rule is testable without a
 * constructed contradiction the planner cannot produce.
 */
export function releaseCancelledUnits(
  entry: OpencodeSessionEntry,
  cancellations: readonly { readonly unitId: UnitId;
    readonly origin: 'l1' | 'dedupe' | 'l2' }[],
): void {
  for (const cancellation of cancellations) {
    const hadVerdict = entry.askVerdicts.delete(cancellation.unitId);
    if (!hadVerdict) continue;
    /**
     * The unit goes back to unclaimed, including the retry record: a unit that
     * spent its one failed-ask retry and then answered `forgetall` would
     * otherwise be permanently claimed once its verdict is cancelled, with no
     * verdict left to apply and no later failed ask able to release it
     * (ISSUE-300 audit bugs 3 and 5).
     */
    entry.askedUnitIds.delete(cancellation.unitId);
    entry.retriedUnitIds.delete(cancellation.unitId);
    entry.refusedRetriedUnitIds.delete(cancellation.unitId);
  }
}

/**
 * Applies one pass's decision document (ADR-0054 decisions 1-5): the stored
 * `forgetall` verdicts plus the pass's own L1 and dedupe removals, through the
 * engine's single `{kind: 'prune'}` path.
 *
 * Runs after the at-rest commit and before the shipped estimate is pushed, so
 * the step row measures the array this apply leaves. The document is core's
 * own merge (`applyPruneAnswers`): L1 proofs first, the dedupe's proof removals
 * beside them, then the judged `forgetall` rows, with the survivor gate over
 * the whole document. A cancelled verdict releases its unit, whatever lane
 * planned the cancelled removal, so a later crossing can table it again
 * (ISSUE-300 items 5 and 8); a cancellation with no stored verdict releases
 * nothing, because no ask claim is being un-settled.
 *
 * The guards, in order:
 *   - no apply while an ask is in flight (the ask request is never transformed);
 *   - no apply unless `window` is a positive safe integer;
 *   - a verdict whose unit is absent from the post-at-rest pass is dropped (the
 *     at-rest lane won, or the host dropped it); a verdict whose unit the seen
 *     set does not carry is dropped too (it was never sent);
 *   - a verdict whose unit the retention rules keep is dropped and journalled
 *     `ask-retained` (ISSUE-259, ISSUE-269), unless the unit is already banked
 *     by a prior applied plan: a banked removal stays in effect;
 *   - a verdict the guard rejects terminally (`descriptor-too-long`) is dropped
 *     after the rejection, so every rebuilt request does not retry it;
 *   - a partial `keeplines` verdict is re-encoded into the wire notation as a
 *     line-level removal and rides the same prune document beside the
 *     `forgetall` rows (ISSUE-509); the apply path re-emits the kept lines
 *     inside the result part, or refuses a non-text result by name. A
 *     whole-range `keeplines`/`keepall` is a keep and is never encoded: the
 *     reader normalizes a whole-range keep to `keepall` and this loop drops it.
 *
 * A re-application on a later request is expected: `rewriteHistory: false`
 * means the host rebuilds the request, so the stored verdict (and every L1 and
 * dedupe removal, which the fresh plan recomputes) is applied again under a new
 * `ask` event id. That is the removal staying in effect, not a new removal.
 *
 * Returns `true` only when this call landed a new applied receipt and the port
 * committed a visible rewrite. A replayed id answers with a prior receipt and
 * commits nothing, so it journals `applied: false`.
 */
/**
 * The lines one judged partial removal kept and dropped (ISSUE-1361), or null
 * when the unit carries no readable line range. The spans are 1-based and
 * inclusive in the unit's own line space, which is the body's line space: this
 * adapter mints every unit as its node's whole result.
 */
function partialLineShare(
  unit: ProcessingUnit | undefined,
  removal: Extract<PruneRemoval, { readonly origin: 'l2' }>,
): { readonly kept: number; readonly dropped: number } | null {
  if (unit === undefined || removal.action === 'forgetall') return null;
  const range = unit.span.lineRange;
  if (range === null) return null;
  const total = range.endLineInclusive - range.startLine + 1;
  let named = 0;
  for (const span of removal.ranges) {
    if (!Number.isSafeInteger(span.from) || !Number.isSafeInteger(span.to)) return null;
    if (span.to < span.from) return null;
    named += span.to - span.from + 1;
  }
  if (named > total) return null;
  return removal.action === 'keeplines'
    ? { kept: named, dropped: total - named }
    : { kept: total - named, dropped: named };
}

export async function applyOpencodeAskVerdicts(
  input: OpencodeAskApplyInput,
): Promise<boolean> {
  const { entry, messages, snapshot, window, journal } = input;
  /**
   * The journal names the configured host window only when the mount has one.
   * In the bench-only per-revision lane `window` is a content estimate, so it
   * is journalled under `contentEstimate`, never presented as a host window
   * (ISSUE-300 item 14).
   */
  const hostWindow = input.hostWindow ?? null;
  const windowField = hostWindow === null
    ? { contentEstimate: window } : { window: hostWindow };
  if (entry.askInFlight) return false;
  if (!Number.isSafeInteger(window) || window <= 0) return false;
  const plan = input.plan ?? buildOpencodePassPlan({
    sessionId: entry.sessionId, snapshot, messages,
    round: input.round ?? Math.max(1, entry.passRound),
    ...(entry.dedupeClasses === undefined ? {} : { classes: entry.dedupeClasses }),
  });
  if (plan === null) {
    /**
     * ISSUE-1007: a prefix array with no unit is not proof the stored verdicts
     * name a gone array. The forced tier-1 pass sets this flag so a verdict the
     * prefix cannot address stays stored for the next rebuilt request.
     */
    if (input.keepAbsentVerdicts === true) return false;
    // Every unit left the array: no stored verdict can name one any more. The
    // claim and retry records go with each verdict, or a restored unit would
    // stay permanently claimed with nothing left to apply (ISSUE-300 item 8).
    for (const unitId of entry.askVerdicts.keys()) {
      entry.askedUnitIds.delete(unitId);
      entry.retriedUnitIds.delete(unitId);
      entry.refusedRetriedUnitIds.delete(unitId);
    }
    entry.askVerdicts.clear();
    entry.durableAskVerdicts.clear();
    // ISSUE-409: the durable record follows the drop, so a restart neither
    // replays a verdict naming a unit the array no longer carries nor blocks.
    entry.persistAskState();
    return false;
  }
  const unitBy = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const rowOfUnit = new Map(plan.askRows.map(row => [row.unit.id, row] as const));
  /**
   * The stored verdicts and this fire's accepted answers, keyed by unit. A
   * `keepall` carries no removal and is simply absent from the merge; a
   * `forgetall` and a partial `keeplines` are re-encoded into core's wire
   * notation, so one prune document carries every removal the pass decided
   * (ISSUE-509).
   */
  const wanted = new Map<UnitId, WireAnswer>(entry.askVerdicts);
  for (const [unitId, answer] of input.answers ?? []) wanted.set(unitId, answer);
  /**
   * A banked row is a prior process's removal the array still carries. It comes
   * back as a whole-unit `forgetall` with a blank summary, so the removal stays
   * in effect without a new question; the port renders the line its recall id
   * already names, so the receipt bytes do not change (ISSUE-300 item 6).
   *
   * ISSUE-521 item 3: a removal that kept lines (a `keeplines` verdict or a
   * ranged `forget`) is NOT re-applied this way. Its applied row names it as
   * partial, and a whole-unit removal would take the lines the request kept, so
   * the unit stays whole and the skip is named. Its kept lines are re-emitted
   * only by the retained partial verdict (ISSUE-509), which `wanted` already
   * carries when there is one.
   */
  const bankedUnitIds = new Set<UnitId>();
  const partialBanked = new Set<string>();
  for (const plan of (input.appliedPlans ?? entry.appliedPlans).values()) {
    for (const nodeId of plan.partial ?? []) partialBanked.add(nodeId);
  }
  for (const row of input.bankedRows ?? []) {
    bankedUnitIds.add(row.unit.id);
    if (wanted.has(row.unit.id)) continue;
    if (partialBanked.has(row.unit.nodeId)) {
      journal('forget-banked-partial', { sessionId: entry.sessionId,
        unitId: row.unit.id, nodeId: row.unit.nodeId,
        reason: 'this unit was removed only in part by a prior pass; a whole-unit re-apply '
          + 'would remove the lines that removal kept, so the unit stays whole' });
      continue;
    }
    wanted.set(row.unit.id, { verdict: {
      unitId: row.unit.id, action: 'forgetall', summary: '',
      answeredInRound: plan.round,
    } });
  }
  const live = opencodeLiveResults(messages, entry.sessionId);
  const appliedPlans = input.appliedPlans ?? entry.appliedPlans;
  const nodeIds = snapshot.nodes.map(node => node.id);
  const entries: [string, Record<string, unknown>][] = [];
  const indices: number[] = [];
  for (const [unitId, answer] of wanted) {
    const unit = unitBy.get(unitId);
    const row = rowOfUnit.get(unitId);
    /**
     * A banked removal is exempt from the current process's seen set: the
     * ledger's applied row proves a prior request already carried the unit, and
     * a resumed segment's first request must not ship bytes the product already
     * removed (ISSUE-300 item 6). Every other verdict still needs a sent node.
     */
    if (unit === undefined || row === undefined
      || (!bankedUnitIds.has(unitId) && !isSeenUnit(unit, entry.seenNodeIds))) {
      /**
       * ADR-0100: a prefix array cannot address every unit, and absence from a
       * prefix is not proof the unit is gone. The forced tier-1 pass keeps such
       * a verdict and its claim for the next rebuilt request instead of
       * settling it here.
       */
      if (input.keepAbsentVerdicts === true) continue;
      entry.askVerdicts.delete(unitId);
      /**
       * The array no longer carries the unit, so the current verdict cannot be
       * applied. That is not a permanent settlement: unless a banked removal
       * owns the claim, the retry and refusal records go with the verdict, so a
       * restore or rebuilt array that carries the unit again can table it
       * (ISSUE-300 audit bug 4). A banked removal keeps its claim: its applied
       * row proves a prior request carried it, and it is re-applied, never
       * re-asked.
       */
      if (!bankedUnitIds.has(unitId)) {
        entry.askedUnitIds.delete(unitId);
        entry.retriedUnitIds.delete(unitId);
        entry.refusedRetriedUnitIds.delete(unitId);
      }
      continue;
    }
    if (answer.verdict.action !== 'forgetall' && answer.verdict.action !== 'keeplines') {
      // A literal keep removes nothing, and the reader never stores one: a row
      // of that shape here is a legacy in-memory verdict.
      entry.askVerdicts.delete(unitId);
      continue;
    }
    /**
     * A descriptor has no length rule (owner ruling 2026-12-08, ADR-0124), so no
     * stored summary is refused or dropped here for its length. It still rides
     * `keeplinesSummary` on a `keeplines` answer and `verdict.summary` on a
     * `forgetall`; the tombstone carries it whole.
     */
    const summary = answer.verdict.action === 'keeplines'
      ? answer.keeplinesSummary ?? ''
      : answer.verdict.action === 'forgetall' ? answer.verdict.summary ?? '' : '';
    const banked = opencodeBankedRemovalOf(unit.nodeId, appliedPlans,
      messages, entry.sessionId, nodeIds);
    if (!banked) {
      const retention = opencodeRetentionOf(unit.nodeId, live);
      if (retention !== null) {
        entry.askVerdicts.delete(unitId);
        const detail = retention.code === 'error-result-retained'
          ? 'the unit is an error or a cancelled-tool result; the product never removes '
            + 'a failure statement'
          : "the unit's exact result text is contained in the live result "
            + `${String(retention.containedInNodeId)}`;
        journal('ask-retained', {
          sessionId: entry.sessionId, revision: snapshot.revision,
          unitId, nodeId: unit.nodeId, code: retention.code,
          containedInNodeId: retention.containedInNodeId, applied: false, detail,
        });
        continue;
      }
    }
    if (answer.verdict.action === 'keeplines') {
      /**
       * A partial `keeplines` is a line-level removal, not a dropped verdict
       * (ISSUE-509). The wire notation names the spans the unit KEEPS plus its
       * summary; the apply path re-emits those lines inside the typed result
       * part while the archive keeps the dropped lines' receipt and recall
       * range. A whole-range keep never reaches here: the reader normalizes it
       * to a clean `keepall`, which this loop drops above.
       */
      entries.push([String(row.index), {
        keeplines: [
          ...answer.verdict.ranges.map(range => [range.from, range.to]),
          summary,
        ],
      }]);
      indices.push(row.index);
      continue;
    }
    entries.push([String(row.index), { forgetall: summary }]);
    indices.push(row.index);
  }
  journal('prune-plan', { sessionId: entry.sessionId, round: plan.round,
    units: plan.units.length, askRows: plan.askRows.length,
    l1Removals: plan.l1.removals.length, dedupeRemovals: plan.dedupe.removals.length,
    answerRows: entries.length, ...windowField });
  const texts = entries.length === 0 ? [] : [JSON.stringify(Object.fromEntries(entries))];
  let document: PrunePassApplication;
  try {
    document = applyPruneAnswers(plan, texts, { indices, stamps: plan.stamps });
  } catch (error) {
    // A caller bug in core's merge is named, never left to stall the request.
    journal('ask-error', { sessionId: entry.sessionId, origin: 'step', stage: 'merge',
      message: error instanceof Error ? error.message : String(error) });
    entry.persistAskState();
    return false;
  }
  /**
   * A survivor-gate cancellation keeps the content and is named (ISSUE-174).
   * The line carries the event id of the pass that cancelled, so a run can tie
   * it to the `ask-apply` rows beside it; then the unit is released so a later
   * crossing can put it to the model again. A verdict a rebuilt request
   * re-applied would cancel the same way forever (ISSUE-300 item 5).
   *
   * The event id is computed before the release and before the no-removals
   * return: a pass where every removal was cancelled still has to name its
   * cancellations (and release their claims).
   */
  const rewrites = await appliedRewritesAt(entry.ledger, entry.sessionId, snapshot.revision);
  const eventId = opencodeAskEventId(entry.sessionId, snapshot.revision, rewrites);
  for (const cancellation of document.cancellations ?? []) {
    journal('ask-cancel', {
      sessionId: entry.sessionId, revision: snapshot.revision, eventId,
      round: plan.round, unitId: cancellation.unitId, origin: cancellation.origin,
      rule: cancellation.rule, reason: cancellation.reason,
      conflictsWithUnitId: cancellation.conflictsWithUnitId,
    });
  }
  releaseCancelledUnits(entry, document.cancellations ?? []);
  // ADR-0088 (ISSUE-719): the judged scope verdicts start the stored-removal
  // route here, before the no-removals return — a pass whose only decisions
  // are withheld scope answers still banks its pending units.
  if (input.onWithheld !== undefined && (document.withheld?.length ?? 0) > 0) {
    try {
      await input.onWithheld({
        withheld: document.withheld ?? [],
        /**
         * ISSUE-1071: the answers the merged document was built from, the
         * stored verdicts included. A deferred or restart apply has no answers
         * of its own, and the withheld rows it re-emits come from `wanted`;
         * banking each row under its own answer's label keeps the replayed
         * intent identical to the one the earlier process prepared.
         */
        answers: wanted,
        units: plan.units,
      });
    } catch (error) {
      journal('ask-error', { sessionId: entry.sessionId, origin: 'step',
        stage: 'window-pending', message: error instanceof Error ? error.message : String(error) });
    }
  }
  /**
   * ISSUE-1004: a `forgetall` on a call-arguments unit is banked as withheld,
   * never as a `document.removals` row, so the loop below never deletes its
   * keep. Delete it here, at the verdict that prunes the unit, and publish the
   * deletion with the rest of the ask state.
   */
  let withheldKeepDeleted = false;
  for (const verdict of document.withheld ?? []) {
    if (verdict.kind !== 'tool-call-arguments' || verdict.action !== 'forgetall') continue;
    withheldKeepDeleted = entry.keptUnits.delete(verdict.unitId) || withheldKeepDeleted;
  }
  if (withheldKeepDeleted) entry.persistAskState();
  if (document.removals.length === 0) {
    // ISSUE-409: the drops this pass made (retention, unseen, legacy rows) are
    // durable, so a restart does not retry a verdict the guard already settled.
    entry.persistAskState();
    return false;
  }
  if (plan.l1.removals.length + plan.dedupe.removals.length > 0) {
    entry.passRemovalsApplied = true;
  }
  /**
   * The closed-episode node ids travel to the port only for the duration of
   * this apply. The port's retention rule normally keeps an error result; a
   * closed-episode proof is the product's decision that the closed episode's
   * miss bodies are the removable content (ADR-0049 plans the rule on this host
   * with no appended negative fact). Every other lane stays refused.
   */
  const closedEpisodeNodes = new Set<NodeId>();
  for (const removal of document.removals) {
    if (removal.origin !== 'l1' || removal.rule !== 'closed-episode') continue;
    const nodeId = unitBy.get(removal.unitId)?.nodeId;
    if (nodeId !== undefined) closedEpisodeNodes.add(nodeId);
  }
  const result = await (async () => {
    entry.applyingClosedEpisodeNodes = closedEpisodeNodes.size > 0 ? closedEpisodeNodes : null;
    try {
      return await entry.engine.process({
        kind: 'prune', eventId, round: plan.round, verdicts: document, window,
      });
    } finally {
      entry.applyingClosedEpisodeNodes = null;
    }
  })();
  /**
   * A guard refusal the same content causes on every rebuilt request is terminal
   * (ISSUE-269): drop the offending verdict so the next transform does not retry
   * a removal the guard can never accept. The guard no longer refuses a
   * descriptor for its length (owner ruling 2026-12-08, ADR-0124), so the path
   * this drop was written for does not occur; the filter stays for any other
   * guard refusal a retired plan could still carry.
   */
  if (result.validation !== null && !result.validation.ok) {
    const refusedNodes = new Set<NodeId>();
    for (const issue of result.validation.issues) {
      if (issue.code === 'descriptor-too-long' && issue.nodeId !== null) {
        refusedNodes.add(issue.nodeId);
      }
    }
    for (const [unitId, unit] of unitBy) {
      if (refusedNodes.has(unit.nodeId)) entry.askVerdicts.delete(unitId);
    }
  }
  const committed = result.committed === true || entry.port.commit();
  const applied = committed && result.status === 'applied' && result.receipt !== null;
  if (applied) {
    /**
     * ISSUE-409: the ledger's `applied` row now owns a WHOLE-unit removal, and a
     * later host rebuild re-applies it from the banked applied-plan row, so the
     * durable ask record stops owing it. A partial `keeplines` is the exception
     * (ISSUE-509): its banked row is a blank-summary `forgetall`
     * (`bankedRows` -> the apply loop), which cannot reconstruct the kept lines,
     * so deleting the verdict would make a remount remove the unit whole. The
     * verdict therefore stays durable, and a remount re-applies the line-level
     * rewrite exactly as this process does on every rebuilt request.
     */
    for (const removal of document.removals) {
      // ADR-0101 decision 4 / ISSUE-990: a unit this apply actually dropped
      // stops being kept, whatever shape its verdict had. A partial `keeplines`
      // rewrites the result too, so the keep's live content is gone as well.
      entry.keptUnits.delete(removal.unitId);
      if (entry.askVerdicts.get(removal.unitId)?.verdict.action === 'keeplines') continue;
      entry.durableAskVerdicts.delete(removal.unitId);
    }
  }
  // ISSUE-495: a status of `applied` means the engine's own `applied` row is
  // durable, so the crash-window receipt the commit wrote has no reader left.
  if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
  const refusal = entry.port.refusal?.() ?? null;
  const recallIds = applied
    ? recallIdsByForgottenNode(messages, result.intentId) : new Map<string, string>();
  for (const removal of document.removals) {
    const nodeId = unitBy.get(removal.unitId)?.nodeId ?? null;
    journal('ask-apply', {
      sessionId: entry.sessionId, eventId, round: plan.round,
      unitId: removal.unitId, nodeId,
      /** The host window when one is configured, else the content estimate. */
      ...windowField,
      origin: removal.origin,
      ...(bankedUnitIds.has(removal.unitId) ? { banked: true } : {}),
      ...(removal.origin === 'dedupe' ? { rule: removal.rule }
        : removal.origin === 'l1' ? { rule: removal.rule }
          : { action: removal.action }),
      intentId: result.intentId,
      recallId: nodeId === null ? null : recallIds.get(nodeId) ?? null,
      applied, status: result.status, committed,
      removals: document.removals.length,
      ...(result.validation?.ok === false ? { issues: result.validation.issues } : {}),
      ...(refusal === null ? {} : { refusal: {
        code: refusal.code, reason: refusal.reason, detail: refusal.detail,
      } }),
    });
  }
  /**
   * ADR-0073: publish `applied` once for the removals this apply made new. A
   * banked row re-applies a removal an earlier apply already landed, and an
   * L1/dedupe removal is recomputed on every rebuilt request; neither is a new
   * removal a menu part should toast. A pass with no judged first-time removal
   * publishes nothing.
   */
  if (applied && input.onApplied !== undefined) {
    let removals = 0;
    let bytes = 0;
    let wholeBytes = 0;
    let keptLines = 0;
    let droppedLines = 0;
    let partials = 0;
    for (const removal of document.removals) {
      if (removal.origin !== 'l2' || bankedUnitIds.has(removal.unitId)) continue;
      removals += 1;
      const unit = unitBy.get(removal.unitId);
      const length = unit?.byteLength ?? 0;
      bytes += length;
      if (removal.action === 'forgetall') {
        wholeBytes += length;
        continue;
      }
      /**
       * ISSUE-1361: a partial keep gives up the lines it drops, not the unit's
       * size. Its length stays out of the byte figure the card prints, and its
       * line share is counted here instead. A removal whose range cannot be read
       * goes into neither figure, so the byte figure keeps covering whole units
       * alone.
       */
      const share = partialLineShare(unit, removal);
      if (share === null) continue;
      partials += 1;
      keptLines += share.kept;
      droppedLines += share.dropped;
    }
    if (removals > 0) {
      try {
        input.onApplied({
          removals, bytes,
          ...(partials === 0 ? {} : { wholeBytes, keptLines, droppedLines }),
        });
      } catch { /* a lifecycle sink must never change an apply outcome */ }
    }
  }
  // ISSUE-409: persist whatever this apply settled (applied verdicts cleared,
  // guard-dropped ones gone) at the same boundary as the ledger row.
  entry.persistAskState();
  return applied;
}

/**
 * The recall id each committed receipt message names, keyed by the node the
 * receipt replaced. The receipt is the adapter's own and its line ends on the
 * id; reading it here lets the journal name the id without re-deriving the
 * ledger's archive record.
 */
function recallIdsByForgottenNode(
  messages: readonly OpencodeMessage[], intentId: string | null,
): Map<string, string> {
  const ids = new Map<string, string>();
  if (intentId === null) return ids;
  const prefix = `${OPENCODE_RECORD_PREFIX}${intentId}:`;
  for (const message of messages) {
    const recordId = message.racoonsRecordId;
    if (typeof recordId !== 'string' || !recordId.startsWith(prefix)) continue;
    const forgotten = message.racoonsForgottenNodeId;
    if (typeof forgotten !== 'string') continue;
    const text = message.content
      .filter((part): part is OpencodeTextPart => part.type === 'text'
        && typeof part['text'] === 'string')
      .map(part => part.text)
      .join('');
    const recallId = /· necromancy (\S+)$/u.exec(text)?.[1];
    if (recallId !== undefined) ids.set(forgotten, recallId);
  }
  return ids;
}

/** The request kinds OpenCode builds from its own store, one hook each. */
export type OpencodeRequestOnlyKind = 'compaction' | 'generate';

/**
 * Why the request-only lane applied nothing, or did not run at all. Named so a
 * journal reader can tell "there was nothing settled" from "this array could
 * not address it" from "another lane held the port".
 */
export type OpencodeRequestOnlyReason =
  | 'no-session' | 'no-array' | 'nothing-settled' | 'busy'
  // ISSUE-1430 / ADR-0141: the point waited for our own ask and the bound ran
  // out. Retryable: the queue is left for the next point.
  | 'ask-wait-expired'
  // ISSUE-1430 / ADR-0141: the point waited for our own ask and it settled;
  // the lane continues in the same call.
  | 'ask-waited'
  | 'no-window' | 'no-units' | 'nothing-applied' | 'cancelled'
  | 'plan-error' | 'merge-error' | 'engine-error';

/** One request-only apply's inputs: the array the host is about to send. */
export interface OpencodeSettledApplyInput {
  readonly entry: OpencodeSessionEntry;
  readonly kind: OpencodeRequestOnlyKind;
  /** The request array the host is about to send; the port must already observe it. */
  readonly messages: readonly OpencodeMessage[];
  /** The snapshot of `messages` the caller observed; the port holds the same array. */
  readonly snapshot: SessionSnapshot;
  /**
   * The window the engine's prune application is priced against; a positive
   * integer, or `null` when the host reported none (ADR-0130). The removals are
   * already decided, so an unknown window prices nothing and the pass applies.
   */
  readonly window: number | null;
  /** The pass round the plan is stamped with; never advances `entry.passRound`. */
  readonly round?: number;
  /** An explicit node exclusion; absent means every unit on the array is eligible. */
  readonly excludeNodeIds?: ReadonlySet<NodeId>;
  readonly journal: (kind: OpencodeJournalKind, fields: Record<string, unknown>) => void;
}

/** What one request-only apply did, for the mount's journal line. */
export interface OpencodeSettledApplyOutcome {
  /** True only when this call landed a new applied receipt on this array. */
  readonly applied: boolean;
  /** The judged (`l2`) removals the merged document carried. */
  readonly removals: number;
  /** Settled units this array could not address or a guard kept; nothing was dropped. */
  readonly skipped: number;
  /** Removals the survivor gate kept rather than apply. */
  readonly cancelled: number;
  /**
   * True when a host compaction made the stored verdicts stale (ISSUE-423):
   * they were not applied here, and the normal request drops them by name. An
   * applied partial removal is never stale (ISSUE-814): it is applied here.
   */
  readonly staleVerdicts: boolean;
  /**
   * ISSUE-808: the ledger row's intent id this apply went through, so the
   * `request-only` line names it the way `ask-apply` lines do; null when the
   * apply never reached the engine.
   */
  readonly intentId: string | null;
  readonly eventId: string | null;
  readonly revision: string;
  readonly status?: string;
  readonly committed?: boolean;
  readonly reason?: OpencodeRequestOnlyReason;
  /**
   * The removals the merged document carried, by lane (ISSUE-638): L1 proofs,
   * dedupe proofs, and judged (`l2`) ask rows. Present once a document was
   * built; a proof-only `generate` document reports `l1`/`dedupe` counts and
   * `ask: 0`.
   */
  readonly origins?: {
    readonly l1: number; readonly dedupe: number; readonly ask: number;
  };
  /**
   * The port's own refusal for this apply, when it answered one. The journal
   * row carries its code and detail (ISSUE-638), so a request-only refusal
   * names `node-missing` and the node instead of a bare `host-error`.
   */
  readonly refusal?: OpencodeApplyRefusal;
}

/**
 * The stored verdicts the stale rule leaves alone (ISSUE-814; ISSUE-509): the
 * units the ledger records as removed in PART. A removal that kept lines is
 * re-applied only by its retained verdict — a banked row comes back as a
 * whole-unit `forgetall` and would take the lines the removal kept
 * (ISSUE-521 item 3) — so a host compaction must not stand that verdict down,
 * or the whole body is back on the next request. It stays, and the line-level
 * removal keeps applying. That is right after a real compaction too: the
 * message may be gone, and then the re-apply finds no unit and does nothing,
 * or still there, and then the removal must keep applying — a removal the
 * ledger records is absent from the next request. Whole-unit verdicts are not
 * spared: the ledger re-applies a whole unit itself, so none is lost. Read off
 * the applied-plan index the mount already keeps; nothing is added to it.
 * ISSUE-837 (a): the partial node set is the caller's, because the request-only
 * lane walks the same index and already holds it as `partialBanked`; passing it
 * in keeps that index walk from running twice.
 */
export function appliedPartialVerdictUnitIds(
  entry: OpencodeSessionEntry, partialNodes: ReadonlySet<string>,
): ReadonlySet<UnitId> {
  const unitIds = new Set<UnitId>();
  for (const [unitId, verdict] of entry.durableAskVerdicts) {
    if (partialNodes.has(verdict.nodeId)) unitIds.add(unitId);
  }
  return unitIds;
}

/** ISSUE-837 (a): the node ids the applied-plan index records as removed in part. */
export function appliedPartialNodeIds(entry: OpencodeSessionEntry): ReadonlySet<string> {
  const partialNodes = new Set<string>();
  for (const plan of entry.appliedPlans.values()) {
    for (const nodeId of plan.partial ?? []) partialNodes.add(nodeId);
  }
  return partialNodes;
}

/**
 * Applies removals this session already settled to one outgoing request that is
 * not the agent loop (ADR-0074): the checkpoint summary and the ask's own
 * `session.generate` request.
 *
 * The host rebuilds every request kind from its own stored conversation, so
 * those arrays still carry units the normal request removed. This function
 * re-applies the settled removals to that array through core's own prune merge
 * (the judged rows only; L1 and the dedupe stay with the normal request) and
 * does nothing else:
 *
 *   - it never asks: no `session.generate`, no table, no depth reading; the
 *     plan is core's own pass plan, used only to map units to their node and
 *     row on THIS array;
 *   - it never touches the meter, depth latch, idle or turn-end fact,
 *     `passRound`, `askFires`, `deferredApply` or the host's compaction
 *     `result` — the caller has none of those in its input;
 *   - it never mutates ask state. A stored verdict whose unit is absent from
 *     this array stays stored (ADR-0074 decision 3): the compaction hook may
 *     receive only the transcript being summarized, so absence is not proof the
 *     unit is gone. The same holds for a verdict a retention rule or a
 *     descriptor refuses here; the normal request's own apply settles those.
 *
 * What it does apply: the session's stored `askVerdicts` whose unit this array
 * carries (and the seen/install rules allow), plus the ledger's banked removals
 * for units the array still carries. A banked row is a whole-unit `forgetall`
 * with a blank summary, exactly as the deferred apply reads it, so the receipt
 * line the recall id already names is reused.
 *
 * The port must already hold `messages` (the caller observes it), because the
 * engine applies through the port's snapshot. `rewriteHistory: false` means a
 * rebuilt identify-identical request reappears with the unit present, so each
 * call that removes something writes its own `request:<kind>` event id; that is
 * the removal staying in effect, not a new removal. A second identical request
 * therefore lands the same single receipt on its own fresh array.
 */
export async function applyOpencodeSettledRemovals(
  input: OpencodeSettledApplyInput,
): Promise<OpencodeSettledApplyOutcome> {
  const { entry, messages, snapshot, window, journal } = input;
  /**
   * ISSUE-423's stale-verdict rule: a host compaction landed between the ask
   * that read the verdicts and the apply that would record them, so those
   * verdicts name an array the host rewrote. They are not applied here — the
   * normal path drops them — and the request-only path must not turn one into a
   * banked removal the rewrite was meant to retire. The ledger's banked rows are
   * already durable and still apply. An applied partial removal is the
   * exception (ISSUE-814): its verdict is applied here too, whatever
   * `staleVerdicts` says, because nothing else re-emits the lines it kept.
   */
  const staleVerdicts = entry.askVerdicts.size > 0 && entry.verdictGeneration !== null
    && entry.verdictGeneration !== entry.hostCompactionGeneration;
  const empty = (fields: Partial<OpencodeSettledApplyOutcome>): OpencodeSettledApplyOutcome => ({
    applied: false, removals: 0, skipped: 0, cancelled: 0, eventId: null, intentId: null,
    revision: snapshot.revision, staleVerdicts, ...fields,
  });
  // ADR-0130: an unknown window is no refusal here — "you dont need a window to
  // run a pass". A named window must still be a real bound; `null` is the
  // unknown-window pass and the engine event carries it through to the guard.
  if (window !== null && (!Number.isSafeInteger(window) || window <= 0)) {
    return empty({ reason: 'no-window' });
  }
  const excluded = input.excludeNodeIds;
  const round = input.round ?? Math.max(1, entry.passRound);
  let plan: PrunePassPlan | null;
  try {
    plan = buildOpencodePassPlan({
      sessionId: entry.sessionId, snapshot, messages, round,
      classes: entry.dedupeClasses,
      ...(excluded === undefined ? {} : { excludeNodeIds: excluded }),
    });
  } catch (error) {
    journal('request-only-error', { sessionId: entry.sessionId, requestKind: input.kind,
      stage: 'plan', message: error instanceof Error ? error.message : String(error) });
    return empty({ reason: 'plan-error' });
  }
  // No unit on this array: nothing can be removed and, deliberately, nothing is
  // settled either. A compaction prefix that carries no unit leaves every
  // stored verdict alone for the normal request.
  if (plan === null) return empty({ reason: 'no-units' });
  const unitBy = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const rowOfUnit = new Map(plan.askRows.map(row => [row.unit.id, row] as const));
  const nodeIds = snapshot.nodes.map(node => node.id);
  const live = opencodeLiveResults(messages, entry.sessionId);
  /**
   * The units the ledger already banked. Their applied row proves a prior
   * request carried them, so they are re-applied without a fresh seen mark and
   * without a new question (ISSUE-300 item 6); the array can still address each
   * one, which is the only thing this path checks.
   *
   * ISSUE-521 item 3: a banked unit whose prior removal KEPT lines is not
   * re-applied here. A blank whole-unit `forgetall` would take the lines that
   * removal kept, so the unit stays whole and the skip is named. The durable
   * applied row names the node id, which is the key `partial` holds.
   */
  const partialBanked = new Set<string>();
  /**
   * The last applied row that named each unit, as "removed only in part". An
   * earlier keeplines row is superseded by a later whole-unit row: the unit is
   * already gone, so a stale partial record must not block a proof for it. The
   * applied-plan map iterates in ledger order (seeded rows) and commit order
   * (live rows), so the last write wins.
   */
  const partialLast = new Map<string, boolean>();
  for (const applied of entry.appliedPlans.values()) {
    const partial = new Set(applied.partial ?? []);
    for (const nodeId of applied.partial ?? []) partialBanked.add(nodeId);
    for (const nodeId of applied.forgotten ?? []) {
      partialLast.set(nodeId, partial.has(nodeId));
    }
  }
  for (const nodeId of partialBanked) {
    if (!partialLast.has(nodeId)) partialLast.set(nodeId, true);
  }
  const bankedUnitIds = new Set<UnitId>();
  for (const row of plan.askRows) {
    if (opencodeBankedRemovalOf(row.unit.nodeId, entry.appliedPlans, messages,
      entry.sessionId, nodeIds)) {
      if (partialBanked.has(row.unit.nodeId)) {
        journal('forget-banked-partial', { sessionId: entry.sessionId,
          unitId: row.unit.id, nodeId: row.unit.nodeId, requestKind: input.kind,
          reason: 'this unit was removed only in part by a prior pass; a whole-unit re-apply '
            + 'would remove the lines that removal kept, so the unit stays whole' });
        continue;
      }
      bankedUnitIds.add(row.unit.id);
    }
  }
  /**
   * A read-only copy of the stored verdicts. When a host compaction made them
   * stale, only an applied partial removal stays in it (ISSUE-814, ISSUE-509):
   * its verdict alone re-emits the lines it kept, and a request-only request is
   * a request the removal must be absent from. The banked rows join it as a
   * whole-unit `forgetall` with a blank summary; nothing here is ever deleted
   * from `entry.askVerdicts`, whatever this array does or does not carry.
   */
  const spared = staleVerdicts ? appliedPartialVerdictUnitIds(entry, partialBanked) : null;
  const wanted = new Map<UnitId, WireAnswer>(spared === null
    ? [...entry.askVerdicts]
    : [...entry.askVerdicts].filter(([unitId]) => spared.has(unitId)));
  for (const unitId of bankedUnitIds) {
    if (wanted.has(unitId)) continue;
    wanted.set(unitId, { verdict: { unitId, action: 'forgetall', summary: '',
      answeredInRound: round } });
  }
  const rows: [string, Record<string, unknown>][] = [];
  const indices: number[] = [];
  let skipped = 0;
  for (const [unitId, answer] of wanted) {
    const unit = unitBy.get(unitId);
    const row = rowOfUnit.get(unitId);
    // The array cannot address this unit (a prefix without the recent tail, or
    // a host rebuild that dropped it). Keep the stored verdict for the normal
    // request: absence from this array is not proof the unit is gone.
    if (unit === undefined || row === undefined) { skipped += 1; continue; }
    if (excluded?.has(unit.nodeId) === true) { skipped += 1; continue; }
    if (!bankedUnitIds.has(unitId) && !isSeenUnit(unit, entry.seenNodeIds)) {
      skipped += 1;
      continue;
    }
    if (answer.verdict.action !== 'forgetall' && answer.verdict.action !== 'keeplines') {
      skipped += 1;
      continue;
    }
    const summary = answer.verdict.action === 'keeplines'
      ? answer.keeplinesSummary ?? ''
      : answer.verdict.summary ?? '';
    if (!bankedUnitIds.has(unitId) && opencodeRetentionOf(unit.nodeId, live) !== null) {
      skipped += 1;
      continue;
    }
    if (answer.verdict.action === 'keeplines') {
      rows.push([String(row.index), { keeplines: [
        ...answer.verdict.ranges.map(range => [range.from, range.to]), summary,
      ] }]);
      indices.push(row.index);
      continue;
    }
    rows.push([String(row.index), { forgetall: summary }]);
    indices.push(row.index);
  }
  /**
   * What rides this document (ADR-0074 decision 4). A `generate` request is
   * built from the host's whole stored conversation plus the ask prompt, so the
   * L1 and dedupe proofs it recomputes are the ones the main lane decided on
   * the same content: a committed L1 removal must stay in effect on the rebuilt
   * ask body, or the removed unit's bytes are re-sent and the prefix cache
   * misses (ISSUE-638).
   *
   * A compaction request is a different array: a prefix can prove a removal the
   * full request would not, and a proof landed here would be banked in
   * `appliedPlans`, so the full request would re-apply a removal it never
   * decided. The strip therefore stays for compaction.
   *
   * A proof is whole-unit by definition, so it must not take a unit whose last
   * banked state is a keeplines partial: the proof would remove the lines that
   * removal kept. The ask-row path names such a unit `forget-banked-partial`;
   * the proof lanes are filtered by the same node-id state and named
   * `l1-banked-partial`. Without that filter the generate keep would re-open
   * the hole the ask-row refusal closes.
   */
  const proofSkip = (
    removal: { readonly unitId: UnitId }, lane: 'l1' | 'dedupe',
  ): boolean => {
    const nodeId = unitBy.get(removal.unitId)?.nodeId;
    if (nodeId === undefined || partialLast.get(nodeId) !== true) return false;
    journal('l1-banked-partial', { sessionId: entry.sessionId, unitId: removal.unitId,
      nodeId, requestKind: input.kind, lane,
      reason: 'this unit was removed only in part by a prior pass; a whole-unit proof '
        + 'would remove the lines that removal kept, so the unit stays whole' });
    return true;
  };
  let settlePlan: PrunePassPlan;
  if (input.kind === 'generate') {
    const l1 = plan.l1.removals.filter(removal => !proofSkip(removal, 'l1'));
    const dedupe = plan.dedupe.removals.filter(removal => !proofSkip(removal, 'dedupe'));
    settlePlan = l1.length === plan.l1.removals.length
      && dedupe.length === plan.dedupe.removals.length
      ? plan
      : { ...plan, l1: { ...plan.l1, removals: l1 },
        dedupe: { ...plan.dedupe, removals: dedupe } };
  } else {
    settlePlan = plan.l1.removals.length === 0 && plan.dedupe.removals.length === 0
      ? plan
      : { ...plan, l1: { ...plan.l1, removals: [] },
        dedupe: { ...plan.dedupe, removals: [] } };
  }
  const proofOnly = settlePlan.l1.removals.length === 0
    && settlePlan.dedupe.removals.length === 0;
  // An ask-row document with no judged row and no proof has nothing to apply.
  // A proof-only `generate` document does: the engine carries the L1/dedupe
  // removals alone, and `nothing-applied` would re-send their bytes.
  if (rows.length === 0 && proofOnly) {
    return empty({ skipped, reason: 'nothing-applied' });
  }
  let document: PrunePassApplication;
  try {
    document = applyPruneAnswers(settlePlan,
      [JSON.stringify(Object.fromEntries(rows))], { indices, stamps: plan.stamps });
  } catch (error) {
    journal('request-only-error', { sessionId: entry.sessionId, requestKind: input.kind,
      stage: 'merge', message: error instanceof Error ? error.message : String(error) });
    return empty({ skipped, reason: 'merge-error' });
  }
  const rewrites = await appliedRewritesAt(entry.ledger, entry.sessionId, snapshot.revision);
  const eventId = opencodeRequestOnlyEventId(
    entry.sessionId, input.kind, snapshot.revision, rewrites);
  const cancelled = document.cancellations?.length ?? 0;
  /**
   * What the merged document carried, by lane. One field on the row
   * (ISSUE-638), so a reader sees an L1 proof ride a generate request without
   * reconstructing it from `removals`.
   */
  const origins = {
    l1: document.removals.filter(removal => removal.origin === 'l1').length,
    dedupe: document.removals.filter(removal => removal.origin === 'dedupe').length,
    ask: document.removals.filter(removal => removal.origin === 'l2').length,
  };
  if (document.removals.length === 0) {
    return empty({ skipped, cancelled, eventId, origins, reason: 'cancelled' });
  }
  let result: Awaited<ReturnType<OpencodeSessionEntry['engine']['process']>>;
  try {
    result = await entry.engine.process({
      kind: 'prune', eventId, round, verdicts: document, window,
    });
  } catch (error) {
    journal('request-only-error', { sessionId: entry.sessionId, requestKind: input.kind,
      stage: 'engine', eventId,
      message: error instanceof Error ? error.message : String(error) });
    return empty({ skipped, cancelled, eventId, origins, reason: 'engine-error' });
  }
  const committed = result.committed === true || entry.port.commit();
  const applied = committed && result.status === 'applied' && result.receipt !== null;
  // ISSUE-495: an applied row is durable, so the crash-window receipt has no
  // reader left. The same collection the normal apply makes.
  if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
  // ISSUE-638: a refusal is this port's own name for the plan it rejected
  // (`node-missing` names the node). The request-only row and the engine's
  // `abandoned` event carry it; a port factory that does not expose one leaves
  // both reason-only, as before.
  const refusal = entry.port.refusal?.() ?? null;
  return {
    applied, removals: document.removals.length, skipped, cancelled, eventId,
    intentId: result.intentId, origins,
    revision: snapshot.revision, staleVerdicts, status: result.status, committed,
    ...(refusal === null ? {} : { refusal }),
  };
}
