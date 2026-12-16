
import type { OpencodeModelSettingsEntry } from './tier-config.js';

export interface OpencodeSessionPolicy {
  readonly autoPrune: boolean | null;
  readonly t1Percent: number | null;
  readonly t2Percent: number | null;
  readonly t3Percent: number | null;
  readonly stopAutoTriggerNearCompaction: boolean | null;
}

export const EMPTY_SESSION_POLICY: OpencodeSessionPolicy = Object.freeze({
  autoPrune: null,
  t1Percent: null,
  t2Percent: null,
  t3Percent: null,
  stopAutoTriggerNearCompaction: null,
});

export const TIER_PERCENT_MIN = 10;
export const TIER_PERCENT_MAX = 99;
const STOP_LINE_SHARE = 0.7;

export interface OpencodePolicyMount {
  readonly enabled: boolean;
  readonly pruneThresholdTokens: number;
  readonly t2PostPassRatio: number;
  readonly tierLineRatio: number;
}

export interface OpencodePolicyOverrides {
  readonly enabled: boolean;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number | null;
  readonly tierLineRatio: number | null;
  readonly stopAutoTriggerNearCompaction: boolean;
}

export interface OpencodePolicyPercents {
  readonly t1?: number;
  readonly t2?: number;
  readonly t3?: number;
}

export interface OpencodePolicyTokens {
  readonly t1?: number;
  readonly t2?: number;
  readonly t3?: number;
}

export interface OpencodePolicyView {
  readonly ok: boolean;
  readonly tiered: boolean;
  readonly autoPrune: boolean;
  readonly settingsSource?: 'parent' | 'session';
  readonly windowTokens?: number;
  readonly hostPointTokens?: number;
  readonly t1BarTokens?: number;
  readonly effective?: OpencodePolicyTokens;
  readonly effectivePercent?: OpencodePolicyPercents;
  readonly stored?: OpencodePolicyTokens;
  readonly storedPercent?: OpencodePolicyPercents;
  readonly defaultPercent?: OpencodePolicyPercents;
  readonly defaultTokens?: OpencodePolicyTokens;
  readonly defaultAutoPrune?: boolean;
  readonly stopAutoTriggerNearCompaction?: boolean;
  readonly storedStopAutoTriggerNearCompaction?: boolean;
  readonly defaultStopAutoTriggerNearCompaction?: boolean;
  readonly foldArmed?: boolean;
  readonly foldAtTokens?: number | null;
  readonly foldAtCompactionPoint?: boolean;
  readonly stoodDown?: boolean;
  readonly maxPercent: OpencodePolicyPercents;
  readonly storedAutoPrune?: boolean;
  readonly nextFireTokens?: number;
  readonly reason?: string;
}

export interface OpencodePolicyRefusal {
  readonly reason: string;
  readonly detail: string;
}

export interface OpencodePolicyInput {
  readonly mount: OpencodePolicyMount | null;
  readonly policy: OpencodeSessionPolicy;
  readonly defaults?: OpencodeSessionPolicy;
  readonly windowTokens: number | null;
  readonly hostPointTokens: number | null;
  readonly lastFireUsage: number | null;
  readonly foldArmed?: boolean;
  readonly stoodDown?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= TIER_PERCENT_MIN && value <= TIER_PERCENT_MAX;
}

function usableWindow(windowTokens: number | null): number | null {
  return windowTokens !== null && Number.isFinite(windowTokens) && windowTokens >= 1
    ? Math.floor(windowTokens)
    : null;
}

export function percentOfRatio(ratio: number): number {
  return Math.round(ratio * 100);
}

export function percentOfTokens(tokens: number, windowTokens: number): number {
  return Math.round(tokens / windowTokens * 100);
}

export function tokensOfPercent(percent: number, windowTokens: number): number {
  return Math.max(1, Math.round(windowTokens * percent / 100));
}

