import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApplyReceipt, BaselineReason, NodeId, PruneWindowTriggerState, RecallId, Sha256,
  ToolCallId, UnitId, WireAnswer,
} from '@cremator/core';
import type { StorageTarget } from './storage.js';
import type { PendingWindowUnit, WindowUnitAddress } from './window-state.js';

export const MOUNT_STATE_FILE = 'mount-state.json';

export const MOUNT_STATE_VERSION = 1;

let tempSeq = 0;

export interface DurableAskVerdict {
  readonly unitId: string;
  readonly nodeId: string;
  readonly answer: WireAnswer;
}

export interface DurableInstall {
  readonly generation: number;
  readonly installedAtMs: number;
  readonly preInstallNodeIds: readonly string[];
  readonly sessionId: string;
}

export interface DurableAskState {
  readonly revisions: readonly string[];
  readonly askedUnitIds: readonly string[];
  readonly retriedUnitIds: readonly string[];
  readonly refusedRetriedUnitIds: readonly string[];
  readonly verdicts: readonly DurableAskVerdict[];
  readonly deferredApply: boolean;
  readonly deferredFailures: number;
  readonly askFires: number;
  readonly keptUnits: readonly DurableKeptUnit[];
  readonly windowLanded: readonly PendingWindowUnit[];
  readonly windowPending: readonly PendingWindowUnit[];
}

export interface DurableKeptUnit {
  readonly unitId: string;
  readonly nodeId: string;
  readonly kind: 'tool-result' | 'tool-call-arguments';
}

const KEPT_UNIT_KINDS: ReadonlySet<string> = new Set(['tool-result', 'tool-call-arguments']);

interface MountDoc {
  readonly version?: number;
  readonly install?: DurableInstall;
  readonly receipts?: readonly ApplyReceipt[];
  readonly ask?: DurableAskState;
  readonly tiers?: DurableTierState;
  readonly cremated?: DurableCremated;
}

export interface DurableTierAnchor {
  readonly id: string;
  readonly sha256: string;
}

export interface DurableTierSpanRecord {
  readonly text: string;
  readonly startAnchor: DurableTierAnchor;
  readonly endAnchor: DurableTierAnchor;
  readonly shadowedCount: number;
  readonly shadowedByteCount?: number;
  readonly replacementByteCount?: number;
  readonly supersededReplacementBytes?: number;
  readonly byteUnit?: 'utf8-content-text';
  readonly action?: 'fold' | 'summary';
  readonly removalCount?: number;
  readonly recallIds?: readonly string[];
}

export interface DurableTierSummaryRecord extends DurableTierSpanRecord {
  readonly part: number;
}

export const TIER_STATE_VERSION = 1;

export interface DurableTierState {
  readonly version: 1;
  readonly headAnchor: DurableTierAnchor | null;
  readonly summaries: readonly DurableTierSummaryRecord[];
  readonly fold: DurableTierSpanRecord | null;
  readonly trigger: PruneWindowTriggerState;
  readonly wirePerLocal: number | null;
  readonly liveRevision: string | null;
  readonly baselineScale?: 'host' | 'local' | null;
  readonly windowTokens?: number;
  readonly windowModel?: string;
  readonly t2ArmUnserved?: boolean;
  readonly manualT2?: boolean;
}

export interface DurableCremated {
  readonly sessionId: string;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number;
  readonly removals: number;
  readonly atMs: number;
}

interface DocRead {
  readonly doc: MountDoc;
  readonly rejected?: string;
}

export type MountStateRejection = (message: string) => void;

export interface DurableWriteResult {
  readonly ok: boolean;
  readonly message?: string;
}

