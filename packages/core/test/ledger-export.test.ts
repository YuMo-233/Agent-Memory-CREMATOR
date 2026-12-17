import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { ARCHIVE_KIND } from "../src/ledger/export-file.js";
import { FileBlobStore } from "../src/ledger/file-blob-store.js";
import { MemoryBlobStore } from "../src/ledger/memory-blob-store.js";
import { SqliteLedger } from "../src/ledger/sqlite-ledger.js";
import { LedgerError } from "../src/ledger/types.js";
import type { ArchiveRecord, LedgerArchive, LedgerEntry } from "../src/ledger/types.js";
import type { Bytes } from "../src/types/identity.js";
import { canonicalBytesWithByteArrays, fromBytes } from "../src/util/bytes.js";
import { sha256 } from "../src/util/hash.js";
import { applicationFixture, bytes, recallFixture } from "./ledger-fixtures.js";


const clock = { nowMs: () => 100 };
const code = (expected: string) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected;

const fact = (expected: string, pattern: RegExp) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected && pattern.test(error.message);

function withTemp<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "racoons-export-"));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

async function openLedger(root: string, name: string): Promise<SqliteLedger> {
  return SqliteLedger.open({
    databasePath: join(root, `${name}.sqlite`),
    blobStore: new FileBlobStore(join(root, `${name}-blobs`)),
    clock,
  });
}

async function collect(ledger: SqliteLedger, sessionId = "session-1"): Promise<LedgerEntry[]> {
  const entries: LedgerEntry[] = [];
  for await (const entry of ledger.events(sessionId)) entries.push(entry);
  return entries;
}

type Opener = (name: string) => Promise<SqliteLedger>;

async function seeded(open: Opener): Promise<{ ledger: SqliteLedger; recallId: string }> {
  const original = new Uint8Array([
    239, 187, 191, 104, 101, 97, 100, 13, 10, 98, 111, 100, 121, 10, 231, 154, 132, 255,
  ]);
  const ledger = await open("source");
  const recall = await recallFixture([original, bytes("second part\r\n")]);
  const application = await applicationFixture(recall);
  const intent = await ledger.prepare(application);
  await ledger.append({
    kind: "applied", eventKey: `applied:${intent.intentId}`, sessionId: intent.sessionId,
    atMs: 110, receipt: { ...intent, resultRevision: "revision-2", appliedAtMs: 109 },
  });
  return { ledger, recallId: recall.id };
}

async function forge(
  archive: LedgerArchive, edit: (document: Record<string, unknown>) => void,
): Promise<LedgerArchive> {
  const document = JSON.parse(fromBytes(archive.bytes)) as Record<string, unknown>;
  edit(document);
  const forged: Bytes = canonicalBytesWithByteArrays(document);
  return { sessionId: archive.sessionId, archiveSha256: await sha256(forged), bytes: forged };
}

async function withLedgers(body: (open: Opener) => Promise<void>): Promise<void> {
  await withTemp(async root => {
    const opened: SqliteLedger[] = [];
    const open: Opener = async (name: string): Promise<SqliteLedger> => {
      const ledger = await openLedger(root, name);
      opened.push(ledger);
      return ledger;
    };
    try {
      await body(open);
    } finally {
      for (const ledger of opened) await ledger.close();
    }
  });
}

interface RefusalRow {
  readonly name: string;
  readonly break: "flip" | "digest" | "session" | "forge";
  readonly edit?: (document: Record<string, unknown>) => void;
  readonly respell?: boolean;
  readonly code: string;
  readonly message: RegExp;
}

