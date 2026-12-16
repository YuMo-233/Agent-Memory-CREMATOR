/**
 * The big prune's mount wiring, record-only (ISSUE-022 chunk 5; ADR-0009), and
 * its ask shape: a fork of main's live surface as a wire request, grown append-only
 * (ISSUE-027; ADR-0010).
 *
 * One pass over the mount's own state: units and nodes from the authoritative
 * snapshot, episodes from the tracker the engine already uses. `planPrunePass`
 * runs L1, numbers every remaining unit,
 * and splits the display; the caller hands the pass its seed, which on the
 * mount is a projection of the live surface (ISSUE-553), and `seedFork` copies
 * it byte-for-byte under a hash assertion before the pass grows it through
 * `./judge-tables.ts` — the shared table loop — appending each prune table
 * as a new user turn and reading each reply through the core's
 * `parsePruneAnswer`. Only a main-purpose request can be captured at all
 * (`captureMainRequest` refuses every other purpose, `src/main-wire.ts:218-230`), so
 * the host's own compaction request never enters the captured prefix. The contract, the
 * table and the final line ride INSIDE the ask text: the fork's system slot and
 * tools come from main's last captured request when one exists; with no capture
 * the slot is `''` and the tools come from the host's logged request header
 * (`hostSeedPrefix`, ISSUE-606). Untouched either way, because replacing them
 * would change byte 0 of the prefix the fork exists to have served from cache.
 *
 * The tables are the pass's: one table asks every eligible unit (the 12-row cap
 * of ADR-0009 §Amendment 2026-10-24 was removed by the 2026-11-16 owner ruling
 * recorded in ADR-0060 §Amendment), and a refused row is final there: the pass's
 * one retry is the correction turn, never a catch-up table (ADR-0022 §6;
 * ISSUE-1224). `plan.tables` stays ACCOUNTING ONLY: its token estimate is the
 * record's `estTokens`, not the send split.
 *
 * Record-only is structural, not a flag: nothing here calls the engine, the
 * port or the host. There is no append, no receipt, no recall id and no ledger
 * kind. The result is counts (`pruneRecordOf`) plus the judged removals, which
 * the caller may journal and a rig may assert on.
 *
 * Fail-open: no model seam, no route, no captured seed, a dead stream, bad JSON
 * — every one is a named journal record and the units stay. The pass grants one
 * retry, and only inside itself: the informed correction turn over the refused
 * rows (ADR-0022 §6), never a retry across passes.
 */
