
import type {
  Clock, Ledger, LedgerEvent, PreparedIntent, PreparableApplication, RecallId, RecallRecord,
  SourceRef,
} from '@cremator/core';
import { receiptLine, sha256Sync, toBytes } from '@cremator/core';
import type { RebuildLedgerBegin, RebuildLedgerFinish, RebuildLedgerHooks,
  RebuildRepairLedger } from './rebuild-commit.js';
import { COPY_ROW_OFFSET, receiptSlotFor } from './rebuild-events.js';
import type { RebuildRemovedUnit, RebuildRow } from './rebuild-events.js';
import type { MountJournal } from './journal-kinds.js';
import { writeRebuildBegin, writeRebuildFinish } from './mount-state.js';
import type { RebuildBeginRecord, RebuildLandedRecord, RebuildRemovalRecord,
  RebuildUnitRecord } from './mount-state.js';
import type { PlannedCopy } from './rebuild-plan.js';
import { resolveSessionStorage } from './storage.js';
import type { ResolvedRacoonsStorage } from './storage.js';

export interface RebuildLedgerDeps {
  readonly sessionId: string;
  readonly storage: ResolvedRacoonsStorage;
  readonly ledger: Ledger;
  readonly clock: Clock;
  readonly journal: MountJournal;
}

interface RebuildEnginePreparedEvent extends Extract<LedgerEvent, { readonly kind: 'prepared' }> {
  readonly engine: {
    readonly intent: PreparedIntent;
    readonly sealedEpisodeIds: readonly string[];
    readonly removedBytes: number;
    readonly generatedBytes: number | null;
    readonly recallIds: readonly RecallId[];
    readonly sources: readonly { readonly source: SourceRef; readonly recallId: RecallId }[];
  };
}

export function rebuildLedgerHooks(deps: RebuildLedgerDeps): RebuildLedgerHooks {
  let prepared: PreparedIntent | null = null;
  let begun: RebuildBeginRecord | null = null;
  return {
    begin: async (event: RebuildLedgerBegin): Promise<void> => {
      if (event.sessionId !== deps.sessionId) {
        throw new Error(`cremator: the rebuild hooks are bound to ${deps.sessionId}, `
          + `not ${event.sessionId}`);
      }
      const intent = await deps.ledger.prepare(applicationOf(event));
      const begin = beginRecordOf(event, intent, deps.clock.nowMs());
      if (!writeRebuildBegin(deps.storage, deps.sessionId, begin, deps.journal)) {
        throw new Error('cremator: the rebuild begin row could not be written');
      }
      const held = await heldRowsOf(deps, begin);
      if (held.preparedAtMs === null) {
        throw new Error(`cremator: the backup holds no prepared intent ${begin.intentId}`);
      }
      await deps.ledger.append(enginePreparedOf(intent, event.block.archives,
        held.preparedAtMs, generatedBytesOfBlock(event)));
      prepared = intent;
      begun = begin;
    },
    finish: async (event: RebuildLedgerFinish): Promise<void> => {
      const intent = prepared;
      if (intent === null || begun === null) {
        throw new Error('cremator: the rebuild finish row has no begin row of its own');
      }
      const finishedAtMs = deps.clock.nowMs();
      const landed = landedRecordsOf(event.landed, begun);
      await deps.ledger.append(appliedEventOf(intent, landed, finishedAtMs, deps));
      if (!writeRebuildFinish(deps.storage, deps.sessionId, landed, finishedAtMs, deps.journal)) {
        throw new Error('cremator: the rebuild finish row could not be written');
      }
      prepared = null;
    },
  };
}

function applicationOf(event: RebuildLedgerBegin): PreparableApplication {
  const digest = sha256Sync(toBytes(JSON.stringify([
    event.plan, event.block.archives.map(archive => archive.recall.id),
  ])));
  return {
    sessionId: event.sessionId,
    ...blockIntentIdentityOf(event.sessionId, event.plan.boundarySeq, event.plan.shadowedRange.end),
    phase: 'at-rest',
    applicationSha256: digest,
    archives: event.block.archives,
    appendRecords: [],
    sealedEpisodeIds: [],
  };
}

function blockIntentIdentityOf(sessionId: string, boundarySeq: number,
  lastSeq: number): Pick<PreparableApplication, 'eventId' | 'baseRevision'> {
  return {
    eventId: `dsh:${sessionId}:rebuild:${String(boundarySeq)}`,
    baseRevision: `rebuild:${String(lastSeq)}`,
  };
}

interface RebuildEngineArchive {
  readonly recall: RecallRecord;
}

