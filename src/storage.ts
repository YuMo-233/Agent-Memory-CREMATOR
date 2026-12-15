import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FileBlobStore, MemoryBlobStore, SqliteLedger } from '@cremator/core';
import type { Clock, Ledger } from '@cremator/core';

export interface RacoonsStorageOptions {
  readonly root?: string;
  readonly databasePath?: string;
  readonly blobRoot?: string;
}

export interface ResolvedRacoonsStorage {
  readonly databasePath: string;
  readonly blobRoot: string;
  readonly root?: string;
}

export type RacoonsStorageErrorCode =
  | 'relative-root'
  | 'explicit-storage-paths'
  | 'invalid-session-id'
  | 'unresolved-session'
  | 'durable-open-failed'
  | 'open-retrying';

export class RacoonsStorageError extends Error {
  readonly code: RacoonsStorageErrorCode;
  readonly path: string | null;

  constructor(code: RacoonsStorageErrorCode, message: string, path: string | null = null,
    options?: ErrorOptions) {
    super(message, options);
    this.name = 'RacoonsStorageError';
    this.code = code;
    this.path = path;
  }
}

export const STORAGE_OPEN_ATTEMPTS = 2;

export class RacoonsStorageRetryError extends RacoonsStorageError {
  readonly sessionId: string;
  readonly attempt: number;

  constructor(sessionId: string, attempt: number, failure: {
    readonly code: string; readonly path: string | null; readonly message: string;
  }) {
    super('open-retrying', `racoons: the durable backup for session ${sessionId} did not open`
      + ` (attempt ${String(attempt)} of ${String(STORAGE_OPEN_ATTEMPTS)});`
      + ` retrying at the next step boundary: ${failure.message}`, failure.path);
    this.name = 'RacoonsStorageRetryError';
    this.sessionId = sessionId;
    this.attempt = attempt;
  }
}

export const SESSION_PLACEHOLDER = '<sessionId>';

export const CREMATOR_STORAGE_DIRECTORY = 'cremator-v2';

function sessionsUnder(root: string): string {
  return join(root, 'sessions');
}

