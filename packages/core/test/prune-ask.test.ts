import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { WireStamp } from "../src/verdicts/wire.js";
import { buildPruneAskRows, isPruneAskRowTableable, renderPruneAskTable, PRUNE_ASK_FINAL_LINE, PRUNE_ASK_TABLE_HEADING, nextTable } from "../src/prune/ask.js";
import type { PruneAskRow } from "../src/prune/ask.js";
import { PRUNE_ASK_NOKEEPALL_FINAL_LINE, pruneAskFinalLineOf, pruneAskSystemPromptOf, renderPruneAskRows } from "../src/prune/ask-message.js";
import { parsePruneAnswer } from "../src/prune/ask-answer.js";
import type { PruneAnswerRow } from "../src/prune/ask-answer.js";
import { normalizeTwoVerdictAnswer, normalizeWireTwoVerdictAnswer, SPANS_OUTSIDE_RESULT_CODE, TWO_VERDICT_GATE_CODE } from "../src/prune/two-verdict.js";
import { KEEP_WHOLE_SUMMARY, PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT, PRUNE_ASK_SYSTEM_PROMPT } from "../src/rules/assets.js";
import type {
  AssistantReasoningNode, PathEvidence, ToolCallArgumentsNode, ToolEvidence, ToolResultNode,
} from "../src/types/transcript.js";
import { sha256Sync } from "../src/util/hash.js";
import { UnitTracker } from "../src/units/tracker.js";
import type { ProcessingUnit } from "../src/units/types.js";
import { planCarryOver } from "../src/prune/ask-carry.js";

const encoder = new TextEncoder();
const SESSION = "session-1";

function evidenceOf(
  kind: ToolEvidence["kind"],
  target: string | null = "config.ts",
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

function nodeOf(
  id: string, text: string, evidence = evidenceOf("read"), stepOrdinal = 1,
): ToolResultNode {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    kind: "tool-result", id, turnOrdinal: 1, stepOrdinal, bytes, sha256,
    byteLength: bytes.length, callId: `call-${id}`, embeddedRecords: [],
    evidence: { ...evidence, source: { nodeId: id, sha256, byteLength: bytes.length } },
  };
}

function rowsOf(nodes: readonly ToolResultNode[]): readonly PruneAskRow[] {
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return buildPruneAskRows(nodes.map(node => ({
    node,
    unit: tracker.unitsFor(node)[0]!,
  })));
}

function stampsFor(rows: readonly PruneAskRow[], round = 1): ReadonlyMap<number, WireStamp> {
  return new Map(rows.map(row => [row.index, { unitId: row.unit.id, answeredInRound: round }]));
}

function statusOf(row: PruneAnswerRow): string {
  return row.status === "answered" ? "answered" : row.code;
}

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


test("an inverted lineRange is fail-open under nokeepall: [0 lines] and the row keeps (ISSUE-334)", () => {
  const rows = rowsOf([nodeOf("a", "one\ntwo\nthree\n")]);
  const base = rows[0]!;
  const inverted = [{
    ...base,
    unit: { ...base.unit, span: { ...base.unit.span,
      lineRange: { startLine: 3, endLineInclusive: 1 } } },
  }];
  const rendered = renderPruneAskRows(inverted, { grammar: "nokeepall" });
  assert.equal(rendered, `${renderPruneAskRows(inverted)} [0 lines]`,
    "the inverted-range row states [0 lines] and changes nothing else");
  const answer = parsePruneAnswer('{"1":{"keeplines":[[1,1],"the first line"]}}',
    { indices: [1], stamps: stampsFor(inverted) }).rows[0];
  assert.ok(answer?.status === "answered", "the wire reads the answer");
  if (answer?.status !== "answered") return;
  const gated = normalizeWireTwoVerdictAnswer(answer.answer, null);
  assert.equal(gated.status, "refused", "the gate refuses the span, never applies it");
  assert.equal(gated.status === "refused" ? gated.code : null, SPANS_OUTSIDE_RESULT_CODE,
    "the refusal names the span defect, and the unit keeps");
});

