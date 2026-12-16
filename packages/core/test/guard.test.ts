import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { ForgetRequest } from "../src/engine/types.js";
import { checkForget } from "../src/guard/checks-forget.js";
import { checkInvalidation } from "../src/guard/checks-invalidation.js";
import { checkProofs } from "../src/guard/checks-proofs.js";
import { privateCopy } from "../src/guard/checks-shape.js";
import { Guard } from "../src/guard/guard.js";
import { LedgerError } from "../src/ledger/types.js";
import type { Operation, Removal, RulePlan } from "../src/rules/types.js";
import type { ValidationCode, ValidationInput } from "../src/guard/types.js";
import { capPlan, context, entry, ledger, message, ref, result, seal } from "./guard-fixtures.js";

const guard = (): Guard => new Guard({ ledger: ledger() });
function planOf(v: ValidationInput): RulePlan { const p = v.plans[0]; if (!p) throw new Error("No plan"); return p; }
function removalOf(p: RulePlan): Removal { const r = p.removals[0]; if (!r) throw new Error("No removal"); return r; }
function replan(v: ValidationInput, p: Partial<RulePlan>): ValidationInput { return { ...v, plans: [{ ...planOf(v), ...p }] }; }
function sourceChange(v: ValidationInput, change: Partial<typeof ref>): ValidationInput {
  const r = removalOf(planOf(v)), s = r.sources[0]; if (!s) throw new Error("No source");
  return replan(v, { removals: [{ ...r, sources: [{ ...s, source: { ...s.source, ...change } }] }] });
}
function ranges(v: ValidationInput, spans: readonly { startByte: number; endByteExclusive: number }[]): ValidationInput {
  const r = removalOf(planOf(v)), s = r.sources[0]; if (!s) throw new Error("No source");
  return replan(v, { removals: [{ ...r, sources: [{ ...s, ranges: spans }] }] });
}
function replaceSealOp(v: ValidationInput): ValidationInput {
  const p = planOf(v), original = p.operations[0];
  if (original?.kind !== "seal") throw new Error("No seal");
  return replan(v, { operations: [{ ...original, mode: "replace", removalId: "body" }],
    removals: [{ ...removalOf(capPlan()), sources: [{ source: ref, ranges: [{ startByte: 0, endByteExclusive: ref.byteLength }] }] }] });
}

const PLAN_CASES: readonly [ValidationCode, () => ValidationInput][] = [
  ["invalid-plan", () => replan(entry(), { operations: [{ kind: "not-an-op" }] as unknown as readonly Operation[] })],
  ["wrong-rule", () => replan(entry(), { ruleId: "seal" })],
  ["unknown-source", () => sourceChange(entry(), { nodeId: "missing" })],
  ["source-hash-mismatch", () => sourceChange(entry(), { sha256: "0".repeat(64) })],
  ["source-length-mismatch", () => sourceChange(entry(), { byteLength: ref.byteLength + 1 })],
  ["invalid-range", () => ranges(entry(), [{ startByte: -1, endByteExclusive: ref.byteLength }])],
  ["overlapping-removals", () => ranges(entry(), [
    { startByte: 6, endByteExclusive: ref.byteLength }, { startByte: 7, endByteExclusive: ref.byteLength },
  ])],
  ["conflicting-operations", () => { const v = entry(); return replan(v, { operations: [...planOf(v).operations, ...planOf(v).operations] }); }],
  ["unused-removal", () => replan(entry(), { operations: [] })],
  ["invalid-note", () => replan(entry(), { notes: [] })],
];

