export function resolveContextWindowTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: contextWindowTokens must be null or a positive safe integer');
  }
  return value;
}

export function resolvePruneThresholdTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: pruneThresholdTokens must be null or a positive safe integer');
  }
  return value;
}

export function skipThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.ceil(windowTokens * 0.7);
}

export interface T1FireTarget {
  readonly at: number;
  readonly capped: boolean;
}

export function t1StoodDownOf(baselineOverPassLine: boolean,
  baselineFromCompaction: boolean): boolean {
  return baselineOverPassLine && !baselineFromCompaction;
}

export function t1FireTargetOf(baselineTokens: number | null, thresholdTokens: number | null,
  windowTokens: number | null, tierLineTokens: number | null = null): T1FireTarget | null {
  if (thresholdTokens === null || !Number.isFinite(thresholdTokens) || thresholdTokens <= 0) {
    return null;
  }
  const baseline = baselineTokens !== null && Number.isSafeInteger(baselineTokens)
    && baselineTokens >= 0 ? baselineTokens : null;
  const growth = (baseline ?? 0) + thresholdTokens;
  const uncapped = tierLineTokens !== null && growth === tierLineTokens ? growth + 1 : growth;
  const stop = skipThresholdOf(windowTokens);
  const bounded = stop === null ? uncapped : Math.min(uncapped, stop - 1);
  const at = Math.max(1, Math.ceil(bounded));
  return { at, capped: stop !== null && at < uncapped };
}

export function postPassStopThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.floor(windowTokens * 0.55) + 1;
}

export interface T1PrefetchTargets {
  /** The reading at which the T1 trigger would fire. */
  readonly fireAt: number;
  /** The reading at which a pass may be prefetched ahead of that fire point. */
  readonly prefetchAt: number;
}

/**
 * The prefetch window for the next T1 fire: the same fire target the latch
 * uses, plus an earlier point at `ratio` of the way from the last baseline
 * (or zero) to that fire. Null when no target can be computed.
 */
export function t1PrefetchTargetsOf(baselineTokens: number | null,
  thresholdTokens: number | null, windowTokens: number | null,
  tierLineTokens: number | null, ratio: number): T1PrefetchTargets | null {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    return null;
  }
  const fire = t1FireTargetOf(baselineTokens, thresholdTokens, windowTokens, tierLineTokens);
  if (fire === null || thresholdTokens === null) return null;
  if (fire.at < thresholdTokens) return null;
  const base = baselineTokens !== null && Number.isSafeInteger(baselineTokens)
    && baselineTokens >= 0 ? baselineTokens : 0;
  const span = fire.at - base;
  if (span <= 0) return null;
  const prefetchAt = base + Math.max(1, Math.ceil(span * ratio));
  if (prefetchAt >= fire.at) return null;
  return { fireAt: fire.at, prefetchAt };
}

export type Tier = 't1' | 't2' | 't3';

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

