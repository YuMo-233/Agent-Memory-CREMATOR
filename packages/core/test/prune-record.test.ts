import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { PRUNE_ANSWER_REFUSAL_CODES } from "../src/prune/ask-answer.js";
import { LEVEL1_RULES } from "../src/prune/level1.js";
import { applyPruneAnswers } from "../src/prune/pass-answers.js";
import { planPrunePass } from "../src/prune/pass.js";
import type { PrunePassPlan } from "../src/prune/pass.js";
import type { PrunePassApplication } from "../src/prune/pass-merge.js";
import { PRUNE_REMOVAL_ACTIONS, pruneRecordOf } from "../src/prune/record.js";
import type { PruneRecordedFields } from "../src/prune/record.js";
import type { PathEvidence, ToolEvidence, ToolResultNode } from "../src/types/transcript.js";
import type { ToolCallArgumentsNode } from "../src/types/transcript.js";
import type { TelemetryEvent } from "../src/types/telemetry.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";

const encoder = new TextEncoder();
const SESSION = "session-record";

function evidenceOf(target: string | null = null, paths: readonly PathEvidence[] = []): ToolEvidence {
  return {
    kind: "read",
    target: target === null ? null : { key: target, label: target },
    paths,
    source: { nodeId: "", sha256: "", byteLength: 0 },
    sourceRecallId: null,
  };
}

function hit(pathKey: string): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 1, byteLength: 4, outcome: "hit" };
}

function nodeOf(id: string, text: string, target: string): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal: 1, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidenceOf(target, [hit(target)]), source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

const SAME = "export const a = 1;\n";

function nodes(): readonly ToolResultNode[] {
  return [
    nodeOf("r1", SAME, "src/a.ts"),
    nodeOf("r2", SAME, "src/a.ts"),
    nodeOf("b", "beta one\nbeta two\n", "src/b.ts"),
    nodeOf("c", "gamma line\n", "src/c.ts"),
    nodeOf("d", "delta line\n", "src/d.ts"),
  ];
}

function unitsOf(all: readonly ToolResultNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return all.flatMap(node => tracker.unitsFor(node));
}

function planOf(all: readonly ToolResultNode[], dedupe = false): PrunePassPlan {
  return planPrunePass({ units: unitsOf(all), nodes: all, episodes: [], round: 3,
    grammar: "3option",
    classes: dedupe ? { supersededByReread: true } : {} });
}

function answerOf(plan: PrunePassPlan, texts: readonly string[]): PrunePassApplication {
  return applyPruneAnswers(plan, texts, {
    indices: plan.askRows.map(row => row.index),
    stamps: plan.stamps,
  });
}

function rereadNodes(): readonly ToolResultNode[] {
  return [
    nodeOf("o1", "export const a = 1;\n", "src/a.ts"),
    nodeOf("o2", "export const a = 2;\nexport const b = 3;\n", "src/a.ts"),
    nodeOf("b", "beta one\nbeta two\n", "src/b.ts"),
  ].map(node => ({ ...node, evidence: { ...node.evidence,
    paths: node.evidence.paths.map(path => ({ ...path, coverage: "full" as const })) } }));
}

interface At {
  eq(actual: unknown, expected: unknown, detail: string): void;
  deep(actual: unknown, expected: unknown, detail: string): void;
}

function at(row: string): At {
  return {
    eq: (actual, expected, detail) => { assert.equal(actual, expected, `row: ${row} — ${detail}`); },
    deep: (actual, expected, detail) => { assert.deepEqual(actual, expected, `row: ${row} — ${detail}`); },
  };
}

interface RecordCase {
  readonly row: string;
  readonly plan: PrunePassPlan;
  readonly application: PrunePassApplication | null;
  readonly check: (a: At, record: PruneRecordedFields) => void;
}

const ZERO_L1 = { "stale-exact-reread": 0, "closed-episode": 0, "byte-identical-duplicates": 0 } as const;

