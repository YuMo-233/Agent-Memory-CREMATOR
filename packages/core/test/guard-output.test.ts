import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { checkOutputTopology } from "../src/guard/checks-output.js";
import { Guard } from "../src/guard/guard.js";
import { context, encode, entry, ledger, message, result, seal } from "./guard-fixtures.js";
import { buildCandidate } from "../src/guard/candidate.js";
import { applicationBytes } from "../src/guard/application.js";
import { finalizeCandidate } from "../src/guard/finalize.js";
import { canonicalManifestBytes } from "../src/util/bytes.js";
import { sha256Sync } from "../src/util/hash.js";


const CASES: readonly {
  readonly name: string;
  readonly run: () => Promise<void>;
}[] = [
  ...([
    ["reordered nodes", [result(), message()], "adjacency-changed"],
    ["changed call IDs", [message(), result({ callId: "other" })], "pairing-changed"],
    ["changed message text", [message({ bytes: encode("changed") }), result()], "retained-bytes-changed"],
  ] as const).map(([name, output, code]) => ({
    name,
    run: async (): Promise<void> => {
      const c = context(entry()); checkOutputTopology(c, output);
      assert.ok(c.issues.some(i => i.code === code),
        `row: ${name} — the audit must report ${code}, got ${JSON.stringify(c.issues.map(i => i.code))}`);
    },
  })),
  {
    name: "unavailable evidence recall",
    run: async (): Promise<void> => {
      const v = seal(), node = result();
      const validation = await new Guard({ ledger: ledger() }).validate({ ...v, snapshot: { ...v.snapshot, nodes: [message(), { ...node,
        evidence: { ...node.evidence, sourceRecallId: `recall:sha256:${"0".repeat(64)}` } }] } });
      assert.equal(validation.ok, false,
        `row: unavailable evidence recall — a recall id the ledger cannot answer refuses the plan`);
      if (!validation.ok) assert.ok(validation.issues.some(i => i.code === "recall-manifest-mismatch"),
        `row: unavailable evidence recall — the refusal names the mismatch, got ${JSON.stringify(validation.issues.map(i => i.code))}`);
    },
  },
];

test("final topology audit — one row per corrupting output", async () => {
  for (const row of CASES) await row.run();
});

runSuite("packages/core/test/guard-output.test.ts");

