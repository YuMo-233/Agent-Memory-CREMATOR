
import {
  complementByteRanges, revertBytes, sha256Sync, toBytes,
} from '@cremator/core';
import type {
  ApplyRequest, ArchiveRecord, ByteRange, NodeId, RecallId, RenderedRecord, ValidatedRevert,
} from '@cremator/core';
import { opencodeIsErrorResult } from './host.js';
import type {
  OpencodeMessage, OpencodeToolResultPart, OpencodeToolResultValue,
} from './host.js';
import {
  deriveOpencodeSnapshot, opencodeMessageKey, opencodeMessageNodeId, opencodePartNodeId,
  opencodeToolNodeId, OPENCODE_RECORD_ID_FIELD, OPENCODE_RECORD_PREFIX,
} from './snapshot.js';
import { OPENCODE_RECALL_TOOL_NAME } from './tools.js';

export const OPENCODE_RECEIPT_OF_FIELD = 'racoonsReceiptOf';

export const OPENCODE_FORGOTTEN_NODE_FIELD = 'racoonsForgottenNodeId';

export const OPENCODE_RECEIPT_PASS_COMMAND = 'pass';

const RECEIPT_RECALL_MARKER = ' · necromancy ';

const RECEIPT_LINE_PREFIX = '[not retained] ';

const RECALL_ID_PREFIX = 'recall:sha256:';

const SHA256_ID_PREFIX = 'sha256:';
const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function opencodeReceiptPassSegment(passId: string): string {
  return ` · ${OPENCODE_RECEIPT_PASS_COMMAND} ${passId}`;
}

function recallIdOfReceiptLine(text: string): string | null {
  const at = text.lastIndexOf(RECEIPT_RECALL_MARKER);
  if (at < 0) return null;
  const recallId = text.slice(at + RECEIPT_RECALL_MARKER.length);
  return /^\S+$/u.test(recallId) ? recallId : null;
}

export function opencodeReceiptTextWithPass(text: string, passId: string): string | null {
  const recallId = recallIdOfReceiptLine(text);
  if (recallId === null) return null;
  const at = text.lastIndexOf(RECEIPT_RECALL_MARKER);
  return `${text.slice(0, at)}${opencodeReceiptPassSegment(passId)}${text.slice(at)}`;
}

const RECEIPT_PASS_MARKERS = /·\s*pass(?=\s|$)/gu;
const RECEIPT_PASS_TRAILING = /(?:^|\s)·\s*pass\s+(\S+)\s*$/u;

type ReceiptPass =
  | { readonly status: 'named'; readonly passId: string }
  | { readonly status: 'absent' }
  | { readonly status: 'malformed' };

function receiptPassOfLine(text: string): ReceiptPass {
  const recallAt = text.lastIndexOf(RECEIPT_RECALL_MARKER);
  if (recallAt < 0) return { status: 'malformed' };
  const head = text.slice(0, recallAt);
  const markers = head.match(RECEIPT_PASS_MARKERS);
  if (markers === null) return { status: 'absent' };
  if (markers.length > 1) return { status: 'malformed' };
  const trailing = RECEIPT_PASS_TRAILING.exec(head);
  if (trailing === null || trailing[1] === undefined) return { status: 'malformed' };
  return { status: 'named', passId: trailing[1] };
}

function isReceiptLineText(text: string): boolean {
  if (!text.startsWith(RECEIPT_LINE_PREFIX)) return false;
  if (/[\r\n\u2028\u2029]/u.test(text)) return false;
  const at = text.indexOf(RECEIPT_RECALL_MARKER);
  if (at < 0 || at !== text.lastIndexOf(RECEIPT_RECALL_MARKER)) return false;
  return recallIdOfReceiptLine(text) !== null;
}

function pinnedReceiptText(text: string, passId: string): string | null {
  const parsed = receiptPassOfLine(text);
  if (parsed.status === 'named') return text;
  if (parsed.status === 'malformed') return null;
  return opencodeReceiptTextWithPass(text, passId);
}

function recallHexOf(id: string): string | null {
  if (SHA256_HEX.test(id)) return id;
  if (id.startsWith(RECALL_ID_PREFIX)) {
    const hex = id.slice(RECALL_ID_PREFIX.length);
    return SHA256_HEX.test(hex) ? hex : null;
  }
  if (id.startsWith(SHA256_ID_PREFIX)) {
    const hex = id.slice(SHA256_ID_PREFIX.length);
    return SHA256_HEX.test(hex) ? hex : null;
  }
  return null;
}

function restorationsIn(
  messages: readonly OpencodeMessage[], sessionId: string,
): ReadonlyMap<string, string> {
  const restored = new Map<string, string>();
  for (const message of messages) {
    for (const part of contentOf(message)) {
      if (!isToolCallPart(part) || part.name !== OPENCODE_RECALL_TOOL_NAME) continue;
      const input = part['input'];
      const stated = isRecord(input) ? input['id'] : undefined;
      if (typeof stated !== 'string') continue;
      const hex = recallHexOf(stated);
      if (hex === null) continue;
      restored.set(`${RECALL_ID_PREFIX}${hex}`, opencodeToolNodeId(sessionId, part.id));
    }
  }
  return restored;
}

function restoreEpochOf(
  recallId: string, forgottenNodeId: string,
  restorations: ReadonlyMap<string, string>, nodeIds: readonly string[],
): { readonly restoreNodeId: string; readonly postRestore: boolean } | null {
  const restoreNodeId = restorations.get(recallId);
  if (restoreNodeId === undefined) return null;
  const restoreAt = nodeIds.indexOf(restoreNodeId);
  return {
    restoreNodeId,
    postRestore: restoreAt >= 0 && nodeIds.indexOf(forgottenNodeId) > restoreAt,
  };
}

function stableReceiptPass(
  recallId: string, noteId: string, forgottenNodeId: string | null, passId: string,
  index: OpencodeAppliedPlanIndex, restoreNodeId: string | null,
  nodeIds: readonly string[],
): string {
  const restoreAt = restoreNodeId === null ? -1 : nodeIds.indexOf(restoreNodeId);
  const forgottenAt = forgottenNodeId === null ? -1 : nodeIds.indexOf(forgottenNodeId);
  const postRestore = restoreAt >= 0 && forgottenAt > restoreAt;
  let earliest: string | null = null;
  let afterRestore: string | null = null;
  for (const plan of index.values()) {
    if (!planAppliedRecall(plan, recallId, noteId)) continue;
    if (earliest === null) earliest = plan.intentId;
    if (postRestore && afterRestore === null && forgottenNodeId !== null
      && (plan.forgotten ?? []).includes(forgottenNodeId)) {
      afterRestore = plan.intentId;
    }
  }
  if (!postRestore) return earliest ?? passId;
  return afterRestore ?? passId;
}

function planAppliedRecall(
  plan: OpencodeAppliedPlan, recallId: string, noteId: string,
): boolean {
  if (plan.recalls !== undefined) return plan.recalls.includes(recallId);
  return plan.receipts.includes(noteId);
}

interface ExistingReceipt {
  readonly message: OpencodeMessage;
  readonly text: string;
}

function existingReceiptsByRecall(
  messages: readonly OpencodeMessage[], intentId: string,
): ReadonlyMap<string, ExistingReceipt> {
  const own = `${OPENCODE_RECORD_PREFIX}${intentId}:`;
  const found = new Map<string, ExistingReceipt>();
  for (const message of messages) {
    const recordId = recordIdOf(message);
    if (recordId !== null && recordId.startsWith(own)) continue;
    const recallId = receiptRecallIdOfMessage(message);
    if (recallId === null || found.has(recallId)) continue;
    found.set(recallId, { message, text: receiptTextOf(message) });
  }
  return found;
}

function firstPersistedReceiptText(
  index: OpencodeAppliedPlanIndex, recallId: string, noteId: string,
  forgottenNodeId: string | null, postRestore: boolean,
): string | null {
  for (const plan of index.values()) {
    if (!planAppliedRecall(plan, recallId, noteId)) continue;
    if (postRestore && (forgottenNodeId === null
      || !(plan.forgotten ?? []).includes(forgottenNodeId))) continue;
    const text = plan.receiptTexts?.get(recallId);
    if (text === undefined || receiptPassOfLine(text).status === 'malformed') return null;
    return text;
  }
  return null;
}

export interface OpencodeAppliedPlan {
  readonly intentId: string;
  readonly planSha256: string;
  readonly cutIndex: number;
  readonly survivors: readonly string[];
  readonly receipts: readonly string[];
  readonly recalls?: readonly string[];
  readonly forgotten?: readonly string[];
  readonly restores?: readonly string[];
  readonly receiptTexts?: ReadonlyMap<string, string>;
  readonly partial?: readonly string[];
}

export type OpencodeAppliedPlanIndex = ReadonlyMap<string, OpencodeAppliedPlan>;

export type OpencodeDerivationCode =
  | 'plan-sha-mismatch'
  | 'stale-revision'
  | 'node-missing'
  | 'tool-pair-split'
  | 'unknown-part-shape'
  | 'system-head'
  | 'intent-conflict'
  | 'reasoning-loss'
  | 'error-result-retained'
  | 'contained-in-live-result'
  | 'partial-keep-non-text'
  | 'partial-keep-unrepresentable'
  | 'partial-keep-unusable';

export interface OpencodeDerivedArray {
  readonly status: 'staged';
  readonly messages: readonly OpencodeMessage[];
  readonly receiptTexts?: ReadonlyMap<string, string>;
  readonly restores?: readonly string[];
}

export interface OpencodeDerivationRefusal {
  readonly status: 'refused';
  readonly reason: 'stale-revision' | 'unsupported' | 'host-error';
  readonly code: OpencodeDerivationCode;
  readonly detail: string;
  readonly cleanup?: readonly OpencodeMessage[];
}

