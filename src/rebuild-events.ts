/**
 * The stored rebuild's row builder: one plan in, the block's ordered appends
 * and the removed units' ledger archive rows out. Pure — it appends nothing,
 * mints no ledger intent and imports no host package (ISSUE-684). The commit
 * that writes the rows and their pre-check live in their own modules.
 *
 * The rows follow one fixed order: the price event, the receipt
 * replacement, then the plan's copies in log order. No row carries a type of
 * our own (ADR-0085 decision 1): the block writes only the dsh event types the
 * host already knows. A row that cites a row of the same block names it by
 * index in `ownSources` — the price event under the replacement, a `tool/call`
 * copy under its result copy — because a seq exists only after the host's
 * append returns; the writer fills the landed seqs in.
 *
 * The copies keep the old tool-call ids, get new message ids, carry the open
 * turn and step, and have an empty stream and no usage (ruling 2026-11-29). A
 * removed arguments block keeps its call id and name and carries the compact
 * JSON marker in the arguments' place; a removed reasoning block is dropped
 * whole, never sliced (ADR-0085 decision 3). The user copy carries no turn and
 * step: the type has none.
 *
 * The receipt is one line per forgotten unit, never more and never fewer, and
 * lines of different units are never merged (ADR-0085 decision 4). Each line is
 * the product's own `receiptLine` with no label, and the `<path>` slot is a
 * name per kind, taken from the ask table's row label: an arguments unit is
 * `<tool name> (call #<n>) arguments`, a call with no tool name is
 * `(call #<n>) arguments` — the word is never doubled — and a reasoning unit is
 * `reasoning turn <n> step <n>`.
 *
 * Every removed unit gets one ledger archive row (`ArchiveRecord`): the unit's
 * exact bytes banked under a manifest and recall id minted with the exported
 * canonical bytes and hash, so the id agrees with `ledger.prepare`'s own check.
 */

import { canonicalManifestBytes, receiptLine, sha256Sync } from '@cremator/core';
import type {
  ArchiveRecord, HashedRange, RecallManifest, RecallManifestPart, RecallPart,
  RecallRecord,
} from '@cremator/core';
import type { RebuildPlan } from './rebuild-plan.js';
import { checkpointKindLabel } from './checkpoint-card.js';

/** One content block of a message the copies read; the host's own block shapes. */
export interface RebuildContentBlock {
  readonly type: string;
  readonly [field: string]: unknown;
}

/** The message object inside one event's data, as the host stores it. */
export interface RebuildMessage {
  readonly id: string;
  readonly role: string;
  readonly content: readonly RebuildContentBlock[];
  readonly source: { readonly kind: string; readonly [field: string]: unknown };
  readonly [field: string]: unknown;
}

/**
 * One origin event the copies read, by its log seq. A `tool/call` origin is
 * never read: the copied call row repeats its own block's name and arguments,
 * so the copied assistant message is the one source of the pair.
 */
export type RebuildOrigin =
  | { readonly seq: number; readonly type: 'assistant/message'; readonly message: RebuildMessage }
  | { readonly seq: number; readonly type: 'tool/result'; readonly message: RebuildMessage;
      readonly error?: unknown; readonly meta?: unknown }
  | { readonly seq: number; readonly type: 'user/message' | 'system/message'; readonly message: RebuildMessage }
  | { readonly seq: number; readonly type: 'developer/message'; readonly message: RebuildMessage;
      readonly headerSeq?: number };

/**
 * One removed unit's judged facts, keyed by unit id. The bytes are the unit's
 * exact bytes, the ones the pass's digest was taken over. The slot facts are
 * the ask table's own: the call occurrence and the tool name for arguments,
 * the turn and step ordinals for reasoning.
 */
