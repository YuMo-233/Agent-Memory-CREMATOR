import type {
  ArchiveRecord, ByteRange, NodeId, RenderedRecord, ValidatedRevert,
} from '@cremator/core';
import { complementByteRanges, revertBytes, sha256Sync } from '@cremator/core';

export type DshSurfaceType =
  | 'system/message' | 'developer/message' | 'user/message' | 'assistant/message' | 'tool/result';
export type DshAppendableType = Exclude<DshSurfaceType, 'assistant/message'>;

export interface DshContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
}

export interface DshSurfaceNode {
  readonly id: string;
  readonly seq: number;
  readonly type: DshSurfaceType;
  readonly blocks: readonly DshContentBlock[];
  readonly callId?: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface DshSurfaceIntent {
  readonly surfaceOp: { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
  readonly sourceEventSeqs: readonly number[];
}

export interface DshPriceRow {
  readonly shadowedRange: { readonly start: number; readonly end: number };
  readonly shadowedSeqs: readonly number[];
  readonly shadowedTokenCount: number;
}

export interface DshRevertSession {
  surface(): readonly DshSurfaceNode[];
  nextSeq(): number;
  append(
    type: DshAppendableType, data: Readonly<Record<string, unknown>>, intent: DshSurfaceIntent,
  ): { readonly seq: number };
  shadowedTokenCount?(seqs: readonly number[]): number;
  appendPriceRow?(data: DshPriceRow): { readonly seq: number };
}

export type DshRevertRefusalCode =
  | 'assistant-replacement'
  | 'multi-node-tool-result'
  | 'span-out-of-range'
  | 'system-head'
  | 'tool-pair-imbalance'
  | 'unsupported-content'
  | 'plan-shape'
  | 'price-unavailable';

export interface DshRevertAppend {
  readonly type: DshAppendableType;
  readonly data: Readonly<Record<string, unknown>>;
  readonly surfaceOp: { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
  readonly sourceEventSeqs: readonly number[];
}

export interface DshAppendRefusal {
  readonly status: 'refused';
  readonly code: DshRevertRefusalCode;
  readonly detail: string;
}

export interface DshAppendPlan {
  readonly status: 'planned';
  readonly append: DshRevertAppend;
}

export interface DshAppendSequence {
  readonly status: 'sequenced';
  readonly appends: readonly DshRevertAppend[];
}

export type DshAppendDecision = DshAppendPlan | DshAppendRefusal;
export type DshSequenceDecision = DshAppendSequence | DshAppendRefusal;

export interface DshPartialKeep {
  readonly nodeId: NodeId;
  readonly sourceBytes: Uint8Array;
  readonly keptRanges: readonly ByteRange[];
  readonly removedRanges: readonly ByteRange[];
}

export type DshPartialKeepSet =
  | { readonly status: 'derived'; readonly keeps: ReadonlyMap<NodeId, DshPartialKeep> }
  | { readonly status: 'invalid'; readonly detail: string };

export const NO_PARTIAL_KEEPS: DshPartialKeepSet = { status: 'derived', keeps: new Map() };

export function partialKeepsFromArchives(archives: readonly ArchiveRecord[]): DshPartialKeepSet {
  const keeps = new Map<NodeId, DshPartialKeep>();
  for (const archive of archives) {
    if (archive.operationKind !== 'verdict') continue;
    for (const part of archive.recall.parts) {
      const nodeId = part.source.nodeId;
      if (keeps.has(nodeId)) {
        return { status: 'invalid', detail: `Two archived decisions name ${nodeId}` };
      }
      if (part.bytes.length !== part.source.byteLength
        || sha256Sync(part.bytes) !== part.source.sha256) {
        return { status: 'invalid', detail: `The archived body of ${nodeId} differs from its source` };
      }
      const removedRanges: ByteRange[] = [];
      for (const span of part.removedRanges) {
        const { startByte, endByteExclusive } = span.range;
        if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByteExclusive)
          || startByte < 0 || endByteExclusive <= startByte
          || endByteExclusive > part.bytes.length) {
          return { status: 'invalid', detail: `An archived range of ${nodeId} is out of bounds` };
        }
        if (sha256Sync(part.bytes.slice(startByte, endByteExclusive)) !== span.sha256) {
          return { status: 'invalid', detail: `An archived removed range of ${nodeId} differs from its hash` };
        }
        removedRanges.push({ startByte, endByteExclusive });
      }
      let kept: readonly ByteRange[];
      try {
        kept = complementByteRanges(part.bytes.length, removedRanges);
      } catch {
        return { status: 'invalid',
          detail: `The archived ranges of ${nodeId} are unordered, overlapping or out of bounds` };
      }
      if (kept.length === 0) continue;
      keeps.set(nodeId, {
        nodeId, sourceBytes: new Uint8Array(part.bytes), keptRanges: kept, removedRanges,
      });
    }
  }
  return { status: 'derived', keeps };
}

export type DshRevertOutcome =
  | { readonly status: 'applied'; readonly seq: number; readonly append: DshRevertAppend;
      readonly appends: readonly DshRevertAppend[];
      readonly surface: readonly DshSurfaceNode[] }
  | DshAppendRefusal
  | { readonly status: 'unknown'; readonly detail: string; readonly append: DshRevertAppend;
      readonly landed: number };

const refused = (code: DshRevertRefusalCode, detail: string): DshAppendRefusal =>
  ({ status: 'refused', code, detail });

const encoder = new TextEncoder();

export function revertPlanSha256(revert: ValidatedRevert): string {
  const { planSha256: _sealed, ...approved } = revert;
  void _sealed;
  return sha256Sync(revertBytes(approved));
}

export function planRevertAppend(
  revert: ValidatedRevert, receipts: readonly RenderedRecord[],
  surface: readonly DshSurfaceNode[], nextSeq: number,
  partialKeeps: DshPartialKeepSet = NO_PARTIAL_KEEPS,
): DshAppendDecision {
  const resolved = resolveSpan(revert, receipts, surface, partialKeeps);
  if ('code' in resolved) return resolved;
  const { startIdx, endIdx, shadowed, records, keptByNode } = resolved;
  const start = shadowed[0];
  if (start === undefined) return refused('plan-shape', 'The span is empty');
  if (start.type === 'assistant/message') {
    return refused('assistant-replacement', 'dsh never accepts an assistant/message replacement');
  }
  if (start.type === 'tool/result' && shadowed.length > 1) {
    return refused('multi-node-tool-result', 'A tool/result replacement is single-node and content-only');
  }
  const end = shadowed[shadowed.length - 1];
  if (end === undefined) return refused('plan-shape', 'The span is empty');
  const startSeq = start.seq, endSeq = end.seq;
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq < 0
    || startSeq > endSeq || endSeq >= nextSeq) {
    return refused('span-out-of-range',
      `Span ${startSeq}..${endSeq} is not two current surface nodes before ${nextSeq}`);
  }