function enginePreparedOf(intent: PreparedIntent, archives: readonly RebuildEngineArchive[],
  atMs: number, generatedBytes: number | null): RebuildEnginePreparedEvent {
  return {
    kind: 'prepared', sessionId: intent.sessionId,
    eventKey: `rebuild-prepared:${intent.intentId}`, atMs,
    intentId: intent.intentId, applicationSha256: intent.applicationSha256,
    engine: {
      intent, sealedEpisodeIds: [],
      removedBytes: archives.reduce((total, archive) => total + archive.recall.parts
        .reduce((sum, part) => sum + part.removedRanges
          .reduce((count, span) => count + span.range.endByteExclusive - span.range.startByte, 0), 0), 0),
      generatedBytes,
      recallIds: [...new Set(archives.map(archive => archive.recall.id))],
      sources: archives.flatMap(archive => archive.recall.parts.map(part => ({
        source: part.source, recallId: archive.recall.id,
      }))),
    },
  };
}

interface RebuildReceiptEntry {
  readonly unit: RebuildRemovedUnit;
  readonly recallId: string;
}

function receiptBytesOf(entries: readonly RebuildReceiptEntry[]): number {
  return toBytes(entries.map(entry => receiptLine({
    path: receiptSlotFor(entry.unit), ranges: [], label: null, recallId: entry.recallId,
  })).join('\n')).byteLength;
}

function generatedBytesOfBlock(event: RebuildLedgerBegin): number {
  return receiptBytesOf(event.units.map((unit, index) => {
    const archive = event.block.archives[index];
    if (archive === undefined) {
      throw new Error('cremator: the begin event\'s units and archives disagree');
    }
    return { unit, recallId: archive.recall.id };
  }));
}

function beginRecordOf(event: RebuildLedgerBegin, intent: PreparedIntent,
  openedAtMs: number): RebuildBeginRecord {
  const removals = event.plan.removals;
  if (event.edits.length !== removals.length
    || event.units.length !== removals.length
    || event.block.archives.length !== removals.length) {
    throw new Error('cremator: the begin event\'s edits, units, removals and archives disagree');
  }
  return {
    sessionId: event.sessionId,
    boundarySeq: event.plan.boundarySeq,
    lastSeq: event.plan.shadowedRange.end,
    entryLength: event.entryLength,
    shadowedSeqs: [...event.plan.shadowedSeqs],
    intentId: intent.intentId,
    removals: removals.map((removal, index) => {
      const archive = event.block.archives[index];
      const edit = event.edits[index];
      const unit = event.units[index];
      if (archive === undefined || edit === undefined || edit.unitId !== removal.unitId
        || unit === undefined || unit.unitId !== removal.unitId) {
        throw new Error(`cremator: no archive row, edit or unit for removed unit ${removal.unitId}`);
      }
      return {
        unitId: removal.unitId, kind: removal.kind, nodeSeq: removal.nodeSeq,
        digest: removal.digest, callId: edit.callId, blockOrdinals: edit.blockOrdinals,
        recallId: archive.recall.id,
        unit: unitRecordOf(unit),
      };
    }),
    rows: event.block.rows.map((row, index) => {
      const copy = index < COPY_ROW_OFFSET ? undefined : event.plan.copies[index - COPY_ROW_OFFSET];
      if (index >= COPY_ROW_OFFSET && copy === undefined) {
        throw new Error('cremator: the planned rows hold more rows than the plan\'s copies');
      }
      return {
        kind: row.kind, type: row.type,
        originSeq: copy === undefined ? null : originSeqOf(copy),
        digest: rowDigest(row),
      };
    }),
    openedAtMs,
  };
}

function originSeqOf(copy: PlannedCopy): number {
  return copy.kind === 'tool-call' ? copy.callSeq : copy.seq;
}

function unitRecordOf(unit: RebuildRemovedUnit): RebuildUnitRecord {
  const bytesBase64 = Buffer.from(unit.bytes).toString('base64');
  if (unit.kind === 'tool-call-arguments') {
    return { kind: unit.kind, unitId: unit.unitId, nodeId: unit.nodeId, bytesBase64,
      callId: unit.callId, callOrdinal: unit.callOrdinal, toolName: unit.toolName };
  }
  if (unit.kind === 'assistant-reasoning') {
    return { kind: unit.kind, unitId: unit.unitId, nodeId: unit.nodeId, bytesBase64,
      blockOrdinals: unit.blockOrdinals, turnOrdinal: unit.turnOrdinal,
      stepOrdinal: unit.stepOrdinal };
  }
  return { kind: unit.kind, unitId: unit.unitId, nodeId: unit.nodeId, bytesBase64,
    sourceKind: unit.sourceKind, seq: unit.seq };
}

