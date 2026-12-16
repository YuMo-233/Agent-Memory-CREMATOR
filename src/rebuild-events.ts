
import { canonicalManifestBytes, receiptLine, sha256Sync } from '@cremator/core';
import type {
  ArchiveRecord, HashedRange, RecallManifest, RecallManifestPart, RecallPart,
  RecallRecord,
} from '@cremator/core';
import type { RebuildPlan } from './rebuild-plan.js';
import { checkpointKindLabel } from './checkpoint-card.js';

export interface RebuildContentBlock {
  readonly type: string;
  readonly [field: string]: unknown;
}

export interface RebuildMessage {
  readonly id: string;
  readonly role: string;
  readonly content: readonly RebuildContentBlock[];
  readonly source: { readonly kind: string; readonly [field: string]: unknown };
  readonly [field: string]: unknown;
}

export type RebuildOrigin =
  | { readonly seq: number; readonly type: 'assistant/message'; readonly message: RebuildMessage }
  | { readonly seq: number; readonly type: 'tool/result'; readonly message: RebuildMessage;
      readonly error?: unknown; readonly meta?: unknown }
  | { readonly seq: number; readonly type: 'user/message' | 'system/message'; readonly message: RebuildMessage }
  | { readonly seq: number; readonly type: 'developer/message'; readonly message: RebuildMessage;
      readonly headerSeq?: number };

export type RebuildRemovedUnit =
  | {
    readonly kind: 'tool-call-arguments';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytes: Uint8Array;
    readonly callId: string;
    readonly callOrdinal: number;
    readonly toolName: string | null;
  }
  | {
    readonly kind: 'assistant-reasoning';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytes: Uint8Array;
    readonly blockOrdinals: readonly number[];
    readonly turnOrdinal: number;
    readonly stepOrdinal: number;
  }
  | {
    readonly kind: 'checkpoint-card';
    readonly unitId: string;
    readonly nodeId: string;
    /** The card's exact visible text bytes, banked whole. */
    readonly bytes: Uint8Array;
    /** The card's declared source kind (never `user`). */
    readonly sourceKind: string;
    /** The card's origin log seq, named by its receipt line. */
    readonly seq: number;
  };

export type RebuildRowType =
  | 'compaction/prune' | 'user/message' | 'assistant/message' | 'tool/call'
  | 'tool/result' | 'system/message' | 'developer/message';

export const COPY_ROW_OFFSET = 2;