export interface TriggerPolicyOverrides {
  readonly enabled: boolean;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number | null;
  readonly tierLineRatio: number | null;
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

export type BaselineReason = 'pass' | 'post-t1' | 'post-t2' | 'cold' | null;

export interface TierDecision {
  readonly fired: boolean;
  readonly tier: Tier | null;
  readonly reason:
    | 'invalid-reading'
    | 'baseline'
    | 'below-bar'
    | 'stood-down'
    | 'no-growth'
    | 't1'
    | 't1-tier-line'
    | 'queued-tier-2';
  readonly t2Armed?: 'tier-line';
}

function validReading(reading: number): boolean {
  return Number.isFinite(reading) && reading > 0;
}

export interface PruneWindowTriggerState {
  readonly lastFireUsage: number | null;
  readonly belowSinceFire: boolean;
  readonly baselinePending: boolean;
  readonly baselineReason?: BaselineReason;
  readonly t1Count?: number;
  readonly t2Count?: number;
  readonly t1Failed45?: boolean;
  readonly t2Queued?: boolean;
  readonly t3Pending?: boolean;
  readonly rebuildBaseline?: boolean;
  readonly pointBaselineConsumed?: boolean;
  readonly pointFireConsumed?: boolean;
  readonly lineArmBaseline?: boolean;
  readonly baselineFromEstimate?: boolean;
  readonly baselineOverPassLine?: boolean;
  readonly baselineFromCompaction?: boolean;
}

export interface WindowlessFallback {
  readonly barTokens?: number | null;
  readonly escalationTokens?: number | null;
}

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

export function effectiveTierLineOf(
  windowTokens: number,
  ratio: number,
): number {
  return tierLineFromShare(windowTokens, ratio, 'at-or-above');
}

export class PruneWindowTrigger {
  private windowTokens: number | null;
  private hostPoint: number | null = null;
  private readonly thresholdTokens: number | null;
  private readonly tiered: TieredCompactionConfig | null;
  private policyEnabled = true;
  private policyT1Tokens: number | null = null;
  private policyT2PostPassRatio: number | null = null;
  private policyTierLineRatio: number | null = null;
  private lastFireUsage: number | null = null;
  private belowSinceFire = false;
  private baselinePending = false;
  private baselineReason: BaselineReason = null;
  private baselineFromEstimate = false;
  private t1Count = 0;
  private t1FiresPending = 0;
  private t2Count = 0;
  private t1Failed45 = false;
  private t2Queued = false;
  private policyStopAutoNearCompaction = true;
  private rebuildBaseline = false;
  private baselineFromCompaction = false;
  private baselineOverPassLine = false;

  get t1StoodDown(): boolean {
    return t1StoodDownOf(this.baselineOverPassLine, this.baselineFromCompaction);
  }
  get t1Held(): boolean {
    return this.lastFireUsage !== null && !this.belowSinceFire && this.t1StoodDown;
  }
  private t3Pending = false;
  private readonly windowlessBarTokens: number | null;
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
    this.windowlessBarTokens = windowless?.barTokens ?? null;
    this.windowlessEscalationTokens = windowless?.escalationTokens ?? null;
  }

  private get isTiered(): boolean {
    return this.tiered !== null && this.tiered.enabled;
  }

  get tierState(): {
    t1Count: number;
    t2Count: number;
    t1Failed45: boolean;
    t2Queued: boolean;
    t3Pending: boolean;
    baselineReason: BaselineReason;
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

  get tierTwoQueued(): boolean {
    return this.t2Queued;
  }

  get tierThreePending(): boolean {
    return this.t3Pending;
  }

  get stopAutoTriggerNearCompaction(): boolean {
    return this.policyStopAutoNearCompaction;
  }

  get t2SoftLine(): number | null {
    const ratio = this.policyT2PostPassRatio ?? this.tiered?.t2PostPassRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  get t3SoftLine(): number | null {
    const ratio = this.policyTierLineRatio ?? this.tiered?.tierLineRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  get tierLineTokens(): number | null {
    if (this.tiered === null) return null;
    const ratio = this.policyTierLineRatio ?? this.tiered.tierLineRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return effectiveTierLineOf(this.windowTokens, ratio);
  }

  setWindowTokens(windowTokens: number | null): void {
    this.windowTokens = resolveContextWindowTokens(windowTokens);
  }

  setHostPointTokens(tokens: number | null): void {
    if (tokens !== null
      && (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 1)) {
      throw new Error('cremator: hostPointTokens must be null or a positive safe integer');
    }
    this.hostPoint = tokens;
  }

  get hostPointTokens(): number | null {
    return this.hostPoint;
  }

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
        if (ratio !== null && (typeof ratio !== 'number' || !Number.isFinite(ratio)
          || ratio < 0.1 || ratio >= 1)) {
          throw new Error(
            `cremator: policy ${name} must be null or a number in [0.1, 1)`);
        }
      }
    }
    this.policyEnabled = policy === null ? true : policy.enabled;
    this.policyT1Tokens = policy === null ? null : policy.t1Tokens;
    this.policyT2PostPassRatio = policy === null ? null : policy.t2PostPassRatio;
    this.policyTierLineRatio = policy === null ? null : policy.tierLineRatio;
    this.policyStopAutoNearCompaction = policy === null
      ? true
      : policy.stopAutoTriggerNearCompaction ?? true;
  }