  const indexById = new Map<string, number>();
  surface.forEach((node, index) => { if (!indexById.has(node.id)) indexById.set(node.id, index); });
  const survivors = new Set(revert.survivors);
  const rebuilt = placeReceipts(revert.appends, records, surface, survivors,
    startIdx, endIdx, indexById, keptByNode);
  if ('code' in rebuilt) return rebuilt;
  if (rebuilt.blocks.length === 0) {
    return refused('plan-shape', 'An empty replacement would delete the tail with zero tokens');
  }
  const unbalanced = pairingFailure([
    ...surface.slice(0, startIdx).map(pairView),
    { type: start.type, ...(start.callId === undefined ? {} : { callId: start.callId }),
      blocks: rebuilt.blocks },
    ...surface.slice(endIdx + 1).map(pairView),
  ]);
  if (unbalanced !== null) return refused('tool-pair-imbalance', unbalanced);
  const data = replacementData(start, rebuilt.blocks);
  if (data === null) return refused('plan-shape', `A ${start.type} node holds no message payload`);

  return { status: 'planned', append: { type: start.type, data,
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: shadowed.map(node => node.seq) } };
}

interface ResolvedSpan {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly shadowed: readonly DshSurfaceNode[];
  readonly forgotten: readonly DshSurfaceNode[];
  readonly records: ReadonlyMap<string, RenderedRecord>;
  readonly keptByNode: ReadonlyMap<NodeId, DshPartialKeep>;
}