const REFUSAL_ROWS: readonly RefusalRow[] = [
  { name: "a flipped body byte breaks the archive digest", break: "flip",
    code: "hash-mismatch", message: /digest/iu },
  { name: "a rewritten digest matches no bytes", break: "digest",
    code: "hash-mismatch", message: /digest/iu },
  { name: "an archive claiming another session is refused", break: "session",
    code: "hash-mismatch", message: /session/iu },
  { name: "a blob whose bytes disagree with its hash is refused", break: "forge",
    edit: document => {
      const blobs = document["blobs"] as { bytes: number[] }[];
      const first = blobs[0];
      assert.ok(first !== undefined, "the fixture exports at least one blob");
      first.bytes[0] = ((first.bytes[0] ?? 0) + 1) % 256;
    }, code: "hash-mismatch", message: /blob/iu },
  { name: "an archive of another kind is refused", break: "forge",
    edit: document => { document["kind"] = "racoons:other-archive"; },
    code: "unsupported-schema", message: /CREMATOR/iu },
  { name: "an archive of another version is refused", break: "forge",
    edit: document => { document["version"] = 2; },
    code: "unsupported-schema", message: /version/iu },
  { name: "a valid document re-spelled with other bytes is refused", break: "forge",
    respell: true, code: "hash-mismatch", message: /canonical/iu },
];

function tableRows(document: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const tables = document["tables"] as Record<string, Record<string, unknown>[]> | undefined;
  const rows = tables?.[name];
  assert.ok(rows !== undefined, `the fixture exports ${name} rows`);
  return rows;
}

function editAppliedReceipt(
  document: Record<string, unknown>, edit: (receipt: Record<string, unknown>) => void,
): void {
  const row = tableRows(document, "ledger_events").find(entry => entry["kind"] === "applied");
  assert.ok(row !== undefined, "the fixture exports an applied event");
  const payload = JSON.parse(String(row["payload_json"])) as { receipt: Record<string, unknown> };
  edit(payload.receipt);
  row["payload_json"] = JSON.stringify(payload);
}

const FORGED_READER_ROWS: readonly {
  readonly name: string;
  readonly message: RegExp;
  readonly edit: (document: Record<string, unknown>) => void;
}[] = [
  { name: "a span hash that disagrees with its manifest", message: /span/iu,
    edit: document => {
      const first = tableRows(document, "removed_spans")[0];
      assert.ok(first !== undefined, "the fixture exports at least one removed span");
      first["slice_sha256"] = "0".repeat(64);
    } },
  { name: "a part length that disagrees with its manifest", message: /part/iu,
    edit: document => {
      const first = tableRows(document, "recall_parts")[0];
      assert.ok(first !== undefined, "the fixture exports at least one recall part");
      first["source_byte_length"] = Number(first["source_byte_length"]) + 1;
    } },
  { name: "an event payload that disagrees with its row", message: /event/iu,
    edit: document => {
      const first = tableRows(document, "ledger_events")[0];
      assert.ok(first !== undefined, "the fixture exports at least one event");
      const payload = JSON.parse(String(first["payload_json"])) as Record<string, unknown>;
      payload["atMs"] = Number(payload["atMs"]) + 1;
      first["payload_json"] = JSON.stringify(payload);
    } },
  { name: "an event sequence outside 1..MAX_SAFE_INTEGER", message: /sequence/iu,
    edit: document => {
      const first = tableRows(document, "ledger_events")[0];
      assert.ok(first !== undefined, "the fixture exports at least one event");
      first["sequence"] = 0;
    } },
  { name: "a recall whose manifest hash names no blob", message: /names a missing manifest blob/iu,
    edit: document => {
      const first = tableRows(document, "recalls")[0];
      assert.ok(first !== undefined, "the fixture exports at least one recall");
      const forged = "0".repeat(64);
      first["manifest_sha256"] = forged;
      first["recall_id"] = `recall:sha256:${forged}`;
    } },
  { name: "an applied receipt whose result revision equals its base revision",
    message: /applied record/iu,
    edit: document => editAppliedReceipt(document, receipt => {
      receipt["resultRevision"] = receipt["baseRevision"];
    }) },
  { name: "an applied receipt with an empty result revision", message: /applied record/iu,
    edit: document => editAppliedReceipt(document, receipt => {
      receipt["resultRevision"] = "";
    }) },
];

