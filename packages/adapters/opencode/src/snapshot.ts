
import {
  DEFAULT_CONFIG, sha256Sync, splitLineOffsets, toBytes,
} from '@cremator/core';
import type {
  AssistantReasoningNode, CacheState, MessageNode, NodeId, PathEvidence,
  RacoonsRecordNode, RetentionEvidence, Revision, SearchTarget, SessionSnapshot,
  Sha256, ToolCallArgumentsNode, ToolEvidence, ToolResultNode, TranscriptNode,
} from '@cremator/core';
import { createOpencodeToolClassifier } from './classifier.js';
import type { OpencodeToolClassifier } from './classifier.js';
import { opencodeIsErrorResult } from './host.js';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolCallPart, OpencodeToolResultPart,
  OpencodeToolResultValue,
} from './host.js';

export const OPENCODE_RECORD_ID_FIELD = 'racoonsRecordId';

export const OPENCODE_RECORD_PREFIX = 'racoons-record:';

const ADAPTER_RECEIPT_ID_PREFIXES: readonly string[] = [
  OPENCODE_RECORD_PREFIX, 'racoons-window:', 'racoons-tier:',
];

function isAdapterOwnedUserMessage(message: OpencodeMessage): boolean {
  const id = message.id;
  return typeof message.racoonsRecordId === 'string'
    || (typeof id === 'string'
      && ADAPTER_RECEIPT_ID_PREFIXES.some(prefix => id.startsWith(prefix)));
}

export const OPENCODE_NODE_PREFIX = 'oc';

export function opencodeMessageNodeId(sessionId: string, messageKey: string): NodeId {
  return `${OPENCODE_NODE_PREFIX}:${sessionId}:msg:${messageKey}`;
}

export function opencodePartNodeId(
  sessionId: string, messageKey: string, partIndex: number,
): NodeId {
  return `${OPENCODE_NODE_PREFIX}:${sessionId}:part:${messageKey}:${String(partIndex)}`;
}

export function opencodeToolNodeId(sessionId: string, callId: string): NodeId {
  return `${OPENCODE_NODE_PREFIX}:${sessionId}:tool:${callId}`;
}

export function opencodeArgumentsNodeId(sessionId: string, callId: string): NodeId {
  return `${OPENCODE_NODE_PREFIX}:${sessionId}:args:${callId}`;
}

export function opencodeReasoningNodeId(sessionId: string, messageKey: string): NodeId {
  return `${OPENCODE_NODE_PREFIX}:${sessionId}:reason:${messageKey}`;
}

const OPENCODE_SCOPE_FLOOR_BYTES = DEFAULT_CONFIG.protocol.barBytes;

export function opencodeMessageKey(message: OpencodeMessage, index: number): string {
  return typeof message.id === 'string' && message.id.length > 0 ? message.id : `pos:${String(index)}`;
}

export interface OpencodeAttachedEvidence {
  readonly kind: 'part';
  readonly partKey: string;
  readonly partType: string;
  readonly status: string | null;
  readonly displayPath: string | null;
  readonly hostCompaction: boolean;
  readonly sha256: Sha256;
  readonly byteLength: number;
}

export interface OpencodeSnapshot {
  readonly snapshot: SessionSnapshot;
  readonly attached: ReadonlyMap<NodeId, readonly OpencodeAttachedEvidence[]>;
  readonly unanchored: readonly OpencodeAttachedEvidence[];
}

export interface OpencodeSnapshotOptions {
  readonly sessionId: string;
  readonly classifier?: OpencodeToolClassifier;
  readonly completedThroughTurnOrdinal?: number;
  readonly cache?: CacheState;
  readonly retentionEvidence?: readonly RetentionEvidence[];
}

type Emitted =
  | { readonly kind: 'node'; readonly node: TranscriptNode }
  | { readonly kind: 'evidence'; readonly evidence: OpencodeAttachedEvidence };

export interface OpencodeCallSite {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly part: OpencodeToolCallPart;
}

export interface OpencodeResultSite {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly part: OpencodeToolResultPart;
}

