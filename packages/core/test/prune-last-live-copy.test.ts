import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { buildCandidate } from "../src/guard/candidate.js";
import { checkInput } from "../src/guard/checks-input.js";
import { checkOperations } from "../src/guard/checks-operations.js";
import { checkProofs } from "../src/guard/checks-proofs.js";
import { checkSources, checkTranscript } from "../src/guard/checks-sources.js";
import { checkVerdicts } from "../src/guard/checks-verdicts.js";
import type { CheckContext } from "../src/guard/context.js";
import type { ValidationCode, ValidationInput, ValidationIssue } from "../src/guard/types.js";
import { applyPruneAnswers } from "../src/prune/pass-answers.js";
import { planPrunePass } from "../src/prune/pass.js";
import type { PrunePassPlan } from "../src/prune/pass.js";
import type { PruneRemoval } from "../src/prune/pass-merge.js";
import type { RulePlan } from "../src/rules/types.js";
import type { MessageNode, PathEvidence, ToolResultNode } from "../src/types/transcript.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";
import { sha256Sync } from "../src/util/hash.js";


const encoder = new TextEncoder();
const SESSION = "session-last-copy";
const BAR = 1;

type RowCase = readonly [name: string, run: (row: string) => void];

function eachRow(cases: readonly RowCase[]): void {
  for (const [name, run] of cases) {
    try {
      run(name);
    } catch (error) {
      throw new Error(`row: ${name} failed`, { cause: error });
    }
  }
}

function hit(pathKey: string, options: { readonly full?: boolean } = {}): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 1, byteLength: 4,
    outcome: "hit", ...(options.full === true ? { coverage: "full" as const } : {}) };
}

