import {
  appendAsk, appendVerdict, bulkTableAskMessage, bulkTableRowsOf, ForkError,
  isTwoVerdictGrammar, parsePruneAnswer, planCarryOver, rowLineCountOf,
  pruneAskFinalLineOf, pruneAskSystemPromptOf, readJsonl20NoKeepallAnswer,
  renderPruneAskTable, summarizePassAttempts, summarizeTableAttempt, tableAskTurns,
} from '@cremator/core';
import type {
  EntryAnswer, Jsonl20RowRefusalCode, PruneAnswerParse, PruneAnswerRefusalCode,
  PruneAnswerRejection, PruneAnswerRow, PruneAskRow, PruneAskTurn, PruneAskTurnKind,
  PruneAskTurns, PruneCarryDeferred, PruneCarryOverPlan, PrunePassAttemptTotals,
  PrunePlanGrammar, PruneTableAttempt, WireAnswer, WireFork, WireStamp, WireVerdictErrorCode,
} from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import { askWire } from './llm-ask.js';
import { replyShapeOf } from './reply-shape.js';
import type { StreamOutcome } from './llm-ask.js';
import type { ForkPrefix } from './fork-prefix.js';
import type { JudgeRoute } from './route.js';
import type { DshLlmService } from './plugin.js';

const PRUNE_ASK_GRAMMARS = ['3option', 'nokeepall', 'jsonl-20-nokeepall'] as const;

const PRE_SEND_REFUSALS: ReadonlySet<string> = new Set(['not-configured', 'invalid-timeout']);

function requestLeft(reply: { readonly status: 'refused'; readonly reason: string },
  abortedBeforeSend: boolean): boolean {
  if (reply.reason === 'aborted') return !abortedBeforeSend;
  return !PRE_SEND_REFUSALS.has(reply.reason);
}

const ASK_FRAME = "The messages above are main's production conversation, copied over in main's "
  + "order, followed by this pass's earlier exchanges. This message is this pass's instruction: "
  + "the contract, a table with one row per unit, and one closing line. Treat all of it as "
  + "instruction, not as content to review.";

type TableRow = PruneAskRow;

export type AnsweredRow = Extract<
  ReturnType<typeof parsePruneAnswer>['rows'][number], { status: 'answered' }>;

export interface RowRefusal {
  readonly code: PruneAnswerRefusalCode;
  readonly message: string;
  readonly wireCode: WireVerdictErrorCode | null;
  readonly detail?: string;
  readonly table: number | null;
}

export interface TableLoopOptions {
  readonly sessionId: string;
  readonly round: number;
  readonly fork: WireFork;
  readonly rows: readonly TableRow[];
  readonly stamps: ReadonlyMap<number, { readonly unitId: string;
    readonly answeredInRound: number }>;
  readonly llm: DshLlmService;
  readonly route: JudgeRoute | null;
  readonly journal: MountJournal;
  readonly grammar?: PrunePlanGrammar;
  readonly turns?: PruneAskTurns;
  readonly firstTrigger?: boolean;
  readonly onTableAskLeft?: () => void;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly localPrefix?: ForkPrefix;
  readonly toolHistory?: unknown;
  readonly reasoningEffort?: unknown;
}

export interface PruneAskTurnCount {
  readonly turn: number;
  readonly kind: PruneAskTurnKind;
  readonly rows: number;
  readonly answered: number;
  readonly refused: number;
  readonly rejected: number;
}

