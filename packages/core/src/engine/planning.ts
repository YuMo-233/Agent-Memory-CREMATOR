import { EpisodeTracker } from '../episodes/tracker.js';
import type { Episode } from '../episodes/types.js';
import { pruneVerdicts, pruneWindow } from '../guard/checks-verdicts.js';
import { computeFreshZone } from '../guard/fresh-zone.js';
import type { PruneRemoval } from '../prune/pass-merge.js';
import { isProofRuleId } from '../rules/types.js';
import type { Note, Operation, ProofKind, Removal, RulePlan } from '../rules/types.js';
import type { LineRange } from '../types/identity.js';
import type { SessionSnapshot } from '../types/transcript.js';
import type { ProcessingUnit } from '../units/types.js';
import { planVerdictApplication } from '../verdicts/plan.js';
import type { VerdictBatch } from '../verdicts/types.js';
import { estimatedContentTokens, judgeWindow, unitsFromWindow } from './protocol.js';
import { planForget } from './forget.js';
import type { EngineInput, EngineOptions } from './types.js';

export function detectEpisodes(options: EngineOptions, snapshot: SessionSnapshot): readonly Episode[] {
  return new EpisodeTracker({ noNewPathSteps: options.config.thresholds.episodeNoNewPathSteps }).detect({
    sessionId: snapshot.sessionId,
    results: snapshot.nodes.filter(node => node.kind === 'tool-result'),
    currentStepOrdinal: snapshot.currentStepOrdinal,
    completedThroughTurnOrdinal: snapshot.completedThroughTurnOrdinal,
  });
}

export function planVerdicts(
  snapshot: SessionSnapshot, units: readonly ProcessingUnit[], batch: VerdictBatch,
): RulePlan[] {
  const removable = units.filter(unit => unit.apply !== "withheld");
  const plan = planVerdictApplication({
    state: judgeWindow(removable, batch), baseRevision: snapshot.revision, nodes: snapshot.nodes,
  });
  return plan === null ? [] : [plan];
}

export function planPrune(
  options: EngineOptions, snapshot: SessionSnapshot,
  event: Extract<EngineInput, { readonly kind: 'prune' }>,
): RulePlan[] {
  const units = unitsFromWindow(
    snapshot, options.sessionId, options.config.protocol.barBytes, pruneWindow(event),
  );
  return [
    ...planVerdicts(snapshot, units, pruneVerdicts(event)),
    ...planDedupeProofs(snapshot, units, event.verdicts.removals),
  ];
}

function planDedupeProofs(
  snapshot: SessionSnapshot, units: readonly ProcessingUnit[],
  removals: readonly PruneRemoval[],
): RulePlan[] {
  const byUnit = new Map(units.map(unit => [unit.id, unit] as const));
  const order: ProofKind[] = [];
  const planned = new Map<ProofKind, {
    readonly removals: Removal[]; readonly notes: Note[]; readonly operations: Operation[];
  }>();
  for (const removal of removals) {
    if (removal.origin !== 'dedupe') continue;
    if (!isProofRuleId(removal.rule)) continue;
    const unit = byUnit.get(removal.unitId);
    if (unit === undefined) continue;
    const proofKind: ProofKind = removal.rule;
    let plan = planned.get(proofKind);
    if (plan === undefined) {
      plan = { removals: [], notes: [], operations: [] };
      planned.set(proofKind, plan);
      order.push(proofKind);
    }
    const removalId = `dedupe:${unit.id}`;
    const noteId = `dedupe-receipt:${unit.id}`;
    const title = proofKind === "call-echo"
      ? `call echo ${unit.path ?? unit.nodeId}`
      : `superseded snapshot ${unit.path ?? unit.nodeId}`;
    plan.removals.push({ id: removalId, title,
      sources: [{ source: { ...unit.source }, ranges: [{ ...unit.span.byteRange }] }] });
    plan.notes.push({ id: noteId, kind: 'proof-receipt', proofKind, removalId,
      unitId: unit.id, path: unit.path ?? unit.nodeId, ranges: dedupeReceiptRanges(unit) });
    plan.operations.push({ kind: 'proof', proofKind, removalId, unitId: unit.id, noteId });
  }
  return order.map(proofKind => {
    const plan = planned.get(proofKind);
    return { ruleId: proofKind, baseRevision: snapshot.revision,
      removals: plan?.removals ?? [], notes: plan?.notes ?? [],
      operations: plan?.operations ?? [] };
  });
}

function dedupeReceiptRanges(unit: ProcessingUnit): readonly LineRange[] {
  const { byteRange } = unit.span;
  const wholeNode = byteRange.startByte === 0 && byteRange.endByteExclusive === unit.source.byteLength;
  return wholeNode || unit.span.lineRange === null ? [] : [unit.span.lineRange];
}

export function planApplication(
  options: EngineOptions, input: EngineInput, snapshot: SessionSnapshot,
  episodes: readonly Episode[], sealedEpisodeIds: readonly string[], nowMs: number,
): RulePlan[] {
  if (input.kind === 'prune') return planPrune(options, snapshot, input);
  if (input.kind === 'forget') return planForget(options, snapshot, input.request);
  const freshZone = computeFreshZone(snapshot, options.config);
  const estimated = estimatedContentTokens(options.meter, snapshot, null, null);
  const reserved = new Set<string>();
  const plans: RulePlan[] = [];
  for (const rule of options.rules) {
    try {
      const plan = rule.plan(structuredClone({
        input, snapshot, capabilities: options.capabilities, config: options.config,
        freshZone, episodes, sealedEpisodeIds, reservedNodeIds: [...reserved],
        estimatedContentTokens: estimated, latestUsage: options.meter.latest(), nowMs,
      }));
      if (plan === null) continue;
      const copy = structuredClone(plan);
      for (const removal of copy.removals) {
        for (const source of removal.sources) reserved.add(source.source.nodeId);
      }
      plans.push(copy.ruleId === rule.id ? copy
        : { ...copy, baseRevision: `${snapshot.revision}:invalid-rule` });
    } catch {
      plans.push({ ruleId: rule.id, baseRevision: `${snapshot.revision}:invalid`,
        removals: [], notes: [], operations: [] });
    }
  }
  return plans;
}