export type OpencodeDerivation = OpencodeDerivedArray | OpencodeDerivationRefusal;

export interface NodeLocation {
  readonly nodeId: string;
  readonly entryIndex: number;
  readonly kind: 'entry' | 'declaration' | 'part' | 'unit';
  readonly parts: readonly { readonly entryIndex: number; readonly partIndex: number }[];
}

function refuse(
  reason: OpencodeDerivationRefusal['reason'], code: OpencodeDerivationCode, detail: string,
  cleanup?: readonly OpencodeMessage[],
): OpencodeDerivationRefusal {
  return cleanup === undefined
    ? { status: 'refused', reason, code, detail }
    : { status: 'refused', reason, code, detail, cleanup };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function contentOf(message: OpencodeMessage): readonly unknown[] {
  return Array.isArray(message.content) ? message.content : [];
}

function isToolCallPart(part: unknown): part is { readonly type: 'tool-call';
  readonly id: string; readonly name: string; readonly input?: unknown } {
  return isRecord(part) && part['type'] === 'tool-call'
    && typeof part['id'] === 'string' && part['id'].length > 0
    && typeof part['name'] === 'string';
}

function isToolResultPart(part: unknown): part is OpencodeToolResultPart {
  return isRecord(part) && part['type'] === 'tool-result'
    && typeof part['id'] === 'string' && part['id'].length > 0
    && typeof part['name'] === 'string'
    && isRecord(part['result'])
    && typeof (part['result'] as Record<string, unknown>)['type'] === 'string';
}

function isTextPart(part: unknown): part is { readonly type: 'text'; readonly text: string } {
  return isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string';
}

function isReasoningPart(part: unknown): part is { readonly type: 'reasoning';
  readonly text: string } {
  return isRecord(part) && part['type'] === 'reasoning' && typeof part['text'] === 'string';
}

function isMessagePart(part: unknown): boolean {
  return isTextPart(part) || isReasoningPart(part);
}

interface ReasoningSite {
  readonly entryIndex: number;
  readonly partIndex: number;
  readonly text: string;
  readonly part: unknown;
}

function reasoningSites(messages: readonly OpencodeMessage[]): readonly ReasoningSite[] {
  const sites: ReasoningSite[] = [];
  messages.forEach((message, entryIndex) => {
    contentOf(message).forEach((part, partIndex) => {
      if (isReasoningPart(part)) sites.push({ entryIndex, partIndex, text: part.text, part });
    });
  });
  return sites;
}

function reasoningMismatch(
  expected: readonly ReasoningSite[], derived: readonly ReasoningSite[],
): string | null {
  const common = Math.min(expected.length, derived.length);
  for (let index = 0; index < common; index += 1) {
    const before = expected[index];
    const after = derived[index];
    if (before === undefined || after === undefined) break;
    if (before.part !== after.part) {
      return `reasoning part ${String(index)} is not the input's part: `
        + `${JSON.stringify(before.text.slice(0, 40))} became `
        + `${JSON.stringify(after.text.slice(0, 40))}`;
    }
  }
  if (expected.length !== derived.length) {
    return `the derived array carries ${String(derived.length)} reasoning part(s) where the input `
      + `keeps ${String(expected.length)}`;
  }
  return null;
}

function recordIdOf(message: OpencodeMessage): string | null {
  const value = message[OPENCODE_RECORD_ID_FIELD];
  if (typeof value === 'string' && value.startsWith(OPENCODE_RECORD_PREFIX)) return value;
  const id = message.id;
  return typeof id === 'string' && id.startsWith(OPENCODE_RECORD_PREFIX) ? id : null;
}

export function opencodeReceiptEntryId(intentId: string, index: number): string {
  return `${OPENCODE_RECORD_PREFIX}${intentId}:${String(index)}`;
}

interface CallSite { readonly entryIndex: number; readonly partIndex: number;
  readonly part: { readonly id: string; readonly name: string } }
interface ResultSite { readonly entryIndex: number; readonly partIndex: number;
  readonly part: OpencodeToolResultPart }

function buildSites(messages: readonly OpencodeMessage[]): {
  calls: Map<string, CallSite[]>;
  results: Map<string, ResultSite[]>;
} {
  const calls = new Map<string, CallSite[]>();
  const results = new Map<string, ResultSite[]>();
  messages.forEach((message, entryIndex) => {
    contentOf(message).forEach((part, partIndex) => {
      if (isToolCallPart(part)) {
        const list = calls.get(part.id) ?? [];
        list.push({ entryIndex, partIndex, part });
        calls.set(part.id, list);
      }
      if (isToolResultPart(part)) {
        const list = results.get(part.id) ?? [];
        list.push({ entryIndex, partIndex, part });
        results.set(part.id, list);
      }
    });
  });
  return { calls, results };
}

const HOST_EMPTY_TOOL_OUTPUT = '(no tool output)';

export function opencodeResultText(part: OpencodeToolResultPart): string {
  const value = part.result.value;
  const normalized = part.providerExecuted !== true;
  if (part.result.type === 'text') {
    if (typeof value === 'string') {
      return normalized && value === '' ? HOST_EMPTY_TOOL_OUTPUT : value;
    }
    return String(value);
  }
  if (part.result.type === 'json') {
    return JSON.stringify(value) ?? '';
  }
  if (part.result.type === 'error') {
    if (typeof value === 'string') {
      return normalized && value === '' ? HOST_EMPTY_TOOL_OUTPUT : value;
    }
    return isStructuredValue(value) ? JSON.stringify(value) ?? '' : String(value);
  }
  if (part.result.type === 'content' && Array.isArray(value)) {
    const survives = value.some(entry =>
      !(isRecord(entry) && entry['type'] === 'text' && entry['text'] === ''));
    if (!survives) return normalized ? HOST_EMPTY_TOOL_OUTPUT : '';
    const texts: string[] = [];
    for (const entry of value) {
      if (isRecord(entry) && entry['type'] === 'text'
        && typeof entry['text'] === 'string' && entry['text'] !== '') {
        texts.push(entry['text']);
      }
    }
    return texts.join('\n');
  }
  return JSON.stringify(value) ?? '';
}

function isStructuredValue(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

export interface OpencodeTextPayload {
  readonly text: string;
  readonly encoding: 'text' | 'content';
}

export function opencodeTextPayload(part: OpencodeToolResultPart): OpencodeTextPayload | null {
  if (part.result.type === 'text') {
    const value = part.result.value;
    return typeof value === 'string' && value.length > 0
      ? { text: value, encoding: 'text' } : null;
  }
  if (part.result.type !== 'content' || !Array.isArray(part.result.value)) return null;
  const entries = part.result.value;
  if (entries.length === 0) return null;
  let survives = false;
  for (const entry of entries) {
    if (!isRecord(entry) || entry['type'] !== 'text' || typeof entry['text'] !== 'string') return null;
    if (entry['text'] !== '') survives = true;
  }
  return survives ? { text: opencodeResultText(part), encoding: 'content' } : null;
}

function withResultText(
  part: OpencodeToolResultPart, payload: OpencodeTextPayload,
): OpencodeToolResultPart {
  const result: OpencodeToolResultValue = payload.encoding === 'text'
    ? { type: 'text', value: payload.text }
    : { type: 'content', value: [{ type: 'text', text: payload.text }] };
  return { ...part, result };
}

export interface OpencodePartialKeep {
  readonly nodeId: NodeId;
  readonly recallId: RecallId;
  readonly sourceBytes: Uint8Array;
  readonly removedRanges: readonly ByteRange[];
  readonly keptRanges: readonly ByteRange[];
}

export type OpencodePartialKeepSet =
  | {
      readonly status: 'derived';
      readonly keeps: ReadonlyMap<NodeId, OpencodePartialKeep>;
      readonly archived: ReadonlySet<NodeId>;
    }
  | {
      readonly status: 'invalid';
      readonly code: OpencodeDerivationCode;
      readonly detail: string;
    };

export function opencodePartialKeeps(
  archives: readonly ArchiveRecord[],
): OpencodePartialKeepSet {
  const keeps = new Map<NodeId, OpencodePartialKeep>();
  const archived = new Set<NodeId>();
  for (const archive of archives) {
    if (archive.operationKind !== 'verdict') continue;
    if (archive.recall.parts.length === 0) {
      return { status: 'invalid', code: 'partial-keep-unusable',
        detail: `the verdict archive of removal ${archive.removalId} names no source part` };
    }
    const namedByThisArchive = new Set<NodeId>();
    for (const part of archive.recall.parts) {
      const nodeId = part.source.nodeId;
      if (namedByThisArchive.has(nodeId)) {
        return { status: 'invalid', code: 'partial-keep-unusable',
          detail: `one verdict archive names ${nodeId} more than once` };
      }
      namedByThisArchive.add(nodeId);
      if (archived.has(nodeId)) {
        return { status: 'invalid', code: 'partial-keep-unusable',
          detail: `two verdict archives name ${nodeId}` };
      }
      archived.add(nodeId);
      const bytes = new Uint8Array(part.bytes);
      if (bytes.length !== part.source.byteLength || sha256Sync(bytes) !== part.source.sha256) {
        return { status: 'invalid', code: 'partial-keep-unusable',
          detail: `the archived body of ${nodeId} differs from its source` };
      }
      const removedRanges: ByteRange[] = [];
      for (const span of part.removedRanges) {
        const { startByte, endByteExclusive } = span.range;
        if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByteExclusive)
          || startByte < 0 || endByteExclusive <= startByte || endByteExclusive > bytes.length) {
          return { status: 'invalid', code: 'partial-keep-unusable',
            detail: `an archived range of ${nodeId} is out of bounds` };
        }
        if (sha256Sync(bytes.slice(startByte, endByteExclusive)) !== span.sha256) {
          return { status: 'invalid', code: 'partial-keep-unusable',
            detail: `an archived removed range of ${nodeId} differs from its hash` };
        }
        removedRanges.push({ startByte, endByteExclusive });
      }
      if (removedRanges.length === 0) {
        return { status: 'invalid', code: 'partial-keep-unusable',
          detail: `the verdict archive of ${nodeId} names no dropped range; a whole keep is `
            + 'not a removal' };
      }
      let keptRanges: readonly ByteRange[];
      try {
        keptRanges = complementByteRanges(bytes.length, removedRanges);
      } catch {
        return { status: 'invalid', code: 'partial-keep-unusable',
          detail: `the archived ranges of ${nodeId} are unordered, overlapping or out of bounds` };
      }
      if (keptRanges.length === 0) continue;
      keeps.set(nodeId, {
        nodeId, recallId: archive.recall.id, sourceBytes: bytes, removedRanges, keptRanges,
      });
    }
  }
  return { status: 'derived', keeps, archived };
}

