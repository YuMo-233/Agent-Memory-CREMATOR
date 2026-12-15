import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import type { PruneAskRow } from "../src/prune/ask.js";
import { PRUNE_CORRECTION_COMPOSITE, pruneCorrectionMessage } from "../src/prune/correction-message.js";
import { parsePruneAnswer } from "../src/prune/ask-answer.js";
import type { WireStamp } from "../src/verdicts/wire.js";
import { PRUNE_ASK_FINAL_LINE, PRUNE_ASK_NOKEEPALL_FINAL_LINE, renderPruneAskRows } from "../src/prune/ask-message.js";
import type { PruneAnchorResult } from "../src/prune/anchor.js";
import type { ProcessingUnit } from "../src/units/types.js";

function rowOf(index: number, anchorText: string | null, path = "server.ts"): PruneAskRow {
  const anchor: PruneAnchorResult = {
    kind: "Edit", path, callOrdinal: 1,
    anchors: anchorText === null ? [] : [anchorText],
  };
  const unit: ProcessingUnit = {
    id: `unit:${String(index)}`,
    nodeId: `dsh:s1:result:c${String(index)}`,
    kind: "tool-result",
    source: { nodeId: `dsh:s1:result:c${String(index)}`, sha256: "sha", byteLength: 10 },
    path,
    span: { byteRange: { startByte: 0, endByteExclusive: 10 },
      lineRange: { startLine: 1, endLineInclusive: 2 } },
    byteLength: 10,
  };
  return { index, unit, anchor };
}

const ROW_3 = rowOf(3, 'line 88 of 140 ends with "return null; // TODO"');
const ROW_5 = rowOf(5, null, "config.ts");

type DetailCode = Parameters<typeof pruneCorrectionMessage>[0]["reasons"][number]["code"];

const APPROVED = [
  "Your previous answer could not be applied for 2 of 5 rows: index 3 appeared twice; "
    + "index 5 had no decision. Those rows have no decision yet. This turn asks those rows "
    + "only; the rows you answered are accepted — do not answer them again.",
  "",
  '3. [Edit] server.ts (call #1) — line 88 of 140 ends with "return null; // TODO"',
  "5. [Edit] config.ts (call #1)",
  "",
  "Answer again, once, with exactly one JSON object, one key per row above, same indices:",
  "",
  '{"6":{"keeplines":[[88,95],"the TODO block superseded by the later edit"]},'
    + '"7":{"forgetall":"a stale config grep"}}',
  "",
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines); the rest is "
    + "replaced by a required summary, a few words, aim under 15, never over 25. forgetall "
    + "replaces the whole unit with its summary. A missing, unknown or repeated key refuses "
    + "that unit, and a refused unit keeps.",
  "",
  `Answer with one JSON object for the rows above and nothing else. ${PRUNE_ASK_FINAL_LINE}`,
].join("\n");

const firstLine = (code: DetailCode): string =>
  pruneCorrectionMessage({ refused: [ROW_3], totalRows: 3,
    reasons: [{ index: 3, code }] }).split("\n")[0] ?? "";

const REASON_ROWS: readonly (readonly [string, DetailCode, string])[] = [
  ["missing-index", "missing-index", "index 3 had no decision"],
  ["duplicate-index", "duplicate-index", "index 3 appeared twice"],
  ["malformed-row", "malformed-row", "index 3 is not a readable decision"],
  ["answer-unreadable", "answer-unreadable", "the answer was not readable JSON"],
  ["answer-not-an-object", "answer-not-an-object", "the answer was not one JSON object"],
];

test("a verbatim echo of the correction example never answers a refused row (ISSUE-326)", () => {
  const message = pruneCorrectionMessage({
    refused: [ROW_3, ROW_5], totalRows: 5,
    reasons: [{ index: 3, code: "duplicate-index" }, { index: 5, code: "missing-index" }],
  });
  const example = message.split("\n").find(line => line.startsWith('{"'));
  assert.equal(typeof example, "string", "the correction ships one composite example line");
  const stamps = new Map<number, WireStamp>([
    [3, { unitId: "unit:3", answeredInRound: 1 }],
    [5, { unitId: "unit:5", answeredInRound: 1 }],
  ]);
  const parsed = parsePruneAnswer(example, { indices: [3, 5], stamps });
  assert.deepEqual(parsed.rows.map(row => row.status), ["refused", "refused"],
    "the echo answers no refused row; both units keep");
  const noCollision = pruneCorrectionMessage({
    refused: [rowOf(2, null), rowOf(4, null)], totalRows: 5,
    reasons: [{ index: 2, code: "missing-index" }, { index: 4, code: "missing-index" }],
  });
  assert.equal(noCollision.split("\n").includes(PRUNE_CORRECTION_COMPOSITE), true,
    "the static example ships when no refused row carries its indices");
});

