/**
 * The depth trigger (ISSUE-022 chunk 6; ADR-0050 decisions 1–3). Harness-
 * agnostic and pure: the mount owns the reading and what a fire schedules;
 * this module owns WHEN an automatic prune ask fires.
 *
 * The bar is an absolute token count when the mount configures one
 * (`pruneThresholdTokens`; the product's test value is 60 000). An explicit bar
 * wins over the host window, and it arms the latch on its own: the latch needs
 * no window to arm at a depth the mount owns.
 *
 * If only a window is configured, the trigger falls back to one-half of it
 * (ADR-0009 §Amendment 2026-10-24). That is the deprecated compatibility path
 * ADR-0050 decision 2 keeps for old launch rows, never the product rule.
 *
 * WHICH reading the mount feeds is the mount's decision (ISSUE-092): dsh feeds
 * the host's billed prompt for the last accounted request, one step stale, and
 * falls back to the local whole-request estimate only before the first usage
 * row. The local estimate counted message text only, so on live runs it read
 * ~0.56 of the host meter and a 200 000 bar never armed. The opencode adapter
 * feeds the same kind of reading from its reconciliation meter.
 *
 * The re-arm policy (CRITIC-022 P1-1, provisional 2026-10-24, PM-ruled;
 * restated in bars by ADR-0050 decision 3):
 *
 *   (a) after ANY pass completes — manual or auto-fired — the latch re-arms; a
 *       pass that throws re-arms too, so one failure never disables auto-prune
 *       for the rest of the session;
 *   (b) an observation fires when usage is at or above the bar AND either usage
 *       has been below the bar since the last fire (a crossing), or it has grown
 *       by at least one re-arm delta since the baseline the last pass left. The
 *       delta is the explicit bar when one is configured, else half the window.
 *       The baseline after a pass is the pass's own post-removal reading — the
 *       first observation after it (ADR-0050 Amendment 2026-11-18): a pass at
 *       254 000 that removes 40 000 re-fires at 274 000, not 314 000;
 *   (c) a native host compaction is an external reset: it re-arms the latch as
 *       if a pass had completed, so a session the host compacted is pruned by
 *       the next crossing instead of waiting out a growth delta that the
 *       compaction already invalidated (the ISSUE-022 DoD backstop);
 *   (d) no automatic fire when the stop test holds (owner ruling 2026-11-30;
 *       ADR-0050): the reading is at or above 70% of the host window, OR the
 *       reading the last pass left is over 55% of it (single-tier; tiered mode's
 *       post-pass line is the adjustable `t2PostPassRatio`, default 40%). Native
 *       compaction is imminent at the first; a pass that still leaves over half
 *       the window buys little at the second. The host compacts and (c) re-arms
 *       from its surface. Both re-arm as the baseline does: a below-bar excursion
 *       lets the next crossing fire, and a window resolved later moves both
 *       lines. A manual pass is not the automatic trigger and is not affected.
 *
 * The old rule re-armed only below the line, so a single pass (or one throw)
 * left the session above half and the latch closed for good.
 *
 * Pure and session-local: it holds numbers, takes numbers, returns a boolean.
 */
export function resolveContextWindowTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: contextWindowTokens must be null or a positive safe integer');
  }
  return value;
}

/**
 * The absolute prune bar as the mount resolves it (ADR-0050 decision 2):
 * absent or null means "no explicit bar" and the window path decides; anything
 * else must be a positive safe integer. Same shape as the window validator, so
 * the config resolver and the latch cannot disagree about what a bar is.
 */
export function resolvePruneThresholdTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: pruneThresholdTokens must be null or a positive safe integer');
  }
  return value;
}

/**
 * The depth at or above which no automatic pass fires: 70% of the host window
 * (owner ruling 2026-11-30; ADR-0050), rounded UP so the line is always an
 * integer reading. A fractional line (333,333 × 0.7 = 233,333.1) cannot be
 * journaled as a token count; the bench's safe-integer reader records it as
 * `null`, losing the line from the record. The ceiling is the first integer at
 * or above 70%. No window means no line. A mount that journals the line before
 * any session opens reads it here, so no adapter keeps a copy of the share.
 */
export function skipThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.ceil(windowTokens * 0.7);
}

/** The tier-1 fire point: the reading this ladder fires at, and whether a line capped it. */
export interface T1FireTarget {
  /**
   * The first reading that fires: baseline plus the bar, moved one token over the
   * tier line when the two coincide, bounded by the 70% stop line.
   */
  readonly at: number;
  /** True when the stop line, not the baseline plus bar, is the point. */
  readonly capped: boolean;
}

/**
 * The one place the next tier-1 fire is computed (ADR-0121, ADR-0126). The
 * coming reading fires at `baseline + bar`, and the 70% stop line bounds it:
 * above that line native compaction is imminent. Every caller uses this
 * function, so the trigger's own growth test and the number the popover draws
 * cannot name different points. A missing baseline is the cold ladder, whose
 * point is the bar itself. A missing window has no stop line, so the point is
 * the growth alone. Null only when the bar is unusable.
 */
export function t1StoodDownOf(baselineOverPassLine: boolean,
  baselineFromCompaction: boolean): boolean {
  // ISSUE-1382: the one decision. A stand-down is a verdict on a pass's own
  // result — its baseline sat at or over the post-pass line then in force. A
  // baseline a compaction, a fold or a summary left is a fresh cycle: its
  // reading is a rebuilt depth, not a pass that overspent, so no line judges it.
  return baselineOverPassLine && !baselineFromCompaction;
}

// ISSUE-1431 / owner ruling 2026-12-11: the pass fires only when usage is OVER the
// line. A growth point exactly on the tier line is not a fire point; it moves one
// token over. Growth already under or over the line is unchanged: tier 1 fires
// under the line too, and this is not a floor for every fire. The stop cap below
// still wins and stays `stop - 1`.
export function t1FireTargetOf(baselineTokens: number | null, thresholdTokens: number | null,
  windowTokens: number | null, tierLineTokens: number | null = null): T1FireTarget | null {
  if (thresholdTokens === null || !Number.isFinite(thresholdTokens) || thresholdTokens <= 0) {
    return null;
  }
  const baseline = baselineTokens !== null && Number.isSafeInteger(baselineTokens)
    && baselineTokens >= 0 ? baselineTokens : null;
  const growth = (baseline ?? 0) + thresholdTokens;
  // ISSUE-1431: `baseline + bar` exactly on the tier line would fire AT the line.
  // The first reading over the line is the next one, so the point moves by one.
  const uncapped = tierLineTokens !== null && growth === tierLineTokens ? growth + 1 : growth;
  const stop = skipThresholdOf(windowTokens);
  /*
   * ISSUE-1390 face six: the cap used to put the target ON the stop line, and
   * `observeTier` stands down at or over that same line, so the capped target was
   * a dead zone — no reading could ever fire it. A target that exists must be
   * reachable, so the cap is the last reading strictly under the line: the drawn
   * number, the row's `rearmAt` and the reading the ladder fires at stay one
   * fact, and ADR-0050's "no automatic pass at or above 70%" still holds.
   */
  const bounded = stop === null ? uncapped : Math.min(uncapped, stop - 1);
  // ISSUE-1181 minor5: an odd window's half-window bar is fractional. Draw the
  // point as the first integer at or above it, never as a null line.
  const at = Math.max(1, Math.ceil(bounded));
  return { at, capped: stop !== null && at < uncapped };
}

/**
 * The single-tier post-pass stop line (the same ruling): the first reading OVER
 * 55% of the host window, which a pass must stay under for an automatic pass to
 * fire. Tiered mode does not use it: its post-pass line is the adjustable
 * `t2PostPassRatio` (default 40%). "Over" is strictly over, so the line is the
 * floor plus one — 220,001 on a 400,000 window; a pass that left 220,000 is not
 * over it. No window means no line.
 */
export function postPassStopThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.floor(windowTokens * 0.55) + 1;
}

export type Tier = 't1' | 't2' | 't3';

/**
 * ADR-0112: the two shares are independent measures. T2 is read against the
 * total after a tier-1 pass and T3 against the total after a tier-2 fold, so
 * either share may sit above the other; they coincide only because the shipped
 * defaults are both 40%. Nothing orders them.
 */
export interface TieredCompactionConfig {
  readonly enabled: boolean;
  readonly pruneThresholdTokens: number;
  readonly t2PostPassRatio: number;
  readonly tierLineRatio: number;
  readonly keepReasoningTurns: number;
  /**
   * Carry the text of a non-user `user/message` surface checkpoint (a card
   * another compactor or the host wrote as a replacement) into the T2 fold
   * instead of dropping it when the fold shadows the card. Shipped `true`;
   * absent also means `true`.
   */
  readonly carryCheckpoints?: boolean;
}

/**
 * One session's policy overrides for the next boundary (ISSUE-886). The mount
 * resolves a `policy.json` into these numbers; the latch only reads them.
 *
 * `t1Tokens` is the effective T1 bar: a ratio against the current window, an
 * absolute bar, or null to keep the configured bar. The two ratio fields
 * override the matching tiered-config shares. `enabled: false` stops automatic
 * passes; a manual pass is not the automatic trigger and is unaffected.
 */
export interface TriggerPolicyOverrides {
  readonly enabled: boolean;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number | null;
  readonly tierLineRatio: number | null;
  /**
   * ADR-0129: while a queued tier 2 stands, the automatic tier-1 trigger stops
   * firing and the context rolls to the host compaction point, where the hijack
   * runs the fold. A manual press never reads this flag. Absent means on (the
   * shipped default), so a caller that predates the field keeps the
   * roll-to-compaction behavior rather than silently re-arming tier 1.
   */
  readonly stopAutoTriggerNearCompaction?: boolean;
}

export const DEFAULT_TIERED_COMPACTION: TieredCompactionConfig = Object.freeze({
  enabled: true,
  pruneThresholdTokens: 100_000,
  t2PostPassRatio: 0.4,
  tierLineRatio: 0.4,
  keepReasoningTurns: 20,
  carryCheckpoints: true,
});

/**
 * ADR-0129: `post-t2` is the fold's own result. A written tier-2 fold sets no
 * baseline at the host compaction point — the host bills the next request on
 * the folded surface, so the fold's measured result is the next boundary's
 * reading, and that observation is the one this reason names.
 */
export type BaselineReason = 'pass' | 'post-t1' | 'post-t2' | 'cold' | null;

