import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { quoteTieredSpan, spliceTieredSpan } from '../src/tiered-splice.js';
import type { TieredSpliceInput, TieredSpliceSession } from '../src/tiered-splice.js';

interface RecordedAppend {
  readonly type: string;
  readonly data: unknown;
  readonly options: Record<string, unknown> | undefined;
  readonly seq: number;
  readonly flattened: Record<string, unknown>;
}

function makeFakeSession(opts?: {
  surfaceNodes?: number[];
  events?: Map<number, unknown>;
  nextSeq?: number;
  throwOnAppend?: Error;
  omitAppend?: boolean;
  omitDerive?: boolean;
}): {
  session: TieredSpliceSession;
  appended: RecordedAppend[];
} {
  const appended: RecordedAppend[] = [];
  let seq = opts?.nextSeq ?? 20;
  const events =
    opts?.events ??
    new Map<number, unknown>([
      [2, { type: 'user/message', seq: 2, message: { role: 'user', text: 'x'.repeat(600) } }],
      [3, { type: 'assistant/message', seq: 3, message: { role: 'assistant', text: 'y'.repeat(600) } }],
      [4, { type: 'tool/result', seq: 4, message: { role: 'tool', text: 'z'.repeat(600) } }],
    ]);

  const base: TieredSpliceSession = {
    id: 'sess-tiered-1',
    surface: { nodes: opts?.surfaceNodes ?? [1, 2, 3, 4, 5, 6] },
    eventAt: (s: number) => events.get(s),
    ...(opts?.omitDerive
      ? {}
      : {
          deriveEventMessage: (ev: unknown) =>
            (ev as { readonly message?: unknown }).message ?? ev,
        }),
    ...(opts?.omitAppend
      ? {}
      : {
          append: (type: string, data: unknown, options?: Record<string, unknown>) => {
            if (opts?.throwOnAppend !== undefined) throw opts.throwOnAppend;
            const assigned = seq++;
            const flattened: Record<string, unknown> = {
              type,
              data,
              ...(options ?? {}),
            };
            appended.push({ type, data, options, seq: assigned, flattened });
            return { seq: assigned };
          },
        }),
  };

  return { session: base, appended };
}

function hostEstimator(msg: unknown): number {
  return Math.ceil(JSON.stringify(msg).length / 4);
}

