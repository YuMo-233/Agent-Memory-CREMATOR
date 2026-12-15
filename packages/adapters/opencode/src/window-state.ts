
import type {
  Ledger, NodeId, PruneWithheldVerdict, RecallId, RecallRecord, SessionId, Sha256,
  ToolCallId, TranscriptNode, UnitId, WireAnswer,
} from '@cremator/core';
import { canonicalManifestBytes, sha256Sync, toBytes } from '@cremator/core';
import type { OpencodeCompactInput, OpencodeCompactOutput } from './host.js';

export type WindowUnitAddress =
  | {
      readonly kind: 'tool-call-arguments';
      readonly callId: ToolCallId;
      readonly parentMessageNodeId: NodeId;
    }
  | {
      readonly kind: 'assistant-reasoning';
      readonly blockOrdinals: readonly number[];
      readonly parentMessageNodeId: NodeId;
    };

export interface PendingWindowUnit {
  readonly unitId: UnitId;
  readonly nodeId: NodeId;
  readonly kind: 'tool-call-arguments' | 'assistant-reasoning';
  readonly address: WindowUnitAddress;
  readonly recallId: RecallId;
  readonly sha256: Sha256;
  readonly byteLength: number;
  readonly label?: string | null;
}

export interface PendingWindowInput {
  readonly sessionId: SessionId;
  readonly ledger: Ledger;
  readonly baseRevision: string;
  readonly nowMs: () => number;
  readonly withheld: readonly PruneWithheldVerdict[];
  readonly answers: ReadonlyMap<UnitId, WireAnswer>;
  readonly units: readonly { readonly id: UnitId; readonly nodeId: NodeId }[];
  readonly scopeNodes?: readonly TranscriptNode[] | undefined;
  readonly journal: (kind: 'window-withheld', fields: Record<string, unknown>) => void;
  readonly reasoningRouteRefused?: boolean;
}

export async function preparePendingWindowUnits(
  input: PendingWindowInput,
): Promise<readonly PendingWindowUnit[]> {
  const nodeBy = new Map((input.scopeNodes ?? []).map(node => [node.id, node] as const));
  const unitBy = new Map(input.units.map(unit => [unit.id, unit] as const));
  const pending: PendingWindowUnit[] = [];
  let finished: Set<string> | null = null;
  const alreadyFinished = async (eventKey: string): Promise<boolean> => {
    if (finished === null) {
      finished = new Set<string>();
      for await (const entry of input.ledger.events(input.sessionId)) {
        if (entry.event.kind === 'abandoned') finished.add(entry.event.eventKey);
      }
    }
    return finished.has(eventKey);
  };
  for (const verdict of input.withheld) {
    if (verdict.action !== 'forgetall') continue;
    const unit = unitBy.get(verdict.unitId);
    const node = unit === undefined ? undefined : nodeBy.get(unit.nodeId);
    if (node === undefined
      || (node.kind !== 'tool-call-arguments' && node.kind !== 'assistant-reasoning')) {
      continue;
    }
    if (input.reasoningRouteRefused === true && node.kind === 'assistant-reasoning') {
      input.journal('window-withheld', {
        sessionId: input.sessionId, unitId: verdict.unitId, nodeId: node.id,
        kind: node.kind, reason: 'reasoning-route-required',
      });
      continue;
    }
    const bytes = node.bytes;
    const removedRange = {
      range: { startByte: 0, endByteExclusive: bytes.byteLength }, sha256: node.sha256,
    };
    const source = { nodeId: node.id, sha256: node.sha256, byteLength: bytes.byteLength };
    const manifest = {
      version: 1 as const, sessionId: input.sessionId,
      parts: [{ source, blobSha256: source.sha256, removedRanges: [removedRange] }],
    };
    const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
    const recall = {
      id: `recall:sha256:${manifestSha256}` as RecallId, manifestSha256, manifest,
      parts: [{ source, bytes, removedRanges: [removedRange] }],
    };
    const answer = input.answers.get(verdict.unitId);
    const title = answer !== undefined && answer.verdict.action === 'forgetall'
      ? answer.verdict.summary ?? '' : '';
    const intent = await input.ledger.prepare({
      sessionId: input.sessionId,
      eventId: `window-pending:${verdict.unitId}`,
      baseRevision: input.baseRevision,
      phase: 'entry',
      applicationSha256: sha256Sync(
        toBytes(`window-pending:${verdict.unitId}:${node.sha256}:${input.baseRevision}`)),
      archives: [{
        ruleId: 'window-pending', removalId: verdict.unitId, operationKind: 'verdict',
        episodeId: null, title, recall,
      }],
      appendRecords: [], sealedEpisodeIds: [],
    });
    const finishKey = `window-pending-finished:${verdict.unitId}:${input.baseRevision}`;
    if (!await alreadyFinished(finishKey)) {
      await input.ledger.append({
        kind: 'abandoned', sessionId: input.sessionId, intentId: intent.intentId,
        eventKey: finishKey, atMs: input.nowMs(),
        reason: 'the unit is banked for the record ask, not applied on a request; '
          + 'the storage intent is finished, not owed a port receipt',
      });
    }
    pending.push({
      unitId: verdict.unitId, nodeId: node.id, kind: node.kind,
      address: node.kind === 'tool-call-arguments'
        ? {
            kind: 'tool-call-arguments', callId: node.callId,
            parentMessageNodeId: node.parentMessageNodeId,
          }
        : {
            kind: 'assistant-reasoning', blockOrdinals: node.blockOrdinals,
            parentMessageNodeId: node.parentMessageNodeId,
          },
      recallId: recall.id, sha256: node.sha256, byteLength: bytes.byteLength,
      label: title.length > 0 ? title : null,
    });
  }
  return pending;
}

