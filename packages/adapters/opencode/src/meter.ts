
import { estimateContent } from '@cremator/core';
import type {
  ApiUsage, Meter, RequestPrefix, SessionSnapshot, UsageObservation,
} from '@cremator/core';

export interface OpencodeTokenReading {
  readonly kind: 'usage';
  readonly usage: ApiUsage;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

export type OpencodeTokenRead =
  | OpencodeTokenReading
  | { readonly kind: 'missing'; readonly reason: 'no-tokens' }
  | { readonly kind: 'invalid'; readonly reason: string };

export interface OpencodeUsageRow {
  readonly kind: 'usage';
  readonly messageId: string;
  readonly usage: ApiUsage;
  readonly reasoningTokens: number;
  readonly costUsd: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

export type OpencodeStepUsageRow =
  | OpencodeUsageRow
  | { readonly kind: 'missing'; readonly messageId: string; readonly reason: 'no-tokens' }
  | { readonly kind: 'invalid'; readonly messageId: string; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function costOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function tokenUsageOf(tokens: unknown): OpencodeTokenRead {
  if (tokens === undefined || tokens === null) return { kind: 'missing', reason: 'no-tokens' };
  if (!isRecord(tokens)) return { kind: 'invalid', reason: 'tokens is not an object' };
  const input = countOf(tokens['input']);
  const output = countOf(tokens['output']);
  if (input === null || output === null) {
    return { kind: 'invalid',
      reason: 'input and output must be non-negative safe integers' };
  }
  let reasoningTokens = 0;
  const reasoning = tokens['reasoning'];
  if (reasoning !== undefined && reasoning !== null) {
    const count = countOf(reasoning);
    if (count === null) {
      return { kind: 'invalid', reason: 'reasoning must be a non-negative safe integer' };
    }
    reasoningTokens = count;
  }
  const cache = tokens['cache'];
  if (cache === undefined || cache === null) {
    return { kind: 'usage', reasoningTokens,
      usage: { inputTokens: input, outputTokens: output, cachedInputTokens: null },
      cacheReadTokens: null, cacheWriteTokens: null };
  }
  if (!isRecord(cache)) return { kind: 'invalid', reason: 'cache is not an object' };
  const cacheRead = countOf(cache['read']);
  const cacheWrite = countOf(cache['write']);
  if (cacheRead === null || cacheWrite === null) {
    return { kind: 'invalid',
      reason: 'cache.read and cache.write must be non-negative safe integers' };
  }
  const cached = cacheRead + cacheWrite;
  return { kind: 'usage', reasoningTokens,
    usage: { inputTokens: input + cached, outputTokens: output, cachedInputTokens: cached },
    cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

export const ASK_STEP_REQUEST_KINDS: readonly string[] = Object.freeze(['ask', 'generate']);

export function stepRequestKindOf(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const read = (record: Readonly<Record<string, unknown>>): string | null => {
    for (const key of ['requestKind', 'request_kind', 'kind']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return null;
  };
  const direct = read(data);
  if (direct !== null) return direct;
  for (const key of ['native', 'request']) {
    const nested = data[key];
    if (isRecord(nested)) {
      const value = read(nested);
      if (value !== null) return value;
    }
  }
  return null;
}

export type OpencodeRequestKind = 'main' | 'ask' | 'unstated';

export function requestKindOf(data: unknown): OpencodeRequestKind {
  const kind = stepRequestKindOf(data);
  if (kind === null) return 'unstated';
  return ASK_STEP_REQUEST_KINDS.includes(kind) ? 'ask' : 'main';
}

export function isAskStepRequest(data: unknown): boolean {
  return requestKindOf(data) === 'ask';
}

export function stepEndedRow(data: unknown): OpencodeStepUsageRow | null {
  if (!isRecord(data)) return null;
  const messageId = data['assistantMessageID'];
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  const read = tokenUsageOf(data['tokens']);
  if (read.kind === 'usage') {
    return { kind: 'usage', messageId, usage: { ...read.usage },
      reasoningTokens: read.reasoningTokens, costUsd: costOf(data['cost']),
      cacheReadTokens: read.cacheReadTokens, cacheWriteTokens: read.cacheWriteTokens };
  }
  return read.kind === 'missing'
    ? { kind: 'missing', messageId, reason: read.reason }
    : { kind: 'invalid', messageId, reason: read.reason };
}

export function generateUsageRow(answer: unknown, askId: string): OpencodeUsageRow | null {
  if (!isRecord(answer)) return null;
  const declared = tokenUsageOf(answer['tokens']);
  const read = declared.kind === 'usage' ? declared : tokenUsageOf(answer['usage']);
  if (read.kind !== 'usage') return null;
  return {
    kind: 'usage', messageId: askId,
    usage: { ...read.usage }, reasoningTokens: read.reasoningTokens,
    costUsd: costOf(answer['cost']),
    cacheReadTokens: read.cacheReadTokens, cacheWriteTokens: read.cacheWriteTokens,
  };
}

export function usageObservation(
  row: OpencodeUsageRow, revision: string, estimatedInputTokens: number,
): UsageObservation {
  return {
    kind: 'usage',
    requestId: row.messageId,
    revision,
    estimatedInputTokens,
    usage: { ...row.usage },
  };
}

export function requestPrefixOf(
  context: { readonly system?: readonly unknown[]; readonly tools?: Readonly<Record<string, unknown>> },
): RequestPrefix | null {
  const system = Array.isArray(context.system) ? context.system : undefined;
  const tools = context.tools !== undefined && context.tools !== null
    ? Object.values(context.tools) : undefined;
  if (system === undefined && tools === undefined) return null;
  return {
    system: JSON.stringify(system ?? []),
    tools: tools ?? [],
  };
}

export function estimateRequestTokens(
  estimateMeter: Meter, snapshot: SessionSnapshot, prefix: RequestPrefix | null = null,
): number {
  return estimateContent(estimateMeter, snapshot, null, prefix).totalTokens;
}

export function estimateRequestSplit(
  estimateMeter: Meter, snapshot: SessionSnapshot, prefix: RequestPrefix | null = null,
): { readonly contentTokens: number; readonly prefixTokens: number; readonly totalTokens: number } {
  return estimateContent(estimateMeter, snapshot, null, prefix);
}