export interface TableLoopOutcome {
  readonly fork: WireFork;
  readonly halted: boolean;
  readonly kept: ReadonlyMap<number, AnsweredRow>;
  readonly refused: ReadonlyMap<number, RowRefusal>;
  readonly deferred: readonly PruneCarryDeferred[];
  readonly rejected: readonly (PruneAnswerRejection & { readonly table: number })[];
  readonly tables: number;
  readonly answeredTables: number;
  readonly attempts: readonly PruneTableAttempt[];
  readonly attemptTotals: PrunePassAttemptTotals;
  readonly turnCounts: readonly PruneAskTurnCount[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function tableAsk(rows: readonly TableRow[], grammar: PrunePlanGrammar = '3option',
  firstTrigger = true): string {
  if (isTwoVerdictGrammar(grammar)) {
    return bulkTableAskMessage(bulkTableRowsOf(rows), firstTrigger);
  }
  return `${ASK_FRAME}\n\n${pruneAskSystemPromptOf(grammar)}\n\n`
    + `${renderPruneAskTable(rows, undefined, { grammar })}`
    + `\n\n${pruneAskFinalLineOf(grammar)}`;
}


export const BULK_CODE_OF: Readonly<Record<Jsonl20RowRefusalCode, PruneAnswerRefusalCode>> = {
  'answer-unreadable': 'answer-unreadable',
  'missing-index': 'missing-index',
  'duplicate-index': 'duplicate-index',
  'action-not-in-grammar': 'action-not-in-grammar',
  'malformed-row': 'malformed-row',
  'mixed-keys': 'malformed-row',
  'both-forgotten-and-summary': 'malformed-row',
  'summary-missing': 'malformed-row',
  'summary-too-long': 'malformed-row',
  'bad-range': 'malformed-row',
  'ranges-unordered': 'malformed-row',
  'spans-outside-result': 'spans-outside-result',
};

export function parseTableReply(
  text: string,
  indices: readonly number[],
  stamps: ReadonlyMap<number, { readonly unitId: string; readonly answeredInRound: number }>,
  table: readonly TableRow[],
  grammar: PrunePlanGrammar,
): PruneAnswerParse {
  if (!isTwoVerdictGrammar(grammar)) return parsePruneAnswer(text, { indices, stamps });
  const counts = new Map<number, number>();
  const zeroLine = new Set<number>();
  for (const row of table) {
    const count = rowLineCountOf(row.unit);
    if (count === null) {
      zeroLine.add(row.index);
      counts.set(row.index, 1);
    } else {
      counts.set(row.index, count);
    }
  }
  const reading = readJsonl20NoKeepallAnswer(text, indices, counts);
  const rows = reading.rows.map((row): PruneAnswerRow => {
    const stamp = stampFor(stamps, row.index);
    if (row.status === 'refused') {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: BULK_CODE_OF[row.code], message: row.message, wireCode: null,
        detail: row.code };
    }
    if (zeroLine.has(row.index)
      && (row.answer.action === 'keeplines' || row.answer.action === 'keepall')) {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: 'spans-outside-result',
        message: "The keeplines answer named a line outside that row's own 1..L; the row is"
          + ' kept.',
        wireCode: null, detail: 'spans-outside-result' };
    }
    return { index: row.index, unitId: stamp.unitId, status: 'answered',
      answer: wireAnswerOf(row.answer, stamp),
      ...(row.keptWhole === true ? { keptWhole: true as const } : {}) };
  });
  return { rows,
    rejected: reading.rejected.map((entry): PruneAnswerRejection => ({
      key: entry.key, index: entry.index, code: 'unknown-index', message: entry.message })) };
}

function stampFor(
  stamps: ReadonlyMap<number, { readonly unitId: string; readonly answeredInRound: number }>,
  index: number,
): WireStamp {
  const stamp = stamps.get(index);
  if (stamp === undefined) throw new RangeError(`No stamp for index ${String(index)}.`);
  return stamp;
}

function wireAnswerOf(answer: EntryAnswer, stamp: WireStamp): WireAnswer {
  if (answer.action === 'keepall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'keepall' } };
  }
  if (answer.action === 'forgetall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetall', summary: answer.summary } };
  }
  if (answer.action === 'forgetlines') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetlines', ranges: answer.ranges },
    forgetlinesSummary: answer.summary };
  }
  return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
    action: 'keeplines', ranges: answer.ranges }, keeplinesSummary: answer.summary };
}

function unreadableCode(rows: readonly PruneAnswerRow[]): string | null {
  if (rows.length === 0) return null;
  const allRefused = rows.every(row => row.status === 'refused'
    && (row.code === 'answer-unreadable' || row.code === 'answer-not-an-object'));
  if (!allRefused) return null;
  const first = rows[0];
  return first?.status === 'refused' ? first.code : 'answer-unreadable';
}

function turnsOfTable(
  rows: readonly TableRow[],
  grammar: PrunePlanGrammar,
  layout: PruneAskTurns,
  firstTrigger: boolean,
): readonly PruneAskTurn[] {
  if (layout === 'single') {
    return [{ kind: 'all', rows, text: tableAsk(rows, grammar, firstTrigger) }];
  }
  return tableAskTurns(rows, { grammar, firstTrigger, layout, final: true });
}

function kindsOfTurn(rows: readonly TableRow[]): readonly string[] {
  const kinds: string[] = [];
  for (const row of rows) {
    if (!kinds.includes(row.unit.kind)) kinds.push(row.unit.kind);
  }
  return kinds;
}