function resolveSpan(
  revert: ValidatedRevert, receipts: readonly RenderedRecord[],
  surface: readonly DshSurfaceNode[], partialKeeps: DshPartialKeepSet,
): ResolvedSpan | DshAppendRefusal {
  if (partialKeeps.status === 'invalid') {
    return refused('plan-shape', `The archived partial keeps are unusable: ${partialKeeps.detail}`);
  }
  const keptByNode = partialKeeps.keeps;
  const first = revert.appends[0];
  if (first === undefined) return refused('plan-shape', 'A revert holds at least one tombstone');
  const records = new Map(receipts.map(record => [record.recordId, record]));
  for (const entry of revert.appends) {
    if (!records.has(entry.noteId)) {
      return refused('plan-shape', `Tombstone ${entry.noteId} is not part of the application`);
    }
  }

  const indexById = new Map<string, number>();
  surface.forEach((node, index) => { if (!indexById.has(node.id)) indexById.set(node.id, index); });
  const startIdx = revert.cutIndex;
  if (!Number.isSafeInteger(startIdx) || startIdx < 0 || startIdx >= surface.length) {
    return refused('span-out-of-range', `Cut ${startIdx} is outside the surface of ${surface.length} nodes`);
  }
  const start = surface[startIdx];
  if (start === undefined) return refused('span-out-of-range', 'The cut names no surface node');
  const tail = first.afterNodeId;
  if (tail !== null && indexById.get(tail) !== startIdx - 1) {
    return refused('plan-shape', `Tombstone ${first.noteId} does not anchor on the prefix tail`);
  }

  const survivors = new Set(revert.survivors);
  if (survivors.has(start.id)) return refused('plan-shape', 'The cut names a survivor, not a forgotten node');
  let endIdx = -1;
  for (let index = startIdx; index < surface.length; index++) {
    const node = surface[index];
    if (node !== undefined && !survivors.has(node.id)) endIdx = index;
  }
  if (endIdx < startIdx) return refused('plan-shape', 'The plan names no forgotten node at or after its cut');
  const expected = surface.slice(startIdx).filter(node => survivors.has(node.id)).map(node => node.id);
  if (!sameOrder(revert.survivors, expected)) {
    return refused('plan-shape', 'Survivors differ from the surface nodes after the cut');
  }
  const shadowed = surface.slice(startIdx, endIdx + 1);
  const forgotten = shadowed.filter(node => !survivors.has(node.id));
  if (revert.appends.length !== forgotten.length) {
    return refused('plan-shape', 'A revert holds exactly one tombstone per forgotten surface node');
  }
  for (const [nodeId, keep] of keptByNode) {
    const node = forgotten.find(candidate => candidate.id === nodeId);
    if (node === undefined) {
      return refused('plan-shape', `Partial keep ${nodeId} names no forgotten node inside the span`);
    }
    const current = textOnly(node);
    if ('code' in current) return current;
    if (!sameBytes(current.bytes, keep.sourceBytes)) {
      return refused('plan-shape', `Partial keep ${nodeId} does not match the surface node it shadows`);
    }
  }

  if (startIdx === 0) {
    return refused('system-head', 'A replacement span may never start at surface node 0');
  }
  return { startIdx, endIdx, shadowed, forgotten, records, keptByNode };
}