interface ByteInterval {
  readonly start: number;
  readonly end: number;
}

interface ArchivedText {
  readonly sourceText: string;
  readonly region: ByteInterval;
  readonly decode: (fragment: Uint8Array) => string;
}

type PartialKeepText =
  | { readonly status: 'ok'; readonly text: string; readonly sourceText: string }
  | {
      readonly status: 'refused';
      readonly code: 'partial-keep-non-text' | 'partial-keep-unrepresentable';
      readonly detail: string;
    };

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return -1;
  outer: for (let start = from; start + needle.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return start;
  }
  return -1;
}

function matchesAt(haystack: Uint8Array, need: Uint8Array, at: number): boolean {
  if (at < 0 || at + need.length > haystack.length) return false;
  for (let offset = 0; offset < need.length; offset += 1) {
    if (haystack[at + offset] !== need[offset]) return false;
  }
  return true;
}

function envelopeResultOf(body: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (!Object.hasOwn(parsed, 'input') || !Object.hasOwn(parsed, 'name')
    || !Object.hasOwn(parsed, 'result') || typeof parsed['name'] !== 'string') {
    return undefined;
  }
  return parsed['result'];
}

function fragmentText(fragment: Uint8Array, decode: ArchivedText['decode']): string | null {
  try {
    return decode(fragment);
  } catch {
    return null;
  }
}

function regionPiece(range: ByteRange, region: ByteInterval): ByteInterval | null | 'straddle' {
  const start = Math.max(range.startByte, region.start);
  const end = Math.min(range.endByteExclusive, region.end);
  if (end <= start) {
    const outside = range.endByteExclusive <= region.start || range.startByte >= region.end;
    return outside ? null : 'straddle';
  }
  const straddles = range.startByte < region.start || range.endByteExclusive > region.end;
  return straddles ? 'straddle' : { start, end };
}

function wholeLinePartition(original: string, kept: string, dropped: string): boolean {
  const lines = original.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  let keptAt = 0;
  let droppedAt = 0;
  for (const line of lines) {
    if (kept.startsWith(line, keptAt)) { keptAt += line.length; continue; }
    if (dropped.startsWith(line, droppedAt)) { droppedAt += line.length; continue; }
    return false;
  }
  return keptAt === kept.length && droppedAt === dropped.length
    && (kept.length > 0 || dropped.length > 0);
}

type ArchivedBody =
  | { readonly status: 'plain' }
  | { readonly status: 'text'; readonly archived: ArchivedText }
  | {
      readonly status: 'refused';
      readonly code: 'partial-keep-non-text' | 'partial-keep-unrepresentable';
      readonly detail: string;
    };

function archivedTextOf(keep: OpencodePartialKeep): ArchivedBody {
  let body: string;
  try {
    body = strictDecoder.decode(keep.sourceBytes);
  } catch {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the archived body is not UTF-8 text' };
  }
  const result = envelopeResultOf(body);
  if (result === undefined) {
    return { status: 'plain' };
  }
  if (!isRecord(result) || result['type'] !== 'text' || typeof result['value'] !== 'string') {
    return { status: 'refused', code: 'partial-keep-non-text',
      detail: 'the archived envelope carries a result this host cannot re-emit as text' };
  }
  const quoted = toBytes(JSON.stringify(result['value']));
  const resultJson = toBytes(JSON.stringify(result));
  const resultKey = toBytes('"result":');
  const resultAt = keep.sourceBytes.length - 1 - resultJson.length;
  if (keep.sourceBytes[keep.sourceBytes.length - 1] !== 0x7d
    || !matchesAt(keep.sourceBytes, resultJson, resultAt)
    || !matchesAt(keep.sourceBytes, resultKey, resultAt - resultKey.length)) {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the archived envelope does not hold its result as its last member' };
  }
  const valueKey = toBytes('"value":');
  const valueAt = indexOfBytes(keep.sourceBytes, valueKey, resultAt);
  if (valueAt < 0
    || !matchesAt(keep.sourceBytes, quoted, valueAt + valueKey.length)) {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the archived envelope does not hold its result value as the bytes it names' };
  }
  return {
    status: 'text',
    archived: {
      sourceText: result['value'],
      region: { start: valueAt + valueKey.length + 1,
        end: valueAt + valueKey.length + quoted.length - 1 },
      decode: fragment => JSON.parse(`"${strictDecoder.decode(fragment)}"`) as string,
    },
  };
}

function partialKeepText(keep: OpencodePartialKeep): PartialKeepText {
  const archived = archivedTextOf(keep);
  if (archived.status === 'refused') return archived;
  if (archived.status === 'text') return assemblePartialText(keep, archived.archived);
  let text: string;
  try {
    text = strictDecoder.decode(keep.sourceBytes);
  } catch {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the archived body is not UTF-8 text' };
  }
  return assemblePartialText(keep, {
    sourceText: text,
    region: { start: 0, end: keep.sourceBytes.length },
    decode: bytes => strictDecoder.decode(bytes),
  });
}

function assemblePartialText(keep: OpencodePartialKeep, archived: ArchivedText): PartialKeepText {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const range of keep.keptRanges) {
    const piece = regionPiece(range, archived.region);
    if (piece === 'straddle') {
      return { status: 'refused', code: 'partial-keep-unrepresentable',
        detail: 'a kept range straddles the archived text region' };
    }
    if (piece === null) continue;
    const text = fragmentText(keep.sourceBytes.slice(piece.start, piece.end), archived.decode);
    if (text === null) {
      return { status: 'refused', code: 'partial-keep-unrepresentable',
        detail: 'a kept fragment is not text this host can carry' };
    }
    kept.push(text);
  }
  for (const range of keep.removedRanges) {
    const piece = regionPiece(range, archived.region);
    if (piece === 'straddle') {
      return { status: 'refused', code: 'partial-keep-unrepresentable',
        detail: 'a dropped range straddles the archived text region' };
    }
    if (piece === null) continue;
    const text = fragmentText(keep.sourceBytes.slice(piece.start, piece.end), archived.decode);
    if (text === null) {
      return { status: 'refused', code: 'partial-keep-unrepresentable',
        detail: 'a dropped fragment is not text this host can carry' };
    }
    dropped.push(text);
  }
  const keptText = kept.join('');
  const droppedText = dropped.join('');
  if (keptText.length === 0) {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the kept ranges name no text of the unit' };
  }
  if (!wholeLinePartition(archived.sourceText, keptText, droppedText)) {
    return { status: 'refused', code: 'partial-keep-unrepresentable',
      detail: 'the kept and dropped fragments are not whole lines of the unit text' };
  }
  return { status: 'ok', text: keptText, sourceText: archived.sourceText };
}

function carriesKeptLines(
  messages: readonly OpencodeMessage[], location: NodeLocation | undefined,
  keep: OpencodePartialKeep,
): boolean {
  const site = location?.kind === 'unit' && location.parts.length === 2
    ? location.parts[1] : undefined;
  if (site === undefined) return false;
  const part = messages[site.entryIndex]?.content[site.partIndex];
  if (!isToolResultPart(part)) return false;
  const payload = opencodeTextPayload(part);
  const kept = partialKeepText(keep);
  return payload !== null && kept.status === 'ok' && payload.text === kept.text;
}

export interface OpencodeLiveResult {
  readonly callId: string;
  readonly nodeId: NodeId;
  readonly toolName: string;
  readonly text: string;
  readonly errorEnvelope: boolean;
}


export function opencodeLiveResults(
  messages: readonly OpencodeMessage[], sessionId: string,
): readonly OpencodeLiveResult[] {
  const seen = new Set<string>();
  const live: OpencodeLiveResult[] = [];
  for (const message of messages) {
    for (const part of contentOf(message)) {
      if (!isToolResultPart(part) || seen.has(part.id)) continue;
      seen.add(part.id);
      live.push({ callId: part.id, nodeId: opencodeToolNodeId(sessionId, part.id),
        toolName: part.name, text: opencodeResultText(part),
        errorEnvelope: opencodeIsErrorResult(part) });
    }
  }
  return live;
}

export type OpencodeRetentionCode =
  | 'contained-in-live-result' | 'error-result-retained';

export interface OpencodeRetentionVerdict {
  readonly code: OpencodeRetentionCode;
  readonly containedInNodeId: NodeId | null;
}

export function opencodeRetentionOf(
  nodeId: NodeId, live: readonly OpencodeLiveResult[],
): OpencodeRetentionVerdict | null {
  const self = live.find(result => result.nodeId === nodeId);
  if (self === undefined) return null;
  if (self.errorEnvelope) {
    return { code: 'error-result-retained', containedInNodeId: null };
  }
  if (self.text.length === 0) return null;
  const container = live.find(result => result.callId !== self.callId
    && result.text.length > self.text.length
    && result.text.includes(self.text));
  return container === undefined
    ? null
    : { code: 'contained-in-live-result', containedInNodeId: container.nodeId };
}