  noteColdBoundary(): void {
    this.lastFireUsage = null;
    this.baselineFromEstimate = false;
    this.belowSinceFire = false;
    this.baselinePending = true;
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t3Pending = false;
    this.t1FiresPending = 0;
    this.baselineReason = 'cold';
    this.rebuildBaseline = false;
    this.baselineOverPassLine = false;
    this.baselineFromCompaction = true;
  }

  get enabled(): boolean {
    return this.threshold !== null;
  }

  get autoEnabled(): boolean {
    if (!this.policyEnabled) return false;
    if (this.windowTokens === null && this.threshold !== null) return false;
    return this.effectiveBar !== null;
  }

  private tierLineOf(windowTokens: number, ratio: number): number {
    return effectiveTierLineOf(windowTokens, ratio);
  }

  get threshold(): number | null {
    const resolved = this.policyT1Tokens !== null ? this.policyT1Tokens
      : this.thresholdTokens !== null ? this.thresholdTokens
        : this.windowTokens === null ? null : this.windowTokens / 2;
    return resolved;
  }

  /** The effective T1 bar, including the windowless fallback when no window is known. */
  get barTokens(): number | null {
    return this.effectiveBar;
  }

  private get effectiveBar(): number | null {
    const resolved = this.threshold;
    if (resolved !== null) return resolved;
    return this.windowTokens === null ? this.windowlessBarTokens : null;
  }

  private get effectiveFoldLine(): number | null {
    return this.windowTokens === null ? this.windowlessEscalationTokens : null;
  }

  get skipThreshold(): number | null {
    return skipThresholdOf(this.windowTokens);
  }

  get postPassStopThreshold(): number | null {
    return postPassStopThresholdOf(this.windowTokens);
  }

  get postPassStopLine(): number | null {
    if (this.windowTokens === null) return null;
    if (!this.isTiered) return this.postPassStopThreshold;
    const ratio = this.policyT2PostPassRatio ?? this.tiered!.t2PostPassRatio;
    return tierLineFromShare(this.windowTokens, ratio, 'over');
  }

  private get rearmDelta(): number | null {
    return this.effectiveBar;
  }

  private stoodDown(estimatedTokens: number, billed: boolean): boolean {
    const skipAt = this.skipThreshold;
    if (skipAt !== null && estimatedTokens >= skipAt
      && this.hostPoint !== null
      && !this.hostPointReached(estimatedTokens, billed)) return true;
    return this.lastFireUsage !== null && !this.belowSinceFire
      && t1StoodDownOf(this.baselineOverPassLine, this.baselineFromCompaction);
  }

  private hostPointReached(reading: number, billed: boolean): boolean {
    return billed && this.hostPoint !== null && reading >= this.hostPoint;
  }

  private noteBaselineAt(reading: number, billed = true): void {
    this.lastFireUsage = reading;
    this.baselineFromEstimate = !billed;
    this.rebuildBaseline = false;
  }

