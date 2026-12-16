/**
 * The mount's durable identity and owed-removal state (ISSUE-414, ISSUE-417).
 *
 * The prune round store already keeps two facts beside a session's ledger
 * (`prune-round.json`): the round ordinal/latch and the pending-append intent.
 * This module keeps the three facts that must survive an UNLOAD rather than a
 * prune pass, in their own sibling file `mount-state.json` under the same
 * ADR-0013 per-session directory:
 *
 *   - `install` — the mount identity/generation and the tool-result node ids
 *     that were already on the host surface when this session's durable state
 *     was first created. A later mount that reads it knows the state is its own
 *     (a restart); a mount that reads nothing is a fresh install into a session
 *     that may already hold history, and it records that history as the
 *     session's inherited set. The set is fork/clone identity evidence
 *     (ISSUE-422, ISSUE-478); it is never an eligibility gate, so a later pass
 *     tables and removes those results exactly like one the mount observed land.
 *   - `forgets` — manual forgets the tool answered "scheduled" for and no
 *     boundary has applied yet. Written before the answer leaves, so an unload
 *     replays them instead of losing an accepted request (ISSUE-417).
 *   - `receipts` — the host receipts this port minted for applied removals.
 *     The in-process map dies with the process; this file lets a later mount's
 *     `lookupReceipt` resolve a prepared ledger row the previous process landed
 *     instead of reading `unknown` and blocking recovery forever (ISSUE-417).
 *   - `rebuildHandoff` — the batch a pass handed to the `agent/request`
 *     listener. The in-memory map dies with the process, and the unit's
 *     withheld id then suppresses a second ask, so the batch is written here
 *     when it is built and cleared when the listener consumes it (ISSUE-771;
 *     ADR-0086 amendment).
 *
 * Each writer reads the current document, replaces only the fact it owns and
 * republishes the whole file atomically (temp + rename, the ISSUE-347 pattern),
 * so a kill mid-write tears only the temp and every other fact is preserved.
 *
 * ISSUE-578: two mounts of one durable root (two terminals, ADR-0075) now share
 * this file, sometimes across processes. The read-modify-write therefore runs
 * under the session ledger's own cross-process write lock, so neither mount can
 * publish a document built from a read that missed the other's fact.
 *
 * A failed read is not an absent file (ISSUE-499): an absent document reads as
 * "the in-memory state is the whole truth", but a present document that cannot
 * be read or parsed is named, and a writer refuses to republish a merged empty
 * document over it — merging into `{}` would durably erase every sibling fact
 * (ADR-0065 decision 4; the opencode ISSUE-484 refused-document protection). A
 * malformed record inside a readable document is named and skipped one row at a
 * time (ISSUE-906), instead of hiding every valid sibling; the read itself still
 * fails open, and a write republishes the row it could not parse verbatim
 * (ISSUE-568), so a valid sibling receipt is never erased by a row this build
 * cannot read and the unreadable row is never silently dropped.
 *
 * The document is versioned (ISSUE-523 item 4): `MOUNT_STATE_VERSION` is
 * stamped on every write, a document that declares another version is refused
 * by name, and an untagged document reads as version 1 so a pre-upgrade
 * session keeps its facts, so a future format change cannot silently drop a
 * fact and no upgrade drops one either.
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApplyReceipt } from '@cremator/core';
import type { ResolvedRacoonsStorage } from './storage.js';
import { withSessionLedgerLock } from './storage.js';
import type { MountJournal } from './journal-kinds.js';

/** The state file's name, beside `ledger.sqlite`, `blobs/` and `prune-round.json`. */
export const MOUNT_STATE_FILE = 'mount-state.json';

/**
 * The document's format version (ISSUE-523 item 4). A renamed or removed field
 * would otherwise read as absent with no signal, so a future format change
 * silently drops claims, forgets or receipts. Every write stamps this value and
 * a read refuses a document that declares another one by name; an untagged
 * document is v1-shaped and reads as this version.
 */
