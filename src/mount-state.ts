import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApplyReceipt } from '@cremator/core';
import type { ResolvedRacoonsStorage } from './storage.js';
import { withSessionLedgerLock } from './storage.js';
import type { MountJournal } from './journal-kinds.js';

export const MOUNT_STATE_FILE = 'mount-state.json';

const MOUNT_STATE_VERSION = 1;

let tempSeq = 0;

export interface DurableInstall {
  readonly generation: number;
  readonly installedAtMs: number;
  readonly preInstallNodeIds: readonly string[];
  readonly sessionId?: string;
}

export interface DurableForget {
  readonly eventId: string;
  readonly unitId: string;
  readonly source: string;
  readonly label: string | null;
  readonly ranges: readonly { readonly startLine: number; readonly endLineInclusive: number }[];
}

export interface RebuildRemovalRecord {
  readonly unitId: string;
  readonly kind: string;
  readonly nodeSeq: number;
  readonly digest: string;
  readonly callId: string | null;
  readonly blockOrdinals: readonly number[];
  readonly recallId: string;
  readonly unit?: RebuildUnitRecord;
}

export interface RebuildUnitRecord {
  readonly kind: string;
  readonly unitId: string;
  readonly nodeId: string;
  readonly bytesBase64: string;
  readonly callId?: string;
  readonly callOrdinal?: number;
  readonly toolName?: string | null;
  readonly blockOrdinals?: readonly number[];
  readonly turnOrdinal?: number;
  readonly stepOrdinal?: number;
  /** Checkpoint card only: the card's declared source kind. */
  readonly sourceKind?: string;
  /** Checkpoint card only: the card's origin log seq. */
  readonly seq?: number;
}

export interface RebuildPlannedRowRecord {
  readonly kind: string;
  readonly type: string;
  readonly originSeq: number | null;
  readonly digest: string;
}

export interface RebuildBeginRecord {
  readonly sessionId: string;
  readonly boundarySeq: number;
  readonly lastSeq: number;
  readonly entryLength?: number;
  readonly shadowedSeqs: readonly number[];
  readonly intentId: string;
  readonly removals: readonly RebuildRemovalRecord[];
  readonly rows: readonly RebuildPlannedRowRecord[];
  readonly openedAtMs: number;
}

export interface RebuildLandedRecord {
  readonly index: number;
  readonly kind: string;
  readonly type: string;
  readonly seq: number;
  readonly originSeq: number | null;
}

export interface RebuildFinishRecord {
  readonly landed: readonly RebuildLandedRecord[];
  readonly finishedAtMs: number;
}

export interface RebuildLedgerRow {
  readonly begin: RebuildBeginRecord;
  readonly finish?: RebuildFinishRecord;
}

export interface RebuildHandoffVerdictRecord {
  readonly unitId: string;
  readonly kind: string;
  readonly action: string;
  readonly keepWhole: boolean;
  /** Checkpoint card only: the card's declared source kind, verified with the digest. */
  readonly sourceKind?: string;
  readonly nodeSeq: number | null;
  readonly digest: string;
}

export type RebuildHandoffUnitRecord =
  | {
    readonly kind: 'tool-call-arguments';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytesBase64: string;
    readonly callId: string;
    readonly callOrdinal: number;
    readonly toolName: string | null;
  }
  | {
    readonly kind: 'assistant-reasoning';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytesBase64: string;
    readonly blockOrdinals: readonly number[];
    readonly turnOrdinal: number;
    readonly stepOrdinal: number;
  }
  | {
    readonly kind: 'checkpoint-card';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytesBase64: string;
    readonly sourceKind: string;
    readonly seq: number;
  };

export interface RebuildHandoffFact {
  readonly sessionId: string;
  readonly verdicts: readonly RebuildHandoffVerdictRecord[];
  readonly removedUnits: readonly RebuildHandoffUnitRecord[];
}

interface MountDoc {
  readonly version?: number;
  readonly install?: DurableInstall;
  readonly forgets?: readonly unknown[];
  readonly receipts?: readonly unknown[];
  readonly rebuilds?: readonly unknown[];
  readonly rebuildHandoff?: RebuildHandoffFact;
  readonly typedPruneRequest?: DurableTypedRequest;
}

function sessionDirOf(target: ResolvedRacoonsStorage): string | null {
  return target.databasePath === ':memory:' ? null : dirname(target.databasePath);
}