const EVENT_CASES: readonly [ValidationCode, () => ValidationInput][] = [
  ["outside-fresh-zone", () => { const v = entry(); return { ...v,
    input: { kind: "at-rest", eventId: "event", reason: "step" }, snapshot: { ...v.snapshot,
      nodes: [message(), result()], cache: { kind: "warm", watermarkNodeIndex: 2 } } }; }],
  ["adjacency-changed", () => { const v = entry(); return { ...v, snapshot: { ...v.snapshot,
    nodes: [message(), message({ toolCallIds: [] })] } }; }],
  ["episode-open", () => { const v = seal(); return { ...v, snapshot: { ...v.snapshot, completedThroughTurnOrdinal: 0 } }; }],
  ["episode-evidence-missing", () => { const v = seal(); const p = planOf(v); return replan(v, {
    operations: [{ kind: "seal", mode: "append", episodeId: "absent", removalId: null, noteId: "fact" }],
    notes: [{ id: "fact", kind: "negative-fact", episodeId: "absent" }], baseRevision: p.baseRevision }); }],
  ["hit-removal", () => { const v = replaceSealOp(seal()), node = result(); return { ...v,
    snapshot: { ...v.snapshot, nodes: [message(), { ...node, evidence: { ...node.evidence,
      paths: node.evidence.paths.map(p => ({ ...p, outcome: "hit" as const })) } }] } }; }],
  ["late-seal", () => { const v = seal(); return { ...v, snapshot: { ...v.snapshot, currentTurnOrdinal: 3 } }; }],
  ["cold-boundary-required", () => { const v = entry(); return { ...v,
    snapshot: { ...v.snapshot, cache: { kind: "cold", boundary: { kind: "resume", observedAtMs: 11 } } } }; }],
];

async function assertRefused(code: ValidationCode, fixture: () => ValidationInput, row: string): Promise<void> {
  const validation = await guard().validate(fixture());
  assert.equal(validation.ok, false, `row: ${row} — the application was accepted`);
  if (validation.ok) return;
  assert.ok(validation.issues.some(issue => issue.code === code),
    `row: ${row} — expected ${code}, got ${JSON.stringify(validation.issues.map(issue => issue.code))}`);
  assert.equal("application" in validation, false, `row: ${row} — a refused batch ships no application`);
}

test("plan-level refusals — one code per row", async () => {
  for (const [code, fixture] of PLAN_CASES) await assertRefused(code, fixture, code);
});

test("event- and snapshot-level refusals — one code per row", async () => {
  for (const [code, fixture] of EVENT_CASES) await assertRefused(code, fixture, code);
});

test("wrong session rejects a reused guard", async () => {
  const g = guard(); await g.validate(seal()); const v = entry();
  const validation = await g.validate({ ...v, snapshot: { ...v.snapshot, sessionId: "other" } });
  assert.equal(validation.ok, false);
  if (!validation.ok) assert.ok(validation.issues.some(i => i.code === "wrong-session"));
});

test("a rejected malformed first input leaves the guard unbound (ISSUE-305)", async () => {
  const g = guard();
  const v = entry();
  const first = await g.validate({ ...v, snapshot: { ...v.snapshot, sessionId: "" } });
  assert.equal(first.ok, false, "the malformed first input is refused");
  const second = await g.validate(seal());
  assert.equal(second.ok, true,
    `the real session validates after a rejected first input: ${JSON.stringify(second.ok ? [] : second.issues)}`);
});

test("a ledger I/O throw during validation is ledger-io (ISSUE-313)", async () => {
  const v = seal();
  const node = result({ evidence: { ...result().evidence, sourceRecallId: "recall-evidence" } });
  const value = { ...v, snapshot: { ...v.snapshot, nodes: [message(), node] } };
  const throwing = { ...ledger(),
    recall: async () => { throw new LedgerError("storage", "Injected transient storage fault"); } };
  const g = new Guard({ ledger: throwing });
  const validation = await g.validate(value);
  assert.equal(validation.ok, false, "the validation is refused");
  if (!validation.ok) {
    assert.ok(validation.issues.some(i => i.code === "ledger-io"),
      `a distinct storage classification: ${JSON.stringify(validation.issues)}`);
    assert.ok(!validation.issues.some(i => i.code === "invalid-plan"),
      "a storage fault is not a plan defect");
  }
});

test("one invalid plan rejects the whole batch", async () => {
  const v = entry(); const validation = await guard().validate({ ...v, plans: [...v.plans,
    { ruleId: "seal", baseRevision: "stale", removals: [], notes: [], operations: [] }] });
  assert.equal(validation.ok, false);
  assert.equal("application" in validation, false);
});

runSuite("packages/core/test/guard.test.ts");