export function opencodeIsCommittedRemoval(
  nodeId: NodeId, index: OpencodeAppliedPlanIndex,
  epoch: { readonly restoreNodeId: string; readonly postRestore: boolean } | null,
): boolean {
  const postRestore = epoch?.postRestore ?? false;
  for (const plan of index.values()) {
    if (!(plan.forgotten ?? []).includes(nodeId)) continue;
    if (!postRestore) return true;
    if ((plan.restores ?? []).includes(epoch?.restoreNodeId ?? '')) return true;
  }
  return false;
}

function recallIdOfRestoreArgument(value: string): string | null {
  const hex = /^[0-9a-f]{64}$/u.test(value)
    ? value
    : value.startsWith('sha256:')
      ? value.slice('sha256:'.length)
      : value.startsWith('recall:sha256:') ? value.slice('recall:sha256:'.length) : null;
  return hex !== null && /^[0-9a-f]{64}$/u.test(hex) ? `recall:sha256:${hex}` : null;
}

function restoreNodeOfRecall(
  messages: readonly OpencodeMessage[], sessionId: string, recallId: string,
): string | null {
  const hex = recallId.startsWith('recall:sha256:')
    ? recallId.slice('recall:sha256:'.length) : null;
  if (hex === null || !/^[0-9a-f]{64}$/u.test(hex)) return null;
  let restoreNodeId: string | null = null;
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.name !== OPENCODE_RECALL_TOOL_NAME) continue;
      const stated = typeof part.input === 'object' && part.input !== null
        && !Array.isArray(part.input)
        ? (part.input as Record<string, unknown>)['id'] : undefined;
      if (typeof stated !== 'string') continue;
      if (recallIdOfRestoreArgument(stated) !== recallId) continue;
      const callId = part.id;
      if (typeof callId !== 'string') continue;
      restoreNodeId = opencodeToolNodeId(sessionId, callId);
    }
  }
  return restoreNodeId;
}

function committedRemovalEpochOf(
  nodeId: NodeId, appliedPlans: OpencodeAppliedPlanIndex,
  messages: readonly OpencodeMessage[], sessionId: string, nodeIds: readonly string[],
): { readonly restoreNodeId: string; readonly postRestore: boolean } | null {
  for (const plan of appliedPlans.values()) {
    const forgotten = plan.forgotten ?? [];
    const at = forgotten.indexOf(nodeId);
    if (at < 0) continue;
    const recalls = plan.recalls;
    if (recalls === undefined || recalls.length !== forgotten.length) continue;
    const recallId = recalls[at];
    if (typeof recallId !== 'string') continue;
    const restoreNodeId = restoreNodeOfRecall(messages, sessionId, recallId);
    if (restoreNodeId === null) return null;
    const restoreAt = nodeIds.indexOf(restoreNodeId);
    return {
      restoreNodeId,
      postRestore: restoreAt >= 0 && nodeIds.indexOf(nodeId) > restoreAt,
    };
  }
  return null;
}

export function opencodeBankedRemovalOf(
  nodeId: NodeId, appliedPlans: OpencodeAppliedPlanIndex,
  messages: readonly OpencodeMessage[], sessionId: string, nodeIds: readonly string[],
): boolean {
  return opencodeIsCommittedRemoval(nodeId, appliedPlans,
    committedRemovalEpochOf(nodeId, appliedPlans, messages, sessionId, nodeIds));
}

function projectEntries(
  messages: readonly OpencodeMessage[], sessionId: string,
): readonly NodeLocation[] {
  const { calls, results } = buildSites(messages);
  const units = new Map<string, { call: CallSite; result: ResultSite }>();
  for (const [id, list] of calls) {
    if (list.length > 1) throw new Error(`tool call ${id} is carried by ${String(list.length)} calls`);
    const call = list[0];
    const resultList = results.get(id);
    if (call === undefined || resultList === undefined || resultList.length === 0) continue;
    if (resultList.length > 1) {
      throw new Error(`tool call ${id} is carried by ${String(resultList.length)} results`);
    }
    const result = resultList[0];
    if (result === undefined) continue;
    if (result.entryIndex < call.entryIndex
      || (result.entryIndex === call.entryIndex && result.partIndex < call.partIndex)) {
      throw new Error(`tool result ${id} precedes its call`);
    }
    units.set(id, { call, result });
  }

  const locations: NodeLocation[] = [];
  const seen = new Set<string>();
  const consumed = new Set<string>();
  const push = (location: NodeLocation): void => {
    if (seen.has(location.nodeId)) throw new Error(`duplicate snapshot node id ${location.nodeId}`);
    seen.add(location.nodeId);
    locations.push(location);
  };
  const resultKey = (site: ResultSite): string =>
    `${String(site.entryIndex)}:${String(site.partIndex)}`;

  messages.forEach((message, entryIndex) => {
    const content = contentOf(message);
    const key = opencodeMessageKey(message, entryIndex);
    if (recordIdOf(message) !== null) {
      push({ nodeId: opencodeMessageNodeId(sessionId, key), entryIndex,
        kind: 'entry', parts: [] });
      return;
    }
    if (message.role === 'user' || message.role === 'system') {
      for (const part of content) {
        if (isToolCallPart(part) || isToolResultPart(part)) {
          throw new Error(`a ${message.role} message carries a tool part; `
            + 'only assistant and tool messages do');
        }
      }
      push({ nodeId: opencodeMessageNodeId(sessionId, key), entryIndex,
        kind: 'entry', parts: [] });
      return;
    }
    if (message.role === 'tool') {
      content.forEach((part, partIndex) => {
        if (isToolCallPart(part)) {
          throw new Error('a tool message carries a tool-call part; '
            + 'only assistant messages do');
        }
        if (!isToolResultPart(part)) return;
        const unit = units.get(part.id);
        if (unit !== undefined) {
          if (!consumed.has(resultKey(unit.result))) {
            throw new Error(`tool result ${part.id} has no processed call`);
          }
          return;
        }
        push({ nodeId: opencodeToolNodeId(sessionId, part.id), entryIndex, kind: 'unit',
          parts: [{ entryIndex, partIndex }] });
        consumed.add(`${String(entryIndex)}:${String(partIndex)}`);
      });
      return;
    }
    const callIds = content.flatMap(part =>
      isToolCallPart(part) && units.has(part.id) ? [part.id] : []);
    const firstMessagePart = content.findIndex(isMessagePart);
    const firstUnitPart = content.findIndex(part => isToolCallPart(part) && units.has(part.id));
    if (callIds.length > 0
      && (firstMessagePart === -1 || (firstUnitPart !== -1 && firstUnitPart < firstMessagePart))) {
      push({ nodeId: opencodeMessageNodeId(sessionId, key), entryIndex,
        kind: 'declaration', parts: [] });
    }
    content.forEach((part, partIndex) => {
      if (isMessagePart(part)) {
        push({ nodeId: opencodePartNodeId(sessionId, key, partIndex), entryIndex,
          kind: 'part', parts: [{ entryIndex, partIndex }] });
        return;
      }
      if (isToolCallPart(part)) {
        const unit = units.get(part.id);
        if (unit === undefined) return;
        push({ nodeId: opencodeToolNodeId(sessionId, part.id), entryIndex, kind: 'unit',
          parts: [{ entryIndex: unit.call.entryIndex, partIndex: unit.call.partIndex },
            { entryIndex: unit.result.entryIndex, partIndex: unit.result.partIndex }] });
        consumed.add(resultKey(unit.result));
        return;
      }
      if (isToolResultPart(part)) {
        const unit = units.get(part.id);
        if (unit !== undefined) {
          if (!consumed.has(resultKey(unit.result))) {
            throw new Error(`tool result ${part.id} precedes its call`);
          }
          return;
        }
        push({ nodeId: opencodeToolNodeId(sessionId, part.id), entryIndex, kind: 'unit',
          parts: [{ entryIndex, partIndex }] });
        consumed.add(`${String(entryIndex)}:${String(partIndex)}`);
      }
    });
  });
  return locations;
}

function receiptTextOf(message: OpencodeMessage): string {
  return contentOf(message)
    .filter((part): part is { readonly type: 'text'; readonly text: string } => isTextPart(part))
    .map(part => part.text)
    .join('');
}

function receiptRecallIdOfMessage(message: OpencodeMessage): string | null {
  if (message.role !== 'user') return null;
  if (contentOf(message).some(part => !isTextPart(part))) return null;
  const text = receiptTextOf(message);
  if (!isReceiptLineText(text) || receiptPassOfLine(text).status === 'malformed') return null;
  return recallIdOfReceiptLine(text);
}

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textOfRecord(record: RenderedRecord): string | null {
  try {
    return strictDecoder.decode(record.bytes);
  } catch {
    return null;
  }
}

const RECEIPT_ABOUT_MARKER = ' — about: ';

const WRITE_SIDE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write', 'edit', 'create', 'patch',
]);

const WRITE_TARGET_INPUT_KEYS: readonly string[] = ['path', 'filePath', 'file_path'];

interface WriteTarget {
  readonly path: string;
}

function writeTargetOf(
  messages: readonly OpencodeMessage[], location: NodeLocation | undefined,
): WriteTarget | null {
  if (location === undefined || location.kind !== 'unit' || location.parts.length !== 2) {
    return null;
  }
  const site = location.parts[0];
  if (site === undefined) return null;
  const part = messages[site.entryIndex]?.content[site.partIndex];
  if (!isToolCallPart(part)) return null;
  const toolName = part.name.toLowerCase();
  if (!WRITE_SIDE_TOOL_NAMES.has(toolName)) return null;
  if (!isRecord(part.input)) return null;
  for (const key of WRITE_TARGET_INPUT_KEYS) {
    const value = part.input[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return { path: value.replace(/[\r\n\u2028\u2029]+/gu, ' ').split(' · ').join(' - ') };
    }
  }
  return null;
}

