import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  planPrunePass, renderPruneAskRows, tableAskTurns, UnitTracker,
} from '@cremator/core';
import type { CheckpointCardNode, SessionSnapshot, TranscriptNode } from '@cremator/core';
import { planRebuild } from '../src/rebuild-plan.js';
import type { RebuildNode, RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { buildRebuild } from '../src/rebuild-events.js';
import type { RebuildOrigin, RebuildRemovedUnit } from '../src/rebuild-events.js';
import { readRebuildHandoff, writeRebuildHandoff } from '../src/mount-state.js';
import type { RebuildHandoffFact } from '../src/mount-state.js';
import { surfaceTranscript } from '../src/plugin.js';
import type { DshMountEvent, DshMountSession } from '../src/plugin.js';
import { checkpointKindLabel } from '../src/checkpoint-card.js';

const encoder = new TextEncoder();
const sha256 = (text: string): string =>
  createHash('sha256').update(encoder.encode(text)).digest('hex');

function cardNode(text: string, seq = 10, sourceKind = 'example-checkpoint'): CheckpointCardNode {
  const bytes = encoder.encode(text);
  return {
    id: `dsh:sess:checkpoint:${String(seq)}`,
    turnOrdinal: 3,
    stepOrdinal: 2,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.length,
    kind: 'checkpoint-card',
    sourceKind,
    parentMessageNodeId: `dsh:sess:message:${String(seq)}`,
  };
}

function snapshotWith(scopeNodes: readonly TranscriptNode[]): SessionSnapshot {
  return {
    sessionId: 'sess',
    revision: 'rev-1',
    currentTurnOrdinal: 3,
    completedThroughTurnOrdinal: 2,
    currentStepOrdinal: 2,
    nodes: [],
    scopeNodes,
    cache: { kind: 'unknown' },
    retentionEvidence: [],
  };
}

test('a replacement checkpoint card yields one withheld checkpoint-card unit', () => {
  const text = 'checkpoint: read src/a.ts lines 1-80, original in shadow file 7';
  const node = cardNode(text);
  const units = new UnitTracker({ sessionId: 'sess', barBytes: 8 })
    .units(snapshotWith([node]));
  assert.equal(units.length, 1);
  const unit = units[0]!;
  assert.equal(unit.kind, 'checkpoint-card');
  assert.equal(unit.apply, 'withheld');
  assert.equal(unit.byteLength, encoder.encode(text).length);
});

test('the checkpoint card is tabled as a withheld row with its own turn and step', () => {
  const text = 'checkpoint: read src/a.ts lines 1-80, original in shadow file 7';
  const node = cardNode(text);
  const units = new UnitTracker({ sessionId: 'sess', barBytes: 8 })
    .units(snapshotWith([node]));
  const plan = planPrunePass({
    units, nodes: [], scopeNodes: [node], episodes: [], round: 1, classes: {},
  });
  assert.equal(plan.l1.removals.length, 0);
  assert.equal(plan.askRows.length, 1);
  assert.equal(plan.askOnly.has(units[0]!.id), true);
  const row = plan.askRows[0]!;
  const rendered = renderPruneAskRows([row], { grammar: '3option' });
  assert.match(rendered, /^1\. \[checkpoint\] \(turn 3 step 2\) — /u);

  const labelled = planPrunePass({
    units, nodes: [], scopeNodes: [node], episodes: [], round: 1, classes: {},
    callFacts: new Map([[node.id, { toolName: 'checkpoint example-checkpoint' }]]),
  });
  const labelledText = renderPruneAskRows(labelled.askRows, { grammar: '3option' });
  assert.match(labelledText, /^1\. \[checkpoint example-checkpoint\] \(turn 3 step 2\) — /u);

  const turns = tableAskTurns(plan.askRows, { layout: 'per-kind' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.kind, 'checkpoint-card');
});

test('planRebuild accepts a checkpoint-card verdict only for the matching card digest', () => {
  const cardText = 'checkpoint: read src/a.ts lines 1-80';
  const digest = sha256(cardText);
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
    { type: 'user/message', seq: 5, visible: true, contentBlocks: 1,
      checkpoint: { sourceKind: 'example-checkpoint', digest } },
    { type: 'user/message', seq: 8, visible: true, contentBlocks: 1 },
  ];
  const verdictFor = (seq: number, verdictDigest: string,
    sourceKind = 'example-checkpoint'): RebuildPendingVerdict => ({
    unitId: 'u-card', kind: 'checkpoint-card', action: 'forgetall',
    sourceKind, nodeSeq: seq, digest: verdictDigest,
  });
  const base = {
    nodes,
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    surfaceSeqs: [2, 3, 5, 8],
  };
  const ok = planRebuild({ ...base, verdicts: [verdictFor(5, digest)] });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.ok(ok.plan !== null);
  assert.equal(ok.plan.removals.length, 1);
  assert.equal(ok.plan.removals[0]!.kind, 'checkpoint-card');
  assert.equal(ok.plan.boundarySeq, 5);
  assert.equal(ok.plan.copies.some(copy => copy.kind === 'message' && copy.seq === 5), false);
  assert.equal(ok.plan.copies.some(copy => copy.kind === 'message' && copy.seq === 8), true);

  const stale = planRebuild({ ...base, verdicts: [verdictFor(5, sha256('other text'))] });
  assert.equal(stale.ok, true);
  if (stale.ok) {
    assert.equal(stale.plan, null);
    assert.equal(stale.withheld[0]?.reason, 'unit-changed');
  }

  // A different producer kind never matches, even with the same text digest.
  const wrongKind = planRebuild({ ...base, verdicts: [verdictFor(5, digest, 'other-producer')] });
  assert.equal(wrongKind.ok, true);
  if (wrongKind.ok) {
    assert.equal(wrongKind.plan, null);
    assert.equal(wrongKind.withheld[0]?.reason, 'unit-changed');
  }

  // An ordinary user message (no checkpoint marker) never matches a card verdict.
  const plain = planRebuild({ ...base, verdicts: [verdictFor(8, digest)] });
  assert.equal(plain.ok, true);
  if (plain.ok) {
    assert.equal(plain.plan, null);
    assert.equal(plain.withheld[0]?.reason, 'unit-changed');
  }
});

test('buildRebuild burns the card into a receipt line and a recall archive, and omits its copy', () => {
  const cardText = 'checkpoint: read src/a.ts lines 1-80';
  const cardBytes = encoder.encode(cardText);
  const digest = sha256(cardText);
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
    { type: 'user/message', seq: 5, visible: true, contentBlocks: 1,
      checkpoint: { sourceKind: 'example-checkpoint', digest } },
    { type: 'user/message', seq: 8, visible: true, contentBlocks: 1 },
  ];
  const planned = planRebuild({
    nodes,
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    surfaceSeqs: [2, 3, 5, 8],
    verdicts: [{ unitId: 'u-card', kind: 'checkpoint-card', action: 'forgetall',
      sourceKind: 'example-checkpoint', nodeSeq: 5, digest }],
  });
  assert.equal(planned.ok, true);
  if (!planned.ok || planned.plan === null) return;
  const origins = new Map<number, RebuildOrigin>([
    [5, { seq: 5, type: 'user/message', message: {
      id: 'm5', role: 'user', content: [{ type: 'text', text: cardText }],
      source: { kind: 'example-checkpoint' },
    } }],
    [8, { seq: 8, type: 'user/message', message: {
      id: 'm8', role: 'user', content: [{ type: 'text', text: 'later user message' }],
      source: { kind: 'user' },
    } }],
  ]);
  const removed: RebuildRemovedUnit = {
    kind: 'checkpoint-card', unitId: 'u-card', nodeId: 'dsh:sess:checkpoint:5',
    bytes: cardBytes, sourceKind: 'example-checkpoint', seq: 5,
  };
  let id = 0;
  const block = buildRebuild({
    plan: planned.plan, sessionId: 'sess', turn: 4, step: 1, shadowedTokenCount: 42,
    origins, removedUnits: new Map([['u-card', removed]]),
    newMessageId: () => `new-${String(++id)}`,
  });
  assert.equal(block.rows.length, 3);
  const replacement = block.rows[1];
  assert.equal(replacement?.kind, 'replacement');
  if (replacement?.kind === 'replacement') {
    const text = replacement.data.content[0]?.text ?? '';
    assert.match(text, /^\[not retained\] checkpoint example-checkpoint seq 5 · necromancy recall:sha256:[0-9a-f]{64}$/u);
    assert.equal(text, block.receiptText);
  }
  assert.equal(block.archives.length, 1);
  const archive = block.archives[0]!;
  assert.equal(archive.title, 'context checkpoint');
  assert.equal(archive.operationKind, 'verdict');
  assert.ok(archive.recall.id.startsWith('recall:sha256:'));
  assert.deepEqual(archive.recall.parts[0]?.bytes, cardBytes);
  const copies = block.rows.filter(row => row.kind === 'message-copy');
  assert.equal(copies.length, 1);
  assert.equal(copies[0]?.type, 'user/message');
});

