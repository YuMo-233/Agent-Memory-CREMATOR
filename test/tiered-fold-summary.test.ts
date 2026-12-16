import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { spliceTieredSpan } from '../src/tiered-splice.js';
import type { TieredSpliceSession } from '../src/tiered-splice.js';

interface Appended {
  readonly type: string;
  readonly data: unknown;
  readonly options: Record<string, unknown> | undefined;
  readonly seq: number;
}

const REPLACEMENT_TEXT = '[cremator-folded v1] Earlier context folded: '
  + 'the user asked for a careful read; actions: read src/a.ts, ran the tests.';

function fakeSession(): { session: TieredSpliceSession; appended: Appended[] } {
  const appended: Appended[] = [];
  let seq = 42;
  const events = new Map<number, unknown>([
    [2, { type: 'user/message', seq: 2, message: { role: 'user',
      content: [{ type: 'text', text: 'u'.repeat(600) }] } }],
    [3, { type: 'assistant/message', seq: 3, message: { role: 'assistant',
      content: [{ type: 'text', text: 'a'.repeat(600) }] } }],
    [4, { type: 'tool/result', seq: 4, message: { role: 'tool',
      content: [{ type: 'text', text: 'r'.repeat(600) }] } }],
  ]);
  const session: TieredSpliceSession = {
    id: 'sess-fold-summary',
    surface: { nodes: [1, 2, 3, 4, 5, 6] },
    eventAt: (at: number) => events.get(at),
    deriveEventMessage: (event: unknown) =>
      (event as { readonly message?: unknown }).message ?? event,
    append: (type: string, data: unknown, options?: Record<string, unknown>) => {
      const assigned = seq++;
      appended.push({ type, data, options, seq: assigned });
      return { seq: assigned };
    },
  };
  return { session, appended };
}

const estimator = (msg: unknown): number => Math.ceil(JSON.stringify(msg).length / 4);

test('a T2 fold writes the host bracket and its summary is the replacement history', async () => {
  const { session, appended } = fakeSession();
  const outcome = await spliceTieredSpan({
    session,
    turn: 5,
    step: 2,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: REPLACEMENT_TEXT,
    estimateMessage: estimator,
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.deepEqual(appended.map(row => row.type), ['compaction/start',
    'compaction/summary', 'user/message', 'compaction/end', 'command/run',
    'command/done']);

  const [start, summary, replacement, end, noticeOpen, noticeDone] = appended;
  assert.ok(start !== undefined && summary !== undefined && replacement !== undefined
    && end !== undefined && noticeOpen !== undefined && noticeDone !== undefined);

  assert.equal(start.type, 'compaction/start');
  assert.equal(start.options, undefined);
  const startData = start.data as Record<string, unknown>;
  assert.equal(typeof startData['compactionId'], 'string');
  assert.equal(startData['turn'], 5);
  assert.equal('step' in startData, false);

  assert.equal(summary.type, 'compaction/summary');
  assert.equal(summary.options, undefined);
  const summaryData = summary.data as Record<string, unknown>;
  assert.equal(summaryData['compactionId'], startData['compactionId']);
  assert.deepEqual(summaryData['summary'], [{ type: 'text', text: REPLACEMENT_TEXT }]);
  assert.deepEqual(summaryData['shadowedRange'], { start: 2, end: 4 });
  assert.deepEqual(summaryData['shadowedSeqs'], [2, 3, 4]);
  assert.equal(summaryData['shadowedTokenCount'], outcome.shadowedTokenCount);
  assert.equal(summaryData['provider'], 'cremator');
  assert.equal(summaryData['model'], 'none');
  assert.equal('rawOutput' in summaryData, false);
  assert.equal('llmStreamCall' in summaryData, false);

  assert.equal(replacement.type, 'user/message');
  const message = replacement.data as Record<string, unknown>;
  assert.deepEqual(summaryData['summary'], message['content']);
  assert.deepEqual(message['source'], { kind: 'compact-checkpoint',
    compactionId: startData['compactionId'], plugin: 'cremator', form: 'fold' });
  assert.deepEqual(replacement.options, {
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 },
    sourceEventSeqs: [start.seq, summary.seq, 2, 3, 4],
  });

  assert.equal(end.type, 'compaction/end');
  assert.deepEqual(end.data, { compactionId: startData['compactionId'], turn: 5 });
  assert.equal(end.options, undefined);

  assert.equal(outcome.startSeq, start.seq);
  assert.equal(outcome.summarySeq, summary.seq);
  assert.equal(outcome.priceSeq, summary.seq);
  assert.equal(outcome.replacementSeq, replacement.seq);
  assert.equal(outcome.endSeq, end.seq);
  assert.equal(outcome.lastSeqBeforeBlock, start.seq - 1);

  assert.equal(noticeOpen.type, 'command/run');
  const noticeId = (noticeOpen.data as Record<string, unknown>)['commandId'];
  assert.equal(typeof noticeId, 'string');
  assert.match(String((noticeOpen.data as Record<string, unknown>)['name']), /CREMATOR fold/u);
  assert.equal(noticeDone.type, 'command/done');
  const doneData = noticeDone.data as Record<string, unknown>;
  assert.equal(doneData['commandId'], noticeId);
  assert.equal(doneData['kind'], 'success');
  assert.match(String(doneData['text']), /reconstructed history/u);
});

test('a T2 fold over the shrink gate writes no boundary and keeps the history whole', async () => {
  const { session, appended } = fakeSession();
  const outcome = await spliceTieredSpan({
    session,
    turn: 5,
    step: 2,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'x'.repeat(10_000),
    estimateMessage: estimator,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'no-shrink');
  assert.deepEqual(appended, []);
});

runSuite(import.meta.url);

