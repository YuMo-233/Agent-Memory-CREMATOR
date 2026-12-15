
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

export function opencodeAskEventId(
  sessionId: string, revision: string, rewrites: number,
): string {
  return rewrites === 0
    ? `oc:${sessionId}:ask:${revision}`
    : `oc:${sessionId}:ask:${revision}#${String(rewrites + 1)}`;
}

export function opencodeRequestOnlyEventId(
  sessionId: string, kind: OpencodeRequestOnlyKind, revision: string, rewrites: number,
): string {
  const base = `oc:${sessionId}:request:${kind}:${revision}`;
  return rewrites === 0 ? base : `${base}#${String(rewrites + 1)}`;
}

export async function appliedRewritesAt(
  ledger: Ledger, sessionId: string, revision: string,
): Promise<number> {
  let rewrites = 0;
  for await (const { event } of ledger.events(sessionId)) {
    if (event.kind === 'applied' && event.receipt.baseRevision === revision) rewrites += 1;
  }
  return rewrites;
}

export interface OpencodeAskApplyInput {
  readonly entry: OpencodeSessionEntry;
  readonly messages: readonly OpencodeMessage[];
  readonly snapshot: SessionSnapshot;
  readonly window: number;
  readonly hostWindow?: number | null;
  readonly plan?: PrunePassPlan | null;
  readonly round?: number;
  readonly answers?: ReadonlyMap<UnitId, WireAnswer>;
  readonly bankedRows?: readonly PruneAskRow[];
  readonly appliedPlans?: OpencodeAppliedPlanIndex;
  readonly keepAbsentVerdicts?: boolean;
  readonly journal: (kind: OpencodeJournalKind, fields: Record<string, unknown>) => void;
  readonly onApplied?: (applied: {
    readonly removals: number;
    readonly bytes: number;
    readonly wholeBytes?: number;
    readonly keptLines?: number;
    readonly droppedLines?: number;
  }) => void;
  readonly onWithheld?: (outcome: {
    readonly withheld: readonly PruneWithheldVerdict[];
    readonly answers: ReadonlyMap<UnitId, WireAnswer>;
    readonly units: readonly { readonly id: UnitId; readonly nodeId: NodeId }[];
  }) => void | Promise<void>;
}

export function releaseCancelledUnits(
  entry: OpencodeSessionEntry,
  cancellations: readonly { readonly unitId: UnitId;
    readonly origin: 'l1' | 'dedupe' | 'l2' }[],
): void {
  for (const cancellation of cancellations) {
    const hadVerdict = entry.askVerdicts.delete(cancellation.unitId);
    if (!hadVerdict) continue;
    entry.askedUnitIds.delete(cancellation.unitId);
    entry.retriedUnitIds.delete(cancellation.unitId);
    entry.refusedRetriedUnitIds.delete(cancellation.unitId);
  }
}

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
    if (input.keepAbsentVerdicts === true) return false;
    for (const unitId of entry.askVerdicts.keys()) {
      entry.askedUnitIds.delete(unitId);
      entry.retriedUnitIds.delete(unitId);
      entry.refusedRetriedUnitIds.delete(unitId);
    }
    entry.askVerdicts.clear();
    entry.durableAskVerdicts.clear();
    entry.persistAskState();
    return false;
  }
  const unitBy = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const rowOfUnit = new Map(plan.askRows.map(row => [row.unit.id, row] as const));
  const wanted = new Map<UnitId, WireAnswer>(entry.askVerdicts);
  for (const [unitId, answer] of input.answers ?? []) wanted.set(unitId, answer);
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
    if (unit === undefined || row === undefined
      || (!bankedUnitIds.has(unitId) && !isSeenUnit(unit, entry.seenNodeIds))) {
      if (input.keepAbsentVerdicts === true) continue;
      entry.askVerdicts.delete(unitId);
      if (!bankedUnitIds.has(unitId)) {
        entry.askedUnitIds.delete(unitId);
        entry.retriedUnitIds.delete(unitId);
        entry.refusedRetriedUnitIds.delete(unitId);
      }
      continue;
    }
    if (answer.verdict.action !== 'forgetall' && answer.verdict.action !== 'keeplines') {
      entry.askVerdicts.delete(unitId);
      continue;
    }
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
    journal('ask-error', { sessionId: entry.sessionId, origin: 'step', stage: 'merge',
      message: error instanceof Error ? error.message : String(error) });
    entry.persistAskState();
    return false;
  }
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
  if (input.onWithheld !== undefined && (document.withheld?.length ?? 0) > 0) {
    try {
      await input.onWithheld({
        withheld: document.withheld ?? [],
        answers: wanted,
        units: plan.units,
      });
    } catch (error) {
      journal('ask-error', { sessionId: entry.sessionId, origin: 'step',
        stage: 'window-pending', message: error instanceof Error ? error.message : String(error) });
    }
  }
  let withheldKeepDeleted = false;
  for (const verdict of document.withheld ?? []) {
    if (verdict.kind !== 'tool-call-arguments' || verdict.action !== 'forgetall') continue;
    withheldKeepDeleted = entry.keptUnits.delete(verdict.unitId) || withheldKeepDeleted;
  }
  if (withheldKeepDeleted) entry.persistAskState();
  if (document.removals.length === 0) {
    entry.persistAskState();
    return false;
  }
  if (plan.l1.removals.length + plan.dedupe.removals.length > 0) {
    entry.passRemovalsApplied = true;
  }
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
    for (const removal of document.removals) {
      entry.keptUnits.delete(removal.unitId);
      if (entry.askVerdicts.get(removal.unitId)?.verdict.action === 'keeplines') continue;
      entry.durableAskVerdicts.delete(removal.unitId);
    }
  }
  if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
  const refusal = entry.port.refusal?.() ?? null;
  const recallIds = applied
    ? recallIdsByForgottenNode(messages, result.intentId) : new Map<string, string>();
  for (const removal of document.removals) {
    const nodeId = unitBy.get(removal.unitId)?.nodeId ?? null;
    journal('ask-apply', {
      sessionId: entry.sessionId, eventId, round: plan.round,
      unitId: removal.unitId, nodeId,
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
      } catch {  }
    }
  }
  entry.persistAskState();
  return applied;
}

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

