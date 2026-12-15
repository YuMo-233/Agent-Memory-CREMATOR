import {
  closeSync, existsSync, linkSync, openSync, readFileSync, readdirSync, readSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fsyncFile, syncDirectoryChain } from "./fs-durability.js";
import { hasCode, storageError } from "./integrity.js";
import { asRow, asRows } from "./rows.js";
import type { Row, SqlValue } from "./rows.js";
import {
  LEGACY_SCHEMA_VERSION, LEDGER_APPLICATION_ID, LEDGER_TABLES, PREVIOUS_SCHEMA_VERSION,
  SCHEMA_VERSION, initializeSchema,
} from "./schema.js";
import { LedgerError } from "./types.js";

export const LEGACY_BACKUP_SUFFIX = `.v${LEGACY_SCHEMA_VERSION}.bak`;
export const VERDICT_BACKUP_SUFFIX = `.v${PREVIOUS_SCHEMA_VERSION}.bak`;
export const MIGRATION_STAGING_SUFFIX = `.v${SCHEMA_VERSION}.tmp`;
export const MIGRATION_LOCK_SUFFIX = ".migration.lock";
const MIGRATION_LOCK_STALE_MS = 60_000;
const MIGRATION_LOCK_WAIT_MS = 5_000;
const MIGRATION_LOCK_RETRY_MS = 25;
const RETIRED_STAGING_SUFFIXES = [".v2.tmp"] as const;

const BACKUP_SUFFIXES: readonly (readonly [number, string])[] = [
  [LEGACY_SCHEMA_VERSION, LEGACY_BACKUP_SUFFIX],
  [PREVIOUS_SCHEMA_VERSION, VERDICT_BACKUP_SUFFIX],
];

const SQLITE_MAGIC = "SQLite format 3\u0000";
const HEADER_BYTES = 100;
const JOURNAL_SIDECARS = ["-wal", "-shm", "-journal"] as const;

const COLUMNS: readonly (readonly [string, readonly string[]])[] = [
  ["blobs", ["sha256", "byte_length", "created_at_ms"]],
  ["recalls", ["recall_id", "manifest_sha256", "created_at_ms"]],
  ["recall_parts", ["recall_id", "part_index", "source_node_id", "source_sha256",
    "source_byte_length", "blob_sha256"]],
  ["removed_spans", ["recall_id", "part_index", "span_index", "start_byte",
    "end_byte_exclusive", "slice_sha256"]],
  ["applications", ["intent_id", "session_id", "event_id", "base_revision", "phase",
    "application_sha256", "metadata_json", "created_at_ms"]],
  ["application_removals", ["intent_id", "rule_id", "removal_id", "recall_id",
    "operation_kind", "episode_id", "title"]],
  ["ledger_events", ["sequence", "event_key", "session_id", "intent_id", "kind",
    "at_ms", "payload_json"]],
];

export type MigrationStatus = "fresh" | "current" | "migrated" | "resumed";

export type MigrationStep = "staged" | "durable" | "retired" | "sidecars";

export interface LedgerFileOptions {
  readonly databasePath: string;
  readonly onStep?: (step: MigrationStep) => void;
}

export interface LedgerFileOutcome {
  readonly status: MigrationStatus;
  readonly backupPath: string | null;
  readonly rowsCopied: number;
}

interface Facts {
  readonly exists: boolean;
  readonly isDatabase: boolean;
  readonly version: number;
  readonly applicationId: number;
}

const ABSENT: Facts = { exists: false, isDatabase: false, version: 0, applicationId: 0 };

export function prepareLedgerFile(options: LedgerFileOptions): LedgerFileOutcome {
  if (options.databasePath === ":memory:") {
    return { status: "fresh", backupPath: null, rowsCopied: 0 };
  }
  const main = resolve(options.databasePath);
  try {
    const facts = inspect(main);
    if (!needsOwnerLock(main, facts)) {
      const plan = planFor(main, facts);
      if (plan.kind !== "resume" && plan.kind !== "rebuild") {
        return applyPlan(options, main, plan, false);
      }
    }
    const lock = acquireMigrationLock(main);
    try {
      return applyPlan(options, main, planFor(main, inspect(main)), true);
    } finally {
      releaseMigrationLock(lock);
    }
  } catch (error) {
    throw storageError(error, "Cannot prepare the trash backup file");
  }
}