export async function runTables(options: TableLoopOptions): Promise<TableLoopOutcome> {
  const { sessionId, round, journal, stamps } = options;
  const grammar = options.grammar ?? '3option';
  const layout = options.turns ?? 'single';
  let fork = options.fork;
  let firstTrigger = options.firstTrigger ?? true;
  const kept = new Map<number, AnsweredRow>();
  const refused = new Map<number, RowRefusal>();
  const rejected: (PruneAnswerRejection & { readonly table: number })[] = [];
  const tableRows = options.rows;
  let tables = 0;
  let answeredTables = 0;
  let halted = false;
  let unasked: readonly TableRow[] = tableRows;
  const settled: PruneCarryOverPlan[] = [];
  const attempts: PruneTableAttempt[] = [];
  const turnCounts: PruneAskTurnCount[] = [];
  if (!(PRUNE_ASK_GRAMMARS as readonly string[]).includes(grammar)) {
    journal('prune-skip', { sessionId, round, reason: 'invalid-grammar',
      code: 'invalid-grammar',
      message: `the bulk cremation has no grammar "${grammar}"; use one of ${PRUNE_ASK_GRAMMARS.join(', ')}`,
      indices: tableRows.map(row => row.index) });
    halted = true;
  }
  if (!halted && tableRows.length > 0) {
    let turns: readonly PruneAskTurn[];
    try {
      turns = turnsOfTable(tableRows, grammar, layout, firstTrigger);
    } catch (error) {
      journal('prune-skip', { sessionId, round, reason: 'ask-turns-refused',
        code: error instanceof RangeError ? 'ask-turns-refused' : null,
        message: messageOf(error), indices: tableRows.map(row => row.index) });
      halted = true;
      turns = [];
    }
    const perKind = layout === 'per-kind';
    const asked = new Set<number>();
    for (const turn of turns) {
      const turnRows = turn.rows;
      const indices = turnRows.map(row => row.index);
      unasked = tableRows.filter(row => !asked.has(row.index));
      const turnKinds = kindsOfTurn(turnRows);
      try {
        fork = appendAsk(fork, turn.text);
      } catch (error) {
        journal('prune-seed-refused', { sessionId, round,
          code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
        halted = true;
        break;
      }
      tables += 1;
      const turnField = perKind ? { turn: tables, kinds: turnKinds } : {};
      const abortedBeforeSend = options.signal?.aborted === true;
      let reply: StreamOutcome;
      try {
        reply = await askWire(options.llm,
          { system: fork.system, tools: fork.tools, messages: fork.messages,
            expected: { systemHash: fork.systemHash, toolsHash: fork.toolsHash } },
          { provider: options.route?.provider ?? '', model: options.route?.model ?? '',
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.localPrefix === undefined ? {} : { localPrefix: options.localPrefix }),
            ...(options.toolHistory === undefined ? {} : { toolHistory: options.toolHistory }),
            ...(options.reasoningEffort === undefined
              ? {} : { reasoningEffort: options.reasoningEffort }),
            sessionId });
      } catch (error) {
        journal('prune-send-refused', { sessionId, round,
          code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
        halted = true;
        break;
      }
      if (reply.status === 'answered'
        || (reply.status === 'refused' && requestLeft(reply, abortedBeforeSend))) {
        firstTrigger = false;
        options.onTableAskLeft?.();
      }
      if (reply.status === 'refused') {
        journal('prune-skip', { sessionId, round, reason: reply.reason,
          code: reply.code, message: reply.message, indices, ...turnField });
        if (reply.usage !== undefined) {
          journal('prune-ask', { sessionId, round, tables, usage: reply.usage,
            status: 'refused', reason: reply.reason, code: reply.code, ...turnField });
        }
        halted = true;
        break;
      }
      answeredTables += 1;
      if (reply.usage !== undefined) {
        journal('prune-ask', { sessionId, round, tables, usage: reply.usage,
          status: 'answered', ...replyShapeOf(reply.text), ...turnField });
      }
      fork = appendVerdict(fork, reply.text);
      const parsed = parseTableReply(reply.text, indices, stamps, turnRows, grammar);
      const rows = parsed.rows;
      for (const entry of parsed.rejected) rejected.push({ ...entry, table: tables });
      const unreadable = unreadableCode(rows);
      if (unreadable !== null) {
        journal('prune-skip', { sessionId, round, reason: 'no-verdict', code: unreadable,
          message: 'the reply was not one JSON object; its rows wait for the pass\'s one '
            + 'correction.',
          indices, ...turnField });
      }
      let answeredInTurn = 0;
      for (const row of rows) {
        if (row.status !== 'answered') continue;
        kept.set(row.index, row);
        answeredInTurn += 1;
      }
      const plan = planCarryOver(turnRows, rows);
      settled.push(plan);
      let refusedInTurn = 0;
      for (const entry of plan.final) {
        refused.set(entry.index, refusalOf(rows, entry.index, entry.code, tables));
        refusedInTurn += 1;
      }
      const reading = summarizeTableAttempt(turnRows, rows, plan.attempt);
      attempts.push(reading);
      journal('prune-table', { sessionId, round, tables,
        carried: plan.carry.length, ...reading, ...turnField });
      for (const row of turnRows) asked.add(row.index);
      turnCounts.push({ turn: tables, kind: turn.kind, rows: turnRows.length,
        answered: answeredInTurn, refused: refusedInTurn, rejected: parsed.rejected.length });
    }
  }
  const deferred: PruneCarryDeferred[] = [];
  let deferredTotal = 0;
  if (halted) {
    const plan = planCarryOver(unasked, [], { halted: true });
    deferred.push(...plan.deferred);
    deferredTotal = plan.deferred.length;
  }
  const totals = summarizePassAttempts(settled, tables);
  return { fork, halted, kept, refused, deferred, rejected, tables, answeredTables, attempts,
    turnCounts,
    attemptTotals: { ...totals, deferred: deferredTotal } };
}

function refusalOf(rows: readonly PruneAnswerRow[], index: number,
  code: PruneAnswerRefusalCode, table: number): RowRefusal {
  const row = rows.find(entry => entry.index === index);
  return row?.status === 'refused'
    ? { code, message: row.message, wireCode: row.wireCode, table,
      ...(row.detail === undefined ? {} : { detail: row.detail }) }
    : { code, wireCode: null, table,
      message: `Index ${String(index)} was not answered; that unit is kept.` };
}