interface DocRead {
  readonly doc: MountDoc;
  readonly reason?: string;
}

type RejectionSink = (reason: string) => void;

function readDoc(dir: string): DocRead {
  let raw: string;
  try {
    raw = fs.readFileSync(join(dir, MOUNT_STATE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: {} };
    return { doc: {}, reason: 'the mount-state file could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { doc: {}, reason: 'the mount-state file is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { doc: {}, reason: 'the mount-state file is not a JSON object' };
  }
  const version = (parsed as { readonly version?: unknown }).version;
  if (version !== undefined && version !== MOUNT_STATE_VERSION) {
    return { doc: {}, reason: 'the mount-state file declares format version '
      + `${String(version)}; this build reads only version ${String(MOUNT_STATE_VERSION)}` };
  }
  return { doc: parsed as MountDoc };
}

function refuseWrite(dir: string, reason: string, journal: MountJournal, sessionId: string,
  fields: Record<string, unknown>): false {
  journal('mount-state-error', { sessionId, ...fields, refused: true,
    reason: `refusing to overwrite ${join(dir, MOUNT_STATE_FILE)}: ${reason}` });
  return false;
}

function rejectionOf(journal: MountJournal | undefined, sessionId: string | undefined,
  fact: string): RejectionSink {
  return (reason: string): void => {
    journal?.('mount-state-error', { sessionId, fact, refused: true, reason });
  };
}

function nameSkippedRows(malformed: readonly MalformedRow[], fact: string,
  reject: RejectionSink): void {
  const count = malformed.length;
  if (count === 0) return;
  const positions = malformed.map(row => String(row.position + 1)).join(', ');
  reject(`the ${fact} record holds ${String(count)} structurally invalid`
    + ` row${count === 1 ? '' : 's'} at position${count === 1 ? '' : 's'} ${positions};`
    + ` skipping ${count === 1 ? 'it' : 'them'}`);
}

function publishDoc(dir: string, doc: MountDoc, journal: MountJournal, sessionId: string,
  fields: Record<string, unknown>): boolean {
  const final = join(dir, MOUNT_STATE_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify({ ...doc, version: MOUNT_STATE_VERSION })}\n`, 'utf8');
    fs.renameSync(temp, final);
    return true;
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {  }
    journal('mount-state-error', { sessionId, ...fields,
      message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function withLedgerLock(target: ResolvedRacoonsStorage, journal: MountJournal,
  sessionId: string, fields: Record<string, unknown>, write: () => boolean): boolean {
  const lock = withSessionLedgerLock(target, write);
  if (lock.ran) return lock.value;
  return lockFailure(journal, sessionId, fields, target.databasePath, lock.error);
}

function lockFailure(journal: MountJournal, sessionId: string,
  fields: Record<string, unknown>, databasePath: string, error: unknown): false {
  const reason = error instanceof Error ? error.message : String(error);
  journal('mount-state-error', { sessionId, ...fields, refused: true,
    reason: `refusing to write ${join(dirname(databasePath), MOUNT_STATE_FILE)} without the `
      + `backup's cross-process lock: ${reason}` });
  return false;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readInstallOf(doc: MountDoc): DurableInstall | null {
  const install = doc.install;
  if (typeof install !== 'object' || install === null) return null;
  const candidate = install as { readonly generation?: unknown; readonly installedAtMs?: unknown;
    readonly preInstallNodeIds?: unknown; readonly sessionId?: unknown };
  if (!isCount(candidate.generation) || candidate.generation < 1
    || !isCount(candidate.installedAtMs) || !Array.isArray(candidate.preInstallNodeIds)) return null;
  if (candidate.sessionId !== undefined && typeof candidate.sessionId !== 'string') return null;
  const ids = candidate.preInstallNodeIds.filter((id): id is string => typeof id === 'string');
  if (ids.length !== candidate.preInstallNodeIds.length) return null;
  return { generation: candidate.generation, installedAtMs: candidate.installedAtMs,
    preInstallNodeIds: ids, ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }) };
}

export function readInstall(target: ResolvedRacoonsStorage, journal?: MountJournal,
  sessionId?: string): DurableInstall | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'install');
  if (read.reason !== undefined) { reject(read.reason); return null; }
  const install = readInstallOf(read.doc);
  if (install === null && read.doc.install !== undefined) {
    reject('the install record is structurally invalid; reading it as absent');
  }
  return install;
}