function recordCases(): readonly RecordCase[] {
  const askedPlan = planOf(nodes());
  const messy = ['{"1":{"forgetall":"a stale copy"},'
    + '"2":{"keeplines":[[1,1],"dropped the second line"]},'
    + '"3":{"forgetall":"x"},"3":{"keepall":true},"9":{"forgetall":"nowhere"}}'];
  const dedupePlan = planOf(rereadNodes(), true);
  return [
    {
      row: "an asked pass counts L1 by rule, L2 by action, refusals by code and rejections",
      plan: askedPlan,
      application: answerOf(askedPlan, messy),
      check: (a, record) => {
        a.deep(record, {
          round: 3,
          l1RemovalCount: {
            "stale-exact-reread": 0, "closed-episode": 0, "byte-identical-duplicates": 0,
          },
          dedupeCount: {
            "superseded-by-reread": 0, "call-echo": 0, "launch-receipt": 0, "harness-copy": 0,
          },
          l2RemovalCount: { keeplines: 1, forgetall: 1, forgetlines: 0 },
          refusedCount: {
            "missing-index": 1, "duplicate-index": 1, "malformed-row": 0,
            "answer-not-an-object": 0, "answer-unreadable": 0,
            "action-not-in-grammar": 0, "spans-outside-result": 0,
          },
          rejectedCount: 1,
          estTokens: { l1RemovalsBytes: 0, dedupeRemovalsBytes: 0, askTableTokens: 115, total: 115 },
          tableAttempts: [],
          passAttempts: { tables: 0, carried: 0, reasked: 0, finalRefusals: 0, deferred: 0 },
        }, "the whole record");
        const text = JSON.stringify(record);
        for (const unitId of askedPlan.units.map(unit => unit.id)) {
          a.eq(text.includes(unitId), false, `the record names no unit (${unitId})`);
        }
        a.eq(/recall:sha256:|intent:sha256:/.test(text), false, "no recall or intent hash appears");
        a.eq(/"recallId"|"recall"|"receipt"|"intentId"|"intent"/.test(text), false,
          "no receipt or intent vocabulary appears");
      },
    },
    {
      row: "an unasked pass counts only what the plan proved, and refuses nothing",
      plan: askedPlan,
      application: null,
      check: (a, record) => {
        a.eq(askedPlan.l1.removals.length, 1, "an L1 proof exists and is counted (ADR-0020)");
        a.deep(record.l1RemovalCount,
          { "stale-exact-reread": 1, "closed-episode": 0, "byte-identical-duplicates": 0 },
          "the L1 count");
        a.deep(record.l2RemovalCount, { keeplines: 0, forgetall: 0, forgetlines: 0 },
          "nothing was asked, so no action was counted");
        a.deep(record.refusedCount,
          Object.fromEntries(PRUNE_ANSWER_REFUSAL_CODES.map(code => [code, 0])),
          "nothing was asked, so nothing was refused");
        a.eq(record.rejectedCount, 0, "nothing was asked, so nothing was rejected");
      },
    },
    {
      row: "an unasked dedupe pass counts its class and leaves the L1 keys alone",
      plan: dedupePlan,
      application: null,
      check: (a, unasked) => {
        a.eq(dedupePlan.dedupe.removals.length, 1, "the earlier read of src/a.ts");
        a.deep(unasked.dedupeCount, {
          "superseded-by-reread": 1, "call-echo": 0, "launch-receipt": 0, "harness-copy": 0,
        }, "the dedupe count carries its class");
        a.deep(Object.keys(unasked.l1RemovalCount), [...LEVEL1_RULES], "the L1 key set");
        a.deep(unasked.l1RemovalCount, ZERO_L1, "the L1 count is a measured zero");
        a.eq(unasked.estTokens.l1RemovalsBytes, 0, "no L1 removal is priced");
        a.eq(unasked.estTokens.dedupeRemovalsBytes, 20, "the dedupe burn is priced in bytes");
        a.eq(unasked.estTokens.total, unasked.estTokens.askTableTokens + 5,
          "the recorded total carries the dedupe burn");
      },
    },
    {
      row: "an asked dedupe pass counts the merged removal once and never as judged",
      plan: dedupePlan,
      application: answerOf(dedupePlan, ['{"1":{"keepall":true},"2":{"keepall":true}}']),
      check: a => {
        const applied = answerOf(dedupePlan, ['{"1":{"keepall":true},"2":{"keepall":true}}']);
        a.deep(applied.removals.map(removal => removal.origin), ["dedupe"],
          "the document's one removal is the dedupe's");
        const asked = pruneRecordOf(dedupePlan, applied);
        const unasked = pruneRecordOf(dedupePlan, null);
        a.deep(asked.dedupeCount, unasked.dedupeCount, "the dedupe count is unchanged by the ask");
        a.deep(asked.l1RemovalCount, unasked.l1RemovalCount, "the L1 count is unchanged by the ask");
        a.deep(asked.l2RemovalCount, { keeplines: 0, forgetall: 0, forgetlines: 0 },
          "a dedupe removal never lands in the judged counts");
        a.eq(asked.refusedCount["missing-index"], 0, "both ask rows were answered");
      },
    },
  ];
}

