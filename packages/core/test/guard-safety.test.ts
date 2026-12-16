import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { Guard } from "../src/guard/guard.js";
import type { ValidationCode, ValidationInput } from "../src/guard/types.js";
import type { RulePlan } from "../src/rules/types.js";
import type { MessageNode, SessionSnapshot, ToolResultNode } from "../src/types/transcript.js";
import { unitIdFor } from "../src/units/tracker.js";
import { sha256Sync } from "../src/util/hash.js";
import { entry, ledger, message, pruneEvent, result } from "./guard-fixtures.js";

function guard(): Guard {
  return new Guard({ ledger: ledger() });
}

function roleRow(role: MessageNode["role"]): ValidationInput {
  const v = entry();
  const node = message({ role, id: "target", toolCallIds: [] });
  const s: SessionSnapshot = { ...v.snapshot, nodes: [node, message()] };
  const unitId = unitIdFor(s.sessionId,
    { nodeId: node.id, sha256: node.sha256, byteLength: node.bytes.length }, {
    byteRange: { startByte: 0, endByteExclusive: node.byteLength },
    lineRange: { startLine: 1, endLineInclusive: 1 },
  });
  return { ...v, snapshot: s, plans: [],
    input: pruneEvent([{ unitId, action: "forgetall", summary: "agent output", answeredInRound: 1 }]) };
}

interface ShapeRow {
  readonly row: string;
  readonly fixture: () => ValidationInput;
  readonly codes: readonly ValidationCode[];
}

const SAFETY_ROWS: readonly ShapeRow[] = [
  {
    row: "a snapshot that repeats a node id on its own",
    fixture: () => {
      const v = entry();
      return { ...v, plans: [], snapshot: { ...v.snapshot, nodes: [message(), result(), result()] } };
    },
    codes: ["adjacency-changed", "pairing-changed"],
  },
  ...(["system", "developer", "user", "assistant"] as const).map(role => ({
    row: `a message carrying role ${role}`,
    fixture: () => roleRow(role),
    codes: ["unknown-unit"] as const,
  })),
  {
    row: "a plan whose ruleId is an accessor",
    fixture: () => {
      accessorRead = false;
      const v = entry();
      const plan = { ...v.plans[0] };
      Object.defineProperty(plan, "ruleId", {
        enumerable: true, get: () => { accessorRead = true; return "cap"; },
      });
      return { ...v, plans: [plan as NonNullable<typeof v.plans[0]>] };
    },
    codes: ["invalid-plan"],
  },
];

let accessorRead = false;

test("a genuine source-hash mismatch is still refused by name (ISSUE-188)", async () => {
  const value = entry();
  const changedBytes = new TextEncoder().encode("a body the plan did not name");
  const changed = result({ bytes: changedBytes, sha256: sha256Sync(changedBytes),
    byteLength: changedBytes.length });
  const mismatched: ValidationInput = { ...value,
    snapshot: { ...value.snapshot, nodes: [message(), changed] } };
  const g = guard();
  const first = await g.validate(mismatched);
  assert.equal(first.ok, false, "row: a hash mismatch — it is refused");
  if (!first.ok) {
    assert.ok(first.issues.some(issue => issue.code === "source-hash-mismatch"),
      `row: a hash mismatch — the refusal names it, got ${JSON.stringify(first.issues.map(i => i.code))}`);
  }
  const second = await g.validate(mismatched);
  assert.equal(second.ok, false, "row: the second mismatch is refused too");
});

test("a replace-mode seal stays refused, and the refusal names the missing seam", async () => {
  const node = result();
  const removal = { id: "body", title: "Body", sources: [{ source: { nodeId: node.id,
    sha256: node.sha256, byteLength: node.byteLength },
  ranges: [{ startByte: 0, endByteExclusive: node.byteLength }] }] };
  const plan: RulePlan = { ruleId: "seal", baseRevision: "revision", removals: [removal],
    notes: [{ kind: "negative-fact", id: "marker", episodeId: "episode" }],
    operations: [{ kind: "seal", mode: "replace", removalId: "body", episodeId: "episode",
      noteId: "marker" }] };
  const validation = await guard().validate({ ...entry(), plans: [plan] });
  assert.equal(validation.ok, false, "row: replace seal — it must stay refused");
  if (!validation.ok) {
    const refusal = validation.issues.find(issue => issue.code === "unsupported-capability");
    assert.ok(refusal !== undefined,
      `row: replace seal — the refusal must name unsupported-capability, got ${JSON.stringify(validation.issues)}`);
    assert.ok(refusal.detail.endsWith("requires the programmatic revert seam"), refusal.detail);
    assert.equal(refusal.detail.includes("no application path"), false,
      "row: replace seal — the refusal names the seam, not an absence of any path");
  }
  assert.equal("application" in validation, false,
    "row: replace seal — a refused batch ships no application");
});

runSuite("packages/core/test/guard-safety.test.ts");

