import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Bytes, Sha256 } from "../types/identity.js";
import { sha256 } from "../util/hash.js";
import type { BlobStore } from "./blob-store.js";
import { syncDirectoryChain } from "./fs-durability.js";
import { assertHash, hasCode, storageError, verifyBytes } from "./integrity.js";
import { LedgerError } from "./types.js";

export type BlobPutStep = "locked" | "cleanup";

export interface FileBlobStoreOptions {
  readonly onStep?: (step: BlobPutStep) => void;
}

export class FileBlobStore implements BlobStore {
  readonly #root: string;
  readonly #onStep: ((step: BlobPutStep) => void) | undefined;

  constructor(rootPath: string, options: FileBlobStoreOptions = {}) {
    this.#root = resolve(rootPath);
    this.#onStep = options.onStep;
  }

  async put(bytes: Bytes): Promise<Sha256> {
    const copy = new Uint8Array(bytes);
    const hash = await sha256(copy);
    const target = this.#path(hash);
    const temporaryRoot = join(this.#root, "temporary");
    let staging: string | undefined;
    let unpublished: string | undefined;
    let lock: string | undefined;
    let lockToken: string | undefined;
    const lockPath = join(temporaryRoot, `${hash}.lock`);
    let failure: LedgerError | undefined;
    try {
      mkdirSync(dirname(target), { recursive: true });
      mkdirSync(temporaryRoot, { recursive: true });
      sweepCrashedStaging(temporaryRoot);
      if (existsSync(target)) {
        await this.#acceptExisting(hash, copy.byteLength);
        return hash;
      }
      staging = mkdtempSync(join(temporaryRoot, "publish-"));
      unpublished = join(staging, "body");
      const fd = openSync(unpublished, "wx");
      try {
        writeFileSync(fd, copy);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
        const claim = mkdtempSync(join(temporaryRoot, "claim-"));
        try {
          const token = recordLockOwner(claim);
          renameSync(claim, lockPath);
          lock = lockPath;
          lockToken = token;
          break;
        } catch (error) {
          try { rmSync(claim, { recursive: true, force: true }); }
          catch {  }
          const held = lockPathHeld(error, lockPath);
          if (!held && !hasCode(error, "EPERM")) throw error;
          if (existsSync(target)) {
            await this.#acceptExisting(hash, copy.byteLength);
            return hash;
          }
          if (held) breakStaleLock(lockPath);
          await new Promise<void>(done => setTimeout(done, LOCK_RETRY_MS));
        }
      }
      if (lock === undefined || lockToken === undefined) {
        const owner = readLockOwner(lockPath);
        throw new LedgerError("storage",
          `Blob publication locked: ${hash} (lock ${lockPath}${owner === null ? "" : `, pid ${String(owner.pid)}`})`);
      }
      this.#onStep?.("locked");
      if (existsSync(target)) {
        await this.#acceptExisting(hash, copy.byteLength);
        return hash;
      }
      renameSync(unpublished, target);
      unpublished = undefined;
      syncDirectoryChain(dirname(target));
      return hash;
    } catch (error) {
      failure = storageError(error, `Cannot publish blob ${hash}`);
      throw failure;
    } finally {
      const cleanupFailure = this.#cleanup(lock, lockToken, unpublished, staging);
      if (failure === undefined && cleanupFailure !== undefined) throw cleanupFailure;
    }
  }

  #cleanup(
    lock: string | undefined, lockToken: string | undefined,
    unpublished: string | undefined, staging: string | undefined,
  ): LedgerError | undefined {
    let first: LedgerError | undefined;
    const attempt = (clean: () => void): void => {
      try { clean(); }
      catch (error) { first ??= storageError(error, "Cannot clean unpublished blob files"); }
    };
    attempt(() => {
      this.#onStep?.("cleanup");
      if (lock !== undefined && lockToken !== undefined) releaseLock(lock, lockToken);
    });
    attempt(() => { if (unpublished !== undefined && existsSync(unpublished)) unlinkSync(unpublished); });
    attempt(() => { if (staging !== undefined) rmdirSync(staging); });
    return first;
  }

  async get(hash: Sha256): Promise<Bytes> {
    assertHash(hash);
    try {
      const bytes = new Uint8Array(readFileSync(this.#path(hash)));
      await verifyBytes(bytes, hash);
      return bytes;
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        throw new LedgerError("not-found", `Missing blob ${hash}`, { cause: error });
      }
      throw storageError(error, `Cannot read blob ${hash}`);
    }
  }

  #path(hash: Sha256): string {
    assertHash(hash);
    return join(this.#root, "sha256", hash.slice(0, 2), hash.slice(2));
  }

  async #acceptExisting(hash: Sha256, length: number): Promise<void> {
    await verifyBytes(await this.get(hash), hash, length);
    syncDirectoryChain(dirname(this.#path(hash)));
  }
}

const LOCK_ATTEMPTS = 200;
const LOCK_RETRY_MS = 10;
const LOCK_STALE_MS = 60_000;
const LOCK_OWNER_FILE = "owner.json";

function sweepCrashedStaging(temporaryRoot: string): void {
  let entries: Dirent[];
  try { entries = readdirSync(temporaryRoot, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() ||
        !(entry.name.startsWith("publish-") || entry.name.startsWith("claim-"))) continue;
    const path = join(temporaryRoot, entry.name);
    try {
      if (Date.now() - statSync(path).mtimeMs <= LOCK_STALE_MS) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {  }
  }
}

interface LockOwner {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

function recordLockOwner(lockPath: string): string {
  const token = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(join(lockPath, LOCK_OWNER_FILE),
    JSON.stringify({ pid: process.pid, atMs: Date.now(), token } satisfies LockOwner));
  return token;
}

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(lockPath, LOCK_OWNER_FILE), "utf8"));
    if (typeof raw !== "object" || raw === null ||
        !("pid" in raw) || typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) ||
        !("atMs" in raw) || typeof raw.atMs !== "number" || !Number.isFinite(raw.atMs) ||
        !("token" in raw) || typeof raw.token !== "string") return null;
    return { pid: raw.pid, atMs: raw.atMs, token: raw.token };
  } catch { return null; }
}

function lockPathHeld(error: unknown, lockPath: string): boolean {
  if (hasCode(error, "EEXIST") || hasCode(error, "ENOTEMPTY")) return true;
  return hasCode(error, "EPERM") && existsSync(lockPath);
}

function breakStaleLock(lockPath: string): void {
  const owner = readLockOwner(lockPath);
  if (owner !== null && isProcessAlive(owner.pid) && Date.now() - owner.atMs <= LOCK_STALE_MS) return;
  const tombstone = `${lockPath}.stale-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  try { renameSync(lockPath, tombstone); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  const moved = readLockOwner(tombstone);
  const movedLive = moved !== null && isProcessAlive(moved.pid) && Date.now() - moved.atMs <= LOCK_STALE_MS;
  if (!movedLive) {
    rmSync(tombstone, { recursive: true, force: true });
    return;
  }
  try { renameSync(tombstone, lockPath); }
  catch { rmSync(tombstone, { recursive: true, force: true }); }
}

function releaseLock(lockPath: string, token: string): void {
  const owner = readLockOwner(lockPath);
  if (owner === null || owner.token !== token) return;
  rmSync(lockPath, { recursive: true, force: true });
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return hasCode(error, "EPERM"); }
}