  observeTier(
    reading: number,
    options: { billed?: boolean; armFromEstimate?: boolean } = {},
  ): TierDecision {
    const billed = options.billed ?? true;
    const armable = billed || options.armFromEstimate !== false;
    if (!validReading(reading)) return { fired: false, tier: null, reason: 'invalid-reading' };
    const foldHoldsFire = this.policyStopAutoNearCompaction
      && (this.t2Queued || this.t3Pending);
    if (!this.policyEnabled) {
      return {
        fired: false,
        tier: null,
        reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down',
      };
    }
    const configuredBar = this.effectiveBar;
    if (configuredBar === null) return { fired: false, tier: null, reason: 'below-bar' };

    if (!this.isTiered) {
      if (!this.baselinePending && billed && this.baselineFromEstimate) {
        this.baselinePending = true;
        this.baselineReason = null;
      }
      if (this.baselinePending) {
        this.baselinePending = false;
        const replacesEstimate = billed && this.baselineFromEstimate;
        if (this.baselineReason !== null || this.lastFireUsage === null
          || replacesEstimate) {
          this.noteBaselineAt(reading, billed);
        } else {
          this.lowerBaselineTo(reading, billed);
        }
        const coldBaseline = this.baselineReason === 'cold';
        this.belowSinceFire = this.rebuildBaseline || coldBaseline
          ? false
          : reading < configuredBar;
        const postPass = this.baselineReason === 'pass' || this.baselineReason === 'post-t1';
        const verdictAt = this.postPassStopThreshold;
        this.baselineOverPassLine = postPass && verdictAt !== null && reading >= verdictAt;
        this.baselineFromCompaction = coldBaseline;
        this.baselineReason = null;
        if (coldBaseline) this.rebuildBaseline = true;
        return { fired: false, tier: null, reason: 'baseline' };
      }
      this.lowerBaselineTo(reading, billed);
      if (reading < configuredBar) {
        if (this.rebuildBaseline) this.belowSinceFire = false;
        else this.belowSinceFire = true;
        return { fired: false, tier: null, reason: 'below-bar' };
      }
      if (this.stoodDown(reading, billed)) return { fired: false, tier: null, reason: 'stood-down' };
      const delta = this.rearmDelta;
      const fire = t1FireTargetOf(this.lastFireUsage, delta, this.windowTokens);
      if (this.lastFireUsage !== null && (fire === null || reading < fire.at)) {
        return { fired: false, tier: null, reason: 'no-growth' };
      }
      this.belowSinceFire = false;
      this.noteBaselineAt(reading, billed);
      this.rebuildBaseline = false;
      const stopAt = this.postPassStopThreshold;
      this.baselineOverPassLine = stopAt !== null && reading >= stopAt;
      this.baselineFromCompaction = false;
      return { fired: true, tier: 't1', reason: 't1' };
    }

    const tiered = this.tiered!;
    const t2PostPassRatio = this.policyT2PostPassRatio ?? tiered.t2PostPassRatio;
    const tierLineRatio = this.policyTierLineRatio ?? tiered.tierLineRatio;
    const softLine = this.windowTokens === null
      ? this.effectiveFoldLine
      : tierLineFromShare(this.windowTokens, t2PostPassRatio, 'over');
    const tierLine = this.windowTokens === null
      ? null
      : this.tierLineOf(this.windowTokens, tierLineRatio);
    const stopLine = this.skipThreshold;
    const bar = configuredBar;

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
      this.baselineOverPassLine = true;
      this.baselineFromCompaction = false;
      return { fired: true, tier: 't1', reason: 't1' };
    }

    if (this.baselinePending) {
      this.baselinePending = false;
      const coldBaseline = this.baselineReason === 'cold';
      const postPass = this.baselineReason === 'post-t1';
      const postFold = this.baselineReason === 'post-t2';
      const replacesEstimate = billed && this.baselineFromEstimate;
      if (this.baselineReason !== null || this.lastFireUsage === null || replacesEstimate) {
        this.noteBaselineAt(reading, billed);
      } else {
        this.lowerBaselineTo(reading, billed);
      }
      if (coldBaseline || postFold) this.rebuildBaseline = true;
      this.belowSinceFire = this.rebuildBaseline || coldBaseline ? false : reading < bar;
      if (coldBaseline || postFold) this.baselineFromCompaction = true;
      if (postPass) this.baselineFromCompaction = false;
      if (postPass && softLine !== null && armable) {
        this.t1Failed45 = reading >= softLine;
        this.t2Queued = this.t1Failed45;
        if (!this.t1Failed45) this.t3Pending = false;
      } else if (postFold && softLine !== null) {
        this.t3Pending = reading >= softLine;
        this.t2Queued = this.t3Pending;
        this.t1Failed45 = false;
      } else if (softLine !== null && reading < softLine) {
        this.t2Queued = false;
        this.t1Failed45 = false;
        this.t3Pending = false;
      }
      this.baselineOverPassLine = this.t1Failed45;
      this.baselineReason = null;
      return { fired: false, tier: null, reason: 'baseline' };
    }

