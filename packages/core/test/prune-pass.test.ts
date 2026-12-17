import assert from "node:assert/strict";
import { runSuite, test } from "../../../test/support/cases.mjs";
import { planVerdicts } from "../src/engine/planning.js";
import { renderPruneAskTable } from "../src/prune/ask.js";
import { estimatePassTokens, planPrunePass } from "../src/prune/pass.js";
import { applyPruneAnswers } from "../src/prune/pass-answers.js";
import type { PrunePassPlan } from "../src/prune/pass.js";
import type {
  AssistantReasoningNode, PathEvidence, SessionSnapshot, ToolCallArgumentsNode, ToolEvidence,
  ToolResultNode,
} from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";

const encoder = new TextEncoder();
const SESSION = "session-1";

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

function evidenceOf(
  kind: ToolEvidence["kind"],
  target: string | null = null,
  paths: readonly PathEvidence[] = [],
): ToolEvidence {
  return {
    kind,
    target: target === null ? null : { key: target, label: target },
    paths,
    source: { nodeId: "", sha256: "", byteLength: 0 },
    sourceRecallId: null,
  };
}

function hit(pathKey: string): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 3, byteLength: 8, outcome: "hit" };
}

function hitFull(pathKey: string): PathEvidence {
  return { ...hit(pathKey), coverage: "full" };
}

function nodeOf(
  id: string, text: string, evidence: ToolEvidence, stepOrdinal: number,
): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidence, source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

function unitsOf(nodes: readonly ToolResultNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return nodes.flatMap(node => tracker.unitsFor(node));
}

const SAME = "export const a = 1;\n";

function fixture(): readonly ToolResultNode[] {
  return [
    nodeOf("r1", SAME, evidenceOf("read", "src/a.ts", [hit("src/a.ts")]), 1),
    nodeOf("r2", SAME, evidenceOf("read", "src/a.ts", [hit("src/a.ts")]), 3),
    nodeOf("b", "beta body one\nbeta body two\n", evidenceOf("read", "src/b.ts", [hit("src/b.ts")]), 4),
    nodeOf("c", "gamma line\n", evidenceOf("read", "src/c.ts", [hit("src/c.ts")]), 5),
    nodeOf("d", "delta line\n", evidenceOf("read", "src/d.ts", [hit("src/d.ts")]), 6),
    nodeOf("e", "epsilon line\n", evidenceOf("read", "src/e.ts", [hit("src/e.ts")]), 7),
    nodeOf("f", "zeta line\n", evidenceOf("read", "src/f.ts", [hit("src/f.ts")]), 8),
  ];
}

function rereadFixture(): readonly ToolResultNode[] {
  return [
    nodeOf("o1", "export const a = 1;\n",
      evidenceOf("read", "src/a.ts", [hitFull("src/a.ts")]), 1),
    nodeOf("o2", "export const a = 2;\nexport const b = 3;\n",
      evidenceOf("read", "src/a.ts", [hitFull("src/a.ts")]), 3),
    nodeOf("b", "beta body one\nbeta body two\n",
      evidenceOf("read", "src/b.ts", [hit("src/b.ts")]), 4),
    nodeOf("c", "gamma line\n",
      evidenceOf("read", "src/c.ts", [hit("src/c.ts")]), 5),
  ];
}

const ASKED_IDS = ["r2", "b", "c", "d", "e", "f"] as const;

function unitIdOf(nodes: readonly ToolResultNode[], nodeId: string): string {
  const node = nodes.find(candidate => candidate.id === nodeId);
  assert.ok(node, `missing node ${nodeId}`);
  const unit = unitsOf([node])[0];
  assert.ok(unit, `missing unit for ${nodeId}`);
  return unit.id;
}

function idsOf(nodes: readonly ToolResultNode[], names: readonly string[]): readonly string[] {
  return names.map(id => unitIdOf(nodes, id));
}

function planOf(
  nodes: readonly ToolResultNode[],
  options: { readonly round?: number; readonly grammar?: "3option" | "nokeepall" } = {},
): PrunePassPlan {
  return planPrunePass({
    units: unitsOf(nodes), nodes, episodes: [], classes: {},
    round: options.round ?? 1,
    grammar: options.grammar ?? "3option",
  });
}

function indicesOf(plan: PrunePassPlan): readonly number[] {
  return plan.askRows.map(row => row.index);
}

function answerOf(plan: PrunePassPlan, texts: readonly string[]) {
  return applyPruneAnswers(plan, texts, { indices: indicesOf(plan), stamps: plan.stamps });
}