export type RebuildRow =

  | {
    readonly kind: 'price';
    readonly type: 'compaction/prune';
    readonly data: {
      readonly shadowedRange: { readonly start: number; readonly end: number };
      readonly shadowedSeqs: readonly number[];
      readonly shadowedTokenCount: number;
    };
    readonly surfaceOp: null;
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  | {
    readonly kind: 'replacement';
    readonly type: 'user/message';
    readonly data: {
      readonly id: string;
      readonly role: 'user';
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
      readonly source: { readonly kind: 'cremator-receipt' };
    };
    readonly surfaceOp: { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
    readonly sourceEventSeqs: readonly number[];
    readonly ownSources: readonly number[];
  }

  | {
    readonly kind: 'assistant-copy';
    readonly type: 'assistant/message';
    readonly data: {
      readonly turn: number;
      readonly step: number;
      readonly message: RebuildMessage;
      readonly stream: readonly [];
      readonly crematorCopy: true;
    };
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  | {
    readonly kind: 'call-copy';
    readonly type: 'tool/call';
    readonly data: {
      readonly turn: number;
      readonly step: number;
      readonly callId: string;
      readonly name: string;
      readonly arguments: string;
      readonly crematorCopy: true;
    };
    readonly surfaceOp: null;
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  | {
    readonly kind: 'result-copy';
    readonly type: 'tool/result';
    readonly data: {
      readonly turn: number;
      readonly step: number;
      readonly message: RebuildMessage;
      readonly error?: unknown;
      readonly meta?: unknown;
      readonly crematorCopy: true;
    };
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly number[];
  }

  | {
    readonly kind: 'message-copy';
    readonly type: 'user/message';
    readonly data: RebuildMessage;
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  | {
    readonly kind: 'message-copy';
    readonly type: 'system/message' | 'developer/message';
    readonly data: {
      readonly turn: number;
      readonly step: number;
      readonly message: RebuildMessage;
      readonly headerSeq?: number;
      readonly crematorCopy: true;
    };
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  };

export interface RebuildBlock {
  readonly rows: readonly RebuildRow[];
  readonly archives: readonly ArchiveRecord[];
  readonly receiptText: string;
}

export interface RebuildBlockInput {
  readonly plan: RebuildPlan;
  readonly sessionId: string;
  readonly turn: number;
  readonly step: number;
  readonly shadowedTokenCount: number;
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
  readonly newMessageId: () => string;
}

export function argumentsMarkerFor(recallId: string): string {
  if (recallId.length === 0) {
    throw new Error('cremator: an arguments marker needs a recall id');
  }
  return JSON.stringify({ cremator: 'removed', v: 1, recall: recallId });
}

export function receiptSlotFor(unit: RebuildRemovedUnit): string {
  if (unit.kind === 'tool-call-arguments') {
    const name = unit.toolName === null ? '' : `${unit.toolName} `;
    return `${name}(call #${String(unit.callOrdinal)}) arguments`;
  }
  if (unit.kind === 'checkpoint-card') {
    return `checkpoint ${checkpointKindLabel(unit.sourceKind, 'unknown')} seq ${String(unit.seq)}`;
  }
  return `reasoning turn ${String(unit.turnOrdinal)} step ${String(unit.stepOrdinal)}`;
}

/** The visible text of one stored message's content blocks. */
function textOfContent(content: readonly RebuildContentBlock[]): string {
  return content
    .filter(block => typeof block === 'object' && block !== null
      && block.type === 'text' && typeof block['text'] === 'string')
    .map(block => block['text'] as string).join('');
}

/**
 * Build the one block a plan asks for: the rows and the archive rows. Throws on
 * inconsistent unit facts, so a throw lands before the first append and is
 * refused whole (`rebuild-refused`); the commit maps that throw to the refusal.
 */
export function buildRebuild(input: RebuildBlockInput): RebuildBlock {
  const units = new Map<string, RebuildRemovedUnit>();
  const archives: ArchiveRecord[] = [];
  const recallIdByUnit = new Map<string, string>();
  const receiptLines: string[] = [];
  for (const removal of input.plan.removals) {
    const unit = input.removedUnits.get(removal.unitId);
    if (unit === undefined) {
      throw new Error(`cremator: no decided facts for removed unit ${removal.unitId}`);
    }
    if (unit.kind !== removal.kind) {
      throw new Error(`cremator: removed unit ${removal.unitId} changed kind`);
    }
    if (sha256Sync(unit.bytes) !== removal.digest) {
      throw new Error(`cremator: removed unit ${removal.unitId} changed bytes`);
    }
    if (unit.kind === 'checkpoint-card') {
      const origin = input.origins.get(removal.nodeSeq);
      if (origin === undefined || origin.type !== 'user/message'
        || origin.message.source?.kind !== unit.sourceKind
        || sha256Sync(new TextEncoder().encode(textOfContent(origin.message.content)))
          !== removal.digest) {
        throw new Error(`cremator: removed checkpoint ${removal.unitId} is not the card at `
          + `seq ${String(removal.nodeSeq)}`);
      }
    }
    units.set(removal.unitId, unit);
    const archive = archiveRowFor(unit, input);
    archives.push(archive);
    recallIdByUnit.set(removal.unitId, archive.recall.id);
    receiptLines.push(receiptLine({
      path: receiptSlotFor(unit), ranges: [], label: null, recallId: archive.recall.id,
    }));
  }
  const receiptText = receiptLines.join('\n');

  const rows: RebuildRow[] = [
    {
      kind: 'price', type: 'compaction/prune',
      data: {
        shadowedRange: input.plan.shadowedRange,
        shadowedSeqs: input.plan.shadowedSeqs,
        shadowedTokenCount: input.shadowedTokenCount,
      },
      surfaceOp: null, sourceEventSeqs: [], ownSources: [],
    },
    {
      kind: 'replacement', type: 'user/message',
      data: {
        id: input.newMessageId(),
        role: 'user',
        content: [{ type: 'text', text: receiptText }],
        source: { kind: 'cremator-receipt' },
      },
      surfaceOp: {
        op: 'replace',
        startSeq: input.plan.shadowedRange.start,
        endSeq: input.plan.shadowedRange.end,
      },
      sourceEventSeqs: [...input.plan.shadowedSeqs],
      ownSources: [0],
    },
  ];

  const blockByCallId = new Map<string, RebuildContentBlock>();
  const rowByCallId = new Map<string, number>();
  for (const copy of input.plan.copies) {
    if (copy.kind === 'assistant') {
      const origin = input.origins.get(copy.seq);
      if (origin === undefined || origin.type !== 'assistant/message') {
        throw new Error(`cremator: no assistant origin at seq ${String(copy.seq)}`);
      }
      const removed = copy.removedUnitIds.map(unitId => {
        const unit = units.get(unitId);
        if (unit === undefined) {
          throw new Error(`cremator: no decided facts for removed unit ${unitId}`);
        }
        return unit;
      });
      const message: RebuildMessage = {
        ...origin.message,
        id: input.newMessageId(),
        ...keptContent(origin.message, removed, recallIdByUnit),
      };
      rows.push({
        kind: 'assistant-copy', type: 'assistant/message',
        data: { turn: input.turn, step: input.step, message, stream: [], crematorCopy: true },
        surfaceOp: 'append', sourceEventSeqs: [], ownSources: [],
      });
      for (const block of message.content) {
        const callId = block['id'];
        if (block.type === 'tool-call' && typeof callId === 'string') {
          blockByCallId.set(callId, block);
        }
      }
      continue;
    }
    if (copy.kind === 'tool-call') {
      const block = blockByCallId.get(copy.callId);
      if (block === undefined) {
        throw new Error(`cremator: no copied block advertises ${copy.callId}`);
      }
      rows.push({
        kind: 'call-copy', type: 'tool/call',
        data: { turn: input.turn, step: input.step, callId: copy.callId,
          ...callFactsOf(block), crematorCopy: true },
        surfaceOp: null, sourceEventSeqs: [], ownSources: [],
      });
      rowByCallId.set(copy.callId, rows.length - 1);
      continue;
    }
    if (copy.kind === 'tool-result') {
      const origin = input.origins.get(copy.seq);
      if (origin === undefined || origin.type !== 'tool/result') {
        throw new Error(`cremator: no tool result origin at seq ${String(copy.seq)}`);
      }
      const callRow = rowByCallId.get(copy.callId);
      if (callRow === undefined) {
        throw new Error(`cremator: result for ${copy.callId} cites no copied call row`);
      }
      rows.push({
        kind: 'result-copy', type: 'tool/result',
        data: {
          turn: input.turn, step: input.step,
          message: { ...origin.message, id: input.newMessageId() },
          ...(origin.error === undefined ? {} : { error: origin.error }),
          ...(origin.meta === undefined ? {} : { meta: origin.meta }),
          crematorCopy: true,
        },
        surfaceOp: 'append', sourceEventSeqs: [], ownSources: [callRow],
      });
      continue;
    }
    const origin = input.origins.get(copy.seq);
    if (origin === undefined || origin.type === 'assistant/message' || origin.type === 'tool/result') {
      throw new Error(`cremator: no ${copy.role} origin at seq ${String(copy.seq)}`);
    }
    const message: RebuildMessage = { ...origin.message, id: input.newMessageId() };
    if (origin.type === 'user/message') {
      rows.push({
        kind: 'message-copy', type: 'user/message',
        data: { ...message, source: { ...message.source, crematorCopy: true } },
        surfaceOp: 'append', sourceEventSeqs: [], ownSources: [],
      });
      continue;
    }
    rows.push({
      kind: 'message-copy', type: origin.type,
      data: {
        turn: input.turn, step: input.step, message,
        ...(origin.type === 'developer/message' && origin.headerSeq !== undefined
          ? { headerSeq: origin.headerSeq } : {}),
        crematorCopy: true,
      },
      surfaceOp: 'append', sourceEventSeqs: [], ownSources: [],
    });
  }

  return { rows, archives, receiptText };
}

function archiveRowFor(unit: RebuildRemovedUnit, input: RebuildBlockInput): ArchiveRecord {
  const sha = sha256Sync(unit.bytes);
  const removedRange: HashedRange = {
    range: { startByte: 0, endByteExclusive: unit.bytes.byteLength },
    sha256: sha,
  };
  const manifestPart: RecallManifestPart = {
    source: { nodeId: unit.nodeId, sha256: sha, byteLength: unit.bytes.byteLength },
    blobSha256: sha,
    removedRanges: [removedRange],
  };
  const manifest: RecallManifest = {
    version: 1, sessionId: input.sessionId, parts: [manifestPart],
  };
  const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
  const parts: RecallPart[] = [{
    source: manifestPart.source, bytes: unit.bytes, removedRanges: [removedRange],
  }];
  const recall: RecallRecord = {
    id: `recall:sha256:${manifestSha256}`, manifestSha256, manifest, parts,
  };
  return {
    ruleId: 'rebuild',
    removalId: `rebuild:${unit.nodeId}`,
    operationKind: 'verdict',
    episodeId: null,
    title: unit.kind === 'tool-call-arguments' ? 'tool-call arguments'
      : unit.kind === 'assistant-reasoning' ? 'assistant reasoning'
        : 'context checkpoint',
    recall,
  };
}

function keptContent(message: RebuildMessage, removed: readonly RebuildRemovedUnit[],
  recallIdByUnit: ReadonlyMap<string, string>): Pick<RebuildMessage, 'content' | 'source'> {
  const drop = new Set<number>();
  const markers = new Map<string, string>();
  for (const unit of removed) {
    if (unit.kind === 'assistant-reasoning') {
      for (const ordinal of unit.blockOrdinals) drop.add(ordinal);
      continue;
    }
    if (unit.kind !== 'tool-call-arguments') continue;
    const recallId = recallIdByUnit.get(unit.unitId);
    if (recallId === undefined) {
      throw new Error(`cremator: no recall id for removed unit ${unit.unitId}`);
    }
    markers.set(unit.callId, argumentsMarkerFor(recallId));
  }
  const kept: RebuildContentBlock[] = [];
  for (const [index, block] of message.content.entries()) {
    if (drop.has(index)) {
      if (block.type !== 'reasoning') {
        throw new Error(`cremator: content index ${String(index)} is ${block.type}, not a reasoning block`);
      }
      continue;
    }
    const callId = block['id'];
    const marker = typeof callId === 'string' ? markers.get(callId) : undefined;
    if (marker !== undefined) {
      if (block.type !== 'tool-call') {
        throw new Error(`cremator: call ${callId as string} sits in a ${block.type} block`);
      }
      kept.push({ ...block, arguments: marker });
      continue;
    }
    kept.push(block);
  }
  const { source } = message;
  const replay = source['replayState'];
  if (drop.size > 0 && typeof replay === 'object' && replay !== null
    && 'blocks' in replay && Array.isArray(replay.blocks)
    && replay.blocks.length === message.content.length
    && replay.blocks.every((block, index) => block?.type === message.content[index]?.type)) {
    const blocks = replay.blocks.filter((_, index) => !drop.has(index));
    return { content: kept, source: { ...source, replayState: { ...replay, blocks } } };
  }
  return { content: kept, source };
}

function callFactsOf(block: RebuildContentBlock): { readonly name: string; readonly arguments: string } {
  const name = block['name'];
  const args = block['arguments'];
  if (typeof name !== 'string' || typeof args !== 'string') {
    throw new Error('cremator: a copied tool-call block lacks its name or arguments');
  }
  return { name, arguments: args };
}
