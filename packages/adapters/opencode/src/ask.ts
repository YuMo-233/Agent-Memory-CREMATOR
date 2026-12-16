
import {
  DEFAULT_CONFIG, EpisodeTracker, UnitTracker, bulkTableAskMessage,
  isRefusedPruneAnchor, planPrunePass, pruneCorrectionMessage, readJsonl20NoKeepallAnswer,
} from '@cremator/core';
import type {
  BulkTableRow, DedupeClasses, EntryAnswer, Episode, Jsonl20RowRefusalCode, NodeId,
  PruneAnswerRefusalCode, PruneAnswerRow, PruneAskRow, PruneCallFacts, PruneCorrectionReason,
  PrunePassPlan, ProcessingUnit, SessionSnapshot, ToolResultNode, UnitId, WireAnswer, WireStamp,
} from '@cremator/core';
import {
  opencodeBankedRemovalOf, opencodeLiveResults, opencodeRetentionOf,
} from './apply.js';
import type { OpencodeAppliedPlanIndex } from './apply.js';
import type { OpencodeMessage } from './host.js';
import { opencodeToolNodeId } from './snapshot.js';

export const OPENCODE_ASK_GRAMMAR = 'prune-two-option';

export type OpencodeAskGrammar = typeof OPENCODE_ASK_GRAMMAR;

export const OPENCODE_ASK_PROMPT_GRAMMAR = 'jsonl-20-nokeepall';

export type OpencodeAskScope = 'results' | 'expanded';

export interface OpencodeAskPort {
  observe(messages: readonly OpencodeMessage[]): SessionSnapshot;
}

export const OPENCODE_ASK_FLOOR_BYTES = DEFAULT_CONFIG.protocol.barBytes;

export const OPENCODE_ASK_FRAME =
  'The messages above are the production conversation. This message is one table of units still '
  + 'in memory: each row begins with the index you answer with, names the call that produced it, '
  + 'and quotes lines of that unit. Treat the contract, the table and the closing line as '
  + 'instruction, not as content to review.';

export interface OpencodeAskDropped {
  readonly subFloor: number;
  readonly unseen: number;
  readonly asked: number;
  readonly orphan: number;
  readonly contained: number;
  readonly errorResult: number;
  readonly l1Removed: number;
  readonly dedupeRemoved: number;
}

export interface OpencodeAskBatch {
  readonly revision: string;
  readonly round: number;
  readonly plan: PrunePassPlan;
  readonly rows: readonly PruneAskRow[];
  readonly indices: readonly number[];
  readonly stamps: ReadonlyMap<number, WireStamp>;
  readonly unitIds: readonly UnitId[];
  readonly prompt: string | null;
  readonly bankedRows: readonly PruneAskRow[];
  readonly dropped: OpencodeAskDropped;
  readonly floorBytes: number;
}

export interface OpencodeAskInput {
  readonly sessionId: string;
  readonly messages: readonly OpencodeMessage[];
  readonly port: OpencodeAskPort;
  readonly seenNodeIds?: ReadonlySet<NodeId>;
  readonly askedUnitIds?: ReadonlySet<UnitId>;
  readonly round?: number;
  readonly classes?: DedupeClasses;
  readonly scope?: OpencodeAskScope;
  readonly appliedPlans?: OpencodeAppliedPlanIndex;
  readonly firstTrigger?: boolean;
}

export function isSeenUnit(
  unit: { readonly nodeId: NodeId }, seenNodeIds: ReadonlySet<NodeId>,
): boolean {
  return seenNodeIds.has(unit.nodeId);
}

function callFactsOf(
  messages: readonly OpencodeMessage[], sessionId: string,
): ReadonlyMap<NodeId, PruneCallFacts> {
  const calls = new Map<string, { readonly name: string; readonly target: string | null }>();
  for (const message of messages) {
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type === 'tool-call' && typeof part['id'] === 'string') {
        const input = part['input'];
        const target = isRecord(input)
          ? firstString(input, ['filePath', 'path'])
            ?? firstArrayString(input, ['paths', 'filePaths'])
          : null;
        calls.set(part['id'], {
          name: typeof part['name'] === 'string' ? part['name'] : '',
          target,
        });
      }
    }
  }
  const facts = new Map<NodeId, PruneCallFacts>();
  for (const message of messages) {
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type !== 'tool-result' || typeof part['id'] !== 'string') continue;
      const call = calls.get(part['id']);
      const name = typeof part['name'] === 'string' && part['name'].length > 0
        ? part['name'] : call?.name ?? '';
      const callId = part['id'];
      if (typeof callId !== 'string' || callId.length === 0) continue;
      facts.set(opencodeToolNodeId(sessionId, callId), {
        ...(name.length === 0 ? {} : { toolName: name }),
        ...(call?.target === null || call?.target === undefined ? {} : { targetPath: call.target }),
      });
    }
  }
  return facts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function firstArrayString(
  record: Readonly<Record<string, unknown>>, keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      const found = value.find((entry): entry is string =>
        typeof entry === 'string' && entry.length > 0);
      if (found !== undefined) return found;
    }
  }
  return null;
}

