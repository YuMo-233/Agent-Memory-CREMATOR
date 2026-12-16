import type { DshMountSession, RacoonsSessionEntry } from './plugin.js';
import type { PolicyTriggerView } from './policy-route.js';
import { hostPointOf, t1TargetOf } from './host-point.js';
import { withTriggerScale } from './prune-round-store.js';

const DEFAULT_WINDOW_TOKENS = 200_000;
function latchReadingScale(entry: RacoonsSessionEntry): 'host' | 'local' {
  return entry.billedPromptTokens === null ? 'local' : 'host';
}

export function latchWaitForHostReading(entry: RacoonsSessionEntry): boolean {
  return entry.latchBaselineScale === 'host' && entry.billedPromptTokens === null
    && !entry.hostReadingSeen;
}

export function forceBaselineForFirstHostReading(entry: RacoonsSessionEntry): boolean {
  if (entry.latchBaselineScale !== 'local' || entry.billedPromptTokens === null) return false;
  const state = entry.pruneTrigger.snapshot();
  if (!state.baselinePending) {
    entry.pruneTrigger.deferBaseline();
  }
  return true;
}

export function noteLatchObservation(entry: RacoonsSessionEntry,
  outcome: { readonly fired: boolean; readonly baseline: boolean }): void {
  const scale = latchReadingScale(entry);
  if (scale === 'host') entry.hostReadingSeen = true;
  if (outcome.fired || outcome.baseline) entry.latchBaselineScale = scale;
}

export function triggerStateOf(entry: RacoonsSessionEntry): ReturnType<typeof withTriggerScale> {
  const state = entry.pruneTrigger.snapshot();
  const scale = state.lastFireUsage === null && !state.baselinePending
    ? null : entry.latchBaselineScale;
  return withTriggerScale(state, scale,
    { windowTokens: entry.windowTokens, model: entry.windowModel });
}

export function headerMaxTokensOf(session: DshMountSession): number | undefined {
  const config = typeof session.requestHeader === 'function'
    ? session.requestHeader()?.config : undefined;
  const configured = config === undefined ? undefined : config['maxTokens'];
  return typeof configured === 'number' && Number.isSafeInteger(configured)
    && configured >= 0 ? configured : undefined;
}
export function hostReservedCompletionTokensOf(session: DshMountSession,
  entry: RacoonsSessionEntry): number {
  const configured = headerMaxTokensOf(session);
  if (configured !== undefined) return configured;
  return entry.hostDefaultMaxTokens ?? entry.hostReservedCompletionTokens;
}
export function hostReservedCompletionTokensKnownOf(session: DshMountSession,
  entry: RacoonsSessionEntry): boolean {
  return headerMaxTokensOf(session) !== undefined || entry.hostDefaultKey !== null;
}

export function hostPointFor(entry: RacoonsSessionEntry): number | null {
  return hostPointOf({
    windowTokens: entry.windowTokens,
    reservedCompletionTokens:
      entry.hostReservedKnown ? entry.hostReservedCompletionTokens : null,
  });
}

export function noteHostPoint(entry: RacoonsSessionEntry, tokens: number | null,
  source: 'host' | 'documented-defaults'): void {
  entry.hostPointTokens = tokens;
  entry.hostPointSource = source;
  entry.pruneTrigger.setHostPointTokens(tokens);
}

export function triggerViewOf(entry: RacoonsSessionEntry): PolicyTriggerView {
  const state = entry.pruneTrigger.snapshot();
  const automaticTriggerOff = !entry.pruneTrigger.autoEnabled;
  const thresholdTokens = entry.pruneTrigger.threshold;
  const hostPointTokens = entry.hostPointTokens ?? hostPointFor(entry);
  const hostPointSource: 'host' | 'documented-defaults' = entry.hostPointTokens === null
    ? 'documented-defaults' : entry.hostPointSource;
  const target = t1TargetOf(state.lastFireUsage, thresholdTokens, entry.windowTokens,
    entry.pruneTrigger.tierLineTokens);
  const foldAtCompactionPoint = entry.pruneTrigger.stopAutoTriggerNearCompaction;
  const held = entry.pruneTrigger.t1Held;
  const foldArmed = state.t2Queued === true && !automaticTriggerOff
    && (foldAtCompactionPoint || !held);
  const foldAtTokens = !foldArmed ? null
    : foldAtCompactionPoint ? hostPointTokens : (target === null ? null : target.rearmAt);
  const stoodDown = automaticTriggerOff || held;
  const windowKnown = entry.windowTokens !== null;
  return {
    rebuildBaseline: state.rebuildBaseline === true,
    baselineTokens: state.lastFireUsage,
    thresholdTokens,
    hostPointTokens,
    hostPointSource,
    ...(entry.hostReservedKnown && entry.hostReservedCompletionTokens > 0
      ? { reservedCompletionTokens: entry.hostReservedCompletionTokens } : {}),
    rearmAt: target === null ? null : target.rearmAt,
    rearmCapped: target !== null && target.capped,
    ...(stoodDown ? {
      stoodDown: true,
      ...(automaticTriggerOff ? { automaticTriggerOff: true }
        : { stoodDownAtTokens: hostPointTokens }),
    } : {}),
    ...(foldArmed ? {
      foldArmed: true,
      foldAtTokens,
      foldAtSource: foldAtCompactionPoint ? 'compaction-point' as const : 'next-t1-point' as const,
    } : {}),
    ...(windowKnown ? {} : {
      windowKnown: false,
      defaultWindowTokens: DEFAULT_WINDOW_TOKENS,
    }),
  };
}