test('buildRebuild refuses a checkpoint removal whose origin is not that card', () => {
  const cardText = 'checkpoint: read src/a.ts lines 1-80';
  const digest = sha256(cardText);
  const nodes: RebuildNode[] = [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 3, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
    { type: 'user/message', seq: 5, visible: true, contentBlocks: 1,
      checkpoint: { sourceKind: 'example-checkpoint', digest } },
  ];
  const planned = planRebuild({
    nodes,
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    surfaceSeqs: [2, 3, 5],
    verdicts: [{ unitId: 'u-card', kind: 'checkpoint-card', action: 'forgetall',
      sourceKind: 'example-checkpoint', nodeSeq: 5, digest }],
  });
  assert.equal(planned.ok, true);
  if (!planned.ok || planned.plan === null) return;
  const plan = planned.plan;
  const origins = new Map<number, RebuildOrigin>([
    [5, { seq: 5, type: 'user/message', message: {
      id: 'm5', role: 'user', content: [{ type: 'text', text: cardText }],
      source: { kind: 'another-producer' },
    } }],
  ]);
  assert.throws(() => buildRebuild({
    plan, sessionId: 'sess', turn: 4, step: 1, shadowedTokenCount: 42,
    origins,
    removedUnits: new Map([['u-card', {
      kind: 'checkpoint-card', unitId: 'u-card', nodeId: 'dsh:sess:checkpoint:5',
      bytes: encoder.encode(cardText), sourceKind: 'example-checkpoint', seq: 5,
    } satisfies RebuildRemovedUnit]]),
    newMessageId: () => 'new-1',
  }), /not the card at seq 5/u);
});

