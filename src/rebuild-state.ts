/**
 * The stored rebuild's ledger rows: the archive rows, the begin row and the
 * finish row (ISSUE-688). This module is the real `RebuildLedgerHooks` — the
 * commit awaits its `begin` before the tail check and its `finish` after the
 * flush, and the default `NO_LEDGER` still does nothing, so a caller without a
 * mount passes nothing.
 *
 * The order is ADR-0085's, steps 1 and 5:
 *
 * - `begin`: the ledger `prepare` of the block's archive rows, one per removed
 *   unit, banks the exact bytes and their recall ids first; then the begin row
 *   goes to `mount-state.json`'s `rebuilds` fact, and then the engine's own
 *   row for the intent sits in the ledger (ISSUE-812, `enginePreparedOf`). All
 *   sit before the first append, so a cut after them leaves the bytes banked
 *   and the block repairable. The rows never enter the dsh log.
 * - `finish`: the ledger's `applied` row first, then the finish row. A throw
 *   from either is caught by the commit: the block's dsh rows are whole, the
 *   begin row stays open, and the repair finishes it.
 *
 * A block that landed before the engine's row existed (before ISSUE-812) left
 * an applied intent with the bare row only, and core blocks every later pass
 * on it. When the mount opens the session, `backfillRebuildEngineRows`
 * (ISSUE-817) writes that row once for each such block, under the fix's own
 * stamp, and never touches a row the ledger already holds.
 *
 * The begin row carries what the next start's repair reads: the boundary, the
 * last shadowed seq, the log length at entry, the removed units' edits with
 * their recall ids and judged facts, and each planned row with its origin seq
 * and a digest. The finish row carries the landed seqs, each with its origin
 * seq joined from the begin row by index. A finish row closes the row whatever
 * the log's length (`readRebuildRows`): a lost log cannot be rebuilt from, and
 * a row that read open forever would stand the pass down on every step
 * (ADR-0085 decision 9).
 *
 * No plan id or round is minted anywhere in the lane, so the row carries the
 * ledger intent id (the block's own deterministic identity) in their place.
 */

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

/** The deps one session's hooks are built from: the mount's own seams. */
export interface RebuildLedgerDeps {
  /** The session the rows name; a begin event naming another session throws. */
  readonly sessionId: string;
  /** The resolved durable target this session's `mount-state.json` lives under. */
  readonly storage: ResolvedRacoonsStorage;
  /** The session's ledger: `prepare` banks the archive rows, `append` writes `applied`. */
  readonly ledger: Ledger;
  /** The clock the rows' timestamps carry. */
  readonly clock: Clock;
  /** The mount journal a failed state write is named on. */
  readonly journal: MountJournal;
}

/**
 * The engine's `prepared` row as the engine itself stores it: the ledger's bare
 * row plus the `engine` block the engine reads back. `LedgerEvent`'s own
 * `prepared` member names no such block (it is the journal writer's, not the
 * ledger type's), so the shape is named here for the one row this lane writes.
 */
interface RebuildEnginePreparedEvent extends Extract<LedgerEvent, { readonly kind: 'prepared' }> {
  readonly engine: {
    readonly intent: PreparedIntent;
    readonly sealedEpisodeIds: readonly string[];
    readonly removedBytes: number;
    /**
     * The receipt replacement's bytes, or null when the write cannot derive
     * them: a missing figure is unknown, never 0 (ADR-0107 decision 2).
     */
    readonly generatedBytes: number | null;
    readonly recallIds: readonly RecallId[];
    readonly sources: readonly { readonly source: SourceRef; readonly recallId: RecallId }[];
  };
}

/**
 * The real ledger hooks for one session's rebuilds (ADR-0085, steps 1 and 5).
 * One rebuild is in flight at a time: the pass skips while a begin row
 * is open, so `finish` completes the begin row this closure last wrote.
 */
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
      // ADR-0085 step 1: the archive rows are banked before the begin row sits.
      if (!writeRebuildBegin(deps.storage, deps.sessionId, begin, deps.journal)) {
        throw new Error('cremator: the rebuild begin row could not be written');
      }
      // ISSUE-812: the engine's row for the same intent, after the begin row. A
      // write that fails here leaves the open row the repair abandons, never a
      // prepared intent that no row can repair.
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
      // The ledger's `applied` row first, then the finish row (ISSUE-744; the
      // two writes ADR-0085 step 5 names). The other order closed the row
      // over a ledger at `prepared`: a throw here leaves the ledger holding
      // `applied` and the begin row open, and the repair skips the row it
      // already holds.
      await deps.ledger.append(appliedEventOf(intent, landed, finishedAtMs, deps));
      if (!writeRebuildFinish(deps.storage, deps.sessionId, landed, finishedAtMs, deps.journal)) {
        throw new Error('cremator: the rebuild finish row could not be written');
      }
      prepared = null;
    },
  };
}

