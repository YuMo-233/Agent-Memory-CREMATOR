import { randomUUID } from 'node:crypto';
import { byteLengthOf } from '@cremator/core';

export interface TieredSpliceSession {
  readonly id: string;
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
  append?(
    type: string,
    data: unknown,
    options?: Record<string, unknown>,
  ): { readonly seq: number } | undefined;
}

export interface TieredSpliceInput {
  readonly session: TieredSpliceSession;
  readonly turn: number;
  readonly step: number;
  readonly tier: 't2' | 't3';
  readonly part?: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly shadowedSeqs: readonly number[];
  readonly capturedSurface: readonly number[];
  readonly replacementText: string;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: TieredSpliceSession) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface TieredSpliceByteFacts {
  readonly shadowedByteCount: number;
  readonly replacementByteCount: number;
  readonly supersededReplacementBytes: number;
  readonly byteUnit: 'utf8-content-text';
  readonly action: 'fold' | 'summary';
  readonly removalCount: number;
  readonly nonTextCount?: number;
  readonly legacySupersededCount?: number;
}

export type TieredSpliceOutcome =
  | {
      readonly ok: true;
      readonly priceSeq: number;
      readonly replacementSeq: number;
      readonly lastSeqBeforeBlock: number;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
      readonly compactionId?: string;
      readonly startSeq?: number;
      readonly summarySeq?: number;
      readonly endSeq?: number;
      readonly closeError?: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'empty-replacement'
        | 'aborted'
        | 'surface-changed'
        | 'no-shrink'
        | 'append-failed';
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
      readonly priceSeq?: number;
      readonly startSeq?: number;
      readonly summarySeq?: number;
      readonly detail?: string;
    };

export type TieredSpliceQuote =
  | {
      readonly ok: true;
      readonly replacementMessage: {
        readonly id: string;
        readonly role: 'user';
        readonly content: readonly { readonly type: 'text'; readonly text: string }[];
        readonly source:
          | { readonly kind: 'compact-checkpoint'; readonly compactionId: string;
              readonly plugin: 'cremator'; readonly form: 'fold' }
          | { readonly kind: 'cremator-summary'; readonly part: number };
        readonly racoonsBytes: TieredSpliceByteFacts;
      };
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
      readonly compactionId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'empty-replacement' | 'aborted' | 'surface-changed' | 'no-shrink';
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
    };

function spanIntact(live: readonly number[], captured: readonly number[], endSeq: number): boolean {
  const endIdx = captured.indexOf(endSeq);
  if (endIdx < 0 || live.length <= endIdx) return false;
  for (let index = 0; index <= endIdx; index += 1) {
    if (live[index] !== captured[index]) return false;
  }
  return true;
}

function charHeuristic(value: unknown): number {
  const serialized = JSON.stringify(value) ?? '';
  return Math.ceil(serialized.length / 4);
}

export function rowTokensOf(
  session: Pick<TieredSpliceSession, 'deriveEventMessage'>,
  estimateMessage: ((msg: unknown) => number) | undefined,
  event: unknown,
): number {
  if (typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function') {
    const pricedMessage = session.deriveEventMessage(event);
    if (pricedMessage === null || pricedMessage === undefined) return 0;
    return estimateMessage(withoutByteFacts(pricedMessage));
  }
  return charHeuristic(event);
}

export type FoldedChatCountSource = 'host-meter' | 'chars-over-four';

export interface FoldedChatCount {
  readonly tokens: number;
  readonly source: FoldedChatCountSource;
}