import { EpisodeTracker, UnitTracker } from '@cremator/core';
import {
  applyPruneAnswers, ForkError, isTwoVerdictGrammar, planPrunePass, seedFork,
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
  /** The authoritative snapshot the units and nodes come from. */
  readonly snapshot: SessionSnapshot;
  /** The port's items: the history the ask renders and the whole calls it names. */
  readonly transcript: readonly DshTranscriptItem[];
  /**
   * The port's scope items (ADR-0079), beside `transcript`. They carry the
   * label metadata an arguments row needs — the `tool/call` row's tool name and
   * the target it named — which the surface list does not repeat. Omitted means
   * the caller holds no scope items: the expanded rows still ask, under their
   * bare `arguments` marker.
   */
  readonly scopeTranscript?: readonly DshScopeItem[];
  /** The pass ordinal; the caller owns it so two passes never share a stamp. */
  readonly round: number;
  /** Same bar the engine's own `UnitTracker` uses (`config.barBytes`). */
  readonly barBytes: number;
  /** Same threshold the engine's episode detection uses. */
  readonly episodeNoNewPathSteps: number | null;
  /** The host's model seam; absent means the pass records its L1 layer only. */
  readonly llm?: DshLlmService;
  /** The host route the asks go to, snapshotted ONCE per pass (ISSUE-349). */
  readonly route: () => { readonly provider: string; readonly model: string } | null;
  /**
   * The pass's seed wire; on the mount it is a projection of the live surface
   * (ISSUE-553), not a copy of a captured request. Null means no fork can be
   * seeded, so the pass asks nothing and fails open. Required: a prune ask has
   * no other shape on the live path (ISSUE-027).
   */
  readonly seed: () => CapturedMainRequest | null;
  readonly journal: MountJournal;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Which superseded-read dedupe classes run (ADR-0037; ISSUE-145), passed straight
   * from the mount's resolved config. Absent means every class is off — today's
   * pass, byte for byte.
   */
  readonly classes?: DedupeClasses;
  /**
   * The table's unit scope (ADR-0079), resolved by the mount. Absent is
   * `results`: tool results only, byte for byte today's rows. `expanded` adds
   * the two declared scope kinds as tableable, withheld units — judged and
   * recorded, never applied.
   */
  readonly askScope?: PruneAskScope;
  /**
   * The bulk ask's turn layout (ADR-0081), resolved by the mount. Absent keeps
   * this direct caller's shipped bytes: one table, one turn. `single` states the
   * same ask explicitly; `per-kind` grows one fork in up to three turns — tool
   * results, reasoning, arguments — each the shipped `jsonl-20-nokeepall`
   * message over that turn's rows, global indices, the end anchor on the last
   * turn, and one correction after the final answer. `per-kind` needs a
   * two-verdict grammar; `3option` has no per-kind spelling and is refused.
   */
  readonly turns?: PruneAskTurns;
  /**
   * Unit ids an earlier pass already judged and withheld (ADR-0079), read from
   * the durable round file by the mount. The row builder excludes them so a
   * withheld unit is not re-asked while its bytes stand; a changed body mints a
   * new id and is asked again. Omitted excludes nothing.
   */
  readonly withheldUnitIds?: ReadonlySet<UnitId>;
  /**
   * The bulk ask's answer grammar (ISSUE-221), passed straight from the mount's
   * resolved config. The mount's shipped default is `nokeepall` (ADR-0056); a
   * direct caller that omits it gets `3option`, the original contract byte for
   * byte. `nokeepall` sends the `jsonl-20-nokeepall` three-piece message and
   * reads it with that grammar's reader (ISSUE-508); `3option` keeps the shipped
   * bytes. The plan carries it, so the table, correction and estimate paths all
   * select the same one.
   */
  readonly grammar?: PrunePlanGrammar;
  /**
   * Whether this pass's first table ask is the session's first table ask
   * (ISSUE-508). The mount reads it from its persisted `tableAskFired` fact:
   * `true` (a fresh session) states the 70 percent share line, `false` (a
   * restart, or a pass after any table ask left) states 40 percent. Omitted is
   * `true`, a first ask.
   */
  readonly firstTrigger?: boolean;
  /**
   * Called when a table request actually left the seam and was answered or
   * refused after the send (ISSUE-508). The mount persists `tableAskFired` here;
   * a refused append, a refused send and a throw never call it.
   */
  readonly onTableAskLeft?: () => void;
}

/**
 * What the mount knows about each whole call, keyed by node id. The transcript
 * item is the only source: `toolName` and the target it named, never inferred
 * from the unit's text. A result with no item keeps its node's own evidence, so
 * the row still renders a call.
 */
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
  // ADR-0079: an arguments row's label is the whole lane label — the call's
  // tool name, the target it named and the `arguments` marker — because the
  // scope row has no second target slot. The name and target were captured
  // from the `tool/call` row at harvest and ride the scope item as label
  // metadata; the scope list is passed beside the surface items for that.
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

/** Every tool-result node of a snapshot, in transcript order. */
function nodesOf(snapshot: SessionSnapshot): readonly ToolResultNode[] {
  return snapshot.nodes.filter((node): node is ToolResultNode => node.kind === 'tool-result');
}

/**
 * Runs one record-only pass. The only throw is a caller bug from core's own
 * planners (an invalid round, a foreign stamp); every host or model failure is
 * a journaled record and an empty judged layer.
 */
