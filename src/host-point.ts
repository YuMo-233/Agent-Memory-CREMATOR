import { t1FireTargetOf } from '@cremator/core';

export const HOST_COMPACTION_THRESHOLD_RATIO = 0.8;

export const HOST_COMPACTION_HEADROOM_TOKENS = 65_536;

export interface HostPointInput {
  readonly windowTokens: number | null;
  readonly reservedCompletionTokens: number | null;
  readonly ratio?: number;
  readonly headroomTokens?: number;
}

export function hostPointOf(input: HostPointInput): number | null {
  const { windowTokens, reservedCompletionTokens } = input;
  const ratio = input.ratio ?? HOST_COMPACTION_THRESHOLD_RATIO;
  const headroomTokens = input.headroomTokens ?? HOST_COMPACTION_HEADROOM_TOKENS;
  if (windowTokens === null || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return null;
  }
  if (reservedCompletionTokens === null
    || !Number.isSafeInteger(reservedCompletionTokens)
    || reservedCompletionTokens < 0) {
    return null;
  }
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
  if (!Number.isSafeInteger(headroomTokens) || headroomTokens < 0) return null;
  const messageBudget = windowTokens - reservedCompletionTokens;
  const pressureBudget = messageBudget - headroomTokens;
  if (messageBudget <= 0 || pressureBudget <= 0) return null;
  const point = Math.floor(Math.min(windowTokens * ratio, pressureBudget));
  return point > 0 ? point : null;
}

export interface T1Target {
  readonly rearmAt: number;
  readonly capped: boolean;
}

export function t1TargetOf(baselineTokens: number | null, thresholdTokens: number | null,
  windowTokens: number | null, tierLineTokens: number | null = null): T1Target | null {
  if (windowTokens === null || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return null;
  }
  const fire = t1FireTargetOf(baselineTokens, thresholdTokens, windowTokens, tierLineTokens);
  return fire === null ? null : { rearmAt: fire.at, capped: fire.capped };
}
