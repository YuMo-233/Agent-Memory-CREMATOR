
import { normalizeActionKey } from "../verdicts/action-keys.js";
import type { EntryAnswer } from "../verdicts/entry-wire.js";
import { normalizeKeptSpans } from "../verdicts/plan.js";
import type { KeptLineSpan, Verdict } from "../verdicts/types.js";
import type { WireAnswer } from "../verdicts/wire.js";

export const TWO_VERDICT_GATE_CODE = "action-not-in-grammar";

export const TWO_VERDICT_GATE_MESSAGE =
  "The answer used an action this grammar does not offer; it takes forgetall or"
  + " keeplines, so the unit is kept.";

export const SPANS_OUTSIDE_RESULT_CODE = "spans-outside-result";

export const SPANS_OUTSIDE_RESULT_MESSAGE =
  "The keeplines answer named a line outside that row's own 1..L; the row is"
  + " kept.";

export type TwoVerdictRefusalCode =
  | typeof TWO_VERDICT_GATE_CODE
  | typeof SPANS_OUTSIDE_RESULT_CODE;

export type TwoVerdictAnswer =
  | {
    readonly status: "answered";
    readonly answer: EntryAnswer;
    readonly keptWhole?: true;
  }
  | {
      readonly status: "refused";
      readonly code: TwoVerdictRefusalCode;
      readonly message: string;
    };

export type WireTwoVerdictAnswer =
  | {
    readonly status: "answered";
    readonly answer: WireAnswer;
    readonly keptWhole?: true;
  }
  | {
      readonly status: "refused";
      readonly code: TwoVerdictRefusalCode;
      readonly message: string;
    };

export function normalizeTwoVerdictAnswer(
  answer: EntryAnswer,
  lineCount: number,
): TwoVerdictAnswer {
  checkedLineCount(lineCount);
  const canonical = canonicalEntryAnswer(answer);
  if (canonical.action !== "forgetall" && canonical.action !== "keeplines") {
    return refusal(TWO_VERDICT_GATE_CODE, TWO_VERDICT_GATE_MESSAGE);
  }
  if (canonical.action === "keeplines" && spansBeforeResult(canonical.ranges)) {
    return refusal(SPANS_OUTSIDE_RESULT_CODE, SPANS_OUTSIDE_RESULT_MESSAGE);
  }
  if (canonical.action === "keeplines" && spansPastEnd(canonical.ranges, lineCount)) {
    return { status: "answered", answer: { action: "keepall" }, keptWhole: true };
  }
  if (canonical.action === "keeplines" && coversWholeResult(canonical.ranges, lineCount)) {
    return { status: "answered", answer: { action: "keepall" } };
  }
  return { status: "answered", answer: canonical };
}

export function normalizeWireTwoVerdictAnswer(
  answer: WireAnswer,
  lineCount: number | null,
): WireTwoVerdictAnswer {
  if (lineCount !== null) checkedLineCount(lineCount);
  const canonical = canonicalWireAnswer(answer);
  const verdict = canonical.verdict;
  if (verdict.action !== "forgetall" && verdict.action !== "keeplines") {
    return refusal(TWO_VERDICT_GATE_CODE, TWO_VERDICT_GATE_MESSAGE);
  }
  if (verdict.action === "keeplines" && lineCount === null) {
    return refusal(SPANS_OUTSIDE_RESULT_CODE, SPANS_OUTSIDE_RESULT_MESSAGE);
  }
  if (verdict.action === "keeplines" && spansBeforeResult(verdict.ranges)) {
    return refusal(SPANS_OUTSIDE_RESULT_CODE, SPANS_OUTSIDE_RESULT_MESSAGE);
  }
  if (verdict.action === "keeplines" && lineCount !== null
    && spansPastEnd(verdict.ranges, lineCount)) {
    return {
      status: "answered",
      keptWhole: true,
      answer: {
        verdict: {
          unitId: verdict.unitId,
          answeredInRound: verdict.answeredInRound,
          action: "keepall",
        },
      },
    };
  }
  if (verdict.action === "keeplines" && lineCount !== null
    && coversWholeResult(verdict.ranges, lineCount)) {
    return {
      status: "answered",
      answer: {
        verdict: {
          unitId: verdict.unitId,
          answeredInRound: verdict.answeredInRound,
          action: "keepall",
        },
      },
    };
  }
  return { status: "answered", answer: canonical };
}

function canonicalEntryAnswer(answer: EntryAnswer): EntryAnswer {
  const action = normalizeActionKey(answer.action);
  if (action === null || action === answer.action) return answer;
  return { ...answer, action } as EntryAnswer;
}

function canonicalWireAnswer(answer: WireAnswer): WireAnswer {
  const action = normalizeActionKey(answer.verdict.action);
  if (action === null || action === answer.verdict.action) return answer;
  return { ...answer, verdict: { ...answer.verdict, action } as Verdict };
}

function refusal(code: TwoVerdictRefusalCode, message: string): {
  readonly status: "refused";
  readonly code: TwoVerdictRefusalCode;
  readonly message: string;
} {
  return { status: "refused", code, message };
}

function spansBeforeResult(ranges: readonly KeptLineSpan[]): boolean {
  return ranges.some(span => span.from < 1);
}

function spansPastEnd(ranges: readonly KeptLineSpan[], lineCount: number): boolean {
  return ranges.some(span => span.to > lineCount);
}

function checkedLineCount(lineCount: number): void {
  if (!Number.isSafeInteger(lineCount) || lineCount < 1) {
    throw new RangeError("a two-decision normalization needs a positive safe integer line count.");
  }
}

export function coversWholeResult(ranges: readonly KeptLineSpan[], lineCount: number): boolean {
  const merged = normalizeKeptSpans(ranges);
  if (merged === null || merged.length !== 1) return false;
  const only = merged[0];
  return only !== undefined && only.from === 1 && only.to === lineCount;
}