export async function runRecordOnlyPrune(
  options: RecordOnlyPruneOptions,
): Promise<RecordOnlyPruneOutcome> {
  const { sessionId, journal } = options;
  // Every result the snapshot holds is eligible, including results that were
  // already on the host surface when this session's durable state was created.
  // There is no pre-install exclusion: the pass plans over exactly the surface
  // it was handed, so a later `/cremate` or automatic pass can table and remove
  // history this mount did not observe land.
  const snapshot = options.snapshot;
  const allUnits = new UnitTracker({ sessionId, barBytes: options.barBytes }).units(snapshot);
  // ADR-0079 decision 9: the expansion is OFF by default. `results` keeps
  // exactly the shipped scope — the tracker's tool-result units — so the two
  // declared kinds are dropped before any lane reads them. `expanded` hands
  // them to the pass, where `planPrunePass` tables them and keeps them out of
  // every removal lane.
  const scopedUnits = options.askScope === 'expanded'
    ? allUnits : allUnits.filter(unit => unit.apply !== 'withheld');
  // ISSUE-519: the retention rules gate the units BEFORE any plan exists. A unit
  // whose bytes are the product's own receipt line, or whose text another live
  // result already contains, keeps: it is not planned, it is not asked about,
  // and the journal names the marker. A recall answer is not kept by a rule of
  // its own (ADR-0118): it is tabled like any other result. The nodes stay in
  // the snapshot, so a retained result still serves as a witness for every other
  // unit.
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
    // The dedupe's call-echo witness is a message (class 1), so it reads the
    // whole snapshot; L1 keeps its tool-result list above.
    transcriptNodes: snapshot.nodes,
    // ADR-0079: the scope units quote their own nodes. Without this list the
    // rows are still asked but render `anchor unavailable: missing-node`, and a
    // reasoning row could not state its `(turn T step S)`.
    ...(snapshot.scopeNodes === undefined ? {} : { scopeNodes: snapshot.scopeNodes }),
    callFacts: callFactsOf(options.transcript, options.scopeTranscript),
    round: options.round,
    classes: options.classes ?? {},
    // ISSUE-221: the plan carries the grammar, so the table, correction and
    // estimate paths cannot disagree about which contract the pass states.
    grammar: options.grammar ?? '3option',
    ...(options.withheldUnitIds === undefined || options.withheldUnitIds.size === 0
      ? {} : { withheldUnitIds: options.withheldUnitIds }),
  });
  // ISSUE-625: the counts alone never said which contract the pass asked the
  // model to follow. The grammar the plan resolved rides this same line, so a
  // run log answers that question without a second kind.
  journal('prune-plan', { sessionId, round: plan.round, units: units.length,
    askRows: plan.askRows.length, tables: plan.tables.length,
    l1Removals: plan.l1.removals.length, dedupeRemovals: plan.dedupe.removals.length,
    dedupeRefusals: plan.dedupe.refusals.length, grammar: plan.grammar,
    // ADR-0079: the tabled-but-withheld units, and the ids an earlier pass
    // already judged that this pass therefore did not re-list.
    askOnly: plan.askOnly.size, alreadyWithheld: plan.alreadyWithheld.length });

  // ISSUE-349: ONE route snapshot per pass. The refusal check, the tables and
  // the correction all ride this single read, so a mid-pass config change
  // cannot redirect the correction ask. A throwing getter is contained HERE,
  // before any journal obligation: it fails open as a null route, which the
  // refusal below names `not-configured`, and its message rides the off line.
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

  // No row to ask: no fork is needed and no model call is made. The merge still
  // reports L1's removals, which is the pass's whole provable layer.
  if (plan.askRows.length === 0) {
    const application = applyPruneAnswers(plan, [], { indices: [], stamps: plan.stamps });
    const outcome = recordOnlyOutcome(plan, application, null, 0);
    journalPruneRecord(sessionId, outcome, journal);
    return outcome;
  }

  const seeded = seedOnce(options, journal);
  if (seeded === null) {
    // No fork can exist without a seed; the pass asks nothing and
    // says so once, by name, instead of inventing one.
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

  const loop = await runTables({ sessionId, round: plan.round, fork,
    rows: plan.askRows, stamps: plan.stamps, llm: options.llm,
    route, journal, grammar: plan.grammar,
    ...(options.turns === undefined ? {} : { turns: options.turns }),
    ...(options.firstTrigger === undefined ? {} : { firstTrigger: options.firstTrigger }),
    ...(options.onTableAskLeft === undefined ? {} : { onTableAskLeft: options.onTableAskLeft }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }) });
  // The pass's ONE retry (ISSUE-113): rows the table refused are re-asked once,
  // in the approved message that names the refusal, appended to the same fork.
  // A clean answer leaves `loop` untouched — this call returns it unchanged, so
  // the bytes and the journals of a clean pass are today's.
  const corrected = await retryRefusedRows({ sessionId, round: plan.round,
    rows: plan.askRows, loop, stamps: plan.stamps, llm: options.llm,
    route, journal, grammar: plan.grammar,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }) });
  const application = mergeSettled(plan, corrected);
  // ADR-0101: only an ANSWERED `keepall` is a keep. A row a halt left undecided
  // is not an answer, and `application.kept` cannot tell the two apart.
  const keepAllUnitIds = [...corrected.kept.values()]
    .filter(row => row.answer.verdict.action === 'keepall')
    .map(row => row.unitId);
  const outcome = recordOnlyOutcome(plan, application, null, corrected.answeredTables,
    { tables: corrected.attempts, pass: corrected.attemptTotals }, keepAllUnitIds);
  journalPruneRecord(sessionId, outcome, journal);
  // ADR-0079: one line per judged-but-withheld verdict. Nothing was applied,
  // receipted or recallable, so this line is the whole record of the judgment;
  // the outcome's `withheldCount` counts the same verdicts per kind.
  journalWithheld(sessionId, plan.round, application.withheld ?? [], journal);
  for (const removal of application.removals) {
    journal('prune-verdict', { sessionId, round: plan.round, unitId: removal.unitId,
      origin: removal.origin,
      // A dedupe removal carries a class, not an action: it is a byte fact, not a
      // judged answer (ADR-0037). Both travel under `rule`, so one field names
      // whichever proof removed the unit. `rule` is the class token, renamed by
      // ISSUE-160 to `superseded-by-reread`; a row journaled before that rename
      // keeps its old token and is read as history, never rewritten. The recall
      // id beside it (`dedupe:${unitId}`) never carried the class name at all.
      ...(removal.origin === 'dedupe' ? { rule: removal.rule }
        : { action: removal.action,
          ...(removal.origin === 'l1' ? { rule: removal.rule } : {}) }) });
  }
  return outcome;
}