export interface TierDecision {
  readonly fired: boolean;
  readonly tier: Tier | null;
  readonly reason:
    | 'invalid-reading'
    | 'baseline'
    | 'below-bar'
    /**
     * ISSUE-1358: a stop that stands no queue. A reading the armed hold meets
     * at a stop answers `queued-tier-2` instead, so the row cannot hide the
     * pending fold behind a bare stand-down.
     */
    | 'stood-down'
    | 'no-growth'
    | 't1'
    | 't1-tier-line'
    /**
     * ADR-0129: the option is on and the queued tier 2 stands, so this reading
     * fires no automatic tier 1. The context rolls to the host compaction
     * point, where the hijack runs the fold. ISSUE-1358: every stop a held
     * reading meets answers this name, not `stood-down`.
     */
    | 'queued-tier-2';
  /**
   * ADR-0129 decision 3 retired ADR-0105 decision 1's at-line arm, and this
   * marker with it: only a tier's own pass result arms the hold, so no
   * stand-down arms the queue from a reading and no decision carries the key.
   * It stays in the type only so a decision written before ADR-0129 still
   * reads; every decision this build answers leaves it absent.
   */
  readonly t2Armed?: 'tier-line';
}

/**
 * Whether one host reading is a depth at all (ISSUE-909). A reading is a preset
 * token count: a NaN, an Infinity, a zero and a negative are misreadings — the
 * zero is the host row with no tokens — never depth, so the latch ignores them
 * instead of storing one as its baseline.
 */
function validReading(reading: number): boolean {
  return Number.isFinite(reading) && reading > 0;
}

/**
 * The latch's whole session-local state (ISSUE-336), in the plain shape a
 * mount persists beside the session's ledger and reads back on a remount.
 * The trigger stays pure: it exports and accepts the numbers; the mount owns
 * the file they live in.
 */
export interface PruneWindowTriggerState {
  readonly lastFireUsage: number | null;
  readonly belowSinceFire: boolean;
  readonly baselinePending: boolean;
  readonly baselineReason?: BaselineReason;
  readonly t1Count?: number;
  readonly t2Count?: number;
  readonly t1Failed45?: boolean;
  /**
   * ADR-0099: a tier-1 pass left the post-pass depth over the T2 line (40% of
   * the window by default; the field keeps its historic `t1Failed45` name), so
   * tier 2 is queued for the host-compaction hijack point. ADR-0129 decision 3:
   * that result is the ONLY arm — a bare reading over the line arms nothing.
   * This stored fact is the hold on the automatic tier-1 trigger. Part of the
   * stored snapshot, so the queue survives a restart.
   */
  readonly t2Queued?: boolean;
  /**
   * ADR-0129 decision 4: the tier-3 summary a written fold still owes. A fold
   * is written at the host compaction point whether or not the line clears, and
   * the host bills the next request on the folded surface; the first reading
   * measured after the fold decides this fact. Over the line it stands and the
   * summary runs at that boundary; at or under the line the hold is released.
   * Part of the stored snapshot so a restart cannot lose a fold's verdict.
   */
  readonly t3Pending?: boolean;
  /**
   * ADR-0104: the current baseline came from a written T2 fold or T3 summary.
   * While it stands, a below-bar reading is the rebuilt depth, not a new low,
   * so the next fire needs one effective bar of growth above the baseline
   * rather than firing at the absolute bar. The mark survives a restart and
   * clears on a fire, a host compaction or a cold reset. Absent means false
   * (a writer that predates the field).
   */
  readonly rebuildBaseline?: boolean;
  /**
   * ISSUE-1180 C1's lowered-point arm, retired by ADR-0129 decision 3 with the
   * rest of ADR-0105 decision 1's at-line arm: a reading arms nothing now. The
   * field stays in the state type so a latch file written before that record
   * still loads and validates; absent means false, and a restored value is
   * ignored.
   */
  readonly pointBaselineConsumed?: boolean;
  /**
   * ISSUE-1200's cap-fire mark, retired by ADR-0126 (2026-12-08). The host point
   * no longer caps the tier-1 fire target and no fire reads this mark, so the
   * current trigger never writes it. The field stays in the state type so a
   * latch file written before that record still loads and validates; absent
   * means false, and a restored value is ignored.
   */
  readonly pointFireConsumed?: boolean;
  /**
   * ISSUE-1286's exemption mark, retired by ADR-0129 decision 3: no baseline is
   * an arm's baseline any more, so the post-pass stop reads every baseline the
   * same way and needs no exemption. The field stays in the state type so a
   * latch file written before that record still loads and validates; absent
   * means false, and a restored value is ignored.
   */
  readonly lineArmBaseline?: boolean;
  /**
   * ISSUE-1351 / ADR-0121 decision 2: the standing baseline was set by a local
   * estimate, not by a host-billed reading. The two numbers are not on the same
   * scale, so the first host-billed reading replaces this baseline up or down
   * instead of only lowering it. Part of the stored snapshot, so a restart
   * keeps the fact. Absent means false (a latch file written before the field).
   */
  readonly baselineFromEstimate?: boolean;
  /**
   * ISSUE-1390 / ADR-0135: the tier-1 stand-down verdict the baseline in force
   * carries — a tier-1 pass left the depth at or over the post-pass line. It is
   * the same fact as `t1Failed45` (only a tier-1 pass result raises either), so
   * a baseline of any other kind, an ordinary pass's included, leaves it alone.
   * Part of the stored snapshot: a restored latch answers what the running one
   * answered. Absent means "the verdict rides `t1Failed45`" (a file written
   * before the field); a false verdict is not written.
   */
  readonly baselineOverPassLine?: boolean;
  /**
   * ISSUE-1390 / ADR-0135: the baseline in force came from a compaction — a cold
   * boundary, a fold or a summary — not from a pass. Such a baseline is a fresh
   * cycle and is never judged, so no stand-down applies to it. Part of the
   * stored snapshot, so a restart keeps the exemption the running latch had;
   * absent means false.
   */
  readonly baselineFromCompaction?: boolean;
}

/**
 * ADR-0130: the fallback numbers a latch reads while no window resolves. They are
 * configuration (`windowlessT1BarTokens`, `windowlessEscalationTokens`; the
 * shipped defaults are 100,000 and 160,000) and they stand in only while no
 * window resolves: a known window keeps the ratios it always had. A mount that
 * passes neither gets a latch that is off without a window, exactly as today.
 */
export interface WindowlessFallback {
  readonly barTokens?: number | null;
  readonly escalationTokens?: number | null;
}

/**
 * ISSUE-1339: both tier-line shapes derive from the same exact product. A share
 * is stored as a decimal (0.67232 is a stored value, not a whole percent), so
 * rounding it to hundredths moves the line: 0.67232 x 200,000 is 134,464, while
 * 67% of the window is 134,000. The share's shortest round-tripping decimal is
 * parsed into an integer fraction, the product is taken in integers, and the
 * only rounding is the crossing's own: 'at-or-above' rounds the product up,
 * 'over' takes its floor plus one. The two differ by one token only where the
 * share lands exactly on a token.
 */
export function tierLineFromShare(
  windowTokens: number,
  ratio: number,
  crossing: 'at-or-above' | 'over',
): number {
  const share = decimalFractionOf(ratio);
  const scaled = BigInt(windowTokens) * share.numerator;
  if (crossing === 'over') return Number(scaled / share.denominator) + 1;
  return Number((scaled + share.denominator - 1n) / share.denominator);
}

