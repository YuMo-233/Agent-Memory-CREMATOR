import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import {
  JSONL_20_REFUSAL_CODES, readJsonl20NoKeepallAnswer,
} from "../src/prune/jsonl-20-answer.js";
import type { Jsonl20RowResult } from "../src/prune/jsonl-20-answer.js";

function rowOf(text: string, counts: ReadonlyMap<number, number> = new Map([[1, 10]])):
Jsonl20RowResult | undefined {
  return readJsonl20NoKeepallAnswer(text, [1], counts).rows[0];
}

function answerOf(row: Jsonl20RowResult | undefined): unknown {
  return row?.status === "answered" ? row.answer : null;
}

function codeOf(row: Jsonl20RowResult | undefined): string | null {
  return row?.status === "refused" ? row.code : null;
}

test("the vocabulary is named once; 60 and 120 words are answered whole", () => {
  assert.deepEqual([...JSONL_20_REFUSAL_CODES], [
    "answer-unreadable", "unknown-index", "duplicate-index", "missing-index",
    "action-not-in-grammar", "malformed-row", "mixed-keys",
    "both-forgotten-and-summary", "summary-missing",
    "summary-too-long", "bad-range", "ranges-unordered", "spans-outside-result",
  ], "summary-too-long is retired but still named for an old journal");
  const words = (count: number): string =>
    Array.from({ length: count }, (_, at) => `w${String(at)}`).join(" ");
  const read = (count: number): Jsonl20RowResult | undefined =>
    rowOf(JSON.stringify({ 1: { forgetall: true, summary: words(count) } }));
  for (const count of [60, 120]) {
    assert.equal(read(count)?.status, "answered", `${String(count)} words is answered`);
    assert.deepEqual(answerOf(read(count)),
      { action: "forgetall", summary: words(count) },
      `the answer carries all ${String(count)} words`);
  }
});

test("a literal keepall is refused; a whole-range keeplines is the clean keep", () => {
  const literal = rowOf('{"1":{"keepall":true}}');
  assert.equal(codeOf(literal), "action-not-in-grammar",
    "keepall is the one action this grammar does not offer");
  assert.equal(literal?.status === "refused" ? literal.message.length > 0 : false, true,
    "the refusal names itself");

  const whole = rowOf('{"1":{"keeplines":[[1,50]],"summary":"not the taught note"}}',
    new Map([[1, 50]]));
  assert.deepEqual(answerOf(whole), { action: "keepall" },
    "the range, not the note, decides the keep-whole");
  const partial = rowOf('{"1":{"keeplines":[[1,6]],"summary":"None"}}', new Map([[1, 12]]));
  assert.deepEqual(answerOf(partial),
    { action: "keeplines", ranges: [{ from: 1, to: 6 }], summary: "None" });
  const forgot = rowOf('{"1":{"forgetall":true,"summary":"old log"}}');
  assert.deepEqual(answerOf(forgot), { action: "forgetall", summary: "old log" });

  const pastEnd = rowOf('{"1":{"keeplines":[[1,120]],"summary":"None"}}', new Map([[1, 50]]));
  assert.equal(pastEnd?.status, "answered", "a span past the row's end is accepted");
  if (pastEnd?.status !== "answered") assert.fail("the row answers");
  assert.equal(pastEnd.keptWhole === true, true,
    "the row is kept whole and the reading says so");
});

test("an answer that keeps more lines than the row has keeps the whole row", () => {
  const live = rowOf(JSON.stringify({
    1: {
      keeplines: [[19, 42], [88, 180], [205, 260], [286, 460], [505, 656]],
      summary: "task list for remaining tasks 5-20 commands and paths",
    },
  }), new Map([[1, 642]]));
  assert.deepEqual(live, {
    index: 1, status: "answered", answer: { action: "keepall" }, keptWhole: true,
  }, "the mixed answer is the whole row, not a refusal");

  const whollyPast = rowOf('{"1":{"keeplines":[[700,900]],"summary":"None"}}',
    new Map([[1, 642]]));
  assert.deepEqual(whollyPast, {
    index: 1, status: "answered", answer: { action: "keepall" }, keptWhole: true,
  }, "a span entirely past the row's end keeps the whole row");
});

const ACTION_KEY_ROWS = [
  ["keeplines", "keeplines"],
  ["KEEPLINES", "keeplines"],
  ["keepline", "keeplines"],
  ["KEEPline", "keeplines"],
  ["keepLines", "keeplines"],
  ["forgetall", "forgetall"],
  ["FORGETALL", "forgetall"],
  ["forgetAll", "forgetall"],
  ["FORGETLINE", "forgetlines"],
  ["forgetline", "forgetlines"],
  ["KEEPALL", "keepall"],
  ["keepall", "keepall"],
  ["keepAll", "keepall"],
  ["Keepall", "keepall"],
  ["keepalls", "keepall"],
] as const;

function verdictOfKey(key: string, action: string): Record<string, unknown> {
  if (action === "keepall") return { [key]: true };
  if (action === "forgetall") return { [key]: true, summary: "s" };
  return { [key]: [[1, 2]], summary: "s" };
}

test("the action key reads in any case or number; keepall and forgetlines stay out", () => {
  for (const [key, action] of ACTION_KEY_ROWS) {
    const row = rowOf(JSON.stringify({ 1: verdictOfKey(key, action) }));
    if (action === "keepall" || action === "forgetlines") {
      assert.equal(codeOf(row), "action-not-in-grammar", key);
      continue;
    }
    assert.equal(row?.status, "answered", key);
    assert.equal(row?.status === "answered" ? row.answer.action : null, action, key);
  }
  for (const key of ["kleplines", "keep", "keeplinesx"]) {
    assert.equal(codeOf(rowOf(JSON.stringify({ 1: { [key]: true } }))),
      "action-not-in-grammar", key);
  }
  assert.equal(codeOf(rowOf(JSON.stringify({ 1: { summary: "s" } }))),
    "action-not-in-grammar", "a summary alone names no action");
  assert.deepEqual(answerOf(rowOf(
    JSON.stringify({ 1: { KEEPLINES: [[1, 10]], summary: "not the taught note" } }))),
  { action: "keepall" });
});

test("forgotten reads canonically and summary is its alias (ISSUE-525)", () => {
  const counts = new Map([[1, 4]]);
  const canonical = rowOf('{"1":{"keeplines":[[2,3]],"forgotten":"the stale log lines"}}', counts);
  assert.deepEqual(answerOf(canonical), {
    action: "keeplines", ranges: [{ from: 2, to: 3 }], summary: "the stale log lines",
  });
  assert.deepEqual(answerOf(rowOf('{"1":{"keeplines":[[2,3]],"summary":"the stale log lines"}}',
    counts)), answerOf(canonical), "the legacy key reads as the same answer");
  assert.equal(codeOf(rowOf('{"1":{"keeplines":[[2,3]],"forgotten":"a","summary":"b"}}', counts)),
    "both-forgotten-and-summary");
  assert.deepEqual(answerOf(rowOf('{"1":{"keeplines":[[1,4]],"forgotten":"None"}}', counts)),
    { action: "keepall" }, "a whole keep with forgotten None still normalizes");
});

runSuite("packages/core/test/jsonl-20-nokeepall-reader.test.ts");