function readNode(options: {
  readonly id: string; readonly step: number; readonly path: string;
  readonly text: string; readonly full?: boolean;
}): ToolResultNode {
  const bytes = encoder.encode(options.text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id: options.id, turnOrdinal: 1, stepOrdinal: options.step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${options.id}`,
    embeddedRecords: [],
    evidence: {
      kind: "read",
      target: { key: options.path, label: options.path },
      paths: [hit(options.path, options.full === true ? { full: true } : {})],
      source: { nodeId: options.id, sha256, byteLength: bytes.length },
      sourceRecallId: null,
    },
  };
}

function writeNode(options: {
  readonly id: string; readonly step: number; readonly path: string;
}): ToolResultNode {
  const bytes = encoder.encode(`wrote ${options.path}\n`);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id: options.id, turnOrdinal: 1, stepOrdinal: options.step,
    bytes, sha256, byteLength: bytes.length, callId: `call-${options.id}`,
    embeddedRecords: [],
    evidence: {
      kind: "write",
      target: { key: options.path, label: options.path },
      paths: [{ pathKey: options.path, displayPath: options.path, title: null,
        lineCount: 1, byteLength: bytes.length, outcome: "unknown" }],
      source: { nodeId: options.id, sha256, byteLength: bytes.length },
      sourceRecallId: null,
    },
  };
}

function unitsOf(nodes: readonly ToolResultNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: BAR });
  return nodes.flatMap(node => tracker.unitsFor(node));
}

function unitIdOf(nodes: readonly ToolResultNode[], nodeId: string): string {
  const node = nodes.find(candidate => candidate.id === nodeId);
  assert.ok(node, `missing node ${nodeId}`);
  const unit = unitsOf([node])[0];
  assert.ok(unit, `missing unit for ${nodeId}`);
  return unit.id;
}

function liveHolders(
  nodes: readonly ToolResultNode[], plan: PrunePassPlan, text: string,
): readonly string[] {
  const gone = new Set<UnitId>(removedUnitIds(plan));
  return nodes
    .filter(node => new TextDecoder().decode(node.bytes) === text)
    .filter(node => !gone.has(unitIdOf(nodes, node.id)))
    .map(node => node.id);
}

type UnitId = string;

function removedUnitIds(plan: PrunePassPlan): readonly UnitId[] {
  return [...plan.l1.removals.map(removal => removal.unitId),
    ...plan.dedupe.removals.map(removal => removal.unitId)];
}

function planOf(
  nodes: readonly ToolResultNode[],
  classes: PrunePassPlan["dedupe"] extends never ? never : { readonly supersededByReread?: boolean } = {},
): PrunePassPlan {
  return planPrunePass({ units: unitsOf(nodes), nodes, episodes: [], classes, round: 1 });
}

function mergedRemoved(removals: readonly PruneRemoval[]): readonly UnitId[] {
  return removals.map(removal => removal.unitId);
}

test("bug 1: a later family never removes the survivor an earlier family named", () => {
  eachRow([
    ["family 2's named survivor is removed by family 3, and the plan says so", row => {
      const nodes = [
        readNode({ id: "rA1", step: 1, path: "src/a.ts", text: "SHARED\n" }),
        readNode({ id: "rB1", step: 2, path: "src/b.ts", text: "SHARED\n" }),
        readNode({ id: "rA2", step: 3, path: "src/a.ts", text: "SHARED\n" }),
      ];
      const plan = planOf(nodes);
      const gone = new Set(removedUnitIds(plan));
      for (const removal of plan.l1.removals) {
        const survivor = removal.rule === "stale-exact-reread" ? removal.proof.survivorUnitId
          : removal.rule === "byte-identical-duplicates" ? removal.proof.keptUnitId
            : removal.unitId;
        assert.equal(gone.has(survivor), false,
          `row: ${row} — ${removal.unitId} names ${survivor} as its survivor, and this plan removes it`);
      }
    }],
    ["the same shape across two lanes keeps one live copy of the content", row => {
      const nodes = [
        readNode({ id: "rA1", step: 1, path: "src/a.ts", text: "SHARED\n" }),
        readNode({ id: "rB1", step: 2, path: "src/b.ts", text: "SHARED\n" }),
        readNode({ id: "rA2", step: 3, path: "src/a.ts", text: "SHARED\n" }),
        readNode({ id: "rB2", step: 5, path: "src/b.ts", text: "CHANGED\n" }),
      ];
      const plan = planOf(nodes, { supersededByReread: true });
      const live = liveHolders(nodes, plan, "SHARED\n");
      assert.ok(live.length >= 1,
        `row: ${row} — a live copy of SHARED survives, saw ${JSON.stringify(live)}`);
    }],
  ]);
});

test("bug 3: a forget verdict never removes a content class's last live copy", () => {
  eachRow([
    ["the duplicate keeper is not removed by a verdict when it is the last copy", row => {
      const nodes = [
        readNode({ id: "r1", step: 1, path: "src/a.ts", text: "SAME\n" }),
        readNode({ id: "r2", step: 2, path: "src/a.ts", text: "SAME\n" }),
      ];
      const plan = planOf(nodes);
      assert.equal(plan.askRows.length, 1, `row: ${row} — one ask row holds the class`);
      const answer = JSON.stringify(Object.fromEntries(
        plan.askRows.map(entry => [String(entry.index), { forgetall: "the duplicated result" }]),
      ));
      const applied = applyPruneAnswers(plan, [answer], {
        indices: plan.askRows.map(entry => entry.index), stamps: plan.stamps,
      });
      const gone = new Set(mergedRemoved(applied.removals));
      const live = nodes
        .filter(node => !gone.has(unitIdOf(nodes, node.id)))
        .map(node => node.id);
      assert.ok(live.length >= 1,
        `row: ${row} — a live copy of SAME survives the verdict, saw ${JSON.stringify(live)}`);
      const refused = applied.cancellations ?? [];
      assert.equal(refused.length, 1, `row: ${row} — one cancellation is recorded`);
      assert.equal(
        ["survivor-removed", "last-live-copy"].includes(refused[0]?.reason ?? ""), true,
        `row: ${row} — the reason names the rule: ${refused[0]?.reason ?? "none"}`);
    }],
    ["the keeper is never a class's only live copy once the verdicts land", row => {
      const nodes = [
        readNode({ id: "k1", step: 1, path: "src/a.ts", text: "TRIPLE\n" }),
        readNode({ id: "k2", step: 2, path: "src/b.ts", text: "TRIPLE\n" }),
        readNode({ id: "k3", step: 3, path: "src/b.ts", text: "TRIPLE\n" }),
      ];
      const plan = planOf(nodes);
      assert.ok(liveHolders(nodes, plan, "TRIPLE\n").length >= 1,
        `row: ${row} — the plan leaves a copy the verdicts can be refused against`);
      const answer = JSON.stringify(Object.fromEntries(
        plan.askRows.map(entry => [String(entry.index), { forgetall: "duplicate" }]),
      ));
      const applied = applyPruneAnswers(plan, [answer], {
        indices: plan.askRows.map(entry => entry.index), stamps: plan.stamps,
      });
      const gone = new Set(mergedRemoved(applied.removals));
      const after = nodes.filter(node => !gone.has(unitIdOf(nodes, node.id)));
      assert.ok(after.length >= 1,
        `row: ${row} — the verdict leaves a copy: ${JSON.stringify(after.map(node => node.id))}`);
      assert.equal(
        applied.cancellations?.some(entry =>
          entry.reason === "last-live-copy" || entry.reason === "survivor-removed") ?? false,
        true, `row: ${row} — the refusal is recorded, never silent`);
    }],
  ]);
});

test("ISSUE-333: a forgetall on a located and an unlocated twin never erases the class", () => {
  eachRow([
    ["the located twin keeps when its unlocated twin also forgets", row => {
      const planned = [
        readNode({ id: "t1", step: 1, path: "src/a.ts", text: "TWIN\n" }),
        readNode({ id: "t2", step: 2, path: "src/b.ts", text: "TWIN\n" }),
      ];
      const units = unitsOf(planned);
      const changedBytes = encoder.encode("GONE\n");
      const nodes: readonly ToolResultNode[] = [
        planned[0]!,
        { ...planned[1]!, bytes: changedBytes, sha256: sha256Sync(changedBytes),
          byteLength: changedBytes.length },
      ];
      const plan = planPrunePass({ units, nodes, episodes: [], classes: {}, round: 1 });
      assert.equal(plan.askRows.length, 2, `row: ${row} — both twins are ask rows`);
      const answer = JSON.stringify(Object.fromEntries(
        plan.askRows.map(entry => [String(entry.index), { forgetall: "the twin result" }]),
      ));
      const applied = applyPruneAnswers(plan, [answer], {
        indices: plan.askRows.map(entry => entry.index), stamps: plan.stamps,
      });
      const gone = new Set(mergedRemoved(applied.removals));
      const live = units.filter(unit => !gone.has(unit.id));
      assert.ok(live.length >= 1,
        `row: ${row} — a live copy of TWIN survives the merge, saw ${JSON.stringify(live.map(unit => unit.nodeId))}`);
      assert.deepEqual(live.map(unit => unit.nodeId), ["t1"],
        `row: ${row} — the provable copy is the one that stays`);
      assert.equal(new TextDecoder().decode(nodes[0]!.bytes), "TWIN\n",
        `row: ${row} — the surviving node still holds the class content`);
      const cancelled = applied.cancellations ?? [];
      assert.equal(cancelled.length, 1, `row: ${row} — one cancellation is recorded`);
      assert.equal(cancelled[0]?.reason, "last-live-copy",
        `row: ${row} — the reason names content survival`);
      assert.equal(cancelled[0]?.unitId, units[0]!.id,
        `row: ${row} — the cancellation names the located twin's verdict`);
    }],
    ["a kept unlocated twin is no provable copy either", row => {
      const planned = [
        readNode({ id: "s1", step: 1, path: "src/a.ts", text: "TWIN\n" }),
        readNode({ id: "s2", step: 2, path: "src/b.ts", text: "TWIN\n" }),
      ];
      const units = unitsOf(planned);
      const changedBytes = encoder.encode("GONE\n");
      const nodes: readonly ToolResultNode[] = [
        planned[0]!,
        { ...planned[1]!, bytes: changedBytes, sha256: sha256Sync(changedBytes),
          byteLength: changedBytes.length },
      ];
      const plan = planPrunePass({ units, nodes, episodes: [], classes: {}, round: 1 });
      const byUnit = new Map(plan.askRows.map(entry => [entry.unit.id, entry.index] as const));
      const answer = JSON.stringify({
        [String(byUnit.get(units[0]!.id))]: { forgetall: "the located twin" },
        [String(byUnit.get(units[1]!.id))]: { keepall: true },
      });
      const applied = applyPruneAnswers(plan, [answer], {
        indices: plan.askRows.map(entry => entry.index), stamps: plan.stamps,
      });
      const gone = new Set(mergedRemoved(applied.removals));
      assert.equal(gone.has(units[0]!.id), false,
        `row: ${row} — the located twin's forgetall is cancelled`);
      assert.equal(applied.cancellations?.[0]?.reason, "last-live-copy",
        `row: ${row} — content survival names the cancel`);
    }],
    ["an unlocated twin left alone is no reason to cancel a unique removal", row => {
      const nodes = [readNode({ id: "u1", step: 1, path: "src/a.ts", text: "UNIQUE\n" })];
      const plan = planOf(nodes);
      assert.equal(plan.askRows.length, 1, `row: ${row} — one ask row`);
      const answer = JSON.stringify(Object.fromEntries(
        plan.askRows.map(entry => [String(entry.index), { forgetall: "unique value" }]),
      ));
      const applied = applyPruneAnswers(plan, [answer], {
        indices: plan.askRows.map(entry => entry.index), stamps: plan.stamps,
      });
      assert.deepEqual(mergedRemoved(applied.removals), [unitIdOf(nodes, "u1")],
        `row: ${row} — the unique value's forgetall still applies`);
      assert.deepEqual(applied.cancellations ?? [], [],
        `row: ${row} — nothing is cancelled`);
    }],
  ]);
});