/** The stored decimal as an exact integer fraction (ISSUE-1339). */
function decimalFractionOf(value: number): { numerator: bigint; denominator: bigint } {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u.exec(text);
  if (match === null) return { numerator: BigInt(Math.round(value * 100)), denominator: 100n };
  const whole = match[1] ?? '0';
  const digits = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  let numerator = BigInt(whole + digits);
  let denominator = 10n ** BigInt(digits.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return { numerator, denominator };
}

/**
 * ADR-0112: the effective tier line is exactly the configured ratio's line.
 * The host compaction point and the 70% stop line stay advisory warnings, and
 * the host route and the latch share this derivation.
 */
export function effectiveTierLineOf(
  windowTokens: number,
  ratio: number,
): number {
  return tierLineFromShare(windowTokens, ratio, 'at-or-above');
}

/**
 * One session's crossing latch. With neither an explicit bar nor a window the
 * feature is off (the mount stays record-only — ADR-0008's rollout order), and
 * every observation answers false. An explicit `thresholdTokens` arms the
 * latch on its own; `windowTokens` is then only the deprecated fallback.
 */
export class PruneWindowTrigger {
  /**
   * The host window the two stop lines and the deprecated half-window bar read.
   * Mutable because a mount may resolve it from the routed model after the
   * session opened (ADR-0071): the constructor value is the configured window,
   * and a null one can become a resolved number at a later boundary.
   */
  private windowTokens: number | null;
  /**
   * ADR-0106: the host's own compaction point in tokens, when the mount's host
   * config resolves one (OpenCode's `compaction.buffer`, the DSH host point).
   * ADR-0112: it no longer caps the tier line; it still bounds the tier-1 growth
   * target so that target cannot sit above the point where the host would
   * compact on its own. It is derived, never persisted; a window or model change
   * must set it again.
   */
  private hostPoint: number | null = null;
  private readonly thresholdTokens: number | null;
  private readonly tiered: TieredCompactionConfig | null;
  /**
   * The session policy in force (ISSUE-886). An override is null when the
   * session's `policy.json` names no value for it, so the configured value
   * stays in charge. `policyEnabled` is false only when the policy says so.
   */
  private policyEnabled = true;
  private policyT1Tokens: number | null = null;
  private policyT2PostPassRatio: number | null = null;
  private policyTierLineRatio: number | null = null;
  /**
   * The baseline: the usage at the last fire, or the first observation after
   * the last pass (its post-removal reading). Null when none is known.
   */
  private lastFireUsage: number | null = null;
  /** True once usage was observed below the line since that baseline. */
  private belowSinceFire = false;
  /**
   * True after a pass: the next observation is the pass's post-removal reading
   * and becomes the baseline without firing (ADR-0050 Amendment 2026-11-18).
   */
  private baselinePending = false;
  private baselineReason: BaselineReason = null;
  /**
   * ISSUE-1351 / ADR-0121 decision 2: the baseline above came from a local
   * estimate. The mount measures the host's billed prompt and this module's own
   * tally on two scales, so a baseline one of them set cannot be judged by a
   * reading on the other; the first host-billed reading takes its place.
   */
  private baselineFromEstimate = false;
  private t1Count = 0;
  /**
   * ISSUE-888: the T1 fires counted in `t1Count` whose pass has not reported
   * through `noteT1Completed`, `notePassCompleted` or `notePassSkipped` yet.
   * A skip gives one back. Not persisted: a restart ends the pending pass, so
   * the rehydrated latch starts with none.
   */
  private t1FiresPending = 0;
  private t2Count = 0;
  private t1Failed45 = false;
  /** ADR-0099: tier 2 waits here for the host-compaction hijack point. */
  private t2Queued = false;
  /**
   * ADR-0129: the policy option "stop auto trigger if nearing compaction",
   * on by default. While it is on and a queued tier 2 stands, no automatic
   * tier-1 fire happens at the next tier-1 point: the context rolls to the
   * host compaction point and the hijack runs the fold there. A manual press
   * (`/cremate`, the popover's `T1 cremate now`) does not come through the
   * latch and is not affected.
   */
  private policyStopAutoNearCompaction = true;
  /**
   * ADR-0104: the baseline came from a written T2 fold or T3 summary, so a
   * below-bar reading is the rebuilt depth, not an excursion. The mark keeps
   * `belowSinceFire` clear while it stands and clears on a fire, a host
   * compaction or a cold reset.
   */
  private rebuildBaseline = false;
  /**
   * ISSUE-1382: the baseline in force came from a compaction (a cold boundary
   * after the harness's own compaction, or a fold at the host point), not from a
   * pass. The tiered post-pass stop is a verdict on a pass's own result, so it
   * does not apply to such a baseline: the reading reset, and tier 1 re-arms one
   * bar above it. ISSUE-1390: persisted with the snapshot, because a restart
   * that dropped it judged a resumed baseline the running latch had exempted.
   */
  private baselineFromCompaction = false;
  /**
   * ISSUE-1382: whether the baseline in force was measured at or over the
   * post-pass line in force when it was written. The verdict rides the baseline,
   * so no later share or line change re-imposes or erases it. A cold boundary,
   * a fold result and a new surface clear it: none of them is a tier-1 pass's
   * own result. ISSUE-1390: persisted with the snapshot; ISSUE-1424: a restart
   * carries it rather than judging it again.
   */
  private baselineOverPassLine = false;

  /**
   * ISSUE-1382: the dock reads this; the trigger reads the same function at its
   * post-pass stop, so the two cannot disagree.
   */
  get t1StoodDown(): boolean {
    return t1StoodDownOf(this.baselineOverPassLine, this.baselineFromCompaction);
  }
  /**
   * ADR-0135: the stand-down as the trigger applies it, in one place. The hold
   * needs a baseline to hold (a cold latch has none) and an excursion has not
   * lifted it. The dock reads this same getter, so a display path cannot add a
   * term the trigger does not read (ISSUE-1394: the compaction option was such
   * a term, and the popover drew a fire the trigger refused).
   */
  get t1Held(): boolean {
    return this.lastFireUsage !== null && !this.belowSinceFire && this.t1StoodDown;
  }
  /**
   * ADR-0129 decision 4: the fold was written at the host compaction point and
   * the reading measured after it is still over the line, so the tier-3 summary
   * waits for the mount to run it at that boundary. Cleared by the summary, a
   * release, a native compaction, a cold boundary and the ladder's reset.
   */
  private t3Pending = false;
  /** ADR-0130: the tier-1 bar a pass reads while the window is unknown. */
  private readonly windowlessBarTokens: number | null;
  /** ADR-0130: the post-pass reading that arms the fold while it is unknown. */
  private readonly windowlessEscalationTokens: number | null;

  constructor(
    windowTokens: number | null,
    thresholdTokens?: number | null,
    tiered?: TieredCompactionConfig | null,
    windowless?: WindowlessFallback,
  ) {
    this.windowTokens = resolveContextWindowTokens(windowTokens);
    this.thresholdTokens = resolvePruneThresholdTokens(thresholdTokens);
    this.tiered = tiered ?? null;
    // Absent means "no fallback": the latch stays off without a window, so an
    // adapter that has not opted in yet (opencode's automatic lane, ADR-0130)
    // reads exactly what it read before.
    this.windowlessBarTokens = windowless?.barTokens ?? null;
    this.windowlessEscalationTokens = windowless?.escalationTokens ?? null;
  }

  private get isTiered(): boolean {
    return this.tiered !== null && this.tiered.enabled;
  }

  /**
   * Read-only view of the tiered compaction counters for journaling.
   */
  get tierState(): {
    t1Count: number;
    t2Count: number;
    t1Failed45: boolean;
    t2Queued: boolean;
    t3Pending: boolean;
    baselineReason: BaselineReason;
    /** ADR-0104: present only while a rebuild baseline stands. */
    rebuildBaseline?: boolean;
  } {
    return {
      t1Count: this.t1Count,
      t2Count: this.t2Count,
      t1Failed45: this.t1Failed45,
      t2Queued: this.t2Queued,
      t3Pending: this.t3Pending,
      baselineReason: this.baselineReason,
      ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
    };
  }

  /**
   * ADR-0099: whether a tier-1 pass left the post-pass depth over the T2 line
   * (40% of the window by default; the field keeps its historic name) and tier
   * 2 is waiting for the host-compaction hijack point.
   */
  get tierTwoQueued(): boolean {
    return this.t2Queued;
  }

  /**
   * ADR-0129 decision 4: whether the fold's measured reading was over the line,
   * so the tier-3 summary is owed. The mount runs it once, at the boundary whose
   * reading set this fact.
   */
  get tierThreePending(): boolean {
    return this.t3Pending;
  }

  /**
   * ADR-0129: the option in force for this session — "stop auto trigger if
   * nearing compaction". On by default. The mount reports it, and the trigger
   * reads it at one place: an observation the hold meets at a fire or stand-down
   * point answers `queued-tier-2` instead.
   */
  get stopAutoTriggerNearCompaction(): boolean {
    return this.policyStopAutoNearCompaction;
  }

  /**
   * The first reading strictly over the tier-2 soft line, 40% of the window by
   * default (`floor(ratio × W) + 1`, so 40% itself is not over it). The hijack
   * reads the same number the post-tier-1 baseline did (ADR-0099); a session
   * policy ratio applies, and a latch with no window or no tiered config has no
   * line.
   */
  get t2SoftLine(): number | null {
    const ratio = this.policyT2PostPassRatio ?? this.tiered?.t2PostPassRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  /**
   * ADR-0099 decision 10: the first reading strictly over the tier-3 share,
   * `floor(share × W) + 1` — the same shape as {@link t2SoftLine}, one rung
   * down. It is read against the total after a tier-2 fold: a fold that leaves
   * the surface at or above this line escalates to tier 3 instead of being
   * written, because the total after tier 2 is over the tier-3 share. The
   * owner's words are "above N percent", so a total exactly at the share is not
   * over it; the arming line of ADR-0105 keeps its own derivation
   * (`effectiveTierLineOf`, at or above the share), because there the crossing
   * is what arms the queue. Null without a window or without a tiered config.
   */
  get t3SoftLine(): number | null {
    const ratio = this.policyTierLineRatio ?? this.tiered?.tierLineRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  /**
   * ISSUE-1438: the tier line the latch in force reads, `ceil(ratio x W)`
   * (ADR-0112). The next-fire target needs it to move a growth point that lands
   * exactly on the line (ISSUE-1431), and a caller must not derive a second
   * line: this getter answers the one the crossing judgment uses. Null without
   * a window or without a tiered config.
   */
  get tierLineTokens(): number | null {
    if (this.tiered === null) return null;
    const ratio = this.policyTierLineRatio ?? this.tiered.tierLineRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return effectiveTierLineOf(this.windowTokens, ratio);
  }

  /**
   * Replace the host window after the mount resolved the routed model's
   * capacity (ADR-0071). The latch state is unchanged: the caller decides
   * whether the new window is a cold boundary and re-arms separately. A null
   * value disables the window-derived path; an explicit bar still wins.
   * @param windowTokens - the exact route's positive window, or null when unknown.
   */
  setWindowTokens(windowTokens: number | null): void {
    this.windowTokens = resolveContextWindowTokens(windowTokens);
  }

  /**
   * ADR-0106 decision 2: replace the host compaction point. ADR-0126 took it out
   * of the tier line and out of the tier-1 growth target, and ADR-0129 took the
   * lowered-point arm out with the rest of the at-line arm, so the point is now
   * a stored number no rule reads: the mount runs the chain when the host's own
   * probe says this step is at or over it. The mount recomputes it whenever the
   * window changes (a model switch, a later catalog resolution) and passes null
   * when its host config resolves no point; null is "no point", not a guessed
   * fallback.
   * @param tokens - the host point in tokens, or null when none resolves.
   */
  setHostPointTokens(tokens: number | null): void {
    if (tokens !== null
      && (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 1)) {
      throw new Error('cremator: hostPointTokens must be null or a positive safe integer');
    }
    /*
     * ADR-0129 decision 3: the point is stored, and nothing arms from it. The
     * lowered-point arm (ISSUE-1180 C1) was part of ADR-0105 decision 1's
     * at-line arm, which that decision retires: a reading over the line in a
     * round with no tier-1 pass leaves the ladder exactly as it was.
     */
    this.hostPoint = tokens;
  }

  /**
   * ADR-0106 decision 2: the point last handed over, for the dock's own copy of
   * it (ISSUE-1396). The mount resolves the point, so the view must read the
   * resolved number rather than recompute one from the documented defaults.
   */
  get hostPointTokens(): number | null {
    return this.hostPoint;
  }

  /**
   * Apply one session's policy overrides for the NEXT boundary (ISSUE-886).
   * Only the rules change: the baseline, the excursion mark, the tier counters
   * and the post-pass flags stay exactly as they were, because a policy change
   * says WHEN the next automatic pass may fire, never how many already ran.
   * `null` restores the configured values.
   *
   * The caller recomputes a ratio-derived `t1Tokens` against the current window,
   * so a model switch (ADR-0071) moves the bar with the window. A malformed
   * override is refused by name; the mount treats that as "no override".
   */
  applySessionPolicy(policy: TriggerPolicyOverrides | null): void {
    if (policy !== null) {
      if (typeof policy.enabled !== 'boolean') {
        throw new Error('cremator: policy enabled must be a boolean');
      }
      if (policy.t1Tokens !== null
        && (typeof policy.t1Tokens !== 'number' || !Number.isFinite(policy.t1Tokens)
          || policy.t1Tokens < 1)) {
        throw new Error('cremator: policy t1Tokens must be null or a positive number');
      }
      for (const [name, ratio] of [
        ['t2PostPassRatio', policy.t2PostPassRatio],
        ['tierLineRatio', policy.tierLineRatio],
      ] as const) {
        // ADR-0111: every percent seam floors at 10% so a stale or hand-written
        // share can never fire a pass on almost every request.
        if (ratio !== null && (typeof ratio !== 'number' || !Number.isFinite(ratio)
          || ratio < 0.1 || ratio >= 1)) {
          throw new Error(
            `cremator: policy ${name} must be null or a number in [0.1, 1)`);
        }
      }
    }
    // ADR-0112: a T2 share above the T3 share is a valid setting, not an
    // inversion to repair. The latch keeps every applied share exactly as given.
    this.policyEnabled = policy === null ? true : policy.enabled;
    this.policyT1Tokens = policy === null ? null : policy.t1Tokens;
    this.policyT2PostPassRatio = policy === null ? null : policy.t2PostPassRatio;
    this.policyTierLineRatio = policy === null ? null : policy.tierLineRatio;
    // ADR-0129: the option defaults to on, so a null override (no policy file)
    // and an override that does not name it both read as on.
    this.policyStopAutoNearCompaction = policy === null
      ? true
      : policy.stopAutoTriggerNearCompaction ?? true;
  }

  /**
   * The routed model changed, so the latch's baseline describes another model
   * (ADR-0072). Re-arm as a completed pass does: the next observation becomes
   * the baseline and does not fire. Unlike {@link notePassCompleted} this runs
   * even while the window is unknown, so a later resolution starts from the
   * switch rather than from a stale baseline.
   *
   * ISSUE-1175 / ADR-0104 decisions 2-3: the first reading is the new surface's
   * baseline even when it lands below the bar. It is not an excursion; the cold
   * baseline is the rebuilt depth, so the next fire is baseline + effective bar.
   */
  noteColdBoundary(): void {
    this.lastFireUsage = null;
    this.baselineFromEstimate = false;
    this.belowSinceFire = false;
    this.baselinePending = true;
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    // ADR-0129 decision 6: a cold boundary is one of the results that release
    // the hold, so the tier-3 summary a fold owed is released with it.
    this.t3Pending = false;
    this.t1FiresPending = 0;
    this.baselineReason = 'cold';
    this.rebuildBaseline = false;
    /*
     * ISSUE-1390: a new surface re-arms the stand-down with everything else. The
     * verdict judged a reading taken on a surface that no longer exists, so no
     * baseline of this one carries it (ADR-0135: a compaction's baseline is a
     * fresh cycle, never judged). The mount calls this for a model switch and for
     * a resolved-window change alike.
     */
    this.baselineOverPassLine = false;
    this.baselineFromCompaction = true;
  }

  /** True when a configured bar (explicit or window-derived) arms the latch. */
  get enabled(): boolean {
    return this.threshold !== null;
  }

  /**
   * True when an automatic pass may fire at this boundary: the latch is armed
   * and the session policy has not turned automatic passes off (ISSUE-886).
   * A manual pass reads neither flag.
   */
  get autoEnabled(): boolean {
    if (!this.policyEnabled) return false;
    // ADR-0130: an unknown window arms the latch through the fallback bar, so
    // the automatic observation runs and the growth fire is measured against
    // that number. A configured bar with no window stays inert by name
    // (ADR-0078, ISSUE-1120): the stop lines it would have to respect are still
    // window-derived, and the fallback is not a stand-in for them.
    if (this.windowTokens === null && this.threshold !== null) return false;
    return this.effectiveBar !== null;
  }

  /**
   * ADR-0112: the effective tier line is the configured line; the shared
   * derivation is {@link effectiveTierLineOf}.
   */
  private tierLineOf(windowTokens: number, ratio: number): number {
    return effectiveTierLineOf(windowTokens, ratio);
  }

  /**
   * The token count a crossing is measured against. A session policy bar wins
   * (ISSUE-886); then an explicit configured bar; with neither, half the window
   * is the deprecated compatibility path; with neither window nor bar, the
   * trigger is off.
   *
   * ADR-0112: the resolved bar stands alone in every mode. Tiering does not
   * clamp it to the tier line, so a mount's journal names the configured bar.
   */
  get threshold(): number | null {
    const resolved = this.policyT1Tokens !== null ? this.policyT1Tokens
      : this.thresholdTokens !== null ? this.thresholdTokens
        : this.windowTokens === null ? null : this.windowTokens / 2;
    return resolved;
  }

  /**
   * ADR-0130: the bar the latch actually measures growth against. A configured
   * bar (explicit, policy or window-derived) is {@link threshold} and wins; with
   * no window and no bar, the configured fallback stands in.
   */
  private get effectiveBar(): number | null {
    const resolved = this.threshold;
    if (resolved !== null) return resolved;
    return this.windowTokens === null ? this.windowlessBarTokens : null;
  }

  /**
   * ADR-0130: the post-pass line that arms the fold while the window is unknown,
   * in the window-derived lines' place. A known window reads the ratio's line.
   */
  private get effectiveFoldLine(): number | null {
    return this.windowTokens === null ? this.windowlessEscalationTokens : null;
  }

  /**
   * The depth at or above which the automatic ask is stopped (owner ruling
   * 2026-11-30; ADR-0050): 70% of the host window, rounded UP so the line is
   * always an integer reading; see {@link skipThresholdOf}. Native compaction
   * is imminent there, so the ask would buy a few turns and cost one; the host
   * compacts and this latch re-arms from the compacted surface. No window
   * means no line.
   */
  get skipThreshold(): number | null {
    return skipThresholdOf(this.windowTokens);
  }

  /**
   * The first reading over 55% of the host window (the same ruling): once the
   * reading a pass left is at or above this line, no automatic pass fires until
   * the latch re-arms. No window means no line.
   */
  get postPassStopThreshold(): number | null {
    return postPassStopThresholdOf(this.windowTokens);
  }

  /**
   * The post-pass line of the trigger's current mode: the adjustable
   * `t2PostPassRatio` line (default 40%) in tiered mode, the single-tier 55%
   * line otherwise. The tiered stand-down and `t1Failed45` use this line; the
   * audit row records it as `postPassStopAt`. No window means no line.
   */
  get postPassStopLine(): number | null {
    if (this.windowTokens === null) return null;
    if (!this.isTiered) return this.postPassStopThreshold;
    const ratio = this.policyT2PostPassRatio ?? this.tiered!.t2PostPassRatio;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  /**
   * The growth after the last fire that re-fires the latch: the explicit bar
   * when one is configured, else half the window. The single-tier branch uses
   * this number; the tiered branch measures growth against the same bar, which
   * tiering does not clamp to the tier line (ADR-0112 removed ADR-0097's
   * clamp; the line only marks where the ladder queues its tier-2 fold). It
   * stays a named rule because ADR-0050 states re-arm in bars, not in
   * crossings.
   */
  private get rearmDelta(): number | null {
    // ADR-0130: one number, once — the bar the fire point uses is the bar the
    // re-arm growth uses, fallback included.
    return this.effectiveBar;
  }

  /**
   * The single-tier stop test (owner ruling 2026-11-30; ADR-0050): true when no
   * automatic pass may fire at this reading. Either condition is enough. The
   * reading is at or above the stop line, 70% of the host window: native
   * compaction is imminent, so the ask would buy a few turns and cost one. Or
   * the baseline — the reading the last pass left — is over the post-pass line,
   * 55% of the window: a pass that still leaves that much is the last of its
   * cycle. Tiered mode does not call this: its post-pass line is the adjustable
   * `t2PostPassRatio` (default 40%), applied at the tiered stand-down. The
   * second condition re-arms as the first does, through a below-bar excursion:
   * once a reading went under the bar since that pass, the next crossing fires
   * without a full bar, as it always did for a baseline above the stop line.
   * No window means no stop.
   *
   * ISSUE-1390 face four: the second condition used to be recomputed from the
   * LIVE window at every reading (`lastFireUsage >= postPassStopThreshold`), so a
   * window change re-judged a baseline the pass had left under another one. A
   * window that dropped put a cold baseline over the new 55% line and silenced
   * tier 1 for the rest of the session, and the only release — an excursion under
   * the bar — moved down with the same window. It is the verdict a pass's own
   * result left, stored on the baseline it judged, the same one fact the tiered
   * path reads (ADR-0135).
   */
  private stoodDown(estimatedTokens: number, billed: boolean): boolean {
    const skipAt = this.skipThreshold;
    // ISSUE-1436: the skip line is a bet that the host compaction is still
    // ahead. When the host point is here or behind, the bet is lost: standing
    // down hands the next turn to the host's compaction, so the fire takes it
    // instead. A mount that names no point cannot show the host is still ahead
    // either, so it does not get the bet (owner ruling 2026-12-12): an unknown
    // point must not silence the ladder for the rest of the session, or the host
    // compacts the turn we were waiting for. A local estimate still never claims
    // the point — it is not the host's own number (ADR-0050 decision 3).
    if (skipAt !== null && estimatedTokens >= skipAt
      && this.hostPoint !== null
      && !this.hostPointReached(estimatedTokens, billed)) return true;
    return this.lastFireUsage !== null && !this.belowSinceFire
      && t1StoodDownOf(this.baselineOverPassLine, this.baselineFromCompaction);
  }

  /**
   * ISSUE-1436: whether the reading has reached the host's own compaction
   * point. Only a known point and a host-scale reading answer true: a local
   * estimate is not the host's own number (ADR-0050 decision 3, ISSUE-1285),
   * so it cannot say the point is behind. A null point means this boundary
   * cannot name where the host compacts, so the 70% skip line keeps its
   * original stand-down.
   */
  private hostPointReached(reading: number, billed: boolean): boolean {
    return billed && this.hostPoint !== null && reading >= this.hostPoint;
  }

  /**
   * Records `reading` as the baseline. ADR-0129 decision 3: a baseline is just
   * the depth the ladder measures growth from — no arm mark rides it, because
   * nothing arms from a reading any more.
   *
   * ISSUE-1351: `billed` records the scale the reading came in on. A local
   * estimate may stand as the baseline (a pass result read before any usage
   * row), but it is marked as such, so the first host-billed reading replaces
   * it rather than being lowered against it. A caller with no scale to report
   * (a written fold's post-splice count) passes a measured reading.
   */
  private noteBaselineAt(reading: number, billed = true): void {
    this.lastFireUsage = reading;
    this.baselineFromEstimate = !billed;
    /*
     * ISSUE-1406: the rebuild mark describes ONE baseline — a mark left by the
     * depth it named does not survive that depth's replacement. The writers
     * that DO leave a rebuilt depth (a fold's, a summary's and a cold
     * boundary's result) set it after this call.
     */
    this.rebuildBaseline = false;
  }

  /**
   * Records one observation and answers whether THIS observation fires and at
   * which tier. In single-tier mode (`!this.isTiered`), delegates to the
   * classic single-tier latch rules and emits `'t1'` on fire.
   *
   * A non-finite, zero or negative reading is refused by name and nothing is
   * recorded (ISSUE-909): the previous baseline, the excursion mark and the
   * tier counters stay exactly as they were, so a bad host row can neither
   * store itself as a baseline nor re-arm a crossing.
   *
   * ISSUE-1426: `armFromEstimate` says whether a local estimate can stand as
   * the post-pass result. A mount that lets the host rebuild the array each
   * step cannot: that array still carries the bytes the transform cut from the
   * shipped request, so its estimate prices a request that was never sent. Such
   * a mount passes false, and the post-pass hold waits for a billed row. A
   * mount that splices the surface it ships keeps the default, because its
   * estimate IS that surface (ADR-0129 decision 3).
   */
  observeTier(
    reading: number,
    options: { billed?: boolean; armFromEstimate?: boolean } = {},
  ): TierDecision {
    const billed = options.billed ?? true;
    const armable = billed || options.armFromEstimate !== false;
    if (!validReading(reading)) return { fired: false, tier: null, reason: 'invalid-reading' };
    /**
     * ADR-0129: the option, and the queued tier 2, hold the automatic tier-1
     * trigger. The hold is read at every exit that would otherwise stand the
     * reading down: with the queue armed the row names the hold, so a reader can
     * tell it from the stops that stand no queue; with no queue the stop keeps
     * its own name. No tier counter moves and the baseline stays where the pass
     * left it, so nothing has to be undone when the fold writes its own
     * post-splice baseline. A manual press does not pass through here: it runs a
     * pass because a person asked for one, not because a reading crossed a line.
     * ISSUE-1358: near the compaction point the truth is both that tier 1 stands
     * down and that the fold is pending; `queued-tier-2` is the row's name for
     * that state.
     */
    const foldHoldsFire = this.policyStopAutoNearCompaction
      && (this.t2Queued || this.t3Pending);
    // A session policy can stop automatic passes without touching the latch:
    // no observation is recorded, so re-enabling resumes from the same baseline.
    // ISSUE-1358: a stored queue still names the fold; only its absence keeps
    // the bare stand-down.
    if (!this.policyEnabled) {
      return {
        fired: false,
        tier: null,
        reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down',
      };
    }
    // ADR-0130: with no window, the configured fallback bar measures the growth
    // fire; a known window or an explicit bar is unchanged.
    const configuredBar = this.effectiveBar;
    if (configuredBar === null) return { fired: false, tier: null, reason: 'below-bar' };

    if (!this.isTiered) {
      /*
       * ISSUE-1356 / ISSUE-1351: a baseline a local estimate set is not a
       * billed point, so the first host-billed reading is a BASELINE step, not
       * an observation. It REPLACES the estimate up or down, exactly as the
       * tiered path's `replacesEstimate` does, and it never measures growth
       * against it. dsh's mount forces `baselinePending` for the same reading;
       * this is that force, so the baseline step below owns the state (the
       * estimate mark clears and the marks a pass left are judged afresh).
       * Falling through to the growth test fired at or over the skip line,
       * because the capped target sits under the reading itself (core probe:
       * 300,000 in a 400,000 window with the host point behind fired tier 1).
       */
      if (!this.baselinePending && billed && this.baselineFromEstimate) {
        this.baselinePending = true;
        this.baselineReason = null;
      }
      if (this.baselinePending) {
        this.baselinePending = false;
        this.noteBaselineAt(reading, billed);
        /*
         * ISSUE-1175 / ADR-0104 decisions 2-3: a reading the cold boundary
         * consumed as its baseline is not an excursion in single-tier mode
         * either. The cold baseline is the rebuilt depth, so a later below-bar
         * read is no new low and the next fire is baseline + the bar.
         */
        const coldBaseline = this.baselineReason === 'cold';
        this.belowSinceFire = this.rebuildBaseline || coldBaseline
          ? false
          : reading < configuredBar;
        /*
         * ISSUE-1390 face four: the single-tier post-pass stop is decided HERE,
         * once, at the pass's own result, and kept on the baseline it judges —
         * the same fact and the same rule the tiered path stores. A pass result
         * over 55% of the window then in force is the last of its cycle; a cold
         * boundary's baseline is never judged, whatever the window does later.
         */
        const postPass = this.baselineReason === 'pass' || this.baselineReason === 'post-t1';
        const verdictAt = this.postPassStopThreshold;
        this.baselineOverPassLine = postPass && verdictAt !== null && reading >= verdictAt;
        this.baselineFromCompaction = coldBaseline;
        this.baselineReason = null;
        if (coldBaseline) this.rebuildBaseline = true;
        return { fired: false, tier: null, reason: 'baseline' };
      }
      // ADR-0121: the baseline is the lowest host-billed point the context
      // reached since the last fire. This branch is not a baseline write, so the
      // rule is applied for the ordinary observations only, one line below.
      this.lowerBaselineTo(reading, billed);
      if (reading < configuredBar) {
        if (this.rebuildBaseline) this.belowSinceFire = false;
        else this.belowSinceFire = true;
        return { fired: false, tier: null, reason: 'below-bar' };
      }
      if (this.stoodDown(reading, billed)) return { fired: false, tier: null, reason: 'stood-down' };
      const delta = this.rearmDelta;
      /*
       * ISSUE-1390 face six: the growth test reads the same capped point the
       * dock draws (`t1FireTargetOf`), not the bare baseline plus bar. With the
       * target capped at the stop line and this test demanding the uncapped
       * growth, the two disagreed and no reading could satisfy both, so the
       * drawn number was unreachable. ADR-0121/ADR-0126: one target, one
       * decision.
       */
      const fire = t1FireTargetOf(this.lastFireUsage, delta, this.windowTokens);
      // ADR-0121: growth is the only fire route; the excursion mark no longer
      // skips this test, it lowered the baseline above instead.
      if (this.lastFireUsage !== null && (fire === null || reading < fire.at)) {
        return { fired: false, tier: null, reason: 'no-growth' };
      }
      this.belowSinceFire = false;
      this.noteBaselineAt(reading, billed);
      this.rebuildBaseline = false;
      // ISSUE-1390 face four: a fire sets a new baseline, so no earlier pass
      // result's verdict rides it; the crossing over 55% is the fact that does,
      // decided here once instead of re-derived from a window that may move.
      const stopAt = this.postPassStopThreshold;
      this.baselineOverPassLine = stopAt !== null && reading >= stopAt;
      this.baselineFromCompaction = false;
      return { fired: true, tier: 't1', reason: 't1' };
    }

    const tiered = this.tiered!;
    const t2PostPassRatio = this.policyT2PostPassRatio ?? tiered.t2PostPassRatio;
    const tierLineRatio = this.policyTierLineRatio ?? tiered.tierLineRatio;
    // ADR-0130: with no window, the post-pass reading arms the fold at the
    // configured fallback line instead of a share of a window nobody knows.
    const softLine = this.windowTokens === null
      ? this.effectiveFoldLine
      : tierLineFromShare(this.windowTokens, t2PostPassRatio, 'over');
    const tierLine = this.windowTokens === null
      ? null
      : this.tierLineOf(this.windowTokens, tierLineRatio);
    const stopLine = this.skipThreshold;
    /**
     * ADR-0112: the configured-or-policy bar stands alone. Tiering does not
     * clamp it to the tier line; the line is only the point where the ladder
     * queues its tier-2 fold.
     */
    const bar = configuredBar;

    /**
     * Owner ruling 2026-12-12: the skip line stands a reading down only while a
     * known host point is still ahead of it. A mount that names no point cannot
     * show the host is still ahead, so the boundary takes the turn instead of
     * waiting for a growth point the host will never let it reach: tier 1 fires
     * at the line and the fold is armed from the pass's own result. The live
     * shape (opencode, 2026-12-12 01:56:51) read 161,817 against a 140,000 line,
     * was taken as a pass baseline, and the host compacted 6 ms later.
     *
     * A pass result already in hand is judged by the branch below, not fired
     * again; a cold boundary keeps its own answer (there is no growth cycle yet);
     * a baseline drawn from a local estimate is replaced by the first billed row
     * before it can fire (ADR-0050 decision 3, ISSUE-1351); and the ladder's hold
     * and an armed fold keep their exits (ADR-0129).
     * `pointAhead` is false for a local estimate too: an unbilled reading cannot
     * claim the point, so it fires nothing here (ADR-0050 decision 3).
     */
    const pointAhead = this.hostPoint !== null && !this.hostPointReached(reading, billed);
    const passResultPending = this.baselinePending
      && (this.baselineReason === 'post-t1' || this.baselineReason === 'post-t2'
        || this.baselineReason === 'cold');
    if (stopLine !== null && reading >= stopLine && !pointAhead
      && this.lastFireUsage !== null && !passResultPending
      && !this.baselineFromEstimate
      && !this.t1Held && !foldHoldsFire) {
      this.baselinePending = false;
      this.baselineReason = null;
      this.belowSinceFire = false;
      this.noteBaselineAt(reading, billed);
      this.rebuildBaseline = false;
      this.t1Count += 1;
      this.t1FiresPending += 1;
      // The depth this pass starts from is over the line, so the pass cannot
      // leave a baseline under it: the verdict holds until the pass's own result
      // replaces it (ADR-0135). That is also what stops a same-depth re-read
      // from firing again before the pass reports.
      this.baselineOverPassLine = true;
      this.baselineFromCompaction = false;
      return { fired: true, tier: 't1', reason: 't1' };
    }

    // Step 1: pending post-pass baseline
    if (this.baselinePending) {
      this.baselinePending = false;
      /*
       * ADR-0129 decision 3: only a tier's own pass result arms the hold and the
       * next tier. A baseline taken at any other boundary — a cold boundary, a
       * drop, a pass of another kind, a fold's own result — arms nothing from the
       * reading, so nothing here writes a queue on a bare at-line reading. What a
       * measured result CAN do is release a hold the line has cleared (decision
       * 6), which the two release branches below do.
       */
      const coldBaseline = this.baselineReason === 'cold';
      const postPass = this.baselineReason === 'post-t1';
      const postFold = this.baselineReason === 'post-t2';
      /*
       * ISSUE-1334: a drop (an at-rest removal, a manual forget) removes
       * content, so its reading is no new high. ADR-0121 decision 2: the
       * baseline is the lowest billed point since the last fire. A drop step is
       * therefore judged by the ordinary rule (`lowerBaselineTo`): a
       * host-billed reading lowers the baseline, a local estimate leaves it.
       * Only a pass, a fold or a cold boundary resets the baseline to its
       * own reading. With no baseline yet, the reading is the first one.
       *
       * ISSUE-1351 / ADR-0121 decision 2: this is also the step both mounts
       * consume to re-base a baseline a local estimate set (a pass result read
       * before any usage row). That baseline is not a billed point and the two
       * scales are not comparable, so the first host-billed reading REPLACES it
       * up or down. A billed baseline keeps the drop rule above; an estimate
       * reading still never becomes the baseline, whatever stands.
       */
      const replacesEstimate = billed && this.baselineFromEstimate;
      if (this.baselineReason !== null || this.lastFireUsage === null || replacesEstimate) {
        this.noteBaselineAt(reading, billed);
      } else {
        this.lowerBaselineTo(reading, billed);
      }
      /*
      * ISSUE-1175 / ADR-0104 decisions 2-3: a reading the cold boundary
       * consumed as its baseline is not an excursion, even below the bar. The
       * cold baseline becomes the rebuilt depth, so a later below-bar read is
       * no new low and the next fire is baseline + effective bar. ADR-0129: a
       * fold's measured result is the rebuilt depth too — the fold removed
       * content, so a lower reading is where the LADDER stands, not a dip.
       */
      if (coldBaseline || postFold) this.rebuildBaseline = true;
      this.belowSinceFire = this.rebuildBaseline || coldBaseline ? false : reading < bar;
      /*
       * ISSUE-1382: the post-pass stop below is a verdict on a PASS result, so
       * it must follow the result that set the baseline in force, never the line
       * as it stands now. A compaction (the harness's own, or the fold at the
       * host point) resets the reading: the cycle restarts, and the baseline it
       * leaves is judged by growth alone. A pass clears the exemption, because
       * its own result is the verdict.
       */
      if (coldBaseline || postFold) this.baselineFromCompaction = true;
      if (postPass) this.baselineFromCompaction = false;
      /*
       * ISSUE-1426: an unbilled reading is not a pass result. OpenCode rebuilds
       * the array every step, so the row that follows a pass still carries the
       * bytes the transform cut from the shipped request: its wire row is stale
       * and the mount hands the latch a local estimate of that larger array
       * (session of 2026-12-11: the arm row read 105,313 while the host billed
       * the shipped request at 74,643, under the 80,001 line). A result that
       * does not describe the shipped request arms nothing and stands nothing
       * down: the queue comes from a measured result, and the re-base below
       * already replaces such a baseline when the host bills (ISSUE-1351).
       */
      if (postPass && softLine !== null && armable) {
        // ADR-0099: the latest tier-1 pass decides the queue. A post-pass
        // reading over 40% queues tier 2 for the host-compaction hijack point;
        // a pass that brought the depth back to 40% or below clears the queue
        // the previous pass armed, because the premise ("the previous tier-1
        // trigger failed to bring the depth down to 40%") no longer holds.
        // ADR-0129 decision 3: this is the ONE arm — a pass result over the line.
        this.t1Failed45 = reading >= softLine;
        this.t2Queued = this.t1Failed45;
        // ADR-0129 decision 6: a pass result at or under the line releases any
        // hold a fold left standing; the hold is this pass's own result now.
        if (!this.t1Failed45) this.t3Pending = false;
      } else if (postFold && softLine !== null) {
        /*
         * ADR-0129 decisions 4-6: the fold was written at the host compaction
         * point and the host billed this reading on the folded surface, so THIS
         * is the fold's measured result. It is the only reading that may buy the
         * paid tier-3 summary, and the only one that may release the hold: at or
         * under the line the hold is released and tier 1 fires one bar above this
         * baseline, over it the summary waits for the mount at this boundary.
         */
        this.t3Pending = reading >= softLine;
        this.t2Queued = this.t3Pending;
        this.t1Failed45 = false;
      } else if (softLine !== null && reading < softLine) {
        // ADR-0129 decision 6: whatever clears the line releases the hold — a
        // summary's result, a resumed baseline under the line, a drop.
        this.t2Queued = false;
        this.t1Failed45 = false;
        this.t3Pending = false;
      }
      /*
       * ISSUE-1390 / ADR-0135: the tier-1 stand-down is the verdict on a tier-1
       * pass's own result, so it is the SAME fact as the arm above and is set
       * where that arm is set, nowhere else. A baseline an ordinary pass left
       * (`notePassCompleted`, the at-rest prune of most turns) is a reading, not a
       * verdict on tier 1's result: stamping it here once silenced the ladder for
       * the life of the session. The verdict is still decided once, at the
       * baseline it judged; a later bar, share or window change moves the growth
       * point, never this fact.
       */
      this.baselineOverPassLine = this.t1Failed45;
      this.baselineReason = null;
      return { fired: false, tier: null, reason: 'baseline' };
    }

    // ADR-0121: the baseline is the lowest host-billed point the context reached
    // since the last fire, so a reading under it brings it down and the next fire
    // is one bar above that low. Applies before the at-line branch, so an arm's
    // growth point also follows the low.
    this.lowerBaselineTo(reading, billed);

    // Step 2: the effective line (ADR-0106 decision 2) — checked before no-growth
    const atLine = tierLine !== null && reading >= tierLine;
    // ADR-0126: the cap fire is gone. The host point is a trigger, never a term
    // in the tier-1 fire target, so a baseline one bar under the point waits for
    // its own growth like any other (ADR-0121) and the pre-step runs the ladder
    // at the point itself (ADR-0108). ADR-0113's one-shot latch has nothing left
    // to hold.
    if (atLine) {
      // ADR-0099: the line no longer fires tier 2 or tier 3. ADR-0112: the bar is
      // not clamped to the line, so tier 1 fires here only when the configured
      // bar and the line coincide by value; every other bar waits for its own
      // growth, because the line no longer moves the tier-1 fire point.
      // ADR-0112's equality case, read through ISSUE-1431: the configured bar and
      // the line coincide by value, so the fire is the capped growth point — the
      // last reading strictly under the 70% stop line, never the stop line and
      // never a reading exactly on the tier line. ADR-0126: the host point's mark
      // no longer holds this fire back, so the one-shot property moves to the rule
      // itself — one bar of growth (ADR-0121) — and a reading that repeats at the
      // line fires once, not on every step.
      const lineTarget = t1FireTargetOf(this.lastFireUsage, bar, this.windowTokens, tierLine);
      if (!foldHoldsFire
        && bar === tierLine
        && this.lastFireUsage !== null && lineTarget !== null
        && reading >= lineTarget.at
        && (stopLine === null || reading < stopLine)) {
        this.t1Count += 1;
        this.t1FiresPending += 1;
        this.belowSinceFire = false;
        this.noteBaselineAt(reading, billed);
        this.rebuildBaseline = false;
        return { fired: true, tier: 't1', reason: 't1-tier-line' };
      }
      /**
       * ADR-0129 decision 3: a bare reading over the line arms nothing. It is
       * the context growing, and tier 1 keeps the trigger ADR-0121 and ADR-0126
       * decision 2 give it — its own bar of growth — so this branch only declines
       * to fire UNDER that growth point. It writes no baseline, moves no counter
       * and carries no `t2Armed` marker. A reading above the growth point falls
       * through to the ordinary fire below; with no baseline at all the ladder
       * has no growth point yet and the crossing is that fire.
       *
       * ADR-0129 also retires ADR-0105 decision 1's at-line arm, ISSUE-1180 C1's
       * lowered-point arm and ISSUE-1286's `lineArmBaseline`: a hold comes from a
       * pass result and from nothing else.
       */
      const latchGrowth = this.lastFireUsage !== null && lineTarget !== null
        && reading >= lineTarget.at
        // ISSUE-1436: the stop line stands this growth down only while the host
        // point is still ahead; at or over the point the growth is the turn we
        // must take.
        && (stopLine === null || reading < stopLine || this.hostPointReached(reading, billed));
      if (!latchGrowth && this.lastFireUsage !== null) {
        // ISSUE-1358: the row names the armed hold, not the stop it met.
        return {
          fired: false,
          tier: null,
          reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down',
        };
      }
    }

    // Step 3: below bar / no-growth
    if (reading < bar) {
      if (this.rebuildBaseline) this.belowSinceFire = false;
      else this.belowSinceFire = true;
      return { fired: false, tier: null, reason: 'below-bar' };
    }
    // The owner's second stop condition (ADR-0050 decision 7; ISSUE-839) in
    // tiered mode is the adjustable post-pass line, not the single-tier 55%
    // helper: a pass that left the depth over `t2PostPassRatio` (default 40%) is
    // the last of its cycle. The 70% stop line still bounds the step when a
    // policy raises the tier line above it; the below-bar excursion above
    // re-arms both. `t2PostPassRatio` reaches the latch through the policy
    // override (`policyT2PostPassRatio`) or the tiered defaults, and `softLine`
    // is that ratio's first reading over the line.
    // ISSUE-1436: over the line with the host point behind is not a stand-down.
    // The fire below takes the turn; only an unknown or still-ahead point keeps
    // the skip line's answer.
    // ISSUE-1436: a cold boundary has no growth cycle to fire — its first
    // reading is the depth, not a crossing — so the point cannot start a pass
    // before a baseline exists. Every later boundary measures growth from one.
    if (stopLine !== null && reading >= stopLine
      && (this.lastFireUsage === null || !this.hostPointReached(reading, billed))) {
      // ISSUE-1358: the skip line's row names the armed hold.
      return { fired: false, tier: null, reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down' };
    }
    /*
     * The post-pass stop reads the ARM the pass result stamped, not the live
     * line against the live baseline. A pass whose post-pass reading was over
     * the line set `t1Failed45` at that moment, and that fact is the hold; a
     * cold boundary, a fold's result and a reading at or under the line all
     * clear it, so the ladder re-arms where a compaction reset the surface. The
     * old test recomputed `lastFireUsage >= softLine` at every boundary, so
     * lowering `t2PostPassRatio` under an already-measured baseline put the
     * ladder down for the rest of the session: no reading ever went below the
     * bar again, no excursion could clear it, and the popover kept drawing a
     * fire that could not happen (live session of 2026-12-10: baseline 112,507
     * against a 100,001 line, target 172,507, stood down from 17:18:43 on).
     */
    if (this.t1Held) {
      // ISSUE-1358: the post-pass stop is the hold's own cause, so the row
      // names the hold rather than the bare stand-down while the queue is armed.
      return { fired: false, tier: null, reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down' };
    }
    // ISSUE-1436: at or over the skip line the capped target sits below the last
    // fire, so it cannot measure growth. The uncapped bar does: after a fire at
    // the point, the next fire waits one bar of NEW growth above that reading, or
    // a below-bar excursion. Without this guard a fire over the line would fire
    // again on every step at the same depth.
    if (stopLine !== null && reading >= stopLine && this.lastFireUsage !== null
      && this.lastFireUsage >= stopLine && reading < this.lastFireUsage + bar) {
      return { fired: false, tier: null, reason: 'no-growth' };
    }
    /*
     * ADR-0126: the growth target is `baseline + bar` bounded by the 70% stop
     * line, and nothing else. The host point was a third term (ADR-0106 decision
     * 3) and the cap-fire latch kept it from clamping twice (ADR-0113); both are
     * gone, so a reading under the target does not fire whatever the point says,
     * and the pre-step runs the ladder at the point itself (ADR-0108).
     *
     * ISSUE-1431: a growth point exactly on the tier line moves one token over
     * (owner ruling: fire only when usage is OVER the line). The guard is not
     * limited to a known baseline, so the cold ladder's bar-on-line point waits
     * for line + 1 too.
     */
    // ADR-0121: growth is the only fire route; the excursion mark no longer
    // skips this test, it lowered the baseline above instead.
    const fire = t1FireTargetOf(this.lastFireUsage, bar, this.windowTokens, tierLine);
    if (fire !== null && reading < fire.at) {
      return { fired: false, tier: null, reason: 'no-growth' };
    }

    // Step 4: ordinary crossing reached. ADR-0099: only tier 1 fires here; a
    // queued tier 2 waits for the hijack point even though its 40% line is over.
    // ADR-0129: with the option on, an armed fold holds this fire too.
    if (foldHoldsFire) return { fired: false, tier: null, reason: 'queued-tier-2' };
    this.belowSinceFire = false;
    this.noteBaselineAt(reading, billed);
    this.rebuildBaseline = false;
    this.t1Count += 1;
    this.t1FiresPending += 1;
    // ADR-0112: the fire arms nothing; the post-T1 baseline observation arms
    // the tier-2 fold when the post-pass total is over the T2 soft line.
    return { fired: true, tier: 't1', reason: 't1' };
  }

  /**
   * Records one observation and answers whether THIS observation fires.
   */
  observe(estimatedTokens: number, options: { billed?: boolean } = {}): boolean {
    return this.observeTier(estimatedTokens, options).fired;
  }

  /**
   * ADR-0121: the baseline is the lowest host-billed reading the context reached
   * since the last fire. A later reading under it brings it down, so the next
   * fire is always one bar above that low, in tiered and single-tier mode alike.
   * A local estimate is not a host reading and never becomes the baseline (the
   * baseline is "the first host reading after the apply, never a local estimate"
   * — ADR-0050 decision 3; ADR-0104:33-35; ISSUE-1285), so `billed` false leaves
   * the baseline alone.
   */
  private lowerBaselineTo(reading: number, billed: boolean): void {
    if (!billed || this.lastFireUsage === null) return;
    if (reading < this.lastFireUsage) {
      this.lastFireUsage = reading;
      // ISSUE-1351: a billed reading is a measured point, so an estimate mark
      // does not survive it.
      this.baselineFromEstimate = false;
      // ISSUE-1406: the low is a measured reading, not a rebuilt depth, so a
      // mark that described the baseline it replaced goes with it.
      this.rebuildBaseline = false;
    }
  }

  /**
   * One pass completed — manual or auto, applied or refused, or it threw. The
   * next observation is the pass's post-removal reading and becomes the
   * baseline; the next fire needs one re-arm delta of NEW growth above it, or
   * a below-bar excursion (ADR-0050 Amendment 2026-11-18). A pass that refused
   * or threw leaves the surface unchanged, so the same rule holds: the next
   * reading describes what is actually in the context now.
   */
  notePassCompleted(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'pass';
  }

  /**
   * ADR-0104: the next observation is the baseline and nothing else changes.
   * ISSUE-1405: the live writers (a drop boundary, the first host reading) name
   * that one change here. `restore` is the mount's rehydration: its normalisers
   * read a stored file, and on a live latch the one that releases a hold whose
   * baseline sits under the soft line spends a queue the pass armed.
   *
   * A deferral is not a pass, so no baseline reason is claimed. It ends any
   * pending fire: the next reading is the baseline, not the point the fire
   * named, which is the one restore() side effect those writers wanted.
   */
  deferBaseline(): void {
    this.baselinePending = true;
    this.baselineReason = null;
    this.t1FiresPending = 0;
  }

  /**
   * A T1 pass completed: the next observation is its post-removal reading and
   * tests the T2 soft line (default 40%) for T2 escalation.
   */
  noteT1Completed(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'post-t1';
  }

  /**
   * A written T3 summary at the host-compaction hijack point, or a written T2
   * fold through `noteT2FoldCompleted`, sets its post-splice baseline here: the
   * reading becomes the baseline immediately without deferring to
   * `baselinePending` and without touching the T2-line flags. A dry fold or a
   * summary that never landed writes no baseline; the hijack's own outcome
   * decides the next one (ADR-0099; ADR-0100).
   *
   * The reading is checked like `observeTier`'s (ISSUE-909): a NaN, an
   * Infinity, a zero or a negative stores nothing and returns `false`, so a
   * splice that reported no tokens leaves the old baseline in charge. `true`
   * means the reading became the baseline; `false` also covers a latch with no
   * bar, which stores nothing either.
   *
   * ADR-0104: a stored post-splice reading also sets the persisted rebuild
   * mark. The rebuilt depth is not an excursion: the mark keeps
   * `belowSinceFire` clear while it stands, so the next fire is the ordinary
   * growth fire at this baseline plus the effective bar. A fire, a host
   * compaction or a cold reset clears it.
   */
  noteTierSpliceCompleted(postSpliceTokens: number): boolean {
    const bar = this.threshold;
    if (bar === null || !validReading(postSpliceTokens)) return false;
    this.noteBaselineAt(postSpliceTokens);
    this.belowSinceFire = false;
    this.rebuildBaseline = true;
    this.baselinePending = false;
    this.baselineReason = null;
    // ISSUE-1382: the summary removed content, so its result is a fresh cycle,
    // not a pass that overspent. No line in force later can stand it down.
    this.baselineFromCompaction = true;
    // ISSUE-1382: the summary spent the hold, so the dock reads armed.
    this.t1Failed45 = false;
    // ISSUE-1390: the verdict rides the baseline, and this one is not a
    // tier-1 pass's result either.
    this.baselineOverPassLine = false;
    return true;
  }

  /**
   * ADR-0099: take the queued tier-2 command, if one is queued. The queue is
   * spent whether the fold is written or abandoned at the hijack point; the
   * caller runs the dry fold after this returns `true`. The next observation is
   * not a baseline: the hijack's own outcome (a written fold's post-splice
   * reading, or a native compaction) sets the next one.
   *
   * ADR-0099 R-A: the T2-line miss that armed the queue is spent with it. The pair
   * never disagrees in a stored snapshot — `t1Failed45: true` with
   * `t2Queued: false` — and a restart reading the explicit field cannot derive
   * the queue back from the miss. A latch that was not queued is untouched.
   */
  consumeT2Queue(): boolean {
    if (!this.t2Queued) return false;
    this.t2Queued = false;
    this.t1Failed45 = false;
    return true;
  }

  /**
   * ADR-0099: a tier-2 fold was written at the host compaction point. The queue
   * and the T2-line miss are spent, the tier-2 counter records the pass, and the
   * fold's own result is deferred to the next observation: ADR-0129 decision 5
   * makes the measured reading the only judge, and no reading has been billed on
   * the folded surface yet. That observation takes the `post-t2` baseline, which
   * decides the owed tier-3 summary and releases the hold at or under the line.
   *
   * Nothing is stored here, so no priced projection can become a baseline: the
   * estimate of the fold's span and of its replacement is a different quantity
   * from the host's billed reading (ADR-0129 decision 5).
   */
  noteT2FoldCompleted(): void {
    this.t2Queued = false;
    this.t1Failed45 = false;
    this.t2Count += 1;
    this.baselinePending = true;
    this.baselineReason = 'post-t2';
  }

  /**
   * ADR-0099: the hijack point consumed the queued tier 2 but its dry fold
   * missed the T2 line (default 40%), so tier 3 runs at once on the untouched
   * surface. The attempt consumes the queue, the T2-line miss and the counters,
   * exactly as an attempted
   * T3 did under ADR-0095 decision 3; a T3 that lands then sets its post-splice
   * baseline through {@link noteTierSpliceCompleted}, and a T3 that fails leaves
   * the counters consumed with native compaction as the backstop.
   */
  noteT3HijackAttempted(): void {
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    // ADR-0129 decision 4: the owed summary is spent before the paid call, so a
    // restart cannot buy it twice.
    this.t3Pending = false;
    this.t1FiresPending = 0;
    this.baselineReason = null;
  }

  /**
   * A crossing reached the mount, but no pass could run — the adapter held no
   * unit an already-sent request had carried (the eligibility rule), so it had
   * nothing to table. The crossing is NOT consumed: the fire baseline is
   * cleared so the next above-bar observation fires, while a below-bar
   * excursion already seen stays seen. Without this, a first request that
   * crosses the bar before any result has been sent spends the crossing and
   * the next ask needs a full bar of new growth (ISSUE-300 item 11).
   *
   * A pass that DID run and found every unit settled, or whose ask was sent and
   * failed, must call `notePassCompleted` instead: the pass read the surface and
   * the next reading is its post-removal baseline.
   */
  notePassSkipped(): void {
    if (this.threshold === null) return;
    this.lastFireUsage = null;
    this.baselineFromEstimate = false;
    /**
     * ISSUE-888: a fire that reaches here counted its crossing in `t1Count`,
     * but no pass ran, so the count was never a pass. Give it back — only a
     * fire this latch counted is resolved; a skip with no fire behind it (a
     * deferred apply, a stored-verdict pass) leaves the tally alone.
     */
    if (this.t1FiresPending > 0) {
      this.t1FiresPending -= 1;
      if (this.t1Count > 0) this.t1Count -= 1;
    }
  }

  /**
   * A native host compaction ended (`compaction/end` on dsh,
   * `session.compaction.ended` on opencode). The host rewrote the surface on
   * its own, so the old baseline no longer describes this session: re-arm as a
   * fresh latch and let the next observation fire. This is the ISSUE-022 DoD
   * backstop — native compaction is observed, never suppressed by this module.
   */
  noteNativeCompaction(): void {
    if (this.threshold === null) return;
    this.resetLadder();
  }

  /**
   * ADR-0126: a tier-3 summary landed over the tier-3 share, so the next trigger
   * is the host's own compaction and the ladder starts again from the surface
   * that summary left. Everything resets except the baseline, which becomes the
   * post-summary reading: the counters, the tier-2 queue and the tier-2 miss, the
   * excursion mark, the arm marks, the pending pass baseline and the rebuild mark.
   * A tier-2 fold, a refused summary and a summary over no share leave the state
   * alone. `true` means the reading became the baseline; an unusable reading
   * leaves the old baseline in charge and answers `false`.
   */
  noteT3ResultOverShare(postSpliceTokens: number): boolean {
    if (this.threshold === null || !validReading(postSpliceTokens)) return false;
    this.resetLadder();
    this.noteBaselineAt(postSpliceTokens);
    this.rebuildBaseline = true;
    return true;
  }

  /**
   * ADR-0126: the one reset a native compaction and a tier-3 result over the
   * tier-3 share both take — the baseline, the arm marks, the tier-2 queue and
   * the ladder state, exactly. A new baseline is assigned after it by the caller
   * that has one (a cold boundary defers its baseline, a summary keeps the
   * depth it left).
   */
  private resetLadder(): void {
    this.baselinePending = false;
    this.lastFireUsage = null;
    this.baselineFromEstimate = false;
    this.belowSinceFire = false;
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t3Pending = false;
    this.t1FiresPending = 0;
    this.baselineReason = null;
    this.rebuildBaseline = false;
    // ISSUE-1390: no tier-1 pass result stands behind this ladder any more, and
    // the surface the old verdict was measured on is gone, so neither mark
    // survives the reset.
    this.baselineOverPassLine = false;
    this.baselineFromCompaction = false;
  }

  /**
   * The state a remount restores (ISSUE-336): the baseline, the excursion mark
   * and the pending post-pass baseline. Plain numbers, no I/O — the mount
   * writes them beside the session's ledger and reads them back on restart.
   */
  snapshot(): PruneWindowTriggerState {
    if (!this.isTiered) {
      return {
        lastFireUsage: this.lastFireUsage,
        belowSinceFire: this.belowSinceFire,
        baselinePending: this.baselinePending,
        // ISSUE-1424: written only when a pass is pending, so a record of an
        // ordinary single-tier baseline keeps the shape it always had.
        ...(this.baselineReason !== null ? { baselineReason: this.baselineReason } : {}),
        ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
        ...(this.baselineFromEstimate ? { baselineFromEstimate: true } : {}),
        // ISSUE-1424: single tier decides the same post-pass verdict the tiered
        // path does, and both marks plus the pending reason were only ever in
        // memory, so a restart judged the baseline the running latch exempted.
        ...(this.baselineOverPassLine ? { baselineOverPassLine: true } : {}),
        ...(this.baselineFromCompaction ? { baselineFromCompaction: true } : {}),
      };
    }
    return {
      lastFireUsage: this.lastFireUsage,
      belowSinceFire: this.belowSinceFire,
      baselinePending: this.baselinePending,
      baselineReason: this.baselineReason,
      t1Count: this.t1Count,
      t2Count: this.t2Count,
      t1Failed45: this.t1Failed45,
      t2Queued: this.t2Queued,
      ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
      ...(this.t3Pending ? { t3Pending: true } : {}),
      ...(this.baselineFromEstimate ? { baselineFromEstimate: true } : {}),
      // ISSUE-1390: the two marks the running latch answered with, so a restart
      // does not judge a baseline this process had exempted.
      ...(this.baselineOverPassLine ? { baselineOverPassLine: true } : {}),
      ...(this.baselineFromCompaction ? { baselineFromCompaction: true } : {}),
    };
  }

  /**
   * Rehydrate a persisted snapshot (ISSUE-336), so the first above-bar
   * observation after a restart does not immediately re-ask just-judged units.
   * A malformed state is refused by name; a store reads fail-open and never
   * hands garbage here. Only stored facts are read: a carried tier-2 queue and
   * its hold are kept, not judged against a line this process draws (ISSUE-1424).
   *
   * ISSUE-1405: this is the mount's rehydration and must not be called during a
   * step. A live latch that needs the next reading as its baseline calls
   * {@link deferBaseline}, which names that one change and leaves the stored
   * facts alone.
   */
  restore(state: PruneWindowTriggerState): void {
    const {
      lastFireUsage,
      belowSinceFire,
      baselinePending,
      baselineReason,
      t1Count,
      t2Count,
      t1Failed45,
      t2Queued,
      rebuildBaseline,
      pointBaselineConsumed,
      pointFireConsumed,
      lineArmBaseline,
      t3Pending,
      baselineFromEstimate,
      baselineOverPassLine,
      baselineFromCompaction,
    } = state;
    if (lastFireUsage !== null
      && (typeof lastFireUsage !== 'number' || !Number.isSafeInteger(lastFireUsage)
        || lastFireUsage < 0)) {
      throw new Error(
        'cremator: trigger state lastFireUsage must be null or a non-negative safe integer');
    }
    if (typeof belowSinceFire !== 'boolean') {
      throw new Error('cremator: trigger state belowSinceFire must be a boolean');
    }
    if (typeof baselinePending !== 'boolean') {
      throw new Error('cremator: trigger state baselinePending must be a boolean');
    }
    if (baselineReason !== undefined && baselineReason !== null
      && baselineReason !== 'pass' && baselineReason !== 'post-t1'
      && baselineReason !== 'post-t2' && baselineReason !== 'cold') {
      throw new Error(
        'cremator: trigger state baselineReason must be null, "pass", "post-t1", '
        + '"post-t2", or "cold"');
    }
    if (t1Count !== undefined
      && (typeof t1Count !== 'number' || !Number.isSafeInteger(t1Count) || t1Count < 0)) {
      throw new Error(
        'cremator: trigger state t1Count must be a non-negative safe integer');
    }
    if (t2Count !== undefined
      && (typeof t2Count !== 'number' || !Number.isSafeInteger(t2Count) || t2Count < 0)) {
      throw new Error(
        'cremator: trigger state t2Count must be a non-negative safe integer');
    }
    if (t1Failed45 !== undefined && typeof t1Failed45 !== 'boolean') {
      throw new Error('cremator: trigger state t1Failed45 must be a boolean');
    }
    if (t2Queued !== undefined && typeof t2Queued !== 'boolean') {
      throw new Error('cremator: trigger state t2Queued must be a boolean');
    }
    if (rebuildBaseline !== undefined && typeof rebuildBaseline !== 'boolean') {
      throw new Error('cremator: trigger state rebuildBaseline must be a boolean');
    }
    if (pointBaselineConsumed !== undefined && typeof pointBaselineConsumed !== 'boolean') {
      throw new Error('cremator: trigger state pointBaselineConsumed must be a boolean');
    }
    if (pointFireConsumed !== undefined && typeof pointFireConsumed !== 'boolean') {
      throw new Error('cremator: trigger state pointFireConsumed must be a boolean');
    }
    if (lineArmBaseline !== undefined && typeof lineArmBaseline !== 'boolean') {
      throw new Error('cremator: trigger state lineArmBaseline must be a boolean');
    }
    if (t3Pending !== undefined && typeof t3Pending !== 'boolean') {
      throw new Error('cremator: trigger state t3Pending must be a boolean');
    }
    if (baselineFromEstimate !== undefined && typeof baselineFromEstimate !== 'boolean') {
      throw new Error('cremator: trigger state baselineFromEstimate must be a boolean');
    }
    if (baselineOverPassLine !== undefined && typeof baselineOverPassLine !== 'boolean') {
      throw new Error('cremator: trigger state baselineOverPassLine must be a boolean');
    }
    if (baselineFromCompaction !== undefined && typeof baselineFromCompaction !== 'boolean') {
      throw new Error('cremator: trigger state baselineFromCompaction must be a boolean');
    }
    this.lastFireUsage = lastFireUsage;
    // ISSUE-1351: absent means the baseline is a billed one, which keeps the
    // ISSUE-1334 drop rule in force for a latch written before this field.
    this.baselineFromEstimate = baselineFromEstimate ?? false;
    /*
     * ISSUE-1390: the exemption rides the baseline too. A latch the running
     * process exempted (a cold boundary, a fold or a summary left its baseline)
     * must come back exempt. The hardcoded false that stood here judged the
     * resumed baseline by the post-pass stop, so the same numbers answered
     * `t1` in-process and `stood-down` after the restart. Absent means false (a
     * file written before the field).
     */
    this.baselineFromCompaction = baselineFromCompaction ?? false;
    // ADR-0104: the mark keeps the excursion mark clear while it stands, so a
    // stored pair that contradicts that rule normalizes to the no-excursion side.
    this.belowSinceFire = rebuildBaseline === true ? false : belowSinceFire;
    this.rebuildBaseline = rebuildBaseline ?? false;
    // ADR-0126: a restored `pointFireConsumed` is validated above and then
    // ignored; no fire reads it any more, so an older latch restores at the
    // behaviour this build has. ADR-0129 decision 3 retires
    // `pointBaselineConsumed` and `lineArmBaseline` the same way: both are
    // validated by name above and neither is stored, because nothing arms from a
    // reading any more.
    this.baselinePending = baselinePending;
    this.baselineReason = baselineReason ?? null;
    this.t1Count = t1Count ?? 0;
    this.t2Count = t2Count ?? 0;
    this.t1Failed45 = t1Failed45 ?? false;
    // A restart ends any pending pass: no fire survives to be given back.
    this.t1FiresPending = 0;
    /**
     * ADR-0099: a stored snapshot written before this field existed carries
     * the same state in `t1Failed45` — the T2-line miss that arms the queue — so
     * the queue is derived from it when the explicit field is absent. A
     * reader that predates the field therefore still restores a queued tier 2,
     * and the flag's only other value is false.
     */
    this.t2Queued = t2Queued ?? this.t1Failed45;
    /**
     * ADR-0099 R-A: an explicit `false` is a spent queue, so the T2-line miss
     * that armed it is spent too. A restored latch never carries the disagreeing
     * pair, and a file written before this rule (the old hijack's mid-pass
     * snapshot) restores as not queued exactly as the explicit field says.
     */
    if (t2Queued === false) this.t1Failed45 = false;
    this.t3Pending = t3Pending ?? false;
    /*
     * ISSUE-1382 / ISSUE-1390: the verdict rides the baseline, so a resumed
     * latch takes the one stored with it. Read after the queue normalisations
     * above because the pair rule can spend `t1Failed45`, which is the same
     * fact in a file written before the field; a later share or line change
     * does not re-judge it, and neither does a restart (ISSUE-1424).
     */
    this.baselineOverPassLine = baselineOverPassLine ?? this.t1Failed45;
  }
}