test('T2 splice writes the host compaction bracket, its summary, and the notice', async () => {
  const { session, appended } = makeFakeSession({ nextSeq: 42 });
  let flushedWith: TieredSpliceSession | undefined;

  const outcome = await spliceTieredSpan({
    session,
    turn: 5,
    step: 2,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: '[folded] read src/a.ts and verified tests',
    estimateMessage: hostEstimator,
    flush: async s => {
      flushedWith = s;
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(outcome.startSeq, 42);
  assert.equal(outcome.priceSeq, 43);
  assert.equal(outcome.summarySeq, 43);
  assert.equal(outcome.replacementSeq, 44);
  assert.equal(outcome.endSeq, 45);
  assert.equal(outcome.lastSeqBeforeBlock, 41);
  assert.ok(outcome.replacementTokenCount < outcome.shadowedTokenCount);
  assert.equal(flushedWith, session);
  assert.equal(appended.length, 6);

  const [start, summary, replacement, end, noticeOpen, noticeDone] = appended;
  assert.equal(start!.type, 'compaction/start');
  assert.equal(start!.options, undefined);
  assert.equal('surfaceOp' in start!.flattened, false);
  assert.equal(summary!.type, 'compaction/summary');
  assert.equal(summary!.options, undefined);
  assert.deepEqual((summary!.data as { summary: unknown }).summary,
    [{ type: 'text', text: '[folded] read src/a.ts and verified tests' }]);

  const msg = replacement!.data as {
    id: string;
    role: string;
    content: { type: string; text: string }[];
    source: { kind: string; compactionId?: string };
  };
  assert.equal(typeof msg.id, 'string');
  assert.equal(msg.role, 'user');
  assert.deepEqual(msg.content, [{ type: 'text', text: '[folded] read src/a.ts and verified tests' }]);
  assert.equal(msg.source.kind, 'compact-checkpoint');
  assert.equal(msg.source.compactionId, (start!.data as { compactionId: string }).compactionId);
  assert.deepEqual(replacement!.options, {
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 },
    sourceEventSeqs: [42, 43, 2, 3, 4],
  });
  assert.equal(end!.type, 'compaction/end');
  assert.equal(noticeOpen!.type, 'command/run');
  assert.equal(noticeDone!.type, 'command/done');
});

test('T3 splice sets cremator-summary source with explicit part number', async () => {
  const { session, appended } = makeFakeSession({ nextSeq: 100 });

  const outcome = await spliceTieredSpan({
    session,
    turn: 9,
    step: 1,
    tier: 't3',
    part: 2,
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'Earlier work summary (part 2).',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true);
  assert.equal(appended.length, 2);
  const msg = appended[1]!.data as { source: { kind: string; part: number } };
  assert.deepEqual(msg.source, { kind: 'cremator-summary', part: 2 });
});

test('T3 splice defaults part to 1 when omitted', async () => {
  const { session, appended } = makeFakeSession();

  const outcome = await spliceTieredSpan({
    session,
    turn: 9,
    step: 1,
    tier: 't3',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'Earlier work summary.',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true);
  const msg = appended[1]!.data as { source: { kind: string; part: number } };
  assert.deepEqual(msg.source, { kind: 'cremator-summary', part: 1 });
});

test('empty or whitespace replacement text is rejected with empty-replacement and 0 appends', async () => {
  for (const blank of ['', '   ', '\n\t  ']) {
    const { session, appended } = makeFakeSession();
    const outcome = await spliceTieredSpan({
      session,
      turn: 1,
      step: 1,
      tier: 't2',
      startSeq: 2,
      endSeq: 4,
      shadowedSeqs: [2, 3, 4],
      capturedSurface: [1, 2, 3, 4, 5, 6],
      replacementText: blank,
      estimateMessage: hostEstimator,
    });

    assert.deepEqual(outcome, { ok: false, reason: 'empty-replacement' });
    assert.equal(appended.length, 0);
  }
});

test('non-shrinking replacement is rejected with no-shrink and 0 appends', async () => {
  const events = new Map<number, unknown>([
    [2, { type: 'user/message', seq: 2, message: { text: 'tiny' } }],
  ]);

  {
    const { session, appended } = makeFakeSession({ events });
    const outcome = await spliceTieredSpan({
      session,
      turn: 2,
      step: 1,
      tier: 't2',
      startSeq: 2,
      endSeq: 2,
      shadowedSeqs: [2],
      capturedSurface: [1, 2, 3, 4, 5, 6],
      replacementText: 'a'.repeat(500),
      estimateMessage: hostEstimator,
    });

    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.reason, 'no-shrink');
      assert.ok(outcome.shadowedTokenCount !== undefined);
      assert.ok(outcome.replacementTokenCount !== undefined);
      assert.ok(outcome.replacementTokenCount >= outcome.shadowedTokenCount);
    }
    assert.equal(appended.length, 0);
  }

  {
    const { session, appended } = makeFakeSession({ events });
    const outcome = await spliceTieredSpan({
      session,
      turn: 2,
      step: 1,
      tier: 't2',
      startSeq: 2,
      endSeq: 2,
      shadowedSeqs: [2],
      capturedSurface: [1, 2, 3, 4, 5, 6],
      replacementText: 'same size',
      estimateMessage: () => 50,
    });

    assert.deepEqual(outcome, {
      ok: false,
      reason: 'no-shrink',
      shadowedTokenCount: 50,
      replacementTokenCount: 50,
    });
    assert.equal(appended.length, 0);
  }
});

test('changed surface within the planned span is rejected with surface-changed and 0 appends', async () => {
  const { session, appended } = makeFakeSession({ surfaceNodes: [1, 9, 3, 4, 5, 6] });

  const outcome = await spliceTieredSpan({
    session,
    turn: 3,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short fold',
    estimateMessage: hostEstimator,
  });

  assert.deepEqual(outcome, { ok: false, reason: 'surface-changed' });
  assert.equal(appended.length, 0);
});

test('nodes appended after endSeq during the plan do not invalidate the span', async () => {
  const { session, appended } = makeFakeSession({ surfaceNodes: [1, 2, 3, 4, 5, 6, 7] });

  const outcome = await spliceTieredSpan({
    session,
    turn: 9,
    step: 1,
    tier: 't3',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short summary',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true);
  assert.equal(appended.length, 2);
});

test('aborted signal is rejected with aborted and 0 appends', async () => {
  const { session, appended } = makeFakeSession();
  const controller = new AbortController();
  controller.abort();

  const outcome = await spliceTieredSpan({
    session,
    turn: 3,
    step: 1,
    tier: 't3',
    part: 1,
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short summary',
    estimateMessage: hostEstimator,
    signal: controller.signal,
  });

  assert.deepEqual(outcome, { ok: false, reason: 'aborted' });
  assert.equal(appended.length, 0);
});

test('falls back to char heuristic when estimateMessage is unavailable', async () => {
  const { session, appended } = makeFakeSession({ omitDerive: true });

  const input: TieredSpliceInput = {
    session,
    turn: 4,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short fold',
  };

  const outcome = await spliceTieredSpan(input);
  assert.equal(outcome.ok, true);
  assert.equal(appended.length, 6);
});

test('missing append and throwing append both fail as append-failed with 0 rows', async () => {
  {
    const { session, appended } = makeFakeSession({ omitAppend: true });
    const outcome = await spliceTieredSpan({
      session,
      turn: 1,
      step: 1,
      tier: 't2',
      startSeq: 2,
      endSeq: 4,
      shadowedSeqs: [2, 3, 4],
      capturedSurface: [1, 2, 3, 4, 5, 6],
      replacementText: 'short fold',
      estimateMessage: hostEstimator,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.reason, 'append-failed');
    assert.equal(appended.length, 0);
  }

  {
    const { session } = makeFakeSession({ throwOnAppend: new Error('surface validation error') });
    const outcome = await spliceTieredSpan({
      session,
      turn: 1,
      step: 1,
      tier: 't2',
      startSeq: 2,
      endSeq: 4,
      shadowedSeqs: [2, 3, 4],
      capturedSurface: [1, 2, 3, 4, 5, 6],
      replacementText: 'short fold',
      estimateMessage: hostEstimator,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.reason, 'append-failed');
      assert.equal(outcome.detail, 'surface validation error');
    }
  }
});

test('flush error does not turn an already-appended splice into a failure', async () => {
  const { session, appended } = makeFakeSession({ nextSeq: 10 });

  const outcome = await spliceTieredSpan({
    session,
    turn: 6,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short fold',
    estimateMessage: hostEstimator,
    flush: async () => {
      throw new Error('disk full');
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(appended.length, 6);
});

test('ADR-0099: the dry quote prices the span the write would shadow and appends nothing', async () => {
  const events = new Map<number, unknown>([
    [2, { type: 'user/message', seq: 2, message: { role: 'user', text: 'x'.repeat(600) } }],
    [3, { type: 'assistant/message', seq: 3, message: { role: 'assistant', text: 'y'.repeat(600) } }],
    [4, { type: 'tool/result', seq: 4, message: { role: 'tool', text: 'z'.repeat(600) } }],
  ]);
  const { session, appended } = makeFakeSession({ events });
  const input: TieredSpliceInput = {
    session,
    turn: 7,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: '[folded] read src/a.ts and verified tests',
    estimateMessage: hostEstimator,
  };

  const expectedShadowed = [2, 3, 4].reduce((sum, seq) => {
    const event = events.get(seq) as { readonly message: unknown };
    return sum + hostEstimator(event.message);
  }, 0);

  const quote = quoteTieredSpan(input);
  assert.equal(quote.ok, true);
  if (!quote.ok) return;
  assert.equal(quote.shadowedTokenCount, expectedShadowed,
    'the dry quote prices the same span the write would shadow');
  assert.ok(quote.replacementTokenCount > 0);
  assert.ok(quote.replacementTokenCount < quote.shadowedTokenCount);
  assert.equal(quote.replacementMessage.source.kind, 'compact-checkpoint');
  assert.equal(typeof quote.compactionId, 'string');
  assert.equal(appended.length, 0, 'the quote writes no row');

  const outcome = await spliceTieredSpan(input);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.shadowedTokenCount, quote.shadowedTokenCount);
  assert.equal(outcome.replacementTokenCount, quote.replacementTokenCount);
  assert.equal(appended.length, 6);

  const refused = quoteTieredSpan({ ...input, replacementText: 'q'.repeat(4000) });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.reason, 'no-shrink');
  assert.equal(appended.length, 6, 'a refused quote appends nothing more');
});

test('exact utf8 bytes ride on the replacement; the summary names the same span', async () => {
  const events = new Map<number, unknown>([
    [2, {
      type: 'user/message',
      seq: 2,
      message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'abcd'.repeat(10) }] },
    }],
    [3, {
      type: 'assistant/message',
      seq: 3,
      message: { id: 'a3', role: 'assistant', content: [{ type: 'text', text: 'efghij'.repeat(5) }] },
    }],
    [4, {
      type: 'tool/result',
      seq: 4,
      message: { id: 't4', role: 'tool', content: [{ type: 'text', text: 'klm'.repeat(7) }] },
    }],
  ]);
  const { session, appended } = makeFakeSession({ events, nextSeq: 30 });

  const input: TieredSpliceInput = {
    session,
    turn: 11,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'fold',
    estimateMessage: hostEstimator,
  };
  const expected = {
    shadowedByteCount: 40 + 30 + 21,
    replacementByteCount: 4,
    supersededReplacementBytes: 0,
    byteUnit: 'utf8-content-text',
    action: 'fold',
    removalCount: 3,
  };

  const quote = quoteTieredSpan(input);
  assert.equal(quote.ok, true);
  if (!quote.ok) return;
  assert.deepEqual(quote.racoonsBytes, expected);

  const outcome = await spliceTieredSpan(input);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.racoonsBytes, expected);

  const summaryRow = appended[1]!;
  assert.equal(summaryRow.type, 'compaction/summary');
  const summary = summaryRow.data as Record<string, unknown>;
  assert.deepEqual(summary['shadowedRange'], { start: 2, end: 4 });
  assert.deepEqual(summary['shadowedSeqs'], [2, 3, 4]);
  assert.equal(summary['shadowedTokenCount'], outcome.shadowedTokenCount);

  const replacement = appended[2]!.data as {
    content: { type: string; text: string }[];
    source: { kind: string };
    racoonsBytes: Record<string, unknown>;
  };
  assert.deepEqual(replacement.content, [{ type: 'text', text: 'fold' }]);
  assert.deepEqual(replacement.source, { kind: 'compact-checkpoint',
    compactionId: (appended[0]!.data as { compactionId: string }).compactionId,
    plugin: 'cremator', form: 'fold' });
  assert.deepEqual(replacement.racoonsBytes, expected);
});

test('a prior cremator replacement inside the span is named as superseded bytes', async () => {
  const priorBytes = {
    shadowedByteCount: 10,
    replacementByteCount: 10,
    supersededReplacementBytes: 0,
    byteUnit: 'utf8-content-text',
    action: 'fold',
    removalCount: 1,
  };
  const events = new Map<number, unknown>([
    [2, {
      type: 'user/message',
      seq: 2,
      message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'a'.repeat(40) }] },
    }],
    [3, {
      type: 'user/message',
      seq: 3,
      message: {
        id: 'fold-3',
        role: 'user',
        content: [{ type: 'text', text: 'b'.repeat(10) }],
        source: { kind: 'cremator-folded' },
        racoonsBytes: priorBytes,
      },
    }],
    [4, {
      type: 'user/message',
      seq: 4,
      message: {
        id: 'summary-4',
        role: 'user',
        content: [{ type: 'text', text: 'c'.repeat(7) }],
        source: { kind: 'cremator-summary', part: 1 },
      },
    }],
    [5, {
      type: 'user/message',
      seq: 5,
      message: { id: 'u5', role: 'user', content: [{ type: 'text', text: 'd'.repeat(20) }] },
    }],
  ]);
  const { session } = makeFakeSession({ events, nextSeq: 40 });

  const outcome = await spliceTieredSpan({
    session,
    turn: 12,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 5,
    shadowedSeqs: [2, 3, 4, 5],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'zz',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.racoonsBytes.shadowedByteCount, 40 + 10 + 7 + 20);
  assert.equal(outcome.racoonsBytes.supersededReplacementBytes, 10 + 7);
  assert.equal(
    outcome.racoonsBytes.shadowedByteCount - outcome.racoonsBytes.supersededReplacementBytes,
    40 + 20,
    'the prior replacement is subtracted from the shadowed content bytes',
  );
  assert.equal(outcome.racoonsBytes.legacySupersededCount, 1);
  assert.equal(outcome.racoonsBytes.replacementByteCount, 2);
  assert.equal('nonTextCount' in outcome.racoonsBytes, false);
});

