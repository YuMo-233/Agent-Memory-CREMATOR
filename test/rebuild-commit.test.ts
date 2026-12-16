import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import { commitRebuild, NO_LEDGER } from '../src/rebuild-commit.js';
import type {
  RebuildAppendIntent, RebuildCommitInput, RebuildHostSession, RebuildLedgerHooks,
} from '../src/rebuild-commit.js';
import type {
  RebuildOrigin, RebuildRemovedUnit,
} from '../src/rebuild-events.js';
import type { RebuildNode } from '../src/rebuild-plan.js';
import type { HostRebuildReaders } from '../src/rebuild-precheck.js';


const REASONING_BYTES = toBytes('chain of thought step by step');
const ARGUMENTS_BYTES = toBytes('{"path":"src/a.ts","bytes":"export const x = 1"}');
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

const R1_UNIT: RebuildRemovedUnit = {
  kind: 'assistant-reasoning', unitId: 'unit-r1', nodeId: 'dsh:s:scope:4:reasoning:0',
  bytes: REASONING_BYTES, blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
};
const A3_UNIT: RebuildRemovedUnit = {
  kind: 'tool-call-arguments', unitId: 'unit-a3', nodeId: 'dsh:s:scope:13:call:call_3',
  bytes: ARGUMENTS_BYTES, callId: 'call_3', callOrdinal: 2, toolName: 'write_file',
};

const SURFACE = [2, 3, 4, 6, 7, 10, 11, 12, 13, 15, 16, 17];
const SHADOWED = [4, 6, 7, 10, 11, 12, 13, 15, 16, 17];
const REPLACEMENT_SURFACE = [2, 3, 4, 11, 6, 7, 10, 12, 13, 15, 16, 17];

function fakeLog(): RebuildNode[] {
  return [
    { type: 'system/message', seq: 2, visible: true, contentBlocks: 1 },
    { type: 'user/message', seq: 3, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 4, visible: true, contentBlocks: 3,
      toolCallIds: ['call_1'], unitDigests: [sha256Sync(REASONING_BYTES)] },
    { type: 'tool/call', seq: 5, callId: 'call_1', name: 'web_search' },
    { type: 'tool/result', seq: 6, visible: true, callId: 'call_1', contentBlocks: 1 },
    { type: 'assistant/message', seq: 7, visible: true, contentBlocks: 1,
      toolCallIds: ['call_2'], unitDigests: [] },
    { type: 'tool/call', seq: 8, callId: 'call_2', name: 'read_file' },
    { type: 'tool/result', seq: 9, visible: false, callId: 'call_2', contentBlocks: 1 },
    { type: 'tool/result', seq: 10, visible: true, callId: 'call_2', contentBlocks: 1 },
    { type: 'user/message', seq: 11, visible: true, contentBlocks: 1 },
    { type: 'developer/message', seq: 12, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 13, visible: true, contentBlocks: 2,
      toolCallIds: ['call_3'], unitDigests: [sha256Sync(ARGUMENTS_BYTES)] },
    { type: 'tool/call', seq: 14, callId: 'call_3', name: 'write_file' },
    { type: 'tool/result', seq: 15, visible: true, callId: 'call_3', contentBlocks: 0 },
    { type: 'system/message', seq: 16, visible: true, contentBlocks: 1 },
    { type: 'assistant/message', seq: 17, visible: true, contentBlocks: 1,
      toolCallIds: [], unitDigests: [] },
  ];
}

function messageOf(id: string, role: string, content: readonly unknown[],
  source: Readonly<Record<string, unknown>>,
  extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { id, role, content, source, ...extra };
}

