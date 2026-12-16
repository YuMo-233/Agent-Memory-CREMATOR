import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { PruneWindowTriggerState } from '@cremator/core';
import type { ResolvedRacoonsStorage } from './storage.js';
import { withSessionLedgerLock } from './storage.js';
import type { MountJournal } from './journal-kinds.js';
import type { RecordOnlyPruneOutcome } from './prune-record.js';

export const PRUNE_ROUND_FILE = 'prune-round.json';

let tempSeq = 0;

function sessionDirOf(target: ResolvedRacoonsStorage): string | null {
  return target.databasePath === ':memory:' ? null : dirname(target.databasePath);
}

export function readPruneRound(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): number {
  const dir = sessionDirOf(target);
  if (dir === null) return 0;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'round', read.reason);
    return 0;
  }
  return roundOf(read.doc, journal, sessionId);
}

export interface PruneHeaderFacts {
  readonly round: number;
  readonly trigger: StoredTriggerState | null;
  readonly withheldUnitIds: readonly string[];
  readonly refused: boolean;
}

export function readPruneHeaderFacts(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): PruneHeaderFacts {
  const dir = sessionDirOf(target);
  if (dir === null) return { round: 0, trigger: null, withheldUnitIds: [], refused: false };
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'round', read.reason);
    nameReadRefusal(journal, sessionId, 'trigger', read.reason);
    nameReadRefusal(journal, sessionId, 'withheldUnitIds', read.reason);
    return { round: 0, trigger: null, withheldUnitIds: [], refused: true };
  }
  return { round: roundOf(read.doc, journal, sessionId),
    trigger: triggerOf(read.doc, journal, sessionId),
    withheldUnitIds: withheldOf(read.doc, journal, sessionId), refused: false };
}

export function readWithheldUnitIds(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): readonly string[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'withheldUnitIds', read.reason);
    return [];
  }
  return withheldOf(read.doc, journal, sessionId);
}

export interface T1KeptUnit {
  readonly unitId: string;
  readonly nodeId: string;
  readonly kind: 'tool-result' | 'tool-call-arguments';
}

const T1_KEPT_KINDS: ReadonlySet<string> = new Set(['tool-result', 'tool-call-arguments']);

function dedupeKept(rows: readonly T1KeptUnit[]): T1KeptUnit[] {
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

export function readKeptUnits(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): readonly T1KeptUnit[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'keptUnits', read.reason);
    return [];
  }
  return keptOf(read.doc, journal, sessionId);
}

function keptRowOf(entry: unknown): T1KeptUnit | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const row = entry as {
    readonly unitId?: unknown; readonly nodeId?: unknown; readonly kind?: unknown;
  };
  if (typeof row.unitId !== 'string' || row.unitId.length === 0
    || typeof row.nodeId !== 'string' || row.nodeId.length === 0
    || typeof row.kind !== 'string' || !T1_KEPT_KINDS.has(row.kind)) return null;
  return { unitId: row.unitId, nodeId: row.nodeId, kind: row.kind as T1KeptUnit['kind'] };
}

function keptOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): readonly T1KeptUnit[] {
  const value = doc['keptUnits'];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    nameReadRefusal(journal, sessionId, 'keptUnits',
      'the keptUnits record is not a list; reading it as absent');
    return [];
  }
  const rows: T1KeptUnit[] = [];
  const skipped: number[] = [];
  for (const [position, entry] of value.entries()) {
    const row = keptRowOf(entry);
    if (row === null) skipped.push(position);
    else rows.push(row);
  }
  nameSkippedListRows(skipped, 'keptUnits', journal, sessionId);
  return dedupeKept(rows);
}

