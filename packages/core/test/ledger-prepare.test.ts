import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import { canonicalManifestBytes } from "../src/util/bytes.js";
import { sha256 } from "../src/util/hash.js";
import { verifyApplication } from "../src/ledger/prepare.js";
import type { PreparableApplication } from "../src/ledger/types.js";
import { applicationFixture } from "./ledger-fixtures.js";

const approvedRevert = {
  cutIndex: 3,
  survivors: ["result-0", "result-2"],
  cost: { cutIndex: 3, freedBytes: 4096, keptBytes: 512, receiptBytes: 128, netFreedBytes: 3456 },
} as const;

async function revertApplication(survivors: string[]): Promise<PreparableApplication> {
  const subset = await applicationFixture();
  const body: Record<string, unknown> = {
    sessionId: subset.sessionId, eventId: subset.eventId, baseRevision: subset.baseRevision,
    phase: subset.phase, appendRecords: subset.appendRecords, archives: subset.archives,
    sealedEpisodeIds: subset.sealedEpisodeIds, mode: "revert", replacements: [],
    createdAtMs: 90,
    revert: { ...approvedRevert, survivors },
  };
  const envelope = { domain: "racoons:application:v1", application: {
    ...body, archives: subset.archives.map(archive => ({
      ...archive, recall: { ...archive.recall, parts: archive.recall.parts.map(part => ({
        ...part, bytes: Array.from(part.bytes),
      })) },
    })),
  } };
  return { ...body,
    applicationSha256: await sha256(canonicalManifestBytes(envelope)),
  } as unknown as PreparableApplication;
}

test("ISSUE-1331: a mutation during prepare leaves the hashed revert plan in place", async () => {
  const survivors = ["result-0", "result-2"];
  const application = await revertApplication(survivors);
  const pending = verifyApplication(application);
  survivors.push("result-1");
  const preparation = await pending;
  const metadata = JSON.parse(preparation.metadataJson) as { revert?: unknown };
  assert.deepEqual(metadata.revert, approvedRevert,
    "the stored plan is the snapshot the intent hash covers");
  assert.deepEqual(survivors, ["result-0", "result-2", "result-1"],
    "the caller's array was mutated during the await");

  const retry = await verifyApplication(await revertApplication(["result-0", "result-2"]));
  assert.equal(retry.intent.intentId, preparation.intent.intentId, "the retry keeps the intent id");
  assert.equal(retry.metadataJson, preparation.metadataJson, "and the same metadata");
});

runSuite("packages/core/test/ledger-prepare.test.ts");