function sessionDirOf(target: StorageTarget): string | null {
  return target.kind === 'memory' ? null : dirname(target.databasePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isLegacyMountDoc(value: Record<string, unknown>): boolean {
  return Array.isArray(value.receipts) || isRecord(value.ask) || isRecord(value.install);
}

function readDoc(dir: string): DocRead {
  let raw: string;
  try {
    raw = fs.readFileSync(join(dir, MOUNT_STATE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: {} };
    return { doc: {}, rejected: 'the mount-state file could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { doc: {}, rejected: 'the mount-state file is not valid JSON' };
  }
  if (!isRecord(parsed)) {
    return { doc: {}, rejected: 'the mount-state file is not a JSON object' };
  }
  if (parsed.version === undefined && isLegacyMountDoc(parsed)) {
    return { doc: { ...parsed, version: MOUNT_STATE_VERSION } as unknown as MountDoc };
  }
  if (parsed.version !== MOUNT_STATE_VERSION) {
    const seen = typeof parsed.version === 'number' ? String(parsed.version) : 'absent';
    return { doc: {}, rejected: `unknown mount-state format version ${seen}; `
      + `this build reads version ${String(MOUNT_STATE_VERSION)}` };
  }
  return { doc: parsed as unknown as MountDoc };
}

function refuseWrite(dir: string, reason: string): DurableWriteResult {
  return { ok: false, message: `refusing to overwrite ${join(dir, MOUNT_STATE_FILE)}: ${reason}` };
}

function publishDoc(dir: string, doc: MountDoc): DurableWriteResult {
  const final = join(dir, MOUNT_STATE_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp,
      `${JSON.stringify({ ...doc, version: MOUNT_STATE_VERSION })}\n`, 'utf8');
    fs.renameSync(temp, final);
    return { ok: true };
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {  }
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

const STATE_LOCK_TIMEOUT_MS = 5000;

function withLedgerLock(
  target: StorageTarget, write: () => DurableWriteResult,
): DurableWriteResult {
  if (target.kind !== 'durable') return write();
  const databasePath = target.databasePath;
  if (!fs.existsSync(databasePath)) return write();
  let db: DatabaseSync;
  try { db = new DatabaseSync(databasePath); }
  catch (error) { return lockFailure(target, error); }
  try {
    db.exec(`PRAGMA busy_timeout = ${String(STATE_LOCK_TIMEOUT_MS)}`);
    db.exec('BEGIN IMMEDIATE');
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {  }
    return lockFailure(target, error);
  } finally {
    try { db.close(); } catch {  }
  }
}

function lockFailure(target: StorageTarget, error: unknown): DurableWriteResult {
  const reason = error instanceof Error ? error.message : String(error);
  const dir = sessionDirOf(target);
  const path = dir === null ? MOUNT_STATE_FILE : join(dir, MOUNT_STATE_FILE);
  return { ok: false, message: `refusing to write ${path} without the ledger's `
    + `cross-process lock: ${reason}` };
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
  if (!isRecord(value)) return null;
  if (typeof value.intentId !== 'string' || typeof value.sessionId !== 'string'
    || typeof value.baseRevision !== 'string' || typeof value.resultRevision !== 'string'
    || typeof value.applicationSha256 !== 'string' || !isCount(value.appliedAtMs)) {
    return null;
  }
  return value as unknown as ApplyReceipt;
}

function rawReceiptsOf(doc: MountDoc): readonly ApplyReceipt[] {
  return Array.isArray(doc.receipts) ? doc.receipts : [];
}

function nameMalformedReceipts(
  malformed: readonly MalformedRow[], onSkippedRow?: MountStateRejection,
): void {
  for (const row of malformed) {
    onSkippedRow?.(`the receipts record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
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
    if (row === null) malformed.push({ position, detail: 'a structurally invalid row' });
    else rows.push(row);
  }
  return { rows, malformed };
}

export function readDurableReceipts(
  target: StorageTarget, onReject?: MountStateRejection,
  onSkippedRow?: MountStateRejection,
): ApplyReceipt[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return [];
  }
  const receipts = readReceiptsOf(read.doc);
  if (receipts.rejected !== undefined) {
    onReject?.(`${receipts.rejected}; reading it as absent`);
    return [];
  }
  nameMalformedReceipts(receipts.malformed, onSkippedRow);
  return receipts.rows;
}

export function writeDurableReceipt(
  target: StorageTarget, receipt: ApplyReceipt,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const prior = readReceiptsOf(read.doc);
    if (prior.rejected !== undefined) return refuseWrite(dir, prior.rejected);
    const kept = rawReceiptsOf(read.doc).filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== receipt.intentId;
    });
    return publishDoc(dir, { ...read.doc, receipts: [...kept, receipt] });
  });
}

export function removeDurableReceipt(
  target: StorageTarget, intentId: string,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const read1 = readReceiptsOf(read.doc);
    if (read1.rejected !== undefined) return refuseWrite(dir, read1.rejected);
    const prior = rawReceiptsOf(read.doc);
    const remaining = prior.filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== intentId;
    });
    if (remaining.length === prior.length) return { ok: true };
    const { receipts: _prior, ...rest } = read.doc;
    return publishDoc(dir, { ...rest, ...(remaining.length === 0 ? {} : { receipts: remaining }) });
  });
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function wireAnswerIssueOf(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.verdict)) {
    return 'the answer has no verdict object';
  }
  const verdict = value.verdict;
  if (typeof verdict.unitId !== 'string' || !isCount(verdict.answeredInRound)) {
    return 'the verdict has no unit id or answered round';
  }
  const action = verdict.action;
  if (action !== 'keepall' && action !== 'keeplines' && action !== 'forgetall'
    && action !== 'forgetlines') {
    return `the verdict names an action this build does not read: ${String(action)}`;
  }
  if (action === 'keeplines' || action === 'forgetlines') {
    const ranges = verdict.ranges;
    if (!Array.isArray(ranges) || ranges.length === 0) {
      return `the ${action} verdict carries no ranges`;
    }
    for (const span of ranges) {
      if (!isRecord(span) || !isCount(span['from']) || !isCount(span['to'])
        || span['from'] < 1 || span['to'] < span['from']) {
        return `the ${action} verdict carries a malformed range`;
      }
    }
  }
  if (action === 'forgetall' && verdict.summary !== undefined
    && verdict.summary !== null && typeof verdict.summary !== 'string') {
    return 'the forgetall verdict carries a non-string summary';
  }
  if (value.keeplinesSummary !== undefined && typeof value.keeplinesSummary !== 'string') {
    return 'the answer carries a non-string keeplinesSummary';
  }
  if (value.forgetlinesSummary !== undefined && typeof value.forgetlinesSummary !== 'string') {
    return 'the answer carries a non-string forgetlinesSummary';
  }
  return null;
}

function readKeptUnitsOf(
  value: unknown, onReject?: MountStateRejection,
): DurableKeptUnit[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    onReject?.('the keptUnits record is not a list; reading it as absent');
    return [];
  }
  const rows: DurableKeptUnit[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      onReject?.('the keptUnits record holds a structurally invalid row; reading it as absent');
      return [];
    }
    const unitId = entry['unitId'];
    const nodeId = entry['nodeId'];
    const kind = entry['kind'];
    if (typeof unitId !== 'string' || unitId.length === 0
      || typeof nodeId !== 'string' || nodeId.length === 0
      || typeof kind !== 'string' || !KEPT_UNIT_KINDS.has(kind)) {
      onReject?.('the keptUnits record holds a structurally invalid row; reading it as absent');
      return [];
    }
    rows.push({ unitId, nodeId, kind: kind as DurableKeptUnit['kind'] });
  }
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

function readWindowUnitsOf(
  value: unknown, field: 'windowLanded' | 'windowPending',
  onReject?: MountStateRejection,
): PendingWindowUnit[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    onReject?.(`the ${field} record is not a list; reading it as absent`);
    return [];
  }
  const rows: PendingWindowUnit[] = [];
  for (const entry of value) {
    const row = windowLandedUnitOf(entry);
    if (row === null) {
      onReject?.(`the ${field} record holds a structurally invalid row; reading it as absent`);
      return [];
    }
    rows.push(row);
  }
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

function windowLandedUnitOf(value: unknown): PendingWindowUnit | null {
  if (!isRecord(value)) return null;
  const unitId = value['unitId'];
  const nodeId = value['nodeId'];
  const kind = value['kind'];
  const recallId = value['recallId'];
  const sha256 = value['sha256'];
  const byteLength = value['byteLength'];
  const label = value['label'];
  if (typeof unitId !== 'string' || unitId.length === 0
    || typeof nodeId !== 'string' || nodeId.length === 0
    || (kind !== 'tool-call-arguments' && kind !== 'assistant-reasoning')
    || typeof recallId !== 'string' || recallId.length === 0
    || typeof sha256 !== 'string' || sha256.length === 0
    || !isCount(byteLength)
    || (label !== undefined && label !== null && typeof label !== 'string')) {
    return null;
  }
  const address = value['address'];
  if (!isRecord(address) || address['kind'] !== kind) return null;
  const parentMessageNodeId = address['parentMessageNodeId'];
  if (typeof parentMessageNodeId !== 'string' || parentMessageNodeId.length === 0) {
    return null;
  }
  let parsed: WindowUnitAddress;
  if (kind === 'tool-call-arguments') {
    const callId = address['callId'];
    if (typeof callId !== 'string' || callId.length === 0) return null;
    parsed = { kind, callId: callId as ToolCallId,
      parentMessageNodeId: parentMessageNodeId as NodeId };
  } else {
    const blockOrdinals = address['blockOrdinals'];
    if (!Array.isArray(blockOrdinals) || !blockOrdinals.every(ordinal => isCount(ordinal))) {
      return null;
    }
    parsed = { kind, blockOrdinals, parentMessageNodeId: parentMessageNodeId as NodeId };
  }
  return {
    unitId: unitId as UnitId, nodeId: nodeId as NodeId, kind, address: parsed,
    recallId: recallId as RecallId, sha256: sha256 as Sha256, byteLength,
    ...(label === undefined ? {} : { label: label as string | null }),
  };
}

function readAskOf(doc: MountDoc, onReject?: MountStateRejection): DurableAskState | null {
  const ask = doc.ask;
  if (!isRecord(ask)) return null;
  if (!isStringArray(ask.revisions) || !isStringArray(ask.askedUnitIds)
    || !isStringArray(ask.retriedUnitIds) || !isStringArray(ask.refusedRetriedUnitIds)
    || !Array.isArray(ask.verdicts)
    || typeof ask.deferredApply !== 'boolean' || !isCount(ask.deferredFailures)) return null;
  const verdicts: DurableAskVerdict[] = [];
  for (const value of ask.verdicts) {
    if (!isRecord(value) || typeof value.unitId !== 'string'
      || typeof value.nodeId !== 'string') return null;
    const issue = wireAnswerIssueOf(value.answer);
    if (issue !== null) {
      onReject?.(`the ask record holds a verdict this build cannot apply `
        + `(unit ${value.unitId}): ${issue}; reading the ask record as absent`);
      return null;
    }
    verdicts.push({
      unitId: value.unitId, nodeId: value.nodeId, answer: value.answer as WireAnswer,
    });
  }
  return {
    revisions: ask.revisions, askedUnitIds: ask.askedUnitIds,
    retriedUnitIds: ask.retriedUnitIds, refusedRetriedUnitIds: ask.refusedRetriedUnitIds,
    verdicts, deferredApply: ask.deferredApply, deferredFailures: ask.deferredFailures,
    askFires: isCount(ask.askFires) ? ask.askFires : 0,
    keptUnits: readKeptUnitsOf(ask.keptUnits, onReject),
    windowLanded: readWindowUnitsOf(ask.windowLanded, 'windowLanded', onReject),
    windowPending: readWindowUnitsOf(ask.windowPending, 'windowPending', onReject),
  };
}

function tierAnchorOf(value: unknown): DurableTierAnchor | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const sha256 = value['sha256'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof sha256 !== 'string' || sha256.length === 0) return null;
  return { id, sha256 };
}

const BASELINE_REASON_ACCEPTED: Readonly<Record<NonNullable<BaselineReason>, true>> = {
  pass: true,
  'post-t1': true,
  'post-t2': true,
  cold: true,
};

function isBaselineReason(value: unknown): value is NonNullable<BaselineReason> {
  return typeof value === 'string' && Object.hasOwn(BASELINE_REASON_ACCEPTED, value);
}

function triggerStateOf(value: unknown): PruneWindowTriggerState | null {
  if (!isRecord(value)) return null;
  const lastFireUsage = value['lastFireUsage'];
  if (lastFireUsage !== null && !isCount(lastFireUsage)) return null;
  const belowSinceFire = value['belowSinceFire'];
  const baselinePending = value['baselinePending'];
  if (typeof belowSinceFire !== 'boolean' || typeof baselinePending !== 'boolean') return null;
  const baselineReason = value['baselineReason'];
  if (baselineReason !== undefined && baselineReason !== null
    && !isBaselineReason(baselineReason)) {
    return null;
  }
  const t1Count = value['t1Count'];
  if (t1Count !== undefined && !isCount(t1Count)) return null;
  const t2Count = value['t2Count'];
  if (t2Count !== undefined && !isCount(t2Count)) return null;
  const t1Failed45 = value['t1Failed45'];
  if (t1Failed45 !== undefined && typeof t1Failed45 !== 'boolean') return null;
  const t2Queued = value['t2Queued'];
  if (t2Queued !== undefined && typeof t2Queued !== 'boolean') return null;
  const rebuildBaseline = value['rebuildBaseline'];
  if (rebuildBaseline !== undefined && typeof rebuildBaseline !== 'boolean') return null;
  const pointBaselineConsumed = value['pointBaselineConsumed'];
  if (pointBaselineConsumed !== undefined
    && typeof pointBaselineConsumed !== 'boolean') return null;
  const pointFireConsumed = value['pointFireConsumed'];
  if (pointFireConsumed !== undefined && typeof pointFireConsumed !== 'boolean') return null;
  const lineArmBaseline = value['lineArmBaseline'];
  if (lineArmBaseline !== undefined && typeof lineArmBaseline !== 'boolean') return null;
  const baselineFromEstimate = value['baselineFromEstimate'];
  if (baselineFromEstimate !== undefined
    && typeof baselineFromEstimate !== 'boolean') return null;
  const baselineOverPassLine = value['baselineOverPassLine'];
  if (baselineOverPassLine !== undefined
    && typeof baselineOverPassLine !== 'boolean') return null;
  const baselineFromCompaction = value['baselineFromCompaction'];
  if (baselineFromCompaction !== undefined
    && typeof baselineFromCompaction !== 'boolean') return null;
  const t3Pending = value['t3Pending'];
  if (t3Pending !== undefined && typeof t3Pending !== 'boolean') return null;
  return {
    lastFireUsage,
    belowSinceFire,
    baselinePending,
    baselineReason: baselineReason ?? null,
    t1Count: t1Count ?? 0,
    t2Count: t2Count ?? 0,
    t1Failed45: t1Failed45 ?? false,
    t2Queued: t2Queued ?? (t1Failed45 ?? false),
    ...(rebuildBaseline === true ? { rebuildBaseline: true } : {}),
    ...(pointBaselineConsumed === true ? { pointBaselineConsumed: true } : {}),
    ...(pointFireConsumed === true ? { pointFireConsumed: true } : {}),
    ...(lineArmBaseline === true ? { lineArmBaseline: true } : {}),
    ...(baselineFromEstimate === true ? { baselineFromEstimate: true } : {}),
    ...(baselineOverPassLine === true ? { baselineOverPassLine: true } : {}),
    ...(baselineFromCompaction === true ? { baselineFromCompaction: true } : {}),
    ...(t3Pending === true ? { t3Pending: true } : {}),
  };
}

function tierRecallIdsOf(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0) return null;
    ids.push(id);
  }
  return ids;
}

function tierSpanOf(value: unknown): DurableTierSpanRecord | null {
  if (!isRecord(value)) return null;
  const text = value['text'];
  const shadowedCount = value['shadowedCount'];
  if (typeof text !== 'string' || text.length === 0) return null;
  if (!isCount(shadowedCount) || shadowedCount < 1) return null;
  const shadowedByteCount = value['shadowedByteCount'];
  if (shadowedByteCount !== undefined && !isCount(shadowedByteCount)) return null;
  const replacementByteCount = value['replacementByteCount'];
  if (replacementByteCount !== undefined && !isCount(replacementByteCount)) return null;
  const supersededReplacementBytes = value['supersededReplacementBytes'];
  if (supersededReplacementBytes !== undefined
    && !isCount(supersededReplacementBytes)) return null;
  const byteUnit = value['byteUnit'];
  if (byteUnit !== undefined && byteUnit !== 'utf8-content-text') return null;
  const action = value['action'];
  if (action !== undefined && action !== 'fold' && action !== 'summary') return null;
  const removalCount = value['removalCount'];
  if (removalCount !== undefined && !isCount(removalCount)) return null;
  const startAnchor = tierAnchorOf(value['startAnchor']);
  const endAnchor = tierAnchorOf(value['endAnchor']);
  if (startAnchor === null || endAnchor === null) return null;
  const recallIds = tierRecallIdsOf(value['recallIds']);
  if (recallIds === null) return null;
  return {
    text, startAnchor, endAnchor, shadowedCount,
    ...(shadowedByteCount === undefined ? {} : { shadowedByteCount }),
    ...(replacementByteCount === undefined ? {} : { replacementByteCount }),
    ...(supersededReplacementBytes === undefined ? {} : { supersededReplacementBytes }),
    ...(byteUnit === undefined ? {} : { byteUnit }),
    ...(action === undefined ? {} : { action }),
    ...(removalCount === undefined ? {} : { removalCount }),
    ...(recallIds === undefined ? {} : { recallIds }),
  };
}

function tierStateOf(value: unknown): DurableTierState | null {
  if (!isRecord(value) || value['version'] !== TIER_STATE_VERSION) return null;
  const rawHead = value['headAnchor'];
  let headAnchor: DurableTierAnchor | null = null;
  if (rawHead !== null) {
    const head = tierAnchorOf(rawHead);
    if (head === null) return null;
    headAnchor = head;
  }
  const rawSummaries = value['summaries'];
  if (!Array.isArray(rawSummaries)) return null;
  const summaries: DurableTierSummaryRecord[] = [];
  for (let index = 0; index < rawSummaries.length; index += 1) {
    const row: unknown = rawSummaries[index];
    if (!isRecord(row)) return null;
    const span = tierSpanOf(row);
    const part = row['part'];
    if (span === null || !isCount(part) || part !== index + 1) return null;
    summaries.push({ ...span, part });
  }
  const rawFold = value['fold'];
  let fold: DurableTierSpanRecord | null = null;
  if (rawFold !== null) {
    const parsed = tierSpanOf(rawFold);
    if (parsed === null) return null;
    fold = parsed;
  }
  const trigger = triggerStateOf(value['trigger']);
  if (trigger === null) return null;
  const rawT2ArmUnserved = value['t2ArmUnserved'];
  if (rawT2ArmUnserved !== undefined && typeof rawT2ArmUnserved !== 'boolean') {
    return null;
  }
  const rawTrigger = value['trigger'];
  const triggerHasQueuedField = isRecord(rawTrigger)
    && rawTrigger['t2Queued'] !== undefined;
  const freshLegacyArm = rawT2ArmUnserved === undefined
    && !triggerHasQueuedField && trigger.t2Queued;
  const t2ArmUnserved = rawT2ArmUnserved ?? (freshLegacyArm ? true : undefined);
  const rawManualT2 = value['manualT2'];
  if (rawManualT2 !== undefined && typeof rawManualT2 !== 'boolean') return null;
  const wirePerLocal = value['wirePerLocal'];
  if (wirePerLocal !== null
    && (typeof wirePerLocal !== 'number' || !Number.isFinite(wirePerLocal)
      || wirePerLocal <= 0)) {
    return null;
  }
  const liveRevision = value['liveRevision'];
  if (liveRevision !== null
    && (typeof liveRevision !== 'string' || liveRevision.length === 0)) return null;
  const rawBaselineScale = value['baselineScale'];
  const baselineScale = rawBaselineScale === 'host' || rawBaselineScale === 'local'
    ? rawBaselineScale : null;
  const rawWindowTokens = value['windowTokens'];
  const windowTokens = isCount(rawWindowTokens) && rawWindowTokens > 0
    ? rawWindowTokens : undefined;
  const rawWindowModel = value['windowModel'];
  const windowModel = typeof rawWindowModel === 'string' && rawWindowModel.trim().length > 0
    ? rawWindowModel : undefined;
  return {
    version: TIER_STATE_VERSION,
    headAnchor,
    summaries,
    fold,
    trigger,
    wirePerLocal,
    liveRevision,
    baselineScale,
    ...(windowTokens === undefined ? {} : { windowTokens }),
    ...(windowModel === undefined ? {} : { windowModel }),
    ...(t2ArmUnserved === undefined ? {} : { t2ArmUnserved }),
    ...(rawManualT2 === true ? { manualT2: true } : {}),
  };
}

function tiersOf(doc: MountDoc): DurableTierState | null {
  if (doc.tiers === undefined) return null;
  return tierStateOf(doc.tiers);
}

function crematedOf(value: unknown): DurableCremated | null {
  if (!isRecord(value)) return null;
  const sessionId = value['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const t1 = value['t1'];
  const t2 = value['t2'];
  const t3 = value['t3'];
  const removals = value['removals'];
  const atMs = value['atMs'];
  if (!isCount(t1) || !isCount(t2) || !isCount(t3)
    || !isCount(removals) || !isCount(atMs)) return null;
  return { sessionId, t1, t2, t3, removals, atMs };
}

export function readDurableAskState(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableAskState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.ask === undefined) return null;
  const ask = readAskOf(read.doc, onReject);
  if (ask === null) {
    onReject?.('the ask record is structurally invalid; reading it as absent');
    return null;
  }
  return ask;
}

export function writeDurableAskState(
  target: StorageTarget, ask: DurableAskState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.ask !== undefined && readAskOf(read.doc) === null) {
      return refuseWrite(dir, 'the ask record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, ask });
  });
}

export function readDurableTierState(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableTierState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.tiers === undefined) return null;
  const tiers = tiersOf(read.doc);
  if (tiers === null) {
    onReject?.('the tiers record is structurally invalid; reading it as absent');
    return null;
  }
  return tiers;
}

export function writeDurableTierState(
  target: StorageTarget, tiers: DurableTierState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.tiers !== undefined && tiersOf(read.doc) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    if (tierStateOf(tiers) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, tiers });
  });
}

export function readDurableCremated(
  target: StorageTarget, sessionId?: string, onReject?: MountStateRejection,
): DurableCremated | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.cremated === undefined) return null;
  const cremated = crematedOf(read.doc.cremated);
  if (cremated === null) {
    onReject?.('the cremated record is structurally invalid; reading it as absent');
    return null;
  }
  if (sessionId !== undefined && cremated.sessionId !== sessionId) return null;
  return cremated;
}

function carriedCount(raw: Record<string, unknown>, field: string): number {
  const value = raw[field];
  return isCount(value) ? value : 0;
}

export function writeDurableCremated(
  target: StorageTarget, next: DurableCremated,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  if (crematedOf(next) === null) {
    return refuseWrite(dir, 'the cremated record is structurally invalid');
  }
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const raw = read.doc.cremated;
    if (raw !== undefined && !isRecord(raw)) {
      return refuseWrite(dir, 'the cremated record is structurally invalid');
    }
    const prior: Record<string, unknown> = raw === undefined ? {} : raw;
    const sameSession = prior['sessionId'] === next.sessionId;
    const base = (field: string): number => (sameSession ? carriedCount(prior, field) : 0);
    const merged: Record<string, unknown> = {
      ...prior,
      sessionId: next.sessionId,
      t1: Math.max(base('t1'), next.t1),
      t2: Math.max(base('t2'), next.t2),
      t3: Math.max(base('t3'), next.t3),
      removals: Math.max(base('removals'), next.removals),
      atMs: Math.max(base('atMs'), next.atMs),
    };
    return publishDoc(dir, { ...read.doc, cremated: merged as unknown as DurableCremated });
  });
}

export function clearDurableTierState(target: StorageTarget): DurableWriteResult {
  return clearDurableFacts(target, true);
}

export function clearDurableLadderState(target: StorageTarget): DurableWriteResult {
  return clearDurableFacts(target, false);
}

function clearDurableFacts(target: StorageTarget, dropCremated: boolean): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const hasTiers = read.doc.tiers !== undefined;
    const hasCremated = dropCremated && read.doc.cremated !== undefined;
    if (!hasTiers && !hasCremated) return { ok: true };
    const rest = { ...read.doc } as Record<string, unknown>;
    delete rest['tiers'];
    if (dropCremated) delete rest['cremated'];
    return publishDoc(dir, rest as unknown as MountDoc);
  });
}

export function writeDurableAskAndTierState(
  target: StorageTarget, ask: DurableAskState, tiers: DurableTierState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.ask !== undefined && readAskOf(read.doc) === null) {
      return refuseWrite(dir, 'the ask record is structurally invalid');
    }
    if (read.doc.tiers !== undefined && tiersOf(read.doc) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    if (tierStateOf(tiers) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, ask, tiers });
  });
}

function isInstallOf(value: unknown): DurableInstall | null {
  if (!isRecord(value)) return null;
  if (!isCount(value.generation) || value.generation < 1) return null;
  if (!isCount(value.installedAtMs) || typeof value.sessionId !== 'string'
    || value.sessionId.length === 0 || !isStringArray(value.preInstallNodeIds)) return null;
  return {
    generation: value.generation, installedAtMs: value.installedAtMs,
    preInstallNodeIds: value.preInstallNodeIds, sessionId: value.sessionId,
  };
}

export function readDurableInstall(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableInstall | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.install === undefined) return null;
  const install = isInstallOf(read.doc.install);
  if (install === null) {
    onReject?.('the install record is structurally invalid; reading it as absent');
    return null;
  }
  return install;
}

export function writeDurableInstall(
  target: StorageTarget, install: DurableInstall,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.install !== undefined && isInstallOf(read.doc.install) === null) {
      return refuseWrite(dir, 'the install record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, install });
  });
}