function needsOwnerLock(main: string, facts: Facts): boolean {
  if (!facts.exists) return existingBackup(main) !== null;
  if (!facts.isDatabase) return false;
  if (facts.applicationId !== 0 && facts.applicationId !== LEDGER_APPLICATION_ID) return false;
  return facts.version !== SCHEMA_VERSION && facts.version !== 0;
}

type FilePlan =
  | { readonly kind: "fresh" }
  | { readonly kind: "current"; readonly backupPath: string | null }
  | { readonly kind: "resume"; readonly backup: string; readonly staged: string }
  | { readonly kind: "rebuild"; readonly backup: string }
  | { readonly kind: "refuse"; readonly error: LedgerError };

function planFor(main: string, facts: Facts): FilePlan {
  if (!facts.exists) {
    const backup = existingBackup(main);
    if (backup === null) return { kind: "fresh" };
    const staged = promotableStaging(main);
    if (staged === null) {
      return { kind: "refuse", error: new LedgerError("storage",
        `The trash backup is missing; ${backup} exists but no complete rebuild is staged`) };
    }
    return { kind: "resume", backup, staged };
  }
  if (!facts.isDatabase) {
    return { kind: "refuse", error: new LedgerError("unsupported-schema",
      `Not a SQLite database: ${main}`) };
  }
  if (facts.applicationId !== 0 && facts.applicationId !== LEDGER_APPLICATION_ID) {
    return { kind: "refuse", error: new LedgerError("unsupported-schema",
      `Database is not a CREMATOR trash backup (application id ${String(facts.applicationId)})`) };
  }
  if (facts.version === SCHEMA_VERSION || facts.version === 0) {
    return { kind: "current", backupPath: existingBackup(main) };
  }
  const backupSuffix = BACKUP_SUFFIXES.find(([version]) => version === facts.version)?.[1];
  if (backupSuffix === undefined) {
    return { kind: "refuse", error: new LedgerError("unsupported-schema",
      `Unsupported trash backup schema ${String(facts.version)}`) };
  }
  const backup = `${main}${backupSuffix}`;
  if (existsSync(backup)) {
    return { kind: "refuse", error: new LedgerError("unsupported-schema",
      `Refusing to re-read a version-${String(facts.version)} trash backup beside ${backup}`) };
  }
  return { kind: "rebuild", backup };
}

function applyPlan(
  options: LedgerFileOptions, main: string, plan: FilePlan, ownsLock: boolean,
): LedgerFileOutcome {
  switch (plan.kind) {
    case "refuse":
      throw plan.error;
    case "fresh":
      if (ownsLock) discardStaging(main);
      return { status: "fresh", backupPath: null, rowsCopied: 0 };
    case "current":
      if (ownsLock) discardStaging(main);
      return { status: "current", backupPath: plan.backupPath, rowsCopied: 0 };
    case "resume": {
      retireJournalSidecars(main, plan.backup);
      syncDirectoryChain(dirname(main));
      deleteStaleSidecars(main);
      promote(plan.staged, main);
      if (plan.staged !== `${main}${MIGRATION_STAGING_SUFFIX}`) {
        return { ...applyPlan(options, main, planFor(main, inspect(main)), true), status: "resumed" };
      }
      return { status: "resumed", backupPath: plan.backup, rowsCopied: 0 };
    }
    case "rebuild":
      discardStaging(main);
      return rebuild(main, plan.backup, `${main}${MIGRATION_STAGING_SUFFIX}`, options.onStep);
  }
}

function existingBackup(main: string): string | null {
  for (const [, suffix] of [...BACKUP_SUFFIXES].reverse()) {
    const path = `${main}${suffix}`;
    if (existsSync(path)) return path;
  }
  return null;
}

function promotableStaging(main: string): string | null {
  for (const path of stagingPaths(main)) {
    if (stagingVersion(path) !== null) return path;
  }
  return null;
}

function stagingPaths(main: string): readonly string[] {
  return [`${main}${MIGRATION_STAGING_SUFFIX}`,
    ...RETIRED_STAGING_SUFFIXES.map(suffix => `${main}${suffix}`)];
}