test("indices follow transcript order and identical calls get ordinals", () => {
  const nodes = [
    nodeOf("a", "same\n", evidenceOf("read", "src/a.ts"), 1),
    nodeOf("b", "other\n", evidenceOf("read", "src/b.ts"), 2),
    nodeOf("c", "same again\n", evidenceOf("read", "src/a.ts"), 3),
  ];
  const rows = rowsOf(nodes);
  assert.deepEqual(rows.map(row => row.index), [1, 2, 3]);
  assert.deepEqual(rows.map(row => row.anchor.callOrdinal), [1, 1, 2]);
  for (const row of rows) assert.ok("anchors" in row.anchor);
});


test("every refused row keeps its unit: absent, malformed, unreadable and empty answers", () => {
  eachRow([
    ["an absent index keeps that unit and leaves its neighbours answered", row => {
      const rows = rowsOf([nodeOf("a", "one\n"), nodeOf("b", "two\n"), nodeOf("c", "three\n")]);
      const parsed = parsePruneAnswer('{"1":{"keepall":true},"3":{"keepall":true}}', {
        indices: [1, 2, 3], stamps: stampsFor(rows),
      });
      assert.deepEqual(parsed.rows.map(statusOf), ["answered", "missing-index", "answered"],
        `row: ${row} — statuses`);
      const middle = parsed.rows[1];
      assert.ok(middle?.status === "refused", `row: ${row} — the middle row is refused`);
      if (middle?.status !== "refused") return;
      assert.equal(middle.unitId, rows[1]!.unit.id, `row: ${row} — the refused row keeps its own unit`);
      assert.equal(parsed.rejected.length, 0, `row: ${row} — no stray key was reported`);
    }],
    ["a malformed row keeps its unit and carries the wire parser's code", row => {
      const rows = rowsOf([nodeOf("a", "one\n"), nodeOf("b", "two\n")]);
      const parsed = parsePruneAnswer(
        '{"1":{"keepall":false},"2":{"keeplines":[[3,2],"backwards"]}}',
        { indices: [1, 2], stamps: stampsFor(rows) },
      );
      const [first, second] = parsed.rows;
      assert.ok(first?.status === "refused" && second?.status === "refused",
        `row: ${row} — both rows are refused`);
      if (first?.status !== "refused" || second?.status !== "refused") return;
      assert.equal(first.code, "malformed-row", `row: ${row} — the first row keeps`);
      assert.equal(first.wireCode, "invalid-keepall", `row: ${row} — the wire code for keepall:false`);
      assert.equal(second.wireCode, "invalid-span", `row: ${row} — the wire code for a reversed span`);
      assert.ok(first.message.length > 0 && second.message.length > 0,
        `row: ${row} — every refusal carries a message`);
    }],
    ["an unreadable answer keeps every unit", row => {
      const rows = rowsOf([nodeOf("a", "one\n"), nodeOf("b", "two\n")]);
      for (const answer of ["{", "{\"1\":}", "not json at all", ""]) {
        const parsed = parsePruneAnswer(answer, { indices: [1, 2], stamps: stampsFor(rows) });
        assert.deepEqual(parsed.rows.map(statusOf), ["answer-unreadable", "answer-unreadable"],
          `row: ${row} — answer ${JSON.stringify(answer)}`);
      }
    }],
    ["an empty object keeps every unit, one missing row each", row => {
      const rows = rowsOf([nodeOf("a", "one\n"), nodeOf("b", "two\n")]);
      const parsed = parsePruneAnswer("{}", { indices: [1, 2], stamps: stampsFor(rows) });
      assert.deepEqual(parsed.rows.map(statusOf), ["missing-index", "missing-index"],
        `row: ${row} — both rows are missing`);
    }],
  ]);
});


