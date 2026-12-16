import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { Clock, Ledger, LedgerEvent } from '@cremator/core';
import { sha256Sync, toBytes } from '@cremator/core';
import { commitRebuild } from '../src/rebuild-commit.js';
import type { RebuildCommitInput, RebuildHostSession, RebuildLedgerBegin } from '../src/rebuild-commit.js';
import { MOUNT_STATE_FILE, readRebuildRows } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import type { RebuildBlock, RebuildOrigin, RebuildRemovedUnit } from '../src/rebuild-events.js';
import type { RebuildNode, RebuildPlan } from '../src/rebuild-plan.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import { backfillRebuildEngineRows, rebuildLedgerHooks } from '../src/rebuild-state.js';
import { preparedGeneratedBytes } from '../src/cremated-bytes.js';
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

const ACCEPTING_READERS: HostRebuildReaders = {
  knownEventTypes: new Set<string>(['compaction/prune', 'user/message', 'assistant/message',
    'tool/call', 'tool/result', 'system/message', 'developer/message']),
  rowAdmission: () => undefined,
  relationships: () => undefined,
};

const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };

function fakeHost(surface: readonly number[], statePath: string) {
  const appended: { readonly type: string }[] = [];
  const log: number[] = [];
  let nextSeq = -1;
  let stateAtFirstAppend: string | null = null;
  const session: RebuildHostSession = {
    surfaceNodes: () => [...surface],
    append: (type) => {
      if (stateAtFirstAppend === null) {
        stateAtFirstAppend = readFileSync(statePath, 'utf8');
      }
      appended.push({ type });
      log.push(++nextSeq);
      return { seq: nextSeq };
    },
  };
  return {
    session, appended, log,
    firstAppendState(): string {
      assert.ok(stateAtFirstAppend !== null, 'no append ever ran');
      return stateAtFirstAppend;
    },
    cutLogTo(length: number): void {
      assert.ok(length <= log.length, 'a cut cannot lengthen the log');
      log.length = length;
    },
  };
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-state-'));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function mountOf(root: string): Promise<{
  storage: ReturnType<typeof resolveSessionStorage>;
  ledger: Awaited<ReturnType<typeof openLedger>>;
  hooks: ReturnType<typeof rebuildLedgerHooks>;
  statePath: string;
  close: () => Promise<void>;
}> {
  const clock: Clock = { nowMs: () => 1234 };
  const storage = resolveSessionStorage(root, 's');
  const ledger = await openLedger(storage, clock);
  return {
    storage, ledger,
    hooks: rebuildLedgerHooks({ sessionId: 's', storage, ledger, clock, journal: () => undefined }),
    statePath: join(dirname(storage.databasePath), MOUNT_STATE_FILE),
    close: () => ledger.close(),
  };
}

function baseInput(host: ReturnType<typeof fakeHost>, hooks: ReturnType<typeof rebuildLedgerHooks>,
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
    ledger: hooks,
    ...overrides,
  };
}

const BLOCK_ROWS = 15;

async function eventsOf(ledger: Awaited<ReturnType<typeof openLedger>>): Promise<LedgerEvent[]> {
  const events: LedgerEvent[] = [];
  for await (const entry of ledger.events('s')) {
    events.push(entry.event);
  }
  return events;
}

function beginOf(root: string): RebuildBeginRecord {
  const rows = readRebuildRows(resolveSessionStorage(root, 's'), Number.MAX_SAFE_INTEGER);
  const row = rows[0];
  assert.ok(row !== undefined, 'the file holds no rebuild row');
  return row.begin;
}