test("L1 runs first and the ask is exactly its kept list, numbered once, deterministically", () => {
  eachRow([
    ["L1 runs first: its stale copy is a removal and never an ask row", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      assert.deepEqual(plan.l1.removals.map(removal => removal.unitId), [unitIdOf(nodes, "r1")],
        `row: ${row} — L1 removes the stale copy`);
      assert.deepEqual(plan.askRows.map(entry => entry.unit.id), idsOf(nodes, ASKED_IDS),
        `row: ${row} — the ask lists every kept unit`);
    }],
    ["the ask covers exactly L1's kept list, numbered in transcript order", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      assert.deepEqual(plan.askRows.map(entry => entry.unit.id), plan.l1.kept,
        `row: ${row} — the ask is L1's kept list`);
      assert.deepEqual(indicesOf(plan), [1, 2, 3, 4, 5, 6],
        `row: ${row} — indices ascend from one`);
      const before = structuredClone(nodes);
      assert.deepEqual(planOf(nodes), plan, `row: ${row} — a second plan is deep-equal`);
      assert.deepEqual(nodes, before, `row: ${row} — the inputs are untouched`);
    }],
    ["Ruling 8: a kept unit with no reference anywhere is still asked", row => {
      const orphan = nodeOf("orphan", "unreferenced body\n", evidenceOf("other", null), 9);
      const nodes = [...fixture(), orphan];
      const plan = planOf(nodes);
      const unitId = unitIdOf(nodes, "orphan");
      assert.equal(plan.l1.removals.some(removal => removal.unitId === unitId), false,
        `row: ${row} — nothing removes the orphan`);
      assert.equal(plan.l1.kept.includes(unitId), true, `row: ${row} — L1 keeps the orphan`);
      assert.equal(plan.askRows.some(entry => entry.unit.id === unitId), true,
        `row: ${row} — the ask offers the orphan`);
    }],
    ["every L1-kept unit appears in exactly one table, and the tables are the ask", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      const split = planPrunePass({
        units: unitsOf(nodes), nodes, episodes: [], classes: {}, round: 1,
        grammar: "3option",
      });
      for (const chosen of [plan, split]) {
        const flat = chosen.tables.flatMap(table => table.rows);
        assert.deepEqual(flat, chosen.askRows, `row: ${row} — the tables are the ask`);
        for (const entry of chosen.askRows) {
          assert.equal(flat.filter(candidate => candidate.index === entry.index).length, 1,
            `row: ${row} — index ${String(entry.index)} appears once`);
        }
      }
      assert.equal(split.tables.length, 1,
        `row: ${row} — no row cap: the whole ask is one table`);
      assert.deepEqual(split.tables.flatMap(table => table.rows.map(entry => entry.index)),
        indicesOf(split), `row: ${row} — a split renumbers nothing`);
      assert.deepEqual(indicesOf(split), indicesOf(plan), `row: ${row} — the split keeps the indices`);
    }],
    ["stamps carry the round and the row's own unit; duplicates are planned once", row => {
      const nodes = fixture();
      const plan = planOf(nodes, { round: 7 });
      assert.equal(plan.round, 7, `row: ${row} — the round rides the plan`);
      for (const entry of plan.askRows) {
        assert.deepEqual(plan.stamps.get(entry.index), { unitId: entry.unit.id, answeredInRound: 7 },
          `row: ${row} — index ${String(entry.index)} is stamped with its own unit`);
      }
      const doubled = planPrunePass({
        units: [...unitsOf(nodes), ...unitsOf(nodes)], nodes, episodes: [], classes: {},
        round: 1,
      });
      assert.deepEqual(doubled.askRows.map(entry => entry.unit.id),
        plan.askRows.map(entry => entry.unit.id), `row: ${row} — a duplicate unit is asked once`);
      assert.deepEqual(doubled.units.map(unit => unit.id), plan.units.map(unit => unit.id),
        `row: ${row} — a duplicate unit is counted once`);
    }],
  ]);
});