function fakeOrigins(): Map<number, RebuildOrigin> {
  return new Map<number, RebuildOrigin>([
    [4, { seq: 4, type: 'assistant/message', message: messageOf('asst-1', 'assistant', [
      { type: 'reasoning', text: 'chain of thought step by step' },
      { type: 'text', text: 'searching now' },
      { type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"q":"retry logic"}' },
    ], { ...MODEL_SOURCE, replayState: { turn: 1 } }) } as RebuildOrigin],
    [6, { seq: 6, type: 'tool/result', message: messageOf('res-1', 'tool',
      [{ type: 'text', text: '10 hits' }], { kind: 'tool', callId: 'call_1' },
      { toolCallId: 'call_1', isError: true }),
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      meta: { durationMs: 12 } } as RebuildOrigin],
    [7, { seq: 7, type: 'assistant/message', message: messageOf('asst-2', 'assistant', [
      { type: 'tool-call', id: 'call_2', name: 'read_file', arguments: '{"path":"b.ts"}' },
    ], MODEL_SOURCE) } as RebuildOrigin],
    [10, { seq: 10, type: 'tool/result', message: messageOf('res-2', 'tool',
      [{ type: 'text', text: 'file bytes' }], { kind: 'tool', callId: 'call_2' },
      { toolCallId: 'call_2', isError: false }) } as RebuildOrigin],
    [11, { seq: 11, type: 'user/message', message: messageOf('user-2', 'user',
      [{ type: 'text', text: 'go on' }], { kind: 'user' }) } as RebuildOrigin],
    [12, { seq: 12, type: 'developer/message', message: messageOf('dev-1', 'developer',
      [{ type: 'text', text: 'tools added' }], { kind: 'developer' }) } as RebuildOrigin],
    [13, { seq: 13, type: 'assistant/message', message: messageOf('asst-4', 'assistant', [
      { type: 'text', text: 'writing' },
      { type: 'tool-call', id: 'call_3', name: 'write_file',
        arguments: '{"path":"src/a.ts","bytes":"export const x = 1"}' },
    ], MODEL_SOURCE) } as RebuildOrigin],
    [15, { seq: 15, type: 'tool/result', message: messageOf('res-3', 'tool', [],
      { kind: 'tool', callId: 'call_3' }, { toolCallId: 'call_3', isError: false }) } as RebuildOrigin],
    [16, { seq: 16, type: 'system/message', message: messageOf('sys-2', 'system',
      [{ type: 'text', text: 'section note' }], { kind: 'system-prompt' }) } as RebuildOrigin],
    [17, { seq: 17, type: 'assistant/message', message: messageOf('asst-3', 'assistant',
      [{ type: 'text', text: 'done' }], MODEL_SOURCE) } as RebuildOrigin],
  ]);
}

interface FakeAppend {
  readonly type: string;
  readonly data: unknown;
  readonly intent?: RebuildAppendIntent;
}

function fakeHost(surface: readonly number[]) {
  const appended: FakeAppend[] = [];
  const calls: string[] = [];
  const seqs: number[] = [];
  let live = [...surface];
  let failAt = -1;
  let nextSeq = 100;
  const session: RebuildHostSession = {
    surfaceNodes: () => [...live],
    append: (type, data, intent) => {
      calls.push(`append:${type as string}`);
      if (appended.length === failAt) throw new Error('append exploded');
      appended.push({ type, data, ...(intent === undefined ? {} : { intent }) });
      const seq = ++nextSeq;
      seqs.push(seq);
      return { seq };
    },
  };
  return {
    session, appended, calls, seqs,
    get nextCalls(): number { return calls.filter(call => call === 'next').length; },
    failAppendAt(index: number): void { failAt = index; },
    moveTail(): void { live = [...live, Math.max(...live) + 1]; },
    seqAt(index: number): number {
      const seq = seqs[index];
      if (seq === undefined) throw new Error(`no append at position ${String(index)}`);
      return seq;
    },
  };
}

const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };

function fakeNext(calls: string[], config: unknown = CONFIG): () => unknown {
  return () => {
    calls.push('next');
    return config;
  };
}

function fakeLedger() {
  const state = { begins: 0, finishes: 0, throwInBegin: false, throwInFinish: false };
  let onBegin: (() => void) | undefined;
  const hooks: RebuildLedgerHooks = {
    begin: async () => {
      state.begins += 1;
      onBegin?.();
      if (state.throwInBegin) throw new Error('begin exploded');
    },
    finish: async () => {
      if (state.throwInFinish) throw new Error('finish exploded');
      state.finishes += 1;
    },
  };
  return { hooks, state, duringBegin: (action: () => void): void => { onBegin = action; } };
}

const ACCEPTING_READERS: HostRebuildReaders = {
  knownEventTypes: new Set<string>(['compaction/prune', 'user/message', 'assistant/message',
    'tool/call', 'tool/result', 'system/message', 'developer/message']),
  rowAdmission: () => undefined,
  relationships: () => undefined,
};