function rebuild(
  main: string, backup: string, staging: string, onStep?: (step: MigrationStep) => void,
): LedgerFileOutcome {
  const legacy = new DatabaseSync(main, { readOnly: true });
  let rows: ReadonlyMap<string, readonly Row[]>;
  try { rows = readLegacy(legacy); } finally { legacy.close(); }

  const staged = new DatabaseSync(staging);
  try {
    staged.exec("PRAGMA journal_mode = DELETE");
    staged.exec("PRAGMA synchronous = FULL");
    staged.exec("PRAGMA foreign_keys = ON");
    initializeSchema(staged);
    staged.exec("BEGIN IMMEDIATE");
    try {
      copyRows(staged, rows);
      verifyCounts(staged, rows);
      staged.exec("COMMIT");
    } catch (error) {
      staged.exec("ROLLBACK");
      throw error;
    }
    assertQuickCheck(staged, "Staged trash backup failed its integrity check");
  } finally { staged.close(); }
  onStep?.("staged");

  fsyncFile(staging);
  syncDirectoryChain(dirname(staging));
  onStep?.("durable");

  renameSync(main, backup);
  syncDirectoryChain(dirname(main));
  onStep?.("retired");
  retireJournalSidecars(main, backup);
  syncDirectoryChain(dirname(main));
  onStep?.("sidecars");
  deleteStaleSidecars(main);

  promote(staging, main);
  return { status: "migrated", backupPath: backup, rowsCopied: countRows(rows) };
}

function readLegacy(db: DatabaseSync): ReadonlyMap<string, readonly Row[]> {
  const tables = new Map<string, readonly Row[]>();
  for (const [table, columns] of COLUMNS) {
    tables.set(table, asRows(db.prepare(
      `SELECT ${columns.join(", ")} FROM ${table} ORDER BY rowid`).all(), table));
  }
  return tables;
}

function copyRows(db: DatabaseSync, rows: ReadonlyMap<string, readonly Row[]>): void {
  for (const [table, columns] of COLUMNS) {
    const values = rows.get(table) ?? [];
    if (values.length === 0) continue;
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(", ")})
      VALUES (${columns.map(() => "?").join(", ")})`);
    for (const row of values) insert.run(...columns.map(column => row[column] as SqlValue));
  }
}

function verifyCounts(db: DatabaseSync, rows: ReadonlyMap<string, readonly Row[]>): void {
  for (const [table] of COLUMNS) {
    const expected = rows.get(table)?.length ?? 0;
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get();
    const actual = row === undefined ? -1 : asRow(row, table)["n"];
    if (actual !== expected) {
      throw new LedgerError("storage", `Staged ${table} holds ${String(actual)} of ${expected} rows`);
    }
  }
}

function countRows(rows: ReadonlyMap<string, readonly Row[]>): number {
  let total = 0;
  for (const values of rows.values()) total += values.length;
  return total;
}

function promote(staging: string, main: string): void {
  renameSync(staging, main);
  syncDirectoryChain(dirname(main));
}

function assertQuickCheck(db: DatabaseSync, message: string): void {
  const check = db.prepare("PRAGMA quick_check").get();
  if (check === undefined || asRow(check, "quick_check")["quick_check"] !== "ok") {
    throw new LedgerError("storage", message);
  }
}

function stagingVersion(staging: string): number | null {
  if (!existsSync(staging)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(staging, { readOnly: true });
    const version = pragma(db, "user_version");
    if (version === null || (version !== SCHEMA_VERSION && version !== PREVIOUS_SCHEMA_VERSION)) {
      return null;
    }
    if (pragma(db, "application_id") !== LEDGER_APPLICATION_ID) return null;
    const tables = asRows(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all(), "sqlite_master")
      .map(row => row["name"]);
    if (!LEDGER_TABLES.every(table => tables.includes(table))) return null;
    assertQuickCheck(db, "Incomplete staged backup");
    return version;
  } catch {
    return null;
  } finally { db?.close(); }
}

function retireJournalSidecars(main: string, backup: string): void {
  for (const suffix of JOURNAL_SIDECARS) {
    const source = `${main}${suffix}`;
    if (!existsSync(source)) continue;
    const target = `${backup}${suffix}`;
    if (existsSync(target)) rmSync(source, { force: true });
    else renameSync(source, target);
  }
}

function deleteStaleSidecars(main: string): void {
  for (const suffix of JOURNAL_SIDECARS) rmSync(`${main}${suffix}`, { force: true });
}

function discardStaging(main: string): void {
  for (const path of stagingPaths(main)) {
    rmSync(path, { force: true });
    for (const suffix of JOURNAL_SIDECARS) rmSync(`${path}${suffix}`, { force: true });
  }
}

function pragma(db: DatabaseSync, name: string): number | null {
  const row = db.prepare(`PRAGMA ${name}`).get();
  const value = row === undefined ? undefined : asRow(row, name)[name];
  return typeof value === "number" ? value : null;
}

function inspect(path: string): Facts {
  if (!existsSync(path)) return ABSENT;
  if (statSync(path).size > 0 && readMagic(path) !== SQLITE_MAGIC) {
    return { exists: true, isDatabase: false, version: 0, applicationId: 0 };
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return {
      exists: true, isDatabase: true,
      version: pragma(db, "user_version") ?? 0,
      applicationId: pragma(db, "application_id") ?? 0,
    };
  } finally { db.close(); }
}

function readMagic(path: string): string | null {
  const buffer = Buffer.alloc(HEADER_BYTES);
  const fd = openSync(path, "r");
  let read = 0;
  try { read = readSync(fd, buffer, 0, HEADER_BYTES, 0); } finally { closeSync(fd); }
  return read < HEADER_BYTES ? "" : buffer.toString("latin1", 0, SQLITE_MAGIC.length);
}

interface HeldMigrationLock {
  readonly path: string;
  readonly token: string;
}

interface MigrationLockOwner {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

function acquireMigrationLock(main: string): HeldMigrationLock {
  const path = `${main}${MIGRATION_LOCK_SUFFIX}`;
  const token = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + MIGRATION_LOCK_WAIT_MS;
  sweepStaleClaims(path);
  let steals = 0;
  for (;;) {
    const claim = `${path}.claim-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
    try {
      try {
        writeFileSync(claim,
          JSON.stringify({ pid: process.pid, atMs: Date.now(), token } satisfies MigrationLockOwner));
        linkSync(claim, path);
      } finally { rmSync(claim, { force: true }); }
      return { path, token };
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const owner = readMigrationLockOwner(path);
      if (migrationLockIsStale(path, owner) && steals < 1) {
        breakStaleMigrationLock(path);
        steals++;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LedgerError("storage",
          `Trash backup migration is already in progress: ${path}` +
          (owner === null ? "" : ` (pid ${String(owner.pid)})`));
      }
      sleepSync(Math.min(MIGRATION_LOCK_RETRY_MS, remaining));
    }
  }
}

