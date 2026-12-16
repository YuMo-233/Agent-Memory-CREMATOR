import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { FileBlobStore } from "../src/ledger/file-blob-store.js";
import { MemoryBlobStore } from "../src/ledger/memory-blob-store.js";
import type { RecallRecord } from "../src/ledger/manifest.js";
import { SCHEMA_VERSION, initializeSchema } from "../src/ledger/schema.js";
import { SqliteLedger } from "../src/ledger/sqlite-ledger.js";
import { LedgerError } from "../src/ledger/types.js";
import type { ApplyReceipt, ArchiveRecord, LedgerEntry } from "../src/ledger/types.js";
import { applicationFixture, bytes, recallFixture } from "./ledger-fixtures.js";
import type { BlobStore } from "../src/ledger/blob-store.js";

const clock = { nowMs: () => 100 };
const code = (expected: string) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected;

async function collect(ledger: SqliteLedger, sessionId = "session-1"): Promise<LedgerEntry[]> {
  const result: LedgerEntry[] = [];
  for await (const entry of ledger.events(sessionId)) result.push(entry);
  return result;
}

function holdWriteLock(databasePath: string): Promise<ChildProcess> {
  const holder = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.env.CREMATOR_LEDGER_DB);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked\\n");
      setTimeout(() => { try { db.exec("COMMIT"); } finally { db.close(); } },
        Number(process.env.CREMATOR_HOLD_MS));
    } catch (error) {
      process.stderr.write(String(error));
      process.exit(1);
    }
  `;
  return new Promise<ChildProcess>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", holder], {
      env: { ...process.env, CREMATOR_LEDGER_DB: databasePath, CREMATOR_HOLD_MS: "400" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    child.on("error", reject);
    child.stdout?.on("data", chunk => {
      if (String(chunk).includes("locked")) resolve(child);
    });
    child.on("exit", exitCode => reject(
      new Error(`write-lock holder exited early (${String(exitCode)})`)));
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

function kinded(archive: ArchiveRecord, operationKind: string): ArchiveRecord {
  return { ...archive, operationKind } as unknown as ArchiveRecord;
}

const CORRUPTION_ROWS: readonly { name: string; hash: (recall: RecallRecord) => string }[] = [
  { name: "a corrupted later body", hash: recall => recall.parts[1]!.source.sha256 },
  { name: "a corrupted manifest", hash: recall => recall.manifestSha256 },
];

test("recall returns the exact original bytes and refuses every corruption", async () => {
  const memory = new MemoryBlobStore();
  let corruptHash: string | undefined;
  const store: BlobStore = {
    put: body => memory.put(body),
    get: async hash => {
      const body = await memory.get(hash);
      return hash === corruptHash ? new Uint8Array([0, 1, 2]) : body;
    },
  };
  const ledger = await SqliteLedger.open({ databasePath: ":memory:", blobStore: store, clock });
  try {
    const original = [bytes("first\r\n"), new Uint8Array(),
      bytes("\uFEFF第二部分"), new Uint8Array([0, 255, 13, 10, 195, 169])];
    const recall = await recallFixture(original);
    await ledger.prepare(await applicationFixture(recall));

    const result = await ledger.recall(recall.id);
    assert.deepEqual(result, recall, "row: the whole record is the one that was prepared");
    assert.deepEqual(result.parts.map(part => part.bytes), original,
      "row: parts come back in order, byte-exact, with no invented separator");
    assert.deepEqual(result.parts.map(part => part.source.nodeId),
      ["node-0", "node-1", "node-2", "node-3"], "row: part order follows the manifest");
    assert.equal(result.parts.reduce((sum, part) => sum + part.bytes.length, 0),
      original.reduce((sum, part) => sum + part.length, 0), "row: the total length is unchanged");

    result.parts[0]?.bytes.fill(0);
    assert.deepEqual(await ledger.recall(recall.id), recall,
      "row: a caller zeroing a returned body does not reach the store");

    for (const row of CORRUPTION_ROWS) {
      corruptHash = row.hash(recall);
      await assert.rejects(ledger.recall(recall.id), code("hash-mismatch"), `row: ${row.name}`);
    }
    corruptHash = undefined;
    assert.deepEqual(await ledger.recall(recall.id), recall, "row: a clean store recalls again");
    await assert.rejects(ledger.recall(`recall:sha256:${"0".repeat(64)}`), code("not-found"),
      "row: an unknown recall id is not-found");
  } finally { await ledger.close(); }
});

test("a recall id is read in each of its three stated spellings (ISSUE-1245)", async () => {
  const ledger = await SqliteLedger.open({ databasePath: ":memory:",
    blobStore: new MemoryBlobStore(), clock });
  try {
    const recall = await recallFixture([bytes("first\n"), bytes("second\n")]);
    await ledger.prepare(await applicationFixture(recall));
    const hex = recall.id.slice("recall:sha256:".length);
    for (const stated of [recall.id, `sha256:${hex}`, hex]) {
      assert.deepEqual(await ledger.recall(stated), recall,
        `the stated id \`${stated}\` names the same archive`);
    }
    await assert.rejects(ledger.recall(`sha256:${hex.toUpperCase()}`), code("not-found"),
      "uppercase hex is still refused");
  } finally { await ledger.close(); }
});