test("a mixed answer merges its actions and every refusal keeps; a split answer set merges the same", () => {
  eachRow([
    ["a mixed answer merges keepall/keeplines/forgetall, and every refusal keeps", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      const text = '{"1":{"keepall":true},'
        + '"2":{"keeplines":[[1,1],"dropped the trailing line"]},'
        + '"3":{"forgetall":"an old build log"},'
        + '"4":{"forgetall":"first claim"},"4":{"keepall":true},'
        + '"5":{"keepall":true},"9":{"forgetall":"nowhere"}}';
      const applied = answerOf(plan, [text]);
      assert.deepEqual(applied.removals.map(removal =>
        [removal.unitId, removal.origin, removal.origin === "dedupe" ? removal.rule : removal.action]), [
        [unitIdOf(nodes, "r1"), "l1", "forgetall"],
        [unitIdOf(nodes, "b"), "l2", "keeplines"],
        [unitIdOf(nodes, "c"), "l2", "forgetall"],
      ], `row: ${row} — the merged removal list`);
      const keeplines = applied.removals[1];
      assert.ok(keeplines?.origin === "l2" && keeplines.action === "keeplines",
        `row: ${row} — index 2 is a keeplines removal`);
      if (!(keeplines?.origin === "l2" && keeplines.action === "keeplines")) return;
      assert.deepEqual(keeplines.ranges, [{ from: 1, to: 1 }], `row: ${row} — the spans are normalised`);
      assert.equal(keeplines.keeplinesSummary, "dropped the trailing line",
        `row: ${row} — the summary travels verbatim`);
      assert.equal(keeplines.answeredInRound, 1, `row: ${row} — the round is recorded`);
      const forgetall = applied.removals[2];
      assert.ok(forgetall?.origin === "l2" && forgetall.action === "forgetall",
        `row: ${row} — index 3 is a forgetall removal`);
      if (forgetall?.origin === "l2" && forgetall.action === "forgetall") {
        assert.equal(forgetall.summary, "an old build log", `row: ${row} — the descriptor travels`);
      }
      assert.deepEqual(applied.kept, idsOf(nodes, ["r2", "d", "e", "f"]),
        `row: ${row} — refused and kept units stay`);
      assert.deepEqual(applied.refused.map(entry => [entry.unitId, entry.index, entry.code]), [
        [unitIdOf(nodes, "d"), 4, "duplicate-index"],
        [unitIdOf(nodes, "f"), 6, "missing-index"],
      ], `row: ${row} — the refusals and their codes`);
      assert.deepEqual(applied.rejected.map(entry => [entry.key, entry.code, entry.answerIndex]),
        [["9", "out-of-range", 0]], `row: ${row} — a stray index names no unit`);
    }],
    ["an empty or unreadable answer keeps every asked unit", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      const none = answerOf(plan, []);
      assert.deepEqual(none.removals.map(removal => removal.origin), ["l1"],
        `row: ${row} — no answer still leaves L1's removal`);
      assert.deepEqual(none.refused.map(entry => entry.code),
        Array.from({ length: 6 }, () => "missing-index"), `row: ${row} — no answer is a missing index`);
      assert.deepEqual(none.kept, idsOf(nodes, ASKED_IDS), `row: ${row} — every asked unit is kept`);
      const garbage = answerOf(plan, ["not json"]);
      assert.deepEqual(garbage.refused.map(entry => entry.code),
        Array.from({ length: 6 }, () => "answer-unreadable"), `row: ${row} — garbage is unreadable`);
      assert.deepEqual(garbage.kept, none.kept, `row: ${row} — garbage keeps the same units`);
    }],
    ["a split answer set merges exactly like one answer, and duplicates keep", row => {
      const nodes = fixture();
      const plan = planOf(nodes);
      const whole = '{"1":{"keepall":true},"2":{"forgetall":"two"},"3":{"keeplines":[[1,1],"cut"]},'
        + '"4":{"keepall":true},"5":{"forgetall":"five"},"6":{"keepall":true}}';
      const first = '{"1":{"keepall":true},"2":{"forgetall":"two"},"3":{"keeplines":[[1,1],"cut"]}}';
      const second = '{"4":{"keepall":true},"5":{"forgetall":"five"},"6":{"keepall":true}}';
      assert.deepEqual(answerOf(plan, [first, second]), answerOf(plan, [whole]),
        `row: ${row} — a split merges like one answer`);
      const split = answerOf(plan, [first, second]);
      for (const removal of split.removals) {
        if (removal.origin === "l2") {
          assert.equal(removal.answeredInRound, 1, `row: ${row} — one shared index space, one round`);
        }
      }
      const both = answerOf(plan, ['{"1":{"forgetall":"one"}}', '{"1":{"forgetall":"again"}}']);
      assert.equal(both.removals.some(removal => removal.unitId === unitIdOf(nodes, "r2")), false,
        `row: ${row} — an ambiguous index removes nothing`);
      assert.deepEqual(both.refused[0]?.code, "duplicate-index",
        `row: ${row} — an ambiguous index is a duplicate`);
      assert.equal(both.refused[0]?.unitId, unitIdOf(nodes, "r2"),
        `row: ${row} — the refusal names the shadowed unit`);
    }],
  ]);
});





