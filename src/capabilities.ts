import type { CapabilityFlags } from '@cremator/core';

const BASE = {
  mutateResult: true,
  rewriteHistory: false,
  rehydrateOnResume: false,
  atRest: true,
  liveTokens: true,
  log: true,
  appendRecords: true,
} as const;

export function createDshCapabilities(revertHistory = false): CapabilityFlags {
  return Object.freeze({ ...BASE, revertHistory });
}

export const DSH_CAPABILITIES: CapabilityFlags = createDshCapabilities();

export const DSH_FULL_SEAM_CAPABILITIES: CapabilityFlags = Object.freeze({
  ...BASE, rewriteHistory: true, rehydrateOnResume: true, revertHistory: true,
});