function baseInput(host: ReturnType<typeof fakeHost>, ledger: RebuildLedgerHooks,
  overrides: Partial<RebuildCommitInput> = {}): RebuildCommitInput {
  let ids = 0;
  return {
    nodes: fakeLog(),
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [
      { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
      { unitId: 'unit-a3', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: 13, digest: sha256Sync(ARGUMENTS_BYTES) },
    ],
    sessionId: 's',
    entryLength: 18,
    turn: 2,
    step: 1,
    shadowedTokenCount: () => 4242,
    origins: fakeOrigins(),
    removedUnits: new Map([['unit-r1', R1_UNIT], ['unit-a3', A3_UNIT]]),
    newMessageId: () => `new-${String(++ids)}`,
    surfaceSeqs: SURFACE,
    readers: ACCEPTING_READERS,
    session: host.session,
    flush: async () => undefined,
    ledger,
    ...overrides,
  };
}

const EXPECTED_APPENDS = [
  'compaction/prune', 'user/message',
  'assistant/message', 'tool/call', 'tool/result',
  'assistant/message', 'tool/call', 'tool/result',
  'user/message', 'developer/message',
  'assistant/message', 'tool/call', 'tool/result',
  'system/message', 'assistant/message',
];

test('next() runs before any append, the config comes back, and the block lands in order', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const next = fakeNext(host.calls);
  const result = await commitRebuild(baseInput(host, ledger.hooks), next);

  assert.equal(host.calls[0], 'next');
  assert.equal(host.nextCalls, 1);
  assert.equal(result.config, CONFIG);
  assert.deepEqual(host.appended.map(row => row.type), EXPECTED_APPENDS);
  assert.equal(ledger.state.begins, 1);
  assert.equal(ledger.state.finishes, 1);

  const price = host.appended[0];
  assert.ok(price !== undefined && price.type === 'compaction/prune');
  assert.equal(price.intent, undefined, 'the price row is log-only');
  const replacement = host.appended[1];
  assert.ok(replacement !== undefined && replacement.type === 'user/message');
  assert.deepEqual(replacement.intent?.surfaceOp, { op: 'replace', startSeq: 4, endSeq: 17 });
  assert.deepEqual(replacement.intent?.sourceEventSeqs, [...SHADOWED, host.seqAt(0)]);

  const callCopy1 = host.appended[3];
  assert.ok(callCopy1 !== undefined && callCopy1.type === 'tool/call');
  assert.equal(callCopy1.intent, undefined, 'the call copy is log-only');
  assert.deepEqual((callCopy1.data as { callId: string }).callId, 'call_1');
  const resultCopy1 = host.appended[4];
  assert.ok(resultCopy1 !== undefined && resultCopy1.type === 'tool/result');
  assert.deepEqual(resultCopy1.intent?.surfaceOp, 'append');
  assert.deepEqual(resultCopy1.intent?.sourceEventSeqs, [host.seqAt(3)]);

  assert.ok(result.outcome.kind === 'applied');
  assert.deepEqual(result.outcome.landed.map(row => row.seq), host.seqs);
  assert.deepEqual(result.withheld, []);
});

test('the flush sits after the last append and before the finish row', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const hooks: RebuildLedgerHooks = {
    begin: async event => {
      host.calls.push('begin');
      await ledger.hooks.begin(event);
    },
    finish: async event => {
      host.calls.push('finish');
      await ledger.hooks.finish(event);
    },
  };
  const result = await commitRebuild(baseInput(host, hooks, {
    flush: async () => { host.calls.push('flush'); },
  }), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'applied');
  assert.deepEqual(host.calls,
    ['next', 'begin', ...EXPECTED_APPENDS.map(type => `append:${type}`), 'flush', 'finish']);
});

test('a refused plan appends nothing', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const result = await commitRebuild(
    baseInput(host, ledger.hooks, { nativeCompactionOpen: true }), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'refused');
  assert.equal(result.outcome.reason, 'native-compaction-open');
  assert.equal(result.outcome.final, false, 'an open compaction is not a final refusal');
  assert.deepEqual(result.outcome.withheld, [], 'no verdict is withheld for good');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.equal(host.nextCalls, 1);
  assert.equal(ledger.state.begins, 0);
});