test("bug 6: the guard refuses a proof whose witness another plan in the batch removes", () => {
  eachRow([
    ["a batch that removes the witness leaves nothing, so the guard refuses", row => {
      const older = readNode({ id: "pO", step: 1, path: "src/a.ts", text: "OLD\n", full: true });
      const witness = readNode({ id: "pW", step: 2, path: "src/a.ts", text: "NEW\n", full: true });
      const written = writeNode({ id: "pWw", step: 3, path: "src/a.ts" });
      const nodes: TranscriptNode[] = [assistant(["pO", "pW", "pWw"]), older, witness, written];
      const value = validationFor(nodes);
      const units = unitsOf([older, witness]);
      const olderUnit = units.find(unit => unit.nodeId === "pO");
      const witnessUnit = units.find(unit => unit.nodeId === "pW");
      assert.ok(olderUnit !== undefined && witnessUnit !== undefined, `row: ${row} — both units exist`);
      if (olderUnit === undefined || witnessUnit === undefined) return;
      assert.deepEqual(codes(runChecks({ ...value, plans: [proofPlan(olderUnit, "superseded-by-reread")] })),
        ["proof-unproven"], `row: ${row} — a written witness proves nothing (ADR-0123)`);
      assert.deepEqual(codes(runChecks({ ...value, plans: [proofPlan(witnessUnit, "stale-read")] })),
        [], `row: ${row} — plan B alone is proven`);
      const plans: readonly RulePlan[] = [
        proofPlan(olderUnit, "superseded-by-reread"),
        proofPlan(witnessUnit, "stale-read"),
      ];
      const issues = runChecks({ ...value, plans });
      assert.ok(issues.some(issue => issue.code === "proof-unproven"),
        `row: ${row} — the batch is refused as proof-unproven, saw ${JSON.stringify(issues.map(i => i.code))}`);
      assert.equal(issues.some(issue => issue.nodeId === "pO"), true,
        `row: ${row} — the refusal names the read whose witness is gone`);
    }],
  ]);
});