/**
 * One `prune-withheld` line per judged-but-withheld verdict (ADR-0079). The
 * line names the unit, the node kind and the action it gave; the pass round is
 * the same ordinal every other prune line carries. It is not a receipt and not
 * a recall id — the bytes never left, so there is nothing to restore.
 */
function journalWithheld(sessionId: string, round: number,
  withheld: readonly PruneWithheldVerdict[], journal: MountJournal): void {
  for (const verdict of withheld) {
    // The unit's kind rides as `unitKind`: `kind` is the record's own
    // discriminator (`prune-withheld`), and a field of that name would replace
    // it in the journal envelope.
    journal('prune-withheld', { sessionId, round, unitId: verdict.unitId,
      unitKind: verdict.kind, action: verdict.action,
      answeredInRound: verdict.answeredInRound });
  }
}

/**
 * Core's merge, fed the SETTLED verdicts: the table loop already read every
 * reply and settled every unanswered index as final, so each answered row is
 * handed to `applyPruneAnswers` exactly once. The refused rows and the stray
 * keys come from the loop's own reading — a re-rendered answer text could not
 * carry their codes — and are spliced into the document core returned.
 *
 * A DEFERRED row (ISSUE-177) appears in neither list, by construction: only the
 * loop's ANSWERED rows are handed to `applyPruneAnswers`, so a deferred index
 * earns no verdict entry and no refusal entry, and `mergePass` keeps it like
 * every other unit with no verdict. The loop's halt drain no longer writes a
 * deferral into `loop.refused`, which is what used to turn it into a
 * `refusedCount` decision. The count travels in the attempt totals instead.
 */
