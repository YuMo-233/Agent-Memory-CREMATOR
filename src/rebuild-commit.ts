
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

export interface RebuildAppendIntent {
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
  readonly sourceEventSeqs?: readonly number[];
}

export interface RebuildHostSession {
  readonly surfaceNodes: () => readonly number[];
  readonly append: (type: RebuildRowType, data: unknown,
    intent?: RebuildAppendIntent) => { readonly seq: number };
}

export interface RebuildLandedRow {
  readonly index: number;
  readonly kind: RebuildRow['kind'];
  readonly type: RebuildRowType;
  readonly seq: number;
}

export interface RebuildLedgerEdit {
  readonly unitId: string;
  readonly callId: string | null;
  readonly blockOrdinals: readonly number[];
}

export interface RebuildLedgerBegin {
  readonly sessionId: string;
  readonly plan: RebuildPlan;
  readonly block: RebuildBlock;
  readonly edits: readonly RebuildLedgerEdit[];
  readonly units: readonly RebuildRemovedUnit[];
  readonly entryLength: number;
}

export interface RebuildLedgerFinish {
  readonly landed: readonly RebuildLandedRow[];
}

export interface RebuildLedgerHooks {
  readonly begin: (event: RebuildLedgerBegin) => Promise<void>;
  readonly finish: (event: RebuildLedgerFinish) => Promise<void>;
}

export const NO_LEDGER: RebuildLedgerHooks = {
  begin: () => Promise.resolve(),
  finish: () => Promise.resolve(),
};

export interface RebuildCommitInput {
  readonly nodes: readonly RebuildNode[];
  readonly programmaticCallIds: ReadonlySet<string>;
  readonly imageOffloadSeqs: ReadonlySet<number>;
  readonly nativeCompactionOpen: boolean;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  readonly verdicts: readonly RebuildPendingVerdict[];
  readonly sessionId: string;
  readonly entryLength: number;
  readonly turn: number;
  readonly step: number;
  readonly shadowedTokenCount: (shadowedSeqs: readonly number[]) => number;
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
  readonly newMessageId: () => string;
  readonly surfaceSeqs: readonly number[];
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  readonly readers?: HostRebuildReaders;
  readonly stored?: RebuildStoredLog;
  readonly session: RebuildHostSession;
  readonly flush: () => Promise<void>;
  readonly beforeAppend?: (plan: RebuildPlan) => void;
  readonly ledger?: RebuildLedgerHooks;
  readonly signal?: AbortSignal;
}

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

export interface RebuildFinalWithheld {
  readonly unitId: string;
  readonly unitKind: RebuildVerdictKind;
  readonly action: RebuildVerdictAction;
}

export interface RebuildCommitResult {
  readonly config: unknown;
  readonly withheld: readonly RebuildWithheldVerdict[];
  readonly outcome: RebuildCommitOutcome;
}