function sweepStaleClaims(path: string): void {
  const dir = dirname(path);
  const prefix = `${basename(path)}.claim-`;
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const claim = join(dir, entry.name);
    try {
      if (Date.now() - statSync(claim).mtimeMs <= MIGRATION_LOCK_STALE_MS) continue;
      rmSync(claim, { force: true });
    } catch {  }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function releaseMigrationLock(lock: HeldMigrationLock): void {
  try {
    const owner = readMigrationLockOwner(lock.path);
    if (owner === null || owner.token !== lock.token) return;
    unlinkSync(lock.path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw storageError(error, "Cannot release trash backup migration lock");
    }
  }
}

function readMigrationLockOwner(path: string): MigrationLockOwner | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null ||
        !("pid" in raw) || typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) ||
        !("atMs" in raw) || typeof raw.atMs !== "number" || !Number.isFinite(raw.atMs) ||
        !("token" in raw) || typeof raw.token !== "string") return null;
    return { pid: raw.pid, atMs: raw.atMs, token: raw.token };
  } catch { return null; }
}

function migrationLockIsStale(path: string, owner: MigrationLockOwner | null): boolean {
  if (owner === null) return true;
  return !processExists(owner.pid) || Date.now() - owner.atMs > MIGRATION_LOCK_STALE_MS;
}

export function breakStaleMigrationLock(path: string, onTombstoned?: () => void): void {
  const tombstone = `${path}.stale-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
  try { renameSync(path, tombstone); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  onTombstoned?.();
  const moved = readMigrationLockOwner(tombstone);
  if (migrationLockIsStale(tombstone, moved)) {
    rmSync(tombstone, { force: true });
    return;
  }
  try { linkSync(tombstone, path); }
  catch {  }
  rmSync(tombstone, { force: true });
}

function processExists(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return hasCode(error, "EPERM"); }
}