function mergeSettled(plan: PrunePassPlan, loop: TableLoopOutcome): PrunePassApplication {
  // ISSUE-221: under a two-verdict grammar a full-range `keeplines` was
  // normalized to a clean `keepall` before the carry scheduler saw it.
  // Re-encoding that keep as `{"keepall":true}` would make core's own gate read
  // it as an action this grammar does not offer, so the keep is not sent back at
  // all: a keep verdict produces no removal, and the merge keeps every unit with
  // no verdict. Every other answer is handled exactly as before.
  const answered = [...loop.kept.entries()]
    .filter(([, row]) => !isTwoVerdictGrammar(plan.grammar)
      // ADR-0079: a keep on a scope unit is not re-encoded (nothing is applied)
      // but its judgment must still reach the merge, or the row could never
      // settle and the same unchanged bytes would be re-asked at every crossing.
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
  // ADR-0131: the rows the keep above removes from the merge are the ones whose
  // answer kept the unit whole — under a two-verdict grammar a `keeplines`
  // naming every line, which the gate normalized, is the only answered `keepall`
  // there is. They are attached to the document so the caller names each once
  // instead of dropping it silently. Nothing is removed for one.
  const wholeKeeps = isTwoVerdictGrammar(plan.grammar)
    ? [...loop.kept.values()]
      .filter(row => !plan.askOnly.has(row.unitId)
        && row.answer.verdict.action === 'keepall')
      .map(row => ({ unitId: row.unitId, action: 'keepall' as const }))
    : [];
  return { ...base, refused, rejected,
    wholeKeeps: [...(base.wholeKeeps ?? []), ...wholeKeeps] };
}

/**
 * One settled answer back in the wire notation `applyPruneAnswers` reads. This
 * is the verdict's transport into core's merge, not a re-render of the ask: the
 * spans are the parser's normalized ones, so the second read is idempotent. Each
 * partial class is re-encoded under its OWN key: re-encoding a `forgetlines`
 * answer as `keeplines` would flip its polarity and drop the kept lines instead
 * of the dropped ones (ADR-0026 §4).
 */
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

/** Read the pass's seed, journaling a throwing reader as a refusal. */
function seedOnce(options: RecordOnlyPruneOptions, journal: MountJournal): CapturedMainRequest | null {
  try { return options.seed(); }
  catch (error) {
    journal('prune-seed-refused', { sessionId: options.sessionId, round: options.round,
      code: null, message: messageOf(error) });
    return null;
  }
}

/**
 * Seed the fork from the pass's seed wire, or journal why it could not be
 * seeded.
 *
 * The seed's own message objects are registered here (ADR-0010, ISSUE-026), so
 * the ask this fork grows from sends them back byte for byte instead of the
 * capture's text projection. Registration belongs to the fork, not to the
 * capture: a surface seed (ISSUE-553) is the pass's own seed and must carry
 * whatever raw list it holds — a seed whose records the host could not send back
 * holds none (`rawMessages: null`) and the ask re-renders, exactly as before.
 */
function forkOf(seeded: CapturedMainRequest, options: RecordOnlyPruneOptions,
  journal: MountJournal): WireFork | null {
  try {
    const fork = seedFork(seeded.wire);
    const raw = seeded.rawMessages ?? null;
    rememberForkPrefix(options.sessionId, { system: seeded.wire.system,
      tools: seeded.wire.tools, projected: seeded.wire.messages, raw,
      toolHistory: seeded.toolHistory, reasoningEffort: seeded.reasoningEffort });
    journal('prune-seed', { sessionId: options.sessionId, round: options.round,
      seedHash: seeded.seedHash, systemFromMessage: seeded.systemFromMessage,
      droppedMessages: seeded.droppedMessages, droppedBlocks: seeded.droppedBlocks,
      messages: seeded.wire.messages.length, tools: seeded.wire.tools.length,
      // ISSUE-1279: how many of the seed's messages ride as the host's own
      // records — the only fact that says whether the ask this fork grows from
      // can claim main's prefix. 0 says it cannot; the field never says why.
      rawPrefix: raw === null ? 0 : raw.length });
    return fork;
  } catch (error) {
    journal('prune-seed-refused', { sessionId: options.sessionId, round: options.round,
      code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
    // A seed that could not be forked claims nothing; drop any earlier claim so
    // a later ask of this session cannot serve bytes from a different seed.
    forgetForkPrefix(options.sessionId);
    return null;
  }
}

/**
 * The route's own refusal, checked before any ask is composed. ISSUE-349: it
 * reads the pass's ONE snapshot, never `options.route()` again, so the check
 * and every ask of the pass cannot disagree about the route.
 */
function refusalOf(llm: DshLlmService | undefined, route: JudgeRoute | null): PruneRefusalReason | null {
  if (llm === undefined) return 'no-llm-service';
  if (route === null || route.provider.trim() === '' || route.model.trim() === '') {
    return 'not-configured';
  }
  return null;
}