export interface OpencodeUnit {
  readonly call: OpencodeCallSite;
  readonly result: OpencodeResultSite;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function contentOf(message: OpencodeMessage): readonly OpencodeContentPart[] {
  return Array.isArray(message.content) ? message.content : [];
}

function textOfContent(content: readonly OpencodeContentPart[]): string {
  return content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

function isMessagePart(part: OpencodeContentPart): boolean {
  return (part.type === 'text' || part.type === 'reasoning')
    && typeof part['text'] === 'string';
}

function isToolCall(part: OpencodeContentPart): part is OpencodeToolCallPart {
  return part.type === 'tool-call' && typeof part['id'] === 'string'
    && part['id'].length > 0 && typeof part['name'] === 'string';
}

function isToolResult(part: OpencodeContentPart): part is OpencodeToolResultPart {
  return part.type === 'tool-result' && typeof part['id'] === 'string'
    && part['id'].length > 0 && typeof part['name'] === 'string'
    && isRecord(part['result']) && typeof (part['result'] as Record<string, unknown>)['type'] === 'string';
}

function recordIdOf(message: OpencodeMessage): string | null {
  const value = message[OPENCODE_RECORD_ID_FIELD];
  if (typeof value === 'string' && value.startsWith(OPENCODE_RECORD_PREFIX)) return value;
  const id = message.id;
  return typeof id === 'string' && id.startsWith(OPENCODE_RECORD_PREFIX) ? id : null;
}

function buildUnits(messages: readonly OpencodeMessage[]): {
  calls: Map<string, OpencodeCallSite>;
  results: Map<string, OpencodeResultSite>;
  units: Map<string, OpencodeUnit>;
} {
  const callSites = new Map<string, OpencodeCallSite[]>();
  const resultSites = new Map<string, OpencodeResultSite[]>();
  messages.forEach((message, messageIndex) => {
    contentOf(message).forEach((part, partIndex) => {
      if (isToolCall(part)) {
        const sites = callSites.get(part.id) ?? [];
        sites.push({ messageIndex, partIndex, part });
        callSites.set(part.id, sites);
      }
      if (isToolResult(part)) {
        const sites = resultSites.get(part.id) ?? [];
        sites.push({ messageIndex, partIndex, part });
        resultSites.set(part.id, sites);
      }
    });
  });
  const calls = new Map<string, OpencodeCallSite>();
  const results = new Map<string, OpencodeResultSite>();
  const units = new Map<string, OpencodeUnit>();
  for (const [id, sites] of callSites) {
    if (sites.length > 1) {
      throw new Error(`tool call ${id} is carried by ${String(sites.length)} call parts`);
    }
    const site = sites[0];
    if (site !== undefined) calls.set(id, site);
  }
  for (const [id, sites] of resultSites) {
    if (sites.length > 1) {
      throw new Error(`tool call ${id} is carried by ${String(sites.length)} result parts`);
    }
    const site = sites[0];
    if (site !== undefined) results.set(id, site);
  }
  for (const [id, call] of calls) {
    const result = results.get(id);
    if (result === undefined) continue;
    if (result.messageIndex < call.messageIndex
      || (result.messageIndex === call.messageIndex && result.partIndex < call.partIndex)) {
      throw new Error(`tool result ${id} precedes its call`);
    }
    units.set(id, { call, result });
  }
  return { calls, results, units };
}

const HOST_EMPTY_TOOL_OUTPUT = '(no tool output)';

export function opencodeUnitText(part: OpencodeToolResultPart): string {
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

function unitBytes(unit: OpencodeUnit): Uint8Array {
  return toBytes(opencodeUnitText(unit.result.part));
}

function orphanResultBytes(part: OpencodeToolResultPart): Uint8Array {
  return toBytes(opencodeUnitText(part));
}

function contentResidueText(result: OpencodeToolResultValue): string {
  if (result.type !== 'content' || !Array.isArray(result.value)) return '';
  const residue = result.value.filter(entry =>
    !(isRecord(entry) && entry['type'] === 'text'
      && typeof entry['text'] === 'string' && entry['text'] !== ''));
  return residue.length === 0 ? '' : canonicalText(residue);
}

function unitCallDigest(unit: OpencodeUnit): string {
  const call = unit.call.part;
  const result = unit.result.part.result;
  return sha256Sync(toBytes(JSON.stringify([
    'call',
    call.name,
    nonempty(call['namespace']),
    Object.hasOwn(call, 'input') ? canonicalText(call.input) : 'no-input-key',
    unit.result.part.name,
    nonempty(unit.result.part['namespace']),
    result.type,
    contentResidueText(result),
  ])));
}

function orphanCallDigest(part: OpencodeToolResultPart): string {
  return sha256Sync(toBytes(JSON.stringify([
    'orphan', part.name, nonempty(part['namespace']), part.result.type,
    contentResidueText(part.result),
  ])));
}

function toolTarget(
  kind: ToolEvidence['kind'], input: Readonly<Record<string, unknown>>,
): SearchTarget | null {
  const candidate = kind === 'read' || kind === 'write'
    ? nonempty(input['path']) ?? nonempty(input['filePath'])
    : kind === 'search' || kind === 'glob'
      ? nonempty(input['pattern']) ?? nonempty(input['query'])
      : null;
  return candidate === null ? null : { key: candidate, label: candidate };
}

const READ_TRUNCATION_NOTICE =
  /\[showing (?:\d+ lines?|lines \d+(?:-\d+)?)[^\]\n]*; full output /u;

function resultValueText(result: OpencodeToolResultValue): string {
  return typeof result.value === 'string'
    ? result.value : (JSON.stringify(result.value) ?? '');
}

function readCoverageOf(
  input: Readonly<Record<string, unknown>>, result: OpencodeToolResultPart,
): PathEvidence['coverage'] | undefined {
  if (Object.hasOwn(input, 'offset') || Object.hasOwn(input, 'limit')) return 'partial';
  if (READ_TRUNCATION_NOTICE.test(resultValueText(result.result))) return undefined;
  return 'full';
}

function toolEvidence(
  name: string, input: Readonly<Record<string, unknown>>,
  result: OpencodeToolResultPart,
  classify: OpencodeToolClassifier, source: ToolEvidence['source'],
): ToolEvidence {
  const kind = classify(name);
  const names = new Set<string>();
  for (const candidate of [input['path'], input['filePath']]) {
    const value = nonempty(candidate);
    if (value !== null) names.add(value);
  }
  const listed = input['paths'];
  if (Array.isArray(listed)) {
    for (const candidate of listed) {
      const value = nonempty(candidate);
      if (value !== null) names.add(value);
    }
  }
  const readText = kind === 'read' ? toBytes(opencodeUnitText(result)) : null;
  const paths: PathEvidence[] = [...names].map(path => {
    const outcome: PathEvidence['outcome'] = kind === 'read'
      ? (opencodeIsErrorResult(result) ? 'miss' : 'hit')
      : 'unknown';
    const coverage = outcome === 'hit' ? readCoverageOf(input, result) : undefined;
    const measured = outcome === 'hit' && readText !== null
      ? { lineCount: splitLineOffsets(readText).length, byteLength: readText.byteLength }
      : { lineCount: null, byteLength: null };
    return {
      pathKey: path, displayPath: path, title: null,
      ...measured, outcome,
      ...(coverage === undefined ? {} : { coverage }),
    };
  });
  return { kind, target: toolTarget(kind, input), paths, source: { ...source },
    sourceRecallId: null,
    ...(opencodeIsErrorResult(result) ? { failed: true } : {}) };
}

function displayPathOf(part: OpencodeContentPart): string | null {
  if (part.type === 'media') {
    const filename = nonempty(part['filename']);
    if (filename !== null) return filename;
    const media = part['media'];
    if (isRecord(media)) {
      const source = media['source'];
      if (isRecord(source)) return nonempty(source['url']);
    }
  }
  return null;
}

function canonicalText(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return sorted;
  }) ?? '';
}

function evidenceOf(part: OpencodeContentPart, partIndex: number): OpencodeAttachedEvidence {
  const bytes = toBytes(canonicalText(part));
  return {
    kind: 'part',
    partKey: isToolCall(part) || isToolResult(part) ? part.id : `p${String(partIndex)}`,
    partType: part.type,
    status: isToolCall(part) ? 'call' : null,
    displayPath: displayPathOf(part),
    hostCompaction: part.type === 'compaction',
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
  };
}

function messageNode(
  id: NodeId, role: MessageNode['role'], toolCallIds: readonly string[],
  turnOrdinal: number, stepOrdinal: number, bytes: Uint8Array,
): MessageNode {
  return { kind: 'message', id, role, toolCallIds: [...toolCallIds],
    turnOrdinal, stepOrdinal, bytes, byteLength: bytes.byteLength, sha256: sha256Sync(bytes) };
}

function unitNode(
  id: NodeId, unit: OpencodeUnit, classify: OpencodeToolClassifier,
  turnOrdinal: number, stepOrdinal: number,
): ToolResultNode {
  const bytes = unitBytes(unit);
  const sha256 = sha256Sync(bytes);
  const input = isRecord(unit.call.part.input)
    ? unit.call.part.input as Readonly<Record<string, unknown>> : {};
  return { kind: 'tool-result', id, callId: unit.call.part.id,
    evidence: toolEvidence(unit.call.part.name, input, unit.result.part, classify,
      { nodeId: id, sha256, byteLength: bytes.byteLength }),
    embeddedRecords: [], turnOrdinal, stepOrdinal, bytes,
    byteLength: bytes.byteLength, sha256 };
}

function orphanResultNode(
  id: NodeId, part: OpencodeToolResultPart, classify: OpencodeToolClassifier,
  turnOrdinal: number, stepOrdinal: number,
): ToolResultNode {
  const bytes = orphanResultBytes(part);
  const sha256 = sha256Sync(bytes);
  return { kind: 'tool-result', id, callId: part.id,
    evidence: toolEvidence(part.name, {}, part, classify,
      { nodeId: id, sha256, byteLength: bytes.byteLength }),
    embeddedRecords: [], turnOrdinal, stepOrdinal, bytes,
    byteLength: bytes.byteLength, sha256 };
}

function recordNode(
  id: NodeId, recordId: string, turnOrdinal: number, stepOrdinal: number, bytes: Uint8Array,
): RacoonsRecordNode {
  return { kind: 'racoons-record', id, recordId, turnOrdinal, stepOrdinal, bytes,
    byteLength: bytes.byteLength, sha256: sha256Sync(bytes) };
}

function attach(emitted: readonly Emitted[]): {
  attached: Map<NodeId, OpencodeAttachedEvidence[]>;
  unanchored: OpencodeAttachedEvidence[];
} {
  const attached = new Map<NodeId, OpencodeAttachedEvidence[]>();
  const unanchored: OpencodeAttachedEvidence[] = [];
  let lastNodeId: NodeId | null = null;
  let pending: OpencodeAttachedEvidence[] = [];
  const flush = (owner: NodeId | null): void => {
    if (pending.length === 0) return;
    if (owner === null) unanchored.push(...pending);
    else {
      const group = attached.get(owner) ?? [];
      group.push(...pending);
      attached.set(owner, group);
    }
    pending = [];
  };
  for (const item of emitted) {
    if (item.kind === 'node') {
      flush(lastNodeId ?? item.node.id);
      lastNodeId = item.node.id;
    } else {
      pending.push(item.evidence);
    }
  }
  flush(lastNodeId);
  return { attached, unanchored };
}

export function deriveOpencodeSnapshot(
  messages: readonly OpencodeMessage[], options: OpencodeSnapshotOptions,
): OpencodeSnapshot {
  const sessionId = options.sessionId;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new TypeError('snapshot derivation requires a non-empty session id');
  }
  const classify = options.classifier ?? createOpencodeToolClassifier();
  const { units } = buildUnits(messages);
  const emitted: Emitted[] = [];
  const scopeNodes: (ToolCallArgumentsNode | AssistantReasoningNode)[] = [];
  const nodeIds = new Set<string>();
  const consumedResults = new Set<string>();
  const addNode = (node: TranscriptNode): void => {
    if (nodeIds.has(node.id)) throw new Error(`duplicate snapshot node id ${node.id}`);
    nodeIds.add(node.id);
    emitted.push({ kind: 'node', node });
  };
  const addEvidence = (part: OpencodeContentPart, partIndex: number): void => {
    emitted.push({ kind: 'evidence', evidence: evidenceOf(part, partIndex) });
  };
  const callDigests = new Map<NodeId, string>();
  const resultKey = (site: OpencodeResultSite): string =>
    `${String(site.messageIndex)}:${String(site.partIndex)}`;