test("an absent grammar plans nokeepall, the shipped bulk default", () => {
  const nodes = fixture();
  const plan = planPrunePass({ units: unitsOf(nodes), nodes, episodes: [], classes: {}, round: 1 });
  assert.equal(plan.grammar, "nokeepall",
    "the absent grammar is the shipped two-verdict default, never 3option");
  const suffixTokens = plan.tables.reduce((sum, table) =>
    sum + Math.ceil(encoder.encode(renderPruneAskTable(
      table.rows, undefined, { grammar: "nokeepall" })).length / 4), 0);
  assert.equal(estimatePassTokens(plan).askTableTokens, suffixTokens,
    "the estimate renders the default grammar's table");
});


test("ISSUE-1022: skill calls are exempt from tier-1 planning", () => {
  const skillOne = nodeOf("skill-1", "same skill body\n", evidenceOf("other"), 1);
  const skillTwo = nodeOf("skill-2", "same skill body\n", evidenceOf("other"), 2);
  const read = nodeOf("read-1", "read body\n",
    evidenceOf("read", "src/r.ts", [hit("src/r.ts")]), 3);
  const nodes = [skillOne, skillTwo, read];
  const plan = planPrunePass({
    units: unitsOf(nodes), nodes, episodes: [], classes: {}, round: 1,
    callFacts: new Map([
      [skillOne.id, { toolName: "skill" }],
      [skillTwo.id, { toolName: "skill" }],
    ]),
  });
  assert.deepEqual(plan.units.map(unit => unit.nodeId), [read.id],
    "a skill result is not a tier-1 unit, even when it duplicates another skill result");
  assert.deepEqual(plan.askRows.map(row => row.unit.nodeId), [read.id],
    "tier 1 never offers a skill result to the model");
  assert.deepEqual(plan.l1.removals, [], "L1 cannot remove a skill result");
});


function argumentsNodeOf(id: string, text: string): ToolCallArgumentsNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return { kind: "tool-call-arguments", id, callId: "call-a", parentMessageNodeId: "message-1",
    turnOrdinal: 1, stepOrdinal: 1, bytes, sha256, byteLength: bytes.length };
}

function reasoningNodeOf(id: string, text: string, turnOrdinal = 1, stepOrdinal = 1):
  AssistantReasoningNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return { kind: "assistant-reasoning", id, parentMessageNodeId: "message-1",
    blockOrdinals: [0, 2], turnOrdinal, stepOrdinal, bytes, sha256,
    byteLength: bytes.length };
}

function unitOfNode(node: ToolCallArgumentsNode | AssistantReasoningNode | ToolResultNode) {
  const unit = new UnitTracker({ sessionId: SESSION, barBytes: 1 }).unitsFor(node)[0];
  assert.ok(unit, `missing unit for ${node.id}`);
  return unit;
}

function scopeSnapshot(result: ToolResultNode, scopeNodes: readonly (ToolCallArgumentsNode
  | AssistantReasoningNode)[]): SessionSnapshot {
  return { sessionId: SESSION, revision: "revision-1", currentTurnOrdinal: 1,
    completedThroughTurnOrdinal: 1, currentStepOrdinal: 1, nodes: [result],
    scopeNodes, cache: { kind: "unknown" }, retentionEvidence: [] };
}

