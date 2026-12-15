import { pruneRecordOf, UNIT_KINDS } from '@cremator/core';
import type {
  PruneAttemptTelemetry, PrunePassApplication, PrunePassPlan, PruneRecordedFields, UnitId,
  UnitKind,
} from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';

export type PruneRefusalReason =
  | 'no-llm-service' | 'not-configured' | 'internal-error' | 'no-seed' | 'seed-refused';

export const PRUNE_COMMAND = '/cremate';

export interface PruneSummaryTrace {
  readonly unitId: UnitId;
  readonly summary: string;
}

export interface RecordOnlyPruneOutcome {
  readonly plan: PrunePassPlan;
  readonly application: PrunePassApplication | null;
  readonly record: PruneRecordedFields;
  readonly withheldCount: Readonly<Record<UnitKind, number>>;
  readonly refusedFor: PruneRefusalReason | null;
  readonly asks: number;
  readonly attempts: PruneAttemptTelemetry | null;
  readonly keeplinesSummaries: readonly PruneSummaryTrace[];
  readonly keepAllUnitIds: readonly UnitId[];
}

function emptyWithheldCount(): Record<UnitKind, number> {
  return Object.fromEntries(UNIT_KINDS.map(kind => [kind, 0] as const)) as Record<UnitKind, number>;
}

export function recordOnlyOutcome(plan: PrunePassPlan,
  application: PrunePassApplication | null, refusedFor: PruneRefusalReason | null,
  asks: number, attempts: PruneAttemptTelemetry | null = null,
  keepAllUnitIds: readonly UnitId[] = []): RecordOnlyPruneOutcome {
  const summaries: PruneSummaryTrace[] = [];
  for (const removal of application?.removals ?? []) {
    if (removal.origin === 'l2' && removal.action === 'keeplines'
      && removal.keeplinesSummary !== undefined) {
      summaries.push({ unitId: removal.unitId, summary: removal.keeplinesSummary });
    }
  }
  const withheldCount = emptyWithheldCount();
  for (const verdict of application?.withheld ?? []) withheldCount[verdict.kind] += 1;
  return { plan, application, record: pruneRecordOf(plan, application, attempts),
    withheldCount, refusedFor, asks, attempts, keeplinesSummaries: summaries,
    keepAllUnitIds };
}

export function journalPruneRecord(sessionId: string, outcome: RecordOnlyPruneOutcome,
  journal: MountJournal): void {
  journal('prune-recorded', { sessionId, reason: outcome.refusedFor,
    ...outcome.record, asks: outcome.asks, withheldCount: outcome.withheldCount,
    keeplinesSummaries: outcome.keeplinesSummaries });
}