export function writeInstall(target: ResolvedRacoonsStorage, install: DurableInstall,
  journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'install', generation: install.generation };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    return publishDoc(dir, { ...read.doc, install }, journal, sessionId, fields);
  });
}

function parseForgetRow(value: unknown): DurableForget | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { readonly eventId?: unknown; readonly unitId?: unknown;
    readonly source?: unknown; readonly label?: unknown; readonly ranges?: unknown };
  if (typeof record.eventId !== 'string' || typeof record.unitId !== 'string'
    || typeof record.source !== 'string'
    || (record.label !== null && typeof record.label !== 'string')
    || !Array.isArray(record.ranges)) return null;
  const ranges: { startLine: number; endLineInclusive: number }[] = [];
  for (const range of record.ranges) {
    if (typeof range !== 'object' || range === null) return null;
    const item = range as { readonly startLine?: unknown; readonly endLineInclusive?: unknown };
    if (!isCount(item.startLine) || !isCount(item.endLineInclusive)) return null;
    ranges.push({ startLine: item.startLine, endLineInclusive: item.endLineInclusive });
  }
  return { eventId: record.eventId, unitId: record.unitId, source: record.source,
    label: record.label as string | null, ranges };
}

interface ForgetsRead {
  readonly rows: DurableForget[];
  readonly malformed: readonly MalformedRow[];
  readonly rejected?: string;
}

function readForgetsOf(doc: MountDoc): ForgetsRead {
  const forgets = doc.forgets;
  if (forgets === undefined) return { rows: [], malformed: [] };
  if (!Array.isArray(forgets)) {
    return { rows: [], malformed: [], rejected: 'the forgets record is not an array' };
  }
  const rows: DurableForget[] = [];
  const malformed: MalformedRow[] = [];
  for (const [position, value] of forgets.entries()) {
    const row = parseForgetRow(value);
    if (row === null) malformed.push({ position, detail: 'a structurally invalid row' });
    else rows.push(row);
  }
  return { rows, malformed };
}

export function readPendingForgets(target: ResolvedRacoonsStorage, journal?: MountJournal,
  sessionId?: string): DurableForget[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'forgets');
  if (read.reason !== undefined) { reject(read.reason); return []; }
  const forgets = readForgetsOf(read.doc);
  if (forgets.rejected !== undefined) { reject(`${forgets.rejected}; reading it as absent`); }
  nameSkippedRows(forgets.malformed, 'forgets', reject);
  return forgets.rows;
}

export function writePendingForgets(target: ResolvedRacoonsStorage,
  forgets: readonly DurableForget[], journal: MountJournal, sessionId: string,
  settledIds: readonly string[] = []): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'forgets', pending: forgets.length };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const settled = new Set(settledIds);
    const mine = new Map(forgets.map(row => [row.eventId, row] as const));
    const merged = readForgetsOf(read.doc).rows
      .filter(row => !settled.has(row.eventId))
      .map(row => mine.get(row.eventId) ?? row);
    const written = new Set(merged.map(row => row.eventId));
    for (const row of forgets) {
      if (settled.has(row.eventId) || written.has(row.eventId)) continue;
      written.add(row.eventId);
      merged.push(row);
    }
    const { forgets: _prior, ...rest } = read.doc;
    return publishDoc(dir, { ...rest, ...(merged.length === 0 ? {} : { forgets: merged }) },
      journal, sessionId, fields);
  });
}

export interface DurableTypedRequest {
  readonly seq: number | null;
  readonly token?: string;
  readonly owner?: string;
}

export function readTypedPruneRequest(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): DurableTypedRequest | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'typedPruneRequest');
  if (read.reason !== undefined) { reject(read.reason); return null; }
  const value = read.doc.typedPruneRequest;
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null) {
    reject('the typedPruneRequest record is not an object; reading it as absent');
    return null;
  }
  const seq = (value as { readonly seq?: unknown }).seq;
  if (seq !== undefined && seq !== null
    && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) {
    reject('the typedPruneRequest seq is not a non-negative safe integer; reading it as absent');
    return null;
  }
  const token = (value as { readonly token?: unknown }).token;
  const owner = (value as { readonly owner?: unknown }).owner;
  return { seq: seq ?? null, ...(typeof token === 'string' ? { token } : {}),
    ...(typeof owner === 'string' ? { owner } : {}) };
}

