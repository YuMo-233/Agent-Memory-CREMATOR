import { createHash } from 'node:crypto';
import type {
  AssistantReasoningNode, ByteRange, CheckpointCardNode, MessageNode, MessageProvenance,
  RacoonsRecordNode, ToolCallArgumentsNode, ToolEvidence, ToolResultNode, TranscriptNode,
} from '@cremator/core';
import { deriveToolEvidence } from './evidence.js';
import type { DshEvidenceInput } from './evidence.js';

interface DshItemBase {
  readonly id: string;
  readonly turnOrdinal: number;
  readonly stepOrdinal: number;
  readonly bytes: Uint8Array;
  readonly toolCallIds?: readonly string[];
  readonly [field: string]: unknown;
}

export interface DshMessageItem extends DshItemBase {
  readonly role: MessageNode['role'];
  readonly recordId?: never;
  readonly provenance?: MessageProvenance;
}

export interface DshToolResultItem extends DshItemBase, DshEvidenceInput {
  readonly role: 'tool';
  readonly callId: string;
  readonly callArguments?: string;
  readonly evidence?: ToolEvidence;
  readonly embeddedRecords?: readonly ByteRange[];
}

export interface DshRecordItem extends DshItemBase {
  readonly role: MessageNode['role'];
  readonly recordId: string;
}

export interface DshToolCallArgumentsItem extends DshItemBase {
  readonly role: 'tool';
  readonly kind: 'tool-call-arguments';
  readonly callId: string;
  readonly parentMessageId: string;
  readonly toolName?: string;
  readonly targetPath?: string;
}

export interface DshAssistantReasoningItem extends DshItemBase {
  readonly role: 'assistant';
  readonly kind: 'assistant-reasoning';
  readonly parentMessageId: string;
  readonly blockOrdinals: readonly number[];
}

/**
 * One replacement checkpoint card on the surface as its own scope item: a
 * `user/message` whose `surfaceOp` replaced a range (not an append) and whose
 * declared `source.kind` is not `user`. `bytes` are the card's visible text;
 * the card's surface message node stays in the transcript, named by
 * `parentMessageId`.
 */
export interface DshCheckpointCardItem extends DshItemBase {
  readonly role: 'user';
  readonly kind: 'checkpoint-card';
  readonly parentMessageId: string;
  readonly sourceKind: string;
}

/** The node kinds that live in `SessionSnapshot.scopeNodes`, never in `nodes`. */
export type DshScopeItem =
  | DshToolCallArgumentsItem
  | DshAssistantReasoningItem
  | DshCheckpointCardItem;

export type DshTranscriptItem =
  | DshMessageItem
  | DshToolResultItem
  | DshRecordItem
  | DshToolCallArgumentsItem
  | DshAssistantReasoningItem
  | DshCheckpointCardItem;

export interface DshEnvelope<N extends TranscriptNode = TranscriptNode> {
  readonly node: N;
  readonly passthrough: { readonly item: DshTranscriptItem; readonly index: number };
}

function isArgumentsItem(item: DshTranscriptItem): item is DshToolCallArgumentsItem {
  return item.kind === 'tool-call-arguments';
}

function isReasoningItem(item: DshTranscriptItem): item is DshAssistantReasoningItem {
  return item.kind === 'assistant-reasoning';
}

function isCheckpointCardItem(item: DshTranscriptItem): item is DshCheckpointCardItem {
  return item.kind === 'checkpoint-card';
}

/**
 * A transcript item that is a tool RESULT. After ADR-0079 `role === 'tool'`
 * alone names two item kinds, so every result lane narrows through this guard:
 * an arguments item has no `toolName`, `input` or `hostData`, and reading one
 * through a result shape would crash or invent facts.
 */
export function isDshToolResultItem(item: DshTranscriptItem): item is DshToolResultItem {
  return item.role === 'tool' && !isArgumentsItem(item);
}

function isMessageItem(item: DshTranscriptItem): item is DshMessageItem {
  return !isArgumentsItem(item) && !isReasoningItem(item) && !isCheckpointCardItem(item)
    && item.role !== 'tool' && typeof item['recordId'] !== 'string';
}

function isRecordItem(item: DshTranscriptItem): item is DshRecordItem {
  return !isArgumentsItem(item) && !isReasoningItem(item) && !isCheckpointCardItem(item)
    && item.role !== 'tool' && typeof item['recordId'] === 'string';
}

export function toCoreEnvelope(item: DshToolResultItem, index: number): DshEnvelope<ToolResultNode>;
export function toCoreEnvelope(item: DshToolCallArgumentsItem, index: number):
  DshEnvelope<ToolCallArgumentsNode>;
export function toCoreEnvelope(item: DshAssistantReasoningItem, index: number):
  DshEnvelope<AssistantReasoningNode>;
export function toCoreEnvelope(item: DshCheckpointCardItem, index: number):
  DshEnvelope<CheckpointCardNode>;