export function countFoldedChat(input: {
  readonly session: TieredSpliceSession;
  readonly estimateMessage: ((msg: unknown) => number) | undefined;
  readonly foldTokens: number;
  readonly keptSeqs: readonly number[];
}): FoldedChatCount {
  const { session, estimateMessage, foldTokens, keptSeqs } = input;
  const source: FoldedChatCountSource =
    typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function'
      ? 'host-meter'
      : 'chars-over-four';
  let tokens = foldTokens;
  for (const seq of keptSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    tokens += rowTokensOf(session, estimateMessage, event);
  }
  return { tokens, source };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function shadowedMessageOf(
  session: TieredSpliceSession,
  event: unknown,
): unknown {
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(event);
    if (isRecord(derived)) {
      const looksLikeMessage = Array.isArray(derived['content'])
        || typeof derived['content'] === 'string'
        || typeof derived['text'] === 'string'
        || typeof derived['role'] === 'string';
      if (looksLikeMessage) return derived;
    } else if (derived !== null && derived !== undefined) {
      return derived;
    }
  }
  if (!isRecord(event)) return null;
  const data = isRecord(event['data']) ? event['data'] : null;
  if (data !== null) {
    if (
      Array.isArray(data['content'])
      || typeof data['content'] === 'string'
      || isRecord(data['source'])
    ) return data;
    if (isRecord(data['message'])) return data['message'];
    if (event['type'] === 'user/message') return data;
  }
  return isRecord(event['message']) ? event['message'] : null;
}

function rowRecordsOf(event: unknown, message: unknown): readonly unknown[] {
  const records: unknown[] = [];
  if (isRecord(message)) records.push(message);
  if (isRecord(event)) {
    const data = isRecord(event['data']) ? event['data'] : null;
    if (data !== null) {
      records.push(data);
      if (isRecord(data['message'])) records.push(data['message']);
    }
    if (isRecord(event['message'])) records.push(event['message']);
  }
  return records;
}

function contentTextOf(message: unknown): {
  readonly text: string;
  readonly hasText: boolean;
} {
  if (!isRecord(message)) return { text: '', hasText: false };
  const content = message['content'];
  if (typeof content === 'string') return { text: content, hasText: true };
  let text = '';
  let hasText = false;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && typeof block['text'] === 'string') {
        text += block['text'];
        hasText = true;
      }
    }
  }
  if (hasText) return { text, hasText };
  return typeof message['text'] === 'string'
    ? { text: message['text'], hasText: true }
    : { text: '', hasText: false };
}

function withoutByteFacts(message: unknown): unknown {
  if (!isRecord(message) || !('racoonsBytes' in message)) return message;
  const copy = { ...message };
  delete copy['racoonsBytes'];
  return copy;
}

