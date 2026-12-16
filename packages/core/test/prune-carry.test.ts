import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { PathEvidence, ToolEvidence, ToolResultNode } from "../src/types/transcript.js";
import type { WireStamp } from "../src/verdicts/wire.js";
import { buildPruneAskRows } from "../src/prune/ask.js";
import type { PruneAskRow } from "../src/prune/ask.js";
import { parsePruneAnswer, PRUNE_ANSWER_REFUSAL_CODES } from "../src/prune/ask-answer.js";
import type { PruneAnswerRow } from "../src/prune/ask-answer.js";
import { planCarryOver, PRUNE_ASK_REASK_ROUNDS } from "../src/prune/ask-carry.js";
import type { PruneCarryOverPlan } from "../src/prune/ask-carry.js";
import { summarizePassAttempts, summarizeTableAttempt } from "../src/prune/attempts.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";

const encoder = new TextEncoder();
const SESSION = "session-carry";

function evidenceOf(target: string): ToolEvidence {
  return {
    kind: "read",
    target: { key: target, label: target },
    paths: [] as readonly PathEvidence[],
    source: { nodeId: "", sha256: "", byteLength: 0 },
    sourceRecallId: null,
  };
}

function nodeOf(id: string, target: string, stepOrdinal = 1): ToolResultNode {
  const bytes = encoder.encode(`${id} line one\n${id} line two\n`);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidenceOf(target), source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

function rowsOf(count: number): readonly PruneAskRow[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  const nodes = Array.from(
    { length: count },
    (_, i) => nodeOf(`n${String(i + 1)}`, `src/f${String(i + 1)}.ts`, i + 1),
  );
  return buildPruneAskRows(nodes.map(node => ({ node, unit: tracker.unitsFor(node)[0]! })));
}

function stampsOf(rows: readonly PruneAskRow[]): ReadonlyMap<number, WireStamp> {
  return new Map(rows.map(row => [row.index, { unitId: row.unit.id, answeredInRound: 1 }]));
}

function outcomesOf(rows: readonly PruneAskRow[], answer: string): readonly PruneAnswerRow[] {
  return parsePruneAnswer(answer, {
    indices: rows.map(row => row.index), stamps: stampsOf(rows),
  }).rows;
}

function indexesOf(entries: readonly { readonly index: number }[]): readonly number[] {
  return entries.map(entry => entry.index);
}


const SETTLE_ROWS: readonly {
  name: string;
  count: number;
  answer: string;
  keep?: readonly number[];
  final: readonly number[];
  codes: readonly string[];
  settled: readonly number[];
}[] = [
  { name: "a malformed row is final beside an absent index", count: 3,
    answer: '{"1":{"keepall":true},"3":{"keeplines":[[2,1],"backwards"]}}',
    final: [2, 3], codes: ["missing-index", "malformed-row"], settled: [1] },
  { name: "an unanswered index is final as missing-index", count: 4,
    answer: '{"1":{"keepall":true},"4":{"keepall":true}}',
    final: [2, 3], codes: ["missing-index", "missing-index"], settled: [1, 4] },
  { name: "an outcome list that omits an index reads the same way", count: 4,
    answer: '{"1":{"keepall":true}}', keep: [1],
    final: [2, 3, 4], codes: ["missing-index", "missing-index", "missing-index"],
    settled: [1] },
  { name: "an answered row of every action is settled", count: 3,
    answer: '{"1":{"keepall":true},"2":{"forgetall":"old log"},'
      + '"3":{"keeplines":[[1,2],"kept the header"]}}',
    final: [], codes: [], settled: [1, 2, 3] },
];

test("settlement — one row per answer shape", () => {
  for (const row of SETTLE_ROWS) {
    const rows = rowsOf(row.count);
    const parsed = outcomesOf(rows, row.answer);
    const outcomes = row.keep === undefined ? parsed
      : parsed.filter(outcome => row.keep!.includes(outcome.index));
    const plan = planCarryOver(rows, outcomes);
    assert.deepEqual(indexesOf(plan.final), row.final, `row: ${row.name} — the final indexes`);
    assert.deepEqual(plan.final.map(entry => entry.code), row.codes, `row: ${row.name} — the codes`);
    assert.deepEqual(plan.final.map(entry => entry.unitId),
      row.final.map(index => rows[index - 1]!.unit.id), `row: ${row.name} — the units`);
    assert.deepEqual(plan.carry, [], `row: ${row.name} — no row is carried anywhere`);
    assert.deepEqual(plan.table, rows, `row: ${row.name} — the table is unchanged`);
    for (const entry of plan.final) {
      assert.equal(entry.attempt, 1, `row: ${row.name} — a final row names the one table ask`);
    }
    for (const index of row.settled) {
      assert.equal(plan.final.some(entry => entry.index === index), false,
        `row: ${row.name} — an answered row ${String(index)} is never final`);
    }
  }
});




const PASS_ROWS: readonly {
  name: string;
  plans: () => readonly PruneCarryOverPlan[];
  tables: number;
  expect: { readonly tables: number; readonly carried: number;
    readonly reasked: number; readonly finalRefusals: number; readonly deferred: number };
}[] = (() => {
  const table = (): PruneCarryOverPlan => {
    const rows = rowsOf(3);
    return planCarryOver(rows, outcomesOf(rows, '{"1":{"keepall":true}}'));
  };
  return [
    { name: "one table finalizes the two rows it could not read",
      plans: () => [table()], tables: 1,
      expect: { tables: 1, carried: 0, reasked: 0, finalRefusals: 2, deferred: 0 } },
    { name: "no table loop", plans: () => [], tables: 0,
      expect: { tables: 0, carried: 0, reasked: 0, finalRefusals: 0, deferred: 0 } },
  ];
})();


const HALTED_ROWS: readonly {
  name: string;
  count: number;
  options: { readonly attempt: number } | undefined;
  deferred: readonly number[];
}[] = [
  { name: "a halt at attempt 1 defers the whole table", count: 3,
    options: undefined, deferred: [1, 2, 3] },
  { name: "a halt at attempt 2 defers too, never finalizes", count: 2,
    options: { attempt: 2 }, deferred: [1, 2] },
];

test("a halted table defers its rows and finalizes none", () => {
  for (const row of HALTED_ROWS) {
    const rows = rowsOf(row.count);
    const plan = planCarryOver(rows, [], { halted: true, ...row.options });
    assert.deepEqual(indexesOf(plan.deferred ?? []), row.deferred,
      `row: ${row.name} — every row of the halted table is deferred`);
    assert.deepEqual(plan.final, [],
      `row: ${row.name} — nothing is final: no answer was read, so nothing was decided`);
    assert.deepEqual(plan.carry, [],
      `row: ${row.name} — a halt carries nothing; the next table never comes`);
    for (const entry of plan.deferred) {
      assert.equal('code' in entry, false,
        `row: ${row.name} — a deferral invents no refusal code`);
      assert.equal(entry.attempt, (row.options?.attempt ?? 1) + 1,
        `row: ${row.name} — a deferral names the attempt it would have taken`);
    }
  }
  const rows = rowsOf(3);
  const plan = planCarryOver(rows, [], { halted: true });
  assert.deepEqual(summarizePassAttempts([plan], 1),
    { tables: 1, carried: 0, reasked: 0, finalRefusals: 0, deferred: 3 },
    "the pass totals count the deferral and no final refusal");
});

runSuite("packages/core/test/prune-carry.test.ts");