/**
 * The bare application the lane prepares: the block's archive rows and no
 * append records. A bare subset carries no full-hash envelope, so the ledger
 * verifies the digest's format and the archives' recall identity, not the
 * digest over bytes.
 */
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

/**
 * The event id and base revision a block's application is prepared under.
 *
 * The event id is deterministic per (session, kind, seq), the product's own
 * `eventIdFor` shape, so a replayed event never doubles an intent. The base
 * revision is the log position the plan was built from; the `applied` receipt's
 * result revision names the position after the block. The lane re-checks
 * freshness with the tail check, not a revision counter.
 *
 * Both are spelled from two numbers the begin row stores, so a later open
 * rebuilds the intent a landed block was prepared under from that row alone,
 * with the same two strings (`backfillRebuildEngineRows`, ISSUE-817).
 */
function blockIntentIdentityOf(sessionId: string, boundarySeq: number,
  lastSeq: number): Pick<PreparableApplication, 'eventId' | 'baseRevision'> {
  return {
    eventId: `dsh:${sessionId}:rebuild:${String(boundarySeq)}`,
    baseRevision: `rebuild:${String(lastSeq)}`,
  };
}

/** What the engine's row reads off a block's archive rows: the recall and its parts. */
interface RebuildEngineArchive {
  readonly recall: RecallRecord;
}

/**
 * The engine's own `prepared` row for the block's intent (ISSUE-812).
 *
 * Before a pass removes anything, the engine reads an `engine` block off the
 * prepared row of every applied intent: which event the intent belongs to and
 * which episodes it sealed (`committedState`,
 * packages/core/src/engine/committed.ts). An applied intent whose row carries
 * none blocks every later pass as `recovery-pending`. The engine's own applies
 * write that row right after the ledger's bare one (`recordPrepared`,
 * packages/core/src/engine/journal.ts). The block wrote the bare one only, so
 * after one landed block no pass removed anything again.
 *
 * A block seals no episode, and its event id is never an engine event: the row
 * says exactly that. The measurements are what the
 * composer dock's counter reads (src/cremated-bytes.ts): the banked removed
 * bytes and the bytes of the receipt replacement the block writes in place
 * (ADR-0107 decision 1). `generatedBytes` is null when the write cannot derive
 * the receipt's exact bytes; a missing figure stays unknown, never 0 (decision
 * 2), and an empty receipt is a known 0.
 *
 * `atMs` is the intent's own `prepared` time, so the row is the same bytes each
 * time it is written. A block planned again for the same intent (ADR-0085
 * decision 9) then finds the row the ledger already holds, and appends nothing.
 * The backfill (ISSUE-817) writes through here too, with the archives read
 * back from the ledger, so a begin row that keeps its unit facts gives the row
 * the begin would have written; a row that does not records generated null.
 */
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

/** One receipt line's facts: the removed unit and the recall id its archive row banked. */
interface RebuildReceiptEntry {
  readonly unit: RebuildRemovedUnit;
  readonly recallId: string;
}

/**
 * The receipt replacement's generated bytes: one line per removed unit, joined
 * by newlines, built from the same unit facts and recall ids the block builds
 * it from (`buildRebuild`, src/rebuild-events.ts). Its UTF-8 bytes are the text
 * the block writes in place, so they are the generated side of the T1 term.
 */
function receiptBytesOf(entries: readonly RebuildReceiptEntry[]): number {
  return toBytes(entries.map(entry => receiptLine({
    path: receiptSlotFor(entry.unit), ranges: [], label: null, recallId: entry.recallId,
  })).join('\n')).byteLength;
}

/**
 * The block's generated bytes, from the facts the begin event carries. The
 * receipt text is the canonical one (`buildRebuild` built it from these same
 * units and archive rows), so its length is exact here.
 */
function generatedBytesOfBlock(event: RebuildLedgerBegin): number {
  return receiptBytesOf(event.units.map((unit, index) => {
    const archive = event.block.archives[index];
    if (archive === undefined) {
      throw new Error('cremator: the begin event\'s units and archives disagree');
    }
    return { unit, recallId: archive.recall.id };
  }));
}

/**
 * The begin row's record: the facts the repair reads. The removals,
 * the event's edits and the archive rows arrive in the same plan order; a
 * length or id mismatch is a caller bug and throws.
 */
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
      // The price row and the replacement have no single origin: the
      // replacement spans the shadowed seqs the record already carries.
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

/** The origin seq one planned copy reads; the call row's origin is its call's seq. */
function originSeqOf(copy: PlannedCopy): number {
  return copy.kind === 'tool-call' ? copy.callSeq : copy.seq;
}