function pathBasename(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return at < 0 ? path : path.slice(at + 1);
}

function sameSpacing(path: string): string {
  return path.replace(/\\/gu, '/').replace(/[A-Z]/gu, character => character.toLowerCase());
}

function withoutDirPrefix(prefix: string): string {
  return /[\\/]$/u.test(prefix) ? '' : prefix;
}

function writePathReceiptText(text: string, target: WriteTarget | null): string {
  if (target === null) return text;
  const recallAt = text.lastIndexOf(RECEIPT_RECALL_MARKER);
  if (recallAt < 0) return text;
  const head = text.slice(0, recallAt);
  const aboutAt = head.indexOf(RECEIPT_ABOUT_MARKER);
  if (aboutAt < 0) return text;
  const labelAt = aboutAt + RECEIPT_ABOUT_MARKER.length;
  const label = head.slice(labelAt);
  const spaced = sameSpacing(label);
  if (spaced.includes(sameSpacing(target.path))) return text;
  const base = pathBasename(target.path);
  const baseAt = base.length === 0 ? -1 : spaced.lastIndexOf(sameSpacing(base));
  const named = baseAt < 0
    ? `${label} (${target.path})`
    : `${withoutDirPrefix(label.slice(0, baseAt))}${target.path}${label.slice(baseAt + base.length)}`;
  return `${head.slice(0, labelAt)}${named}${text.slice(recallAt)}`;
}

export function opencodeReceiptRecallIdOfRecord(record: RenderedRecord): string | null {
  const text = textOfRecord(record);
  return text === null ? null : recallIdOfReceiptLine(text);
}

function receiptEntry(
  intentId: string, index: number, noteId: string, text: string, forgottenNodeId: string,
): OpencodeMessage {
  const id = opencodeReceiptEntryId(intentId, index);
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    [OPENCODE_RECORD_ID_FIELD]: id,
    [OPENCODE_RECEIPT_OF_FIELD]: noteId,
    [OPENCODE_FORGOTTEN_NODE_FIELD]: forgottenNodeId,
  };
}

function isPromptEntry(message: OpencodeMessage): boolean {
  return message.role === 'user' && recordIdOf(message) === null;
}

function partSurvived(
  location: NodeLocation, derived: readonly OpencodeMessage[], messages: readonly OpencodeMessage[],
): boolean {
  const site = location.parts[0];
  if (location.kind !== 'part' || location.parts.length !== 1 || site === undefined) return false;
  const source = messages[site.entryIndex]?.content[site.partIndex];
  if (source === undefined) return false;
  const sourceId = messages[site.entryIndex]?.id;
  let found = 0;
  for (const message of derived) {
    for (const part of contentOf(message)) {
      if (part !== source) continue;
      if (typeof sourceId === 'string' && message.id !== sourceId) return false;
      found += 1;
    }
  }
  return found === 1;
}

function messageSurvived(
  location: NodeLocation, derived: readonly OpencodeMessage[], messages: readonly OpencodeMessage[],
): boolean {
  const source = messages[location.entryIndex];
  if (location.kind !== 'entry' || source === undefined
    || (typeof source.id === 'string' && source.id.length > 0)) return false;
  return derived.reduce((found, message) => found + (message === source ? 1 : 0), 0) === 1;
}

export function lostKeptNode(
  survivors: readonly string[],
  view: {
    readonly messages: readonly OpencodeMessage[];
    readonly derived: readonly OpencodeMessage[];
    readonly derivedIds: ReadonlySet<string>;
    readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  },
): string | null {
  for (const id of survivors) {
    const location = view.locationByNode.get(id);
    const source = location?.kind === 'entry' ? view.messages[location.entryIndex] : undefined;
    const namedByPosition = source !== undefined
      && !(typeof source.id === 'string' && source.id.length > 0);
    if (!namedByPosition && view.derivedIds.has(id)) continue;
    if (location?.kind === 'declaration') continue;
    if (location !== undefined && partSurvived(location, view.derived, view.messages)) continue;
    if (location !== undefined && messageSurvived(location, view.derived, view.messages)) continue;
    return id;
  }
  return null;
}

type RevertStep<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: OpencodeDerivationRefusal };

interface AdmittedRevert {
  readonly intent: ApplyRequest['intent'];
  readonly revert: ValidatedRevert;
  readonly sessionId: string;
}

function admitRevert(
  request: ApplyRequest, index: OpencodeAppliedPlanIndex,
): RevertStep<AdmittedRevert> {
  const { application, intent } = request;
  const revert = application.revert;
  if (revert === undefined) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      'the application carries no revert plan') };
  }
  const { planSha256, ...approved } = revert;
  if (sha256Sync(revertBytes(approved)) !== planSha256) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      'the revert plan does not hash to its approved digest') };
  }
  const prior = index.get(intent.intentId);
  if (prior !== undefined && prior.planSha256 !== planSha256) {
    return { ok: false, refusal: refuse('host-error', 'intent-conflict',
      `intent ${intent.intentId} already applied a different plan`) };
  }
  return { ok: true, value: { intent, revert, sessionId: application.sessionId } };
}

type DerivedPartialKeeps = Extract<OpencodePartialKeepSet, { readonly status: 'derived' }>;

function admittedPartialKeeps(
  application: ApplyRequest['application'],
): RevertStep<DerivedPartialKeeps> {
  const partialKeeps = opencodePartialKeeps(application.archives);
  if (partialKeeps.status === 'invalid') {
    return { ok: false, refusal: refuse('unsupported', partialKeeps.code, partialKeeps.detail) };
  }
  return { ok: true, value: partialKeeps };
}

interface ProjectedRevertArray {
  readonly currentIds: readonly string[];
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  readonly results: ReadonlyMap<string, readonly ResultSite[]>;
}

function projectRevertArray(
  messages: readonly OpencodeMessage[], sessionId: string,
): RevertStep<ProjectedRevertArray> {
  const { calls, results } = buildSites(messages);
  for (const [callId, list] of calls) {
    if (list.length > 1) {
      return { ok: false, refusal: refuse('unsupported', 'tool-pair-split',
        `tool call ${callId} is carried by ${String(list.length)} call parts`) };
    }
  }
  for (const [callId, list] of results) {
    if (list.length > 1) {
      return { ok: false, refusal: refuse('unsupported', 'tool-pair-split',
        `tool call ${callId} is carried by ${String(list.length)} result parts`) };
    }
  }
  let locations: readonly NodeLocation[];
  try {
    locations = projectEntries(messages, sessionId);
  } catch (error) {
    return { ok: false, refusal: refuse('unsupported', 'unknown-part-shape', messageOf(error)) };
  }
  return {
    ok: true,
    value: {
      currentIds: locations.map(location => location.nodeId),
      locationByNode: new Map(locations.map(location => [location.nodeId, location] as const)),
      results,
    },
  };
}

interface ReceiptRendering {
  readonly revert: ValidatedRevert;
  readonly intent: ApplyRequest['intent'];
  readonly messages: readonly OpencodeMessage[];
  readonly records: ReadonlyMap<string, RenderedRecord>;
  readonly index: OpencodeAppliedPlanIndex;
  readonly currentIds: readonly string[];
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  readonly restorations: ReadonlyMap<string, string>;
  readonly existingReceipts: ReadonlyMap<string, ExistingReceipt>;
}

interface RenderedReceipt {
  readonly text: string;
  readonly recallId: string;
  readonly arrayReceipt: ExistingReceipt | undefined;
}

interface RevertReceipts {
  readonly texts: readonly string[];
  readonly arrayReceipts: readonly (ExistingReceipt | undefined)[];
  readonly renderedByRecall: ReadonlyMap<string, string>;
  readonly recallByForgotten: ReadonlyMap<string, string>;
}

function revertReceiptOf(
  context: ReceiptRendering, append: ValidatedRevert['appends'][number], n: number,
): RevertStep<RenderedReceipt> {
  const {
    revert, intent, messages, records, index, currentIds, locationByNode, restorations,
    existingReceipts,
  } = context;
  const record = records.get(append.noteId);
  if (record === undefined || sha256Sync(record.bytes) !== record.sha256) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      `receipt ${append.noteId} is not an intact part of this application`) };
  }
  const text = textOfRecord(record);
  if (text === null) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      `receipt ${append.noteId} is not UTF-8 text a message part can hold`) };
  }
  const recallId = recallIdOfReceiptLine(text);
  if (recallId === null) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      `receipt ${append.noteId} is not the product's receipt line, so it cannot name a pass`) };
  }
  const forgottenNodeId = revert.perNode[n]?.nodeId ?? null;
  const epoch = restoreEpochOf(recallId, forgottenNodeId ?? '', restorations, currentIds);
  const restoreNodeId = epoch?.restoreNodeId ?? null;
  const postRestore = epoch?.postRestore ?? false;
  const passId = stableReceiptPass(recallId, append.noteId, forgottenNodeId,
    intent.intentId, index, restoreNodeId, currentIds);
  const arrayReceipt = postRestore ? undefined : existingReceipts.get(recallId);
  const existing = arrayReceipt?.text
    ?? firstPersistedReceiptText(index, recallId, append.noteId, forgottenNodeId, postRestore)
    ?? undefined;
  const target = existing === undefined
    ? writeTargetOf(messages, locationByNode.get(forgottenNodeId ?? ''))
    : null;
  const withPass = existing === undefined
    ? opencodeReceiptTextWithPass(writePathReceiptText(text, target), passId)
    : pinnedReceiptText(existing, passId);
  if (withPass === null) {
    return { ok: false, refusal: refuse('host-error', 'plan-sha-mismatch',
      `receipt ${append.noteId} is not the product's receipt line, so it cannot name a pass`) };
  }
  return { ok: true, value: { text: withPass, recallId, arrayReceipt } };
}

