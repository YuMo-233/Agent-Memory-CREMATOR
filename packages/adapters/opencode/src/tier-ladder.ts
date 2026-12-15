import { CharHeuristicTokenMeter, toBytes } from '@cremator/core';
import type { PruneWindowTrigger, Tier } from '@cremator/core';
import type { OpencodeMessage } from './host.js';
import type { DurableTierState } from './mount-state.js';
import { allMessagesHaveIds } from './tier-state.js';

export interface TierReadingInput {
  readonly wireTokens: number | null;
  readonly wireRowStale?: boolean;
  readonly currentRevision: string | null;
  readonly tiers: DurableTierState;
  readonly localEstimate: number;
  readonly wireLocalEstimate?: number | null;
}

export interface TierReading {
  readonly reading: number;
  readonly scale: 'wire' | 'local';
  readonly localEstimate: number;
  readonly wirePerLocal: number | null;
}

export interface TierBoundaryInput {
  readonly sessionId: string;
  readonly messages: OpencodeMessage[];
  readonly tiers: DurableTierState;
  readonly windowTokens: number | null;
  readonly pruneTrigger: PruneWindowTrigger;
  readonly wireTokens: number | null;
  readonly wireRowStale?: boolean;
  readonly wireLocalEstimate?: number | null;
  readonly currentRevision: string | null;
  readonly persistTiers: (next: DurableTierState) => void;
  readonly journal: (kind: string, fields: Record<string, unknown>) => void;
}

export interface TierBoundaryOutcome {
  readonly fired: boolean;
  readonly tier: Tier | null;
  readonly t1Crossed: boolean;
  readonly spliced: boolean;
  readonly tiers: DurableTierState;
  readonly owedSummary: TierSummaryReading | null;
}

export interface TierSummaryReading {
  readonly reading: number;
  readonly scale: 'host' | 'local';
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return sorted;
  }) ?? '';
}

export function estimateMessagesTokens(messages: readonly OpencodeMessage[]): number {
  return new CharHeuristicTokenMeter().estimate(toBytes(canonicalJson(messages)));
}

export function resolveTierReading(input: TierReadingInput): TierReading {
  const { wireTokens, currentRevision, tiers, localEstimate } = input;
  if (input.wireRowStale !== true && wireTokens !== null && tiers.liveRevision !== null
    && currentRevision === tiers.liveRevision) {
    const ratioLocal = input.wireLocalEstimate !== undefined
      ? input.wireLocalEstimate
      : localEstimate;
    const wirePerLocal = wireTokens > 0 && ratioLocal !== null && ratioLocal > 0
      ? wireTokens / ratioLocal
      : tiers.wirePerLocal;
    return { reading: wireTokens, scale: 'wire', localEstimate, wirePerLocal };
  }
  const reading = Math.round(localEstimate * (tiers.wirePerLocal ?? 1));
  return { reading, scale: 'local', localEstimate, wirePerLocal: tiers.wirePerLocal };
}

function inert(tiers: DurableTierState): TierBoundaryOutcome {
  return {
    fired: false, tier: null, t1Crossed: false, spliced: false, owedSummary: null, tiers,
  };
}

export async function evaluateAndApplyTierBoundary(
  input: TierBoundaryInput,
): Promise<TierBoundaryOutcome> {
  const {
    sessionId, messages, windowTokens, pruneTrigger, wireTokens,
    wireRowStale, wireLocalEstimate, currentRevision, persistTiers, journal,
  } = input;
  let tiers = input.tiers;

  if (windowTokens === null) return inert(tiers);

  if (!allMessagesHaveIds(messages)) {
    journal('prune-threshold', {
      sessionId, skippedReason: 'message-ids-absent', window: windowTokens,
    });
    return inert(tiers);
  }

  const localEstimate = estimateMessagesTokens(messages);
  const resolved = resolveTierReading({
    wireTokens, currentRevision, tiers, localEstimate,
    ...(wireRowStale === undefined ? {} : { wireRowStale }),
    ...(wireLocalEstimate === undefined ? {} : { wireLocalEstimate }),
  });
  if (resolved.wirePerLocal !== tiers.wirePerLocal) {
    tiers = { ...tiers, wirePerLocal: resolved.wirePerLocal };
  }
  const readingScale: 'host' | 'local' = resolved.scale === 'wire' ? 'host' : 'local';
  const snapshotBefore = pruneTrigger.snapshot();
  const rebased = resolved.scale === 'wire'
    && (tiers.baselineScale ?? 'host') === 'local'
    && !snapshotBefore.baselinePending;
  if (rebased) pruneTrigger.notePassCompleted();
  const belowSinceFireBefore = pruneTrigger.snapshot().belowSinceFire;
  const decision = pruneTrigger.observeTier(resolved.reading, {
    billed: readingScale === 'host',
    armFromEstimate: readingScale === 'host',
  });
  const t1Crossed = decision.fired && decision.tier === 't1';
  if (decision.fired || decision.reason === 'baseline') {
    tiers = { ...tiers, baselineScale: readingScale };
  }
  journal('prune-threshold', {
    sessionId,
    estimatedTokens: resolved.reading,
    scale: resolved.scale,
    baselineScale: tiers.baselineScale ?? null,
    rebased,
    localEstimate: resolved.localEstimate,
    wireTokens,
    ...(wireRowStale === true ? { wireRowStale: true } : {}),
    currentRevision,
    window: windowTokens,
    threshold: pruneTrigger.threshold,
    skipAt: pruneTrigger.skipThreshold,
    postPassStopAt: pruneTrigger.postPassStopLine,
    tier: decision.tier,
    tierReason: decision.reason,
    crossed: t1Crossed,
    ...pruneTrigger.tierState,
  });

  const persistTrigger = (): DurableTierState => {
    const next: DurableTierState = { ...tiers, trigger: pruneTrigger.snapshot() };
    persistTiers(next);
    return next;
  };

  if (pruneTrigger.tierThreePending) {
    return {
      fired: false,
      tier: 't3',
      t1Crossed: false,
      spliced: false,
      owedSummary: { reading: resolved.reading, scale: readingScale },
      tiers: persistTrigger(),
    };
  }

  if (!decision.fired) {
    const durableNonFire = decision.reason === 'baseline'
      || (decision.reason === 'below-bar'
        && !belowSinceFireBefore
        && pruneTrigger.snapshot().belowSinceFire);
    return durableNonFire ? inert(persistTrigger()) : inert(tiers);
  }

  if (decision.tier === 't1') {
    return {
      fired: true, tier: 't1', t1Crossed: true, spliced: false, owedSummary: null,
      tiers: persistTrigger(),
    };
  }

  return inert(tiers);
}