export function quoteTieredSpan(input: TieredSpliceInput): TieredSpliceQuote {
  if (input.replacementText.trim() === '') {
    return { ok: false, reason: 'empty-replacement' };
  }

  const { session, estimateMessage } = input;

  if (input.signal?.aborted) {
    return { ok: false, reason: 'aborted' };
  }
  if (!spanIntact(session.surface?.nodes ?? [], input.capturedSurface, input.endSeq)) {
    return { ok: false, reason: 'surface-changed' };
  }

  const compactionId = input.tier === 't2' ? randomUUID() : undefined;
  const pricedReplacementMessage = {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: input.replacementText }],
    source:
      input.tier === 't2' && compactionId !== undefined
        ? { kind: 'compact-checkpoint' as const, compactionId,
            plugin: 'cremator' as const, form: 'fold' as const }
        : { kind: 'cremator-summary' as const, part: input.part ?? 1 },
  };

  const useHostEstimator =
    typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function';

  let shadowedTokenCount = 0;
  let shadowedByteCount = 0;
  let supersededReplacementBytes = 0;
  let nonTextCount = 0;
  let legacySupersededCount = 0;
  for (const seq of input.shadowedSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    shadowedTokenCount += rowTokensOf(session, estimateMessage, event);

    const byteMessage = shadowedMessageOf(session, event);
    const text = contentTextOf(byteMessage);
    shadowedByteCount += text.hasText ? byteLengthOf(text.text) : 0;
    if (!text.hasText) nonTextCount += 1;

    const records = rowRecordsOf(event, byteMessage);
    const priorReplacement = records.some((record) => {
      const source = isRecord(record) && isRecord(record['source']) ? record['source'] : null;
      const kind = source?.['kind'];
      return kind === 'cremator-folded' || kind === 'cremator-summary'
        || (kind === 'compact-checkpoint' && source?.['plugin'] === 'cremator'
          && source?.['form'] === 'fold');
    });
    if (priorReplacement) {
      const stored = records
        .map(record => (isRecord(record) && isRecord(record['racoonsBytes'])
          ? record['racoonsBytes'] : null))
        .find(facts => facts !== null) ?? null;
      const storedReplacement = stored?.['replacementByteCount'];
      if (
        typeof storedReplacement === 'number'
        && Number.isFinite(storedReplacement)
        && storedReplacement >= 0
      ) {
        supersededReplacementBytes += storedReplacement;
      } else {
        supersededReplacementBytes += text.hasText ? byteLengthOf(text.text) : 0;
        legacySupersededCount += 1;
      }
    }
  }

  const replacementTokenCount = useHostEstimator
    ? estimateMessage!(pricedReplacementMessage)
    : charHeuristic(pricedReplacementMessage);

  const racoonsBytes: TieredSpliceByteFacts = {
    shadowedByteCount,
    replacementByteCount: byteLengthOf(input.replacementText),
    supersededReplacementBytes,
    byteUnit: 'utf8-content-text',
    action: input.tier === 't2' ? 'fold' : 'summary',
    removalCount: input.shadowedSeqs.length,
    ...(nonTextCount > 0 ? { nonTextCount } : {}),
    ...(legacySupersededCount > 0 ? { legacySupersededCount } : {}),
  };

  const replacementMessage = {
    ...pricedReplacementMessage,
    racoonsBytes,
  };

  if (!(replacementTokenCount < shadowedTokenCount)) {
    return {
      ok: false,
      reason: 'no-shrink',
      shadowedTokenCount,
      replacementTokenCount,
    };
  }

  return {
    ok: true,
    replacementMessage,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
    ...(compactionId === undefined ? {} : { compactionId }),
  };
}

const ownCompactionIds = new Set<string>();

export function isOwnCompactionEvent(event: unknown): boolean {
  if (!isRecord(event)) return false;
  const data = isRecord(event['data']) ? event['data'] : null;
  const id = data?.['compactionId'];
  return typeof id === 'string' && ownCompactionIds.has(id);
}

export async function spliceTieredSpan(input: TieredSpliceInput): Promise<TieredSpliceOutcome> {
  const quote = quoteTieredSpan(input);
  if (!quote.ok) return quote;
  return input.tier === 't2' ? spliceFold(input, quote) : spliceSummary(input, quote);
}

const FOLD_CARD_NAME = 'CREMATOR fold';

function foldNoticeText(items: number): string {
  return `Folded ${String(items)} earlier history items. Its compaction summary is `
    + 'the reconstructed history, not a model-written abstract.';
}

function appendFoldNotice(
  session: TieredSpliceSession,
  items: number,
  compactionId: string,
): void {
  const commandId = `cremator-fold-${compactionId}`;
  try {
    session.append!('command/run', { commandId, name: FOLD_CARD_NAME,
      source: { kind: 'user' } });
  } catch {
    return;
  }
  try {
    session.append!('command/done', { commandId, kind: 'success',
      text: foldNoticeText(items) });
  } catch {
  }
}

async function flushQuietly(input: TieredSpliceInput): Promise<void> {
  if (input.flush === undefined) return;
  try {
    await input.flush(input.session);
  } catch {
  }
}