test('the durable handoff keeps a checkpoint-card removed unit intact across a round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-handoff-'));
  try {
    const target = {
      databasePath: join(dir, 'ledger.sqlite'),
      blobRoot: join(dir, 'blobs'),
    };
    const digest = sha256('checkpoint card text');
    const fact: RebuildHandoffFact = {
      sessionId: 'sess',
      verdicts: [{ unitId: 'u-card', kind: 'checkpoint-card', action: 'forgetall',
        keepWhole: false, sourceKind: 'example-checkpoint', nodeSeq: 5, digest }],
      removedUnits: [{
        kind: 'checkpoint-card', unitId: 'u-card', nodeId: 'dsh:sess:checkpoint:5',
        bytesBase64: Buffer.from('checkpoint card text').toString('base64'),
        sourceKind: 'example-checkpoint', seq: 5,
      }],
    };
    const journal = (): void => {};
    assert.equal(writeRebuildHandoff(target, fact, journal), true);
    const read = readRebuildHandoff(target, journal, 'sess');
    assert.ok(read !== null);
    assert.deepEqual(read.removedUnits, fact.removedUnits);
    assert.equal(read.verdicts[0]?.kind, 'checkpoint-card');
    assert.equal(read.verdicts[0]?.sourceKind, 'example-checkpoint');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surfaceTranscript harvests replacement cards and their rebuild copies, not appends', () => {
  const events: DshMountEvent[] = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, data: {
      id: 'm-card', role: 'user', content: [{ type: 'text', text: 'replaced card body' }],
      source: { kind: 'example-checkpoint' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
    { type: 'user/message', seq: 3, data: {
      id: 'm-append', role: 'user', content: [{ type: 'text', text: 'plain user reply' }],
      source: { kind: 'user' } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 4, data: {
      id: 'm-replace-user', role: 'user', content: [{ type: 'text', text: 'user replacement' }],
      source: { kind: 'user' } }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
  ];
  const session: DshMountSession = {
    id: 'sess', seq: events.length, surface: { nodes: [2, 3, 4] },
    eventAt: (seq: number) => events[seq], append: () => ({ type: 'user/message', seq: 0, data: {} }),
  };
  const harvested = surfaceTranscript(session);
  assert.equal(harvested.scopeItems.length, 1);
  const item = harvested.scopeItems[0]!;
  assert.equal(item.kind, 'checkpoint-card');
  assert.equal(item.sourceKind, 'example-checkpoint');
  assert.equal(item.parentMessageId, 'dsh:sess:message:2');
  assert.equal(new TextDecoder().decode(item.bytes), 'replaced card body');
  // The card's surface message itself stays in the transcript list.
  assert.equal(harvested.items.some(entry => entry.id === 'dsh:sess:message:2'), true);

  // A stored rebuild's copy is append-origin but keeps the card's producer marker.
  const copiedEvents: DshMountEvent[] = [
    ...events.slice(0, 3),
    { type: 'user/message', seq: 3, data: {
      id: 'm-copy', role: 'user', content: [{ type: 'text', text: 'replaced card body' }],
      source: { kind: 'example-checkpoint', crematorCopy: true } }, surfaceOp: 'append' },
  ];
  const copied: DshMountSession = {
    id: 'sess', seq: copiedEvents.length, surface: { nodes: [3] },
    eventAt: (seq: number) => copiedEvents[seq], append: () => ({ type: 'user/message', seq: 0, data: {} }),
  };
  const fromCopy = surfaceTranscript(copied, { copyOriginBySeq: new Map([[3, 2]]) });
  assert.equal(fromCopy.scopeItems.length, 1);
  assert.equal(fromCopy.scopeItems[0]?.kind, 'checkpoint-card');
  assert.equal(fromCopy.scopeItems[0]?.id, 'dsh:sess:checkpoint:2');
});


test('surfaceTranscript never treats CREMATOR receipts, folds or summaries as cards', () => {
  const events: DshMountEvent[] = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, data: {
      id: 'm-receipt', role: 'user', content: [{ type: 'text', text: '[not retained] x' }],
      source: { kind: 'cremator-receipt' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
    { type: 'user/message', seq: 3, data: {
      id: 'm-fold', role: 'user', content: [{ type: 'text', text: 'fold summary' }],
      source: { kind: 'compact-checkpoint', compactionId: 'c1', plugin: 'cremator', form: 'fold' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 } },
    { type: 'user/message', seq: 4, data: {
      id: 'm-summary', role: 'user', content: [{ type: 'text', text: 't3 summary' }],
      source: { kind: 'cremator-summary', part: 1 } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 } },
    { type: 'user/message', seq: 5, data: {
      id: 'm-host', role: 'user', content: [{ type: 'text', text: 'host checkpoint' }],
      source: { kind: 'compact-checkpoint', compactionId: 'c2' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 4 } },
  ];
  const session: DshMountSession = {
    id: 'sess', seq: events.length, surface: { nodes: [2, 3, 4, 5] },
    eventAt: (seq: number) => events[seq],
    append: () => ({ type: 'user/message', seq: 0, data: {} }),
  };
  const harvested = surfaceTranscript(session);
  assert.equal(harvested.scopeItems.length, 1);
  assert.equal(harvested.scopeItems[0]?.sourceKind, 'compact-checkpoint');
  assert.equal(harvested.scopeItems[0]?.id, 'dsh:sess:checkpoint:5');
});

test('checkpoint kind labels stay on one line and never break the receipt format', () => {
  assert.equal(checkpointKindLabel('example-checkpoint', 'unknown'), 'example-checkpoint');
  assert.equal(checkpointKindLabel('a]\n·\u2028b', 'unknown'), 'a b');
  assert.equal(checkpointKindLabel('[]', 'unknown'), 'unknown');
  assert.equal(checkpointKindLabel('x'.repeat(100), 'unknown').length, 64);
});
