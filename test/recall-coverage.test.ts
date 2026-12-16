import assert from 'node:assert/strict';
import { canonicalManifestBytes, sha256Sync } from '@cremator/core';
import type { RecallRecord } from '@cremator/core';
import { runSuite, test } from './support/cases.mjs';
import { createDshRecallTool, recallText } from '../src/tools.js';
import type { DshMountEvent, DshMountSession } from '../src/plugin.js';

const encoder = new TextEncoder();

function recordOf(bytes: Uint8Array): RecallRecord {
  const source = { nodeId: 'result-1', sha256: sha256Sync(bytes), byteLength: bytes.length };
  const manifest = { version: 1 as const, sessionId: 'session-coverage',
    parts: [{ source, blobSha256: source.sha256, removedRanges: [] }] };
  const manifestSha = sha256Sync(canonicalManifestBytes(manifest));
  return { id: `recall:sha256:${manifestSha}`, manifestSha256: manifestSha, manifest,
    parts: [{ source, bytes, removedRanges: [] }] };
}

function receiptOf(id: string): string {
  return `[not retained] src/a.ts 1-3 — about: the read · necromancy ${id}`;
}

async function rendererOf(): Promise<(value: unknown) => readonly { readonly text: string }[]> {
  const plugin = await import('../src/plugin.js') as unknown as {
    readonly recallAnswerBlocks?: (value: unknown) => readonly { readonly text: string }[] };
  const render = plugin.recallAnswerBlocks;
  assert.equal(typeof render, 'function',
    'the plugin renders a recall answer, so the notice can reach the model');
  return render as (value: unknown) => readonly { readonly text: string }[];
}

async function walkerOf(): Promise<(session: DshMountSession, id: string) =>
  unknown> {
  const module = await import('../src/recall-coverage.js') as unknown as {
    readonly recallCoveringOf?: (session: DshMountSession, id: string) => unknown };
  const walk = module.recallCoveringOf;
  assert.equal(typeof walk, 'function',
    'the recall path can prove coverage from the session log');
  return (session: DshMountSession, id: string) => walk?.(session, id);
}

function rowOf(seq: number, type: string, data: unknown): DshMountEvent {
  return { seq, type, data } as unknown as DshMountEvent;
}

function sessionOf(rows: readonly DshMountEvent[]): DshMountSession {
  const bySeq = new Map(rows.map(row => [row.seq, row]));
  const length = rows.reduce((max, row) => Math.max(max, row.seq + 1), 0);
  return { id: 'session-coverage', seq: length,
    eventAt: (seq: number) => bySeq.get(seq) } as unknown as DshMountSession;
}

test('ISSUE-1315: a covered recall names the fold and keeps its exact bytes', async () => {
  const bytes = encoder.encode('the archived read\n');
  const record = recordOf(bytes);
  const covered = recallText(record, record.id, { kind: 'tier-2 fold', recordId: 'cmp-7' });
  assert.equal(covered.text, 'the archived read\n', 'the bytes are the archived bytes');
  assert.deepEqual(covered.covering, { kind: 'tier-2 fold', recordId: 'cmp-7' },
    'the answer names the record that covers the span');
  const blocks = (await rendererOf())(covered);
  assert.equal(blocks.length, 2, 'the notice is a second block, never part of the bytes');
  assert.equal(blocks[0]?.text, 'the archived read\n', 'the first block is still the bytes');
  assert.match(blocks[1]?.text ?? '', /tier-2 fold/u, 'the notice says which rung covers it');
  assert.match(blocks[1]?.text ?? '', /cmp-7/u, 'and names the covering record');
});

test('ISSUE-1315: an uncovered recall answers exactly what it always answered', async () => {
  const record = recordOf(encoder.encode('the archived read\n'));
  const plain = recallText(record, record.id);
  assert.equal(plain.covering, undefined,
    'no record proves coverage, so the answer adds no field at all');
  const blocks = (await rendererOf())(plain);
  assert.equal(blocks.length, 1, 'an uncovered answer is the one block it always was');
  assert.equal(blocks[0]?.text, 'the archived read\n', 'and that block is the exact bytes');
  const thrown = await createDshRecallTool({ recall: async () => record,
    covering: () => { throw new Error('the log is unreadable'); } }).execute({ id: record.id }) as
    { text: string | null; covering: unknown };
  assert.equal(thrown.text, 'the archived read\n', 'a failed coverage read keeps the bytes');
  assert.equal(thrown.covering, undefined, 'and adds no field');
});