export type RebuildRemovedUnit =
  | {
    readonly kind: 'tool-call-arguments';
    readonly unitId: string;
    /** The scope node the tracker minted the unit from. */
    readonly nodeId: string;
    readonly bytes: Uint8Array;
    /** The call whose block carries the payload; the block keeps id and name. */
    readonly callId: string;
    /** The call number the ask table showed the agent. */
    readonly callOrdinal: number;
    /** The tool name the ask table showed; null is the bare-word row. */
    readonly toolName: string | null;
  }
  | {
    readonly kind: 'assistant-reasoning';
    readonly unitId: string;
    readonly nodeId: string;
    readonly bytes: Uint8Array;
    /** The message content indices the unit holds; dropped whole, never sliced. */
    readonly blockOrdinals: readonly number[];
    /** The turn and step the ask table showed. */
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

/** The dsh event types the block writes; never a type of our own. */
export type RebuildRowType =
  | 'compaction/prune' | 'user/message' | 'assistant/message' | 'tool/call'
  | 'tool/result' | 'system/message' | 'developer/message';

/**
 * The rows of the block that stand before the plan's copies: the price event
 * and the receipt replacement. A copy's row index is its copy index plus this.
 */
export const COPY_ROW_OFFSET = 2;

/** One append of the block, in order. The writer turns each row into one append. */
export type RebuildRow =

  /** The price event: the bar and the breakdown move only with it. */
  | {
    readonly kind: 'price';
    readonly type: 'compaction/prune';
    readonly data: {
      readonly shadowedRange: { readonly start: number; readonly end: number };
      readonly shadowedSeqs: readonly number[];
      readonly shadowedTokenCount: number;
    };
    /** Log-only: not on the surface. */
    readonly surfaceOp: null;
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  /** The receipt replacement over the whole span; cites the shadowed nodes and the price row. */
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

  /** An assistant copy: kept blocks only, empty stream, no usage, no interrupted. */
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

  /** The log-only call row a result copy needs before it; equal to its block. */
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

  /** A tool result copy, empty content included; cites its `tool/call` copy. */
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

  /** A user copy, verbatim but for the new id: the type's data is the message itself. */
  | {
    readonly kind: 'message-copy';
    readonly type: 'user/message';
    readonly data: RebuildMessage;
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  }

  /** A system or developer copy, verbatim but for the new id. */
  | {
    readonly kind: 'message-copy';
    readonly type: 'system/message' | 'developer/message';
    readonly data: {
      readonly turn: number;
      readonly step: number;
      readonly message: RebuildMessage;
      /** The developer copy keeps its own `headerSeq`. */
      readonly headerSeq?: number;
      readonly crematorCopy: true;
    };
    readonly surfaceOp: 'append';
    readonly sourceEventSeqs: readonly [];
    readonly ownSources: readonly [];
  };

/** One rebuild's whole write: the appends in order, and the ledger's archive rows. */
export interface RebuildBlock {
  /** The rows in append order: the price row, the replacement, then the copies. */
  readonly rows: readonly RebuildRow[];
  /** One archive row per removed unit, in the plan's removal order. */
  readonly archives: readonly ArchiveRecord[];
  /** The receipt the replacement carries: one line per unit, joined by newlines. */
  readonly receiptText: string;
}

/** The builder's whole input: the plan, the commit's own facts and the judged units. */
export interface RebuildBlockInput {
  /** The plan the block writes; a refused plan never reaches here. */
  readonly plan: RebuildPlan;
  /** The session the manifests name. */
  readonly sessionId: string;
  /** The turn and step open at the commit: the listener's own payload. */
  readonly turn: number;
  readonly step: number;
  /** The meter's price over the shadowed nodes. */
  readonly shadowedTokenCount: number;
  /** The origin events the copies read, by log seq. */
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  /** The removed units' judged facts, by unit id. */
  readonly removedUnits: ReadonlyMap<string, RebuildRemovedUnit>;
  /** The new message ids; the host's own mint is `randomUUID` (src/port.ts). */
  readonly newMessageId: () => string;
}

/**
 * The compact marker a removed arguments block carries in the arguments' place:
 * valid JSON by construction, the call's id and name kept, the recall id inside
 * so the model can ask the bytes back (ADR-0085 decision 3).
 */
export function argumentsMarkerFor(recallId: string): string {
  if (recallId.length === 0) {
    throw new Error('cremator: an arguments marker needs a recall id');
  }
  return JSON.stringify({ cremator: 'removed', v: 1, recall: recallId });
}

/**
 * The receipt's `<path>` slot: a name per kind, from the ask table's row label.
 * The word `arguments` is never doubled: a call with no tool name reads
 * `(call #<n>) arguments`.
 */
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
  // The plan's own contract first: every removal's unit is present, of the
  // plan's kind, and its bytes still digest to the judged digest. A miss is a
  // caller bug, not transcript data.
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
    // The floor line, one per unit, no label (ADR-0085 decision 4): the
    // product's own `receiptLine` with the kind's slot in the path place.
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
      // Every shadowed seq, and the price row appended right before this row;
      // the writer fills the price row's landed seq in.
      sourceEventSeqs: [...input.plan.shadowedSeqs],
      ownSources: [0],
    },
  ];

  // The copied block per advertised call id, and the row index per copied call
  // row, so a result copy cites the `tool/call` appended right before it.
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
        content: keptContent(origin.message, removed, recallIdByUnit),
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
        // Equal to its block: the row repeats the name and arguments the copied
        // message advertises, marker included.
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
      // A user copy carries no turn and step: the type has none, and its data
      // is the message itself — the host's `UserMessage`, flat, not a
      // `{ message }` wrapper.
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

/**
 * One removed unit's archive row: the exact bytes banked whole, under the
 * manifest and recall id the ledger's own construction mints. The row's
 * `operationKind`, `ruleId` and `removalId` follow the projection's shapes
 * (ADR-0082 decision 4), ported to this lane's rule id.
 */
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
  // The same identity `manifestSha256` and `recallIdFor` mint: canonical
  // bytes, one hash.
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

/**
 * The assistant copy's kept blocks: a removed reasoning block is dropped whole,
 * a removed arguments block keeps its id and name and carries the marker, and
 * every other block stands as it is (ADR-0085 decision 3).
 */
function keptContent(message: RebuildMessage, removed: readonly RebuildRemovedUnit[],
  recallIdByUnit: ReadonlyMap<string, string>): readonly RebuildContentBlock[] {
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
  return kept;
}

/** The copied call row's facts, read from the block the message advertises. */
function callFactsOf(block: RebuildContentBlock): { readonly name: string; readonly arguments: string } {
  const name = block['name'];
  const args = block['arguments'];
  if (typeof name !== 'string' || typeof args !== 'string') {
    throw new Error('cremator: a copied tool-call block lacks its name or arguments');
  }
  return { name, arguments: args };
}