export function keptUnitsOfPass(outcome: RecordOnlyPruneOutcome | null): readonly T1KeptUnit[] {
  if (outcome === null || outcome.application === null) return [];
  const application = outcome.application;
  const plan = outcome.plan;
  const byUnitId = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const keepAll = new Set(outcome.keepAllUnitIds);
  const removed = new Set(application.removals.map(removal => removal.unitId));
  const refused = new Set(application.refused.map(entry => entry.unitId));
  const cancelled = new Set((application.cancellations ?? []).map(entry => entry.unitId));
  const rows: T1KeptUnit[] = [];
  for (const unit of plan.units) {
    if (unit.kind !== 'tool-result') continue;
    if (!keepAll.has(unit.id) || removed.has(unit.id)
      || refused.has(unit.id) || cancelled.has(unit.id)) continue;
    rows.push({ unitId: unit.id, nodeId: unit.nodeId, kind: unit.kind });
  }
  for (const verdict of application.withheld ?? []) {
    if (verdict.kind !== 'tool-call-arguments' || verdict.action === 'forgetall') continue;
    if (verdict.action !== 'keepall' && verdict.keepWhole !== true) continue;
    const unit = byUnitId.get(verdict.unitId);
    if (unit === undefined) continue;
    rows.push({ unitId: unit.id, nodeId: unit.nodeId, kind: verdict.kind });
  }
  return dedupeKept(rows);
}

function withheldOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): readonly string[] {
  const value = doc['withheldUnitIds'];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    nameReadRefusal(journal, sessionId, 'withheldUnitIds',
      'the withheldUnitIds record is not a list; reading it as absent');
    return [];
  }
  const rows: string[] = [];
  const skipped: number[] = [];
  for (const [position, entry] of value.entries()) {
    if (typeof entry === 'string' && entry.length > 0) rows.push(entry);
    else skipped.push(position);
  }
  nameSkippedListRows(skipped, 'withheldUnitIds', journal, sessionId);
  return rows;
}

function roundOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): number {
  const round = doc['round'];
  if (round === undefined) return 0;
  if (typeof round === 'number' && Number.isSafeInteger(round) && round >= 0) return round;
  nameReadRefusal(journal, sessionId, 'round',
    'the round record is structurally invalid; reading it as absent');
  return 0;
}

interface RoundDocRead {
  readonly doc: Record<string, unknown>;
  readonly transient: boolean;
  readonly reason?: string;
}

function readDoc(dir: string): RoundDocRead {
  let raw: string;
  try {
    raw = fs.readFileSync(join(dir, PRUNE_ROUND_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: {}, transient: false };
    return { doc: {}, transient: true, reason: 'the prune-round file could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { doc: {}, transient: false, reason: 'the prune-round file is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { doc: {}, transient: false, reason: 'the prune-round file is not a JSON object' };
  }
  return { doc: parsed as Record<string, unknown>, transient: false };
}

function nameReadRefusal(journal: MountJournal | undefined, sessionId: string | undefined,
  fact: string, reason: string): void {
  journal?.('prune-round-error', { sessionId, fact, refused: true, reason });
}

function nameSkippedListRows(skipped: readonly number[], fact: string,
  journal: MountJournal | undefined, sessionId: string | undefined): void {
  const count = skipped.length;
  if (count === 0) return;
  const positions = skipped.map(position => String(position + 1)).join(', ');
  nameReadRefusal(journal, sessionId, fact,
    `the ${fact} record holds ${String(count)} structurally invalid`
    + ` row${count === 1 ? '' : 's'} at position${count === 1 ? '' : 's'} ${positions};`
    + ` skipping ${count === 1 ? 'it' : 'them'}`);
}

function refusePublish(dir: string, reason: string, journal: MountJournal, sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>): false {
  journal(errorKind, { sessionId, ...fields, refused: true,
    reason: `refusing to overwrite ${join(dir, PRUNE_ROUND_FILE)}: ${reason}` });
  return false;
}

function publishDoc(dir: string, doc: Record<string, unknown>, journal: MountJournal,
  sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>): boolean {
  const final = join(dir, PRUNE_ROUND_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(doc)}\n`, 'utf8');
    fs.renameSync(temp, final);
    return true;
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {  }
    journal(errorKind, { sessionId, ...fields,
      message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function withRoundLock(target: ResolvedRacoonsStorage, dir: string, journal: MountJournal,
  sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>, write: () => boolean): boolean {
  const lock = withSessionLedgerLock(target, write);
  if (lock.ran) return lock.value;
  const reason = lock.error instanceof Error ? lock.error.message : String(lock.error);
  journal(errorKind, { sessionId, ...fields, refused: true,
    reason: `refusing to write ${join(dir, PRUNE_ROUND_FILE)} without the backup's `
      + `cross-process lock: ${reason}` });
  return false;
}