export function buildOpencodeAskBatch(input: OpencodeAskInput): OpencodeAskBatch | null {
  if (!Array.isArray(input.messages)) {
    throw new TypeError('cremator: the ask needs the context hook\'s message array');
  }
  const round = input.round ?? 1;
  if (!Number.isSafeInteger(round) || round < 1) {
    throw new RangeError('cremator: the ask pass needs a positive round ordinal');
  }
  const snapshot = input.port.observe(input.messages);
  const plan = buildOpencodePassPlan({
    sessionId: input.sessionId,
    snapshot,
    messages: input.messages,
    round,
    ...(input.classes === undefined ? {} : { classes: input.classes }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
  });
  if (plan === null) return null;
  const nodes: ToolResultNode[] = [];
  for (const node of snapshot.nodes) {
    if (node.kind === 'tool-result') nodes.push(node);
  }
  const floorBytes = OPENCODE_ASK_FLOOR_BYTES;
  const nodeBy = new Map(nodes.map(node => [node.id, node] as const));
  const nodeIds = snapshot.nodes.map(node => node.id);
  const appliedPlans = input.appliedPlans;
  const callIds = new Set<string>();
  for (const message of input.messages) {
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type === 'tool-call' && typeof part['id'] === 'string'
        && part['id'].length > 0) {
        callIds.add(part['id']);
      }
    }
  }
  const live = opencodeLiveResults(input.messages, input.sessionId);
  const asked = input.askedUnitIds ?? new Set<UnitId>();
  const seen = input.seenNodeIds;
  const dropped = {
    subFloor: 0, unseen: 0, asked: 0, orphan: 0, contained: 0,
    errorResult: 0, l1Removed: plan.l1.removals.length,
    dedupeRemoved: plan.dedupe.removals.length,
  };
  for (const node of nodes) {
    if (node.bytes.length < floorBytes) dropped.subFloor += 1;
  }
  const rows: PruneAskRow[] = [];
  const bankedRows: PruneAskRow[] = [];
  for (const row of plan.askRows) {
    if (appliedPlans !== undefined
      && opencodeBankedRemovalOf(row.unit.nodeId, appliedPlans, input.messages,
        input.sessionId, nodeIds)) {
      bankedRows.push(row);
      continue;
    }
    if (seen !== undefined && !isSeenUnit(row.unit, seen)) { dropped.unseen += 1; continue; }
    if (asked.has(row.unit.id)) { dropped.asked += 1; continue; }
    const node = nodeBy.get(row.unit.nodeId);
    if (node !== undefined && !callIds.has(node.callId)) { dropped.orphan += 1; continue; }
    const retention = opencodeRetentionOf(row.unit.nodeId, live);
    if (retention !== null) {
      if (retention.code === 'error-result-retained') dropped.errorResult += 1;
      else dropped.contained += 1;
      continue;
    }
    rows.push(row);
  }
  const prompt = rows.length === 0 ? null : askPromptOf(rows, input.firstTrigger ?? true);
  return {
    revision: snapshot.revision,
    round,
    plan,
    rows,
    indices: rows.map(row => row.index),
    stamps: plan.stamps,
    unitIds: rows.map(row => row.unit.id),
    prompt,
    bankedRows,
    dropped,
    floorBytes,
  };
}

export function buildOpencodePassPlan(input: {
  readonly sessionId: string;
  readonly snapshot: SessionSnapshot;
  readonly messages: readonly OpencodeMessage[];
  readonly round: number;
  readonly classes?: DedupeClasses;
  readonly scope?: OpencodeAskScope;
}): PrunePassPlan | null {
  if (!Number.isSafeInteger(input.round) || input.round < 1) {
    throw new RangeError('cremator: the pass needs a positive round ordinal');
  }
  const nodes: ToolResultNode[] = [];
  for (const node of input.snapshot.nodes) {
    if (node.kind !== 'tool-result') continue;
    nodes.push(node);
  }
  const scope = input.scope ?? 'results';
  const scopeNodes = input.snapshot.scopeNodes;
  const units = new UnitTracker({
    sessionId: input.sessionId, barBytes: OPENCODE_ASK_FLOOR_BYTES,
  }).units(scope === 'expanded'
    ? input.snapshot
    : { ...input.snapshot, ...(scopeNodes === undefined ? {} : { scopeNodes: [] }) });
  if (units.length === 0) return null;
  const episodes: readonly Episode[] = new EpisodeTracker({
    noNewPathSteps: DEFAULT_CONFIG.thresholds.episodeNoNewPathSteps,
  }).detect({
    sessionId: input.sessionId,
    results: nodes,
    currentStepOrdinal: input.snapshot.currentStepOrdinal,
    completedThroughTurnOrdinal: input.snapshot.completedThroughTurnOrdinal,
  });
  return planPrunePass({
    units,
    nodes,
    episodes,
    transcriptNodes: input.snapshot.nodes,
    callFacts: callFactsOf(input.messages, input.sessionId),
    round: input.round,
    classes: input.classes ?? {},
    ...(scope === 'expanded' && scopeNodes !== undefined ? { scopeNodes } : {}),
    grammar: 'jsonl-20-nokeepall',
  });
}