function bigNode(index: number): ToolResultNode {
  const line = Array.from({ length: 120 }, (_, i) => `n${String(index)}w${String(i)}`).join(" ");
  const text = Array.from({ length: 8 }, (_, i) => `${line} block ${String(i)}`).join("\n") + "\n";
  return nodeOf(`big${String(index)}`, text, evidenceOf("read", `src/file${String(index)}.ts`));
}

function bigRows(count: number): readonly PruneAskRow[] {
  const nodes = Array.from({ length: count }, (_, i) => bigNode(i));
  const tracker = new UnitTracker({ sessionId: SESSION, barBytes: 1 });
  return buildPruneAskRows(nodes.map(node => ({ node, unit: tracker.unitsFor(node)[0]! })));
}

function smallRows(count: number): readonly PruneAskRow[] {
  const nodes = Array.from({ length: count },
    (_, i) => nodeOf(`s${String(i)}`, `body ${String(i)}\n`,
      evidenceOf("read", `src/f${String(i)}.ts`), i + 1));
  return rowsOf(nodes);
}

test("the builder asks the whole queue: past twelve rows in one table, a huge row whole, an empty queue has no table", () => {
  eachRow([
    ["thirteen rows are one table with every row — no row cap", row => {
      const rows = bigRows(13);
      const table = nextTable(rows);
      assert.equal(table.rows.length, 13, `row: ${row} — every row is tabled`);
      assert.equal(table.carried, 0, `row: ${row} — nothing is carried`);
      assert.deepEqual(table.rows, rows, `row: ${row} — the table is the whole queue, in order`);
      assert.deepEqual(table.rows.map(entry => entry.index),
        rows.map((_, i) => i + 1), `row: ${row} — indices stay stable`);
    }],
    ["a huge row rides whole: no cap counts bytes or cuts a row", row => {
      const rows = bigRows(2);
      const table = nextTable(rows);
      assert.deepEqual(table.rows, rows, `row: ${row} — both rows ride the one table`);
      for (const [position, entry] of table.rows.entries()) {
        assert.equal(entry.anchor, rows[position]!.anchor,
          `row: ${row} — the huge row is intact at position ${String(position)}`);
      }
    }],
    ["the builder is deterministic, mutates nothing and an empty queue has no table", row => {
      const rows = bigRows(13);
      const before = structuredClone(rows);
      assert.deepEqual(nextTable(rows), nextTable(rows), `row: ${row} — same input, same table`);
      assert.deepEqual(rows, before, `row: ${row} — the queue is left untouched`);
      assert.deepEqual(nextTable([]), { rows: [], carried: 0 }, `row: ${row} — an empty queue has no table`);
    }],
  ]);
});