export function writePruneRound(target: ResolvedRacoonsStorage, round: number,
  journal: MountJournal, sessionId: string, trigger?: PruneWindowTriggerState | null,
  withheldUnitIds?: readonly string[], keptUnits?: readonly T1KeptUnit[],
  releasedUnitIds?: readonly string[], resetRound = false): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { round };
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    const appends = prior['appends'];
    const released = new Set(releasedUnitIds);
    const priorWithheld: readonly string[] | undefined = prior['withheldUnitIds'] === undefined
      ? undefined : withheldOf(prior, undefined, undefined);
    const withheld = withheldUnitIds === undefined
      ? priorWithheld
      : (() => {
        const merged = new Set((priorWithheld ?? []).filter(id => !released.has(id)));
        for (const id of withheldUnitIds) {
          if (id.length > 0 && !released.has(id)) merged.add(id);
        }
        return [...merged];
      })();
    const kept = keptUnits === undefined
      ? keptOf({ keptUnits: prior['keptUnits'] }, undefined, undefined)
      : dedupeKept([
        ...keptOf({ keptUnits: prior['keptUnits'] }, undefined, undefined)
          .filter(row => !released.has(row.unitId)),
        ...keptUnits.filter(row => !released.has(row.unitId)),
      ]);
    const priorRoundValue = prior['round'];
    const priorRound = typeof priorRoundValue === 'number'
      && Number.isSafeInteger(priorRoundValue) && priorRoundValue >= 0
      ? priorRoundValue : 0;
    const nextRound = resetRound ? round : Math.max(priorRound, round);
    const nextTrigger = trigger === undefined
      ? (prior['trigger'] === undefined ? {} : { trigger: prior['trigger'] })
      : trigger === null ? {} : { trigger };
    const carriedCremated = resetRound
      ? {} : carriedCrematedFactOf(prior, sessionId, journal);
    return publishDoc(dir, { round: nextRound,
      ...nextTrigger,
      ...carriedCremated,
      ...(withheld === undefined || withheld.length === 0 ? {} : { withheldUnitIds: withheld }),
      ...(kept.length === 0 ? {} : { keptUnits: kept }),
      ...(typeof prior['tableAskFired'] === 'boolean'
        ? { tableAskFired: prior['tableAskFired'] } : {}),
      ...(Array.isArray(appends) ? { appends } : {}) },
    journal, sessionId, 'prune-round-error', fields);
  });
}

export function readTableAskFired(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return false;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'tableAskFired', read.reason);
    return false;
  }
  const fired = read.doc['tableAskFired'];
  if (fired === undefined) return false;
  if (typeof fired === 'boolean') return fired;
  nameReadRefusal(journal, sessionId, 'tableAskFired',
    'the tableAskFired record is structurally invalid; reading it as absent');
  return false;
}

export function writeTableAskFired(target: ResolvedRacoonsStorage, fired: boolean,
  journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { tableAskFired: fired };
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    return publishDoc(dir, {
      ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
      ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
        ? { trigger: prior['trigger'] } : {}),
      ...(Array.isArray(prior['appends']) ? { appends: prior['appends'] } : {}),
      ...(Array.isArray(prior['withheldUnitIds'])
        ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
      ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
      ...carriedCrematedFactOf(prior, sessionId, journal),
      tableAskFired: fired,
    }, journal, sessionId, 'prune-round-error', fields);
  });
}

export interface CrematedTierSums {
  readonly shadowed: number;
  readonly replacement: number;
  readonly superseded: number;
  readonly removals: number;
}

export interface CrematedSums {
  readonly sessionId: string;
  readonly t2: CrematedTierSums;
  readonly t3: CrematedTierSums;
  readonly atMs: number;
}

