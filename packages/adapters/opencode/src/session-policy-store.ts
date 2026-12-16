import { constants, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { StorageSelection, StorageTarget } from './storage.js';
import {
  EMPTY_SESSION_POLICY, parseStoredPolicy, parseStoredPolicyResult, serializeSessionPolicy,
  type OpencodeSessionPolicy,
} from './tier-policy.js';

export const SESSION_POLICY_FILE = 'policy.json';

export const ALL_SESSIONS_DEFAULTS_FILE = 'defaults.json';

export function allSessionsDefaultsPath(selection: StorageSelection): string | null {
  return selection.kind === 'durable' ? join(selection.root, ALL_SESSIONS_DEFAULTS_FILE) : null;
}

export function sessionPolicyPath(target: StorageTarget): string | null {
  return target.kind === 'durable' ? join(dirname(target.databasePath), SESSION_POLICY_FILE) : null;
}

export function sessionPolicyTarget(target: StorageTarget, sessionId: string): StorageTarget {
  if (target.kind !== 'memory') return target;
  return Object.freeze({ ...target, databasePath: `${target.databasePath}#${sessionId}` });
}

interface CachedPolicy {
  readonly mtimeMs: number;
  readonly policy: OpencodeSessionPolicy;
}

export class PolicyFileUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyFileUnreadable';
  }
}

type PolicyFileState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'readable'; readonly policy: OpencodeSessionPolicy }
  | { readonly kind: 'unreadable'; readonly reason: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readPolicyFileState(path: string): PolicyFileState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', reason: `the file cannot be read (${messageOf(error)})` };
  }
  const parsed = parseStoredPolicyResult(text);
  return parsed.ok
    ? { kind: 'readable', policy: parsed.policy }
    : { kind: 'unreadable', reason: parsed.reason };
}

function unreadableAsidePath(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  return `${path}.unreadable-${stamp}`;
}

function keepUnreadableCopy(path: string): string {
  const aside = unreadableAsidePath(path);
  try {
    copyFileSync(path, aside, constants.COPYFILE_EXCL);
    return aside;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
    const unique = `${aside}-${randomUUID().slice(0, 8)}`;
    copyFileSync(path, unique, constants.COPYFILE_EXCL);
    return unique;
  }
}

function refuseUnreadable(path: string, reason: string): never {
  let aside: string | null = null;
  let copyFailure: string | null = null;
  try {
    aside = keepUnreadableCopy(path);
  } catch (error) {
    copyFailure = messageOf(error);
  }
  throw new PolicyFileUnreadable(
    `refusing to save over unreadable ${basename(path)}: ${reason}; `
    + (aside === null
      ? `the copy could not be written (${copyFailure ?? 'unknown error'})`
      : `a copy was kept at ${aside}`));
}

export class OpencodeSessionPolicyStore {
  private readonly cached = new Map<string, CachedPolicy>();
  private readonly memory = new Map<string, OpencodeSessionPolicy>();

  isDurable(target: StorageTarget): boolean {
    return sessionPolicyPath(target) !== null;
  }

  read(target: StorageTarget): OpencodeSessionPolicy {
    const path = sessionPolicyPath(target);
    if (path === null) return this.memory.get(target.databasePath) ?? EMPTY_SESSION_POLICY;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cached.delete(path);
      return EMPTY_SESSION_POLICY;
    }
    const hit = this.cached.get(path);
    if (hit !== undefined && hit.mtimeMs === mtimeMs) return hit.policy;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return EMPTY_SESSION_POLICY;
    }
    const policy = parseStoredPolicy(text);
    this.cached.set(path, { mtimeMs, policy });
    return policy;
  }

  write(target: StorageTarget, policy: OpencodeSessionPolicy): void {
    const path = sessionPolicyPath(target);
    if (path === null) {
      this.memory.set(target.databasePath, policy);
      return;
    }
    const existing = readPolicyFileState(path);
    if (existing.kind === 'unreadable') refuseUnreadable(path, existing.reason);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, serializeSessionPolicy(policy), 'utf8');
    renameSync(temporary, path);
    this.cached.delete(path);
  }

  clear(target: StorageTarget): void {
    const path = sessionPolicyPath(target);
    if (path === null) {
      this.memory.delete(target.databasePath);
      return;
    }
    rmSync(path, { force: true });
    this.cached.delete(path);
  }
}

export class OpencodePolicyDefaultsStore {
  private cached: CachedPolicy | null = null;
  private memory: OpencodeSessionPolicy = EMPTY_SESSION_POLICY;

  read(selection: StorageSelection): OpencodeSessionPolicy {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) return this.memory;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cached = null;
      return EMPTY_SESSION_POLICY;
    }
    const hit = this.cached;
    if (hit !== null && hit.mtimeMs === mtimeMs) return hit.policy;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return EMPTY_SESSION_POLICY;
    }
    const policy = parseStoredPolicy(text);
    this.cached = { mtimeMs, policy };
    return policy;
  }

  write(selection: StorageSelection, policy: OpencodeSessionPolicy): void {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) {
      this.memory = policy;
      return;
    }
    const existing = readPolicyFileState(path);
    if (existing.kind === 'unreadable') refuseUnreadable(path, existing.reason);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, serializeSessionPolicy(policy), 'utf8');
    renameSync(temporary, path);
    this.cached = null;
  }

  clear(selection: StorageSelection): void {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) {
      this.memory = EMPTY_SESSION_POLICY;
      return;
    }
    rmSync(path, { force: true });
    this.cached = null;
  }
}