export type OpencodeRequestOnlyKind = 'compaction' | 'generate';

export type OpencodeRequestOnlyReason =
  | 'no-session' | 'no-array' | 'nothing-settled' | 'busy'
  | 'ask-wait-expired'
  | 'ask-waited'
  | 'no-window' | 'no-units' | 'nothing-applied' | 'cancelled'
  | 'plan-error' | 'merge-error' | 'engine-error';

export interface OpencodeSettledApplyInput {
  readonly entry: OpencodeSessionEntry;
  readonly kind: OpencodeRequestOnlyKind;
  readonly messages: readonly OpencodeMessage[];
  readonly snapshot: SessionSnapshot;
  readonly window: number | null;
  readonly round?: number;
  readonly excludeNodeIds?: ReadonlySet<NodeId>;
  readonly journal: (kind: OpencodeJournalKind, fields: Record<string, unknown>) => void;
}

export interface OpencodeSettledApplyOutcome {
  readonly applied: boolean;
  readonly removals: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly staleVerdicts: boolean;
  readonly intentId: string | null;
  readonly eventId: string | null;
  readonly revision: string;
  readonly status?: string;
  readonly committed?: boolean;
  readonly reason?: OpencodeRequestOnlyReason;
  readonly origins?: {
    readonly l1: number; readonly dedupe: number; readonly ask: number;
  };
  readonly refusal?: OpencodeApplyRefusal;
}

export function appliedPartialVerdictUnitIds(
  entry: OpencodeSessionEntry, partialNodes: ReadonlySet<string>,
): ReadonlySet<UnitId> {
  const unitIds = new Set<UnitId>();
  for (const [unitId, verdict] of entry.durableAskVerdicts) {
    if (partialNodes.has(verdict.nodeId)) unitIds.add(unitId);
  }
  return unitIds;
}

export function appliedPartialNodeIds(entry: OpencodeSessionEntry): ReadonlySet<string> {
  const partialNodes = new Set<string>();
  for (const plan of entry.appliedPlans.values()) {
    for (const nodeId of plan.partial ?? []) partialNodes.add(nodeId);
  }
  return partialNodes;
}

export async function applyOpencodeSettledRemovals(
  input: OpencodeSettledApplyInput,
): Promise<OpencodeSettledApplyOutcome> {
  const { entry, messages, snapshot, window, journal } = input;
  const staleVerdicts = entry.askVerdicts.size > 0 && entry.verdictGeneration !== null
    && entry.verdictGeneration !== entry.hostCompactionGeneration;
  const empty = (fields: Partial<OpencodeSettledApplyOutcome>): OpencodeSettledApplyOutcome => ({
    applied: false, removals: 0, skipped: 0, cancelled: 0, eventId: null, intentId: null,
    revision: snapshot.revision, staleVerdicts, ...fields,
  });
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
  if (plan === null) return empty({ reason: 'no-units' });
  const unitBy = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const rowOfUnit = new Map(plan.askRows.map(row => [row.unit.id, row] as const));
  const nodeIds = snapshot.nodes.map(node => node.id);
  const live = opencodeLiveResults(messages, entry.sessionId);
  const partialBanked = new Set<string>();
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
  if (result.status === 'applied') entry.collectSettledReceipt(result.intentId);
  const refusal = entry.port.refusal?.() ?? null;
  return {
    applied, removals: document.removals.length, skipped, cancelled, eventId,
    intentId: result.intentId, origins,
    revision: snapshot.revision, staleVerdicts, status: result.status, committed,
    ...(refusal === null ? {} : { refusal }),
  };
}