const MOUNT_STATE_VERSION = 1;

/** A per-process token so two writes never stage the same temp name. */
let tempSeq = 0;

/** The durable install identity of one session (ISSUE-414). */
export interface DurableInstall {
  /** One per mount of this durable state; the first mount writes 1. */
  readonly generation: number;
  /** The wall time the first mount recorded, in ms. */
  readonly installedAtMs: number;
  /**
   * The tool-result node ids present on the host surface at the first mount.
   * They arrived before this session's state existed, so the mount never
   * observed them land. The set is retained as the fork/clone identity
   * evidence (ISSUE-422, ISSUE-478); it gates no eligibility, so a later pass
   * may table and remove these results like any other.
   */
  readonly preInstallNodeIds: readonly string[];
  /**
   * The session id this durable state was first installed for (ISSUE-422).
   * A mount that reads state naming a DIFFERENT session is holding a fork's or
   * clone's copy of the parent's state: the child inherits the parent's settled
   * history, so it must not replay it or apply the parent's owed work. Absent on
   * state written before this field existed (one process older), which reads as
   * the same session — the pre-422 restart behaviour, never a guess.
   */
  readonly sessionId?: string;
}

/** One accepted-but-unapplied manual forget (ISSUE-417). */
export interface DurableForget {
  readonly eventId: string;
  readonly unitId: string;
  readonly source: string;
  readonly label: string | null;
  readonly ranges: readonly { readonly startLine: number; readonly endLineInclusive: number }[];
}

/**
 * One removed unit's edits, as a rebuild's begin row records them (ADR-0085
 * decision 1): which call, which blocks, and the recall id its archive row was
 * banked under. The rows are T6's; the fact sits beside `receipts` because it
 * must survive the same UNLOADs, and the repair (ISSUE-689) reads it from a
 * later mount.
 */
export interface RebuildRemovalRecord {
  readonly unitId: string;
  readonly kind: string;
  /** The seq of the node the unit's bytes were judged on. */
  readonly nodeSeq: number;
  /** The digest the verdict was judged over. */
  readonly digest: string;
  /** The call whose arguments the edit removes; null for a reasoning edit. */
  readonly callId: string | null;
  /** The message content indices a reasoning edit drops, whole. */
  readonly blockOrdinals: readonly number[];
  /** The recall id the unit's archive row was banked under. */
  readonly recallId: string;
  /**
   * The unit's judged facts, as the commit held them (ISSUE-744): the repair
   * rebuilds the block from them in any process. Absent on a row written
   * before that issue.
   */
  readonly unit?: RebuildUnitRecord;
}

/**
 * One removed unit's judged facts as the begin row stores them: the unit's
 * exact bytes in base64, and the slot facts the receipt line and the copies
 * read — the call, its number and its tool name for arguments, the content
 * indices and the turn and step ordinals for reasoning.
 */
export interface RebuildUnitRecord {
  readonly kind: string;
  readonly unitId: string;
  readonly nodeId: string;
  /** The unit's exact bytes, base64. */
  readonly bytesBase64: string;
  /** Arguments only: the call whose block carries the payload. */
  readonly callId?: string;
  /** Arguments only: the call number the ask table showed the agent. */
  readonly callOrdinal?: number;
  /** Arguments only: the tool name the ask table showed; null is the bare-word row. */
  readonly toolName?: string | null;
  /** Reasoning only: the message content indices the unit holds. */
  readonly blockOrdinals?: readonly number[];
  /** Reasoning only: the turn and step the ask table showed. */
  readonly turnOrdinal?: number;
  readonly stepOrdinal?: number;
  /** Checkpoint card only: the card's declared source kind. */
  readonly sourceKind?: string;
  /** Checkpoint card only: the card's origin log seq. */
  readonly seq?: number;
}