export async function recallExactGate(
  pending: readonly PendingWindowUnit[],
  ledger: Ledger,
  expected: ReadonlyMap<UnitId, Sha256>,
): Promise<string | null> {
  for (const unit of pending) {
    const expectedSha256 = expected.get(unit.unitId);
    if (expectedSha256 === undefined) {
      return `recall-exact: no expected bytes name ${unit.unitId}`;
    }
    let record: RecallRecord;
    try {
      record = await ledger.recall(unit.recallId);
    } catch (error) {
      return `recall-exact: ${unit.recallId} did not recall (`
        + `${error instanceof Error ? error.message : String(error)})`;
    }
    const part = record.parts.length === 1 ? record.parts[0] : undefined;
    if (part === undefined || sha256Sync(part.bytes) !== expectedSha256) {
      return `recall-exact: ${unit.recallId} does not hold the bytes the array carried`;
    }
  }
  return null;
}

export async function forkRecallExactGate(
  adopted: readonly PendingWindowUnit[],
  recall: (id: RecallId) => Promise<RecallRecord>,
  expected: ReadonlyMap<UnitId, Sha256>,
): Promise<string | null> {
  for (const unit of adopted) {
    const expectedSha256 = expected.get(unit.unitId);
    if (expectedSha256 === undefined) {
      return `fork-recall-exact: no expected bytes name ${unit.unitId}`;
    }
    let record: RecallRecord;
    try {
      record = await recall(unit.recallId);
    } catch (error) {
      return `fork-recall-exact: ${unit.recallId} did not recall (`
        + `${error instanceof Error ? error.message : String(error)})`;
    }
    const part = record.parts.length === 1 ? record.parts[0] : undefined;
    if (part === undefined || sha256Sync(part.bytes) !== expectedSha256) {
      return `fork-recall-exact: ${unit.recallId} does not hold the bytes the parent carried`;
    }
  }
  return null;
}

export interface WindowRecordAskState {
  requested: boolean;
  recordId: string | null;
  askedRecordId: string | null;
  askedModel: string | null;
  stoodDown: boolean;
  refusedRecordId: string | null;
  endedRecordId: string | null;
  unconfirmedEndedRecordId: string | null;
  startedRecordId: string | null;
}