type TranscriptNode = ToolResultNode | MessageNode;

function assistant(resultIds: readonly string[]): MessageNode {
  const bytes = encoder.encode("assistant bytes");
  return {
    id: "assistant", kind: "message", role: "assistant", bytes,
    sha256: sha256Sync(bytes), byteLength: bytes.length, turnOrdinal: 1, stepOrdinal: 0,
    toolCallIds: resultIds.map(id => `call-${id}`),
  };
}

function validationFor(
  nodes: readonly TranscriptNode[], plans: readonly RulePlan[] = [],
): ValidationInput {
  return {
    input: { kind: "at-rest", eventId: "at-rest-event", reason: "step" },
    snapshot: {
      sessionId: SESSION, revision: "revision-1", currentTurnOrdinal: 2,
      completedThroughTurnOrdinal: 1, currentStepOrdinal: nodes.length, nodes,
      cache: { kind: "warm" as const, watermarkNodeIndex: 0 }, retentionEvidence: [],
    },
    capabilities: {
      mutateResult: true, rewriteHistory: false, atRest: true, liveTokens: false,
      log: true, appendRecords: true, rehydrateOnResume: false, revertHistory: true,
    },
    config: {
      thresholds: { capBytes: 8, capHeadBytes: null, episodeNoNewPathSteps: null,
        sealMaxLatencyTurns: 1 },
      freshZone: { maxNodes: null, maxBytes: null }, sealMode: "append",
      protocol: { barBytes: BAR, minCutFreedBytes: 4096 },
    },
    plans: [...plans],
    sealedEpisodeIds: [], nowMs: 10,
  };
}

