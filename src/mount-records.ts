import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MOUNT_RECORDS_DIRECTORY = 'mounts';

export interface MountRecord {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

export interface MountRecordFile {
  readonly path: string;
  readonly token: string;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null
    && (error as NodeJS.ErrnoException).code === code;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return hasErrorCode(error, 'EPERM'); }
}

function readRecord(path: string): MountRecord | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return null; }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as { readonly pid?: unknown; readonly atMs?: unknown; readonly token?: unknown };
  if (typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid < 0
    || typeof record.atMs !== 'number' || typeof record.token !== 'string') return null;
  return { pid: record.pid, atMs: record.atMs, token: record.token };
}

export function joinMountRecords(root: string): MountRecordFile | null {
  const dir = join(root, MOUNT_RECORDS_DIRECTORY);
  try { mkdirSync(dir, { recursive: true }); }
  catch { return null; }
  sweepCrashedMountRecords(dir);
  const token = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  const path = join(dir, `${token}.json`);
  const temp = `${path}.partial`;
  try {
    writeFileSync(temp, JSON.stringify({ pid: process.pid, atMs: Date.now(), token }), 'utf8');
    renameSync(temp, path);
  } catch {
    try { unlinkSync(temp); } catch {  }
    return null;
  }
  return { path, token };
}

export function readMountRecords(root: string): MountRecord[] {
  const dir = join(root, MOUNT_RECORDS_DIRECTORY);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const records: MountRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const record = readRecord(join(dir, name));
    if (record !== null) records.push(record);
  }
  return records;
}

function sweepCrashedMountRecords(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const record = readRecord(path);
    if (record !== null && processAlive(record.pid)) continue;
    try { unlinkSync(path); } catch {  }
  }
}

export function releaseMountRecord(record: MountRecordFile): void {
  const held = readRecord(record.path);
  if (held !== null && held.token !== record.token) return;
  try { unlinkSync(record.path); } catch {  }
}