export async function commitRebuild(input: RebuildCommitInput,
  next: () => unknown): Promise<RebuildCommitResult> {
  const config = await next();

  if (input.signal?.aborted === true) {
    return { config, withheld: [], outcome: { kind: 'aborted' } };
  }

  const withheld: RebuildWithheldVerdict[] = [];

  const planned = planRebuild({
    nodes: input.nodes,
    programmaticCallIds: input.programmaticCallIds,
    imageOffloadSeqs: input.imageOffloadSeqs,
    nativeCompactionOpen: input.nativeCompactionOpen,
    ...(input.copyOriginBySeq === undefined ? {} : { copyOriginBySeq: input.copyOriginBySeq }),
    surfaceSeqs: input.surfaceSeqs,
    verdicts: input.verdicts,
  });
  withheld.push(...planned.withheld);
  if (!planned.ok) {
    return { config, withheld, outcome: { kind: 'refused', reason: planned.reason,
      final: planned.final,
      withheld: planned.final ? withheldForGood(input.verdicts, planned.withheld) : [] } };
  }
  if (planned.plan === null) {
    return { config, withheld, outcome: { kind: 'no-plan' } };
  }

  const prepared = prepare(input, planned.plan);
  if (!prepared.ok) {
    return { config, withheld, outcome: { kind: 'refused', reason: prepared.reason,
      final: false, withheld: [] } };
  }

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

  if (!sameSeqs(input.session.surfaceNodes(), input.surfaceSeqs)) {
    return {
      config, withheld,
      outcome: { kind: 'refused', reason: 'tail-moved', stage: 'begin',
        final: false, withheld: [] },
    };
  }

  input.beforeAppend?.(planned.plan);

  const landed: RebuildLandedRow[] = [];
  const seqs: number[] = [];
  try {
    for (const [index, row] of prepared.block.rows.entries()) {
      const seq = appendRow(input.session, row, seqs);
      seqs.push(seq);
      landed.push({ index, kind: row.kind, type: row.type, seq });
    }
  } catch (error) {
    if (landed.length === 0) {
      return {
        config, withheld,
        outcome: { kind: 'refused', reason: messageOf(error), stage: 'begin',
          final: false, withheld: [] },
      };
    }
    throw error;
  }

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

function sameSeqs(live: readonly number[], planned: readonly number[]): boolean {
  return live.length === planned.length && live.every((seq, index) => seq === planned[index]);
}

function withheldForGood(routed: readonly RebuildPendingVerdict[],
  planned: readonly RebuildWithheldVerdict[]): readonly RebuildFinalWithheld[] {
  return routed
    .filter(verdict => !planned.some(entry => entry.unitId === verdict.unitId))
    .map(verdict => ({ unitId: verdict.unitId, unitKind: verdict.kind, action: verdict.action }));
}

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

function unitOf(units: ReadonlyMap<string, RebuildRemovedUnit>,
  removal: PlannedRemoval): RebuildRemovedUnit {
  const unit = units.get(removal.unitId);
  if (unit === undefined) {
    throw new Error(`cremator: no decided facts for removed unit ${removal.unitId}`);
  }
  return unit;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

export interface RebuildRepairSession extends RebuildHostSession {
  readonly eventAt: (seq: number) => RebuildStoredEvent | undefined;
  readonly logLength: number;
}

export interface RebuildRepairLedger {
  readonly complete: (landed: readonly RebuildLandedRow[]) => Promise<void>;
  readonly abandon: (reason: string) => Promise<void>;
}

export const NO_REPAIR_LEDGER: RebuildRepairLedger = {
  complete: () => Promise.resolve(),
  abandon: () => Promise.resolve(),
};

export interface RebuildRepairInput {
  readonly sessionId: string;
  readonly begin: RebuildBeginRecord;
  readonly nodes: readonly RebuildNode[];
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly removedUnits?: ReadonlyMap<string, RebuildRemovedUnit>;
  readonly newMessageId: () => string;
  readonly turn: number;
  readonly step: number;
  readonly session: RebuildRepairSession;
  readonly shadowedTokenCount?: (seqs: readonly number[]) => number | null;
  readonly flush: () => Promise<void>;
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  readonly readers?: HostRebuildReaders;
  readonly stored?: RebuildStoredLog;
  readonly beforeCopyAppend?: (seq: number, originSeq: number) => void;
  readonly ledger?: RebuildRepairLedger;
  readonly signal?: AbortSignal;
}

export type RebuildRepairOutcome =
  | { readonly kind: 'repaired'; readonly landed: readonly RebuildLandedRow[];
      readonly contentFixedSeqs: readonly number[];
      readonly contentFixed: readonly RebuildLandedRow[] }
  | {
    readonly kind: 'abandoned';
    readonly reason: string;
    readonly landed: readonly RebuildLandedRow[];
    readonly foreign?: { readonly seq: number; readonly type: string };
    readonly offSurfaceSeqs: readonly number[];
    readonly contentFixedSeqs: readonly number[];
    readonly contentFixed: readonly RebuildLandedRow[];
    readonly hostClosedError?: string;
  }
  | { readonly kind: 'skipped'; readonly reason: string };

export interface RebuildRepairResult {
  readonly config: unknown;
  readonly outcome: RebuildRepairOutcome;
}

export type RebuildRepairJournal =
  (kind: 'rebuild-repaired' | 'rebuild-abandoned' | 'rebuild-skipped',
    fields: Record<string, unknown>) => void;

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

interface RebuildCloser {
  readonly seq: number;
  readonly event: { readonly type: string; readonly data?: unknown };
}

interface HostClosedRow {
  readonly seq: number;
  readonly alreadyFixed: boolean;
}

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

  if (stock.foreign !== null) {
    let closedByHost: ReadonlyMap<number, HostClosedRow> = new Map();
    let hostClosedError: string | undefined;
    try {
      closedByHost = hostClosedRows(input, planOf(input.begin, input.nodes), stock,
        input.begin.rows.length);
    } catch (error) {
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

  if (stock.landed.length === 0) {
    try {
      await (input.ledger ?? NO_REPAIR_LEDGER).abandon('nothing landed');
    } catch (error) {
      return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
    }
    return { config, outcome: { kind: 'abandoned', reason: 'nothing landed',
      landed: [], offSurfaceSeqs: [], contentFixedSeqs: [], contentFixed: [] } };
  }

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
    if (isFinalPrecheckRefusal(check.code) && stock.landed.length < 2) {
      try {
        await (input.ledger ?? NO_REPAIR_LEDGER).abandon(check.code);
      } catch (error) {
        return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
      }
    }
    return { config, outcome: { kind: 'skipped', reason: check.code } };
  }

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
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }

  const seqs: number[] = [];
  for (const row of stock.landed) seqs[row.index] = row.seq;
  const appended: RebuildLandedRow[] = [];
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
    return { config, outcome: { kind: 'skipped', reason: messageOf(error) } };
  }

  try {
    await input.flush();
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

function contentFixedRow(rowIndex: number, seq: number): RebuildLandedRow {
  return { index: rowIndex, kind: 'result-copy', type: 'tool/result', seq };
}

const SESSION_BOOKKEEPING_TYPES: ReadonlySet<string> = new Set([
  'session/end-seed',
  'agent/inbox/spliced',
]);

function takeStock(input: RebuildRepairInput):
  | { readonly ok: true; readonly landed: readonly RebuildLandedRow[];
      readonly closers: readonly RebuildCloser[];
      readonly foreign: { readonly seq: number; readonly type: string } | null }
  | { readonly ok: false; readonly reason: string } {
  const landed: RebuildLandedRow[] = [];
  const closers: RebuildCloser[] = [];
  let plannedIndex = 0;
  let foreign: { readonly seq: number; readonly type: string } | null = null;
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
    if (SESSION_BOOKKEEPING_TYPES.has(event.type)) continue;
    if (event.type === 'compaction/prune') continue;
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

function hostClosedRows(input: RebuildRepairInput, plan: RebuildPlan, stock: Extract<
  ReturnType<typeof takeStock>, { ok: true }>, rowCount: number): ReadonlyMap<number, HostClosedRow> {
  const closed = new Map<number, HostClosedRow>();
  const usedSeqs = new Set<number>();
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

function contentIsOrigin(input: RebuildRepairInput,
  copy: Extract<PlannedCopy, { kind: 'tool-result' }>, closer: RebuildCloser): boolean {
  const origin = input.origins.get(copy.seq);
  const data = closer.event.data;
  if (origin === undefined || origin.type !== 'tool/result' || !isRecord(data)) return false;
  const message = data['message'];
  if (!isRecord(message)) return false;
  return JSON.stringify(message['content']) === JSON.stringify(origin.message.content);
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