export function newWindowRecordAskState(): WindowRecordAskState {
  return { requested: false, recordId: null, askedRecordId: null, askedModel: null,
    stoodDown: false, refusedRecordId: null, endedRecordId: null,
    unconfirmedEndedRecordId: null, startedRecordId: null };
}

function scopeNodeAt(
  scopeNodes: readonly TranscriptNode[] | undefined,
  address: WindowUnitAddress,
): { readonly sha256: Sha256 } | null {
  for (const node of scopeNodes ?? []) {
    if (node.kind !== 'tool-call-arguments' && node.kind !== 'assistant-reasoning') continue;
    if (node.parentMessageNodeId !== address.parentMessageNodeId) continue;
    if (address.kind === 'tool-call-arguments') {
      if (node.kind === 'tool-call-arguments' && node.callId === address.callId) return node;
    } else if (node.kind === 'assistant-reasoning'
      && node.blockOrdinals.length === address.blockOrdinals.length
      && node.blockOrdinals.every((ordinal, index) => ordinal === address.blockOrdinals[index])) {
      return node;
    }
  }
  return null;
}

export interface WindowAskInput {
  readonly sessionId: string;
  readonly model: string | null;
  readonly pending: readonly PendingWindowUnit[];
  readonly newlyBanked: readonly PendingWindowUnit[];
  readonly scopeNodes?: readonly TranscriptNode[] | undefined;
  readonly state: WindowRecordAskState;
  readonly sessionCompact?:
    ((input: OpencodeCompactInput) => Promise<OpencodeCompactOutput>) | undefined;
  readonly newRecordId: () => string;
  readonly journal: (
    kind: 'window-planned' | 'window-refused' | 'window-withheld',
    fields: Record<string, unknown>,
  ) => void;
}

export interface WindowAskOutcome {
  readonly closed: readonly PendingWindowUnit[];
  readonly requested: boolean;
  readonly recordId: string | null;
}

