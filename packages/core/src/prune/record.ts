
import type { PruneAnswerRefusalCode } from "./ask-answer.js";
import { PRUNE_ANSWER_REFUSAL_CODES } from "./ask-answer.js";
import type { PrunePassAttemptTotals, PruneTableAttempt } from "./attempts.js";
import { DEDUPE_CLASSES } from "./dedupe/types.js";
import type { DedupeClass } from "./dedupe/types.js";
import type { PrunePassPlan } from "./pass.js";
import { estimatePassTokens } from "./pass.js";
import type { PrunePassApplication } from "./pass-merge.js";
import type { UnitId } from "../types/identity.js";
import type { Level1Rule } from "./types.js";
import { LEVEL1_RULES } from "./level1.js";

export const PRUNE_REMOVAL_ACTIONS = ["keeplines", "forgetall", "forgetlines"] as const;

export type PruneRemovalAction = (typeof PRUNE_REMOVAL_ACTIONS)[number];

export interface PruneAttemptTelemetry {
  readonly tables: readonly PruneTableAttempt[];
  readonly pass: PrunePassAttemptTotals;
}

export interface PruneRecordedFields {
  readonly round: number;
  readonly l1RemovalCount: Readonly<Record<Level1Rule, number>>;
  readonly dedupeCount: Readonly<Record<DedupeClass, number>>;
  readonly l2RemovalCount: Readonly<Record<PruneRemovalAction, number>>;
  readonly refusedCount: Readonly<Record<PruneAnswerRefusalCode, number>>;
  readonly rejectedCount: number;
  readonly estTokens: {
    readonly l1RemovalsBytes: number;
    readonly dedupeRemovalsBytes: number;
    readonly askTableTokens: number;
    readonly total: number;
  };
  readonly tableAttempts: readonly PruneTableAttempt[];
  readonly passAttempts: PrunePassAttemptTotals;
}

const NO_ATTEMPTS: PrunePassAttemptTotals = Object.freeze(
  { tables: 0, carried: 0, reasked: 0, finalRefusals: 0, deferred: 0 },
);

export function pruneRecordOf(
  plan: PrunePassPlan,
  application: PrunePassApplication | null,
  attempts: PruneAttemptTelemetry | null = null,
): PruneRecordedFields {
  const l1RemovalCount: Record<Level1Rule, number> = Object.fromEntries(
    LEVEL1_RULES.map(rule => [rule, 0] as const),
  ) as Record<Level1Rule, number>;
  const dedupeCount: Record<DedupeClass, number> = Object.fromEntries(
    DEDUPE_CLASSES.map(name => [name, 0] as const),
  ) as Record<DedupeClass, number>;
  const l2RemovalCount: Record<PruneRemovalAction, number> = Object.fromEntries(
    PRUNE_REMOVAL_ACTIONS.map(action => [action, 0] as const),
  ) as Record<PruneRemovalAction, number>;
  const refusedCount: Record<PruneAnswerRefusalCode, number> = Object.fromEntries(
    PRUNE_ANSWER_REFUSAL_CODES.map(code => [code, 0] as const),
  ) as Record<PruneAnswerRefusalCode, number>;
  if (application === null) {
    for (const removal of plan.l1.removals) {
      l1RemovalCount[removal.rule] += 1;
    }
    for (const removal of plan.dedupe.removals) {
      dedupeCount[removal.rule] += 1;
    }
  } else {
    for (const removal of application.removals) {
      if (removal.origin === "l1") l1RemovalCount[removal.rule] += 1;
      else if (removal.origin === "dedupe") dedupeCount[removal.rule] += 1;
      else l2RemovalCount[removal.action] += 1;
    }
    for (const refusal of application.refused) refusedCount[refusal.code] += 1;
  }
  return {
    round: plan.round,
    l1RemovalCount,
    dedupeCount,
    l2RemovalCount,
    refusedCount,
    rejectedCount: application === null ? 0 : application.rejected.length,
    estTokens: estimatePassTokens(plan, cancelledUnitIds(application)),
    tableAttempts: attempts?.tables ?? [],
    passAttempts: attempts?.pass ?? NO_ATTEMPTS,
  };
}

function cancelledUnitIds(application: PrunePassApplication | null): ReadonlySet<UnitId> {
  if (application === null) return new Set();
  const cancelled = new Set<UnitId>();
  for (const entry of application.cancellations ?? []) cancelled.add(entry.unitId);
  return cancelled;
}
