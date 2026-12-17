import { EpisodeTracker, UnitTracker } from '@cremator/core';
import {
  applyPruneAnswers, ForkError, hashMessage, hashSystem, hashTools,
  isTwoVerdictGrammar, planPrunePass, seedFork,
} from '@cremator/core';
import type {
  DedupeClasses, Episode, PruneAskScope, PruneAskTurns, PrunePlanGrammar, PruneCallFacts,
  PrunePassApplication, PrunePassPlan, PruneWithheldVerdict, SessionSnapshot,
  ToolResultNode, UnitId, WireAnswer, WireFork,
} from '@cremator/core';
import type { DshScopeItem, DshTranscriptItem } from './envelope.js';
import { isDshToolResultItem } from './envelope.js';
import { runTables } from './judge-tables.js';
import type { TableLoopOutcome } from './judge-tables.js';
import { forgetForkPrefix, rememberForkPrefix } from './fork-prefix.js';
import type { ForkPrefix } from './fork-prefix.js';
import type { MountJournal } from './journal-kinds.js';
import { messageOf } from './llm-ask.js';
import type { CapturedMainRequest } from './main-wire.js';
import type { DshLlmService } from './plugin.js';
import { journalPruneRecord, recordOnlyOutcome } from './prune-record.js';
import type { PruneRefusalReason, RecordOnlyPruneOutcome } from './prune-record.js';
import { retryRefusedRows } from './prune-retry.js';
import type { JudgeRoute } from './route.js';
import { dshRetentionOf } from './retention.js';
import { checkpointKindLabel } from './checkpoint-card.js';

export type { PruneRefusalReason, PruneSummaryTrace, RecordOnlyPruneOutcome } from './prune-record.js';
export { PRUNE_COMMAND } from './prune-record.js';

export interface RecordOnlyPruneOptions {
  readonly sessionId: string;
  readonly snapshot: SessionSnapshot;
  readonly transcript: readonly DshTranscriptItem[];
  readonly scopeTranscript?: readonly DshScopeItem[];
  readonly round: number;
  readonly barBytes: number;
  readonly episodeNoNewPathSteps: number | null;
  readonly llm?: DshLlmService;
  readonly route: () => { readonly provider: string; readonly model: string } | null;
  readonly seed: () => CapturedMainRequest | null;
  readonly journal: MountJournal;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly classes?: DedupeClasses;
  readonly askScope?: PruneAskScope;
  readonly turns?: PruneAskTurns;
  readonly withheldUnitIds?: ReadonlySet<UnitId>;
  readonly grammar?: PrunePlanGrammar;
  readonly firstTrigger?: boolean;
  readonly onTableAskLeft?: () => void;
  /** Default true. A prefetch passes false so it never overwrites or forgets the
   * main thread's fork-prefix cache; it may still read it through forkPrefixFor. */
  readonly rememberPrefix?: boolean;
}

export function callFactsOf(transcript: readonly DshTranscriptItem[],
  scopeItems: readonly DshScopeItem[] = []): ReadonlyMap<string, PruneCallFacts> {
  const facts = new Map<string, PruneCallFacts>();
  for (const item of transcript) {
    if (!isDshToolResultItem(item) || facts.has(item.id)) continue;
    const key = item.target?.key;
    facts.set(item.id, {
      ...(item.toolName.length > 0 ? { toolName: item.toolName } : {}),
      ...(key === undefined || key.length === 0 ? {} : { targetPath: key }),
    });
  }
  for (const item of scopeItems) {
    if (facts.has(item.id)) continue;
    if (item.kind === 'checkpoint-card') {
      // The row names the producer's own kind (never a tool name or a path):
      // `[checkpoint <source kind>]` keeps a card row distinguishable from a
      // user message without inventing facts about a file.
      const kind = checkpointKindLabel(item.sourceKind, '');
      facts.set(item.id, { toolName: kind.length > 0 ? `checkpoint ${kind}` : 'checkpoint' });
      continue;
    }
    if (item.kind !== 'tool-call-arguments') continue;
    const label = [item.toolName, item.targetPath, 'arguments']
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ');
    facts.set(item.id, { toolName: label.length > 0 ? label : 'arguments' });
  }
  return facts;
}

