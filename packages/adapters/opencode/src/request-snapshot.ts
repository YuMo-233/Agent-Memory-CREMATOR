import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { OpencodeMessage } from './host.js';
import type { StorageTarget } from './storage.js';

export const REQUEST_SNAPSHOT_FILE = 'last-request.json';

export const REQUEST_SNAPSHOT_VERSION = 1;

export interface RequestSnapshot {
  readonly version: number;
  readonly sessionId: string;
  readonly revision: string | null;
  readonly atMs: number;
  readonly messages: readonly OpencodeMessage[];
}

export interface RequestSnapshotRead {
  readonly snapshot: RequestSnapshot | null;
  readonly rejected?: string;
}

export type RequestSnapshotWrite =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly message: string };

let tempSeq = 0;

function sessionDirOf(target: StorageTarget): string | null {
  return target.kind === 'memory' ? null : dirname(target.databasePath);
}

export function requestSnapshotPath(target: StorageTarget): string | null {
  const dir = sessionDirOf(target);
  return dir === null ? null : join(dir, REQUEST_SNAPSHOT_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): value is OpencodeMessage {
  return isRecord(value) && typeof value['role'] === 'string'
    && Array.isArray(value['content']);
}

export function readRequestSnapshot(
  path: string | null, sessionId: string,
): RequestSnapshotRead {
  if (path === null) return { snapshot: null };
  let raw: string;
  try {
    raw = fs.readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { snapshot: null };
    return { snapshot: null, rejected: 'the saved request could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { snapshot: null, rejected: 'the saved request is not valid JSON: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  if (!isRecord(parsed)) {
    return { snapshot: null, rejected: 'the saved request is not an object' };
  }
  if (parsed['version'] !== REQUEST_SNAPSHOT_VERSION) {
    return { snapshot: null, rejected: 'the saved request carries version '
      + `${JSON.stringify(parsed['version'])}; this build reads `
      + `${REQUEST_SNAPSHOT_VERSION}` };
  }
  if (parsed['sessionId'] !== sessionId) {
    return { snapshot: null, rejected: 'the saved request names another session: '
      + JSON.stringify(parsed['sessionId']) };
  }
  const atMs = parsed['atMs'];
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
    return { snapshot: null, rejected: 'the saved request has no save time' };
  }
  const revision = parsed['revision'];
  if (revision !== null && revision !== undefined && typeof revision !== 'string') {
    return { snapshot: null, rejected: 'the saved request has a malformed revision' };
  }
  const messages = parsed['messages'];
  if (!Array.isArray(messages) || messages.length === 0) {
    return { snapshot: null, rejected: 'the saved request holds no messages' };
  }
  if (!messages.every(isMessage)) {
    return { snapshot: null, rejected: 'the saved request holds a malformed message' };
  }
  return {
    snapshot: {
      version: REQUEST_SNAPSHOT_VERSION,
      sessionId,
      revision: typeof revision === 'string' ? revision : null,
      atMs,
      messages: messages as OpencodeMessage[],
    },
  };
}

export function writeRequestSnapshot(
  path: string | null, snapshot: Omit<RequestSnapshot, 'version'>,
): RequestSnapshotWrite {
  if (path === null) return { ok: true, bytes: 0 };
  let payload: string;
  try {
    payload = `${JSON.stringify({
      version: REQUEST_SNAPSHOT_VERSION,
      sessionId: snapshot.sessionId,
      revision: snapshot.revision,
      atMs: snapshot.atMs,
      messages: snapshot.messages,
    })}\n`;
  } catch (error) {
    return { ok: false, message: 'the saved request could not be serialized: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  const temp = `${path}.${process.pid}.${tempSeq}.tmp`;
  tempSeq += 1;
  try {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(temp, payload, 'utf8');
    fs.renameSync(temp, path);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {  }
    return { ok: false, message: 'the saved request could not be written: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  return { ok: true, bytes: Buffer.byteLength(payload, 'utf8') };
}
