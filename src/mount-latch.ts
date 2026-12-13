/**
 * The per-entry latch helpers (ISSUE-894, ISSUE-1396, ADR-0104): which scale
 * a reading was taken on, the trigger snapshot a writer persists, the host
 * point a boundary hands the latch, and the view the dock draws.
 *
 * Every function here reads and writes one `RacoonsSessionEntry` only: no
 * mount state is closed over, so the mount keeps just the call site.
 */
import type { DshMountSession, RacoonsSessionEntry } from './plugin.js';
import type { PolicyTriggerView } from './policy-route.js';
import { hostPointOf, t1TargetOf } from './host-point.js';
import { withTriggerScale } from './prune-round-store.js';

/**
 * ADR-0139 (owner ruling 2026-12-10): the window a boundary acts under until
 * the model own number is known. The lookup is not waited for, so the first
 * boundary after a model switch is drawn against this number; the popover
 * marks it as the default. 200,000 is the context length the shipped models
 * declare, the number a session runs under when no window was resolved.
 *
 * It lives here because this module is the only place that draws it.
 */
const DEFAULT_WINDOW_TOKENS = 200_000;
/**
 * ISSUE-894: the scale of the reading the next latch observation would take.
 * The host's own billed prompt when a row has arrived this process; the local
 * estimate before that.
 */
function latchReadingScale(entry: RacoonsSessionEntry): 'host' | 'local' {
  return entry.billedPromptTokens === null ? 'local' : 'host';
}

/**
 * ISSUE-894: true when the latch must not observe this reading. A baseline
 * saved in host tokens and a local estimate are different scales, so the
 * estimate waits for the process's first host row instead of consuming the
 * baseline step (or setting a below-bar mark) with a number it cannot be
 * compared to.
 */
export function latchWaitForHostReading(entry: RacoonsSessionEntry): boolean {
  return entry.latchBaselineScale === 'host' && entry.billedPromptTokens === null
    && !entry.hostReadingSeen;
}

/**
 * ISSUE-894: a baseline a LOCAL reading set (a fresh session that crossed
 * before any usage row) must not be judged by the first host row: the host
 * number is ~1.8× the estimate, so any bar smaller than that gap would read
 * as growth. The host reading becomes the baseline instead, exactly as a
 * pass's post-removal reading does; the saved counters and reason are kept.
 * Returns true when it ran, so the threshold line can name it.
 */
export function forceBaselineForFirstHostReading(entry: RacoonsSessionEntry): boolean {
  if (entry.latchBaselineScale !== 'local' || entry.billedPromptTokens === null) return false;
  const state = entry.pruneTrigger.snapshot();
  if (!state.baselinePending) {
    entry.pruneTrigger.deferBaseline();
  }
  return true;
}

/**
 * ISSUE-894: record what one latch observation did. A fire, or the baseline
 * step a pass leaves, sets the baseline at that reading's scale; a below-bar
 * or no-growth observation leaves the baseline (and its scale) untouched.
 */
export function noteLatchObservation(entry: RacoonsSessionEntry,
  outcome: { readonly fired: boolean; readonly baseline: boolean }): void {
  const scale = latchReadingScale(entry);
  if (scale === 'host') entry.hostReadingSeen = true;
  if (outcome.fired || outcome.baseline) entry.latchBaselineScale = scale;
}

/**
 * ISSUE-894: the latch snapshot a writer publishes, tagged with the scale its
 * baseline was set from. A state with no baseline and no deferred baseline
 * states no scale: there is no number to protect from the other scale. ADR-0104:
 * a deferred baseline (`baselinePending`) carries the scale of the reading
 * that will consume it, so a restart keeps waiting for the host row too.
 */
export function triggerStateOf(entry: RacoonsSessionEntry): ReturnType<typeof withTriggerScale> {
  const state = entry.pruneTrigger.snapshot();
  const scale = state.lastFireUsage === null && !state.baselinePending
    ? null : entry.latchBaselineScale;
  // ISSUE-1377 (survey fault 5): the window and model the baseline was
  // measured under ride the same record, so a resume can revalidate them.
  return withTriggerScale(state, scale,
    { windowTokens: entry.windowTokens, model: entry.windowModel });
}

/**
 * ADR-0104: the reserved completion budget the host's compaction rule
 * subtracts. The probe resolves the same value from `config.maxTokens`, the
 * model-info default, then 0; here the model-info default is the one the
 * boundary resolved for this model/window, configured or host-resolved.
 * Never guessed: an absent header and an unknown default leave the last
 * known value (initially 0, the probe's own documented fallback).
 */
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
/**
 * ADR-0104: whether the reserved budget is real. A header `maxTokens` is
 * always known; otherwise the entry must hold a resolved model default. A
 * zero stored after a failed lookup is not known — the point is deferred.
 */
export function hostReservedCompletionTokensKnownOf(session: DshMountSession,
  entry: RacoonsSessionEntry): boolean {
  return headerMaxTokensOf(session) !== undefined || entry.hostDefaultKey !== null;
}

/**
 * ADR-0104: the host compaction point for this boundary, recomputed from the
 * current window and reserved budget. Null when the window is unresolved, so
 * no caller compares a target to a point it does not have.
 */
export function hostPointFor(entry: RacoonsSessionEntry): number | null {
  return hostPointOf({
    windowTokens: entry.windowTokens,
    reservedCompletionTokens:
      entry.hostReservedKnown ? entry.hostReservedCompletionTokens : null,
  });
}

