import type { ApiUsage } from '@cremator/core';

export interface DshUsageSource {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
}

export type DshUsageRead =
  | { readonly kind: 'usage'; readonly usage: ApiUsage }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid'; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function optionalCount(value: unknown): { readonly value: number | null; readonly invalid: boolean } {
  if (value === undefined || value === null) return { value: null, invalid: false };
  const count = countOf(value);
  return count === null ? { value: null, invalid: true } : { value: count, invalid: false };
}

export function readAssistantUsage(event: DshUsageSource): DshUsageRead | null {
  if (event.type !== 'assistant/message') return null;
  const data = isRecord(event.data) ? event.data : {};
  const raw = data['usage'];
  if (raw === undefined || raw === null) return { kind: 'missing' };
  if (!isRecord(raw)) return { kind: 'invalid', reason: 'usage is not an object' };
  const input = countOf(raw['inputTokens']);
  const output = countOf(raw['outputTokens']);
  if (input === null || output === null) {
    return { kind: 'invalid',
      reason: 'inputTokens and outputTokens must be non-negative safe integers' };
  }
  const cacheRead = optionalCount(raw['cacheReadTokens']);
  const cacheWrite = optionalCount(raw['cacheWriteTokens']);
  if (cacheRead.invalid || cacheWrite.invalid) {
    return { kind: 'invalid',
      reason: 'cacheReadTokens and cacheWriteTokens must be non-negative safe integers when present' };
  }
  const cacheTotal = (cacheRead.value ?? 0) + (cacheWrite.value ?? 0);
  return { kind: 'usage', usage: {
    inputTokens: input + cacheTotal,
    outputTokens: output,
    cachedInputTokens: cacheRead.value === null && cacheWrite.value === null
      ? null : cacheTotal,
  } };
}

export function usageRequestId(sessionId: string, seq: number): string {
  return `dsh:${sessionId}:usage:${String(seq)}`;
}
