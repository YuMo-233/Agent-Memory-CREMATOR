
import type { UnitId } from "../types/identity.js";
import type { PruneAnswerRefusalCode, PruneAnswerRow } from "./ask-answer.js";
import { checkedAttempt, checkedTable, codeOf, outcomeMap } from "./attempts.js";
import type { PruneAskRow } from "./ask-message.js";

export const PRUNE_ASK_REASK_ROUNDS = 0;

export interface PruneCarryEntry {
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  readonly code: PruneAnswerRefusalCode;
  readonly attempt: number;
}

export interface PruneCarryFinal {
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  readonly code: PruneAnswerRefusalCode;
  readonly attempt: number;
  readonly message: string;
}

export interface PruneCarryOverPlan {
  readonly attempt: number;
  readonly table: readonly PruneAskRow[];
  readonly carry: readonly PruneCarryEntry[];
  readonly final: readonly PruneCarryFinal[];
  readonly deferred: readonly PruneCarryDeferred[];
}

export interface PruneCarryDeferred {
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  readonly attempt: number;
}

export interface PlanCarryOverOptions {
  readonly attempt?: number;
  readonly halted?: boolean;
}

export function planCarryOver(
  table: readonly PruneAskRow[],
  outcomes: readonly PruneAnswerRow[],
  options: PlanCarryOverOptions = {},
): PruneCarryOverPlan {
  checkedTable(table);
  const attempt = checkedAttempt(options.attempt ?? 1);
  const byIndex = outcomeMap(outcomes);
  const carry: PruneCarryEntry[] = [];
  const final: PruneCarryFinal[] = [];
  const deferred: PruneCarryDeferred[] = [];
  const halted = options.halted ?? false;
  for (const row of table) {
    if (halted) {
      deferred.push({ row, index: row.index, unitId: row.unit.id, attempt: attempt + 1 });
      continue;
    }
    const outcome = byIndex.get(row.index);
    if (outcome?.status === "answered") continue;
    const code = codeOf(outcome);
    final.push({ row, index: row.index, unitId: row.unit.id, code, attempt,
      message: finalMessage(row.index, outcome) });
  }
  return { attempt, table, carry, final, deferred };
}

function finalMessage(index: number, outcome: PruneAnswerRow | undefined): string {
  return outcome?.status === "refused" ? outcome.message
    : `Index ${String(index)} was not answered; that unit is kept.`;
}