const ZERO_TIER_SUMS: CrematedTierSums = Object.freeze({
  shadowed: 0, replacement: 0, superseded: 0, removals: 0,
});

function tierSumsOf(value: unknown): CrematedTierSums | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as {
    readonly shadowed?: unknown; readonly replacement?: unknown;
    readonly superseded?: unknown; readonly removals?: unknown;
  };
  const sums = [row.shadowed, row.replacement, row.superseded, row.removals];
  if (!sums.every(field => typeof field === 'number'
    && Number.isSafeInteger(field) && field >= 0)) return null;
  return { shadowed: row.shadowed as number, replacement: row.replacement as number,
    superseded: row.superseded as number, removals: row.removals as number };
}

function zeroCrematedSums(sessionId: string): CrematedSums {
  return { sessionId, t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, atMs: 0 };
}

type CrematedCarrierRead =
  | { readonly state: 'absent' | 'partial' }
  | { readonly state: 'valid'; readonly sums: CrematedSums };

function crematedCarrierOf(doc: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): CrematedCarrierRead {
  const value = doc['cremated'];
  if (value === undefined) return { state: 'absent' };
  if (typeof value !== 'object' || value === null) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record is not an object; reading it as absent');
    return { state: 'partial' };
  }
  const record = value as {
    readonly sessionId?: unknown; readonly t2?: unknown;
    readonly t3?: unknown; readonly atMs?: unknown;
  };
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record has no session id; reading it as absent');
    return { state: 'partial' };
  }
  if (record.sessionId !== sessionId) return { state: 'absent' };
  const t2 = tierSumsOf(record.t2);
  const t3 = tierSumsOf(record.t3);
  const atMs = record.atMs;
  if (t2 === null || t3 === null
    || typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record is structurally invalid; reading it as absent');
    return { state: 'partial' };
  }
  return { state: 'valid', sums: { sessionId, t2, t3, atMs } };
}

function crematedOf(doc: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): CrematedSums | null {
  const carrier = crematedCarrierOf(doc, sessionId, journal);
  return carrier.state === 'valid' ? carrier.sums : null;
}

function carriedCrematedFactOf(prior: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): Record<string, unknown> {
  const carried = crematedCarrierOf(prior, sessionId, journal);
  if (carried.state === 'valid') return { cremated: carried.sums };
  return carried.state === 'partial' ? { cremated: prior['cremated'] } : {};
}

export function readCrematedSums(target: ResolvedRacoonsStorage, sessionId: string,
  journal?: MountJournal): CrematedSums {
  const dir = sessionDirOf(target);
  if (dir === null) return zeroCrematedSums(sessionId);
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'cremated', read.reason);
    return zeroCrematedSums(sessionId);
  }
  return crematedOf(read.doc, sessionId, journal) ?? zeroCrematedSums(sessionId);
}

export interface CrematedTierRead {
  readonly t2: CrematedTierSums;
  readonly t3: CrematedTierSums;
  readonly partial: boolean;
}

export function readCrematedTierRead(target: ResolvedRacoonsStorage, sessionId: string,
  journal?: MountJournal): CrematedTierRead {
  const zero: CrematedTierRead = {
    t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, partial: false,
  };
  const dir = sessionDirOf(target);
  if (dir === null) return zero;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'cremated', read.reason);
    return { ...zero, partial: true };
  }
  const carrier = crematedCarrierOf(read.doc, sessionId, journal);
  if (carrier.state === 'valid') {
    return { t2: carrier.sums.t2, t3: carrier.sums.t3, partial: false };
  }
  return carrier.state === 'partial' ? { ...zero, partial: true } : zero;
}