function tierLineFromShare(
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

export function stopLineOf(windowTokens: number | null): number | null {
  const window = usableWindow(windowTokens);
  return window === null ? null : Math.ceil(window * STOP_LINE_SHARE);
}

function t1FireTargetTokensOf(
  baselineTokens: number | null,
  thresholdTokens: number | null,
  windowTokens: number | null,
  tierLineTokens: number | null = null,
): number | null {
  if (thresholdTokens === null || !Number.isFinite(thresholdTokens)
    || thresholdTokens <= 0) return null;
  const baseline = baselineTokens !== null && Number.isSafeInteger(baselineTokens)
    && baselineTokens >= 0 ? baselineTokens : null;
  const growth = (baseline ?? 0) + thresholdTokens;
  const uncapped = tierLineTokens !== null && growth === tierLineTokens ? growth + 1 : growth;
  const stop = stopLineOf(windowTokens);
  const bounded = stop === null ? uncapped : Math.min(uncapped, stop - 1);
  return Math.max(1, Math.ceil(bounded));
}

export function tierLineOf(
  windowTokens: number | null,
  ratio: number,
): number | null {
  const window = usableWindow(windowTokens);
  if (window === null) return null;
  return tierLineFromShare(window, ratio, 'at-or-above');
}

export function maxT3PercentOf(
  windowTokens: number | null,
): number | null {
  const window = usableWindow(windowTokens);
  if (window === null) return null;
  return TIER_PERCENT_MAX;
}

export function t2LineOf(
  windowTokens: number | null,
  ratio: number,
): number | null {
  const window = usableWindow(windowTokens);
  return window === null ? null : tierLineFromShare(window, ratio, 'over');
}

export function parseStoredPolicy(text: string): OpencodeSessionPolicy {
  const result = parseStoredPolicyResult(text);
  return result.ok ? result.policy : EMPTY_SESSION_POLICY;
}

export function parseStoredPolicyResult(text: string):
{ readonly ok: true; readonly policy: OpencodeSessionPolicy }
| { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return { ok: false,
      reason: `the file is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  return { ok: true, policy: policyFromParsed(parsed) };
}

function policyFromParsed(parsed: unknown): OpencodeSessionPolicy {
  if (!isRecord(parsed)) return EMPTY_SESSION_POLICY;
  const autoPrune = parsed['autoPrune'];
  const t1Percent = parsed['t1Percent'];
  const t2Percent = parsed['t2Percent'];
  const t3Percent = parsed['t3Percent'];
  const storedPercent = (value: unknown): number | null => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)
      || value > TIER_PERCENT_MAX) {
      return null;
    }
    return Math.max(TIER_PERCENT_MIN, value);
  };
  return {
    autoPrune: typeof autoPrune === 'boolean' ? autoPrune : null,
    t1Percent: storedPercent(t1Percent),
    t2Percent: storedPercent(t2Percent),
    t3Percent: storedPercent(t3Percent),
    stopAutoTriggerNearCompaction:
      typeof parsed['stopAutoTriggerNearCompaction'] === 'boolean'
        ? parsed['stopAutoTriggerNearCompaction'] as boolean
        : null,
  };
}

export function serializeSessionPolicy(policy: OpencodeSessionPolicy): string {
  return `${JSON.stringify({
    version: 1,
    ...(policy.autoPrune === null ? {} : { autoPrune: policy.autoPrune }),
    ...(policy.t1Percent === null ? {} : { t1Percent: policy.t1Percent }),
    ...(policy.t2Percent === null ? {} : { t2Percent: policy.t2Percent }),
    ...(policy.t3Percent === null ? {} : { t3Percent: policy.t3Percent }),
    ...(policy.stopAutoTriggerNearCompaction === null ? {}
      : { stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction }),
  }, null, 2)}\n`;
}

export function isEmptyPolicy(policy: OpencodeSessionPolicy): boolean {
  return policy.autoPrune === null && policy.t1Percent === null
    && policy.t2Percent === null && policy.t3Percent === null
    && policy.stopAutoTriggerNearCompaction === null;
}

export function withDefaults(
  policy: OpencodeSessionPolicy,
  defaults: OpencodeSessionPolicy = EMPTY_SESSION_POLICY,
): OpencodeSessionPolicy {
  return {
    autoPrune: policy.autoPrune ?? defaults.autoPrune,
    t1Percent: policy.t1Percent ?? defaults.t1Percent,
    t2Percent: policy.t2Percent ?? defaults.t2Percent,
    t3Percent: policy.t3Percent ?? defaults.t3Percent,
    stopAutoTriggerNearCompaction:
      policy.stopAutoTriggerNearCompaction ?? defaults.stopAutoTriggerNearCompaction,
  };
}

export function mergePolicyDraft(
  current: OpencodeSessionPolicy,
  draft: unknown,
): { readonly ok: true; readonly policy: OpencodeSessionPolicy } | { readonly ok: false; readonly refusal: OpencodePolicyRefusal } {
  if (!isRecord(draft)) {
    return { ok: false, refusal: { reason: 'invalid-draft', detail: 'the draft must be an object' } };
  }
  const field = (
    name: 'autoPrune' | 'stopAutoTriggerNearCompaction' | 't1Percent' | 't2Percent' | 't3Percent',
    currentValue: boolean | number | null,
    accept: (value: unknown) => boolean,
  ): { readonly ok: true; readonly value: boolean | number | null } | { readonly ok: false; readonly refusal: OpencodePolicyRefusal } => {
    if (!(name in draft)) return { ok: true, value: currentValue };
    const value = draft[name];
    if (value === null) return { ok: true, value: null };
    if (!accept(value)) {
      return {
        ok: false,
        refusal: {
          reason: `${name}-invalid`,
          detail: name === 'autoPrune' || name === 'stopAutoTriggerNearCompaction'
            ? `${name} must be a boolean or null`
            : `${name} must be a whole percent in ${TIER_PERCENT_MIN}..${TIER_PERCENT_MAX}, or null`,
        },
      };
    }
    return { ok: true, value: value as boolean | number };
  };
  const autoPrune = field('autoPrune', current.autoPrune, value => typeof value === 'boolean');
  if (!autoPrune.ok) return { ok: false, refusal: autoPrune.refusal };
  const stopNear = field('stopAutoTriggerNearCompaction',
    current.stopAutoTriggerNearCompaction, value => typeof value === 'boolean');
  if (!stopNear.ok) return { ok: false, refusal: stopNear.refusal };
  const t1 = field('t1Percent', current.t1Percent, isPercent);
  if (!t1.ok) return { ok: false, refusal: t1.refusal };
  const t2 = field('t2Percent', current.t2Percent, isPercent);
  if (!t2.ok) return { ok: false, refusal: t2.refusal };
  const t3 = field('t3Percent', current.t3Percent, isPercent);
  if (!t3.ok) return { ok: false, refusal: t3.refusal };
  const policy: OpencodeSessionPolicy = {
    autoPrune: autoPrune.value as boolean | null,
    t1Percent: t1.value as number | null,
    t2Percent: t2.value as number | null,
    t3Percent: t3.value as number | null,
    stopAutoTriggerNearCompaction: stopNear.value as boolean | null,
  };
  return { ok: true, policy };
}

export function overridesOf(
  policy: OpencodeSessionPolicy,
  windowTokens: number | null,
  mount: OpencodePolicyMount | null,
  modelEntry: OpencodeModelSettingsEntry | null = null,
): OpencodePolicyOverrides | null {
  if (isEmptyPolicy(policy) && modelEntry === null) return null;
  const window = usableWindow(windowTokens);
  let modelTokens: number | null = null;
  if (modelEntry !== null && policy.t1Percent === null) {
    if (modelEntry.t1Percent !== undefined) {
      modelTokens = window === null ? modelEntry.t1Tokens ?? null
        : tokensOfPercent(modelEntry.t1Percent, window);
    } else if (modelEntry.t1Tokens !== undefined) {
      modelTokens = modelEntry.t1Tokens;
    }
  }
  if (modelTokens !== null && window !== null && modelTokens > window) {
    throw new Error(`cremator: the model's T1 bar ${String(modelTokens)} is above its`
      + ` context window ${String(window)}; a bar above the window can never fire`);
  }
  return {
    enabled: policy.autoPrune ?? modelEntry?.enabled ?? mount?.enabled ?? true,
    t1Tokens: policy.t1Percent !== null && window !== null
      ? tokensOfPercent(policy.t1Percent, window)
      : modelTokens,
    t2PostPassRatio: policy.t2Percent === null ? null : policy.t2Percent / 100,
    tierLineRatio: policy.t3Percent === null ? null : policy.t3Percent / 100,
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction ?? true,
  };
}

