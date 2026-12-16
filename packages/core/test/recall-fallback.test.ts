import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { BlobStore } from "../src/ledger/blob-store.js";
import { MemoryBlobStore } from "../src/ledger/memory-blob-store.js";
import {
  buildRecallManifest, encodeRecallManifest, manifestSha256, recallIdFor,
} from "../src/ledger/manifest.js";
import { initializeSchema } from "../src/ledger/schema.js";
import { FileSourceReader } from "../src/ledger/source-reader.js";
import type { IndexedRecall, IndexedSourceReader } from "../src/ledger/source-reader.js";
import { SqliteLedger } from "../src/ledger/sqlite-ledger.js";
import { LedgerError } from "../src/ledger/types.js";
import type { SourceFallbackRequest } from "../src/ledger/types.js";
import type { Bytes, RecallId } from "../src/types/identity.js";
import { sha256 } from "../src/util/hash.js";
import { applicationFixture, recallFixture } from "./ledger-fixtures.js";

const clock = { nowMs: () => 100 };
const code = (expected: string) => (error: unknown): boolean =>
  error instanceof LedgerError && error.code === expected;

function spyReader(index: readonly IndexedRecall[], answer: Bytes): IndexedSourceReader & {
  readonly requests: SourceFallbackRequest[];
  readonly located: RecallId[];
} {
  const requests: SourceFallbackRequest[] = [];
  const located: RecallId[] = [];
  const reader = new FileSourceReader(index);
  return {
    requests, located,
    locate: (id: RecallId) => { located.push(id); return reader.locate(id); },
    read: async (request: SourceFallbackRequest) => { requests.push(request); return answer; },
  };
}

const original = new Uint8Array([
  239, 187, 191, 104, 101, 97, 100, 13, 10, 98, 111, 100, 121, 10, 108, 97, 115, 116,
  239, 187, 191, 13, 10, 231, 154, 132, 32, 100, 97, 116, 97, 255,
]);

