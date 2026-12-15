import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { FileBlobStore } from "../src/ledger/file-blob-store.js";
import { encodeRecallManifest } from "../src/ledger/manifest.js";
import { SqliteLedger } from "../src/ledger/sqlite-ledger.js";
import { LedgerError } from "../src/ledger/types.js";
import type { LedgerArchive, LedgerEntry } from "../src/ledger/types.js";
import type { Bytes } from "../src/types/identity.js";
import { canonicalBytesWithByteArrays, fromBytes } from "../src/util/bytes.js";
import { sha256 } from "../src/util/hash.js";
import { applicationFixture, bytes, recallFixture } from "./ledger-fixtures.js";


const clock = { nowMs: () => 100 };
const fact = (expected: string, pattern: RegExp) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected && pattern.test(error.message);
const code = (expected: string) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected;

function withTemp<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "racoons-crosscheck-"));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

type Opener = (name: string) => Promise<SqliteLedger>;

async function withLedgers(body: (open: Opener) => Promise<void>): Promise<void> {
  await withTemp(async root => {
    const opened: SqliteLedger[] = [];
    const open: Opener = async name => {
      const ledger = await SqliteLedger.open({
        databasePath: join(root, `${name}.sqlite`),
        blobStore: new FileBlobStore(join(root, `${name}-blobs`)),
        clock,
      });
      opened.push(ledger);
      return ledger;
    };
    try { await body(open); } finally {
      for (const ledger of opened) await ledger.close();
    }
  });
}

const ORIGINAL: Bytes = new Uint8Array([
  239, 187, 191, 104, 101, 97, 100, 13, 10, 98, 111, 100, 121, 10, 231, 154, 132, 255,
]);

async function seeded(open: Opener): Promise<{ ledger: SqliteLedger; recallId: string }> {
  const ledger = await open("source");
  const recall = await recallFixture([ORIGINAL, bytes("second part\r\n")]);
  const intent = await ledger.prepare(await applicationFixture(recall));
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

function tableRows(document: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const tables = document["tables"] as Record<string, Record<string, unknown>[]>;
  const rows = tables[name];
  assert.ok(rows !== undefined, `the fixture exports ${name} rows`);
  return rows;
}

function eventRow(document: Record<string, unknown>, kind: string): Record<string, unknown> {
  const row = tableRows(document, "ledger_events").find(candidate => candidate["kind"] === kind);
  assert.ok(row !== undefined, `the fixture exports a ${kind} event`);
  return row;
}

function editPayload(
  row: Record<string, unknown>, edit: (payload: Record<string, unknown>) => void,
): void {
  const payload = JSON.parse(String(row["payload_json"])) as Record<string, unknown>;
  edit(payload);
  row["payload_json"] = JSON.stringify(payload);
}

async function collect(ledger: SqliteLedger, sessionId = "session-1"): Promise<LedgerEntry[]> {
  const entries: LedgerEntry[] = [];
  for await (const entry of ledger.events(sessionId)) entries.push(entry);
  return entries;
}

const CROSSCHECK_ROWS: readonly {
  readonly name: string;
  readonly message: RegExp;
  readonly edit: (document: Record<string, unknown>) => void;
}[] = [
  { name: "a prepared hash that disagrees with its intent", message: /prepared hash/iu,
    edit: document => {
      editPayload(eventRow(document, "prepared"), payload => {
        payload["applicationSha256"] = "0".repeat(64);
      });
    } },
  { name: "a receipt base revision that disagrees with its intent", message: /applied record/iu,
    edit: document => {
      editPayload(eventRow(document, "applied"), payload => {
        (payload["receipt"] as Record<string, unknown>)["baseRevision"] = "revision-9";
      });
    } },
  { name: "a receipt session that differs from the event's session", message: /applied record/iu,
    edit: document => {
      editPayload(eventRow(document, "applied"), payload => {
        (payload["receipt"] as Record<string, unknown>)["sessionId"] = "session-2";
      });
    } },
  { name: "an applied event carrying no receipt", message: /applied record/iu,
    edit: document => {
      editPayload(eventRow(document, "applied"), payload => { delete payload["receipt"]; });
    } },
];

test("an edited archive that recomputes its digest is refused by the live path's cross-checks", async () => {
  for (const row of CROSSCHECK_ROWS) {
    await withLedgers(async open => {
      const { ledger: source, recallId } = await seeded(open);
      const target = await open("target");
      const archive = await source.export("session-1");
      const forged = await forge(archive, row.edit);
      assert.notEqual(forged.archiveSha256, archive.archiveSha256,
        `row: ${row.name} — the edit is covered by the archive digest`);
      await assert.rejects(target.hydrate(forged), fact("hash-mismatch", row.message),
        `row: ${row.name} — the refusal names the broken cross-check`);
      assert.deepEqual(await collect(target), [], `row: ${row.name} — nothing was imported`);
      await assert.rejects(target.recall(recallId), code("not-found"),
        `row: ${row.name} — the refused recall is not reachable`);
    });
  }
});

runSuite("packages/core/test/ledger-hydrate-crosschecks.test.ts");