function storedBlocksOf(
  policy: OpencodeSessionPolicy,
): Pick<OpencodePolicyView,
  'storedPercent' | 'storedAutoPrune' | 'storedStopAutoTriggerNearCompaction'> {
  const storedPercent: { t1?: number; t2?: number; t3?: number } = {
    ...(policy.t1Percent === null ? {} : { t1: policy.t1Percent }),
    ...(policy.t2Percent === null ? {} : { t2: policy.t2Percent }),
    ...(policy.t3Percent === null ? {} : { t3: policy.t3Percent }),
  };
  return {
    ...(Object.keys(storedPercent).length === 0 ? {} : { storedPercent }),
    ...(policy.autoPrune === null ? {} : { storedAutoPrune: policy.autoPrune }),
    ...(policy.stopAutoTriggerNearCompaction === null
      ? {} : { storedStopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction }),
  };
}

function defaultsBlocksOf(
  defaults: OpencodeSessionPolicy,
  window: number | null,
): Pick<OpencodePolicyView,
  'defaultPercent' | 'defaultTokens' | 'defaultAutoPrune'
  | 'defaultStopAutoTriggerNearCompaction'> {
  const defaultPercent: { t1?: number; t2?: number; t3?: number } = {
    ...(defaults.t1Percent === null ? {} : { t1: defaults.t1Percent }),
    ...(defaults.t2Percent === null ? {} : { t2: defaults.t2Percent }),
    ...(defaults.t3Percent === null ? {} : { t3: defaults.t3Percent }),
  };
  const defaultTokens: { t1?: number; t2?: number; t3?: number } = {
    ...(defaults.t1Percent === null || window === null
      ? {} : { t1: tokensOfPercent(defaults.t1Percent, window) }),
    ...(defaults.t2Percent === null || window === null
      ? {} : { t2: t2LineOf(window, defaults.t2Percent / 100) as number }),
    ...(defaults.t3Percent === null || window === null
      ? {} : { t3: tierLineOf(window, defaults.t3Percent / 100) as number }),
  };
  return {
    ...(Object.keys(defaultPercent).length === 0 ? {} : { defaultPercent }),
    ...(Object.keys(defaultTokens).length === 0 ? {} : { defaultTokens }),
    ...(defaults.autoPrune === null ? {} : { defaultAutoPrune: defaults.autoPrune }),
    ...(defaults.stopAutoTriggerNearCompaction === null
      ? {} : { defaultStopAutoTriggerNearCompaction: defaults.stopAutoTriggerNearCompaction }),
  };
}