interface HydrateRow {
  readonly name: string;
  readonly kind: "seeded" | "sibling" | "empty";
  readonly occupied?: boolean;
  readonly refuse?: "idempotency-conflict";
  readonly counts: { readonly sessionId: string; readonly events: number;
    readonly recalls: number } | null;
  readonly kinds: readonly string[];
}

const HYDRATE_ROWS: readonly HydrateRow[] = [
  { name: "a seeded session rebuilds its rows, sequence numbers and byte-exact recalls",
    kind: "seeded", counts: { sessionId: "session-1", events: 2, recalls: 1 },
    kinds: ["prepared", "applied"] },
  { name: "a session with a sibling carries only its own rows and blobs",
    kind: "sibling", counts: { sessionId: "session-1", events: 2, recalls: 1 },
    kinds: ["prepared", "applied"] },
  { name: "an empty session exports an empty archive and hydrates to zero counts",
    kind: "empty", counts: { sessionId: "session-empty", events: 0, recalls: 0 }, kinds: [] },
  { name: "an occupied sequence number is a conflict, never a renumbering",
    kind: "seeded", occupied: true, refuse: "idempotency-conflict", counts: null,
    kinds: ["prepared", "applied"] },
];

test("a hydrate rebuilds exactly the exported session, or refuses to renumber it", async () => {
  for (const row of HYDRATE_ROWS) {
    await withLedgers(async open => {
      const target = await open("target");
      const source = await open("source");
      let recallId: string | null = null;
      let otherRecallId: string | null = null;
      if (row.kind !== "empty") {
        const seededLedger = await seeded(open);
        recallId = seededLedger.recallId;
        if (row.kind === "sibling") {
          const otherRecall = await recallFixture([bytes("another session's body\n")], "session-2");
          otherRecallId = otherRecall.id;
          await source.prepare({
            ...await applicationFixture(otherRecall), sessionId: "session-2",
          });
        }
      }
      if (row.occupied === true) {
        await target.append({ kind: "validation", sessionId: "other",
          eventKey: "other-notice", atMs: 105, eventId: "event-other-notice", ok: true, issues: [] });
      }
      const sessionId = row.kind === "empty" ? "session-empty"
        : (row.counts?.sessionId ?? "session-1");
      const archive = await source.export(sessionId);
      assert.equal(archive.sessionId, sessionId, `row: ${row.name} — the archive's session`);
      assert.match(archive.archiveSha256, /^[0-9a-f]{64}$/u,
        `row: ${row.name} — the digest is a sha256`);
      assert.equal(ARCHIVE_KIND, "racoons:ledger-archive", `row: ${row.name} — the archive kind`);
      const again = await source.export(sessionId);
      assert.deepEqual(again.bytes, archive.bytes,
        `row: ${row.name} — the second export is byte-equal`);
      assert.equal(again.archiveSha256, archive.archiveSha256,
        `row: ${row.name} — and so is its digest`);

      const expected = await collect(source, sessionId);
      assert.deepEqual(expected.map(entry => entry.event.kind), row.kinds,
        `row: ${row.name} — the exported session's event kinds`);
      if (row.kind === "sibling") {
        const document = JSON.parse(fromBytes(archive.bytes)) as {
          sessionId: string;
          tables: Record<string, { session_id?: string }[]>;
          blobs: { sha256: string }[];
        };
        assert.equal(document.sessionId, sessionId,
          `row: ${row.name} — the document names one session`);
        assert.deepEqual(document.tables["ledger_events"]?.map(entry => entry["session_id"]),
          expected.map(() => sessionId), `row: ${row.name} — every archived row is the session's`);
      }

      if (row.refuse !== undefined) {
        await assert.rejects(target.hydrate(archive), code(row.refuse),
          `row: ${row.name} — the hydrate refuses with ${row.refuse}`);
        assert.deepEqual(await collect(target), [], `row: ${row.name} — nothing was imported`);
        assert.deepEqual((await collect(target, "other")).map(entry => entry.event.eventKey),
          ["other-notice"], `row: ${row.name} — the occupying row is untouched`);
        const fresh = await open("fresh");
        await fresh.hydrate(archive);
        assert.deepEqual(await collect(fresh), expected,
          `row: ${row.name} — a free sequence space takes it, sequence numbers included`);
        return;
      }

      const imported = await target.hydrate(archive);
      assert.deepEqual(imported, row.counts, `row: ${row.name} — the hydrate counts`);
      assert.deepEqual(await collect(target, sessionId), expected,
        `row: ${row.name} — events() answers identically`);
      assert.deepEqual(await target.hydrate(archive), imported,
        `row: ${row.name} — the second hydrate is a no-op`);
      assert.deepEqual(await collect(target, sessionId), expected,
        `row: ${row.name} — and adds no row`);

      if (recallId !== null) {
        assert.deepEqual(await target.recall(recallId), await source.recall(recallId),
          `row: ${row.name} — the recall record travels whole`);
        assert.deepEqual((await target.recall(recallId)).parts.map(part => part.bytes),
          (await source.recall(recallId)).parts.map(part => part.bytes),
          `row: ${row.name} — the recalled bytes are byte-exact`);
      }
      if (otherRecallId !== null) {
        assert.deepEqual(await collect(target, "session-2"), [],
          `row: ${row.name} — the other session did not travel`);
        await assert.rejects(target.recall(otherRecallId), code("not-found"),
          `row: ${row.name} — the other session's recall is not in the target`);
      }
    });
  }
});