export function addCrematedSums(target: ResolvedRacoonsStorage, sessionId: string,
  tier: 't2' | 't3', delta: CrematedTierSums, journal: MountJournal,
  atMs?: number): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { cremated: tier };
  const deltaFields = [delta.shadowed, delta.replacement, delta.superseded, delta.removals];
  if (!deltaFields.every(field => typeof field === 'number'
    && Number.isSafeInteger(field) && field >= 0)) {
    journal('prune-round-error', { sessionId, ...fields, refused: true,
      reason: 'the cremated adder is structurally invalid; no sums were written' });
    return false;
  }
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    const carrier = crematedCarrierOf(prior, sessionId, journal);
    if (carrier.state === 'partial') {
      journal('prune-round-error', { sessionId, ...fields, fact: 'cremated', refused: true,
        reason: 'the cremated record is malformed; refusing to add sums over a partial carrier' });
      return false;
    }
    const carried = carrier.state === 'valid' ? carrier.sums : zeroCrematedSums(sessionId);
    const added = (base: CrematedTierSums): CrematedTierSums => ({
      shadowed: base.shadowed + delta.shadowed,
      replacement: base.replacement + delta.replacement,
      superseded: base.superseded + delta.superseded,
      removals: base.removals + delta.removals,
    });
    return publishDoc(dir, {
      ...preservedFactsOf(prior),
      cremated: {
        sessionId,
        t2: tier === 't2' ? added(carried.t2) : carried.t2,
        t3: tier === 't3' ? added(carried.t3) : carried.t3,
        atMs: atMs ?? Date.now(),
      },
    }, journal, sessionId, 'prune-round-error', fields);
  });
}

function preservedFactsOf(prior: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
    ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
      ? { trigger: prior['trigger'] } : {}),
    ...(typeof prior['tableAskFired'] === 'boolean'
      ? { tableAskFired: prior['tableAskFired'] } : {}),
    ...(Array.isArray(prior['withheldUnitIds'])
      ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
    ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
    ...(Array.isArray(prior['appends']) ? { appends: prior['appends'] } : {}),
  };
}

export type TriggerReadingScale = 'host' | 'local';

export interface StoredTriggerState extends PruneWindowTriggerState {
  readonly scale?: TriggerReadingScale;
  readonly windowTokens?: number;
  readonly windowModel?: string;
}

export const STORED_TRIGGER_FIELDS = [
  'lastFireUsage', 'belowSinceFire', 'baselinePending', 'baselineReason',
  't1Count', 't2Count', 't1Failed45', 't2Queued', 't3Pending', 'rebuildBaseline',
  'pointBaselineConsumed', 'pointFireConsumed', 'lineArmBaseline',
  'baselineFromEstimate', 'baselineOverPassLine', 'baselineFromCompaction',
  'scale', 'windowTokens', 'windowModel',
] as const satisfies readonly (keyof StoredTriggerState)[];

type AssertNever<T extends never> = T;
export type StoredTriggerFieldsAreTotal =
  AssertNever<Exclude<keyof StoredTriggerState, (typeof STORED_TRIGGER_FIELDS)[number]>>;

export function withTriggerScale(state: PruneWindowTriggerState,
  scale: TriggerReadingScale | null,
  stamp?: { readonly windowTokens: number | null; readonly model: string | null }):
StoredTriggerState {
  const base = scale === null ? { ...state } : { ...state, scale };
  if (stamp === undefined) return base;
  return {
    ...base,
    ...(stamp.windowTokens === null ? {} : { windowTokens: stamp.windowTokens }),
    ...(stamp.model === null ? {} : { windowModel: stamp.model }),
  };
}

export function readPruneTriggerState(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): StoredTriggerState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'trigger', read.reason);
    return null;
  }
  return triggerOf(read.doc, journal, sessionId);
}

function triggerOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): StoredTriggerState | null {
  const trigger = doc['trigger'];
  if (trigger === undefined) return null;
  if (typeof trigger !== 'object' || trigger === null) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the trigger record is structurally invalid; reading it as absent');
    return null;
  }
  const state = trigger as {
    readonly lastFireUsage?: unknown;
    readonly belowSinceFire?: unknown;
    readonly baselinePending?: unknown;
    readonly baselineReason?: unknown;
    readonly t1Count?: unknown;
    readonly t2Count?: unknown;
    readonly t1Failed45?: unknown;
    readonly t2Queued?: unknown;
    readonly t3Pending?: unknown;
    readonly rebuildBaseline?: unknown;
    readonly pointBaselineConsumed?: unknown;
    readonly pointFireConsumed?: unknown;
    readonly lineArmBaseline?: unknown;
    readonly baselineFromEstimate?: unknown;
    readonly baselineOverPassLine?: unknown;
    readonly baselineFromCompaction?: unknown;
    readonly scale?: unknown;
    readonly windowTokens?: unknown;
    readonly windowModel?: unknown;
  };
  const usage = state.lastFireUsage;
  const validUsage = usage === null
    || (typeof usage === 'number' && Number.isSafeInteger(usage) && usage >= 0);
  const baselineReason = state.baselineReason;
  const validBaselineReason = baselineReason === undefined || baselineReason === null
    || baselineReason === 'pass' || baselineReason === 'post-t1'
    || baselineReason === 'post-t2' || baselineReason === 'cold';
  const t1Count = state.t1Count;
  const validT1Count = t1Count === undefined
    || (typeof t1Count === 'number' && Number.isSafeInteger(t1Count) && t1Count >= 0);
  const t2Count = state.t2Count;
  const validT2Count = t2Count === undefined
    || (typeof t2Count === 'number' && Number.isSafeInteger(t2Count) && t2Count >= 0);
  const t1Failed45 = state.t1Failed45;
  const validT1Failed45 = t1Failed45 === undefined || typeof t1Failed45 === 'boolean';
  const t2Queued = state.t2Queued;
  const validT2Queued = t2Queued === undefined || typeof t2Queued === 'boolean';
  const t3Pending = state.t3Pending;
  const validT3Pending = t3Pending === undefined || typeof t3Pending === 'boolean';
  const rebuildBaseline = state.rebuildBaseline;
  const validRebuildBaseline = rebuildBaseline === undefined
    || typeof rebuildBaseline === 'boolean';
  const pointBaselineConsumed = state.pointBaselineConsumed;
  const validPointBaselineConsumed = pointBaselineConsumed === undefined
    || typeof pointBaselineConsumed === 'boolean';
  const pointFireConsumed = state.pointFireConsumed;
  const validPointFireConsumed = pointFireConsumed === undefined
    || typeof pointFireConsumed === 'boolean';
  const lineArmBaseline = state.lineArmBaseline;
  const validLineArmBaseline = lineArmBaseline === undefined
    || typeof lineArmBaseline === 'boolean';
  const baselineFromEstimate = state.baselineFromEstimate;
  const validBaselineFromEstimate = baselineFromEstimate === undefined
    || typeof baselineFromEstimate === 'boolean';
  const baselineOverPassLine = state.baselineOverPassLine;
  const validBaselineOverPassLine = baselineOverPassLine === undefined
    || typeof baselineOverPassLine === 'boolean';
  const baselineFromCompaction = state.baselineFromCompaction;
  const validBaselineFromCompaction = baselineFromCompaction === undefined
    || typeof baselineFromCompaction === 'boolean';
  const scale = state.scale;
  const validScale = scale === undefined || scale === 'host' || scale === 'local';
  if (scale !== undefined && !validScale) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the baseline scale is not "host" or "local"; reading it as host tokens');
  }
  if (!validUsage || typeof state.belowSinceFire !== 'boolean'
    || typeof state.baselinePending !== 'boolean'
    || !validBaselineReason || !validT1Count || !validT2Count || !validT1Failed45
    || !validT2Queued || !validT3Pending || !validRebuildBaseline || !validPointBaselineConsumed
    || !validPointFireConsumed || !validLineArmBaseline || !validBaselineFromEstimate
    || !validBaselineOverPassLine || !validBaselineFromCompaction) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the trigger record is structurally invalid; reading it as absent');
    return null;
  }
  return {
    lastFireUsage: usage,
    belowSinceFire: state.belowSinceFire,
    baselinePending: state.baselinePending,
    ...(baselineReason === undefined ? {} : { baselineReason }),
    ...(t1Count === undefined ? {} : { t1Count }),
    ...(t2Count === undefined ? {} : { t2Count }),
    ...(t1Failed45 === undefined ? {} : { t1Failed45 }),
    ...(t2Queued === undefined ? {} : { t2Queued }),
    ...(t3Pending === true ? { t3Pending: true } : {}),
    ...(rebuildBaseline === true ? { rebuildBaseline: true } : {}),
    ...(pointBaselineConsumed === true ? { pointBaselineConsumed: true } : {}),
    ...(pointFireConsumed === true ? { pointFireConsumed: true } : {}),
    ...(lineArmBaseline === true ? { lineArmBaseline: true } : {}),
    ...(baselineFromEstimate === true ? { baselineFromEstimate: true } : {}),
    ...(baselineOverPassLine === true ? { baselineOverPassLine: true } : {}),
    ...(baselineFromCompaction === true ? { baselineFromCompaction: true } : {}),
    ...(validScale && scale !== undefined ? { scale: scale as TriggerReadingScale } : {}),
    ...(typeof state.windowTokens === 'number' && Number.isSafeInteger(state.windowTokens)
      && state.windowTokens > 0 ? { windowTokens: state.windowTokens } : {}),
    ...(typeof state.windowModel === 'string' && state.windowModel.length > 0
      ? { windowModel: state.windowModel } : {}),
  };
}