function renderRevertReceipts(context: ReceiptRendering): RevertStep<RevertReceipts> {
  const { revert } = context;
  const texts: string[] = [];
  const arrayReceipts: (ExistingReceipt | undefined)[] = [];
  const renderedByRecall = new Map<string, string>();
  const recallByForgotten = new Map<string, string>();
  for (const [n, append] of revert.appends.entries()) {
    const receipt = revertReceiptOf(context, append, n);
    if (!receipt.ok) return receipt;
    const forgottenNodeId = revert.perNode[n]?.nodeId ?? null;
    if (forgottenNodeId !== null) recallByForgotten.set(forgottenNodeId, receipt.value.recallId);
    texts.push(receipt.value.text);
    arrayReceipts.push(receipt.value.arrayReceipt);
    if (!renderedByRecall.has(receipt.value.recallId)) {
      renderedByRecall.set(receipt.value.recallId, receipt.value.text);
    }
  }
  return { ok: true, value: { texts, arrayReceipts, renderedByRecall, recallByForgotten } };
}

interface ReplayView {
  readonly messages: readonly OpencodeMessage[];
  readonly intent: ApplyRequest['intent'];
  readonly revert: ValidatedRevert;
  readonly receiptTexts: readonly string[];
  readonly renderedByRecall: ReadonlyMap<string, string>;
  readonly restorations: ReadonlyMap<string, string>;
  readonly currentIds: readonly string[];
  readonly partialKeeps: DerivedPartialKeeps;
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
}

function replayDerivationOf(view: ReplayView): OpencodeDerivation | null {
  const {
    messages, intent, revert, receiptTexts, renderedByRecall, restorations, currentIds,
    partialKeeps, locationByNode,
  } = view;
  const expected = revert.appends.map((_append, n) => opencodeReceiptEntryId(intent.intentId, n));
  const present = expected.filter(id =>
    messages.some(message => recordIdOf(message) === id)).length;
  const stranger = messages.find((message) => {
    const recordId = recordIdOf(message);
    if (recordId === null) return false;
    const prefix = `${OPENCODE_RECORD_PREFIX}${intent.intentId}:`;
    return recordId.startsWith(prefix) && !expected.includes(recordId);
  });
  if (stranger !== undefined) {
    return refuse('host-error', 'intent-conflict',
      `the array carries receipt ${String(recordIdOf(stranger))}, which this plan never rendered`);
  }
  if (present === 0) return null;
  if (present !== expected.length) {
    return refuse('host-error', 'intent-conflict',
      `${String(present)} of ${String(expected.length)} receipts of this intent are present`);
  }
  const forgottenIds: string[] = [];
  for (const [n, id] of expected.entries()) {
    const found = messages.filter(message => recordIdOf(message) === id);
    const append = revert.appends[n];
    const entry = found[0];
    if (found.length > 1) {
      return refuse('host-error', 'intent-conflict', `receipt ${id} appears more than once`);
    }
    if (entry === undefined || append === undefined) {
      return refuse('host-error', 'intent-conflict', `receipt ${id} is missing`);
    }
    const forgottenId = entry[OPENCODE_FORGOTTEN_NODE_FIELD];
    if (entry[OPENCODE_RECEIPT_OF_FIELD] !== append.noteId
      || receiptTextOf(entry) !== receiptTexts[n]
      || typeof forgottenId !== 'string' || forgottenId.length === 0) {
      return refuse('host-error', 'intent-conflict',
        `receipt ${id} in the array is not the one this plan rendered`);
    }
    forgottenIds.push(forgottenId);
  }
  const contradicted = (forgottenId: string): boolean => {
    if (!currentIds.includes(forgottenId)) return false;
    const partial = partialKeeps.keeps.get(forgottenId);
    if (partial === undefined) return true;
    return !carriesKeptLines(messages, locationByNode.get(forgottenId), partial);
  };
  const stillThere = forgottenIds.filter(contradicted);
  if (stillThere.length === 0) {
    return {
      status: 'staged', messages, receiptTexts: renderedByRecall,
      restores: [...restorations.values()],
    };
  }
  const stale = new Set<string>();
  expected.forEach((id, n) => {
    const forgotten = forgottenIds[n];
    if (forgotten !== undefined && contradicted(forgotten)) stale.add(id);
  });
  const cleaned = messages.filter((message) => {
    const recordId = recordIdOf(message);
    return recordId === null || !stale.has(recordId);
  });
  return refuse('host-error', 'intent-conflict',
    `the plan is partially present: ${String(stillThere.length)} replaced node(s) `
    + `are back while ${String(stale.size)} of its receipts are in the array; `
    + 'the stale receipts are dropped', cleaned);
}

function approvedSnapshotIds(
  messages: readonly OpencodeMessage[], sessionId: string, currentIds: readonly string[],
  revert: ValidatedRevert, partialKeeps: DerivedPartialKeeps,
): RevertStep<readonly string[]> {
  let snapshotIds: readonly string[];
  let revision: string;
  try {
    const derived = deriveOpencodeSnapshot(messages, { sessionId });
    snapshotIds = derived.snapshot.nodes.map(node => node.id);
    revision = derived.snapshot.revision;
  } catch (error) {
    return { ok: false, refusal: refuse('unsupported', 'unknown-part-shape', messageOf(error)) };
  }
  if (!sameIds(currentIds, snapshotIds)) {
    return { ok: false, refusal: refuse('unsupported', 'unknown-part-shape',
      'the projection and the snapshot disagree on the node list') };
  }
  if (revision !== revert.baseRevision) {
    return { ok: false, refusal: refuse('stale-revision', 'stale-revision',
      `the array is at ${revision}, the plan was approved against ${revert.baseRevision}`) };
  }
  for (const nodeId of partialKeeps.archived) {
    if (!currentIds.includes(nodeId)) {
      return { ok: false, refusal: refuse('unsupported', 'partial-keep-unusable',
        `a verdict archive names ${nodeId}, which this array does not hold`) };
    }
  }
  return { ok: true, value: snapshotIds };
}

interface RevertCut {
  readonly cut: number;
  readonly forgotten: readonly string[];
}

function forgottenNodesOf(
  revert: ValidatedRevert, snapshotIds: readonly string[],
): RevertStep<RevertCut> {
  const cut = revert.cutIndex;
  if (!Number.isSafeInteger(cut) || cut < 0 || cut > snapshotIds.length) {
    return { ok: false, refusal: refuse('host-error', 'node-missing',
      `cut ${String(cut)} is not a node boundary of this array`) };
  }
  const survivors = new Set(revert.survivors);
  const tail = snapshotIds.slice(cut);
  if (!sameIds(tail.filter(id => survivors.has(id)), revert.survivors)) {
    return { ok: false, refusal: refuse('host-error', 'node-missing',
      "the plan's survivors are not the nodes after its cut minus the forgotten ones") };
  }
  const forgotten = tail.filter(id => !survivors.has(id));
  if (forgotten.length === 0) {
    return { ok: false, refusal: refuse('host-error', 'node-missing',
      'the plan names no removable node') };
  }
  if (revert.appends.length !== forgotten.length) {
    return { ok: false, refusal: refuse('host-error', 'node-missing',
      'a revert carries exactly one receipt per forgotten node') };
  }
  let anchor: string | null = cut > 0 ? (snapshotIds[cut - 1] ?? null) : null;
  let forgottenIndex = 0;
  for (const id of tail) {
    if (survivors.has(id)) {
      anchor = id;
      continue;
    }
    const append = revert.appends[forgottenIndex];
    if (append === undefined || append.afterNodeId !== anchor) {
      return { ok: false, refusal: refuse('host-error', 'node-missing',
        `receipt ${String(forgottenIndex)} does not anchor at the prefix tail `
        + 'or the survivor before it') };
    }
    forgottenIndex += 1;
  }
  return { ok: true, value: { cut, forgotten } };
}

interface RemovalSource {
  readonly messages: readonly OpencodeMessage[];
  readonly sessionId: string;
  readonly forgotten: readonly string[];
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  readonly partialKeeps: DerivedPartialKeeps;
  readonly recallByForgotten: ReadonlyMap<string, string>;
  readonly restorations: ReadonlyMap<string, string>;
  readonly currentIds: readonly string[];
  readonly index: OpencodeAppliedPlanIndex;
  readonly closedEpisodeNodes: ReadonlySet<NodeId> | null;
}

interface RevertRemovals {
  readonly removedParts: ReadonlyMap<number, ReadonlySet<number>>;
  readonly replacedParts: ReadonlyMap<number, ReadonlyMap<number, OpencodeToolResultPart>>;
  readonly keptTexts: ReadonlyMap<NodeId, string>;
}

