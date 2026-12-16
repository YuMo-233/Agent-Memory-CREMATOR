import type { CapabilityFlags } from '@cremator/core';

export interface OpencodeInactiveL1Rule {
  readonly rule: 'closed-episode' | 'superseded-by-reread';
  readonly requires: string;
  readonly blockedBy: string;
}

export interface OpencodeL1Fact {
  readonly rule: 'closed-episode' | 'superseded-by-reread';
  readonly derives: string;
}

export const OPENCODE_L1_FACTS: readonly OpencodeL1Fact[] = Object.freeze([
  Object.freeze({
    rule: 'closed-episode',
    derives: 'PathEvidence.outcome = "miss" from the host\'s structured error result '
      + '(OpencodeToolResultValue.type === "error", or the cancelled question envelope)',
  }),
  Object.freeze({
    rule: 'superseded-by-reread',
    derives: 'PathEvidence.coverage = "full" on an untruncated, unranged whole read '
      + '("partial" when the read names offset/limit)',
  }),
]);

export const OPENCODE_L1_FACT_RESIDUALS: readonly string[] = Object.freeze([
  'a text-only error body without the host\'s structured error tag is not treated as an error',
  'truncation detection depends on the host\'s English notice',
]);

export const OPENCODE_INACTIVE_L1_RULES: readonly OpencodeInactiveL1Rule[] = Object.freeze([]);

const DECLARED = {
  mutateResult: false,
  rewriteHistory: false,
  atRest: true,
  liveTokens: true,
  log: true,
  appendRecords: false,
  rehydrateOnResume: false,
} as const;

export function createOpencodeCapabilities(
  options: {
    readonly wireRevert?: boolean;
    readonly askEnabled?: boolean;
  } = {},
): CapabilityFlags {
  return Object.freeze({
    ...DECLARED,
    revertHistory: options.wireRevert === true,
    atRest: options.askEnabled !== true,
  });
}

export const OPENCODE_CAPABILITIES: CapabilityFlags = createOpencodeCapabilities();