async function withRoot(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

interface Scene {
  readonly root: string;
  readonly path: string;
  readonly expected: Awaited<ReturnType<typeof recallFixture>>;
  readonly ledger: SqliteLedger;
}

const CASES: readonly {
  readonly name: string;
  readonly run: (scene: Scene) => Promise<void>;
}[] = [
  {
    name: "same-length edited bytes are a refusal, never a substitute",
    run: async ({ path, expected, ledger }) => {
      writeFileSync(path, original);
      const reader = new FileSourceReader([{ recallId: expected.id, manifest: expected.manifest, paths: [path] }]);
      const edited = Uint8Array.from(original);
      edited[3] = (edited[3] ?? 0) ^ 0xff;
      writeFileSync(path, edited);
      assert.equal(edited.byteLength, original.byteLength,
        `row: ${CASES[1]?.name} — the edit keeps the length, so only a hash check catches it`);
      await assert.rejects(ledger.recall(expected.id, { reader }), code("hash-mismatch"));
    },
  },
  {
    name: "a longer source file is refused, never truncated to fit",
    run: async ({ path, expected, ledger }) => {
      writeFileSync(path, new Uint8Array([...original, 32]));
      const reader = new FileSourceReader([{ recallId: expected.id, manifest: expected.manifest, paths: [path] }]);
      await assert.rejects(ledger.recall(expected.id, { reader }), code("hash-mismatch"));
    },
  },
  {
    name: "a deleted source file is a miss on that path",
    run: async ({ path, expected, ledger }) => {
      rmSync(path);
      const reader = new FileSourceReader([{ recallId: expected.id, manifest: expected.manifest, paths: [path] }]);
      await assert.rejects(ledger.recall(expected.id, { reader }), code("not-found"));
    },
  },
  {
    name: "no reader and an unknown id both stay not-found",
    run: async ({ path, expected, ledger }) => {
      writeFileSync(path, original);
      await assert.rejects(ledger.recall(expected.id), code("not-found"));
      const empty = new FileSourceReader([]);
      await assert.rejects(ledger.recall(expected.id, { reader: empty }), code("not-found"));
      await assert.rejects(ledger.recall("recall:sha256:not-a-hash", { reader: empty }),
        code("not-found"));
      let readCalls = 0;
      const lookupLess = { read: async (_request: SourceFallbackRequest) => {
        readCalls++; return original;
      } };
      await assert.rejects(ledger.recall(expected.id, { reader: lookupLess }), code("not-found"));
      assert.equal(readCalls, 0,
        `row: ${CASES[4]?.name} — a reader without an index is never asked for bytes`);
    },
  },
  {
    name: "an index record that disagrees with the requested id is refused",
    run: async ({ path, expected, ledger }) => {
      writeFileSync(path, original);
      const otherId = `recall:sha256:${"ab".repeat(32)}`;
      const reader = spyReader([{ recallId: otherId, manifest: expected.manifest, paths: [path] }], original);
      await assert.rejects(ledger.recall(otherId, { reader }), code("hash-mismatch"));
      assert.equal(reader.requests.length, 0,
        `row: ${CASES[5]?.name} — a mismatched index record must not read a file`);
      const short = new FileSourceReader([
        { recallId: expected.id, manifest: expected.manifest, paths: [] },
      ]);
      await assert.rejects(ledger.recall(expected.id, { reader: short }), code("hash-mismatch"));
    },
  },
  {
    name: "an unchanged source answers the same record the banked lane returns",
    run: async ({ path, expected, ledger }) => {
      const reader = spyReader([{ recallId: expected.id, manifest: expected.manifest, paths: [path] }], original);
      const fromSource = await ledger.recall(expected.id, { reader });
      assert.deepEqual(fromSource, expected,
        `row: ${CASES[0]?.name} — the source lane's record equals the banked one field for field`);
      const request = reader.requests[0];
      assert.ok(request !== undefined, `row: ${CASES[0]?.name} — the reader was asked for the bytes`);
      assert.equal(request.path, path, `row: ${CASES[0]?.name} — the request names the indexed path`);
      assert.deepEqual(request.source, expected.manifest.parts[0]?.source,
        `row: ${CASES[0]?.name} — the request carries the part's source identity`);
      assert.deepEqual(request.ranges, [{ startByte: 0, endByteExclusive: original.byteLength }],
        `row: ${CASES[0]?.name} — the request asks for exactly the manifest's removed ranges`);
      await ledger.prepare(await applicationFixture(expected));
      assert.deepEqual(await ledger.recall(expected.id), fromSource,
        `row: ${CASES[0]?.name} — banking the record changes nothing the caller sees`);
    },
  },
];

test("source fallback — one row per hazard a read may meet", async () => {
  await withRoot("racoons-source-", async root => {
    const path = join(root, "source.ts");
    writeFileSync(path, original);
    const expected = await recallFixture([original]);
    const ledger = await SqliteLedger.open({ databasePath: ":memory:",
      blobStore: new MemoryBlobStore(), clock });
    try {
      for (const row of CASES) {
        try { await row.run({ root, path, expected, ledger }); } catch (error) {
          throw new Error(`row: ${row.name} — ${error instanceof Error ? error.message : String(error)}`,
            { cause: error });
        }
      }
    } finally { await ledger.close(); }
  });
});

test("a corrupt ledger row is refused, never answered from the source", async () => {
  await withRoot("racoons-corrupt-row-", async root => {
    const databasePath = join(root, "ledger.sqlite");
    const body = new TextEncoder().encode("original body");
    const bodyHash = await sha256(body);
    const manifest = buildRecallManifest("session", [{
      source: { nodeId: "node", sha256: bodyHash, byteLength: body.length },
      blobSha256: bodyHash, removedRanges: [{
        range: { startByte: 0, endByteExclusive: body.length }, sha256: bodyHash,
      }],
    }]);
    const manifestBytes = encodeRecallManifest(manifest);
    const manifestHash = await manifestSha256(manifest);
    const id = recallIdFor(manifestHash);
    const db = new DatabaseSync(databasePath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      initializeSchema(db);
      db.prepare("INSERT INTO blobs VALUES (?, ?, 1)").run(bodyHash, body.length);
      db.prepare("INSERT INTO blobs VALUES (?, ?, 1)").run(manifestHash, manifestBytes.length);
      db.prepare("INSERT INTO recalls VALUES (?, ?, 1)").run(id, manifestHash);
      db.prepare("INSERT INTO recall_parts VALUES (?, 0, 'node', ?, ?, ?)")
        .run(id, bodyHash, body.length, bodyHash);
      db.prepare("INSERT INTO removed_spans VALUES (?, 0, 0, 0, ?, ?)")
        .run(id, body.length, bodyHash);
    } finally { db.close(); }

    const memory = new MemoryBlobStore();
    await memory.put(body);
    const reader = spyReader([{ recallId: id, manifest, paths: [join(root, "source.ts")] }], body);
    const corrupt: BlobStore = {
      put: value => memory.put(value),
      get: async hash => hash === manifestHash ? new Uint8Array([0, 0, 0]) : memory.get(hash),
    };
    const corruptLedger = await SqliteLedger.open({ databasePath, blobStore: corrupt, clock });
    try {
      await assert.rejects(corruptLedger.recall(id, { reader }), code("hash-mismatch"));
      assert.equal(reader.located.length, 0,
        "row: corrupt manifest blob — a corrupt row must not consult the source index");
      assert.equal(reader.requests.length, 0,
        "row: corrupt manifest blob — a corrupt row must not read a source file");
    } finally { await corruptLedger.close(); }

    const missingLedger = await SqliteLedger.open({
      databasePath, blobStore: new MemoryBlobStore(), clock,
    });
    try {
      await assert.rejects(missingLedger.recall(id, { reader }), code("not-found"));
      assert.equal(reader.requests.length, 0,
        "row: missing manifest blob — a missing blob is not a miss on the row");
    } finally { await missingLedger.close(); }
  });
});

runSuite("packages/core/test/recall-fallback.test.ts");

