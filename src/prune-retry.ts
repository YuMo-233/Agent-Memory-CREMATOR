import {
  ForkError, appendAsk, appendVerdict, pruneCorrectionMessage, summarizeTableAttempt,
} from '@cremator/core';
import type {
  PruneAnswerRejection, PrunePlanGrammar, PruneAskRow, PruneCorrectionReason, PruneTableAttempt,
  WireFork,
} from '@cremator/core';
import { parseTableReply } from './judge-tables.js';
import type { AnsweredRow, RowRefusal, TableLoopOutcome } from './judge-tables.js';
import type { ForkPrefix } from './fork-prefix.js';
import type { MountJournal } from './journal-kinds.js';
import { askWire } from './llm-ask.js';
import type { JudgeRoute } from './route.js';
import type { DshLlmService } from './plugin.js';

export interface CorrectionTurnOptions {
  readonly sessionId: string;
  readonly round: number;
  readonly rows: readonly PruneAskRow[];
  readonly loop: TableLoopOutcome;
  readonly stamps: ReadonlyMap<number, { readonly unitId: string;
    readonly answeredInRound: number }>;
  readonly llm: DshLlmService;
  readonly route: JudgeRoute | null;
  readonly journal: MountJournal;
  readonly grammar?: PrunePlanGrammar;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly localPrefix?: ForkPrefix;
  readonly toolHistory?: unknown;
  readonly reasoningEffort?: unknown;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function retryRefusedRows(options: CorrectionTurnOptions): Promise<TableLoopOutcome> {
  const { sessionId, round, journal, loop } = options;
  const grammar = options.grammar ?? '3option';
  if (loop.halted || loop.refused.size === 0) return loop;
  const rows = options.rows.filter(row => {
    const refusal = loop.refused.get(row.index);
    return refusal !== undefined && refusal.code !== 'action-not-in-grammar';
  });
  if (rows.length === 0) return loop;
  const reasons: PruneCorrectionReason[] = rows.map(row => {
    const refusal = loop.refused.get(row.index);
    return {
      index: row.index,
      code: refusal?.code ?? 'missing-index',
      ...(refusal?.detail === undefined ? {} : { detail: refusal.detail }),
    };
  });
  let correction: string;
  try {
    correction = pruneCorrectionMessage({
      refused: rows, totalRows: options.rows.length, reasons, grammar });
  } catch (error) {
    journal('prune-skip', { sessionId, round, reason: 'invalid-grammar',
      code: 'invalid-grammar', message: messageOf(error),
      indices: rows.map(row => row.index), retried: true });
    return loop;
  }

  let fork: WireFork;
  try {
    fork = appendAsk(loop.fork, correction);
  } catch (error) {
    journal('prune-seed-refused', { sessionId, round, retried: true,
      code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
    return loop;
  }
  const indices = rows.map(row => row.index);
  let reply;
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
    journal('prune-send-refused', { sessionId, round, retried: true,
      code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
    return loop;
  }
  if (reply.status === 'refused') {
    journal('prune-skip', { sessionId, round, reason: reply.reason,
      code: reply.code, message: reply.message, indices, retried: true });
    if (reply.usage !== undefined) {
      journal('prune-ask', { sessionId, round, tables: loop.tables + 1, usage: reply.usage,
        status: 'refused', retried: true, reason: reply.reason, code: reply.code,
        turn: loop.tables + 1, kinds: ['all'] });
    }
    return loop;
  }

  if (reply.usage !== undefined) {
    journal('prune-ask', { sessionId, round, tables: loop.tables + 1, usage: reply.usage,
      status: 'answered', retried: true, turn: loop.tables + 1, kinds: ['all'] });
  }

  const correctionFork = appendVerdict(fork, reply.text);
  const correctionReading = parseTableReply(reply.text, indices, options.stamps, rows, grammar);
  const correctedRows = correctionReading.rows;
  const kept = new Map<number, AnsweredRow>(loop.kept);
  const refused = new Map<number, RowRefusal>(loop.refused);
  for (const row of correctedRows) {
    if (row.status !== 'answered') continue;
    kept.set(row.index, row);
    refused.delete(row.index);
  }
  const table = loop.tables + 1;
  for (const index of indices) {
    if (kept.has(index)) continue;
    const row = correctedRows.find(entry => entry.index === index);
    refused.set(index, row?.status === 'refused'
      ? { code: row.code, message: row.message, wireCode: row.wireCode, table,
        ...(row.detail === undefined ? {} : { detail: row.detail }) }
      : { code: 'missing-index', wireCode: null, table,
        message: `Index ${String(index)} was not answered; that unit is kept.` });
  }
  const rejected: (PruneAnswerRejection & { readonly table: number })[] = [
    ...loop.rejected, ...correctionReading.rejected.map(entry => ({ ...entry, table })),
  ];
  const attempt = correctionAttemptOf(loop);
  const reading = summarizeTableAttempt(rows, correctedRows, attempt);
  journal('prune-table', { sessionId, round, tables: table, carried: 0,
    retried: true, turns: 2, ...reading });
  const corrected = correctedRows.filter(row => row.status === 'answered').length;
  journal('prune-correction', { sessionId, round, tables: table, attempt,
    refusedRows: rows.length, ofRows: options.rows.length,
    corrected, stillRefused: indices.length - corrected,
    reasons: reasons.map(reason =>
      `${String(reason.index)}:${reason.detail ?? reason.code}`) });
  return {
    fork: correctionFork,
    halted: false,
    kept,
    refused,
    deferred: loop.deferred,
    rejected,
    tables: table,
    answeredTables: loop.answeredTables + 1,
    attempts: [...loop.attempts, reading],
    turnCounts: [...loop.turnCounts, { turn: table, kind: 'all', rows: rows.length,
      answered: corrected, refused: indices.length - corrected,
      rejected: correctionReading.rejected.length }],
    attemptTotals: {
      tables: loop.attemptTotals.tables + 1,
      carried: loop.attemptTotals.carried,
      reasked: loop.attemptTotals.reasked + rows.length,
      finalRefusals: refused.size,
      deferred: loop.attemptTotals.deferred,
    },
  };
}

function correctionAttemptOf(loop: TableLoopOutcome): number {
  let highest = 1;
  for (const entry of loop.attempts as readonly PruneTableAttempt[]) {
    if (entry.attempt > highest) highest = entry.attempt;
  }
  return highest + 1;
}
