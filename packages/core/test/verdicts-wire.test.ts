import assert from "node:assert/strict";
import { runSuite, test } from '../../../test/support/cases.mjs';
import { parseWireVerdict, WireVerdictError } from "../src/verdicts/wire.js";
import type { WireStamp, WireVerdictErrorCode } from "../src/verdicts/wire.js";

const stamp = { unitId: "unit:sha256:abc", answeredInRound: 4 };

function refuses(
  value: unknown,
  code: WireVerdictErrorCode,
  row: string,
  box: { readonly stamp: unknown } = { stamp },
): WireVerdictError {
  try {
    parseWireVerdict(value, box.stamp as WireStamp);
  } catch (error) {
    assert.ok(error instanceof WireVerdictError,
      `row: ${row} — expected WireVerdictError, got ${String(error)}`);
    assert.equal(error.code, code, `row: ${row} — expected ${code}, got ${error.code}`);
    assert.ok(error.message.length > 0, `row: ${row} — a refusal always names its defect`);
    return error;
  }
  assert.fail(`row: ${row} — expected a ${code} refusal`);
}

const long60 = Array.from({ length: 60 }, (_, at) => `w${String(at)}`).join(" ");
const long120 = Array.from({ length: 120 }, (_, at) => `w${String(at)}`).join(" ");

interface AcceptedRow {
  readonly name: string;
  readonly value: unknown;
  readonly expect: unknown;
  readonly wireStamp?: WireStamp;
}

const ACCEPTED_ROWS: readonly AcceptedRow[] = [
  {
    name: "keepall is the boolean true under its only key",
    value: { keepall: true },
    expect: { verdict: { unitId: "unit:sha256:abc", answeredInRound: 4, action: "keepall" } },
  },
  {
    name: "an action key in another case or number is the same action",
    value: { KEEPLINES: [[4, 5], [1, 2], "kept the header"] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
        ranges: [{ from: 1, to: 2 }, { from: 4, to: 5 }],
      },
      keeplinesSummary: "kept the header",
    },
  },
  {
    name: "keeplines pairs plus its trailing summary become ordered kept spans",
    value: { keeplines: [[4, 5], [1, 2], "kept the header and the tail"] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
        ranges: [{ from: 1, to: 2 }, { from: 4, to: 5 }],
      },
      keeplinesSummary: "kept the header and the tail",
    },
  },
  {
    name: "forgetlines is the same shape with the ranges naming the drop",
    value: { forgetlines: [[4, 5], [1, 2], "the dropped lines"] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetlines",
        ranges: [{ from: 1, to: 2 }, { from: 4, to: 5 }],
      },
      forgetlinesSummary: "the dropped lines",
    },
  },
  {
    name: "forgetlines accepts a blank trailer",
    value: { forgetlines: [[2, 3], ""] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetlines",
        ranges: [{ from: 2, to: 3 }],
      },
      forgetlinesSummary: "",
    },
  },
  {
    name: "keeplines merges overlapping and touching pairs, as the planner does",
    value: { keeplines: [[1, 3], [3, 4], [5, 6], "s"] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
        ranges: [{ from: 1, to: 6 }],
      },
      keeplinesSummary: "s",
    },
  },
  {
    name: "a blank keeplines summary is zero words",
    value: { keeplines: [[1, 2], ""] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
        ranges: [{ from: 1, to: 2 }],
      },
      keeplinesSummary: "",
    },
  },
  {
    name: "a blank forgetall summary ships the floor receipt line",
    value: { forgetall: "" },
    expect: { verdict: { unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetall", summary: "" } },
  },
  {
    name: "a 60-word keeplines trailer is returned verbatim, not dropped",
    value: { keeplines: [[1, 2], long60] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
        ranges: [{ from: 1, to: 2 }],
      },
      keeplinesSummary: long60,
    },
  },
  {
    name: "a 120-word forgetall summary is accepted whole",
    value: { forgetall: long120 },
    expect: { verdict: { unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetall", summary: long120 } },
  },
  {
    name: "a 120-word forgetlines trailer is accepted whole",
    value: { forgetlines: [[1, 2], long120] },
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetlines",
        ranges: [{ from: 1, to: 2 }],
      },
      forgetlinesSummary: long120,
    },
  },
  {
    name: "the stamp supplies identity and round, never the answer",
    value: { keepall: true },
    wireStamp: { unitId: "other", answeredInRound: 9 },
    expect: { verdict: { unitId: "other", answeredInRound: 9, action: "keepall" } },
  },
  {
    name: "a bare keepall string reads as the whole-unit keep",
    value: "keepall",
    expect: { verdict: { unitId: "unit:sha256:abc", answeredInRound: 4, action: "keepall" } },
  },
  {
    name: "a bare forgetall string reads as the whole-unit drop with no descriptor",
    value: "forgetall",
    expect: {
      verdict: {
        unitId: "unit:sha256:abc", answeredInRound: 4, action: "forgetall", summary: "",
      },
    },
  },
  {
    name: "a bare keepall string inside a batch row is the same answer",
    value: "keepall",
    wireStamp: { unitId: "entry-batch-row:1", answeredInRound: 1 },
    expect: { verdict: { unitId: "entry-batch-row:1", answeredInRound: 1, action: "keepall" } },
  },
];