export function writeTypedPruneRequest(target: ResolvedRacoonsStorage,
  request: DurableTypedRequest | null, journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'typedPruneRequest', recorded: request !== null };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const { typedPruneRequest: _prior, ...rest } = read.doc;
    return publishDoc(dir, { ...rest, ...(request === null ? {} : { typedPruneRequest: request }) },
      journal, sessionId, fields);
  });
}

interface MalformedRow {
  readonly position: number;
  readonly detail: string;
}

interface ReceiptsRead {
  readonly rows: ApplyReceipt[];
  readonly malformed: readonly MalformedRow[];
  readonly rejected?: string;
}

function parseReceiptRow(value: unknown): ApplyReceipt | null {
  if (typeof value !== 'object' || value === null) return null;
  const receipt = value as { readonly intentId?: unknown; readonly sessionId?: unknown;
    readonly baseRevision?: unknown; readonly resultRevision?: unknown;
    readonly applicationSha256?: unknown; readonly appliedAtMs?: unknown };
  if (typeof receipt.intentId !== 'string' || typeof receipt.sessionId !== 'string'
    || typeof receipt.baseRevision !== 'string' || typeof receipt.resultRevision !== 'string'
    || typeof receipt.applicationSha256 !== 'string' || !isCount(receipt.appliedAtMs)) {
    return null;
  }
  return value as ApplyReceipt;
}

function readReceiptsOf(doc: MountDoc): ReceiptsRead {
  const receipts = doc.receipts;
  if (receipts === undefined) return { rows: [], malformed: [] };
  if (!Array.isArray(receipts)) {
    return { rows: [], malformed: [], rejected: 'the receipts record is not an array' };
  }
  const rows: ApplyReceipt[] = [];
  const malformed: MalformedRow[] = [];
  for (const [position, value] of receipts.entries()) {
    const row = parseReceiptRow(value);
    if (row === null) {
      malformed.push({ position, detail: 'a structurally invalid row' });
    } else {
      rows.push(row);
    }
  }
  return { rows, malformed };
}

function rawReceiptsOf(doc: MountDoc): readonly unknown[] {
  return Array.isArray(doc.receipts) ? doc.receipts : [];
}

