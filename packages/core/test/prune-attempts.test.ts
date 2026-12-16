import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { planCarryOver } from "../src/prune/ask-carry.js";
import type { PruneCarryOverPlan } from "../src/prune/ask-carry.js";
import { parsePruneAnswer } from "../src/prune/ask-answer.js";
import type { PruneAnswerRefusalCode, PruneAnswerRow } from "../src/prune/ask-answer.js";
import { summarizePassAttempts, summarizeTableAttempt } from "../src/prune/attempts.js";
import { applyPruneAnswers } from "../src/prune/pass-answers.js";
import { planPrunePass } from "../src/prune/pass.js";
import type { PrunePassPlan } from "../src/prune/pass.js";
import { pruneRecordOf } from "../src/prune/record.js";
import type { PathEvidence, ToolEvidence, ToolResultNode } from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";

const encoder = new TextEncoder();
const SESSION = "session-attempts";

function evidenceOf(target: string, paths: readonly PathEvidence[]): ToolEvidence {
  return {
    kind: "read", target: { key: target, label: target }, paths,
    source: { nodeId: "", sha256: "", byteLength: 0 }, sourceRecallId: null,
  };
}

function hit(pathKey: string): PathEvidence {
  return { pathKey, displayPath: pathKey, title: null, lineCount: 2, byteLength: 8, outcome: "hit" };
}

function nodeOf(id: string, text: string, stepOrdinal: number): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidenceOf(`src/${id}.ts`, [hit(`src/${id}.ts`)]),
      source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

function nodes(): readonly ToolResultNode[] {
  return [
    nodeOf("a", "alpha one\nalpha two\n", 1),
    nodeOf("b", "beta one\nbeta two\n", 2),
    nodeOf("c", "gamma one\ngamma two\n", 3),
    nodeOf("d", "delta one\ndelta two\n", 4),
  ];
}

function unitsOf(all: readonly ToolResultNode[]): readonly ProcessingUnit[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return all.flatMap(node => tracker.unitsFor(node));
}

function planOf(all: readonly ToolResultNode[]): PrunePassPlan {
  return planPrunePass({
    units: unitsOf(all), nodes: all, episodes: [], classes: {}, round: 1,
    grammar: "3option",
  });
}

function unitIdOf(all: readonly ToolResultNode[], nodeId: string): string {
  return unitsOf([all.find(node => node.id === nodeId)!])[0]!.id;
}

function answerOf(plan: PrunePassPlan, texts: readonly string[]) {
  return applyPruneAnswers(plan, texts, {
    indices: plan.askRows.map(row => row.index), stamps: plan.stamps,
  });
}

function outcomesOf(plan: PrunePassPlan, text: string): readonly PruneAnswerRow[] {
  return parsePruneAnswer(text, {
    indices: plan.askRows.map(row => row.index), stamps: plan.stamps,
  }).rows;
}

function nodeNameOf(all: readonly ToolResultNode[], unitId: string): string {
  const found = all.find(node => unitIdOf(all, node.id) === unitId);
  assert.ok(found !== undefined, `no fixture node owns unit ${unitId}`);
  return found.id;
}


interface MergeRow {
  readonly name: string;
  readonly texts: readonly string[];
  readonly removals: readonly string[];
  readonly refusals: readonly {
    readonly node: string;
    readonly code: PruneAnswerRefusalCode;
    readonly answerIndex: number | null;
  }[];
}

const MERGE_ROWS: readonly MergeRow[] = [
  { name: "one valid answer outranks a later unreadable text",
    texts: ['{"1":{"forgetall":"a stale log"}}', "not json"],
    removals: ["a"],
    refusals: ["b", "c", "d"].map(node =>
      ({ node, code: "answer-unreadable", answerIndex: 1 })) },
  { name: "two valid answers for one index are ambiguous, so the unit is kept",
    texts: ['{"1":{"forgetall":"first attempt"}}', '{"1":{"forgetall":"second attempt"}}'],
    removals: [],
    refusals: [{ node: "a", code: "duplicate-index", answerIndex: null },
      ...["b", "c", "d"].map(node =>
        ({ node, code: "missing-index" as const, answerIndex: 1 }))] },
  { name: "all attempts refused: the LAST attempt's code is reported",
    texts: ["not json", '{"1":{"keeplines":[[9,1],"out of range"]}}'],
    removals: [],
    refusals: [{ node: "a", code: "malformed-row", answerIndex: 1 },
      ...["b", "c", "d"].map(node =>
        ({ node, code: "missing-index" as const, answerIndex: 1 }))] },
  { name: "a malformed later row never undoes an earlier valid answer",
    texts: ['{"2":{"forgetall":"the second half"}}', '{"2":{"forgetall":42}}'],
    removals: ["b"],
    refusals: ["a", "c", "d"].map(node =>
      ({ node, code: "missing-index" as const, answerIndex: 1 })) },
  { name: "an index no text ever names keeps as missing-index, not as a stale answer",
    texts: ['{"1":{"keepall":true},"2":{"keepall":true}}', '{"1":{"forgetall":42}}'],
    removals: [],
    refusals: [
      { node: "c", code: "missing-index", answerIndex: 1 },
      { node: "d", code: "missing-index", answerIndex: 1 },
    ] },
];

test("answer merge — one row per precedence rule", () => {
  const all = nodes();
  const plan = planOf(all);
  for (const row of MERGE_ROWS) {
    const application = answerOf(plan, row.texts);
    assert.deepEqual(application.removals.map(removal => nodeNameOf(all, removal.unitId)),
      row.removals, `row: ${row.name} — the removed units`);
    assert.deepEqual(application.refused.map(refusal => ({
      node: nodeNameOf(all, refusal.unitId),
      code: refusal.code,
      answerIndex: refusal.answerIndex,
    })), row.refusals, `row: ${row.name} — the refusals and the text that produced them`);
    const removed = new Set(application.removals.map(removal => removal.unitId));
    for (const refusal of application.refused) {
      assert.equal(removed.has(refusal.unitId), false,
        `row: ${row.name} — a removed unit carries no refusal`);
    }
  }
});


function twoTablePass(plan: PrunePassPlan) {
  const first = planCarryOver(plan.askRows,
    outcomesOf(plan, '{"2":{"keepall":true},"3":{"forgetall":"the third"},"4":{"keepall":true}}'),
    { attempt: 1 });
  const second = planCarryOver([plan.askRows[0]!],
    outcomesOf(plan, '{"1":{"forgetall":"the first"}}'), { attempt: 2 });
  return { first, second };
}

interface RecordRow {
  readonly name: string;
  readonly loop: boolean;
}

const RECORD_ROWS: readonly RecordRow[] = [
  { name: "one table and the pass's one correction turn", loop: true },
  { name: "a pass with no table loop records the zero shape", loop: false },
];

test("a stamp from another round is refused by name, never applied (ISSUE-332)", () => {
  const all = nodes();
  const plan = planOf(all);
  const indices = plan.askRows.map(row => row.index);
  const answer = JSON.stringify(Object.fromEntries(
    indices.map(index => [String(index), { keepall: true }])));
  assert.doesNotThrow(() => answerOf(plan, [answer]),
    "the current round's stamps still admit the answer");
  const stale = new Map([...plan.stamps].map(([index, stamp]) =>
    [index, { ...stamp, answeredInRound: stamp.answeredInRound + 1 }] as const));
  assert.throws(() => applyPruneAnswers(plan, [answer], { indices, stamps: stale }),
    /round/u, "the stale-round stamp is refused by name");
});

runSuite("packages/core/test/prune-attempts.test.ts");