export async function askWindowRecord(input: WindowAskInput): Promise<WindowAskOutcome> {
  const closed: PendingWindowUnit[] = [];
  const askable: PendingWindowUnit[] = [];
  for (const unit of input.pending) {
    const node = scopeNodeAt(input.scopeNodes, unit.address);
    const reason = node === null ? 'no-longer-visible'
      : node.sha256 !== unit.sha256 ? 'unit-changed' : null;
    if (reason !== null) {
      input.journal('window-withheld', {
        sessionId: input.sessionId, unitId: unit.unitId, nodeId: unit.nodeId,
        kind: unit.kind, reason,
      });
      closed.push(unit);
      continue;
    }
    askable.push(unit);
  }
  const modelChanged = input.model !== null && input.state.askedModel !== input.model;
  if (modelChanged) input.state.stoodDown = false;
  if (input.state.stoodDown || (input.newlyBanked.length === 0 && !modelChanged)) {
    return { closed, requested: input.state.requested, recordId: input.state.recordId };
  }
  if (input.state.requested || input.state.refusedRecordId !== null
    || askable.length === 0 || input.sessionCompact === undefined) {
    return { closed, requested: input.state.requested, recordId: input.state.recordId };
  }
  const recordId = input.newRecordId();
  input.state.askedRecordId = recordId;
  input.state.askedModel = input.model;
  input.journal('window-planned', {
    sessionId: input.sessionId, recordId, unitIds: askable.map(unit => unit.unitId),
    units: askable.length, delivery: 'steer', way: 'asked-flag',
  });
  let answer: OpencodeCompactOutput;
  try {
    answer = await input.sessionCompact(
      { sessionID: input.sessionId, id: recordId, delivery: 'steer' });
  } catch (error) {
    input.journal('window-refused', {
      sessionId: input.sessionId, recordId, reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
    input.state.askedRecordId = null;
    return { closed, requested: false, recordId: null };
  }
  if (answer !== null && typeof answer === 'object' && answer.id === recordId) {
    input.state.requested = true;
    input.state.recordId = recordId;
    return { closed, requested: true, recordId };
  }
  input.journal('window-refused', {
    sessionId: input.sessionId, recordId, reason: 'another-pending',
    returnedId: typeof (answer as Partial<OpencodeCompactOutput> | null)?.id === 'string'
      ? (answer as Partial<OpencodeCompactOutput>).id : null,
  });
  input.state.askedRecordId = null;
  return { closed, requested: false, recordId: null };
}

export type WindowRecordClaimWay = 'asked-flag' | 'row-read';

export type WindowRecordClaim =
  | { readonly ours: true; readonly recordId: string; readonly way: WindowRecordClaimWay }
  | { readonly ours: false };

export interface WindowRecordClaimInput {
  readonly sessionId: string;
  readonly state: WindowRecordAskState;
  readonly sessionContext?:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
}

export type WindowRecordLanding =
  | {
      readonly verdict: 'landed';
      readonly recordId: string;
      readonly cause: 'stored-removal' | 'unchanged';
      readonly newest: boolean;
    }
  | { readonly verdict: 'running' }
  | { readonly verdict: 'host' }
  | { readonly verdict: 'unconfirmed' };

export interface WindowRecordLandingInput {
  readonly sessionId: string;
  readonly state: WindowRecordAskState;
  readonly sessionContext?:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
}

export async function readBackWindowRecord(
  input: WindowRecordLandingInput,
): Promise<WindowRecordLanding> {
  const recordId = input.state.recordId;
  if (recordId === null) return { verdict: 'unconfirmed' };
  if (input.sessionContext === undefined) return { verdict: 'unconfirmed' };
  let rows: unknown;
  try {
    rows = await input.sessionContext({ sessionID: input.sessionId });
  } catch {
    return { verdict: 'unconfirmed' };
  }
  if (!Array.isArray(rows)) return { verdict: 'unconfirmed' };
  let newest: Record<string, unknown> | null = null;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at];
    if (row === null || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    if (record['type'] !== 'compaction') continue;
    if (newest === null) newest = record;
    if (record['id'] !== recordId) continue;
    const native = record['native'];
    if (record['status'] !== 'completed' || native === null
      || typeof native !== 'object'
      || !Array.isArray((native as Record<string, unknown>)['messages'])) {
      return newest === record ? { verdict: 'running' } : { verdict: 'host' };
    }
    const metadata = record['metadata'];
    const cause = metadata !== null && typeof metadata === 'object'
      && (metadata as Record<string, unknown>)['racoonsWindow'] === 'unchanged'
      ? 'unchanged' as const : 'stored-removal' as const;
    return { verdict: 'landed', recordId, cause, newest: newest === record };
  }
  return newest !== null && newest['id'] !== recordId
    ? { verdict: 'host' }
    : { verdict: 'unconfirmed' };
}

export async function claimOwnWindowRecord(
  input: WindowRecordClaimInput,
): Promise<WindowRecordClaim> {
  if (input.state.askedRecordId !== null) {
    const recordId = input.state.askedRecordId;
    input.state.askedRecordId = null;
    return { ours: true, recordId, way: 'asked-flag' };
  }
  if (input.sessionContext === undefined || input.state.recordId === null
    || input.state.refusedRecordId !== null) {
    return { ours: false };
  }
  try {
    const rows = await input.sessionContext({ sessionID: input.sessionId });
    if (!Array.isArray(rows)) return { ours: false };
    for (let at = rows.length - 1; at >= 0; at -= 1) {
      const row = rows[at];
      if (row === null || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      if (record['type'] !== 'compaction') continue;
      return record['status'] === 'running' && record['id'] === input.state.recordId
        ? { ours: true, recordId: input.state.recordId, way: 'row-read' }
        : { ours: false };
    }
    return { ours: false };
  } catch {
    return { ours: false };
  }
}