test('ISSUE-1315: the log names the fold that covers a receipt, after a restart', async () => {
  const recallCoveringOf = await walkerOf();
  const record = recordOf(encoder.encode('the archived read\n'));
  const rows = [
    rowOf(0, 'user/message', { content: [{ type: 'text', text: 'read it' }] }),
    rowOf(1, 'tool/call', { callId: 'call-1', name: 'read', arguments: '{}' }),
    rowOf(2, 'tool/result', { content: [{ type: 'text', text: receiptOf(record.id) }] }),
    rowOf(3, 'compaction/summary', { compactionId: 'cmp-7', provider: 'cremator',
      model: 'none', shadowedSeqs: [0, 1, 2], shadowedRange: { start: 0, end: 2 } }),
  ];
  assert.deepEqual(recallCoveringOf(sessionOf(rows), record.id),
    { kind: 'tier-2 fold', recordId: 'cmp-7' }, 'the fold row proves coverage');
  const reread = JSON.parse(JSON.stringify(rows)) as DshMountEvent[];
  assert.deepEqual(recallCoveringOf(sessionOf(reread), record.id),
    { kind: 'tier-2 fold', recordId: 'cmp-7' }, 'a fresh walk over the same log agrees');
  const uncovered = [rows[2] as DshMountEvent,
    rowOf(3, 'compaction/summary', { compactionId: 'cmp-8', provider: 'cremator',
      shadowedSeqs: [9, 10], shadowedRange: { start: 9, end: 10 } })];
  assert.equal(recallCoveringOf(sessionOf(uncovered), record.id), null,
    'a fold over another span proves no coverage');
  assert.equal(recallCoveringOf(sessionOf([rows[0] as DshMountEvent]), record.id), null,
    'a log with no receipt row proves no coverage either');
  const quoted = [
    rowOf(1, 'assistant/message', { message: { content: [{ type: 'text',
      text: `use necromancy ${record.id} to restore it` }] } }),
    rowOf(3, 'compaction/summary', { compactionId: 'cmp-9', provider: 'cremator',
      shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 } }),
  ];
  assert.equal(recallCoveringOf(sessionOf(quoted), record.id), null,
    'a quoted id proves no coverage');
  const marker = [
    rowOf(2, 'assistant/message', { message: { content: [{ type: 'text',
      text: JSON.stringify({ cremator: 'removed', v: 1, recall: record.id }) }] } }),
    rowOf(3, 'compaction/summary', { compactionId: 'cmp-10', provider: 'cremator',
      shadowedSeqs: [2], shadowedRange: { start: 2, end: 2 } }),
  ];
  assert.deepEqual(recallCoveringOf(sessionOf(marker), record.id),
    { kind: 'tier-2 fold', recordId: 'cmp-10' },
    'a removal marker is the unit\'s live form, so the fold that covers it is named');
});

test('ISSUE-1315: a tier-3 summary is named by the part it wrote', async () => {
  const recallCoveringOf = await walkerOf();
  const record = recordOf(encoder.encode('the archived read\n'));
  const rows = [
    rowOf(2, 'tool/result', { content: [{ type: 'text', text: receiptOf(record.id) }] }),
    rowOf(3, 'compaction/prune', { shadowedSeqs: [0, 1, 2],
      shadowedRange: { start: 0, end: 2 }, racoonsBytes: { action: 'summary' } }),
    rowOf(4, 'user/message', { content: [{ type: 'text',
      text: '<cremator-summary part="2">\nthe early history\n</cremator-summary>' }] }),
  ];
  assert.deepEqual(recallCoveringOf(sessionOf(rows), record.id),
    { kind: 'tier-3 summary', recordId: 'cremator-summary:part:2' },
    'the summary record is named by its part');
});

test('ISSUE-1315: the tool answers the covering record its source proves', async () => {
  const record = recordOf(encoder.encode('the archived read\n'));
  const answer = await createDshRecallTool({ recall: async () => record,
    covering: () => ({ kind: 'tier-3 summary', recordId: 'cremator-summary:part:1' }),
  }).execute({ id: record.id }) as { text: string | null; covering: unknown };
  assert.equal(answer.text, 'the archived read\n', 'the wired answer keeps the bytes');
  assert.deepEqual(answer.covering, { kind: 'tier-3 summary', recordId: 'cremator-summary:part:1' },
    'and carries the proof to the renderer');
});

runSuite('test/recall-coverage.test.ts');