test("the record counts what each layer proved — one row per pass", () => {
  for (const expected of recordCases()) {
    expected.check(at(expected.row), pruneRecordOf(expected.plan, expected.application));
  }
});


test("nokeepall: a literal keepall is counted as action-not-in-grammar, once", () => {
  const all = nodes();
  const plan = planPrunePass({
    units: unitsOf(all), nodes: all, episodes: [], round: 3, classes: {},
    grammar: "nokeepall",
  });
  const record = pruneRecordOf(plan, answerOf(plan, [
    '{"1":{"keepall":true},"2":{"forgetall":"stale"},"3":{"forgetall":"stale"},'
    + '"4":{"forgetall":"stale"}}',
  ]));
  assert.equal(record.refusedCount["action-not-in-grammar"], 1,
    "the terminal gate refusal is counted under its own code");
  assert.equal(record.l2RemovalCount.keeplines, 0,
    "a refused keepall removes nothing");
  assert.equal(record.l2RemovalCount.forgetall, 3,
    "the three real forgetall rows are still counted");
});


function argumentsNodeOf(id: string, text: string): ToolCallArgumentsNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return { kind: "tool-call-arguments", id, callId: "call-a", parentMessageNodeId: "message-1",
    turnOrdinal: 1, stepOrdinal: 1, bytes, sha256, byteLength: bytes.length };
}

test("ADR-0079: a withheld verdict is counted as neither a removal nor a refusal", () => {
  const all = nodes();
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  const args = argumentsNodeOf("args-record", '{"file_path":"src/a.ts"}\n');
  const units = [...unitsOf(all), ...tracker.unitsFor(args)];
  const argsUnit = units[units.length - 1]!;
  const plan = planPrunePass({ units, nodes: all, episodes: [], round: 3, grammar: "3option",
    classes: {} });
  assert.equal(plan.askOnly.has(argsUnit.id), true, "the arguments unit is ask-only");
  const application = answerOf(plan, ['{"1":{"keepall":true},"2":{"keepall":true},'
    + '"3":{"keepall":true},"4":{"keepall":true},"5":{"forgetall":"stale arguments"}}']);
  assert.deepEqual(application.removals.map(removal => removal.origin), ["l1"],
    "only L1's byte proof removes; the withheld verdict does not");
  assert.deepEqual(application.withheld, [{ unitId: argsUnit.id, kind: "tool-call-arguments",
    action: "forgetall", answeredInRound: 3, keepWhole: false }],
    "the verdict is recorded as withheld");
  assert.equal(application.kept.includes(argsUnit.id), true,
    "its bytes stay, so the unit is kept");

  const record = pruneRecordOf(plan, application);
  assert.deepEqual(record.l2RemovalCount, { keeplines: 0, forgetall: 0, forgetlines: 0 },
    "a withheld verdict never lands in the judged removal counts");
  assert.deepEqual(record.refusedCount, Object.fromEntries(
    PRUNE_ANSWER_REFUSAL_CODES.map(code => [code, 0])),
  "and it is not a refusal");
  assert.equal(JSON.stringify(record).includes(argsUnit.id), false,
    "the record still names no unit");
});

runSuite("packages/core/test/prune-record.test.ts");

