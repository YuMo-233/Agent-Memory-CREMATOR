
import type { UnitId } from "../types/identity.js";
import type { WireAnswer, WireStamp } from "../verdicts/wire.js";
import { parsePruneAnswer } from "./ask-answer.js";
import type { PruneAnswerRejection } from "./ask-answer.js";
import type { PruneAskRow } from "./ask.js";
import type { PrunePassPlan } from "./pass.js";
import { mergePass } from "./pass-merge.js";
import type { PrunePassApplication, PrunePassRefusal } from "./pass-merge.js";

export interface PrunePassAnswerInput {
  readonly indices: readonly number[];
  readonly stamps: ReadonlyMap<number, WireStamp>;
}

type ParsedRefusal = PrunePassRefusal & { readonly status: "refused" };
type ParsedAnswered = { readonly status: "answered"; readonly index: number; readonly answer: WireAnswer };
type ParsedRow = ParsedAnswered | ParsedRefusal;

export function applyPruneAnswers(
  plan: PrunePassPlan,
  answerTexts: readonly string[],
  input: PrunePassAnswerInput,
): PrunePassApplication {
  const rows = new Map<number, PruneAskRow>(plan.askRows.map(row => [row.index, row] as const));
  const indices = assignedIndices(rows, input, plan.round);
  const outcomes = new Map<number, ParsedRow[]>();
  const rejected: (PruneAnswerRejection & { readonly answerIndex: number })[] = [];
  for (const [answerIndex, text] of answerTexts.entries()) {
    if (indices.length === 0) break;
    const parsed = parsePruneAnswer(text, { indices, stamps: input.stamps });
    for (const row of parsed.rows) {
      const list = outcomes.get(row.index) ?? [];
      list.push(row.status === "answered"
        ? { status: "answered", index: row.index, answer: row.answer }
        : {
            status: "refused", unitId: row.unitId, index: row.index, code: row.code,
            message: row.message, wireCode: row.wireCode, answerIndex,
          });
      outcomes.set(row.index, list);
    }
    for (const entry of parsed.rejected) rejected.push({ ...entry, answerIndex });
  }

  const verdicts = new Map<UnitId, WireAnswer>();
  const refusals = new Map<UnitId, PrunePassRefusal>();
  for (const index of indices) {
    const row = rows.get(index);
    if (row === undefined) continue;
    const list = outcomes.get(index) ?? [];
    const answered = list.filter((entry): entry is ParsedAnswered => entry.status === "answered");
    const only = answered[0];
    if (answered.length === 1 && only !== undefined) {
      verdicts.set(row.unit.id, only.answer);
      continue;
    }
    if (answered.length > 1) {
      refusals.set(row.unit.id, {
        unitId: row.unit.id, index, code: "duplicate-index", answerIndex: null, wireCode: null,
        message: `Index ${String(index)} was answered more than once; that unit is kept.`,
      });
      continue;
    }
    const last = list[list.length - 1];
    refusals.set(row.unit.id, last?.status === "refused" ? last : {
      unitId: row.unit.id, index, code: "missing-index", answerIndex: null, wireCode: null,
      message: `No decision was given for index ${String(index)}; that unit is kept.`,
    });
  }

  return mergePass(plan, verdicts, refusals, rejected);
}

function assignedIndices(
  rows: ReadonlyMap<number, PruneAskRow>,
  input: PrunePassAnswerInput,
  planRound: number,
): readonly number[] {
  const seen = new Set<number>();
  const indices: number[] = [];
  for (const index of input.indices) {
    const row = rows.get(index);
    if (row === undefined) throw new RangeError(`Index ${String(index)} is not assigned by this pass.`);
    if (seen.has(index)) throw new RangeError(`Index ${String(index)} is listed twice.`);
    seen.add(index);
    const stamp = input.stamps.get(index);
    if (stamp === undefined || stamp.unitId !== row.unit.id) {
      throw new RangeError(`The stamp for index ${String(index)} does not name its unit.`);
    }
    if (stamp.answeredInRound !== planRound) {
      throw new RangeError(`The stamp for index ${String(index)} answers round `
        + `${String(stamp.answeredInRound)}, not this pass's round ${String(planRound)}.`);
    }
    indices.push(index);
  }
  return indices;
}
