import { byteLengthOf, sha256Sync, toBytes } from '@cremator/core';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolResultPart,
} from './host.js';
import { TIER_STATE_VERSION } from './mount-state.js';
import type {
  DurableTierAnchor, DurableTierSpanRecord, DurableTierState, DurableTierSummaryRecord,
} from './mount-state.js';
import { OPENCODE_ARGUMENTS_RECEIPT_FIELD } from './scope-apply.js';
import {
  isTierSyntheticMessage, tierFoldMessageId, tierSummaryMessageId,
} from './tier-config.js';

const RECEIPT_PREFIXES: readonly string[] = ['[not retained] ', '[racoons] kept '];
const RECEIPT_RECALL_MARKER = ' · necromancy ';

export function emptyTierState(): DurableTierState {
  return {
    version: TIER_STATE_VERSION,
    headAnchor: null,
    summaries: [],
    fold: null,
    trigger: {
      lastFireUsage: null,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
    },
    wirePerLocal: null,
    liveRevision: null,
    baselineScale: null,
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return sorted;
  }) ?? '';
}

export function messageContentHash(message: OpencodeMessage): string {
  return sha256Sync(toBytes(canonicalJson([message.role, message.content])));
}

export function allMessagesHaveIds(messages: readonly OpencodeMessage[]): boolean {
  return messages.every(message => stableMessageId(message) !== null);
}

export function stableMessageId(message: OpencodeMessage): string | null {
  if (typeof message.id === 'string' && message.id.length > 0) return message.id;
  if (message.role === 'tool') {
    const content = Array.isArray(message.content) ? message.content : [];
    const callIds: string[] = [];
    for (const part of content) {
      const id = part['id'];
      if (part.type === 'tool-result' && typeof id === 'string' && id.length > 0) {
        callIds.push(id);
      }
    }
    if (callIds.length > 0) return `tool:${callIds.join(',')}`;
  }
  return null;
}

export function makeTierAnchor(message: OpencodeMessage): DurableTierAnchor | null {
  const id = stableMessageId(message);
  if (id === null) return null;
  return { id, sha256: messageContentHash(message) };
}

function textHash(text: string): string {
  return sha256Sync(toBytes(text));
}

function textOfContent(message: OpencodeMessage): string {
  const content = Array.isArray(message.content) ? message.content : [];
  return content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

function receiptLineRecallId(text: string): string | null {
  const line = text.trim();
  if (!RECEIPT_PREFIXES.some(prefix => line.startsWith(prefix))) return null;
  if (/[\r\n\u2028\u2029]/u.test(line)) return null;
  const at = line.indexOf(RECEIPT_RECALL_MARKER);
  if (at < 0 || at !== line.lastIndexOf(RECEIPT_RECALL_MARKER)) return null;
  const id = line.slice(at + RECEIPT_RECALL_MARKER.length);
  return /^\S+$/u.test(id) ? id : null;
}

function messageRecallIdsOf(message: OpencodeMessage): readonly string[] {
  const content = Array.isArray(message.content) ? message.content : [];
  const ids: string[] = [];
  if (message.role === 'user' && content.length === 1) {
    const part = content[0];
    if (part !== undefined && part.type === 'text') {
      const text = part['text'];
      if (typeof text === 'string') {
        const id = receiptLineRecallId(text);
        if (id !== null) ids.push(id);
      }
    }
  }
  for (const part of content) {
    if (part.type !== 'tool-call') continue;
    const input = part['input'];
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue;
    const line = (input as Record<string, unknown>)[OPENCODE_ARGUMENTS_RECEIPT_FIELD];
    if (typeof line !== 'string') continue;
    const id = receiptLineRecallId(line);
    if (id !== null) ids.push(id);
  }
  return ids;
}

function foldMessageIdOf(record: DurableTierSpanRecord): string {
  return tierFoldMessageId(record.endAnchor.sha256);
}

function summaryMessageIdOf(record: DurableTierSummaryRecord): string {
  return tierSummaryMessageId(record.part, record.endAnchor.sha256);
}

function tierRecordMessage(
  id: string, text: string, kind: 'folded' | 'summary', part?: number,
): OpencodeMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    racoonsTier: {
      kind,
      sha256: textHash(text),
      ...(part === undefined ? {} : { part }),
    },
  };
}

export type TierReplayReason = 'message-ids-absent' | 'tier-anchor-moved' | 'invalid-span';

export interface TierReplayApplied {
  readonly ok: true;
  readonly applied: boolean;
  readonly messages: OpencodeMessage[];
}

export interface TierReplayRefused {
  readonly ok: false;
  readonly reason: TierReplayReason;
  readonly detail?: string;
}

export type TierReplayResult = TierReplayApplied | TierReplayRefused;

function refuse(reason: TierReplayReason, detail: string): TierReplayRefused {
  return { ok: false, reason, detail };
}