/**
 * ISSUE-1396: record the point this boundary hands the latch, so the dock draws
 * the number the fold will run at. The probe's own resolved point and the
 * documented-defaults fallback are different numbers whenever the host
 * configures another ratio or headroom, and only this one is the truth.
 */
export function noteHostPoint(entry: RacoonsSessionEntry, tokens: number | null,
  source: 'host' | 'documented-defaults'): void {
  entry.hostPointTokens = tokens;
  entry.hostPointSource = source;
  entry.pruneTrigger.setHostPointTokens(tokens);
}

/**
 * ADR-0104 decision 5: the effective target the dock draws while a rebuild
 * mark stands. Recomputed on every read from the live window, so a route
 * change needs no restart; the stored threshold is still the static bar.
 */
export function triggerViewOf(entry: RacoonsSessionEntry): PolicyTriggerView {
  const state = entry.pruneTrigger.snapshot();
  // ISSUE-1375 / ADR-0140 decision 7: the whole automatic chain is off for
  // this model, so no automatic tier 1 and no fold can run. The latch's own
  // gate is the one the trigger reads, so the dock reads the same answer and
  // never draws a fire that cannot happen.
  const automaticTriggerOff = !entry.pruneTrigger.autoEnabled;
  const thresholdTokens = entry.pruneTrigger.threshold;
  // ISSUE-1396: the point this boundary handed the latch, never a second
  // computation from the documented defaults: the probe's own resolved point
  // is the one the fold runs at. The fallback covers a view read before any
  // boundary ran, when no point has been handed over yet.
  const hostPointTokens = entry.hostPointTokens ?? hostPointFor(entry);
  const hostPointSource: 'host' | 'documented-defaults' = entry.hostPointTokens === null
    ? 'documented-defaults' : entry.hostPointSource;
  // ADR-0126: the target is the baseline plus the bar, bounded by the stop
  // line; the point is reported beside it and decides no fire.
  const target = t1TargetOf(state.lastFireUsage, thresholdTokens, entry.windowTokens,
    entry.pruneTrigger.tierLineTokens);
  /**
   * ADR-0129: the fold the popover reports. The queued tier 2 is the armed
   * state, and the option in force decides the point it runs at: with the
   * option on the context rolls to the host compaction point, where the
   * hijack runs the fold; with it off tier 1 fires at its next point and the
   * fold runs there. The mount reports the latch's own answers, so the row and
   * the trigger cannot name different points.
   */
  const foldAtCompactionPoint = entry.pruneTrigger.stopAutoTriggerNearCompaction;
  // ISSUE-1394: the verdict is the latch's own hold, the getter the trigger
  // reads before a fire. The compaction option above moves the fold's point;
  // it is not a term of the verdict, so the display may not add it.
  const held = entry.pruneTrigger.t1Held;
  // ISSUE-1394: with the option off a stood-down tier 1 has no fold point at
  // all - the next T1 point is the one the verdict refuses - so the fold row
  // may not be drawn. With the option on the fold still runs at the host point
  // (ADR-0099), and the stand-down row says so.
  const foldArmed = state.t2Queued === true && !automaticTriggerOff
    && (foldAtCompactionPoint || !held);
  const foldAtTokens = !foldArmed ? null
    : foldAtCompactionPoint ? hostPointTokens : (target === null ? null : target.rearmAt);
  /**
   * ISSUE-1382: a tier 1 that a pass stood down at the post-pass line fires
   * nothing, so the popover may not draw a next fire beside it. The latch's
   * stored arm is the fact (never a recomputation from the line in force), and
   * the view names the point the fold runs at instead.
   */
  // ISSUE-1382: the latch's own decision, never a second rule here, so the
  // dock and the trigger agree after a summary as well as after a pass.
  const stoodDown = automaticTriggerOff || held;
  /**
   * ADR-0139 decisions 3-5 (owner ruling 2026-12-10): whether a window is
   * known. The lookup is never waited for, so the step after a mount or a
   * model switch has none: the popover then shows the default window and
   * marks it as the default, and no next fire is drawn. A window is known
   * when one is in force — the model's own answer or the configured one
   * (ISSUE-1404: no default window is ever put in force).
   */
  const windowKnown = entry.windowTokens !== null;
  return {
    rebuildBaseline: state.rebuildBaseline === true,
    baselineTokens: state.lastFireUsage,
    thresholdTokens,
    hostPointTokens,
    hostPointSource,
    rearmAt: target === null ? null : target.rearmAt,
    rearmCapped: target !== null && target.capped,
    // ISSUE-1382: absent while tier 1 fires, so an older view reads the same.
    ...(stoodDown ? {
      stoodDown: true,
      ...(automaticTriggerOff ? { automaticTriggerOff: true }
        : { stoodDownAtTokens: hostPointTokens }),
    } : {}),
    // ADR-0129: all three are absent while no fold is due, so an older row of
    // tests that writes the rest of the view verbatim still reads the same.
    ...(foldArmed ? {
      foldArmed: true,
      foldAtTokens,
      foldAtSource: foldAtCompactionPoint ? 'compaction-point' as const : 'next-t1-point' as const,
    } : {}),
    // ADR-0139 decision 5: both are absent while the window is known, so the
    // view a known window gets is the same object as before.
    ...(windowKnown ? {} : {
      windowKnown: false,
      defaultWindowTokens: DEFAULT_WINDOW_TOKENS,
    }),
  };
}