test("a version stamped between the read and the lock is refused by name", () => {
  const dir = mkdtempSync(join(tmpdir(), "cremator-schema-change-"));
  const databasePath = join(dir, "ledger.sqlite");
  const db = new DatabaseSync(databasePath);
  try {
    const exec = db.exec.bind(db);
    let raced = false;
    db.exec = (sql: string): void => {
      if (!raced && sql === "BEGIN IMMEDIATE") {
        raced = true;
        const other = new DatabaseSync(databasePath);
        try { other.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION - 1)}`); }
        finally { other.close(); }
      }
      exec(sql);
    };

    assert.throws(() => initializeSchema(db),
      (error: unknown) => error instanceof LedgerError && error.code === "unsupported-schema"
        && /schema changed from 0 to 2/u.test(error.message),
      "the change seen inside the transaction is refused by name");
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION - 1,
      "the refused open stamps nothing over the other build's version");
    const tables = db.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.n;
    assert.equal(tables, 0, "the refused open created nothing (the rollback removed it)");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("prepare is idempotent, persists every admitted kind, and refuses an unadmitted one before a write", async () => {
  const root = mkdtempSync(join(tmpdir(), "racoons-kinds-"));
  const databasePath = join(root, "ledger.sqlite");
  const fileStore = new FileBlobStore(join(root, "blobs"));
  let writes = 0;
  const counted: BlobStore = {
    put: async body => { writes++; return fileStore.put(body); },
    get: hash => fileStore.get(hash),
  };
  let now = 100;
  const ledger = await SqliteLedger.open({ databasePath, blobStore: counted,
    clock: { nowMs: () => now } });
  try {
    const application = await applicationFixture(await recallFixture([bytes("a"), bytes("b")]));
    const base = application.archives[0];
    assert.ok(base);

    await assert.rejects(ledger.prepare({ ...application, archives: [kinded(base, "bogus")] }),
      (error: unknown) => error instanceof LedgerError && error.code === "hash-mismatch" &&
        /Unsupported operation kind/.test(error.message),
      "row: a kind the CHECK does not admit");
    assert.equal(writes, 0, "row: a refused kind publishes no blob");
    assert.deepEqual(await collect(ledger), [], "row: a refused kind appends no event");

    const archives = [
      kinded({ ...base, ruleId: "verdict", removalId: "removal-verdict" }, "verdict"),
      kinded({ ...base, ruleId: "stale-read", removalId: "removal-proof" }, "proof"),
      kinded({ ...base, ruleId: "forget", removalId: "removal-forget" }, "forget"),
      { ...base, removalId: "removal-second" },
    ];
    const intent = await ledger.prepare({ ...application, archives });
    now = 200;
    assert.deepEqual(await ledger.prepare({ ...application, archives }), intent,
      "row: an identical prepare is idempotent even after the clock advances");
    assert.deepEqual(await ledger.prepare({ ...application, archives: [...archives].reverse() }), intent,
      "row: archive order is not part of the intent");
    assert.equal((await collect(ledger)).length, 1, "row: idempotent prepares append one event");
    await assert.rejects(ledger.prepare({ ...application, baseRevision: "different", archives }),
      code("idempotency-conflict"), "row: a changed base revision conflicts");
    await assert.rejects(ledger.prepare({ ...application,
      archives: archives.map(archive => ({ ...archive, title: "Changed immutable title" })) }),
    code("idempotency-conflict"), "row: a changed immutable title conflicts");
    assert.equal((await collect(ledger)).length, 1, "row: a refused prepare appends no event");
    assert.deepEqual(await ledger.recall(base.recall.id), base.recall,
      "row: one recall serves every removal that names it");
  } finally { await ledger.close(); }

  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare(`SELECT operation_kind AS kind FROM application_removals
      ORDER BY rowid`).all().map(row => row["kind"]), ["verdict", "proof", "forget", "cap"],
    "row: every admitted kind sits in the durable file");
    assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], SCHEMA_VERSION,
      "row: the file carries the current schema version");
  } finally { db.close(); }
  rmSync(root, { recursive: true, force: true });
});

test("append waits for a concurrent writer instead of faulting on the first lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "racoons-busy-"));
  const databasePath = join(root, "ledger.sqlite");
  const ledger = await SqliteLedger.open({ databasePath, blobStore: new MemoryBlobStore(), clock });
  const child = await holdWriteLock(databasePath);
  try {
    const startedAt = Date.now();
    const entry = await ledger.append({ kind: "validation", sessionId: "session-1",
      eventKey: "in-lock", atMs: 100, eventId: "event-in-lock", ok: true, issues: [] });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(entry.event.eventKey, "in-lock",
      "row: busy append — the append completes after the other writer commits");
    assert.ok(elapsedMs >= 100,
      `row: busy append — the append waited for the concurrent writer (${String(elapsedMs)} ms)`);
    assert.deepEqual((await collect(ledger)).map(item => item.event.eventKey), ["in-lock"],
      "row: busy append — the event is durable after the wait");
  } finally {
    await stopChild(child);
    await ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

runSuite("packages/core/test/sqlite-ledger.test.ts");