  let turn = 0;
  let step = 0;
  let prompts = 0;

  messages.forEach((message, messageIndex) => {
    const content = contentOf(message);
    const key = opencodeMessageKey(message, messageIndex);
    const recordId = recordIdOf(message);

    if (recordId !== null) {
      addNode(recordNode(opencodeMessageNodeId(sessionId, key), recordId,
        turn, step, toBytes(textOfContent(content))));
      return;
    }

    if (message.role === 'user' || message.role === 'system') {
      for (const part of content) {
        if (isToolCall(part) || isToolResult(part)) {
          throw new Error(`a ${message.role} message carries a tool part; `
            + 'only assistant and tool messages do');
        }
      }
      if (message.role === 'user' && !isAdapterOwnedUserMessage(message)) {
        if (prompts > 0) turn += 1;
        prompts += 1;
      }
      addNode(messageNode(opencodeMessageNodeId(sessionId, key), message.role,
        [], turn, step, toBytes(textOfContent(content))));
      content.forEach((part, partIndex) => {
        if (part.type !== 'text') addEvidence(part, partIndex);
      });
      return;
    }

    if (message.role === 'tool') {
      content.forEach((part, partIndex) => {
        if (isToolCall(part)) {
          throw new Error(`a tool message carries a tool-call part; `
            + 'only assistant messages do');
        }
        if (isToolResult(part)) {
          const unit = units.get(part.id);
          if (unit !== undefined) {
            if (!consumedResults.has(resultKey(unit.result))) {
              throw new Error(`tool result ${part.id} has no processed call`);
            }
            return;
          }
          addNode(orphanResultNode(opencodeToolNodeId(sessionId, part.id), part, classify,
            turn, step));
          callDigests.set(opencodeToolNodeId(sessionId, part.id), orphanCallDigest(part));
          consumedResults.add(`${String(messageIndex)}:${String(partIndex)}`);
          return;
        }
        addEvidence(part, partIndex);
      });
      return;
    }

    step += 1;
    const callIds: string[] = [];
    content.forEach((part) => {
      if (isToolCall(part) && units.has(part.id)) callIds.push(part.id);
    });
    const firstMessagePart = content.findIndex(isMessagePart);
    const firstUnitPart = content.findIndex(part => isToolCall(part) && units.has(part.id));
    const needsEntryNode = callIds.length > 0
      && (firstMessagePart === -1 || (firstUnitPart !== -1 && firstUnitPart < firstMessagePart));
    const blockHead: NodeId | null = needsEntryNode
      ? opencodeMessageNodeId(sessionId, key)
      : (firstMessagePart === -1 ? null : opencodePartNodeId(sessionId, key, firstMessagePart));
    let declared = false;
    if (needsEntryNode) {
      addNode(messageNode(opencodeMessageNodeId(sessionId, key), 'assistant', callIds,
        turn, step, new Uint8Array(0)));
      declared = true;
    }
    content.forEach((part, partIndex) => {
      if (isMessagePart(part)) {
        addNode(messageNode(opencodePartNodeId(sessionId, key, partIndex), 'assistant',
          declared ? [] : callIds, turn, step, toBytes(part['text'] as string)));
        declared = true;
        return;
      }
      if (isToolCall(part)) {
        const unit = units.get(part.id);
        if (unit !== undefined) {
          addNode(unitNode(opencodeToolNodeId(sessionId, part.id), unit, classify,
            turn, step));
          callDigests.set(opencodeToolNodeId(sessionId, part.id), unitCallDigest(unit));
          consumedResults.add(resultKey(unit.result));
          return;
        }
        addEvidence(part, partIndex);
        return;
      }
      if (isToolResult(part)) {
        const unit = units.get(part.id);
        if (unit !== undefined) {
          if (!consumedResults.has(resultKey(unit.result))) {
            throw new Error(`tool result ${part.id} precedes its call`);
          }
          return;
        }
        addNode(orphanResultNode(opencodeToolNodeId(sessionId, part.id), part, classify,
          turn, step));
        callDigests.set(opencodeToolNodeId(sessionId, part.id), orphanCallDigest(part));
        consumedResults.add(`${String(messageIndex)}:${String(partIndex)}`);
        return;
      }
      addEvidence(part, partIndex);
    });

    if (blockHead !== null) {
      const reasoningBlocks = content
        .map((part, partIndex) => ({ part, partIndex }))
        .filter(entry => entry.part.type === 'reasoning'
          && typeof entry.part['text'] === 'string'
          && (entry.part['text'] as string).trim().length > 0);
      if (reasoningBlocks.length > 0) {
        const bytes = toBytes(
          reasoningBlocks.map(entry => entry.part['text'] as string).join('\n'));
        if (bytes.byteLength >= OPENCODE_SCOPE_FLOOR_BYTES) {
          scopeNodes.push({
            kind: 'assistant-reasoning', id: opencodeReasoningNodeId(sessionId, key),
            parentMessageNodeId: blockHead,
            blockOrdinals: reasoningBlocks.map(entry => entry.partIndex),
            turnOrdinal: turn, stepOrdinal: step, bytes,
            byteLength: bytes.byteLength, sha256: sha256Sync(bytes),
          });
        }
      }
      for (const part of content) {
        if (!isToolCall(part) || !units.has(part.id)) continue;
        const bytes = toBytes(JSON.stringify(part['input']) ?? '');
        if (bytes.byteLength < OPENCODE_SCOPE_FLOOR_BYTES) continue;
        scopeNodes.push({
          kind: 'tool-call-arguments', id: opencodeArgumentsNodeId(sessionId, part.id),
          callId: part.id, parentMessageNodeId: blockHead,
          turnOrdinal: turn, stepOrdinal: step, bytes,
          byteLength: bytes.byteLength, sha256: sha256Sync(bytes),
        });
      }
    }
  });