function planRevertRemovals(source: RemovalSource): RevertStep<RevertRemovals> {
  const removedParts = new Map<number, Set<number>>();
  const replacedParts = new Map<number, Map<number, OpencodeToolResultPart>>();
  const keptTexts = new Map<NodeId, string>();
  const liveResults = opencodeLiveResults(source.messages, source.sessionId);
  for (const id of source.forgotten) {
    const location = source.locationByNode.get(id);
    if (location === undefined) {
      return { ok: false, refusal: refuse('host-error', 'node-missing',
        `${id} is not in this array`) };
    }
    const message = source.messages[location.entryIndex];
    if (location.kind === 'entry') {
      if (message !== undefined && (isPromptEntry(message) || message.role === 'system')) {
        return { ok: false, refusal: refuse('unsupported', 'system-head',
          `the plan would remove ${id}, which belongs to a prompt or the system message`) };
      }
      return { ok: false, refusal: refuse('unsupported', 'tool-pair-split',
        `${id} is not a host part; removing it would drop the rest of its message`) };
    }
    if (location.kind === 'declaration') {
      return { ok: false, refusal: refuse('unsupported', 'tool-pair-split',
        `${id} is not a host part; removing it would drop the rest of its message`) };
    }
    if (location.kind === 'unit' && location.parts.length !== 2) {
      return { ok: false, refusal: refuse('unsupported', 'tool-pair-split',
        `${id} names a tool result whose call is not in this array`) };
    }
    if (location.kind === 'unit') {
      const retained = retentionRefusalOf(source, id, liveResults);
      if (retained !== null) return { ok: false, refusal: retained };
    }
    const partialKeep = source.partialKeeps.keeps.get(id);
    if (partialKeep !== undefined) {
      const rewrite = partialKeepRewriteOf(source, id, partialKeep, location);
      if (!rewrite.ok) return rewrite;
      const parts = replacedParts.get(rewrite.value.entryIndex)
        ?? new Map<number, OpencodeToolResultPart>();
      parts.set(rewrite.value.partIndex, rewrite.value.part);
      replacedParts.set(rewrite.value.entryIndex, parts);
      keptTexts.set(id, rewrite.value.keptText);
      continue;
    }
    for (const part of location.parts) {
      const parts = removedParts.get(part.entryIndex) ?? new Set<number>();
      parts.add(part.partIndex);
      removedParts.set(part.entryIndex, parts);
    }
  }
  return { ok: true, value: { removedParts, replacedParts, keptTexts } };
}

function retentionRefusalOf(
  source: RemovalSource, id: NodeId, liveResults: readonly OpencodeLiveResult[],
): OpencodeDerivationRefusal | null {
  const recallId = source.recallByForgotten.get(id) ?? null;
  const epoch = recallId === null
    ? null : restoreEpochOf(recallId, id, source.restorations, source.currentIds);
  const committed = opencodeIsCommittedRemoval(id, source.index, epoch);
  const closedEpisode = source.closedEpisodeNodes?.has(id) === true;
  const retention = committed ? null : opencodeRetentionOf(id, liveResults);
  if (retention === null
    || (closedEpisode && retention.code === 'error-result-retained')) {
    return null;
  }
  return refuse('unsupported', retention.code,
    retention.code === 'error-result-retained'
      ? `the plan would remove ${id}, a tool result whose envelope is an error or a `
        + 'cancelled-tool failure; a failure is never removed, and a tool called once has '
        + 'no other result to control the removal'
      : `the plan would remove ${id}, whose exact result text is contained in `
        + `the live result ${String(retention.containedInNodeId)}`);
}

interface PartialKeepRewrite {
  readonly entryIndex: number;
  readonly partIndex: number;
  readonly part: OpencodeToolResultPart;
  readonly keptText: string;
}

function partialKeepRewriteOf(
  source: RemovalSource, id: NodeId, partialKeep: OpencodePartialKeep, location: NodeLocation,
): RevertStep<PartialKeepRewrite> {
  const receiptRecall = source.recallByForgotten.get(id) ?? null;
  if (receiptRecall !== null && receiptRecall !== partialKeep.recallId) {
    return { ok: false, refusal: refuse('unsupported', 'partial-keep-unusable',
      `the receipt for ${id} names ${receiptRecall}, not the archive's recall `
      + `${partialKeep.recallId}`) };
  }
  const resultSite = location.kind === 'unit' && location.parts.length === 2
    ? location.parts[1] : undefined;
  const resultPart = resultSite === undefined
    ? undefined : source.messages[resultSite.entryIndex]?.content[resultSite.partIndex];
  if (resultSite === undefined || !isToolResultPart(resultPart)) {
    return { ok: false, refusal: refuse('unsupported', 'unknown-part-shape',
      `${id} does not name a tool-result part a partial keep could rewrite`) };
  }
  const payload = opencodeTextPayload(resultPart);
  if (payload === null) {
    return { ok: false, refusal: refuse('unsupported', 'partial-keep-non-text',
      `the plan would keep lines of ${id}, whose result is not text this host can carry; `
      + 'the unit keeps whole') };
  }
  const kept = partialKeepText(partialKeep);
  if (kept.status === 'refused') {
    return { ok: false, refusal: refuse('unsupported', kept.code,
      `${id}: ${kept.detail}; the unit keeps whole`) };
  }
  if (kept.sourceText !== payload.text) {
    return { ok: false, refusal: refuse('unsupported', 'partial-keep-unrepresentable',
      `the archive of ${id} describes other text than its live result, so the kept lines `
      + 'cannot be re-emitted; the unit keeps whole') };
  }
  return {
    ok: true,
    value: {
      entryIndex: resultSite.entryIndex,
      partIndex: resultSite.partIndex,
      part: withResultText(resultPart, { text: kept.text, encoding: payload.encoding }),
      keptText: kept.text,
    },
  };
}

interface OutputSlot {
  readonly index: number;
  readonly side: 'before' | 'after';
}

interface RevertOutput {
  readonly output: readonly OpencodeMessage[];
  readonly slotOfInputEntry: ReadonlyMap<number, OutputSlot>;
}

function buildRevertOutput(
  messages: readonly OpencodeMessage[],
  removedParts: ReadonlyMap<number, ReadonlySet<number>>,
  replacedParts: ReadonlyMap<number, ReadonlyMap<number, OpencodeToolResultPart>>,
): RevertOutput {
  const output: OpencodeMessage[] = [];
  const slotOfInputEntry = new Map<number, OutputSlot>();
  for (let entryIndex = 0; entryIndex < messages.length; entryIndex += 1) {
    const message = messages[entryIndex];
    if (message === undefined) continue;
    const removed = removedParts.get(entryIndex);
    const replaced = replacedParts.get(entryIndex);
    if (removed === undefined && replaced === undefined) {
      slotOfInputEntry.set(entryIndex, { index: output.length, side: 'after' });
      output.push(message);
      continue;
    }
    const content = message.content.map((part, partIndex) => replaced?.get(partIndex) ?? part);
    const kept = removed === undefined
      ? content
      : content.filter((_part, partIndex) => !removed.has(partIndex));
    if (kept.length === 0) {
      slotOfInputEntry.set(entryIndex, { index: output.length, side: 'before' });
      continue;
    }
    slotOfInputEntry.set(entryIndex, { index: output.length, side: 'after' });
    output.push({ ...message, content: kept });
  }
  return { output, slotOfInputEntry };
}

function receiptSlotsOf(
  messages: readonly OpencodeMessage[],
  results: ReadonlyMap<string, readonly ResultSite[]>,
  slotOfInputEntry: ReadonlyMap<number, OutputSlot>,
): (entryIndex: number) => OutputSlot | undefined {
  return (entryIndex: number): OutputSlot | undefined => {
    const message = messages[entryIndex];
    if (message?.role === 'assistant') {
      let lastResult = -1;
      for (const part of contentOf(message)) {
        if (!isToolCallPart(part)) continue;
        const result = results.get(part.id)?.[0];
        if (result !== undefined && result.entryIndex > lastResult) lastResult = result.entryIndex;
      }
      if (lastResult > entryIndex) {
        const slot = slotOfInputEntry.get(lastResult);
        if (slot !== undefined) return slot;
      }
    }
    return slotOfInputEntry.get(entryIndex);
  };
}

interface PendingReceipt {
  readonly message: OpencodeMessage;
  readonly recallId: string;
  readonly order: number;
}

interface ReceiptPlacementView {
  readonly revert: ValidatedRevert;
  readonly intent: ApplyRequest['intent'];
  readonly forgotten: readonly string[];
  readonly receiptTexts: readonly string[];
  readonly arrayReceipts: readonly (ExistingReceipt | undefined)[];
  readonly output: readonly OpencodeMessage[];
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  readonly receiptSlotOf: (entryIndex: number) => OutputSlot | undefined;
}

interface ReceiptPlacement {
  readonly appendMessages: readonly (OpencodeMessage | null)[];
  readonly placements: ReadonlyMap<number, readonly OpencodeMessage[]>;
  readonly output: readonly OpencodeMessage[];
}

function placeRevertReceipts(view: ReceiptPlacementView): RevertStep<ReceiptPlacement> {
  const {
    revert, intent, forgotten, receiptTexts, arrayReceipts, output, locationByNode, receiptSlotOf,
  } = view;
  const pendingAt = new Map<number, PendingReceipt[]>();
  const appendMessages: (OpencodeMessage | null)[] = revert.appends.map(() => null);
  const replacedReceipts = new Map<OpencodeMessage, OpencodeMessage>();
  for (const [n, append] of revert.appends.entries()) {
    const forgottenId = forgotten[n];
    const text = receiptTexts[n];
    if (forgottenId === undefined || text === undefined) {
      return { ok: false, refusal: refuse('host-error', 'node-missing',
        'a receipt names no forgotten node') };
    }
    const recallId = recallIdOfReceiptLine(text);
    if (recallId === null) {
      return { ok: false, refusal: refuse('host-error', 'node-missing',
        `receipt ${append.noteId} names no recall id`) };
    }
    const arrayReceipt = arrayReceipts[n];
    if (arrayReceipt !== undefined) {
      if (arrayReceipt.text === text) {
        appendMessages[n] = arrayReceipt.message;
      } else {
        const replacement: OpencodeMessage = {
          ...arrayReceipt.message,
          content: [{ type: 'text', text }],
        };
        replacedReceipts.set(arrayReceipt.message, replacement);
        appendMessages[n] = replacement;
      }
      continue;
    }
    const receipt = receiptEntry(intent.intentId, n, append.noteId, text, forgottenId);
    appendMessages[n] = receipt;
    let boundary = 0;
    if (append.afterNodeId !== null) {
      const location = locationByNode.get(append.afterNodeId);
      const slot = location === undefined ? undefined : receiptSlotOf(location.entryIndex);
      if (slot === undefined) {
        return { ok: false, refusal: refuse('host-error', 'node-missing',
          `receipt ${append.noteId} anchors on a node this array does not hold`) };
      }
      boundary = slot.side === 'before' ? slot.index : slot.index + 1;
    }
    const group = pendingAt.get(boundary) ?? [];
    group.push({ message: receipt, recallId, order: n });
    pendingAt.set(boundary, group);
  }
  const placedOutput = replacedReceipts.size === 0
    ? output
    : output.map(message => replacedReceipts.get(message) ?? message);
  return {
    ok: true,
    value: {
      appendMessages,
      placements: placeReceiptGroups(pendingAt, placedOutput),
      output: placedOutput,
    },
  };
}