/** One removed unit as the begin row stores it: the bytes in base64, the slot facts as judged. */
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

/** The digest a planned row is matched by: the row's own data, once built. */
function rowDigest(row: RebuildRow): string {
  return sha256Sync(toBytes(JSON.stringify([row.type, row.data])));
}

/**
 * The finish row's landed records: each landed seq joined with its origin seq
 * from the begin row's planned rows, by index — the same order the block
 * appended in. A landed list longer than the plan is a caller bug.
 */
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

/** The ledger's `applied` row. */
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

/**
 * The repair's ledger hooks (ISSUE-689): the ledger's `applied` row and the
 * finish row when the repair completes the block, the ledger's `abandoned`
 * row and the finish row when nothing of ours landed. A repair runs in any
 * process, so the intent comes back from durable state instead of a closure:
 * the begin row carries the intent id, and the prepared event in the ledger's
 * own history carries the digest the `applied` receipt must repeat. The
 * ledger row goes first, as the commit's finish writes it; a repair that
 * finds the row already in the ledger skips it and closes the begin row.
 */
export function rebuildRepairLedger(deps: RebuildLedgerDeps,
  begin: RebuildBeginRecord): RebuildRepairLedger {
  return {
    complete: async landed => {
      const held = await heldRowsOf(deps, begin);
      if (held.sha256 === null) {
        throw new Error(`cremator: the backup holds no prepared intent ${begin.intentId}`);
      }
      const finishedAtMs = deps.clock.nowMs();
      // The repair's landed list may skip a planned row — a result copy the
      // host closed is replaced, never appended — so the join is by the row's
      // own index, not by position.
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
      // The ledger's `abandoned` row, then the closed row. The verdicts stay
      // withheld and pending.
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

/**
 * Backfill the engine's `prepared` row for blocks that landed before ISSUE-812
 * (ISSUE-817).
 *
 * Until that fix a block's `begin` wrote the ledger's bare `prepare` row and
 * never the engine's own row, so its applied intent reads as one without event
 * or seal metadata and every later pass answers `recovery-pending`. The fix
 * changes what a new block writes; a file already on disk stays as it was.
 * When the mount opens the session it hands the begin rows here, and each
 * block of the old shape gets the row the fix would have written.
 *
 * The old shape is one thing: an intent that is applied and whose `prepared`
 * rows carry no `engine` block. An intent the engine's row already stands for
 * is left alone, so a ledger the fixed code wrote gains nothing and a second
 * open writes nothing. An intent that is not applied is the repair's
 * (ISSUE-689): an open begin row is finished or abandoned at the next request,
 * and nothing is written ahead of it.
 *
 * The row is `enginePreparedOf` over what the begin row and the ledger hold:
 * the intent's identity off the row's own two numbers, the digest and the time
 * off the bare row, the archives read back by recall id, and the generated
 * bytes rebuilt from the unit facts the row keeps (ISSUE-744). For a row that
 * keeps them it is the same bytes the begin would have written, under the fix's
 * own stamp (the intent's `prepared` time): a block planned again for the same
 * intent finds it and appends nothing, and two opens that race write the same
 * bytes and the ledger keeps one. A row that predates the unit facts records
 * the generated figure as null, unknown rather than 0 (ADR-0107 decision 2). A
 * row that differs under the same key is refused by the ledger and named here;
 * nothing is ever rewritten. Only the begin rows' own intents are read or
 * written.
 *
 * A fork carries the parent's rows (ISSUE-422): a begin row naming another
 * session is not this session's block, and is skipped before the ledger is
 * read. A read or write that fails is named, the session opens as it was (the
 * pass still stands down), and the next open tries again.
 *
 * What one open pays here. Begin rows are never removed, and every open of the
 * session comes through here, so the cost follows what the begin rows name and
 * not what was healed: a session with no begin row of its own reads nothing at
 * all, and with begin rows the session ledger is read ONCE for all of them,
 * the one read the engine's own pass makes too (`readEntries`,
 * packages/core/src/engine/journal.ts). The facts every begin row is judged
 * by are collected in that one pass (`heldRowsOfAll`). A healed ledger still
 * pays that one read: the ledger is the record of the heal (ADR-0015), so it
 * is read to learn that nothing is owed.
 */
export async function backfillRebuildEngineRows(deps: RebuildLedgerDeps,
  begins: readonly RebuildBeginRecord[]): Promise<void> {
  // Only this session's own rows name a block to judge.
  const own = begins.filter(begin => begin.sessionId === deps.sessionId);
  const first = own[0];
  // Nothing to heal, so nothing is read: no begin row of this session's names
  // an intent. Most sessions never have a block.
  if (first === undefined) return;
  const named = (begin: RebuildBeginRecord): { intentId: string; boundarySeq: number } =>
    ({ intentId: begin.intentId, boundarySeq: begin.boundarySeq });
  let held: Map<string, HeldRows>;
  try {
    held = await heldRowsOfAll(deps, new Set(own.map(begin => begin.intentId)));
  } catch (error) {
    // The session's rows could not be read: no row can be judged. Named once,
    // for the first block, and the next open reads again.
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
      // The archive rows in the plan's order: the begin row holds each
      // removal's recall id at its archive row's own index.
      const archives: RebuildEngineArchive[] = [];
      for (const removal of begin.removals) {
        archives.push({ recall: await deps.ledger.recall(removal.recallId) });
      }
      await deps.ledger.append(enginePreparedOf(intent, archives, rows.preparedAtMs,
        generatedBytesOfBegin(begin)));
      // The row stands now. A later begin row of the same intent (a block
      // planned again for it, ADR-0085 decision 9) is judged on it, as it was
      // when every begin row read the ledger for itself.
      rows.enginePrepared = true;
      deps.journal('rebuild-engine-row-backfilled', { sessionId: deps.sessionId, ...named(begin) });
    } catch (error) {
      deps.journal('rebuild-engine-row-backfill-failed', { sessionId: deps.sessionId,
        ...named(begin), message: messageOf(error) });
    }
  }
}

/**
 * The receipt's generated bytes as the begin row alone can tell them: rebuilt
 * from the unit facts the row keeps (ISSUE-744). Null when a removal's unit
 * facts are absent or incomplete — a row written before those facts were kept
 * — so the engine row records an unknown figure instead of a silent 0. A row
 * with no removals writes no receipt line, so its 0 is known.
 */
function generatedBytesOfBegin(begin: RebuildBeginRecord): number | null {
  const entries: RebuildReceiptEntry[] = [];
  for (const removal of begin.removals) {
    const unit = removedUnitOf(removal);
    if (unit === null) return null;
    entries.push({ unit, recallId: removal.recallId });
  }
  return receiptBytesOf(entries);
}

/** One stored unit record as the receipt slot reads it; null when a slot fact is missing. */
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

/** A failure's own words, for the journal line that names it. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What the ledger holds for one intent, as its rows are read in order. */
interface HeldRows {
  /** The digest of the intent's last `prepared` row; null when it has none. */
  sha256: string | null;
  /** The time of the intent's first `prepared` row: the ledger's bare row. */
  preparedAtMs: number | null;
  /** A `prepared` row of the intent carries the `engine` block (ISSUE-812). */
  enginePrepared: boolean;
  applied: boolean;
  abandoned: boolean;
}

/** Nothing held yet: every fact null or false, before a row is read. */
function noHeldRows(): HeldRows {
  return { sha256: null, preparedAtMs: null, enginePrepared: false, applied: false, abandoned: false };
}

/** The intent a ledger row names, or null for a row that names none. */
function intentIdOf(event: LedgerEvent): string | null {
  if (event.kind === 'prepared' || event.kind === 'abandoned') return event.intentId;
  return event.kind === 'applied' ? event.receipt.intentId : null;
}

/**
 * Fold one row into what is held for the intent it names. The one rule for
 * these facts: the begin, the repair and the backfill all read them off it.
 */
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

/**
 * What the ledger already holds for the begin row's intent: the digest its
 * `applied` receipt must repeat, the time of the intent's own `prepared` row
 * (the first one written, the ledger's bare row), whether the engine's own row
 * stands for it, and whether its closing row landed.
 */
async function heldRowsOf(deps: RebuildLedgerDeps, begin: RebuildBeginRecord): Promise<HeldRows> {
  const held = noHeldRows();
  for await (const { event } of deps.ledger.events(deps.sessionId)) {
    if (intentIdOf(event) === begin.intentId) noteRow(held, event);
  }
  return held;
}

/**
 * The facts `heldRowsOf` reads for one intent, for every given intent off ONE
 * read of the session ledger (ISSUE-817). An intent the ledger holds no row
 * for is in the map with nothing held. Only the given intents are collected.
 */
async function heldRowsOfAll(deps: RebuildLedgerDeps,
  intentIds: ReadonlySet<string>): Promise<Map<string, HeldRows>> {
  const held = new Map<string, HeldRows>();
  for (const intentId of intentIds) held.set(intentId, noHeldRows());
  // One pass over the session's rows, the way the engine reads them at each
  // pass (`readEntries`, packages/core/src/engine/journal.ts): no read per
  // block, and no second path into the ledger.
  for await (const { event } of deps.ledger.events(deps.sessionId)) {
    const intentId = intentIdOf(event);
    if (intentId === null) continue;
    const rows = held.get(intentId);
    if (rows !== undefined) noteRow(rows, event);
  }
  return held;
}