    this.lowerBaselineTo(reading, billed);

    const atLine = tierLine !== null && reading >= tierLine;
    if (atLine) {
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
      const latchGrowth = this.lastFireUsage !== null && lineTarget !== null
        && reading >= lineTarget.at
        && (stopLine === null || reading < stopLine || this.hostPointReached(reading, billed));
      if (!latchGrowth && this.lastFireUsage !== null) {
        return {
          fired: false,
          tier: null,
          reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down',
        };
      }
    }

    if (reading < bar) {
      if (this.rebuildBaseline) this.belowSinceFire = false;
      else this.belowSinceFire = true;
      return { fired: false, tier: null, reason: 'below-bar' };
    }
    if (stopLine !== null && reading >= stopLine
      && (this.lastFireUsage === null || !this.hostPointReached(reading, billed))) {
      return { fired: false, tier: null, reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down' };
    }
    if (this.t1Held) {
      return { fired: false, tier: null, reason: foldHoldsFire ? 'queued-tier-2' : 'stood-down' };
    }
    if (stopLine !== null && reading >= stopLine && this.lastFireUsage !== null
      && this.lastFireUsage >= stopLine && reading < this.lastFireUsage + bar) {
      return { fired: false, tier: null, reason: 'no-growth' };
    }
    const fire = t1FireTargetOf(this.lastFireUsage, bar, this.windowTokens, tierLine);
    if (fire !== null && reading < fire.at) {
      return { fired: false, tier: null, reason: 'no-growth' };
    }

    if (foldHoldsFire) return { fired: false, tier: null, reason: 'queued-tier-2' };
    this.belowSinceFire = false;
    this.noteBaselineAt(reading, billed);
    this.rebuildBaseline = false;
    this.t1Count += 1;
    this.t1FiresPending += 1;
    return { fired: true, tier: 't1', reason: 't1' };
  }

  observe(estimatedTokens: number, options: { billed?: boolean } = {}): boolean {
    return this.observeTier(estimatedTokens, options).fired;
  }

  private lowerBaselineTo(reading: number, billed: boolean): void {
    if (!billed || this.lastFireUsage === null) return;
    if (reading < this.lastFireUsage) {
      this.lastFireUsage = reading;
      this.baselineFromEstimate = false;
      this.rebuildBaseline = false;
    }
  }

  notePassCompleted(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'pass';
  }

  deferBaseline(): void {
    this.baselinePending = true;
    this.baselineReason = null;
    this.t1FiresPending = 0;
  }

  noteT1Completed(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'post-t1';
  }

  /**
   * A prefetched T1 answer settled before the trigger fired: count the pass
   * and re-baseline exactly as a fired T1 pass would.
   */
  noteT1PrefetchApplied(reading?: number, billed = true): void {
    if (this.effectiveBar === null) return;
    if (reading !== undefined && validReading(reading)) {
      this.noteBaselineAt(reading, billed);
      this.belowSinceFire = false;
      this.rebuildBaseline = false;
      this.baselineFromCompaction = false;
      this.baselineOverPassLine = false;
    }
    this.t1Count += 1;
    this.noteT1Completed();
  }