function receiptRecallAt(output: readonly OpencodeMessage[], index: number): string | null {
  const message = output[index];
  return message === undefined ? null : receiptRecallIdOfMessage(message);
}

function receiptRunEnd(output: readonly OpencodeMessage[], boundary: number): number {
  let end = boundary;
  while (end < output.length && receiptRecallAt(output, end) !== null) end += 1;
  return end;
}

function receiptInsertionIndex(
  output: readonly OpencodeMessage[], boundary: number, runEnd: number, recallId: string,
): number {
  if (runEnd <= boundary) return boundary;
  let exact = -1;
  let greater = -1;
  for (let index = boundary; index < runEnd; index += 1) {
    const other = receiptRecallAt(output, index);
    if (other === null) continue;
    if (other === recallId) exact = index;
    else if (greater < 0 && other > recallId) greater = index;
  }
  return exact >= 0 ? exact + 1 : greater >= 0 ? greater : runEnd;
}

function placeReceiptGroups(
  pendingAt: ReadonlyMap<number, readonly PendingReceipt[]>,
  output: readonly OpencodeMessage[],
): ReadonlyMap<number, readonly OpencodeMessage[]> {
  const placements = new Map<number, OpencodeMessage[]>();
  for (const boundary of [...pendingAt.keys()].sort((left, right) => left - right)) {
    const group = [...(pendingAt.get(boundary) ?? [])].sort((left, right) =>
      (left.recallId === right.recallId
        ? left.order - right.order
        : left.recallId < right.recallId ? -1 : 1));
    const runEnd = receiptRunEnd(output, boundary);
    for (const item of group) {
      const at = receiptInsertionIndex(output, boundary, runEnd, item.recallId);
      const placed = placements.get(at) ?? [];
      placed.push(item.message);
      placements.set(at, placed);
    }
  }
  return placements;
}

function interleaveReceipts(
  output: readonly OpencodeMessage[],
  placements: ReadonlyMap<number, readonly OpencodeMessage[]>,
): OpencodeMessage[] {
  const derived: OpencodeMessage[] = [];
  for (let position = 0; position <= output.length; position += 1) {
    derived.push(...(placements.get(position) ?? []));
    const message = output[position];
    if (message !== undefined) derived.push(message);
  }
  return derived;
}

interface DerivationView {
  readonly derived: readonly OpencodeMessage[];
  readonly messages: readonly OpencodeMessage[];
  readonly output: readonly OpencodeMessage[];
  readonly sessionId: string;
  readonly snapshotIds: readonly string[];
  readonly cut: number;
  readonly locationByNode: ReadonlyMap<string, NodeLocation>;
  readonly removedParts: ReadonlyMap<number, ReadonlySet<number>>;
  readonly replacedParts: ReadonlyMap<number, ReadonlyMap<number, OpencodeToolResultPart>>;
  readonly forgotten: readonly string[];
  readonly keptTexts: ReadonlyMap<NodeId, string>;
  readonly appendMessages: readonly (OpencodeMessage | null)[];
  readonly revert: ValidatedRevert;
}

function derivedRefusalOf(view: DerivationView): OpencodeDerivationRefusal | null {
  const {
    derived, messages, output, sessionId, snapshotIds, cut, locationByNode, removedParts,
    replacedParts, forgotten, keptTexts, appendMessages, revert,
  } = view;
  let derivedLocations: readonly NodeLocation[];
  try {
    derivedLocations = projectEntries(derived, sessionId);
  } catch (error) {
    return refuse('unsupported', 'unknown-part-shape',
      `the derived array does not project: ${messageOf(error)}`);
  }
  const derivedIds = derivedLocations.map(item => item.nodeId);
  const derivedSet = new Set(derivedIds);
  const cutEntryIndex = locationByNode.get(snapshotIds[cut] ?? '')?.entryIndex ?? messages.length;
  let cursor = 0;
  for (let entryIndex = 0; entryIndex < cutEntryIndex; entryIndex += 1) {
    const message = messages[entryIndex];
    if (message === undefined) continue;
    if (removedParts.has(entryIndex) || replacedParts.has(entryIndex)) {
      return refuse('unsupported', 'system-head',
        `the plan would drop or rebuild message ${String(entryIndex)}, which lies in the prefix`);
    }
    if (output[cursor] !== message) {
      return refuse('unsupported', 'unknown-part-shape',
        `message ${String(entryIndex)} of the prefix did not survive by reference`);
    }
    cursor += 1;
  }
  for (const id of forgotten) {
    const keptText = keptTexts.get(id);
    if (keptText === undefined) {
      if (derivedSet.has(id)) {
        return refuse('host-error', 'node-missing', `the derived array still holds ${id}`);
      }
      continue;
    }
    const derivedLocation = derivedLocations.find(location => location.nodeId === id);
    const site = derivedLocation?.kind === 'unit' && derivedLocation.parts.length === 2
      ? derivedLocation.parts[1] : undefined;
    const part = site === undefined ? undefined : derived[site.entryIndex]?.content[site.partIndex];
    const payload = isToolResultPart(part) ? opencodeTextPayload(part) : null;
    if (payload === null || payload.text !== keptText) {
      return refuse('host-error', 'node-missing',
        `the derived array does not carry the kept lines of ${id}`);
    }
  }
  const lost = lostKeptNode(revert.survivors, {
    messages, derived, derivedIds: derivedSet, locationByNode,
  });
  if (lost !== null) {
    return refuse('host-error', 'node-missing', `the derived array lost the kept node ${lost}`);
  }
  for (const [n, append] of revert.appends.entries()) {
    const message = appendMessages[n];
    if (message === null || derived.filter(item => item === message).length !== 1) {
      return refuse('host-error', 'node-missing',
        `receipt ${append.noteId} does not appear exactly once in the derived array`);
    }
  }
  return null;
}

export function deriveOpencodeRevert(
  request: ApplyRequest, messages: readonly OpencodeMessage[],
  index: OpencodeAppliedPlanIndex = new Map(),
  closedEpisodeNodes: ReadonlySet<NodeId> | null = null,
): OpencodeDerivation {
  const admitted = admitRevert(request, index);
  if (!admitted.ok) return admitted.refusal;
  const { intent, revert, sessionId } = admitted.value;
  const { application } = request;

  const projected = projectRevertArray(messages, sessionId);
  if (!projected.ok) return projected.refusal;
  const { currentIds, locationByNode, results } = projected.value;

  const partialKeeps = admittedPartialKeeps(application);
  if (!partialKeeps.ok) return partialKeeps.refusal;

  const restorations = restorationsIn(messages, sessionId);
  const receipts = renderRevertReceipts({
    revert, intent, messages, index, currentIds, locationByNode, restorations,
    records: new Map(application.appendRecords.map(record => [record.recordId, record])),
    existingReceipts: existingReceiptsByRecall(messages, intent.intentId),
  });
  if (!receipts.ok) return receipts.refusal;
  const {
    texts: receiptTexts, arrayReceipts, renderedByRecall, recallByForgotten,
  } = receipts.value;

  const replay = replayDerivationOf({
    messages, intent, revert, receiptTexts, renderedByRecall, restorations, currentIds,
    partialKeeps: partialKeeps.value, locationByNode,
  });
  if (replay !== null) return replay;

  const approved = approvedSnapshotIds(messages, sessionId, currentIds, revert, partialKeeps.value);
  if (!approved.ok) return approved.refusal;
  const snapshotIds = approved.value;

  const cutPlan = forgottenNodesOf(revert, snapshotIds);
  if (!cutPlan.ok) return cutPlan.refusal;
  const { cut, forgotten } = cutPlan.value;

  const removals = planRevertRemovals({
    messages, sessionId, forgotten, locationByNode, partialKeeps: partialKeeps.value,
    recallByForgotten, restorations, currentIds, index, closedEpisodeNodes,
  });
  if (!removals.ok) return removals.refusal;
  const { removedParts, replacedParts, keptTexts } = removals.value;

  const built = buildRevertOutput(messages, removedParts, replacedParts);
  const placed = placeRevertReceipts({
    revert, intent, forgotten, receiptTexts, arrayReceipts,
    output: built.output, locationByNode,
    receiptSlotOf: receiptSlotsOf(messages, results, built.slotOfInputEntry),
  });
  if (!placed.ok) return placed.refusal;
  const { appendMessages, placements, output } = placed.value;

  const derived = interleaveReceipts(output, placements);

  const reasoningProblem = reasoningMismatch(reasoningSites(messages), reasoningSites(derived));
  if (reasoningProblem !== null) {
    return refuse('host-error', 'reasoning-loss', reasoningProblem);
  }

  const problem = derivedRefusalOf({
    derived, messages, output, sessionId, snapshotIds, cut, locationByNode, removedParts,
    replacedParts, forgotten, keptTexts, appendMessages, revert,
  });
  if (problem !== null) return problem;

  return {
    status: 'staged', messages: derived, receiptTexts: renderedByRecall,
    restores: [...restorations.values()],
  };
}