function rowDigest(row: RebuildRow): string {
  return sha256Sync(toBytes(JSON.stringify([row.type, row.data])));
}

function landedRecordsOf(landed: RebuildLedgerFinish['landed'],
  begin: RebuildBeginRecord): readonly RebuildLandedRecord[] {
  return landed.map((row, index) => {
    const planned = begin.rows[row.index];
    if (planned === undefined || row.index !== index) {
      throw new Error('cremator: the landed rows do not match the begin row\'s plan');
    }
    return { index: row.index, kind: row.kind, type: row.type, seq: row.seq,
      originSeq: planned.originSeq };
  });
}

function appliedEventOf(intent: PreparedIntent, landed: readonly RebuildLandedRecord[],
  finishedAtMs: number, deps: RebuildLedgerDeps): LedgerEvent {
  const last = landed[landed.length - 1];
  if (last === undefined) {
    throw new Error('cremator: the rebuild finish row has no landed rows');
  }
  return {
    kind: 'applied', sessionId: deps.sessionId,
    eventKey: `rebuild-applied:${intent.intentId}`, atMs: finishedAtMs,
    receipt: {
      intentId: intent.intentId, sessionId: deps.sessionId,
      baseRevision: intent.baseRevision,
      resultRevision: `rebuild:${String(last.seq)}`,
      applicationSha256: intent.applicationSha256, appliedAtMs: finishedAtMs,
    },
  };
}

export function rebuildRepairLedger(deps: RebuildLedgerDeps,
  begin: RebuildBeginRecord): RebuildRepairLedger {
  return {
    complete: async landed => {
      const held = await heldRowsOf(deps, begin);
      if (held.sha256 === null) {
        throw new Error(`cremator: the backup holds no prepared intent ${begin.intentId}`);
      }
      const finishedAtMs = deps.clock.nowMs();
      const records = landed.map(row => {
        const planned = begin.rows[row.index];
        if (planned === undefined) {
          throw new Error('cremator: the repaired rows do not match the begin row\'s plan');
        }
        return { index: row.index, kind: row.kind, type: row.type, seq: row.seq,
          originSeq: planned.originSeq };
      });
      const last = records[records.length - 1];
      if (last === undefined) {
        throw new Error('cremator: the repair completed no rows');
      }
      if (!held.applied) {
        await deps.ledger.append({
          kind: 'applied', sessionId: deps.sessionId,
          eventKey: `rebuild-applied:${begin.intentId}`, atMs: finishedAtMs,
          receipt: {
            intentId: begin.intentId, sessionId: deps.sessionId,
            baseRevision: `rebuild:${String(begin.lastSeq)}`,
            resultRevision: `rebuild:${String(last.seq)}`,
            applicationSha256: held.sha256, appliedAtMs: finishedAtMs,
          },
        });
      }
      if (!writeRebuildFinish(deps.storage, deps.sessionId, records, finishedAtMs, deps.journal)) {
        throw new Error('cremator: the repair finish row could not be written');
      }
    },
    abandon: async reason => {
      const held = await heldRowsOf(deps, begin);
      const finishedAtMs = deps.clock.nowMs();
      if (!held.abandoned) {
        await deps.ledger.append({
          kind: 'abandoned', sessionId: deps.sessionId,
          eventKey: `rebuild-abandoned:${begin.intentId}`, atMs: finishedAtMs,
          intentId: begin.intentId, reason,
        });
      }
      if (!writeRebuildFinish(deps.storage, deps.sessionId, [], finishedAtMs, deps.journal)) {
        throw new Error('cremator: the repair finish row could not be written');
      }
    },
  };
}