/** One planned row of the block, as the begin row records it. */
export interface RebuildPlannedRowRecord {
  readonly kind: string;
  readonly type: string;
  /** The origin seq a copy reads; null for the price row and the replacement. */
  readonly originSeq: number | null;
  /** sha256 over the planned row's data, so the repair matches the row that landed. */
  readonly digest: string;
}

/** One rebuild's begin row (ADR-0085 decision 1): what the next start repairs from. */
export interface RebuildBeginRecord {
  readonly sessionId: string;
  /** The earliest changed visible node: the repair reads the log from here. */
  readonly boundarySeq: number;
  /** The last shadowed seq: the log position the plan was built from. */
  readonly lastSeq: number;
  /**
   * The log's length at entry: the seq the block's first row lands at, and
   * where the repair's scan starts — the committing step's own rows sit
   * between the last shadowed node and the block. Absent on a row written
   * before ISSUE-743: the scan then starts one past the last shadowed seq.
   */
  readonly entryLength?: number;
  readonly shadowedSeqs: readonly number[];
  /** The ledger intent the archive rows were banked under. */
  readonly intentId: string;
  readonly removals: readonly RebuildRemovalRecord[];
  /** The planned rows in append order: the price row, the replacement, then the copies. */
  readonly rows: readonly RebuildPlannedRowRecord[];
  readonly openedAtMs: number;
}

/** One landed row of the block, as the finish row records it (ADR-0085 decision 1 step 5). */
export interface RebuildLandedRecord {
  readonly index: number;
  readonly kind: string;
  readonly type: string;
  readonly seq: number;
  /** The origin seq the row copied; null for the price row and the replacement. */
  readonly originSeq: number | null;
}

/** One rebuild's finish row: what landed, written after the flush (ADR-0085 decision 1 step 5). */
export interface RebuildFinishRecord {
  readonly landed: readonly RebuildLandedRecord[];
  readonly finishedAtMs: number;
}

/** One rebuild's ledger row: the begin row, and the finish row once the flush landed. */
export interface RebuildLedgerRow {
  readonly begin: RebuildBeginRecord;
  readonly finish?: RebuildFinishRecord;
}

/** One pending verdict of a pass's hand-off, as the fact stores it (ISSUE-771). */
export interface RebuildHandoffVerdictRecord {
  readonly unitId: string;
  readonly kind: string;
  readonly action: string;
  /**
   * Whether a non-`forgetall` answer is a keep of the unit's whole span
   * (ISSUE-810); a `forgetall` and every partial answer carry `false`. A fact
   * written before the field existed reads as `false` — the old label.
   */
  readonly keepWhole: boolean;
  /** Checkpoint card only: the card's declared source kind, verified with the digest. */
  readonly sourceKind?: string;
  readonly nodeSeq: number | null;
  readonly digest: string;
}

/**
 * One removed unit's judged facts, as the hand-off fact stores them: the
 * unit's exact bytes in base64 plus the slot facts the block reads, strict per
 * kind so a rehydrated batch is the batch the pass built (ISSUE-771).
 */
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

/**
 * The batch a pass hands to the `agent/request` listener, as a durable fact
 * beside the rebuild rows (ISSUE-771; ADR-0086 amendment). It holds what the
 * listener reads from its in-memory map entry: the session id and the built
 * verdicts with their judged units.
 */
export interface RebuildHandoffFact {
  readonly sessionId: string;
  readonly verdicts: readonly RebuildHandoffVerdictRecord[];
  readonly removedUnits: readonly RebuildHandoffUnitRecord[];
}

