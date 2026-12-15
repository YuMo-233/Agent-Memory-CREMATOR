import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { MemoryBlobStore } from "../src/ledger/memory-blob-store.js";
import { SqliteLedger } from "../src/ledger/sqlite-ledger.js";
import { LedgerError } from "../src/ledger/types.js";
import type { LedgerEntry, LedgerEvent } from "../src/ledger/types.js";


const clock = { nowMs: () => 100 };
const code = (expected: string) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected;

async function open(): Promise<SqliteLedger> {
  return SqliteLedger.open({
    databasePath: ":memory:", blobStore: new MemoryBlobStore(), clock,
  });
}

const validationRow = (eventKey: string, eventId: string, atMs: number): LedgerEvent => ({
  kind: "validation", sessionId: "session-1", eventKey, atMs, eventId, ok: true, issues: [],
});

async function collect(ledger: SqliteLedger, sessionId = "session-1"): Promise<LedgerEntry[]> {
  const entries: LedgerEntry[] = [];
  for await (const entry of ledger.events(sessionId)) entries.push(entry);
  return entries;
}

test("the same event facts at different local sequences re-land idempotently", async () => {
  const a = await open();
  const b = await open();
  try {
    await a.append(validationRow("k1", "r1", 110));
    await a.append(validationRow("k2", "r2", 111));
    await b.append(validationRow("k2", "r2", 111));
    await b.append(validationRow("k1", "r1", 110));
    const expected = await collect(a);
    const archive = await b.export("session-1");
    const imported = await a.hydrate(archive);
    assert.deepEqual(imported, { sessionId: "session-1", events: 2, recalls: 0 });
    assert.deepEqual(await collect(a), expected,
      "the target keeps its own sequences and gains no duplicate");
    assert.deepEqual(await a.hydrate(archive), imported, "the second hydrate is a no-op");
  } finally { await a.close(); await b.close(); }
});

test("a differing payload at the same event_key still refuses", async () => {
  const a = await open();
  const b = await open();
  const c = await open();
  try {
    await a.append(validationRow("k1", "r1", 110));
    await b.append(validationRow("k1", "other", 110));
    const sameSlot = await b.export("session-1");
    await assert.rejects(a.hydrate(sameSlot), code("idempotency-conflict"));
    await c.append({ ...validationRow("pad", "rp", 109), sessionId: "session-2" });
    await c.append(validationRow("k1", "other", 110));
    const freeSlot = await c.export("session-1");
    await assert.rejects(a.hydrate(freeSlot), code("idempotency-conflict"));
    assert.deepEqual(
      (await collect(a)).map(entry => [entry.event.eventKey, entry.sequence]),
      [["k1", 1]], "the refused hydrates changed nothing");
  } finally { await a.close(); await b.close(); await c.close(); }
});

runSuite("packages/core/test/ledger-event-identity.test.ts");