test("the nokeepall correction speaks the table's line-per-row grammar (ISSUE-508 F3)", () => {
  const message = pruneCorrectionMessage({
    refused: [ROW_3, ROW_5], totalRows: 5,
    reasons: [{ index: 3, code: "missing-index" }, { index: 5, code: "duplicate-index" }],
    grammar: "nokeepall",
  });
  const rowLines = message.split("\n").filter(line => /^\d+\. /u.test(line));
  assert.deepEqual(rowLines.map(line => / \[2 lines\]$/u.test(line)),
    [true, true], "each re-rendered row carries its own L");
  assert.equal(message.includes('{"N":{"forgetall":true,"summary":"<summary>"}}'), true,
    "the one-object-per-line forgetall shape is stated");
  assert.equal(message.includes('{"N":{"keeplines":[[start,end], ...],"summary":"<summary>"}}'), true,
    "the one-object-per-line keeplines shape is stated");
  assert.equal(message.includes(PRUNE_CORRECTION_COMPOSITE), false,
    "the index-keyed composite example is not sent under this grammar");
  assert.equal(message.includes("keep at most"), false, "no keep-share target is restated");
  assert.equal(message.includes(PRUNE_ASK_FINAL_LINE), false);
  assert.equal(message.includes(PRUNE_ASK_NOKEEPALL_FINAL_LINE), false);
});

test("the finer line codes reach the correction's reason clause (ISSUE-508 F4)", () => {
  const message = pruneCorrectionMessage({
    refused: [ROW_3], totalRows: 5,
    reasons: [{ index: 3, code: "malformed-row", detail: "summary-too-long" }],
    grammar: "nokeepall",
  });
  const first = message.split("\n")[0] ?? "";
  assert.equal(first.includes("index 3 was once refused for the length of its summary"),
    true, `the finer defect is named without a limit, got ${first}`);
  assert.equal(first.includes("is not a readable decision"), false,
    "the collapsed code's generic clause is not used when the detail is known");
});

const SHAPE_ROWS: readonly (readonly [string, () => void])[] = [
  ["the refused rows only, in table order, and no other row", () => {
    const name = "the refused rows only, in table order, and no other row";
    const message = pruneCorrectionMessage({
      refused: [ROW_5, ROW_3], totalRows: 7,
      reasons: [{ index: 5, code: "missing-index" }, { index: 3, code: "malformed-row" }],
    });
    assert.equal(message.includes(renderPruneAskRows([ROW_5, ROW_3])), true,
      `row: ${name} — the rows are the shipped renderer's own bytes`);
    const rowLines = message.split("\n").filter(line => /^\d+\. /u.test(line));
    assert.deepEqual(rowLines, ["5. [Edit] config.ts (call #1)",
      '3. [Edit] server.ts (call #1) — line 88 of 140 ends with "return null; // TODO"'],
      `row: ${name} — the rows appear in the caller's order, one line each`);
    assert.equal(message.includes("1. ["), false,
      `row: ${name} — no accepted row is restated`);
  }],
  ["the composite example is the approved static one and a real parseable pair", () => {
    const name = "the composite example is the approved static one and a real parseable pair";
    assert.equal(PRUNE_CORRECTION_COMPOSITE,
      '{"3":{"keeplines":[[88,95],"the TODO block superseded by the later edit"]},'
        + '"5":{"forgetall":"a stale config grep"}}',
      `row: ${name} — the example's bytes are the approved ones`);
    const parsed = JSON.parse(PRUNE_CORRECTION_COMPOSITE) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["3", "5"],
      `row: ${name} — the example keys are the indices the approved text used`);
    assert.deepEqual(Object.keys(parsed["3"] as object), ["keeplines"],
      `row: ${name} — index 3 shows the keeplines shape`);
    assert.deepEqual(Object.keys(parsed["5"] as object), ["forgetall"],
      `row: ${name} — index 5 shows the forgetall shape`);
  }],
  ["no refused row is a caller bug", () => {
    assert.throws(() => pruneCorrectionMessage({
      refused: [], totalRows: 3, reasons: [],
    }), /at least one refused row/u,
    "row: no refused row is a caller bug — an empty correction is refused by name");
  }],
  ["a refused row with no reason is a caller bug", () => {
    assert.throws(() => pruneCorrectionMessage({
      refused: [ROW_3], totalRows: 1, reasons: [],
    }), /No refusal reason for refused index 3/u,
    "row: a refused row with no reason is a caller bug — the missing reason is named");
  }],
  ["a table size that is not a safe integer is a caller bug", () => {
    assert.throws(() => pruneCorrectionMessage({
      refused: [ROW_3], totalRows: 0, reasons: [{ index: 3, code: "missing-index" }],
    }), /totalRows must be a safe integer/u,
    "row: a table size that is not a safe integer is a caller bug — the size is named");
  }],
];

runSuite("packages/core/test/prune-correction.test.ts");