test('the begin row is on disk before the first append, and the finish row after the flush',
  async () => {
    await withRoot(async root => {
      const mount = await mountOf(root);
      try {
        const host = fakeHost(SURFACE, mount.statePath);
        const begun: RebuildLedgerBegin[] = [];
        const recording = { ...mount.hooks,
          begin: async (event: RebuildLedgerBegin): Promise<void> => {
            begun.push(event);
            return mount.hooks.begin(event);
          } };
        const result = await commitRebuild(baseInput(host, recording), () => CONFIG);
        assert.ok(result.outcome.kind === 'applied');

        const early = JSON.parse(host.firstAppendState()) as
          { rebuilds?: { begin: RebuildBeginRecord; finish?: unknown }[] };
        const earlyRow = early.rebuilds?.[0];
        assert.ok(earlyRow !== undefined, 'the first append saw no begin row');
        assert.equal(earlyRow.begin.boundarySeq, 4);
        assert.equal(earlyRow.begin.lastSeq, 17);
        assert.equal(earlyRow.begin.removals.length, 2);
        assert.equal(earlyRow.begin.rows.length, BLOCK_ROWS);
        assert.equal(earlyRow.finish, undefined);
        const argumentsRemoval = earlyRow.begin.removals
          .find(removal => removal.unitId === 'unit-a3');
        const reasoningRemoval = earlyRow.begin.removals
          .find(removal => removal.unitId === 'unit-r1');
        assert.equal(argumentsRemoval?.callId, 'call_3');
        assert.ok(argumentsRemoval?.recallId.startsWith('recall:sha256:'));
        assert.equal(reasoningRemoval?.callId, null);
        assert.deepEqual(reasoningRemoval?.blockOrdinals, [0]);

        assert.ok(existsSync(mount.statePath));
        const begin = beginOf(root);
        assert.equal(begin.intentId, earlyRow.begin.intentId);
        const rows = readRebuildRows(mount.storage, host.log.length);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.open, false);
        assert.equal(rows[0]?.finish?.landed.length, BLOCK_ROWS);
        assert.equal(rows[0]?.finish?.finishedAtMs, 1234);

        const landed = rows[0]?.finish?.landed ?? [];
        assert.equal(landed[0]?.originSeq, null);
        assert.equal(landed[1]?.originSeq, null);
        assert.equal(landed[2]?.originSeq, 4);
        assert.equal(landed[3]?.originSeq, 5);

        const events = await eventsOf(mount.ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
        assert.ok(events[2]?.kind === 'applied');
        assert.equal(events[2].receipt.intentId, begin.intentId);

        const engine = (events[1] as unknown as { engine?: unknown }).engine as {
          intent: { intentId: string; eventId: string };
          sealedEpisodeIds: readonly string[]; removedBytes: number; generatedBytes: number | null;
          recallIds: readonly string[];
          sources: readonly { source: { nodeId: string }; recallId: string }[];
        } | undefined;
        assert.ok(engine !== undefined, 'the second prepared row carries the engine block');
        assert.equal(engine.intent.intentId, begin.intentId);
        assert.equal(engine.intent.eventId, 'dsh:s:rebuild:4');
        assert.deepEqual(engine.sealedEpisodeIds, []);
        assert.equal(engine.removedBytes, REASONING_BYTES.byteLength + ARGUMENTS_BYTES.byteLength);
        assert.ok(reasoningRemoval !== undefined && argumentsRemoval !== undefined);
        const receiptText = begun[0]?.block.receiptText;
        assert.ok(receiptText !== undefined, 'the begin hook saw the block');
        assert.equal(receiptText,
          `[not retained] reasoning turn 1 step 1 · necromancy ${reasoningRemoval.recallId}\n`
          + `[not retained] write_file (call #2) arguments · necromancy ${argumentsRemoval.recallId}`);
        const receiptBytes = toBytes(receiptText).byteLength;
        assert.equal(receiptBytes, 270);
        assert.equal(engine.removedBytes, 77);
        assert.equal(engine.generatedBytes, receiptBytes);
        assert.equal(engine.removedBytes - engine.generatedBytes,
          77 - 270, 'the T1 term is net: removed minus generated');
        assert.deepEqual(engine.recallIds, [reasoningRemoval?.recallId, argumentsRemoval?.recallId]);
        assert.deepEqual(engine.sources.map(item => item.source.nodeId), [R1_UNIT.nodeId, A3_UNIT.nodeId]);

        assert.ok(argumentsRemoval !== undefined);
        const recalled = await mount.ledger.recall(argumentsRemoval.recallId);
        assert.deepEqual(recalled.parts[0]?.bytes, ARGUMENTS_BYTES);
      } finally {
        await mount.close();
      }
    });
  });

test('the flush is awaited before the finish row is written', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root);
    try {
      const host = fakeHost(SURFACE, mount.statePath);
      let flushed = false;
      let release: (() => void) | undefined;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const pending = commitRebuild(baseInput(host, mount.hooks, {
        flush: async () => { flushed = true; return gate; },
      }), () => CONFIG);
      await waitFor(() => flushed);

      const mid = readRebuildRows(mount.storage, host.log.length);
      assert.equal(mid.length, 1);
      assert.equal(mid[0]?.open, true);
      assert.equal(mid[0]?.finish, null);

      release?.();
      const result = await pending;
      assert.ok(result.outcome.kind === 'applied');
      const after = readRebuildRows(mount.storage, host.log.length);
      assert.equal(after[0]?.open, false);
      assert.ok(after[0]?.finish !== null && after[0]?.finish !== undefined);
    } finally {
      await mount.close();
    }
  });
});

test('a finish row whose last seq is past the end of the log still reads closed', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root);
    try {
      const host = fakeHost(SURFACE, mount.statePath);
      const result = await commitRebuild(baseInput(host, mount.hooks), () => CONFIG);
      assert.ok(result.outcome.kind === 'applied');
      assert.equal(readRebuildRows(mount.storage, host.log.length)[0]?.open, false);

      host.cutLogTo(3);
      const cut = readRebuildRows(mount.storage, host.log.length);
      assert.equal(cut.length, 1);
      assert.equal(cut[0]?.open, false);
      assert.ok(cut[0]?.finish !== null);
    } finally {
      await mount.close();
    }
  });
});

test('a verdict withheld before the ledger step writes no archive row', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root);
    try {
      const host = fakeHost(SURFACE, mount.statePath);
      const result = await commitRebuild(baseInput(host, mount.hooks, {
        verdicts: [
          { unitId: 'unit-r1', kind: 'assistant-reasoning', action: 'keeplines',
            nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
        ],
      }), () => CONFIG);
      assert.ok(result.outcome.kind === 'no-plan');
      assert.equal(host.appended.length, 0);
      assert.deepEqual(await eventsOf(mount.ledger), []);
      assert.equal(existsSync(mount.statePath), false);
    } finally {
      await mount.close();
    }
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let waits = 0; waits < 1000; waits += 1) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(condition(), 'the waited-for condition never held');
}