const REPLACEMENT_APPENDS = [
  'compaction/prune', 'user/message',
  'assistant/message', 'user/message',
  'tool/call', 'tool/result',
  'assistant/message', 'tool/call', 'tool/result',
  'developer/message', 'assistant/message', 'tool/call', 'tool/result',
  'system/message', 'assistant/message',
];

test('a visible row missing from surfaceSeqs refuses as unsupported-node', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const result = await commitRebuild(
    baseInput(host, ledger.hooks, { surfaceSeqs: SURFACE.filter(seq => seq !== 10) }),
    fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'refused');
  assert.equal(result.outcome.reason, 'unsupported-node');
  assert.equal(result.outcome.final, true, 'unsupported-node is a final refusal');
  assert.deepEqual(result.outcome.withheld, [
    { unitId: 'unit-r1', unitKind: 'assistant-reasoning', action: 'forgetall' },
    { unitId: 'unit-a3', unitKind: 'tool-call-arguments', action: 'forgetall' },
  ], 'one entry per verdict handed to the planner');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.equal(ledger.state.begins, 0, 'the refusal sits before the begin row');
});

test('a replacement at a later seq and an earlier surface position lands the block', async () => {
  const host = fakeHost(REPLACEMENT_SURFACE);
  const ledger = fakeLedger();
  const result = await commitRebuild(
    baseInput(host, ledger.hooks, { surfaceSeqs: REPLACEMENT_SURFACE }), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'applied', JSON.stringify(result.outcome));
  assert.deepEqual(host.appended.map(row => row.type), REPLACEMENT_APPENDS);
  const price = host.appended[0];
  assert.ok(price !== undefined && price.type === 'compaction/prune');
  assert.deepEqual((price.data as { readonly shadowedSeqs: readonly number[] }).shadowedSeqs,
    REPLACEMENT_SURFACE.slice(REPLACEMENT_SURFACE.indexOf(4)));
  assert.equal(ledger.state.begins, 1);
  assert.equal(ledger.state.finishes, 1);
});

test('readers left out refuse as precheck-unavailable before anything is written', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const { readers: _readers, ...withoutReaders } = baseInput(host, ledger.hooks);
  const result = await commitRebuild(withoutReaders, fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'refused');
  assert.equal(result.outcome.reason, 'precheck-unavailable');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.equal(ledger.state.begins, 0, 'no begin row: the refusal sits before it');
});

test('a surface that changed after the last wait is refused as tail-moved', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  ledger.duringBegin(() => host.moveTail());
  const result = await commitRebuild(baseInput(host, ledger.hooks), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'refused');
  assert.equal(result.outcome.reason, 'tail-moved');
  assert.equal(result.outcome.final, false, 'a moved tail is not a final refusal');
  assert.deepEqual(result.outcome.withheld, [], 'no verdict is withheld for good');
  assert.equal(result.outcome.stage, 'begin', 'the begin row is open on disk');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.equal(ledger.state.begins, 1, 'the begin row was written');
  assert.equal(ledger.state.finishes, 0);
});

test('a throw before the first append appends nothing', async () => {
  const begun = fakeHost(SURFACE);
  const begunLedger = fakeLedger();
  begunLedger.state.throwInBegin = true;
  const begunResult = await commitRebuild(baseInput(begun, begunLedger.hooks), fakeNext(begun.calls));
  assert.ok(begunResult.outcome.kind === 'refused');
  assert.equal(begunResult.outcome.reason, 'begin exploded');
  assert.equal(begun.appended.length, 0);
  assert.equal(begunResult.config, CONFIG);

  const first = fakeHost(SURFACE);
  const firstLedger = fakeLedger();
  first.failAppendAt(0);
  const firstResult = await commitRebuild(baseInput(first, firstLedger.hooks), fakeNext(first.calls));
  assert.ok(firstResult.outcome.kind === 'refused');
  assert.equal(firstResult.outcome.reason, 'append exploded');
  assert.equal(firstResult.outcome.stage, 'begin', 'the begin row is open on disk');
  assert.equal(first.appended.length, 0);
  assert.equal(firstResult.config, CONFIG);
});