function nameMalformedReceipts(malformed: readonly MalformedRow[], reject: RejectionSink): void {
  for (const row of malformed) {
    reject(`the receipts record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
}

export function readDurableReceipts(target: ResolvedRacoonsStorage, journal?: MountJournal,
  sessionId?: string): ApplyReceipt[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'receipts');
  if (read.reason !== undefined) { reject(read.reason); return []; }
  const rows = readReceiptsOf(read.doc);
  if (rows.rejected !== undefined) { reject(`${rows.rejected}; reading it as absent`); }
  nameMalformedReceipts(rows.malformed, reject);
  return rows.rows;
}

export function writeDurableReceipt(target: ResolvedRacoonsStorage, receipt: ApplyReceipt,
  journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'receipts', intentId: receipt.intentId };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const prior = readReceiptsOf(read.doc);
    if (prior.rejected !== undefined) {
      return refuseWrite(dir, prior.rejected, journal, sessionId, fields);
    }
    const kept = rawReceiptsOf(read.doc).filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== receipt.intentId;
    });
    return publishDoc(dir, { ...read.doc, receipts: [...kept, receipt] }, journal, sessionId,
      { ...fields, count: kept.length + 1 });
  });
}

export function removeDurableReceipt(target: ResolvedRacoonsStorage, intentId: string,
  journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'receipts', collected: intentId };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const prior = readReceiptsOf(read.doc);
    if (prior.rejected !== undefined) {
      return refuseWrite(dir, prior.rejected, journal, sessionId, fields);
    }
    const raw = rawReceiptsOf(read.doc);
    const remaining = raw.filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== intentId;
    });
    if (remaining.length === raw.length) return true;
    const { receipts: _prior, ...rest } = read.doc;
    return publishDoc(dir, { ...rest, ...(remaining.length === 0 ? {} : { receipts: remaining }) },
      journal, sessionId, { ...fields, count: remaining.length });
  });
}

interface RebuildsRead {
  readonly rows: RebuildLedgerRow[];
  readonly malformed: readonly MalformedRow[];
  readonly rejected?: string;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function countListOf(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.every(entry => isCount(entry))) return null;
  return value as number[];
}

function readBeginOf(value: unknown): RebuildBeginRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const begin = value as { readonly [field: string]: unknown };
  if (!isString(begin.sessionId) || !isCount(begin.boundarySeq) || !isCount(begin.lastSeq)
    || !isString(begin.intentId) || !isCount(begin.openedAtMs)) return null;
  const shadowedSeqs = countListOf(begin.shadowedSeqs);
  if (shadowedSeqs === null || !Array.isArray(begin.removals) || !Array.isArray(begin.rows)) {
    return null;
  }
  const removals: RebuildRemovalRecord[] = [];
  for (const entry of begin.removals) {
    if (typeof entry !== 'object' || entry === null) return null;
    const removal = entry as { readonly [field: string]: unknown };
    if (!isString(removal.unitId) || !isString(removal.kind) || !isCount(removal.nodeSeq)
      || !isString(removal.digest) || !isString(removal.recallId)
      || (removal.callId !== null && !isString(removal.callId))) return null;
    const blockOrdinals = countListOf(removal.blockOrdinals);
    if (blockOrdinals === null) return null;
    const unit = readUnitOf(removal.unit);
    if (removal.unit !== undefined && unit === null) return null;
    removals.push({ unitId: removal.unitId, kind: removal.kind, nodeSeq: removal.nodeSeq,
      digest: removal.digest,
      callId: removal.callId as string | null, blockOrdinals, recallId: removal.recallId,
      ...(unit === null ? {} : { unit }) });
  }
  const rows: RebuildPlannedRowRecord[] = [];
  for (const entry of begin.rows) {
    if (typeof entry !== 'object' || entry === null) return null;
    const row = entry as { readonly [field: string]: unknown };
    if (!isString(row.kind) || !isString(row.type) || !isString(row.digest)
      || (row.originSeq !== null && !isCount(row.originSeq))) return null;
    rows.push({ kind: row.kind, type: row.type,
      originSeq: row.originSeq as number | null, digest: row.digest });
  }
  return { sessionId: begin.sessionId, boundarySeq: begin.boundarySeq, lastSeq: begin.lastSeq,
    ...(isCount(begin.entryLength) ? { entryLength: begin.entryLength } : {}),
    shadowedSeqs, intentId: begin.intentId, removals, rows, openedAtMs: begin.openedAtMs };
}

function readUnitOf(value: unknown): RebuildUnitRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const unit = value as { readonly [field: string]: unknown };
  if (!isString(unit.kind) || !isString(unit.unitId) || !isString(unit.nodeId)
    || !isString(unit.bytesBase64)) return null;
  const callId = unit.callId;
  const toolName = unit.toolName;
  const callOrdinal = optionalCountOf(unit.callOrdinal);
  const turnOrdinal = optionalCountOf(unit.turnOrdinal);
  const stepOrdinal = optionalCountOf(unit.stepOrdinal);
  const blockOrdinals = unit.blockOrdinals === undefined ? [] : countListOf(unit.blockOrdinals);
  const sourceKind = unit.sourceKind;
  const seq = optionalCountOf(unit.seq);
  if ((callId !== undefined && !isString(callId))
    || (toolName !== undefined && toolName !== null && !isString(toolName))
    || (sourceKind !== undefined && !isString(sourceKind))
    || callOrdinal === null || turnOrdinal === null || stepOrdinal === null
    || seq === null || blockOrdinals === null) return null;
  return {
    kind: unit.kind, unitId: unit.unitId, nodeId: unit.nodeId, bytesBase64: unit.bytesBase64,
    ...(callId === undefined ? {} : { callId }),
    ...(callOrdinal === undefined ? {} : { callOrdinal }),
    ...(toolName === undefined ? {} : { toolName: toolName as string | null }),
    ...(unit.blockOrdinals === undefined ? {} : { blockOrdinals }),
    ...(turnOrdinal === undefined ? {} : { turnOrdinal }),
    ...(stepOrdinal === undefined ? {} : { stepOrdinal }),
    ...(sourceKind === undefined ? {} : { sourceKind }),
    ...(seq === undefined ? {} : { seq }),
  };
}

function optionalCountOf(value: unknown): number | undefined | null {
  return value === undefined ? undefined : isCount(value) ? value : null;
}

function readFinishOf(value: unknown): RebuildFinishRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const finish = value as { readonly [field: string]: unknown };
  if (!isCount(finish.finishedAtMs) || !Array.isArray(finish.landed)) return null;
  const landed: RebuildLandedRecord[] = [];
  for (const entry of finish.landed) {
    if (typeof entry !== 'object' || entry === null) return null;
    const row = entry as { readonly [field: string]: unknown };
    if (!isCount(row.index) || !isString(row.kind) || !isString(row.type) || !isCount(row.seq)
      || (row.originSeq !== null && !isCount(row.originSeq))) return null;
    landed.push({ index: row.index, kind: row.kind, type: row.type, seq: row.seq,
      originSeq: row.originSeq as number | null });
  }
  return { landed, finishedAtMs: finish.finishedAtMs };
}

function parseRebuildRow(value: unknown): RebuildLedgerRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as { readonly begin?: unknown; readonly finish?: unknown };
  const begin = readBeginOf(row.begin);
  if (begin === null) return null;
  if (row.finish === undefined) return { begin };
  const finish = readFinishOf(row.finish);
  return finish === null ? null : { begin, finish };
}

function readRebuildsOf(doc: MountDoc): RebuildsRead {
  const rebuilds = doc.rebuilds;
  if (rebuilds === undefined) return { rows: [], malformed: [] };
  if (!Array.isArray(rebuilds)) {
    return { rows: [], malformed: [], rejected: 'the rebuilds record is not an array' };
  }
  const rows: RebuildLedgerRow[] = [];
  const malformed: MalformedRow[] = [];
  for (const [position, value] of rebuilds.entries()) {
    const row = parseRebuildRow(value);
    if (row === null) {
      malformed.push({ position, detail: 'a structurally invalid row' });
    } else {
      rows.push(row);
    }
  }
  return { rows, malformed };
}

function rawRebuildsOf(doc: MountDoc): readonly unknown[] {
  return Array.isArray(doc.rebuilds) ? doc.rebuilds : [];
}

function nameMalformedRebuilds(malformed: readonly MalformedRow[], reject: RejectionSink): void {
  for (const row of malformed) {
    reject(`the rebuilds record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
}

export interface RebuildRowRead {
  readonly begin: RebuildBeginRecord;
  readonly finish: RebuildFinishRecord | null;
  readonly open: boolean;
}

export function readRebuildRows(target: ResolvedRacoonsStorage, _logLength: number,
  journal?: MountJournal, sessionId?: string): readonly RebuildRowRead[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'rebuilds');
  if (read.reason !== undefined) { reject(read.reason); return []; }
  const rows = readRebuildsOf(read.doc);
  if (rows.rejected !== undefined) { reject(`${rows.rejected}; reading it as absent`); }
  nameMalformedRebuilds(rows.malformed, reject);
  return rows.rows.map(row => {
    const finish = row.finish === undefined ? null : row.finish;
    return {
      begin: row.begin, finish,
      open: finish === null,
    };
  });
}

export function writeRebuildBegin(target: ResolvedRacoonsStorage, sessionId: string,
  begin: RebuildBeginRecord, journal: MountJournal): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'rebuilds', phase: 'begin', boundarySeq: begin.boundarySeq };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const prior = readRebuildsOf(read.doc);
    if (prior.rejected !== undefined) {
      return refuseWrite(dir, prior.rejected, journal, sessionId, fields);
    }
    const skipped = prior.malformed[0];
    if (skipped !== undefined) {
      return refuseWrite(dir, `the rebuilds record holds ${skipped.detail} at position `
        + `${String(skipped.position + 1)}; a second open row is not appended beside a row `
        + 'this build cannot read', journal, sessionId, fields);
    }
    if (prior.rows.some(row => row.finish === undefined)) {
      return refuseWrite(dir, 'an open rebuild row stands; finishing it comes first',
        journal, sessionId, fields);
    }
    return publishDoc(dir, { ...read.doc, rebuilds: [...rawRebuildsOf(read.doc), { begin }] },
      journal, sessionId, { ...fields, count: prior.rows.length + 1 });
  });
}

