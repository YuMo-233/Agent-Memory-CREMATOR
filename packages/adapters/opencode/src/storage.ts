import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { FileBlobStore, MemoryBlobStore, SqliteLedger } from '@cremator/core';
import type { Clock, Ledger } from '@cremator/core';

export interface OpencodeStorageOptions {
  readonly crematorStorageRoot?: string;
  readonly databasePath?: string;
  readonly blobRoot?: string;
}

export type StorageSelection =
  | { readonly kind: 'memory' }
  | { readonly kind: 'durable'; readonly root: string };

export type StorageTarget =
  | { readonly kind: 'memory'; readonly databasePath: string; readonly blobRoot: string }
  | {
      readonly kind: 'durable';
      readonly root: string;
      readonly sessionId: string;
      readonly databasePath: string;
      readonly blobRoot: string;
    };

export type OpencodeStorageErrorCode =
  | 'relative-root'
  | 'explicit-storage-paths'
  | 'invalid-session-id'
  | 'durable-open-failed';

export class OpencodeStorageError extends Error {
  readonly code: OpencodeStorageErrorCode;
  readonly path: string | null;

  constructor(code: OpencodeStorageErrorCode, message: string, path: string | null = null,
    options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpencodeStorageError';
    this.code = code;
    this.path = path;
  }
}

export function defaultStorageRoot(home: string = homedir()): string {
  return join(home, '.cremator', 'opencode');
}

export function resolveStorage(options: OpencodeStorageOptions | undefined = undefined,
  home: string = homedir()): StorageSelection {
  const databasePath = options?.databasePath;
  const blobRoot = options?.blobRoot;

  if (databasePath !== undefined) {
    if (databasePath !== ':memory:') {
      throw new OpencodeStorageError('explicit-storage-paths',
        'cremator: databasePath is not a product option; pass crematorStorageRoot and each '
        + "session derives its own ledger under it (use ':memory:' for tests)", databasePath);
    }
    if (blobRoot !== undefined && blobRoot !== ':memory:') {
      throw new OpencodeStorageError('explicit-storage-paths',
        "cremator: ':memory:' keeps blobs in memory; a durable blobRoot would split the pair",
        blobRoot);
    }
    return { kind: 'memory' };
  }
  if (blobRoot !== undefined) {
    throw new OpencodeStorageError('explicit-storage-paths',
      'cremator: blobRoot is not a product option; pass crematorStorageRoot and each session '
      + 'derives its own blobs under it', blobRoot);
  }

  const root = options?.crematorStorageRoot ?? defaultStorageRoot(home);
  if (root === ':memory:') {
    throw new OpencodeStorageError('explicit-storage-paths',
      "cremator: ':memory:' is a test-only ledger pair, not a storage root", root);
  }
  if (!isAbsolute(root)) {
    throw new OpencodeStorageError('relative-root',
      `cremator: crematorStorageRoot must be an absolute path: ${root}`, root);
  }
  return { kind: 'durable', root };
}

function sessionIdProblem(sessionId: string): string | null {
  if (sessionId.length === 0) return 'is empty';
  if (sessionId === '.' || sessionId === '..') return 'is a traversal name';
  if (sessionId.includes('\0')) return 'contains a NUL byte';
  if (/[\\/:]/u.test(sessionId)) return 'contains a path separator or a drive colon';
  return null;
}

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u;

function verbatimSafe(id: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/u.test(id)
    && !id.endsWith('.')
    && !WINDOWS_DEVICE_NAME.test(id);
}

function sessionDirSegment(id: string): string {
  return verbatimSafe(id) ? id : `~${Buffer.from(id, 'utf8').toString('hex')}`;
}

export function sessionStorage(selection: StorageSelection, sessionId: string): StorageTarget {
  if (selection.kind === 'memory') {
    return Object.freeze({ kind: 'memory' as const, databasePath: ':memory:',
      blobRoot: ':memory:' });
  }
  const problem = sessionIdProblem(sessionId);
  if (problem !== null) {
    throw new OpencodeStorageError('invalid-session-id',
      `cremator: session id ${JSON.stringify(sessionId)} ${problem}`, sessionId);
  }
  const sessionDir = join(selection.root, 'sessions', sessionDirSegment(sessionId));
  return Object.freeze({
    kind: 'durable' as const,
    root: selection.root,
    sessionId,
    databasePath: join(sessionDir, 'ledger.sqlite'),
    blobRoot: join(sessionDir, 'blobs'),
  });
}

export async function openLedger(target: StorageTarget, clock: Clock): Promise<Ledger> {
  if (target.kind === 'memory') {
    return SqliteLedger.open({
      databasePath: target.databasePath, blobStore: new MemoryBlobStore(), clock,
    });
  }
  try {
    mkdirSync(dirname(target.databasePath), { recursive: true });
    mkdirSync(target.blobRoot, { recursive: true });
    return await SqliteLedger.open({
      databasePath: target.databasePath, blobStore: new FileBlobStore(target.blobRoot), clock,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new OpencodeStorageError('durable-open-failed',
      `cremator: cannot open the session ledger at ${target.databasePath}: ${reason}`,
      target.databasePath, { cause: error });
  }
}
