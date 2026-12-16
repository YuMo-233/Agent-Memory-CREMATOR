import type { Meter } from '../meter/meter.js';
import type { SessionId, UnitId } from '../types/identity.js';
import type { SessionSnapshot } from '../types/transcript.js';
import type { ProcessingUnit } from '../units/types.js';
import { isCandidateNode, UnitTracker } from '../units/tracker.js';
import { canonicalManifestBytes } from '../util/bytes.js';
import { VerdictTracker } from '../verdicts/tracker.js';
import type { VerdictBatch, VerdictState } from '../verdicts/types.js';

export function liveUnits(
  snapshot: SessionSnapshot, sessionId: SessionId, barBytes: number,
): readonly ProcessingUnit[] {
  const candidates = new Set(snapshot.nodes.filter(isCandidateNode).map(node => node.id));
  return new UnitTracker({ sessionId, barBytes }).units(snapshot)
    .filter(unit => candidates.has(unit.nodeId));
}

export interface RequestPrefix {
  readonly system: string;
  readonly tools: readonly unknown[];
}

export interface ContentEstimate {
  readonly contentTokens: number;
  readonly prefixTokens: number;
  readonly totalTokens: number;
}

export function estimateContent(
  meter: Meter, snapshot: SessionSnapshot, incoming: Uint8Array | null,
  prefix: RequestPrefix | null,
): ContentEstimate {
  const contentTokens = snapshot.nodes.reduce(
    (sum, node) => sum + meter.estimate(node.bytes.slice()), 0,
  ) + (incoming === null ? 0 : meter.estimate(incoming.slice()));
  const prefixTokens = prefix === null ? 0 : meter.estimate(canonicalManifestBytes({
    system: prefix.system,
    tools: prefix.tools,
  }));
  return { contentTokens, prefixTokens, totalTokens: contentTokens + prefixTokens };
}

export function estimatedContentTokens(
  meter: Meter, snapshot: SessionSnapshot, incoming: Uint8Array | null,
  prefix: RequestPrefix | null,
): number {
  return estimateContent(meter, snapshot, incoming, prefix).totalTokens;
}

export function unitsFromWindow(
  snapshot: SessionSnapshot, sessionId: SessionId, barBytes: number, window: readonly UnitId[],
): readonly ProcessingUnit[] {
  const named = new Set(window);
  return liveUnits(snapshot, sessionId, barBytes).filter(unit => named.has(unit.id));
}

export function judgeWindow(units: readonly ProcessingUnit[], batch: VerdictBatch): VerdictState {
  const removable = units.filter(unit => unit.apply !== "withheld");
  const round = Number.isSafeInteger(batch.round) && batch.round >= 0 ? batch.round : 0;
  const tracker = new VerdictTracker({ units: removable, round });
  for (const verdict of batch.verdicts) tracker.judge(verdict);
  return tracker.state();
}