test("ADR-0079: a scope unit is tabled but withheld — never L1, contents, removals or a plan", () => {
  const result = fixture()[2]!;
  const args = argumentsNodeOf("args-1", '{"file_path":"src/a.ts"}\n');
  const reasoning = reasoningNodeOf("reason-1", "considering the next read\n");
  const units = [unitOfNode(result), unitOfNode(args), unitOfNode(reasoning)];
  const [resultUnit, argsUnit, reasoningUnit] = units as [ProcessingUnit, ProcessingUnit, ProcessingUnit];
  const plan = planPrunePass({
    units, nodes: [result], episodes: [], classes: {}, round: 1, grammar: "3option",
  });

  assert.deepEqual([...plan.askOnly].sort(), [argsUnit.id, reasoningUnit.id].sort(),
    "both scope kinds are ask-only");
  assert.equal(plan.askOnly.has(resultUnit.id), false, "a tool result is never ask-only");
  assert.deepEqual(plan.alreadyWithheld, [], "nothing was judged before this pass");
  assert.deepEqual(plan.askRows.map(row => row.unit.id),
    [resultUnit.id, argsUnit.id, reasoningUnit.id], "the ask tables both kinds");
  assert.deepEqual(plan.l1.kept, [resultUnit.id], "L1 sees the removable unit only");
  assert.deepEqual(plan.l1.removals, [], "a scope unit is never an L1 removal");
  assert.deepEqual(plan.contents.map(copy => copy.unitId), [resultUnit.id],
    "contents describe the removable unit only");
  assert.deepEqual(plan.cancellations, [], "a scope unit can cancel nothing");
  assert.equal(plan.units.length, 3, "the plan still holds every unit");

  const applied = answerOf(plan, ['{"1":{"keepall":true},'
    + '"2":{"forgetall":"stale arguments"},"3":{"forgetall":"stale reasoning"}}']);
  assert.deepEqual(applied.removals, [], "no verdict on a scope unit becomes a removal");
  assert.deepEqual(applied.withheld, [
    { unitId: argsUnit.id, kind: "tool-call-arguments", action: "forgetall",
      answeredInRound: 1, keepWhole: false },
    { unitId: reasoningUnit.id, kind: "assistant-reasoning", action: "forgetall",
      answeredInRound: 1, keepWhole: false },
  ], "both verdicts are recorded as withheld");
  assert.deepEqual(applied.kept, [resultUnit.id, argsUnit.id, reasoningUnit.id],
    "a withheld unit's bytes stay, so it is kept");
  assert.deepEqual(applied.refused, [], "a withheld verdict is not a refusal");

  const snapshot = scopeSnapshot(result, [args, reasoning]);
  const plans = planVerdicts(snapshot, plan.units, { round: 1, verdicts: [{
    unitId: argsUnit.id, action: "forgetall", summary: "stale arguments", answeredInRound: 1,
  }] });
  assert.deepEqual(plans, [], "a withheld unit never reaches the planner");
});

test("ADR-0079: a withheld unit's identical bytes never cancel a real removal", () => {
  const shared = "a payload both kinds hold\n";
  const result = nodeOf("r-shared", shared, evidenceOf("other", null), 1);
  const args = argumentsNodeOf("args-shared", shared);
  const units = [unitOfNode(result), unitOfNode(args)];
  const [resultUnit, argsUnit] = units as [ProcessingUnit, ProcessingUnit];
  const plan = planPrunePass({
    units, nodes: [result], episodes: [], classes: {}, round: 1, grammar: "3option",
  });

  assert.deepEqual(plan.contents.map(copy => [copy.unitId, copy.contentSha256, copy.byteLength]),
    [[resultUnit.id, resultUnit.source.sha256, resultUnit.byteLength]],
  "contents name the removable copy only");
  assert.equal(argsUnit.source.sha256, resultUnit.source.sha256, "the twin identity is identical");
  assert.equal(argsUnit.byteLength, resultUnit.byteLength, "and so is its byte length");

  const applied = answerOf(plan, ['{"1":{"forgetall":"the shared payload"},"2":{"keepall":true}}']);
  assert.deepEqual(applied.removals.map(removal => removal.unitId), [resultUnit.id],
    "the real removal stands");
  assert.deepEqual(applied.cancellations, [],
    "the unlocatable scope twin cancels nothing");
});

test("ADR-0079: a keep on a scope unit is a withheld verdict, not a refusal and not a re-ask",
  () => {
    const result = fixture()[2]!;
    const args = argumentsNodeOf("args-keep", '{"file_path":"src/a.ts"}\n');
    const units = [unitOfNode(result), unitOfNode(args)];
    const argsUnit = units[1]!;
    const plan = planPrunePass({
      units, nodes: [result], episodes: [], classes: {}, round: 1, grammar: "nokeepall",
    });
    const applied = answerOf(plan, ['{"1":{"keeplines":[[1,2]],"summary":"None"},'
      + '"2":{"keeplines":[[1,1]],"summary":"None"}}']);
    assert.deepEqual(applied.removals, [], "a keep on either kind removes nothing");
    assert.deepEqual(applied.withheld, [{ unitId: argsUnit.id, kind: "tool-call-arguments",
      action: "keepall", answeredInRound: 1, keepWhole: true }],
    "the scope row's keep is recorded as a withheld verdict");
    assert.deepEqual(applied.refused, [], "and it is not a grammar refusal");
    assert.equal(applied.kept.includes(argsUnit.id), true, "its bytes stay");
  });

runSuite("packages/core/test/prune-pass.test.ts");