export function askPromptOf(
  rows: readonly PruneAskRow[], firstTrigger = true,
): string {
  return bulkTableAskMessage(entryRowsOf(rows), firstTrigger);
}

export function askCorrectionPromptOf(
  rows: readonly PruneAskRow[],
  totalRows: number,
  reasons: readonly PruneCorrectionReason[],
): string {
  return pruneCorrectionMessage({
    refused: rows, totalRows, reasons, grammar: OPENCODE_ASK_PROMPT_GRAMMAR,
  });
}

function entryRowsOf(rows: readonly PruneAskRow[]): readonly BulkTableRow[] {
  return rows.map(row => {
    const anchor = row.anchor;
    const count = lineCountOf(row.unit);
    return {
      index: row.index,
      call: anchor.kind,
      ...(anchor.path === undefined ? {} : { path: anchor.path }),
      callOrdinal: anchor.callOrdinal,
      ...(isRefusedPruneAnchor(anchor)
        ? { anchorLines: [], anchorRefusal: anchor.refusal }
        : { anchorLines: anchor.anchors }),
      lineCount: count ?? 0,
      ...(row.changedSinceRead === true ? { changedSinceRead: true } : {}),
    };
  });
}

function lineCountOf(unit: ProcessingUnit | undefined): number | null {
  const range = unit?.span.lineRange;
  if (range === null || range === undefined) return null;
  const count = range.endLineInclusive - range.startLine + 1;
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

const OPENCODE_ROW_REFUSAL_CODE: Readonly<Record<Jsonl20RowRefusalCode, PruneAnswerRefusalCode>> = {
  'answer-unreadable': 'answer-unreadable',
  'missing-index': 'missing-index',
  'duplicate-index': 'duplicate-index',
  'action-not-in-grammar': 'action-not-in-grammar',
  'malformed-row': 'malformed-row',
  'mixed-keys': 'malformed-row',
  'both-forgotten-and-summary': 'malformed-row',
  'summary-missing': 'malformed-row',
  'summary-too-long': 'malformed-row',
  'bad-range': 'malformed-row',
  'ranges-unordered': 'malformed-row',
  'spans-outside-result': 'spans-outside-result',
};

export function readOpencodeAskAnswer(
  batch: OpencodeAskBatch, text: string,
): readonly PruneAnswerRow[] {
  const counts = new Map<number, number>();
  const zeroLine = new Set<number>();
  for (const row of batch.rows) {
    const count = lineCountOf(row.unit);
    if (count === null) {
      zeroLine.add(row.index);
      counts.set(row.index, 1);
    } else {
      counts.set(row.index, count);
    }
  }
  const reading = readJsonl20NoKeepallAnswer(text, batch.indices, counts);
  return reading.rows.map((row): PruneAnswerRow => {
    const stamp = batch.stamps.get(row.index);
    if (stamp === undefined) {
      throw new RangeError(`No stamp for index ${String(row.index)}.`);
    }
    if (row.status === 'refused') {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: OPENCODE_ROW_REFUSAL_CODE[row.code], message: row.message, wireCode: null,
        detail: row.code };
    }
    if (zeroLine.has(row.index)
      && (row.answer.action === 'keeplines' || row.answer.action === 'keepall')) {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: 'spans-outside-result',
        message: "The keeplines answer named a line outside that row's own 1..L; the row is "
          + 'kept.',
        wireCode: null, detail: 'spans-outside-result' };
    }
    return { index: row.index, unitId: stamp.unitId, status: 'answered',
      answer: wireAnswerOf(row.answer, stamp) };
  });
}

function wireAnswerOf(answer: EntryAnswer, stamp: WireStamp): WireAnswer {
  if (answer.action === 'keepall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'keepall' } };
  }
  if (answer.action === 'forgetall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetall', summary: answer.summary } };
  }
  if (answer.action === 'forgetlines') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetlines', ranges: answer.ranges }, forgetlinesSummary: answer.summary };
  }
  return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
    action: 'keeplines', ranges: answer.ranges }, keeplinesSummary: answer.summary };
}