export function writeRebuildFinish(target: ResolvedRacoonsStorage, sessionId: string,
  landed: readonly RebuildLandedRecord[], finishedAtMs: number,
  journal: MountJournal): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'rebuilds', phase: 'finish', count: landed.length };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const prior = readRebuildsOf(read.doc);
    if (prior.rejected !== undefined) {
      return refuseWrite(dir, prior.rejected, journal, sessionId, fields);
    }
    const raw = rawRebuildsOf(read.doc);
    let openIndex = -1;
    for (let index = raw.length - 1; index >= 0; index -= 1) {
      const row = parseRebuildRow(raw[index]);
      if (row !== null && row.finish === undefined) { openIndex = index; break; }
    }
    const openRow = openIndex === -1 ? null : parseRebuildRow(raw[openIndex]);
    if (openRow === null) {
      const skipped = prior.malformed[0];
      if (skipped !== undefined) {
        return refuseWrite(dir, `the rebuilds record holds ${skipped.detail} at position `
          + `${String(skipped.position + 1)}; it may be the open row this finish would complete`,
        journal, sessionId, fields);
      }
      return refuseWrite(dir, 'no open rebuild row to finish', journal, sessionId, fields);
    }
    const rows = raw.map((value, index) => index === openIndex
      ? { begin: openRow.begin, finish: { landed, finishedAtMs } } : value);
    return publishDoc(dir, { ...read.doc, rebuilds: rows }, journal, sessionId,
      { ...fields, boundarySeq: openRow.begin.boundarySeq });
  });
}

