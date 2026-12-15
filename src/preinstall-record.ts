import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { ResolvedRacoonsStorage } from './storage.js';
import type { MountJournal } from './journal-kinds.js';

export const PREINSTALL_RECORD_FILE = 'preinstall.json';

export interface ForkClearRemainder {
  readonly forgets: number;
  readonly appends: number;
  readonly keptUnits: number;
  readonly typedPruneRequest: boolean;
  readonly round: number;
  readonly tableAskFired: boolean;
}

export function forkClearWithholdsIdentity(left: ForkClearRemainder): boolean {
  return left.forgets > 0 || left.appends > 0 || left.keptUnits > 0
    || left.typedPruneRequest;
}


let tempSeq = 0;

export interface DurablePreinstallRecord {
  readonly sessionId: string;
  readonly ids: readonly string[];
  readonly pendingClear: boolean;
}

function sessionDirOf(target: ResolvedRacoonsStorage): string | null {
  return target.databasePath === ':memory:' ? null : dirname(target.databasePath);
}

function readDoc(dir: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(join(dir, PREINSTALL_RECORD_FILE), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function publishDoc(dir: string, doc: Record<string, unknown>, journal: MountJournal,
  sessionId: string, fields: Record<string, unknown>): boolean {
  const final = join(dir, PREINSTALL_RECORD_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(doc)}\n`, 'utf8');
    fs.renameSync(temp, final);
    return true;
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {  }
    journal('preinstall-persist-error', { sessionId, ...fields,
      message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

export function readPreinstallRecord(target: ResolvedRacoonsStorage):
DurablePreinstallRecord | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const doc = readDoc(dir);
  const sessionId = doc['sessionId'];
  const ids = doc['ids'];
  if (typeof sessionId !== 'string' || !Array.isArray(ids)) return null;
  const strings = ids.filter((id): id is string => typeof id === 'string');
  if (strings.length !== ids.length) return null;
  return { sessionId, ids: strings, pendingClear: doc['pendingClear'] === true };
}

export function writePreinstallRecord(target: ResolvedRacoonsStorage,
  record: DurablePreinstallRecord, journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  return publishDoc(dir, { sessionId: record.sessionId, ids: [...record.ids],
    pendingClear: record.pendingClear }, journal, sessionId,
  { fact: 'preinstall', preInstall: record.ids.length, pendingClear: record.pendingClear });
}

export function markPreinstallReconciled(target: ResolvedRacoonsStorage,
  journal: MountJournal, sessionId: string): boolean {
  const current = readPreinstallRecord(target);
  if (current === null || !current.pendingClear) return true;
  return writePreinstallRecord(target, { ...current, pendingClear: false }, journal, sessionId);
}