export async function backfillRebuildEngineRows(deps: RebuildLedgerDeps,
  begins: readonly RebuildBeginRecord[]): Promise<void> {
  const own = begins.filter(begin => begin.sessionId === deps.sessionId);
  const first = own[0];
  if (first === undefined) return;
  const named = (begin: RebuildBeginRecord): { intentId: string; boundarySeq: number } =>
    ({ intentId: begin.intentId, boundarySeq: begin.boundarySeq });
  let held: Map<string, HeldRows>;
  try {
    held = await heldRowsOfAll(deps, new Set(own.map(begin => begin.intentId)));
  } catch (error) {
    deps.journal('rebuild-engine-row-backfill-failed', { sessionId: deps.sessionId,
      ...named(first), message: messageOf(error) });
    return;
  }
  for (const begin of own) {
    const rows = held.get(begin.intentId);
    if (rows === undefined || rows.enginePrepared || !rows.applied || rows.sha256 === null
      || rows.preparedAtMs === null) {
      continue;
    }
    try {
      const intent: PreparedIntent = {
        intentId: begin.intentId, sessionId: deps.sessionId,
        ...blockIntentIdentityOf(deps.sessionId, begin.boundarySeq, begin.lastSeq),
        applicationSha256: rows.sha256,
      };
      const archives: RebuildEngineArchive[] = [];
      for (const removal of begin.removals) {
        archives.push({ recall: await deps.ledger.recall(removal.recallId) });
      }
      await deps.ledger.append(enginePreparedOf(intent, archives, rows.preparedAtMs,
        generatedBytesOfBegin(begin)));
      rows.enginePrepared = true;
      deps.journal('rebuild-engine-row-backfilled', { sessionId: deps.sessionId, ...named(begin) });
    } catch (error) {
      deps.journal('rebuild-engine-row-backfill-failed', { sessionId: deps.sessionId,
        ...named(begin), message: messageOf(error) });
    }
  }
}

function generatedBytesOfBegin(begin: RebuildBeginRecord): number | null {
  const entries: RebuildReceiptEntry[] = [];
  for (const removal of begin.removals) {
    const unit = removedUnitOf(removal);
    if (unit === null) return null;
    entries.push({ unit, recallId: removal.recallId });
  }
  return receiptBytesOf(entries);
}

function removedUnitOf(removal: RebuildRemovalRecord): RebuildRemovedUnit | null {
  const unit = removal.unit;
  if (unit === undefined) return null;
  const bytes = new Uint8Array(Buffer.from(unit.bytesBase64, 'base64'));
  if (unit.kind === 'tool-call-arguments') {
    if (unit.callId === undefined || unit.callOrdinal === undefined
      || unit.toolName === undefined) {
      return null;
    }
    return {
      kind: 'tool-call-arguments', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
      callId: unit.callId, callOrdinal: unit.callOrdinal, toolName: unit.toolName,
    };
  }
  if (unit.kind === 'assistant-reasoning') {
    if (unit.turnOrdinal === undefined || unit.stepOrdinal === undefined) return null;
    return {
      kind: 'assistant-reasoning', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
      blockOrdinals: unit.blockOrdinals ?? [], turnOrdinal: unit.turnOrdinal,
      stepOrdinal: unit.stepOrdinal,
    };
  }
  if (unit.kind === 'checkpoint-card') {
    if (unit.sourceKind === undefined || unit.seq === undefined) return null;
    return {
      kind: 'checkpoint-card', unitId: unit.unitId, nodeId: unit.nodeId, bytes,
      sourceKind: unit.sourceKind, seq: unit.seq,
    };
  }
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface HeldRows {
  sha256: string | null;
  preparedAtMs: number | null;
  enginePrepared: boolean;
  applied: boolean;
  abandoned: boolean;
}

function noHeldRows(): HeldRows {
  return { sha256: null, preparedAtMs: null, enginePrepared: false, applied: false, abandoned: false };
}

function intentIdOf(event: LedgerEvent): string | null {
  if (event.kind === 'prepared' || event.kind === 'abandoned') return event.intentId;
  return event.kind === 'applied' ? event.receipt.intentId : null;
}

function noteRow(held: HeldRows, event: LedgerEvent): void {
  if (event.kind === 'prepared') {
    if (held.sha256 === null) held.preparedAtMs = event.atMs;
    held.sha256 = event.applicationSha256;
    if ('engine' in event) held.enginePrepared = true;
  } else if (event.kind === 'applied') {
    held.applied = true;
  } else if (event.kind === 'abandoned') {
    held.abandoned = true;
  }
}

async function heldRowsOf(deps: RebuildLedgerDeps, begin: RebuildBeginRecord): Promise<HeldRows> {
  const held = noHeldRows();
  for await (const { event } of deps.ledger.events(deps.sessionId)) {
    if (intentIdOf(event) === begin.intentId) noteRow(held, event);
  }
  return held;
}

async function heldRowsOfAll(deps: RebuildLedgerDeps,
  intentIds: ReadonlySet<string>): Promise<Map<string, HeldRows>> {
  const held = new Map<string, HeldRows>();
  for (const intentId of intentIds) held.set(intentId, noHeldRows());
  for await (const { event } of deps.ledger.events(deps.sessionId)) {
    const intentId = intentIdOf(event);
    if (intentId === null) continue;
    const rows = held.get(intentId);
    if (rows !== undefined) noteRow(rows, event);
  }
  return held;
}