export function policyView(input: OpencodePolicyInput): OpencodePolicyView {
  const mount = input.mount;
  const defaults = input.defaults ?? EMPTY_SESSION_POLICY;
  const applied = withDefaults(input.policy, defaults);
  const window = usableWindow(input.windowTokens);
  const point = input.hostPointTokens !== null && Number.isFinite(input.hostPointTokens)
    ? Math.floor(input.hostPointTokens)
    : null;
  const tiered = mount !== null && mount.enabled;
  const maxT3Percent = maxT3PercentOf(window);
  const base = {
    ok: true,
    tiered,
    autoPrune: applied.autoPrune ?? mount?.enabled ?? false,
    stopAutoTriggerNearCompaction: applied.stopAutoTriggerNearCompaction ?? true,
    maxPercent: {
      t1: TIER_PERCENT_MAX,
      t2: TIER_PERCENT_MAX,
      ...(maxT3Percent === null ? {} : { t3: maxT3Percent }),
    } as OpencodePolicyPercents,
    ...storedBlocksOf(input.policy),
    ...defaultsBlocksOf(defaults, window),
    ...(window === null ? {} : { windowTokens: window }),
    ...(point === null ? {} : { hostPointTokens: point }),
  };
  if (!tiered) return base;

  const t1Percent = applied.t1Percent ?? (window === null
    ? null
    : Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
      percentOfTokens(mount.pruneThresholdTokens, window))));
  const t3Ratio = applied.t3Percent === null
    ? mount.tierLineRatio
    : applied.t3Percent / 100;
  const t3Percent = Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
    applied.t3Percent ?? percentOfRatio(t3Ratio)));
  const t2Ratio = applied.t2Percent === null
    ? mount.t2PostPassRatio
    : applied.t2Percent / 100;
  const t2Percent = Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
    applied.t2Percent ?? percentOfRatio(t2Ratio)));
  const barTokens = window === null
    ? null
    : applied.t1Percent === null
      ? mount.pruneThresholdTokens
      : tokensOfPercent(applied.t1Percent, window);
  const t1Tokens = barTokens;
  const t2Tokens = t2LineOf(window, t2Ratio);
  const t3Tokens = tierLineOf(window, t3Ratio);
  const stoodDown = input.stoodDown === true;
  const nextFireTokens = stoodDown || t1Tokens === null
    ? null
    : t1FireTargetTokensOf(input.lastFireUsage, t1Tokens, window, t3Tokens);
  const stopNear = applied.stopAutoTriggerNearCompaction ?? true;
  const foldArmed = input.foldArmed === true;
  const foldAtCompactionPoint = stopNear || stoodDown;
  const foldAt = !foldArmed ? null
    : foldAtCompactionPoint ? point
      : (nextFireTokens === null ? null : Math.floor(nextFireTokens));
  const effective: { t1?: number; t2?: number; t3?: number } = {
    ...(t1Tokens === null ? {} : { t1: Math.floor(t1Tokens) }),
    ...(t2Tokens === null ? {} : { t2: t2Tokens }),
    ...(t3Tokens === null ? {} : { t3: t3Tokens }),
  };
  const effectivePercent: { t1?: number; t2?: number; t3?: number } = {
    ...(t1Percent === null ? {} : { t1: t1Percent }),
    ...(t2Percent === null ? {} : { t2: t2Percent }),
    ...(t3Percent === null ? {} : { t3: t3Percent }),
  };
  const stored = input.policy.t1Percent === null && input.policy.t2Percent === null
    && input.policy.t3Percent === null
    ? {}
    : {
      ...(input.policy.t1Percent === null || window === null ? {} : {
        t1: tokensOfPercent(input.policy.t1Percent, window),
      }),
      ...(input.policy.t2Percent === null || window === null ? {} : {
        t2: t2LineOf(window, input.policy.t2Percent / 100) as number,
      }),
      ...(input.policy.t3Percent === null || window === null ? {} : {
        t3: tierLineOf(window, input.policy.t3Percent / 100) as number,
      }),
    };
  return {
    ...base,
    ...(barTokens === null ? {} : { t1BarTokens: Math.floor(barTokens) }),
    ...(Object.keys(effective).length === 0 ? {} : { effective }),
    ...(Object.keys(effectivePercent).length === 0 ? {} : { effectivePercent }),
    ...(Object.keys(stored).length === 0 ? {} : { stored }),
    ...(nextFireTokens === null ? {} : { nextFireTokens: Math.floor(nextFireTokens) }),
    ...(stoodDown ? { stoodDown: true } : {}),
    ...(foldArmed ? {
      foldArmed: true,
      foldAtCompactionPoint,
      ...(foldAt === null ? {} : { foldAtTokens: foldAt }),
    } : {}),
  };
}

export function formatTokens(value: number): string {
  const text = String(Math.max(0, Math.floor(value)));
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    if (index > 0 && (text.length - index) % 3 === 0) out += ',';
    out += text[index];
  }
  return out;
}