export function toCoreEnvelope(item: DshTranscriptItem, index: number): DshEnvelope;
export function toCoreEnvelope(item: DshTranscriptItem, index: number): DshEnvelope {
  const bytes = new Uint8Array(item.bytes);
  const base = { id: item.id, turnOrdinal: item.turnOrdinal, stepOrdinal: item.stepOrdinal,
    bytes, byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
  const passthrough = { item: structuredClone(item), index };
  if (isArgumentsItem(item)) {
    return { passthrough, node: { ...base, kind: 'tool-call-arguments', callId: item.callId,
      parentMessageNodeId: item.parentMessageId } };
  }
  if (isReasoningItem(item)) {
    return { passthrough, node: { ...base, kind: 'assistant-reasoning',
      parentMessageNodeId: item.parentMessageId, blockOrdinals: [...item.blockOrdinals] } };
  }
  if (isCheckpointCardItem(item)) {
    return { passthrough, node: { ...base, kind: 'checkpoint-card',
      sourceKind: item.sourceKind, parentMessageNodeId: item.parentMessageId } };
  }
  if (item.role === 'tool') {
    const source = { nodeId: item.id, sha256: base.sha256, byteLength: base.byteLength };
    return { passthrough, node: { ...base, kind: 'tool-result', callId: item.callId,
      ...(item.callArguments === undefined
        ? {} : { callArguments: new TextEncoder().encode(item.callArguments) }),
      evidence: structuredClone(item.evidence ?? deriveToolEvidence(item, source)),
      embeddedRecords: structuredClone(item.embeddedRecords ?? []) } };
  }
  if (typeof item.recordId === 'string') {
    return { passthrough, node: { ...base, kind: 'racoons-record', recordId: item.recordId } };
  }
  return { passthrough, node: { ...base, kind: 'message', role: item.role,
    toolCallIds: [...(item.toolCallIds ?? [])],
    ...(item.provenance === undefined ? {} : { provenance: structuredClone(item.provenance) }) } };
}

export function fromCoreEnvelope(envelope: DshEnvelope): DshTranscriptItem {
  const { node, passthrough } = envelope;
  const original = passthrough.item;
  if (node.id !== original.id || node.turnOrdinal !== original.turnOrdinal
    || node.stepOrdinal !== original.stepOrdinal) throw new Error('Envelope identity changed');
  const owned = structuredClone(original);
  if (node.kind === 'tool-call-arguments') {
    if (!isArgumentsItem(owned) || owned.callId !== node.callId
      || owned.parentMessageId !== node.parentMessageNodeId) {
      throw new Error('Arguments identity changed');
    }
    return { ...owned, bytes: new Uint8Array(node.bytes) };
  }
  if (node.kind === 'assistant-reasoning') {
    if (!isReasoningItem(owned) || owned.parentMessageId !== node.parentMessageNodeId
      || JSON.stringify(owned.blockOrdinals) !== JSON.stringify(node.blockOrdinals)) {
      throw new Error('Reasoning identity changed');
    }
    return { ...owned, bytes: new Uint8Array(node.bytes) };
  }
  if (node.kind === 'tool-result') {
    if (!isDshToolResultItem(owned) || owned.callId !== node.callId) {
      throw new Error('Tool pairing changed');
    }
    return { ...owned, bytes: new Uint8Array(node.bytes),
      ...(owned.evidence !== undefined || node.evidence.sourceRecallId !== null
        ? { evidence: structuredClone(node.evidence) } : {}),
      ...(owned.embeddedRecords !== undefined || node.embeddedRecords.length > 0
        ? { embeddedRecords: structuredClone(node.embeddedRecords) } : {}) };
  }
  if (node.kind === 'checkpoint-card') {
    // The source kind and the card's own message are identity, not payload: a
    // changed kind would relabel the card's producer and a changed parent
    // would name a message the bytes never lived in.
    if (!isCheckpointCardItem(owned) || owned.sourceKind !== node.sourceKind
      || owned.parentMessageId !== node.parentMessageNodeId) {
      throw new Error('Checkpoint card identity changed');
    }
    return { ...owned, bytes: new Uint8Array(node.bytes) };
  }
  if (node.kind === 'message') {
    if (!isMessageItem(owned) || owned.role !== node.role
      || JSON.stringify(owned.toolCallIds ?? []) !== JSON.stringify(node.toolCallIds)) {
      throw new Error('Message envelope changed');
    }
  } else if (!isRecordItem(owned) || owned.recordId !== node.recordId) {
    throw new Error('Record identity changed');
  }
  return { ...owned, bytes: new Uint8Array(node.bytes) };
}

export function toCoreTranscript(items: readonly DshTranscriptItem[]): readonly DshEnvelope[] {
  return items.map((item, index) => toCoreEnvelope(item, index));
}

export function fromCoreTranscript(envelopes: readonly DshEnvelope[]): readonly DshTranscriptItem[] {
  return envelopes.map((envelope, index) => {
    if (envelope.passthrough.index !== index) throw new Error('Transcript ordering changed');
    return fromCoreEnvelope(envelope);
  });
}

export function createDshRecord(node: RacoonsRecordNode): DshRecordItem {
  return { id: node.id, role: 'system', recordId: node.recordId, bytes: new Uint8Array(node.bytes),
    turnOrdinal: node.turnOrdinal, stepOrdinal: node.stepOrdinal };
}