interface MountDoc {
  /** The format this document was written under (`MOUNT_STATE_VERSION`). */
  readonly version?: number;
  readonly install?: DurableInstall;
  /**
   * Stored rows are `unknown` because a document another build wrote may hold a
   * row this build cannot parse; `readForgetsOf` validates them one at a time
   * (ISSUE-1391), so one bad row no longer hides the queue beside it.
   */
  readonly forgets?: readonly unknown[];
  /**
   * The stored rows are `unknown` because a document another build wrote may
   * hold a row this build cannot parse; `readReceiptsOf` validates them one at a
   * time (ISSUE-906), and a write republishes every entry so a row it cannot
   * read is never silently erased.
   */
  readonly receipts?: readonly unknown[];
  readonly rebuilds?: readonly unknown[];
  readonly rebuildHandoff?: RebuildHandoffFact;
  /** ISSUE-947: a typed `/cremate` request no pre-step has consumed. */
  readonly typedPruneRequest?: DurableTypedRequest;
}

/** The session directory a resolved durable target names, or null in memory. */
function sessionDirOf(target: ResolvedRacoonsStorage): string | null {
  return target.databasePath === ':memory:' ? null : dirname(target.databasePath);
}

/** A read's result: the usable document, and why a present one was refused. */
interface DocRead {
  readonly doc: MountDoc;
  readonly reason?: string;
}

/** The sink a reader calls when a present document or record is refused (ISSUE-499). */
type RejectionSink = (reason: string) => void;

/**
 * Read one document. An absent file is legitimately fresh; a present file this
 * build cannot read — a transient `readFileSync` failure (Windows AV/EBUSY/
 * EPERM/EMFILE on a just-renamed file), bad JSON, or not an object — is refused
 * with its reason so the caller can name it (ISSUE-499; ADR-0065 decision 4).
 */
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
  // A document written before the version field existed is v1-shaped: its three
  // facts already match `MOUNT_STATE_VERSION`, so an absent tag reads as 1 and
  // the install identity, owed forgets and receipts survive the upgrade. Only a
  // tag that states another version is refused by name.
  const version = (parsed as { readonly version?: unknown }).version;
  if (version !== undefined && version !== MOUNT_STATE_VERSION) {
    return { doc: {}, reason: 'the mount-state file declares format version '
      + `${String(version)}; this build reads only version ${String(MOUNT_STATE_VERSION)}` };
  }
  return { doc: parsed as MountDoc };
}

/**
 * Refuse a write over a document this build cannot read (ISSUE-499; ADR-0065
 * decision 4). Merging into the discarded empty read would replace the other
 * facts with this writer's version, so the refusal is named and the next
 * boundary retries once the document reads again. The in-memory fact still
 * serves this process; only its restart durability waits.
 */
function refuseWrite(dir: string, reason: string, journal: MountJournal, sessionId: string,
  fields: Record<string, unknown>): false {
  journal('mount-state-error', { sessionId, ...fields, refused: true,
    reason: `refusing to overwrite ${join(dir, MOUNT_STATE_FILE)}: ${reason}` });
  return false;
}

/** The named-rejection sink for one fact, or a no-op when the caller supplied none. */
function rejectionOf(journal: MountJournal | undefined, sessionId: string | undefined,
  fact: string): RejectionSink {
  return (reason: string): void => {
    journal?.('mount-state-error', { sessionId, fact, refused: true, reason });
  };
}

/**
 * Name the rows one read skipped, in one line: the count and the positions
 * (ISSUE-1391). One line per read, not one per row, so a document that keeps a
 * row this build cannot read does not flood the journal at every boundary.
 */
function nameSkippedRows(malformed: readonly MalformedRow[], fact: string,
  reject: RejectionSink): void {
  const count = malformed.length;
  if (count === 0) return;
  const positions = malformed.map(row => String(row.position + 1)).join(', ');
  reject(`the ${fact} record holds ${String(count)} structurally invalid`
    + ` row${count === 1 ? '' : 's'} at position${count === 1 ? '' : 's'} ${positions};`
    + ` skipping ${count === 1 ? 'it' : 'them'}`);
}

