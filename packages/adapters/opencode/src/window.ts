
import type { UnitId } from '@cremator/core';
import { receiptLine, toBytes } from '@cremator/core';
import type { OpencodeMessage, OpencodeTextPart } from './host.js';
import { opencodeMessageKey, opencodeReasoningNodeId } from './snapshot.js';
import {
  applyWindowUnitRemovals, OPENCODE_ARGUMENTS_RECEIPT_FIELD,
} from './scope-apply.js';
import type {
  WindowUnitRemoval, WindowUnitRemovalOptions, WindowUnitRemovalOutcome,
} from './scope-apply.js';

const REASONING_RECEIPT_TARGET = 'reasoning';

export interface StoredWindowBuild {
  readonly window: readonly OpencodeMessage[];
  readonly summary: string;
  readonly outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>;
  readonly receiptBytes: ReadonlyMap<UnitId, number>;
}

function withoutMetadata(message: OpencodeMessage): OpencodeMessage {
  if (!('metadata' in message)) return message;
  const copy: Record<string, unknown> = { ...message };
  delete copy['metadata'];
  return copy as OpencodeMessage;
}

function reasoningMessageIndex(
  messages: readonly OpencodeMessage[], nodeId: string, sessionId: string,
): number {
  for (let index = 0; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (candidate === undefined || candidate.role !== 'assistant') continue;
    if (opencodeReasoningNodeId(sessionId, opencodeMessageKey(candidate, index)) === nodeId) {
      return index;
    }
  }
  return -1;
}

function reasoningReceiptSite(
  messages: readonly OpencodeMessage[], unitNodeId: string, sessionId: string,
): number {
  const assistantIndex = reasoningMessageIndex(messages, unitNodeId, sessionId);
  if (assistantIndex < 0) return -1;
  const callIds = new Set(messages[assistantIndex]?.content
    .filter(part => part.type === 'tool-call' && typeof part['id'] === 'string')
    .map(part => part['id'] as string) ?? []);
  let site = assistantIndex;
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const carriesResult = messages[index]?.content.some(part =>
      part.type === 'tool-result' && callIds.has(part['id'] as string)) === true;
    if (carriesResult) site = index;
  }
  return site;
}

function reasoningReceiptLine(
  unit: WindowUnitRemoval['unit'], label: string | null,
): string {
  return receiptLine({ path: REASONING_RECEIPT_TARGET, ranges: [], label, recallId: unit.recallId });
}

const WINDOW_RECEIPT_ID_PREFIX = 'racoons-window:';

function windowReceiptMessage(line: string, recallId: string): OpencodeMessage {
  return { id: `${WINDOW_RECEIPT_ID_PREFIX}${recallId}`, role: 'user',
    content: [{ type: 'text', text: line }] };
}

function argumentsReceiptLine(
  messages: readonly OpencodeMessage[], callId: string,
): string | null {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool-call' && part['id'] === callId) {
        const input = part['input'];
        const line = input !== null && typeof input === 'object'
          ? (input as Record<string, unknown>)[OPENCODE_ARGUMENTS_RECEIPT_FIELD]
          : undefined;
        return typeof line === 'string' ? line : null;
      }
    }
  }
  return null;
}

export function insertReasoningReceipts(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>,
  sessionId: string,
): readonly OpencodeMessage[] {
  const insertions: { readonly site: number; readonly line: string; readonly recallId: string }[] = [];
  for (const removal of removals) {
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    if (removal.unit.kind !== 'assistant-reasoning') continue;
    const site = reasoningReceiptSite(messages, removal.unit.nodeId, sessionId);
    if (site < 0) continue;
    insertions.push({ site, line: reasoningReceiptLine(removal.unit, removal.label),
      recallId: removal.unit.recallId });
  }
  if (insertions.length === 0) return messages;
  const withReceipts = [...messages];
  for (let at = insertions.length - 1; at >= 0; at -= 1) {
    const insertion = insertions[at];
    if (insertion === undefined) continue;
    withReceipts.splice(insertion.site + 1, 0,
      windowReceiptMessage(insertion.line, insertion.recallId));
  }
  return withReceipts;
}

export function buildStoredRemovalWindow(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): StoredWindowBuild {
  const stripped = messages.map(withoutMetadata);
  const { messages: folded, outcomes } =
    applyWindowUnitRemovals(stripped, removals, options);

  const summaryLines: string[] = [];
  const receiptBytes = new Map<UnitId, number>();
  const insertions: { readonly site: number; readonly line: string; readonly recallId: string }[] = [];
  for (const removal of removals) {
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    if (removal.unit.kind === 'assistant-reasoning') {
      const site = reasoningReceiptSite(folded, removal.unit.nodeId, options.sessionId);
      if (site >= 0) {
        const line = reasoningReceiptLine(removal.unit, removal.label);
        insertions.push({ site, line, recallId: removal.unit.recallId });
        summaryLines.push(line);
        receiptBytes.set(removal.unit.unitId, toBytes(line).byteLength);
      }
    } else {
      const address = removal.unit.address;
      if (address.kind === 'tool-call-arguments') {
        const line = argumentsReceiptLine(folded, address.callId);
        if (line !== null) {
          summaryLines.push(line);
          receiptBytes.set(removal.unit.unitId, toBytes(line).byteLength);
        }
      }
    }
  }

  const window = [...folded];
  for (let at = insertions.length - 1; at >= 0; at -= 1) {
    const insertion = insertions[at];
    if (insertion === undefined) continue;
    window.splice(insertion.site + 1, 0, windowReceiptMessage(insertion.line, insertion.recallId));
  }
  return {
    window: JSON.parse(JSON.stringify(window)) as OpencodeMessage[],
    summary: summaryLines.join('\n'),
    outcomes,
    receiptBytes,
  };
}

export function windowKeepsTheRestGate(
  before: readonly OpencodeMessage[],
  window: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): string | null {
  const name = 'window-keeps-the-rest';
  const { messages: folded, outcomes } =
    applyWindowUnitRemovals(before.map(withoutMetadata), removals, options);

  const expected = [...folded];
  for (let at = removals.length - 1; at >= 0; at -= 1) {
    const removal = removals[at];
    if (removal === undefined) continue;
    if (removal.unit.kind !== 'assistant-reasoning') continue;
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    const site = reasoningReceiptSite(folded, removal.unit.nodeId, options.sessionId);
    if (site < 0) return `${name}: the receipt site of ${removal.unit.unitId} is gone`;
    expected.splice(site + 1, 0,
      windowReceiptMessage(reasoningReceiptLine(removal.unit, removal.label), removal.unit.recallId));
  }
  const expectedBytes = JSON.parse(JSON.stringify(expected.map(withoutMetadata)));

  if (window.length !== expected.length) {
    return `${name}: the window holds ${window.length} messages, the array asked for ${expected.length}`;
  }
  for (let index = 0; index < expected.length; index += 1) {
    const got = window[index];
    const want = expectedBytes[index];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      return `${name}: message ${String(index)} differs from the array the hook received`;
    }
  }
  return null;
}