function nodesOf(snapshot: SessionSnapshot): readonly ToolResultNode[] {
  return snapshot.nodes.filter((node): node is ToolResultNode => node.kind === 'tool-result');
}

export async function runRecordOnlyPrune(
  options: RecordOnlyPruneOptions,
): Promise<RecordOnlyPruneOutcome> {
  const { sessionId, journal } = options;
  const snapshot = options.snapshot;
  const allUnits = new UnitTracker({ sessionId, barBytes: options.barBytes }).units(snapshot);
  const scopedUnits = options.askScope === 'expanded'
    ? allUnits : allUnits.filter(unit => unit.apply !== 'withheld');
  const units = scopedUnits.filter(unit => {
    const verdict = dshRetentionOf(unit.nodeId, options.transcript);
    if (verdict === null) return true;
    journal('prune-retained', { sessionId, round: options.round, unitId: unit.id,
      nodeId: unit.nodeId, byteLength: unit.byteLength, reason: verdict.code,
      containedInNodeId: verdict.containedInNodeId });
    return false;
  });
  const nodes = nodesOf(snapshot);
  const episodes: readonly Episode[] = new EpisodeTracker({
    noNewPathSteps: options.episodeNoNewPathSteps,
  }).detect({ sessionId, results: nodes,
    currentStepOrdinal: snapshot.currentStepOrdinal,
    completedThroughTurnOrdinal: snapshot.completedThroughTurnOrdinal });
  const plan = planPrunePass({
    units, nodes, episodes,
    transcriptNodes: snapshot.nodes,
    ...(snapshot.scopeNodes === undefined ? {} : { scopeNodes: snapshot.scopeNodes }),
    callFacts: callFactsOf(options.transcript, options.scopeTranscript),
    round: options.round,
    classes: options.classes ?? {},
    grammar: options.grammar ?? '3option',
    ...(options.withheldUnitIds === undefined || options.withheldUnitIds.size === 0
      ? {} : { withheldUnitIds: options.withheldUnitIds }),
  });
  journal('prune-plan', { sessionId, round: plan.round, units: units.length,
    askRows: plan.askRows.length, tables: plan.tables.length,
    l1Removals: plan.l1.removals.length, dedupeRemovals: plan.dedupe.removals.length,
    dedupeRefusals: plan.dedupe.refusals.length, grammar: plan.grammar,
    askOnly: plan.askOnly.size, alreadyWithheld: plan.alreadyWithheld.length });

  let route: JudgeRoute | null = null;
  let routeMessage: string | undefined;
  try { route = options.route(); }
  catch (error) { routeMessage = messageOf(error); }

  const refusedFor = refusalOf(options.llm, route);
  if (refusedFor !== null || options.llm === undefined) {
    const outcome = recordOnlyOutcome(plan, null, refusedFor ?? 'no-llm-service', 0);
    journal('prune-off', { sessionId, round: plan.round,
      reason: refusedFor ?? 'no-llm-service', askRows: plan.askRows.length,
      ...(routeMessage === undefined ? {} : { message: routeMessage }) });
    journalPruneRecord(sessionId, outcome, journal);
    return outcome;
  }

  if (plan.askRows.length === 0) {
    const application = applyPruneAnswers(plan, [], { indices: [], stamps: plan.stamps });
    const outcome = recordOnlyOutcome(plan, application, null, 0);
    journalPruneRecord(sessionId, outcome, journal);
    return outcome;
  }

  const seeded = seedOnce(options, journal);
  if (seeded === null) {
    journal('prune-unseeded', { sessionId, round: plan.round,
      askRows: plan.askRows.length, reason: 'no-seed',
      message: 'the live surface did not project a conversation start; no fork can be made' });
    const outcome = recordOnlyOutcome(plan, null, 'no-seed', 0);
    journalPruneRecord(sessionId, outcome, journal);
    return outcome;
  }
  const fork = forkOf(seeded, options, journal);
  if (fork === null) {
    const outcome = recordOnlyOutcome(plan, null, 'seed-refused', 0);
    journalPruneRecord(sessionId, outcome, journal);
    return outcome;
  }
  const localPrefix = localPrefixOf(seeded);

  const loop = await runTables({ sessionId, round: plan.round, fork,
    rows: plan.askRows, stamps: plan.stamps, llm: options.llm,
    route, journal, grammar: plan.grammar,
    ...(options.turns === undefined ? {} : { turns: options.turns }),
    ...(options.firstTrigger === undefined ? {} : { firstTrigger: options.firstTrigger }),
    ...(options.onTableAskLeft === undefined ? {} : { onTableAskLeft: options.onTableAskLeft }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(seeded.toolHistory === undefined ? {} : { toolHistory: seeded.toolHistory }),
    ...(seeded.reasoningEffort === undefined
      ? {} : { reasoningEffort: seeded.reasoningEffort }),
    ...(localPrefix === null ? {} : { localPrefix }) });
  const corrected = await retryRefusedRows({ sessionId, round: plan.round,
    rows: plan.askRows, loop, stamps: plan.stamps, llm: options.llm,
    route, journal, grammar: plan.grammar,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(seeded.toolHistory === undefined ? {} : { toolHistory: seeded.toolHistory }),
    ...(seeded.reasoningEffort === undefined
      ? {} : { reasoningEffort: seeded.reasoningEffort }),
    ...(localPrefix === null ? {} : { localPrefix }) });
  const application = mergeSettled(plan, corrected);
  const keepAllUnitIds = [...corrected.kept.values()]
    .filter(row => row.answer.verdict.action === 'keepall')
    .map(row => row.unitId);
  const outcome = recordOnlyOutcome(plan, application, null, corrected.answeredTables,
    { tables: corrected.attempts, pass: corrected.attemptTotals }, keepAllUnitIds);
  journalPruneRecord(sessionId, outcome, journal);
  journalWithheld(sessionId, plan.round, application.withheld ?? [], journal);
  for (const removal of application.removals) {
    journal('prune-verdict', { sessionId, round: plan.round, unitId: removal.unitId,
      origin: removal.origin,
      ...(removal.origin === 'dedupe' ? { rule: removal.rule }
        : { action: removal.action,
          ...(removal.origin === 'l1' ? { rule: removal.rule } : {}) }) });
  }
  return outcome;
}

function journalWithheld(sessionId: string, round: number,
  withheld: readonly PruneWithheldVerdict[], journal: MountJournal): void {
  for (const verdict of withheld) {
    journal('prune-withheld', { sessionId, round, unitId: verdict.unitId,
      unitKind: verdict.kind, action: verdict.action,
      answeredInRound: verdict.answeredInRound });
  }
}

function mergeSettled(plan: PrunePassPlan, loop: TableLoopOutcome): PrunePassApplication {
  const answered = [...loop.kept.entries()]
    .filter(([, row]) => !isTwoVerdictGrammar(plan.grammar)
      || plan.askOnly.has(row.unitId)
      || row.answer.verdict.action !== 'keepall')
    .sort(([left], [right]) => left - right);
  const text = answered.length === 0 ? [] : [JSON.stringify(Object.fromEntries(
    answered.map(([index, row]) => [String(index), wireAnswerOf(row.answer)])))];
  const base = applyPruneAnswers(plan, text, {
    indices: answered.map(([index]) => index), stamps: plan.stamps });
  const rows = new Map(plan.askRows.map(row => [row.index, row] as const));
  const position = new Map(plan.units.map((unit, at) => [unit.id, at] as const));
  const refused = [...base.refused];
  for (const [index, refusal] of loop.refused) {
    const row = rows.get(index);
    if (row === undefined) continue;
    refused.push({ unitId: row.unit.id, index, code: refusal.code,
      message: refusal.message, wireCode: refusal.wireCode, answerIndex: refusal.table });
  }
  refused.sort((left, right) => (position.get(left.unitId) ?? 0) - (position.get(right.unitId) ?? 0));
  const rejected = loop.rejected.map(entry => ({ key: entry.key, index: entry.index,
    code: entry.code, message: entry.message, answerIndex: entry.table }));
  const wholeKeeps = isTwoVerdictGrammar(plan.grammar)
    ? [...loop.kept.values()]
      .filter(row => !plan.askOnly.has(row.unitId)
        && row.answer.verdict.action === 'keepall')
      .map(row => ({ unitId: row.unitId, action: 'keepall' as const }))
    : [];
  return { ...base, refused, rejected,
    wholeKeeps: [...(base.wholeKeeps ?? []), ...wholeKeeps] };
}

function wireAnswerOf(answer: WireAnswer): Readonly<Record<string, unknown>> {
  const verdict = answer.verdict;
  if (verdict.action === 'keepall') return { keepall: true };
  if (verdict.action === 'forgetall') return { forgetall: verdict.summary ?? '' };
  if (verdict.action === 'forgetlines') {
    return { forgetlines: [...verdict.ranges.map(range => [range.from, range.to]),
      answer.forgetlinesSummary ?? ''] };
  }
  return { keeplines: [...verdict.ranges.map(range => [range.from, range.to]),
    answer.keeplinesSummary ?? ''] };
}

function localPrefixOf(seeded: CapturedMainRequest): ForkPrefix | null {
  const raw = seeded.rawMessages;
  if (!Array.isArray(raw)) return null;
  const projectedCount = seeded.wire.messages.length;
  if (projectedCount === 0 || raw.length < projectedCount) return null;
  return {
    messages: raw as ForkPrefix['messages'],
    projectedCount,
    toolHistory: seeded.toolHistory,
    systemHash: hashSystem(seeded.wire.system),
    toolsHash: hashTools(seeded.wire.tools),
    projectedHash: hashMessage(seeded.wire.messages),
    ...(seeded.reasoningEffort === undefined
      ? {} : { reasoningEffort: seeded.reasoningEffort }),
  };
}

function seedOnce(options: RecordOnlyPruneOptions, journal: MountJournal): CapturedMainRequest | null {
  try { return options.seed(); }
  catch (error) {
    journal('prune-seed-refused', { sessionId: options.sessionId, round: options.round,
      code: null, message: messageOf(error) });
    return null;
  }
}

function forkOf(seeded: CapturedMainRequest, options: RecordOnlyPruneOptions,
  journal: MountJournal): WireFork | null {
  try {
    const fork = seedFork(seeded.wire);
    const raw = seeded.rawMessages ?? null;
    if (options.rememberPrefix !== false) {
      rememberForkPrefix(options.sessionId, { system: seeded.wire.system,
        tools: seeded.wire.tools, projected: seeded.wire.messages, raw,
        toolHistory: seeded.toolHistory, reasoningEffort: seeded.reasoningEffort });
    }
    journal('prune-seed', { sessionId: options.sessionId, round: options.round,
      seedHash: seeded.seedHash, systemFromMessage: seeded.systemFromMessage,
      droppedMessages: seeded.droppedMessages, droppedBlocks: seeded.droppedBlocks,
      messages: seeded.wire.messages.length, tools: seeded.wire.tools.length,
      rawPrefix: raw === null ? 0 : raw.length });
    return fork;
  } catch (error) {
    journal('prune-seed-refused', { sessionId: options.sessionId, round: options.round,
      code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
    if (options.rememberPrefix !== false) forgetForkPrefix(options.sessionId);
    return null;
  }
}

function refusalOf(llm: DshLlmService | undefined, route: JudgeRoute | null): PruneRefusalReason | null {
  if (llm === undefined) return 'no-llm-service';
  if (route === null || route.provider.trim() === '' || route.model.trim() === '') {
    return 'not-configured';
  }
  return null;
}