const MEMORY_STORAGE: ResolvedRacoonsStorage = Object.freeze({
  databasePath: ':memory:', blobRoot: ':memory:',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function defaultStorageRoot(env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()): string {
  const configured = env['DSH_HOME'];
  const raw = typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim() : join(home, '.dsh');
  const dshHome = isAbsolute(raw) ? raw : join(home, raw);
  return join(dshHome, 'storages', CREMATOR_STORAGE_DIRECTORY);
}

export function resolveStorage(raw: RacoonsStorageOptions | undefined,
  root?: string): ResolvedRacoonsStorage {
  const storage: RacoonsStorageOptions = isRecord(raw) ? raw : {};
  const databasePath = typeof storage.databasePath === 'string' ? storage.databasePath : undefined;
  const blobRoot = typeof storage.blobRoot === 'string' ? storage.blobRoot : undefined;
  if (databasePath === ':memory:') {
    if (blobRoot !== undefined && blobRoot !== ':memory:') {
      throw new RacoonsStorageError('explicit-storage-paths',
        "cremator: ':memory:' keeps blobs in memory; an explicit blobRoot would split the pair",
        blobRoot);
    }
    return MEMORY_STORAGE;
  }
  if (databasePath !== undefined) {
    throw new RacoonsStorageError('explicit-storage-paths',
      'cremator: an explicit databasePath would be one backup shared by every session; '
      + 'pass a storage root and each session derives its own backup there '
      + "(use ':memory:' for tests)", databasePath);
  }
  if (blobRoot !== undefined) {
    throw new RacoonsStorageError('explicit-storage-paths',
      'cremator: an explicit blobRoot would be one blob store shared by every session; '
      + 'pass a storage root and each session derives its own blobs there', blobRoot);
  }
  const configuredRoot = typeof storage.root === 'string' ? storage.root : root;
  if (configuredRoot === undefined) return MEMORY_STORAGE;
  if (!isAbsolute(configuredRoot)) {
    throw new RacoonsStorageError('relative-root',
      `racoons: crematorStorageRoot must be an absolute path: ${configuredRoot}`, configuredRoot);
  }
  const sessionDir = join(sessionsUnder(configuredRoot), SESSION_PLACEHOLDER);
  return Object.freeze({
    databasePath: join(sessionDir, 'ledger.sqlite'),
    blobRoot: join(sessionDir, 'blobs'),
    root: configuredRoot,
  });
}

export function normalizeMountRoot(root: string): string {
  const lexical = resolve(withoutExtendedPrefix(root));
  const trimmed = process.platform === 'win32' ? trimWindowsTrailing(lexical) : lexical;
  return canonicalRootDirectory(trimmed);
}

function withoutExtendedPrefix(root: string): string {
  if (process.platform !== 'win32') return root;
  if (root.startsWith('\\\\?\\UNC\\')) return `\\\\${root.slice('\\\\?\\UNC\\'.length)}`;
  if (root.startsWith('\\\\?\\')) return root.slice('\\\\?\\'.length);
  return root;
}

function trimWindowsTrailing(resolvedPath: string): string {
  const parsed = parse(resolvedPath);
  const rest = resolvedPath.slice(parsed.root.length);
  if (rest.length === 0) return resolvedPath;
  const parts = rest.split(/[\\/]+/u).map(part => part.replace(/[. ]+$/u, ''))
    .filter(part => part.length > 0);
  return parts.length === 0 ? parsed.root : join(parsed.root, ...parts);
}

function canonicalRootDirectory(lexical: string): string {
  const missing: string[] = [];
  let current = lexical;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      const canonical = missing.length === 0 ? real : join(real, ...missing);
      return rootFoldsCase(real) ? canonical.toLowerCase() : canonical;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return process.platform === 'win32' ? lexical.toLowerCase() : lexical;
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function rootFoldsCase(real: string): boolean {
  let current = real;
  for (;;) {
    const parent = dirname(current);
    const name = basename(current);
    const flipped = name.replace(/[a-z]/giu, letter => (letter === letter.toUpperCase()
      ? letter.toLowerCase() : letter.toUpperCase()));
    if (parent !== current && flipped !== name) {
      try { return sameEntryIdentity(current, join(parent, flipped)); }
      catch { return false; }
    }
    if (parent === current) return process.platform === 'win32';
    current = parent;
  }
}

function sameEntryIdentity(left: string, right: string): boolean {
  const a = statSync(left, { bigint: true });
  const b = statSync(right, { bigint: true });
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function sessionDirName(sessionId: string): string {
  const safeVerbatim = /^[a-z0-9][a-z0-9._-]*$/u.test(sessionId)
    && !sessionId.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u.test(sessionId);
  return safeVerbatim ? sessionId : `~${Buffer.from(sessionId, 'utf8').toString('hex')}`;
}

export function resolveSessionStorage(root: string, sessionId: string): ResolvedRacoonsStorage {
  if (sessionId === '' || sessionId === '.' || sessionId === '..'
    || /[\\/:]/u.test(sessionId) || sessionId.includes('\0')) {
    throw new RacoonsStorageError('invalid-session-id',
      `racoons: session id is not a safe directory name: ${JSON.stringify(sessionId)}`, sessionId);
  }
  const sessionDir = join(sessionsUnder(root), sessionDirName(sessionId));
  return Object.freeze({
    databasePath: join(sessionDir, 'ledger.sqlite'),
    blobRoot: join(sessionDir, 'blobs'),
  });
}

export async function openLedger(storage: ResolvedRacoonsStorage, clock: Clock): Promise<Ledger> {
  if (storage.databasePath === ':memory:') {
    return SqliteLedger.open({
      databasePath: storage.databasePath, blobStore: new MemoryBlobStore(), clock,
    });
  }
  if (storage.root !== undefined) {
    throw new RacoonsStorageError('unresolved-session',
      `racoons: storage plan for ${storage.root} must be refined per session before opening`,
      storage.root);
  }
  try {
    mkdirSync(dirname(storage.databasePath), { recursive: true });
    mkdirSync(storage.blobRoot, { recursive: true });
    return await SqliteLedger.open({
      databasePath: storage.databasePath, blobStore: new FileBlobStore(storage.blobRoot), clock,
    });
  } catch (error) {
    if (error instanceof RacoonsStorageError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new RacoonsStorageError('durable-open-failed',
      `racoons: cannot open the durable backup at ${storage.databasePath}: ${reason}`,
      storage.databasePath, { cause: error });
  }
}

const SESSION_LOCK_TIMEOUT_MS = 5000;

export type SessionLockResult<T> =
  | { readonly ran: true; readonly value: T }
  | { readonly ran: false; readonly error: unknown };

export function withSessionLedgerLock<T>(storage: ResolvedRacoonsStorage, section: () => T):
  SessionLockResult<T> {
  const databasePath = storage.databasePath;
  if (databasePath === ':memory:' || !existsSync(databasePath)) {
    return { ran: true, value: section() };
  }
  let db: DatabaseSync;
  try { db = new DatabaseSync(databasePath); }
  catch (error) { return { ran: false, error }; }
  try {
    db.exec(`PRAGMA busy_timeout = ${String(SESSION_LOCK_TIMEOUT_MS)}`);
    db.exec('BEGIN IMMEDIATE');
    const value = section();
    db.exec('COMMIT');
    return { ran: true, value };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {  }
    return { ran: false, error };
  } finally {
    try { db.close(); } catch {  }
  }
}