function readHandoffUnitOf(value: unknown): RebuildHandoffUnitRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const unit = value as { readonly [field: string]: unknown };
  if (!isString(unit.unitId) || !isString(unit.nodeId) || !isString(unit.bytesBase64)) return null;
  if (unit.kind === 'tool-call-arguments') {
    if (!isString(unit.callId) || !isCount(unit.callOrdinal)
      || (unit.toolName !== null && !isString(unit.toolName))) return null;
    return { kind: 'tool-call-arguments', unitId: unit.unitId, nodeId: unit.nodeId,
      bytesBase64: unit.bytesBase64, callId: unit.callId, callOrdinal: unit.callOrdinal,
      toolName: unit.toolName as string | null };
  }
  if (unit.kind === 'assistant-reasoning') {
    const blockOrdinals = countListOf(unit.blockOrdinals);
    if (blockOrdinals === null || !isCount(unit.turnOrdinal)
      || !isCount(unit.stepOrdinal)) return null;
    return { kind: 'assistant-reasoning', unitId: unit.unitId, nodeId: unit.nodeId,
      bytesBase64: unit.bytesBase64, blockOrdinals,
      turnOrdinal: unit.turnOrdinal, stepOrdinal: unit.stepOrdinal };
  }
  if (unit.kind === 'checkpoint-card') {
    if (!isString(unit.sourceKind) || !isCount(unit.seq)) return null;
    return { kind: 'checkpoint-card', unitId: unit.unitId, nodeId: unit.nodeId,
      bytesBase64: unit.bytesBase64, sourceKind: unit.sourceKind, seq: unit.seq };
  }
  return null;
}

interface HandoffRead {
  readonly fact: RebuildHandoffFact | null;
  readonly rejected?: string;
}

function readHandoffOf(doc: MountDoc): HandoffRead {
  const value = doc.rebuildHandoff;
  if (value === undefined) return { fact: null };
  if (typeof value !== 'object' || value === null) {
    return { fact: null, rejected: 'the rebuildHandoff record is not an object' };
  }
  const record = value as { readonly sessionId?: unknown; readonly verdicts?: unknown;
    readonly removedUnits?: unknown };
  if (!isString(record.sessionId) || !Array.isArray(record.verdicts)
    || !Array.isArray(record.removedUnits)) {
    return { fact: null, rejected: 'the rebuildHandoff record holds a structurally invalid row' };
  }
  const verdicts: RebuildHandoffVerdictRecord[] = [];
  for (const entry of record.verdicts) {
    if (typeof entry !== 'object' || entry === null) {
      return { fact: null, rejected: 'the rebuildHandoff record holds a structurally invalid row' };
    }
    const verdict = entry as { readonly [field: string]: unknown };
    if (!isString(verdict.unitId) || !isString(verdict.kind) || !isString(verdict.action)
      || (verdict.nodeSeq !== null && !isCount(verdict.nodeSeq)) || !isString(verdict.digest)) {
      return { fact: null, rejected: 'the rebuildHandoff record holds a structurally invalid row' };
    }
    if (verdict.sourceKind !== undefined && !isString(verdict.sourceKind)) {
      return { fact: null, rejected: 'the rebuildHandoff record holds a structurally invalid row' };
    }
    verdicts.push({ unitId: verdict.unitId, kind: verdict.kind, action: verdict.action,
      keepWhole: verdict.keepWhole === true,
      ...(verdict.sourceKind === undefined ? {} : { sourceKind: verdict.sourceKind }),
      nodeSeq: verdict.nodeSeq as number | null, digest: verdict.digest });
  }
  const removedUnits: RebuildHandoffUnitRecord[] = [];
  for (const entry of record.removedUnits) {
    const unit = readHandoffUnitOf(entry);
    if (unit === null) {
      return { fact: null, rejected: 'the rebuildHandoff record holds a structurally invalid row' };
    }
    removedUnits.push(unit);
  }
  return { fact: { sessionId: record.sessionId, verdicts, removedUnits } };
}

