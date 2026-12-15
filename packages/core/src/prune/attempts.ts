
import type { PruneAnswerRefusalCode, PruneAnswerRow } from "./ask-answer.js";
import { PRUNE_ANSWER_REFUSAL_CODES } from "./ask-answer.js";
import type { PruneAskRow } from "./ask-message.js";
import type { PruneCarryOverPlan } from "./ask-carry.js";

export const ABSENT_CODE: PruneAnswerRefusalCode = "missing-index";

export interface PruneTableAttempt {
  readonly tableUnits: number;
  readonly attempt: number;
  readonly answered: number;
  readonly keptWhole?: number;
  readonly refusedByCode: Readonly<Record<PruneAnswerRefusalCode, number>>;
}

export interface PrunePassAttemptTotals {
  readonly tables: number;
  readonly carried: number;
  readonly reasked: number;
  readonly finalRefusals: number;
  readonly deferred: number;
}

export function summarizeTableAttempt(
  table: readonly PruneAskRow[],
  outcomes: readonly PruneAnswerRow[],
  attempt: number,
): PruneTableAttempt {
  checkedTable(table);
  checkedAttempt(attempt);
  const byIndex = outcomeMap(outcomes);
  const refusedByCode = Object.fromEntries(
    PRUNE_ANSWER_REFUSAL_CODES.map(code => [code, 0] as const),
  ) as Record<PruneAnswerRefusalCode, number>;
  let answered = 0;
  let keptWhole = 0;
  for (const row of table) {
    const outcome = byIndex.get(row.index);
    if (outcome?.status === "answered") {
      answered += 1;
      if (outcome.keptWhole === true) keptWhole += 1;
    } else refusedByCode[codeOf(outcome)] += 1;
  }
  return {
    tableUnits: table.length, attempt, answered, refusedByCode,
    ...(keptWhole > 0 ? { keptWhole } : {}),
  };
}

export function summarizePassAttempts(
  plans: readonly PruneCarryOverPlan[],
  tables: number,
): PrunePassAttemptTotals {
  if (!Number.isSafeInteger(tables) || tables < 0) {
    throw new RangeError("tables must be a non-negative safe integer.");
  }
  let carried = 0;
  let reasked = 0;
  let finalRefusals = 0;
  let deferred = 0;
  for (const [position, plan] of plans.entries()) {
    carried += plan.carry.length;
    finalRefusals += plan.final.length;
    deferred += plan.deferred.length;
    if (plan.carry.length === 0) continue;
    const later = new Set<number>();
    for (const next of plans.slice(position + 1)) {
      for (const row of next.table) later.add(row.index);
    }
    for (const entry of plan.carry) if (later.has(entry.index)) reasked += 1;
  }
  return { tables, carried, reasked, finalRefusals, deferred };
}

export function codeOf(outcome: PruneAnswerRow | undefined): PruneAnswerRefusalCode {
  if (outcome === undefined) return ABSENT_CODE;
  return outcome.status === "refused" ? outcome.code : ABSENT_CODE;
}

export function outcomeMap(
  outcomes: readonly PruneAnswerRow[],
): ReadonlyMap<number, PruneAnswerRow> {
  const byIndex = new Map<number, PruneAnswerRow>();
  for (const outcome of outcomes) byIndex.set(outcome.index, outcome);
  return byIndex;
}

export function checkedTable(table: readonly PruneAskRow[]): void {
  const seen = new Set<number>();
  for (const row of table) {
    if (!Number.isSafeInteger(row.index) || row.index < 1) {
      throw new RangeError("Every index in the next table must be a positive safe integer.");
    }
    if (seen.has(row.index)) {
      throw new RangeError(`The next table names index ${String(row.index)} twice.`);
    }
    seen.add(row.index);
  }
}

export function checkedAttempt(attempt: number): number {
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new RangeError("attempt must be a positive safe integer.");
  }
  return attempt;
}