/** Publish one complete document atomically; false when it could not be written. */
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
    try { fs.rmSync(temp, { force: true }); } catch { /* the temp may never have been created */ }
    journal('mount-state-error', { sessionId, ...fields,
      message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * Run one read-modify-write under the ledger's cross-process write lock
 * (ISSUE-578). Two mounts of one root in different processes write this file;
 * without a lock each could publish a document whose read missed the other's
 * fact, silently dropping a receipt, a pending forget or the ask state.
 * `BEGIN IMMEDIATE` on this session's own `ledger.sqlite` is the mutex every
 * mount of the session already shares, and SQLite serializes it across
 * processes; the shared helper in `storage.ts` holds the discipline and the
 * ledger's own busy-timeout bound. A lock that cannot be taken fails the write
 * by name, which the caller journals.
 */
function withLedgerLock(target: ResolvedRacoonsStorage, journal: MountJournal,
  sessionId: string, fields: Record<string, unknown>, write: () => boolean): boolean {
  const lock = withSessionLedgerLock(target, write);
  if (lock.ran) return lock.value;
  return lockFailure(journal, sessionId, fields, target.databasePath, lock.error);
}

/** The named failure of a state write that could not take the ledger lock. */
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

/**
 * The install identity this session's durable state carries, or null (fresh).
 * A present record this build cannot parse is named before it reads as fresh
 * (ISSUE-499), so "no identity" is never silently the same as "unreadable".
 */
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

/** Record the mount identity/generation, preserving every other fact. */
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

/** One stored forget row, or null when this build cannot read it. */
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

/** The forgets fact as read, and the rows this build cannot act on. */
interface ForgetsRead {
  readonly rows: DurableForget[];
  /** Rows skipped one at a time, by position (ISSUE-1391). */
  readonly malformed: readonly MalformedRow[];
  /** Why the queue as a whole is unusable; only a non-array value is. */
  readonly rejected?: string;
}

/**
 * The forgets rows one document carries. A malformed row is skipped and named
 * by position (ISSUE-1391): the valid siblings still answer, so one unreadable
 * neighbour neither empties the owed queue nor makes the next write publish
 * that emptiness.
 */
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

/**
 * The accepted-but-unapplied forgets this session's state carries. A malformed
 * row is named with its count and skipped (ISSUE-1391), so dropping it never
 * reads as "nothing owed": the rest of the queue still answers.
 */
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

/**
 * Publish the owed-forget queue by merging it with the rows the file holds
 * under the lock (ISSUE-1125): a row another mount wrote after this mount's
 * open is kept, a row this call names replaces its stored copy, and
 * `settledIds` names the rows this call drained so only its own leave. An
 * empty merge removes the fact.
 */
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

/** One typed `/cremate` request the mount has not consumed (ISSUE-947). */
export interface DurableTypedRequest {
  /** The observed message's own seq; informational, never an identity check. */
  readonly seq: number | null;
  /**
   * The token this write minted for the request; the durable identity the fork
   * clear compares (ISSUE-1037). A request a later write replaced carries a
   * different token, so a retry clears only the copy it captured. Absent on a
   * record written before this field existed; two absent tokens read as one
   * record, the pre-1037 behaviour.
   */
  readonly token?: string;
  /**
   * The session that wrote this request (ISSUE-1074). The fork clear acts only
   * on a record naming the parent: a record naming the child is the child's own
   * pre-mount command and is kept. Absent on a record written before this field
   * existed; the clear then reads it as the parent's copy (the pre-1074 rule).
   */
  readonly owner?: string;
}

/**
 * The typed `/cremate` request this session's state carries, or null when none
 * was recorded. A message typed in a session then unloaded (a plugin reload, a
 * host restart, a crash) is never published again by the host after a resume,
 * so this file is the only copy the next process can replay. A malformed
 * record is named and reads as absent (ISSUE-499).
 */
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
  // A token this build cannot read as a string is the same as one written
  // before the field existed: the clear falls back to the pre-1037 comparison.
  const token = (value as { readonly token?: unknown }).token;
  const owner = (value as { readonly owner?: unknown }).owner;
  return { seq: seq ?? null, ...(typeof token === 'string' ? { token } : {}),
    ...(typeof owner === 'string' ? { owner } : {}) };
}

/**
 * Record (or clear, with null) the owed typed request. Written when the message
 * is observed, before any pass can run, so the next process replays it instead
 * of losing it. Published atomically under the ledger's cross-process lock; a
 * failed write journals and keeps the in-memory request serving this process.
 */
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

/** One stored row this build cannot read: where it sits and why. */
interface MalformedRow {
  /** The row's zero-based position in the stored array. */
  readonly position: number;
  readonly detail: string;
}

/** The receipts fact as read, and why a readable document's copy was unusable. */
interface ReceiptsRead {
  readonly rows: ApplyReceipt[];
  /** Rows skipped one at a time; every write keeps their raw entries (ISSUE-906). */
  readonly malformed: readonly MalformedRow[];
  /** Why the receipts record as a whole is unusable; only a non-array value is. */
  readonly rejected?: string;
}

/** One stored receipts row, or null when this build cannot read it. */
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

/**
 * The receipts rows one document carries. A malformed row is skipped, named by
 * its position and kept raw for the next write (ISSUE-906): the valid siblings
 * still answer `lookupReceipt`, so a prepared intent is not read as `unknown`
 * because one neighbour is unreadable.
 */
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

/** The raw receipts array a write republishes, so unreadable entries survive it. */
function rawReceiptsOf(doc: MountDoc): readonly unknown[] {
  return Array.isArray(doc.receipts) ? doc.receipts : [];
}

/** Name every receipts row the read skipped (ISSUE-906). */
function nameMalformedReceipts(malformed: readonly MalformedRow[], reject: RejectionSink): void {
  for (const row of malformed) {
    reject(`the receipts record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
}

/**
 * The host receipts a previous process minted for this session. A malformed
 * record is named and skipped instead of reading as absent (ISSUE-499,
 * ISSUE-906): losing one would block its recovery as `unknown`, and letting one
 * hide its siblings would block every prepared intent the file still answers.
 */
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

/**
 * Record one applied receipt, replacing any earlier row for the same intent.
 * The port calls this at the host write, before the engine's own `applied`
 * ledger row, so a death in between leaves a durable receipt the remount's
 * `lookupReceipt` can answer from (ISSUE-417). A row this build cannot read is
 * republished verbatim, never dropped (ISSUE-568, ISSUE-906): only a receipts
 * record that is not an array refuses the write.
 */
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

/**
 * Drop one durable receipt once the ledger's own `applied` row supersedes it
 * (ISSUE-436). The receipt exists only for the crash window between the host
 * write and that row (ISSUE-417); the ledger is the record of record (ADR-0015),
 * so the copy has no further reader. Garbage collection of superseded state,
 * not a cap. A row this build cannot read is kept verbatim (ISSUE-906), and a
 * failed write is journaled inside `publishDoc`, like every other mount-state
 * write.
 */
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

/** The rebuilds fact as read, and why a readable document's copy was unusable. */
interface RebuildsRead {
  readonly rows: RebuildLedgerRow[];
  /** Rows skipped one at a time; every write keeps their raw entries (ISSUE-906). */
  readonly malformed: readonly MalformedRow[];
  /** Why the rebuilds record as a whole is unusable; only a non-array value is. */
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

/** One stored unit's facts, or null when the field is absent or malformed. */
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

/** An absent count reads undefined, a present one as itself, a malformed one as null. */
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

/** One stored rebuild row, or null when this build cannot read it. */
function parseRebuildRow(value: unknown): RebuildLedgerRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as { readonly begin?: unknown; readonly finish?: unknown };
  const begin = readBeginOf(row.begin);
  if (begin === null) return null;
  if (row.finish === undefined) return { begin };
  const finish = readFinishOf(row.finish);
  return finish === null ? null : { begin, finish };
}

/**
 * The rebuild rows one document carries. A malformed row is skipped, named by
 * its position and kept raw for the next write (ISSUE-906): one row this build
 * cannot read must not hide the cut blocks the valid rows still name.
 */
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

/** The raw rebuilds array a write republishes, so unreadable entries survive it. */
function rawRebuildsOf(doc: MountDoc): readonly unknown[] {
  return Array.isArray(doc.rebuilds) ? doc.rebuilds : [];
}

/** Name every rebuild row the read skipped (ISSUE-906). */
function nameMalformedRebuilds(malformed: readonly MalformedRow[], reject: RejectionSink): void {
  for (const row of malformed) {
    reject(`the rebuilds record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
}

/** One rebuild row as read back, with its open state against the log's length. */
export interface RebuildRowRead {
  readonly begin: RebuildBeginRecord;
  readonly finish: RebuildFinishRecord | null;
  readonly open: boolean;
}

/**
 * The session's rebuild rows, each with its open state (ADR-0085 decision 9).
 * A row is open while no finish row stands. A finish row closes the row
 * whatever the log's length: a lost log cannot be rebuilt from, and a row
 * that read open forever would stand the pass down on every step. A malformed
 * record is named and skipped instead of reading as absent (ISSUE-499,
 * ISSUE-906): losing one would leave a cut block with no repair, and letting it
 * hide its siblings would hide every repair the valid rows name.
 */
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

/**
 * Record one rebuild's begin row, appended after any finished rows. The write
 * refuses while an open row stands — the pass skips on an open row (ADR-0085
 * decision 9), so a second begin means the first was never finished and the
 * file never holds two rows to repair. A row this build cannot read refuses
 * this write alone (ISSUE-906): it may be the open row, and appending beside it
 * could leave two rows to repair.
 */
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

/**
 * Complete the open rebuild row with what landed. Called after the flush, so a
 * row whose finish sits here names seqs the log held when it was written
 * (ADR-0085 decision 1 step 5); a later read with a shorter log still reads the
 * row as finished, because a lost log cannot be rebuilt from. A row this build
 * cannot read is republished verbatim (ISSUE-906); it refuses this write only
 * when it could be the open row the finish would complete.
 */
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

/** One stored hand-off unit's judged facts, or null when a field is absent or malformed. */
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

/** The hand-off fact as read, and why a readable document's copy was unusable. */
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

/**
 * Record the batch a pass built, beside the rebuild rows (ISSUE-771; ADR-0086
 * amendment). A process exit before the next request would otherwise lose the
 * verdicts, and the unit's withheld id would suppress every later ask. The
 * pass merges its whole batch in memory before it writes, but a second mount
 * of the same session holds its own map: the write therefore merges with the
 * fact the file holds at the write, by unit id (ISSUE-1151), so a peer's
 * pending verdicts and their removed units survive this mount's publish. The
 * caller's row wins on a duplicate unit id; a row another mount added and this
 * call does not name is kept. A fact naming another session — a fork's copied
 * parent state — does not merge: it is not this session's, exactly as the
 * reader treats it.
 */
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

/** The union of two same-session batches by unit id; the later write's row stands. */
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

/**
 * The hand-off a pass wrote before the process ended, or null. A fact that
 * names another session is not this session's (a fork carries the parent's own
 * copy), so it reads as absent — the fail-open state ADR-0086 names. A
 * malformed fact is named instead of reading as absent (ISSUE-499).
 */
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

/**
 * Drop the hand-off rows once the listener consumed the batch (ISSUE-771).
 * The fact and the memory map entry live and die together: a batch the
 * listener keeps keeps its fact, so a later process can still land it. A
 * second mount may hold a batch of its own in the same fact (ISSUE-1151), so
 * the clear removes only the unit ids this mount spent and keeps the peer's
 * rows; the key goes when nothing remains. An absent fact is a no-op; a
 * malformed one is refused by name like every sibling write.
 */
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