export function writeRebuildHandoff(target: ResolvedRacoonsStorage,
  fact: RebuildHandoffFact, journal: MountJournal): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'rebuildHandoff', verdicts: fact.verdicts.length,
    units: fact.removedUnits.length };
  return withLedgerLock(target, journal, fact.sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) {
      return refuseWrite(dir, read.reason, journal, fact.sessionId, fields);
    }
    const prior = readHandoffOf(read.doc).fact;
    const merged = prior === null || prior.sessionId !== fact.sessionId
      ? fact : mergeRebuildHandoffs(prior, fact);
    return publishDoc(dir, { ...read.doc, rebuildHandoff: merged },
      journal, fact.sessionId, fields);
  });
}

function mergeRebuildHandoffs(prior: RebuildHandoffFact,
  fact: RebuildHandoffFact): RebuildHandoffFact {
  const verdicts = new Map<string, RebuildHandoffVerdictRecord>();
  for (const row of prior.verdicts) verdicts.set(row.unitId, row);
  for (const row of fact.verdicts) verdicts.set(row.unitId, row);
  const removedUnits = new Map<string, RebuildHandoffUnitRecord>();
  for (const row of prior.removedUnits) removedUnits.set(row.unitId, row);
  for (const row of fact.removedUnits) removedUnits.set(row.unitId, row);
  return { sessionId: fact.sessionId, verdicts: [...verdicts.values()],
    removedUnits: [...removedUnits.values()] };
}

export function readRebuildHandoff(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): RebuildHandoffFact | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  const reject = rejectionOf(journal, sessionId, 'rebuildHandoff');
  if (read.reason !== undefined) { reject(read.reason); return null; }
  const handoff = readHandoffOf(read.doc);
  if (handoff.rejected !== undefined) {
    reject(`${handoff.rejected}; reading it as absent`);
    return null;
  }
  const fact = handoff.fact;
  if (fact === null) return null;
  if (sessionId !== undefined && fact.sessionId !== sessionId) return null;
  return fact;
}

export function clearRebuildHandoff(target: ResolvedRacoonsStorage, sessionId: string,
  unitIds: readonly string[], journal: MountJournal): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { fact: 'rebuildHandoff', cleared: true };
  return withLedgerLock(target, journal, sessionId, fields, () => {
    const read = readDoc(dir);
    if (read.reason !== undefined) return refuseWrite(dir, read.reason, journal, sessionId, fields);
    const handoff = readHandoffOf(read.doc);
    if (handoff.rejected !== undefined) {
      return refuseWrite(dir, handoff.rejected, journal, sessionId, fields);
    }
    if (handoff.fact === null) return true;
    const spent = new Set(unitIds);
    const verdicts = handoff.fact.verdicts.filter(row => !spent.has(row.unitId));
    const removedUnits = handoff.fact.removedUnits.filter(row => !spent.has(row.unitId));
    if (verdicts.length === 0 && removedUnits.length === 0) {
      const { rebuildHandoff: _prior, ...rest } = read.doc;
      return publishDoc(dir, rest, journal, sessionId, fields);
    }
    return publishDoc(dir, { ...read.doc,
      rebuildHandoff: { sessionId: handoff.fact.sessionId, verdicts, removedUnits } },
    journal, sessionId, fields);
  });
}