function findAnchorIndex(
  messages: readonly OpencodeMessage[], anchor: DurableTierAnchor, from: number,
): number {
  for (let index = from; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined || stableMessageId(message) !== anchor.id) continue;
    return messageContentHash(message) === anchor.sha256 ? index : -1;
  }
  return -1;
}

export function replayTierState(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
): TierReplayResult {
  if (!allMessagesHaveIds(messages)) {
    return refuse('message-ids-absent',
      'every raw message must carry a non-empty string id to anchor a tier record');
  }
  const records: readonly (DurableTierSpanRecord | DurableTierSummaryRecord)[] = [
    ...tiers.summaries,
    ...(tiers.fold === null ? [] : [tiers.fold]),
  ];
  if (records.length === 0) {
    return { ok: true, applied: false, messages: [...messages] };
  }
  const lead = messages[0]?.role === 'system' ? 1 : 0;
  const atHead = messages[lead];
  const headIsRecord = atHead !== undefined && isTierSyntheticMessage(atHead);
  if (!headIsRecord && tiers.headAnchor !== null) {
    const headIndex = findAnchorIndex(messages, tiers.headAnchor, 0);
    if (headIndex !== lead) {
      return refuse('tier-anchor-moved',
        `the chain head ${tiers.headAnchor.id} is not at index ${String(lead)}`);
    }
  }
  const out: OpencodeMessage[] = messages.slice(0, lead);
  let cursor = lead;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const expectedId = index < tiers.summaries.length
      ? summaryMessageIdOf(record as DurableTierSummaryRecord)
      : foldMessageIdOf(record);
    const atCursor = messages[cursor];
    if (atCursor === undefined) {
      return refuse('tier-anchor-moved', 'the raw array ended before the tier chain');
    }
    if (isTierSyntheticMessage(atCursor)) {
      if (atCursor.id === expectedId && textOfContent(atCursor) === record.text) {
        out.push(atCursor);
        cursor += 1;
        continue;
      }
      return refuse('tier-anchor-moved',
        `the chain head carries a different tier record (${String(atCursor.id)})`);
    }
    if (stableMessageId(atCursor) !== record.startAnchor.id
      || messageContentHash(atCursor) !== record.startAnchor.sha256) {
      return refuse('tier-anchor-moved',
        `the span start ${record.startAnchor.id} is not at index ${String(cursor)}`);
    }
    const endIndex = findAnchorIndex(messages, record.endAnchor, cursor + 1);
    if (endIndex < 0) {
      return refuse('tier-anchor-moved',
        `the span end ${record.endAnchor.id} was not found after the start`);
    }
    if (endIndex - cursor !== record.shadowedCount) {
      return refuse('invalid-span',
        `the span has ${String(endIndex - cursor)} raw messages, `
        + `the record states ${String(record.shadowedCount)}`);
    }
    out.push(index < tiers.summaries.length
      ? tierRecordMessage(expectedId, record.text, 'summary',
        (record as DurableTierSummaryRecord).part)
      : tierRecordMessage(expectedId, record.text, 'folded'));
    cursor = endIndex;
  }
  out.push(...messages.slice(cursor));
  return { ok: true, applied: true, messages: out };
}

interface TierLayout {
  readonly lead: number;
  readonly tailStart: number;
}

function tierLayoutOf(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
): TierLayout | null {
  const lead = messages[0]?.role === 'system' ? 1 : 0;
  for (let index = 0; index < tiers.summaries.length; index += 1) {
    const record = tiers.summaries[index];
    if (record === undefined) return null;
    const at = messages[lead + index];
    if (at === undefined || stableMessageId(at) !== summaryMessageIdOf(record)
      || textOfContent(at) !== record.text) {
      return null;
    }
  }
  const fold = tiers.fold;
  if (fold !== null) {
    const at = messages[lead + tiers.summaries.length];
    if (at === undefined || stableMessageId(at) !== foldMessageIdOf(fold)
      || textOfContent(at) !== fold.text) {
      return null;
    }
  }
  const recordCount = tiers.summaries.length + (fold === null ? 0 : 1);
  return { lead, tailStart: lead + recordCount };
}

interface RecordedSpan {
  readonly startAnchor: DurableTierAnchor;
  readonly endAnchor: DurableTierAnchor;
  readonly shadowedCount: number;
  readonly removalCount: number;
  readonly shadowedByteCount: number;
  readonly recallIds: readonly string[];
}

function isToolResultPart(part: OpencodeContentPart): part is OpencodeToolResultPart {
  return part.type === 'tool-result';
}