test('a throw on the third append is thrown again, and the fake log holds two appends', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  host.failAppendAt(2);

  await assert.rejects(
    commitRebuild(baseInput(host, ledger.hooks), fakeNext(host.calls)),
    { message: 'append exploded' },
  );
  assert.deepEqual(host.appended.map(row => row.type), ['compaction/prune', 'user/message']);
});

test('a throw after the last append is caught: the step goes on, the begin row stays open', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  ledger.state.throwInFinish = true;
  const result = await commitRebuild(baseInput(host, ledger.hooks), fakeNext(host.calls));

  assert.deepEqual(host.appended.map(row => row.type), EXPECTED_APPENDS);
  assert.equal(result.config, CONFIG);
  assert.ok(result.outcome.kind === 'refused');
  assert.equal(result.outcome.reason, 'finish exploded');
  assert.equal(result.outcome.stage, 'finish');
  assert.equal(ledger.state.begins, 1, 'the begin row was written');
  assert.equal(ledger.state.finishes, 0, 'no finish row landed: the begin row is open');
});

test('an aborted signal appends nothing', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const controller = new AbortController();
  controller.abort();
  const result = await commitRebuild(
    baseInput(host, ledger.hooks, { signal: controller.signal }), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'aborted');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.equal(host.nextCalls, 1);
  assert.equal(ledger.state.begins, 0);
});

test('no surviving verdict writes nothing and refuses nothing', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const result = await commitRebuild(baseInput(host, ledger.hooks, {
    verdicts: [
      { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'keeplines',
        nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
    ],
  }), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'no-plan');
  assert.equal(result.config, CONFIG);
  assert.equal(host.appended.length, 0);
  assert.deepEqual(result.withheld, [{
    unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'keeplines', reason: 'partial-answer',
  }]);
});

test('a reasoning forgetall is applied on any route', async () => {
  for (const provider of ['deepseek-official', 'unheard-of']) {
    const host = fakeHost(SURFACE);
    const ledger = fakeLedger();
    const result = await commitRebuild(baseInput(host, ledger.hooks, {
      verdicts: [
        { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'forgetall',
          nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
      ],
    }), fakeNext(host.calls, { provider, model: 'deepseek-flash' }));

    assert.ok(result.outcome.kind === 'applied',
      `provider ${provider}: the block lands (${JSON.stringify(result.outcome)})`);
    assert.deepEqual(result.withheld, [], `provider ${provider}: no verdict is withheld`);
    assert.deepEqual(host.appended.map(row => row.type), EXPECTED_APPENDS,
      `provider ${provider}: the whole block lands`);
    assert.deepEqual(result.outcome.plan.removals, [{
      unitId: 'unit-r1', kind: 'assistant-reasoning', nodeSeq: 4,
      digest: sha256Sync(REASONING_BYTES),
    }], `provider ${provider}: the reasoning verdict is the plan's removal`);
  }
});

test('the default ledger does nothing and the block still lands', async () => {
  const host = fakeHost(SURFACE);
  const result = await commitRebuild(
    baseInput(host, NO_LEDGER), fakeNext(host.calls));

  assert.ok(result.outcome.kind === 'applied');
  assert.deepEqual(host.appended.map(row => row.type), EXPECTED_APPENDS);
});

test('ISSUE-844: the price is taken over the commit\'s own span', async () => {
  const host = fakeHost(SURFACE);
  const ledger = fakeLedger();
  const priced: (readonly number[])[] = [];
  const result = await commitRebuild(baseInput(host, ledger.hooks, {
    shadowedTokenCount: (seqs: readonly number[]): number => {
      priced.push([...seqs]);
      return 4242;
    },
  }), fakeNext(host.calls, { provider: 'deepseek-official', model: 'deepseek-flash' }));

  assert.ok(result.outcome.kind === 'applied', JSON.stringify(result.outcome));
  assert.deepEqual(result.outcome.plan.shadowedSeqs, SHADOWED,
    'the commit\'s own span: the surface from the reasoning verdict on');
  assert.deepEqual(priced, [SHADOWED],
    'the price is asked for once, over the commit\'s own shadowed seqs');
  const price = host.appended[0];
  assert.ok(price !== undefined && price.type === 'compaction/prune');
  assert.equal((price.data as { readonly shadowedTokenCount: unknown }).shadowedTokenCount, 4242,
    'the row carries the count the function answered');
});

runSuite("test/rebuild-commit.test.ts");