test('a block planned again for the same intent appends no second engine row', async () => {
  await withRoot(async root => {
    let now = 1000;
    const clock: Clock = { nowMs: () => ++now };
    const storage = resolveSessionStorage(root, 's');
    const ledger = await openLedger(storage, clock);
    const hooks = rebuildLedgerHooks({ sessionId: 's', storage, ledger, clock, journal: () => undefined });
    const begun: RebuildLedgerBegin[] = [];
    const recording = { ...hooks,
      begin: async (event: RebuildLedgerBegin): Promise<void> => {
        begun.push(event);
        return hooks.begin(event);
      } };
    try {
      const host = fakeHost(SURFACE, join(dirname(storage.databasePath), MOUNT_STATE_FILE));
      const result = await commitRebuild(baseInput(host, recording), () => CONFIG);
      assert.ok(result.outcome.kind === 'applied');
      assert.deepEqual((await eventsOf(ledger)).map(event => event.kind),
        ['prepared', 'prepared', 'applied']);

      const event = begun[0];
      assert.ok(event !== undefined, 'the commit ran the begin hook');
      await hooks.begin(event);
      const events = await eventsOf(ledger);
      assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied'],
        'the second begin appends no row and is not refused');
      assert.equal(events[1]?.atMs, events[0]?.atMs,
        'the engine row carries the intent\'s own prepared time, not its begin\'s clock');
    } finally {
      await ledger.close();
    }
  });
});

function ledgerWithoutEngineRows(store: Ledger): Ledger {
  return {
    prepare: application => store.prepare(application),
    append: async event => event.kind === 'prepared'
      && event.eventKey.startsWith('rebuild-prepared:')
      ? { sequence: -1, event }
      : store.append(event),
    events: sessionId => store.events(sessionId),
    recall: (id, options) => store.recall(id, options),
    close: () => store.close(),
  };
}

test('a backfilled row without unit facts records generated bytes unknown', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root);
    try {
      const clock: Clock = { nowMs: () => 1234 };
      const hooks = rebuildLedgerHooks({ sessionId: 's', storage: mount.storage,
        ledger: ledgerWithoutEngineRows(mount.ledger), clock, journal: () => undefined });
      const host = fakeHost(SURFACE, mount.statePath);
      const result = await commitRebuild(baseInput(host, hooks), () => CONFIG);
      assert.ok(result.outcome.kind === 'applied');
      assert.deepEqual((await eventsOf(mount.ledger)).map(event => event.kind),
        ['prepared', 'applied'], 'the old shape has no engine row');

      const begin = beginOf(root);
      const oldBegin: RebuildBeginRecord = {
        ...begin,
        removals: begin.removals.map(({ unit: _unit, ...rest }) => rest),
      };
      const journalLines: string[] = [];
      await backfillRebuildEngineRows({ sessionId: 's', storage: mount.storage,
        ledger: mount.ledger, clock,
        journal: kind => { journalLines.push(kind); } }, [oldBegin]);
      assert.deepEqual(journalLines, ['rebuild-engine-row-backfilled']);

      const events = await eventsOf(mount.ledger);
      const engineEvent = events.find(event => event.kind === 'prepared' && 'engine' in event);
      assert.ok(engineEvent !== undefined, 'the backfill wrote the engine row');
      const engine = (engineEvent as unknown as { engine: {
        removedBytes: number; generatedBytes: number | null } }).engine;
      assert.equal(engine.removedBytes, 77);
      assert.equal(engine.generatedBytes, null, 'unknown, not a silent 0');
      assert.equal(preparedGeneratedBytes(engineEvent), null,
        'the reader treats the missing figure as unknown, not gross');
    } finally {
      await mount.close();
    }
  });
});

test('a rebuild with no receipt text keeps generated 0 known', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root);
    try {
      const plan: RebuildPlan = {
        boundarySeq: 4, shadowedRange: { start: 4, end: 4 }, shadowedSeqs: [4],
        copies: [], removals: [],
      };
      const block: RebuildBlock = { rows: [], archives: [], receiptText: '' };
      await mount.hooks.begin({ sessionId: 's', plan, block, edits: [], units: [],
        entryLength: 0 });
      const events = await eventsOf(mount.ledger);
      assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared']);
      const engineEvent = events[1];
      assert.ok(engineEvent !== undefined);
      assert.equal(preparedGeneratedBytes(engineEvent), 0,
        'an empty receipt is a known zero, not unknown');
      const engine = (engineEvent as unknown as { engine: {
        removedBytes: number; generatedBytes: number | null } }).engine;
      assert.equal(engine.removedBytes, 0);
      assert.equal(engine.generatedBytes, 0);
    } finally {
      await mount.close();
    }
  });
});

runSuite("test/rebuild-state.test.ts");

