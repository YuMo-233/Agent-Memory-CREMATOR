
import type { DurableCremated, DurableTierSpanRecord } from './mount-state.js';

export interface CrematedByteDelta {
  readonly t1?: number;
  readonly t2?: number;
  readonly t3?: number;
  readonly removals?: number;
}

export function emptyCrematedBlock(sessionId: string): DurableCremated {
  return { sessionId, t1: 0, t2: 0, t3: 0, removals: 0, atMs: 0 };
}

function crematedCount(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function hasCrematedDelta(delta: CrematedByteDelta): boolean {
  return crematedCount(delta.t1) > 0 || crematedCount(delta.t2) > 0
    || crematedCount(delta.t3) > 0 || crematedCount(delta.removals) > 0;
}

export function t1CrematedDelta(removedBytes: number): CrematedByteDelta {
  return { t1: crematedCount(removedBytes) };
}

export function landedCrematedDelta(
  tier: 't2' | 't3',
  record: DurableTierSpanRecord | null | undefined,
): CrematedByteDelta {
  if (record === null || record === undefined) return {};
  const delta: { t2?: number; t3?: number; removals?: number } = {};
  if (record.shadowedByteCount !== undefined) {
    if (tier === 't2') delta.t2 = record.shadowedByteCount;
    else delta.t3 = record.shadowedByteCount;
  }
  if (record.removalCount !== undefined) delta.removals = record.removalCount;
  return delta;
}

export function nextCrematedBlock(
  prior: DurableCremated | null,
  sessionId: string,
  delta: CrematedByteDelta,
  atMs: number,
): DurableCremated {
  const base = prior !== null && prior.sessionId === sessionId
    ? prior : emptyCrematedBlock(sessionId);
  return {
    sessionId,
    t1: base.t1 + crematedCount(delta.t1),
    t2: base.t2 + crematedCount(delta.t2),
    t3: base.t3 + crematedCount(delta.t3),
    removals: base.removals + crematedCount(delta.removals),
    atMs: Math.max(base.atMs, crematedCount(atMs)),
  };
}