function isStructuredValue(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function resultTextBytes(value: unknown): number {
  return byteLengthOf(typeof value === 'string' ? value : String(value));
}

function toolResultBytes(part: OpencodeToolResultPart): number {
  const value = part.result.value;
  if (part.result.type === 'text') return resultTextBytes(value);
  if (part.result.type === 'json') return byteLengthOf(JSON.stringify(value) ?? '');
  if (part.result.type === 'error') {
    if (typeof value === 'string') return byteLengthOf(value);
    return isStructuredValue(value)
      ? byteLengthOf(JSON.stringify(value) ?? '')
      : resultTextBytes(value);
  }
  if (part.result.type === 'content' && Array.isArray(value)) {
    let bytes = 0;
    for (const entry of value) {
      if (entry.type === 'text') bytes += byteLengthOf(entry.text);
    }
    return bytes;
  }
  return byteLengthOf(JSON.stringify(value) ?? '');
}

function messageContentBytes(message: OpencodeMessage): number {
  const content = Array.isArray(message.content) ? message.content : [];
  let bytes = 0;
  for (const part of content) {
    if (isToolResultPart(part)) {
      bytes += toolResultBytes(part);
      continue;
    }
    if (part.type === 'tool-call') {
      bytes += byteLengthOf(JSON.stringify(part['input']) ?? '');
      continue;
    }
    const text = part['text'];
    if (typeof text === 'string') bytes += byteLengthOf(text);
  }
  return bytes;
}

function recordedSpanOf(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
  layout: TierLayout, cutIndex: number,
): RecordedSpan | null {
  if (!Number.isSafeInteger(cutIndex)) return null;
  if (cutIndex < layout.tailStart || cutIndex >= messages.length) return null;
  const priorFold = tiers.fold;
  const shadowedCount = (priorFold === null ? 0 : priorFold.shadowedCount)
    + (cutIndex - layout.tailStart);
  if (shadowedCount < 1) return null;
  const firstShadowed = messages[layout.tailStart];
  const firstKept = messages[cutIndex];
  if (firstKept === undefined) return null;
  const startAnchor = priorFold !== null
    ? priorFold.startAnchor
    : (firstShadowed === undefined ? null : makeTierAnchor(firstShadowed));
  if (startAnchor === null) return null;
  const endAnchor = makeTierAnchor(firstKept);
  if (endAnchor === null) return null;
  const recallIds = new Set<string>(priorFold?.recallIds ?? []);
  let shadowedByteCount = priorFold === null ? 0 : byteLengthOf(priorFold.text);
  for (let index = layout.tailStart; index < cutIndex; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    shadowedByteCount += messageContentBytes(message);
    for (const id of messageRecallIdsOf(message)) recallIds.add(id);
  }
  return {
    startAnchor, endAnchor, shadowedCount,
    removalCount: cutIndex - layout.tailStart,
    shadowedByteCount,
    recallIds: [...recallIds],
  };
}

function byteFactsOf(
  text: string,
  priorFold: DurableTierSpanRecord | null,
  action: 'fold' | 'summary',
): Pick<DurableTierSpanRecord,
  'replacementByteCount' | 'supersededReplacementBytes' | 'byteUnit' | 'action'> {
  return {
    replacementByteCount: byteLengthOf(text),
    supersededReplacementBytes: priorFold === null ? 0 : byteLengthOf(priorFold.text),
    byteUnit: 'utf8-content-text',
    action,
  };
}

export function recordT2Fold(
  messages: readonly OpencodeMessage[],
  tiers: DurableTierState,
  cutIndex: number,
  text: string,
  expectedStartIndex?: number,
): DurableTierState | null {
  if (text.length === 0) return null;
  const layout = tierLayoutOf(messages, tiers);
  if (layout === null) return null;
  if (expectedStartIndex !== undefined
    && expectedStartIndex !== layout.lead + tiers.summaries.length) return null;
  const span = recordedSpanOf(messages, tiers, layout, cutIndex);
  if (span === null) return null;
  return {
    ...tiers,
    headAnchor: tiers.summaries[0]?.startAnchor ?? span.startAnchor,
    fold: { text, ...span, ...byteFactsOf(text, tiers.fold, 'fold') },
  };
}

export function recordT3Summary(
  messages: readonly OpencodeMessage[],
  tiers: DurableTierState,
  cutIndex: number,
  part: number,
  text: string,
  expectedStartIndex?: number,
): DurableTierState | null {
  if (text.length === 0 || !Number.isSafeInteger(part)
    || part !== tiers.summaries.length + 1) {
    return null;
  }
  const layout = tierLayoutOf(messages, tiers);
  if (layout === null) return null;
  if (expectedStartIndex !== undefined
    && expectedStartIndex !== layout.lead + tiers.summaries.length) return null;
  const span = recordedSpanOf(messages, tiers, layout, cutIndex);
  if (span === null) return null;
  const record: DurableTierSummaryRecord = {
    part, text, ...span, ...byteFactsOf(text, tiers.fold, 'summary'),
  };
  return {
    ...tiers,
    headAnchor: tiers.summaries[0]?.startAnchor ?? span.startAnchor,
    summaries: [...tiers.summaries, record],
    fold: null,
  };
}