  const { attached, unanchored } = attach(emitted);
  const nodes = emitted.flatMap(item => item.kind === 'node' ? [item.node] : []);
  const digest = JSON.stringify([
    ...emitted.map(item => item.kind === 'node'
      ? ['node', item.node.id, item.node.sha256]
      : ['part', item.evidence.partKey, item.evidence.sha256]),
    ...[...callDigests].map(([id, digestOfCall]) => ['call', id, digestOfCall]),
  ]);
  const revision: Revision = `oc:${String(messages.length)}:${sha256Sync(toBytes(digest))}`;

  const currentTurnOrdinal = turn;
  const suppliedCompleted = options.completedThroughTurnOrdinal;
  const completedThroughTurnOrdinal = typeof suppliedCompleted === 'number'
    && Number.isSafeInteger(suppliedCompleted)
    ? Math.min(turn, Math.max(suppliedCompleted, turn - 1))
    : turn - 1;
  const snapshot: SessionSnapshot = {
    sessionId,
    revision,
    currentTurnOrdinal,
    completedThroughTurnOrdinal,
    currentStepOrdinal: step,
    nodes,
    ...(scopeNodes.length > 0 ? { scopeNodes } : {}),
    cache: options.cache ?? { kind: 'unknown' },
    retentionEvidence: options.retentionEvidence ?? [],
  };
  return { snapshot, attached, unanchored };
}

export function opencodePartEvidence(
  part: OpencodeContentPart, partIndex: number,
): OpencodeAttachedEvidence {
  return evidenceOf(part, partIndex);
}