  /**
   * A prefetched non-tiered pass settled before the trigger fired: re-baseline
   * and arm the post-pass baseline exactly as a synchronous T1 pass would.
   */
  notePrefetchPassApplied(reading?: number, billed = true): void {
    if (this.effectiveBar === null) return;
    if (reading !== undefined && validReading(reading)) {
      this.noteBaselineAt(reading, billed);
      this.belowSinceFire = false;
      this.rebuildBaseline = false;
      this.baselineFromCompaction = false;
      const stopAt = this.postPassStopThreshold;
      this.baselineOverPassLine = stopAt !== null && reading >= stopAt;
    }
    this.notePassCompleted();
  }

  noteTierSpliceCompleted(postSpliceTokens: number): boolean {
    const bar = this.threshold;
    if (bar === null || !validReading(postSpliceTokens)) return false;
    this.noteBaselineAt(postSpliceTokens);
    this.belowSinceFire = false;
    this.rebuildBaseline = true;
    this.baselinePending = false;
    this.baselineReason = null;
    this.baselineFromCompaction = true;
    this.t1Failed45 = false;
    this.baselineOverPassLine = false;
    return true;
  }

  consumeT2Queue(): boolean {
    if (!this.t2Queued) return false;
    this.t2Queued = false;
    this.t1Failed45 = false;
    return true;
  }

  noteT2FoldCompleted(): void {
    this.t2Queued = false;
    this.t1Failed45 = false;
    this.t2Count += 1;
    this.baselinePending = true;
    this.baselineReason = 'post-t2';
  }

  noteT3HijackAttempted(): void {
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t3Pending = false;
    this.t1FiresPending = 0;
    this.baselineReason = null;
  }

  notePassSkipped(): void {
    if (this.threshold === null) return;
    this.lastFireUsage = null;
    this.baselineFromEstimate = false;
    if (this.t1FiresPending > 0) {
      this.t1FiresPending -= 1;
      if (this.t1Count > 0) this.t1Count -= 1;
    }
  }

  noteNativeCompaction(): void {
    if (this.threshold === null) return;
    this.resetLadder();
  }

  noteT3ResultOverShare(postSpliceTokens: number): boolean {
    if (this.threshold === null || !validReading(postSpliceTokens)) return false;
    this.resetLadder();
    this.noteBaselineAt(postSpliceTokens);
    this.rebuildBaseline = true;
    return true;
  }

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
    this.baselineOverPassLine = false;
    this.baselineFromCompaction = false;
  }

  snapshot(): PruneWindowTriggerState {
    if (!this.isTiered) {
      return {
        lastFireUsage: this.lastFireUsage,
        belowSinceFire: this.belowSinceFire,
        baselinePending: this.baselinePending,
        ...(this.baselineReason !== null ? { baselineReason: this.baselineReason } : {}),
        ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
        ...(this.baselineFromEstimate ? { baselineFromEstimate: true } : {}),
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
      ...(this.baselineOverPassLine ? { baselineOverPassLine: true } : {}),
      ...(this.baselineFromCompaction ? { baselineFromCompaction: true } : {}),
    };
  }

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
    this.baselineFromEstimate = baselineFromEstimate ?? false;
    this.baselineFromCompaction = baselineFromCompaction ?? false;
    this.belowSinceFire = rebuildBaseline === true ? false : belowSinceFire;
    this.rebuildBaseline = rebuildBaseline ?? false;
    this.baselinePending = baselinePending;
    this.baselineReason = baselineReason ?? null;
    this.t1Count = t1Count ?? 0;
    this.t2Count = t2Count ?? 0;
    this.t1Failed45 = t1Failed45 ?? false;
    this.t1FiresPending = 0;
    this.t2Queued = t2Queued ?? this.t1Failed45;
    if (t2Queued === false) this.t1Failed45 = false;
    this.t3Pending = t3Pending ?? false;
    this.baselineOverPassLine = baselineOverPassLine ?? this.t1Failed45;
  }
}