test("a one-line body's row ships two quotes of line 1 and [1 line] (ADR-0080)", () => {
  const json = '{"id":41,"path":"/var/log/app/ingest.jsonl","bytes":148000,"status":"ok"}';
  const node = nodeOf("args", json, evidenceOf("other", null));
  const unit = new UnitTracker({ sessionId: SESSION, barBytes: 1 }).unitsFor(node)[0]!;
  const item = [{ node, unit, callFacts: { toolName: "arguments" } }];
  const rows = buildPruneAskRows(item, { oneLineBody: true });
  const shipped = renderPruneAskTable(rows);
  assert.equal(shipped, [
    PRUNE_ASK_TABLE_HEADING,
    "",
    '1. [arguments] (call #1) — line 1 of 1 ends with "{"id":41,"path":"/var/"'
      + ' · line 1 of 1 ends with "log/app/ingest.jsonl","bytes":"',
  ].join("\n"), "row: the one-line row's bytes");
  const anchor = rows[0]!.anchor;
  assert.ok("anchors" in anchor, "row: the one-line anchor resolved");
  if (!("anchors" in anchor)) return;
  assert.equal(anchor.anchors.length, 2, "row: two quotes, never one");
  for (const line of anchor.anchors) assert.match(line, /^line 1 of 1 ends with "/u,
    `row: both quotes name line 1 of 1 — got ${line}`);
  assert.equal(shipped.split("\n").filter(line => /^\d+\. \[/u.test(line)).length, 1,
    "row: the row is one line of text");
  const nokeepall = renderPruneAskTable(rows, PRUNE_ASK_TABLE_HEADING, { grammar: "nokeepall" });
  assert.equal(nokeepall, `${shipped} [1 line]`, "row: the [1 line] suffix moves nothing else");
  assert.match(nokeepall, / \[1 line\]$/u, "row: the one-line row states its own L");
  const whole = normalizeTwoVerdictAnswer(
    { action: "keeplines", ranges: [{ from: 1, to: 1 }], summary: KEEP_WHOLE_SUMMARY }, 1);
  assert.deepEqual(whole, { status: "answered", answer: { action: "keepall" } },
    "row: a keeplines over 1..1 is a keep-whole, never a partial");
  const today = buildPruneAskRows(item);
  assert.equal(renderPruneAskTable(today),
    `${PRUNE_ASK_TABLE_HEADING}\n\n1. [arguments] (call #1) — `
      + 'line 1 of 1 ends with ","bytes":148000,"status":"ok"}"',
    "row: a one-line body without the flag keeps today's bytes");
});


function bareUnit(text: string): ProcessingUnit {
  const bytes = encoder.encode(text);
  const sha256 = sha256Sync(bytes);
  return {
    id: "unit:bare",
    nodeId: "bare",
    kind: "assistant-reasoning",
    source: { nodeId: "bare", sha256, byteLength: bytes.byteLength },
    path: null,
    span: {
      byteRange: { startByte: 0, endByteExclusive: bytes.byteLength },
      lineRange: { startLine: 1, endLineInclusive: 1 },
    },
    byteLength: bytes.byteLength,
  };
}


function argumentsNodeOf(
  text: string, turnOrdinal = 2, stepOrdinal = 3,
): ToolCallArgumentsNode {
  const bytes = encoder.encode(text);
  return {
    id: "arguments-1", kind: "tool-call-arguments", turnOrdinal, stepOrdinal,
    bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    callId: "call-arguments-1", parentMessageNodeId: "assistant-1",
  };
}

function reasoningNodeOf(
  text: string, turnOrdinal = 4, stepOrdinal = 13,
): AssistantReasoningNode {
  const bytes = encoder.encode(text);
  return {
    id: "reasoning-1", kind: "assistant-reasoning", turnOrdinal, stepOrdinal,
    bytes, sha256: sha256Sync(bytes), byteLength: bytes.length,
    parentMessageNodeId: "assistant-1", blockOrdinals: [0],
  };
}

test("a one-line body with fewer than two quotable shares is not tabled (ADR-0080, ADR-0042 D5)", () => {
  const args = argumentsNodeOf("{}");
  const rows = buildPruneAskRows([{
    unit: new UnitTracker({ sessionId: SESSION, barBytes: 1 }).unitsFor(args)[0]!,
    node: args,
    callFacts: { toolName: "write config.ts arguments" },
  }]);
  assert.equal(rows.length, 1, "row: the unit is still numbered");
  const anchor = rows[0]!.anchor;
  assert.ok("anchors" in anchor, "row: the anchor is not a refusal");
  if (!("anchors" in anchor)) return;
  assert.deepEqual(anchor.anchors, [],
    "row: no quote is fabricated from two short prefixes");
  assert.equal(isPruneAskRowTableable(rows[0]!), false,
    "row: fewer than two quotable shares means not tableable");
  assert.equal(renderPruneAskRows(rows, { grammar: "jsonl-20-nokeepall" }),
    "1. [write config.ts arguments] (call #1) [1 line]",
    "row: the un-tableable row renders its address and its own L, and nothing invented");
});

runSuite("packages/core/test/prune-ask.test.ts");