export function planRevertPerNode(
  revert: ValidatedRevert, receipts: readonly RenderedRecord[],
  surface: readonly DshSurfaceNode[], nextSeq: number,
  partialKeeps: DshPartialKeepSet = NO_PARTIAL_KEEPS,
): DshSequenceDecision {
  const resolved = resolveSpan(revert, receipts, surface, partialKeeps);
  if ('code' in resolved) return resolved;
  const { shadowed, forgotten, records, keptByNode } = resolved;
  if (!Array.isArray(revert.perNode) || revert.perNode.length !== forgotten.length) {
    return refused('plan-shape', 'A per-node fallback holds one replacement per forgotten node');
  }
  const start = shadowed[0];
  if (start === undefined) return refused('plan-shape', 'The span is empty');
  if (start.type === 'assistant/message') {
    return refused('assistant-replacement', 'dsh never accepts an assistant/message replacement');
  }

  const appends: DshRevertAppend[] = [];
  const projected: DshPairView[] = [];
  let forgottenIndex = 0;
  for (const node of surface) {
    const target = forgotten[forgottenIndex];
    if (target === undefined || target.id !== node.id) {
      projected.push(pairView(node));
      continue;
    }
    const entry = revert.perNode[forgottenIndex];
    if (entry === undefined) return refused('plan-shape', 'A per-node replacement is missing');
    if (entry.nodeId !== node.id) {
      return refused('plan-shape', `A per-node replacement names ${entry.nodeId}, not ${node.id}`);
    }
    if (entry.noteId !== revert.appends[forgottenIndex]?.noteId) {
      return refused('plan-shape',
        `The per-node replacement for ${node.id} does not hold its own tombstone`);
    }
    if (node.type === 'assistant/message') {
      return refused('assistant-replacement', 'dsh never accepts an assistant/message replacement');
    }
    if (!Number.isSafeInteger(node.seq) || node.seq < 0 || node.seq >= nextSeq) {
      return refused('span-out-of-range',
        `Node ${node.id} at seq ${String(node.seq)} is not a current surface node before ${nextSeq}`);
    }
    const content = perNodeBlocks(node, entry.noteId, records, keptByNode);
    if ('code' in content) return content;
    const data = replacementData(node, content.blocks);
    if (data === null) return refused('plan-shape', `A ${node.type} node holds no message payload`);
    appends.push({ type: node.type, data,
      surfaceOp: { op: 'replace', startSeq: node.seq, endSeq: node.seq },
      sourceEventSeqs: [node.seq] });
    projected.push({ type: node.type,
      ...(node.callId === undefined ? {} : { callId: node.callId }), blocks: content.blocks });
    forgottenIndex += 1;
  }
  if (forgottenIndex !== forgotten.length) {
    return refused('plan-shape', 'A per-node replacement names no forgotten surface node');
  }
  const unbalanced = pairingFailure(projected);
  if (unbalanced !== null) return refused('tool-pair-imbalance', unbalanced);
  return { status: 'sequenced', appends };
}

function perNodeBlocks(
  node: DshSurfaceNode, noteId: string, records: ReadonlyMap<string, RenderedRecord>,
  keptByNode: ReadonlyMap<NodeId, DshPartialKeep>,
): { readonly blocks: readonly DshContentBlock[] } | DshAppendRefusal {
  const record = records.get(noteId);
  if (record === undefined) return refused('plan-shape', `Tombstone ${noteId} is missing`);
  const blocks: DshContentBlock[] = [];
  const keptDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const keep = keptByNode.get(node.id);
  if (keep !== undefined) {
    for (const range of keep.keptRanges) {
      const bytes = keep.sourceBytes.subarray(range.startByte, range.endByteExclusive);
      let text: string;
      try {
        text = keptDecoder.decode(bytes);
      } catch {
        return refused('unsupported-content',
          `The kept bytes of ${node.id} are not UTF-8 text a rebuilt message can hold`);
      }
      blocks.push({ type: 'text', text });
    }
  }
  blocks.push({ type: 'text', text: new TextDecoder('utf-8').decode(record.bytes) });
  return { blocks };
}