test("accepted answers — one row per action, trailer and range normalisation", () => {
  for (const row of ACCEPTED_ROWS) {
    assert.deepEqual(parseWireVerdict(row.value, row.wireStamp ?? stamp), row.expect,
      `row: ${row.name}`);
  }
});

interface RefusalRow {
  readonly name: string;
  readonly value: unknown;
  readonly code: WireVerdictErrorCode;
}

const REFUSAL_ROWS: readonly RefusalRow[] = [
  { name: "forgetlines empty array", value: { forgetlines: [] }, code: "invalid-forgetlines" },
  { name: "forgetlines as a JSON string", value: { forgetlines: "[[1,2],\"s\"]" },
    code: "invalid-forgetlines" },
  { name: "forgetlines as an object", value: { forgetlines: { ranges: [[1, 2]], summary: "s" } },
    code: "invalid-forgetlines" },
  { name: "forgetlines with no summary", value: { forgetlines: [[1, 2]] }, code: "summary-missing" },
  { name: "forgetlines with a non-string trailer", value: { forgetlines: [[1, 2], 3] },
    code: "summary-missing" },
  { name: "forgetlines with only a summary", value: { forgetlines: ["only a summary"] },
    code: "empty-ranges" },
  { name: "forgetlines reversed span", value: { forgetlines: [[3, 2], "s"] }, code: "invalid-span" },
  { name: "forgetlines zero-based span", value: { forgetlines: [[0, 2], "s"] }, code: "invalid-span" },
  { name: "forgetlines fractional span", value: { forgetlines: [[1.5, 2], "s"] }, code: "invalid-span" },
  { name: "forgetlines one-element span", value: { forgetlines: [[1], "s"] }, code: "invalid-span" },
  { name: "forgetlines three-element span", value: { forgetlines: [[1, 2, 3], "s"] }, code: "invalid-span" },
  { name: "forgetlines span is not a pair", value: { forgetlines: ["not a pair", "s"] },
    code: "invalid-span" },
  { name: "keeplines reversed span", value: { keeplines: [[3, 2], "s"] }, code: "invalid-span" },
  { name: "keeplines zero-based span", value: { keeplines: [[0, 2], "s"] }, code: "invalid-span" },
  { name: "keeplines fractional span", value: { keeplines: [[1.5, 2], "s"] }, code: "invalid-span" },
  { name: "keeplines one-element span", value: { keeplines: [[1], "s"] }, code: "invalid-span" },
  { name: "keeplines three-element span", value: { keeplines: [[1, 2, 3], "s"] }, code: "invalid-span" },
  { name: "keeplines span is not a pair", value: { keeplines: ["not a pair", "s"] }, code: "invalid-span" },
  { name: "action forget", value: { forget: "a summary that would otherwise be read as forgetall" },
    code: "unknown-action" },
  { name: "action keeplines with trailing space",
    value: { "keeplines ": "a summary that would otherwise be read as forgetall" },
    code: "unknown-action" },
  { name: "a case-folded keepall still checks its payload",
    value: { Keepall: "a summary that would otherwise be read as forgetall" },
    code: "invalid-keepall" },
  { name: "action forgetall2", value: { forgetall2: "a summary that would otherwise be read as forgetall" },
    code: "unknown-action" },
  { name: "action forgetlinesN", value: { forgetlinesN: "a summary that would otherwise be read as forgetall" },
    code: "unknown-action" },
  { name: "retired action keephead",
    value: { keephead: "a summary that would otherwise be read as forgetall" },
    code: "unknown-action" },
  { name: "empty action key", value: { "": "s" }, code: "unknown-action" },
  { name: "a bare keeplines string names spans it does not carry", value: "keeplines",
    code: "not-an-object" },
  { name: "a bare forgetlines string names spans it does not carry", value: "forgetlines",
    code: "not-an-object" },
  { name: "an unknown bare string", value: "keephead", code: "not-an-object" },
  { name: "a bare action in the wrong case", value: "Keepall", code: "not-an-object" },
  { name: "an empty bare string", value: "", code: "not-an-object" },
  { name: "a bare action with trailing space", value: "keepall ", code: "not-an-object" },
];