test('a shadowed message with no text content counts 0 bytes and flags nonTextCount', async () => {
  const events = new Map<number, unknown>([
    [2, {
      type: 'user/message',
      seq: 2,
      message: {
        id: 'u2',
        role: 'user',
        content: [{ type: 'text', text: 'x'.repeat(240) }],
      },
    }],
    [3, {
      type: 'assistant/message',
      seq: 3,
      message: {
        id: 'a3',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"file_path":"x"}' }],
      },
    }],
  ]);
  const { session } = makeFakeSession({ events, nextSeq: 50 });

  const outcome = await spliceTieredSpan({
    session,
    turn: 13,
    step: 1,
    tier: 't3',
    part: 1,
    startSeq: 2,
    endSeq: 3,
    shadowedSeqs: [2, 3],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'y',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.racoonsBytes, {
    shadowedByteCount: 240,
    replacementByteCount: 1,
    supersededReplacementBytes: 0,
    byteUnit: 'utf8-content-text',
    action: 'summary',
    removalCount: 2,
    nonTextCount: 1,
  });
});

test('a failure after the start closes the bracket with an error end', async () => {
  const { session, appended } = makeFakeSession({ nextSeq: 60 });
  const originalAppend = session.append!.bind(session);
  let calls = 0;
  session.append = (type, data, options) => {
    calls += 1;
    if (calls === 2) throw new Error('replacement append refused');
    return originalAppend(type, data, options);
  };

  const outcome = await spliceTieredSpan({
    session,
    turn: 14,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short fold',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.reason, 'append-failed');
    assert.equal(outcome.startSeq, 60);
    assert.equal(outcome.priceSeq, undefined);
    assert.equal('racoonsBytes' in outcome, false, 'the refusal does not look landed');
  }
  assert.equal(appended.length, 2, 'the start landed, the summary refused, the end closed');
  assert.equal(appended[0]!.type, 'compaction/start');
  const end = appended[1]!;
  assert.equal(end.type, 'compaction/end');
  assert.match(String((end.data as Record<string, unknown>)['error']), /replacement append refused/u);
  assert.equal(
    appended.filter(row => row.type === 'user/message').length,
    0,
    'no replacement row carries a byte object onto the surface',
  );
});

test('a closing end that refuses keeps the fold and reports closeError', async () => {
  const { session, appended } = makeFakeSession({ nextSeq: 70 });
  const originalAppend = session.append!.bind(session);
  let calls = 0;
  session.append = (type, data, options) => {
    calls += 1;
    if (calls === 4) throw new Error('end append refused');
    return originalAppend(type, data, options);
  };

  const outcome = await spliceTieredSpan({
    session,
    turn: 14,
    step: 1,
    tier: 't2',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    capturedSurface: [1, 2, 3, 4, 5, 6],
    replacementText: 'short fold',
    estimateMessage: hostEstimator,
  });

  assert.equal(outcome.ok, true, 'a folded surface is a fold even with an open end');
  if (!outcome.ok) return;
  assert.equal(outcome.closeError, 'end append refused');
  assert.equal(outcome.endSeq, undefined);
  assert.equal(outcome.replacementSeq, 72);
  assert.equal(appended.length, 3, 'start, summary and replacement landed');
  assert.deepEqual(appended.map(row => row.type),
    ['compaction/start', 'compaction/summary', 'user/message']);
});
runSuite("test/tiered-splice.test.ts");