function placeReceipts(
  appends: ValidatedRevert['appends'], records: ReadonlyMap<string, RenderedRecord>,
  surface: readonly DshSurfaceNode[], survivors: ReadonlySet<string>,
  startIdx: number, endIdx: number, indexById: ReadonlyMap<string, number>,
  keptByNode: ReadonlyMap<NodeId, DshPartialKeep>,
): { readonly blocks: readonly DshContentBlock[] } | DshAppendRefusal {
  const tailId = surface[startIdx - 1]?.id ?? null;
  const tailBlocks: DshContentBlock[] = [];
  const anchored = new Map<string, DshContentBlock[]>();
  const receiptOf = new Set<NodeId>();
  const decoder = new TextDecoder('utf-8');
  const keptDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const forgotten = surface.slice(startIdx, endIdx + 1).filter(node => !survivors.has(node.id));
  for (const [index, entry] of appends.entries()) {
    const node = forgotten[index];
    const record = records.get(entry.noteId);
    if (node === undefined) {
      return refused('plan-shape', 'A revert holds a tombstone for no forgotten node');
    }
    if (record === undefined) return refused('plan-shape', `Tombstone ${entry.noteId} is missing`);
    if (receiptOf.has(node.id)) return refused('plan-shape', `Two tombstones name ${node.id}`);
    receiptOf.add(node.id);
    const anchor = entry.afterNodeId;
    let group: DshContentBlock[];
    if (anchor === null || anchor === tailId) {
      group = tailBlocks;
    } else {
      const anchorIndex = indexById.get(anchor);
      if (anchorIndex === undefined || anchorIndex < startIdx || anchorIndex > endIdx
        || !survivors.has(anchor)) {
        return refused('plan-shape', `Tombstone ${entry.noteId} anchors outside the replaced span`);
      }
      const existing = anchored.get(anchor);
      if (existing === undefined) {
        group = [];
        anchored.set(anchor, group);
      } else {
        group = existing;
      }
    }
    const keep = keptByNode.get(node.id);
    if (keep !== undefined) {
      for (const range of keep.keptRanges) {
        const bytes = keep.sourceBytes.subarray(range.startByte, range.endByteExclusive);
        let text: string;
        try {
          text = keptDecoder.decode(bytes);
        } catch {
          return refused('unsupported-content',
            `The kept bytes of ${node.id} are not UTF-8 text a rebuilt message can hold`);
        }
        group.push({ type: 'text', text });
      }
    }
    group.push({ type: 'text', text: decoder.decode(record.bytes) });
  }
  const blocks: DshContentBlock[] = [...tailBlocks];
  for (let index = startIdx; index <= endIdx; index++) {
    const node = surface[index];
    if (node === undefined || !survivors.has(node.id)) continue;
    for (const block of node.blocks) {
      if (block.type !== 'text' || typeof block.text !== 'string') {
        return refused('unsupported-content',
          `Survivor ${node.id} has a ${block.type} block a rebuilt message cannot hold`);
      }
      blocks.push({ type: 'text', text: block.text });
    }
    blocks.push(...(anchored.get(node.id) ?? []));
  }
  return { blocks };
}

function replacementData(
  node: DshSurfaceNode, blocks: readonly DshContentBlock[],
): Readonly<Record<string, unknown>> | null {
  if (node.type === 'user/message') return { ...node.data, content: blocks };
  const message = node.data['message'];
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  return { ...node.data, message: { ...(message as Record<string, unknown>), content: blocks } };
}

interface DshPairView {
  readonly type: DshSurfaceType;
  readonly callId?: string;
  readonly blocks: readonly DshContentBlock[];
}

function pairView(node: DshSurfaceNode): DshPairView {
  return { type: node.type, ...(node.callId === undefined ? {} : { callId: node.callId }),
    blocks: node.blocks };
}