test("refused payloads — one refusal code per row", () => {
  for (const row of REFUSAL_ROWS) refuses(row.value, row.code, row.name);
});

const STAMP_ROWS: readonly { readonly name: string; readonly wireStamp: unknown }[] = [
  { name: "a null stamp", wireStamp: null },
  { name: "an undefined stamp", wireStamp: undefined },
  { name: "a string stamp", wireStamp: "stamp" },
  { name: "a number stamp", wireStamp: 7 },
  { name: "a stamp with no unit id", wireStamp: { answeredInRound: 4 } },
  { name: "a stamp with no round", wireStamp: { unitId: "u" } },
  { name: "an empty unit id", wireStamp: { unitId: "", answeredInRound: 0 } },
  { name: "a fractional round", wireStamp: { unitId: "u", answeredInRound: 1.5 } },
];

const PARITY_ROWS: readonly { readonly name: string; readonly body: unknown;
  readonly code: WireVerdictErrorCode }[] = [
  { name: "a pair list with no trailer", body: [[1, 2]], code: "summary-missing" },
  { name: "a non-string trailer", body: [[1, 2], 3], code: "summary-missing" },
  { name: "a trailer with no pairs", body: ["only a summary"], code: "empty-ranges" },
];

test("a partial wire verdict reads forgotten canonically and summary as its alias (ISSUE-525)", () => {
  const canonical = parseWireVerdict(
    { keeplines: [[1, 2]], forgotten: "the stale log lines" }, stamp);
  assert.deepEqual(canonical, {
    verdict: { unitId: "unit:sha256:abc", answeredInRound: 4, action: "keeplines",
      ranges: [{ from: 1, to: 2 }] },
    keeplinesSummary: "the stale log lines",
  });
  assert.deepEqual(parseWireVerdict(
    { keeplines: [[1, 2]], summary: "the stale log lines" }, stamp),
  canonical, "the legacy key reads as the same answer");
  refuses({ keeplines: [[1, 2]], forgotten: "a", summary: "b" },
    "both-forgotten-and-summary", "a row carrying both keys is refused, never merged");
  refuses({ keeplines: [[1, 2], "a"], forgotten: "b" }, "mixed-keys",
    "a trailer beside the canonical key is refused");
  assert.deepEqual(parseWireVerdict(
    { forgetlines: [[1, 2]], forgotten: "the stale log lines" }, stamp).forgetlinesSummary,
  "the stale log lines");
});

runSuite("packages/core/test/verdicts-wire.test.ts");