export interface DurableAppendRecord {
  readonly recordId: string;
  readonly bytesBase64: string;
}

export function readPendingAppends(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): DurableAppendRecord[] {
  return readPendingAppendsOrNull(target, journal, sessionId) ?? [];
}

export function readPendingAppendsOrNull(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): DurableAppendRecord[] | null {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  try {
    const read = readDoc(dir);
    if (read.reason !== undefined) {
      nameReadRefusal(journal, sessionId, 'appends', read.reason);
      return null;
    }
    return appendsOf(read.doc, journal, sessionId);
  } catch {
    return null;
  }
}

function appendsOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): DurableAppendRecord[] | null {
  const appends = doc['appends'];
  if (!Array.isArray(appends)) return [];
  const records: DurableAppendRecord[] = [];
  for (const [index, value] of appends.entries()) {
    const malformed = (detail: string): null => {
      journal?.('pending-append-corrupt', { sessionId, position: index, detail });
      return null;
    };
    if (typeof value !== 'object' || value === null) return malformed('record is not an object');
    const record = value as { readonly recordId?: unknown; readonly bytesBase64?: unknown };
    if (typeof record.recordId !== 'string' || typeof record.bytesBase64 !== 'string') {
      return malformed('record is missing a string recordId or bytesBase64');
    }
    const bytes = Buffer.from(record.bytesBase64, 'base64');
    if (bytes.toString('base64') !== record.bytesBase64) {
      return malformed('bytesBase64 does not round-trip');
    }
    records.push({ recordId: record.recordId, bytesBase64: record.bytesBase64 });
  }
  return records;
}

export function writePendingAppends(target: ResolvedRacoonsStorage,
  records: readonly DurableAppendRecord[], journal: MountJournal, sessionId: string,
  settledRecordIds: readonly string[] = []): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { pending: records.length };
  return withRoundLock(target, dir, journal, sessionId, 'append-persist-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'append-persist-error', fields);
    }
    const prior = read.doc;
    const settled = new Set(settledRecordIds);
    const mine = new Map(records.map(row => [row.recordId, row] as const));
    const merged = (appendsOf(prior, journal, sessionId) ?? [])
      .filter(row => !settled.has(row.recordId))
      .map(row => mine.get(row.recordId) ?? row);
    const written = new Set(merged.map(row => row.recordId));
    for (const row of records) {
      if (settled.has(row.recordId) || written.has(row.recordId)) continue;
      written.add(row.recordId);
      merged.push(row);
    }
    return publishDoc(dir, {
      ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
      ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
        ? { trigger: prior['trigger'] } : {}),
      ...(typeof prior['tableAskFired'] === 'boolean'
        ? { tableAskFired: prior['tableAskFired'] } : {}),
      ...(Array.isArray(prior['withheldUnitIds'])
        ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
      ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
      ...carriedCrematedFactOf(prior, sessionId, journal),
      ...(merged.length > 0 ? { appends: merged } : {}),
    }, journal, sessionId, 'append-persist-error', fields);
  });
}