test("a session with more distinct blobs than SQLite's variable limit exports whole", async () => {
  const ledger = await SqliteLedger.open({ databasePath: ":memory:",
    blobStore: new MemoryBlobStore(), clock });
  try {
    const recallCount = 16_384;
    const batchSize = 512;
    for (let start = 0; start < recallCount; start += batchSize) {
      const archives: ArchiveRecord[] = [];
      for (let index = start; index < start + batchSize; index += 1) {
        const body = new Uint8Array(2);
        new DataView(body.buffer).setUint16(0, index);
        archives.push({
          ruleId: "cap", removalId: `removal-${String(index)}`, operationKind: "cap",
          episodeId: null, title: "Large-session removal",
          recall: await recallFixture([body]),
        });
      }
      const batch = start / batchSize;
      await ledger.prepare({
        sessionId: "session-1", eventId: `event-${String(batch)}`, baseRevision: "revision-1",
        phase: "entry", applicationSha256: await sha256(bytes(`large-application-${String(batch)}`)),
        archives, appendRecords: [], sealedEpisodeIds: [],
      });
    }

    const archive = await ledger.export("session-1");
    const document = JSON.parse(fromBytes(archive.bytes)) as {
      tables: Record<string, Record<string, unknown>[]>;
      blobs: { sha256: string }[];
    };
    assert.equal(document.tables["recalls"]?.length, recallCount, "every recall is exported");
    assert.equal(document.tables["recall_parts"]?.length, recallCount,
      "every recall part is exported");
    assert.equal(document.tables["application_removals"]?.length, recallCount,
      "every removal is exported");
    assert.equal(document.tables["ledger_events"]?.length, recallCount / batchSize,
      "every prepared event is exported");
    assert.equal(document.blobs.length, recallCount * 2,
      "every manifest and part blob is exported");

    const sourceEvents = await collect(ledger, "session-1");
    assert.deepEqual(document.tables["ledger_events"]?.map(row => row["event_key"]),
      sourceEvents.map(entry => entry.event.eventKey), "the event order matches the ledger");
    const recallIds = document.tables["recalls"]?.map(row => String(row["recall_id"]));
    assert.deepEqual(recallIds, [...(recallIds ?? [])].sort(), "the recall ids keep their order");
  } finally { await ledger.close(); }
});

runSuite("packages/core/test/ledger-export.test.ts");