function pairingFailure(nodes: readonly DshPairView[]): string | null {
  let pending: Set<string> | null = null;
  const unsettled = (): string | null => pending !== null && pending.size > 0
    ? `Tool calls ${[...pending].join(', ')} have no result before the next message` : null;
  for (const node of nodes) {
    if (node.type === 'assistant/message') {
      const blocked = unsettled();
      if (blocked !== null) return blocked;
      const calls = new Set<string>();
      for (const block of node.blocks) {
        if (block.type !== 'tool-call') continue;
        if (typeof block.id !== 'string' || block.id.length === 0) return 'A tool call has no id';
        if (calls.has(block.id)) return `Tool call ${block.id} is duplicated`;
        calls.add(block.id);
      }
      pending = calls;
      continue;
    }
    if (node.type === 'tool/result') {
      if (node.callId === undefined || node.callId.length === 0) return 'A tool result names no call';
      if (pending === null || !pending.delete(node.callId)) {
        return `Tool result ${node.callId} has no matching call`;
      }
      continue;
    }
    if (node.type === 'user/message') {
      const blocked = unsettled();
      if (blocked !== null) return blocked;
    }
  }
  return unsettled();
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textOnly(
  node: DshSurfaceNode,
): { readonly bytes: Uint8Array } | DshAppendRefusal {
  const parts: string[] = [];
  for (const block of node.blocks) {
    if (block.type !== 'text' || typeof block.text !== 'string') {
      return refused('unsupported-content',
        `Node ${node.id} has a ${block.type} block a partial keep cannot hold`);
    }
    parts.push(block.text);
  }
  const text = parts.join('');
  const encoded = encoder.encode(text);
  try {
    if (strictDecoder.decode(encoded) !== text) {
      return refused('unsupported-content', `Node ${node.id} is not plain UTF-8 text`);
    }
  } catch {
    return refused('unsupported-content', `Node ${node.id} is not plain UTF-8 text`);
  }
  return { bytes: encoded };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function priceAppends(session: DshRevertSession, appends: readonly DshRevertAppend[]):
  { readonly ok: true; readonly rows: readonly DshPriceRow[];
    readonly write: (data: DshPriceRow) => { readonly seq: number } }
  | { readonly ok: false; readonly refusal: DshAppendRefusal } {
  const meter = session.shadowedTokenCount;
  const write = session.appendPriceRow;
  if (meter === undefined || write === undefined) {
    return { ok: false, refusal: refused('price-unavailable',
      'The host session has no shadow-price meter, so a replacement cannot be priced') };
  }
  const rows: DshPriceRow[] = [];
  for (const append of appends) {
    const seqs = [...append.sourceEventSeqs];
    let count: number;
    try {
      count = meter.call(session, seqs);
    } catch (error) {
      return { ok: false, refusal: refused('price-unavailable',
        `The host meter failed for seqs ${seqs.join(', ')}: ${messageOf(error)}`) };
    }
    if (!Number.isFinite(count) || count < 0) {
      return { ok: false, refusal: refused('price-unavailable',
        `The host meter returned ${String(count)} for seqs ${seqs.join(', ')}`) };
    }
    rows.push({ shadowedRange: { start: append.surfaceOp.startSeq, end: append.surfaceOp.endSeq },
      shadowedSeqs: seqs, shadowedTokenCount: count });
  }
  return { ok: true, rows, write: data => write.call(session, data) };
}

export function applyValidatedRevert(
  session: DshRevertSession, revert: ValidatedRevert, receipts: readonly RenderedRecord[],
  partialKeeps: DshPartialKeepSet = NO_PARTIAL_KEEPS,
): DshRevertOutcome {
  const surface = session.surface();
  const nextSeq = session.nextSeq();
  const planned = planRevertAppend(revert, receipts, surface, nextSeq, partialKeeps);
  if (planned.status === 'planned') {
    const { append } = planned;
    const priced = priceAppends(session, [append]);
    if (!priced.ok) return priced.refusal;
    const row = priced.rows[0];
    if (row === undefined) return refused('plan-shape', 'A planned append holds one price row');
    let seq: number;
    let priceSeq: number | undefined;
    try {
      priceSeq = priced.write(row).seq;
      seq = session.append(append.type, append.data,
        { surfaceOp: append.surfaceOp, sourceEventSeqs: append.sourceEventSeqs }).seq;
    } catch (error) {
      return { status: 'unknown', append, landed: 0,
        detail: priceSeq === undefined
          ? `The price row failed: ${messageOf(error)}`
          : `The price row landed at seq ${String(priceSeq)}; the replacement failed: ${messageOf(error)}` };
    }
    return { status: 'applied', seq, appends: [append], append, surface: session.surface() };
  }
  if (planned.code !== 'multi-node-tool-result') return planned;
  const sequenced = planRevertPerNode(revert, receipts, surface, nextSeq, partialKeeps);
  if ('code' in sequenced) return sequenced;
  const priced = priceAppends(session, sequenced.appends);
  if (!priced.ok) return priced.refusal;

  const issued: DshRevertAppend[] = [];
  let lastSeq = -1;
  for (const [index, append] of sequenced.appends.entries()) {
    const row = priced.rows[index];
    if (row === undefined) return refused('plan-shape', 'Every per-node append holds one price row');
    let priceSeq: number | undefined;
    try {
      priceSeq = priced.write(row).seq;
      lastSeq = session.append(append.type, append.data,
        { surfaceOp: append.surfaceOp, sourceEventSeqs: append.sourceEventSeqs }).seq;
    } catch (error) {
      return { status: 'unknown', append, landed: issued.length,
        detail: priceSeq === undefined
          ? `The price row failed: ${messageOf(error)}`
          : `The price row landed at seq ${String(priceSeq)}; the replacement failed: ${messageOf(error)}` };
    }
    issued.push(append);
  }
  const last = issued[issued.length - 1];
  if (last === undefined) return refused('plan-shape', 'A per-node fallback holds at least one append');
  return { status: 'applied', seq: lastSeq, appends: issued, append: last, surface: session.surface() };
}