async function spliceFold(
  input: TieredSpliceInput,
  quote: Extract<TieredSpliceQuote, { readonly ok: true }>,
): Promise<TieredSpliceOutcome> {
  const { session } = input;
  const {
    replacementMessage, shadowedTokenCount, replacementTokenCount, racoonsBytes, compactionId,
  } = quote;
  if (compactionId === undefined) {
    return { ok: false, reason: 'append-failed', detail: 'the fold has no compaction id' };
  }

  let startSeq = 0;
  let summarySeq = 0;
  let endSeq = 0;
  let closing = false;
  let replacementSeq = 0;
  ownCompactionIds.add(compactionId);
  try {
    const start = session.append!('compaction/start', {
      compactionId, turn: input.turn,
    });
    startSeq = start!.seq;

    const summary = session.append!('compaction/summary', {
      compactionId,
      summary: replacementMessage.content.map(block => ({ type: block.type, text: block.text })),
      shadowedRange: { start: input.startSeq, end: input.endSeq },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount,
      provider: 'cremator',
      model: 'none',
    });
    summarySeq = summary!.seq;

    const replacement = session.append!('user/message', replacementMessage, {
      surfaceOp: { op: 'replace', startSeq: input.startSeq, endSeq: input.endSeq },
      sourceEventSeqs: [startSeq, summarySeq, ...input.shadowedSeqs],
    });
    replacementSeq = replacement!.seq;

    closing = true;
    const end = session.append!('compaction/end', { compactionId, turn: input.turn });
    endSeq = end!.seq;
    closing = false;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (closing) {
      ownCompactionIds.delete(compactionId);
      return {
        ok: true,
        priceSeq: summarySeq,
        replacementSeq,
        lastSeqBeforeBlock: startSeq - 1,
        shadowedTokenCount,
        replacementTokenCount,
        racoonsBytes,
        compactionId,
        startSeq,
        summarySeq,
        closeError: detail,
      };
    }

    if (!closing && startSeq !== 0) {
      try {
        session.append!('compaction/end', {
          compactionId, turn: input.turn, error: detail,
        });
      } catch {
      }
    }
    ownCompactionIds.delete(compactionId);
    return {
      ok: false,
      reason: 'append-failed',
      shadowedTokenCount,
      replacementTokenCount,
      ...(startSeq === 0 ? {} : { startSeq }),
      ...(summarySeq === 0 ? {} : { summarySeq, priceSeq: summarySeq }),
      detail,
    };
  }

  ownCompactionIds.delete(compactionId);
  appendFoldNotice(session, input.shadowedSeqs.length, compactionId);
  await flushQuietly(input);

  return {
    ok: true,
    priceSeq: summarySeq,
    replacementSeq,
    lastSeqBeforeBlock: startSeq - 1,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
    compactionId,
    startSeq,
    summarySeq,
    ...(endSeq === 0
      ? { closeError: 'the compaction/end append refused; the start stays open' }
      : { endSeq }),
  };
}

async function spliceSummary(
  input: TieredSpliceInput,
  quote: Extract<TieredSpliceQuote, { readonly ok: true }>,
): Promise<TieredSpliceOutcome> {
  const { session } = input;
  const {
    replacementMessage, shadowedTokenCount, replacementTokenCount, racoonsBytes,
  } = quote;
  let priceSeq = 0;
  let priceLanded = false;
  let replacementSeq: number;
  try {
    const priceResult = session.append!('compaction/prune', {
      shadowedRange: { start: input.startSeq, end: input.endSeq },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount,
      racoonsBytes,
    });
    priceSeq = priceResult!.seq;
    priceLanded = true;

    const replacementResult = session.append!('user/message', replacementMessage, {
      surfaceOp: { op: 'replace', startSeq: input.startSeq, endSeq: input.endSeq },
      sourceEventSeqs: [...input.shadowedSeqs, priceSeq],
    });
    replacementSeq = replacementResult!.seq;
  } catch (err) {
    return {
      ok: false,
      reason: 'append-failed',
      shadowedTokenCount,
      replacementTokenCount,
      ...(priceLanded ? { priceSeq } : {}),
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  await flushQuietly(input);

  return {
    ok: true,
    priceSeq,
    replacementSeq,
    lastSeqBeforeBlock: priceSeq - 1,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
  };
}