function codes(issues: readonly ValidationIssue[]): ValidationCode[] {
  return [...new Set(issues.map(issue => issue.code))];
}

function proofPlan(unit: ProcessingUnit, proofKind: "stale-read" | "superseded-by-reread" | "superseded-read"): RulePlan {
  return {
    ruleId: proofKind,
    baseRevision: "revision-1",
    removals: [{ id: unit.id, title: `proof ${unit.nodeId}`, sources: [{
      source: { ...unit.source }, ranges: [{ ...unit.span.byteRange }],
    }] }],
    notes: [{ id: `receipt:${unit.id}`, kind: "proof-receipt", proofKind,
      removalId: unit.id, unitId: unit.id, path: unit.path ?? unit.nodeId, ranges: [] }],
    operations: [{ kind: "proof", proofKind, removalId: unit.id, unitId: unit.id,
      noteId: `receipt:${unit.id}` }],
  };
}

function runChecks(value: ValidationInput): readonly ValidationIssue[] {
  const c: CheckContext = {
    value,
    nodes: new Map(value.snapshot.nodes.map(node => [node.id, node])),
    episodes: [],
    freshStart: 0,
    issues: [],
    unapplied: [],
  };
  const report = (code: ValidationCode, detail: string): void => {
    c.issues.push({ code, detail, nodeId: null, ruleId: null, operationIndex: null });
  };
  checkInput(value, report);
  checkTranscript(c);
  checkVerdicts(c, value.plans);
  checkSources(c, value.plans);
  checkOperations(c, value.plans);
  checkProofs(c, value.plans);
  return [...c.issues];
}

void buildCandidate;

runSuite("packages/core/test/prune-last-live-copy.test.ts");

