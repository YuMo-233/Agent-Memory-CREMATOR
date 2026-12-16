import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { Clock, LedgerEvent } from '@cremator/core';
import { sha256Sync, toBytes } from '@cremator/core';
import { createRacoonsPlugin, resolveStorage } from '../src/plugin.js';
import type { DshMountContext } from '../src/plugin.js';
import { readWithheldUnitIds, writePruneRound } from '../src/prune-round-store.js';
import { commitRebuild, journalRepairOutcome, repairRebuild } from '../src/rebuild-commit.js';
import type {
  RebuildAppendIntent, RebuildCommitInput, RebuildHostSession, RebuildRepairInput,
  RebuildRepairLedger, RebuildRepairOutcome, RebuildRepairSession,
} from '../src/rebuild-commit.js';
import { readRebuildRows, writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import type { RebuildOrigin, RebuildRemovedUnit } from '../src/rebuild-events.js';
import type { RebuildNode, RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import { rebuildLedgerHooks, rebuildRepairLedger } from '../src/rebuild-state.js';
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

const ENTRY_LENGTH = 23;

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
      { toolCallId: 'call_1', isError: false }) } as RebuildOrigin],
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

const REMOVED_UNITS = new Map<string, RebuildRemovedUnit>([
  ['unit-r1', R1_UNIT], ['unit-a3', A3_UNIT],
]);

const VERDICTS = [
  { unitId: 'unit-r1', kind: 'assistant-reasoning' as const, action: 'forgetall' as const,
    nodeSeq: 4, digest: sha256Sync(REASONING_BYTES) },
  { unitId: 'unit-a3', kind: 'tool-call-arguments' as const, action: 'forgetall' as const,
    nodeSeq: 13, digest: sha256Sync(ARGUMENTS_BYTES) },
];

const ACCEPTING_READERS: HostRebuildReaders = {
  knownEventTypes: new Set<string>(['compaction/prune', 'user/message', 'assistant/message',
    'tool/call', 'tool/result', 'system/message', 'developer/message']),
  rowAdmission: () => undefined,
  relationships: () => undefined,
};

const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };

interface FakeEvent {
  readonly seq: number;
  readonly type: string;
  data?: unknown;
  surfaceOp?: unknown;
  sourceEventSeqs?: readonly number[];
}

type CutAt = number | 'finish';

function fakeHost(cutAt: CutAt) {
  const events: FakeEvent[] = [];
  for (let seq = 0; seq < 18; seq += 1) {
    events.push({ seq, type: seq === 0 ? 'turn/start' : 'step/start', data: {} });
  }
  events.push({ seq: 18, type: 'step/end', data: { turn: 1, step: 1 } });
  events.push({ seq: 19, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  events.push({ seq: 20, type: 'turn/start', data: { turn: 2 } });
  events.push({ seq: 21, type: 'step/start', data: { turn: 2, step: 1 } });
  events.push({ seq: 22, type: 'request/header', data: { tools: ['read_file'] } });
  const surfaceNodes = [...SURFACE];
  let appendCount = 0;
  let armed = true;
  const append = (type: string, data: unknown, intent?: RebuildAppendIntent): { readonly seq: number } => {
    if (armed && typeof cutAt === 'number' && appendCount === cutAt) {
      appendCount += 1;
      throw new Error(`the append of row ${String(appendCount - 1)} died`);
    }
    appendCount += 1;
    const seq = events.length;
    events.push({ seq, type, data,
      ...(intent === undefined ? {} : intent as Record<string, unknown>) });
    const op = intent?.surfaceOp;
    if (op === 'append') surfaceNodes.push(seq);
    if (typeof op === 'object' && op !== null) {
      const start = surfaceNodes.indexOf(op.startSeq);
      const end = surfaceNodes.indexOf(op.endSeq);
      assert.ok(start >= 0 && end >= start, 'the replace names a surface span');
      surfaceNodes.splice(start, end - start + 1, seq);
    }
    return { seq };
  };
  const session: RebuildHostSession = { surfaceNodes: () => [...surfaceNodes], append };
  const repairSession: RebuildRepairSession = {
    surfaceNodes: () => [...surfaceNodes], append, eventAt: (seq: number) => events[seq],
    get logLength(): number { return events.length; },
  };
  return {
    session, repairSession, events, surfaceNodes,
    disarm: (): void => { armed = false; },
    resumeClosers(closedCallIds: readonly string[]): void {
      for (const callId of closedCallIds) {
        append('tool/result', {
          turn: 2, step: 1,
          message: messageOf(`host-resume-${callId}`, 'tool',
            [{ type: 'text', text: 'The tool call was interrupted after it was requested.' }],
            { kind: 'tool', callId }, { toolCallId: callId }),
          error: { name: 'Error', code: 'interrupted' },
        }, { surfaceOp: 'append' });
      }
      append('step/end', { turn: 2, step: 1, reason: { kind: 'interrupted' } });
      append('turn/end', { turn: 2, reason: { kind: 'interrupted' } });
      append('turn/start', { turn: 3 });
      append('step/start', { turn: 3, step: 1 });
    },
    laterTurnRow(): number {
      return append('user/message', messageOf('user-later', 'user',
        [{ type: 'text', text: 'the session ran on' }], { kind: 'user' }),
        { surfaceOp: 'append' }).seq;
    },
    nativeCompaction(shadowSeq: number | null): void {
      append('compaction/start', { turn: 3, reason: 'pressure' });
      if (shadowSeq !== null) {
        append('compaction/summary', messageOf('summary-1', 'user',
          [{ type: 'text', text: 'earlier turns, folded' }], { kind: 'compaction' }),
          { surfaceOp: { op: 'replace', startSeq: shadowSeq, endSeq: shadowSeq } });
      }
      append('compaction/end', { turn: 3 });
    },
  };
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-foreign-'));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function mountOf(root: string, finishFails: boolean): Promise<{
  storage: ReturnType<typeof resolveSessionStorage>;
  ledger: Awaited<ReturnType<typeof openLedger>>;
  hooks: ReturnType<typeof rebuildLedgerHooks>;
  close: () => Promise<void>;
}> {
  const clock: Clock = { nowMs: () => 1234 };
  const storage = resolveSessionStorage(root, 's');
  const ledger = await openLedger(storage, clock);
  const hooks = rebuildLedgerHooks({ sessionId: 's', storage, ledger, clock, journal: () => undefined });
  return {
    storage, ledger,
    hooks: finishFails
      ? { begin: hooks.begin, finish: () => Promise.reject(new Error('the finish row died')) }
      : hooks,
    close: () => ledger.close(),
  };
}

function commitInput(host: ReturnType<typeof fakeHost>,
  hooks: ReturnType<typeof rebuildLedgerHooks>): RebuildCommitInput {
  return {
    nodes: fakeLog(),
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [...VERDICTS],
    sessionId: 's',
    entryLength: ENTRY_LENGTH,
    turn: 2,
    step: 1,
    shadowedTokenCount: () => 4242,
    origins: fakeOrigins(),
    removedUnits: REMOVED_UNITS,
    newMessageId: () => randomUUID(),
    surfaceSeqs: SURFACE,
    readers: ACCEPTING_READERS,
    session: host.session,
    flush: async () => undefined,
    ledger: hooks,
  };
}

function repairInput(host: ReturnType<typeof fakeHost>, begin: RebuildBeginRecord,
  ledger: RebuildRepairLedger): RebuildRepairInput {
  return {
    sessionId: 's',
    begin,
    nodes: fakeLog(),
    origins: fakeOrigins(),
    removedUnits: new Map(),
    newMessageId: () => randomUUID(),
    turn: 2,
    step: 2,
    session: host.repairSession,
    shadowedTokenCount: () => 4242,
    flush: async () => undefined,
    readers: ACCEPTING_READERS,
    ledger,
  };
}

async function repairLedgerOf(root: string,
  begin: RebuildBeginRecord): Promise<{ ledger: RebuildRepairLedger; close: () => Promise<void> }> {
  const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 4321 });
  return {
    ledger: rebuildRepairLedger({
      sessionId: 's', storage: resolveSessionStorage(root, 's'), ledger,
      clock: { nowMs: () => 4321 }, journal: () => undefined,
    }, begin),
    close: () => ledger.close(),
  };
}

async function eventsOf(ledger: Awaited<ReturnType<typeof openLedger>>): Promise<LedgerEvent[]> {
  const events: LedgerEvent[] = [];
  for await (const entry of ledger.events('s')) {
    events.push(entry.event);
  }
  return events;
}

interface JournalLine {
  readonly kind: string;
  readonly [field: string]: unknown;
}

function journalOf(outcome: RebuildRepairOutcome,
  begin: RebuildBeginRecord): readonly JournalLine[] {
  const lines: JournalLine[] = [];
  journalRepairOutcome('s', 2, 2, begin, outcome, (kind, fields) => lines.push({ kind, ...fields }));
  return lines;
}

async function runForeignCut(root: string, cutAt: CutAt, closedCallIds: readonly string[],
  foreign: (host: ReturnType<typeof fakeHost>) => void): Promise<{
    host: ReturnType<typeof fakeHost>;
    begin: RebuildBeginRecord;
    outcome: RebuildRepairOutcome;
    journal: readonly JournalLine[];
    logLength: number;
  }> {
  const mount = await mountOf(root, cutAt === 'finish');
  try {
    const host = fakeHost(cutAt);
    const commit = commitRebuild(commitInput(host, mount.hooks), () => CONFIG);
    if (cutAt === 0) {
      const result = await commit;
      assert.ok(result.outcome.kind === 'refused');
    } else if (cutAt === 'finish') {
      const result = await commit;
      assert.ok(result.outcome.kind === 'refused');
      assert.equal(result.outcome.stage, 'finish');
    } else {
      await assert.rejects(commit, /died/);
    }
    host.disarm();
    host.resumeClosers(closedCallIds);
    foreign(host);
    const openRow = readRebuildRows(mount.storage, ENTRY_LENGTH)[0];
    assert.ok(openRow !== undefined, 'the cut left no begin row');
    assert.equal(openRow.open, true, 'the begin row stands open after the cut');
    assert.equal(openRow.finish, null);
    const repair = await repairLedgerOf(root, openRow.begin);
    try {
      const result = await repairRebuild(repairInput(host, openRow.begin, repair.ledger),
        () => CONFIG);
      assert.equal(result.config, CONFIG, 'the config next() gave rides out');
      return {
        host, begin: openRow.begin, outcome: result.outcome,
        journal: journalOf(result.outcome, openRow.begin),
        logLength: host.repairSession.logLength,
      };
    } finally {
      await repair.close();
    }
  } finally {
    await mount.close();
  }
}

test('a foreign row over a cut with nothing landed: rebuild-abandoned, the ledger writes abandoned',
  async () => {
    await withRoot(async root => {
      const cut = await runForeignCut(root, 0, [], host => { host.laterTurnRow(); });
      assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.reason, `foreign user/message at seq ${String(ENTRY_LENGTH + 4)}`);
      assert.ok(cut.outcome.foreign !== undefined);
      assert.deepEqual(cut.outcome.offSurfaceSeqs, [],
        'the replacement never landed: the kept nodes are still on the surface');
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      assert.equal(cut.logLength, ENTRY_LENGTH + 5,
        'step/end, turn/end, turn/start, step/start, the foreign row');
      assert.deepEqual(cut.journal, [{ kind: 'rebuild-abandoned', sessionId: 's', turn: 2,
        step: 2, reason: `foreign user/message at seq ${String(ENTRY_LENGTH + 4)}`,
        boundarySeq: 4, lastSeq: ENTRY_LENGTH - 1, landed: 0, offSurfaceSeqs: [], contentFixedSeqs: [] }]);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'abandoned']);
        assert.ok(events[2]?.kind === 'abandoned');
        assert.ok(String(events[2].reason).startsWith('foreign user/message'),
          'the ledger reason names the foreign row');
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows[0]?.open, false, 'any finish row closes the row');
      } finally {
        await ledger.close();
      }
    });
  });

test('a foreign row over a cut after the price row: abandoned, nothing was removed',
  async () => {
    await withRoot(async root => {
      const cut = await runForeignCut(root, 1, [], host => { host.laterTurnRow(); });
      assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.deepEqual(cut.outcome.offSurfaceSeqs, []);
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      assert.equal(cut.logLength, ENTRY_LENGTH + 6,
        'the price row, two closers, the two rows, the foreign row');
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'abandoned']);
      } finally {
        await ledger.close();
      }
    });
  });

test('a foreign row over a cut after the replacement: applied, the removal is stored',
  async () => {
    await withRoot(async root => {
      const cut = await runForeignCut(root, 2, [], host => { host.laterTurnRow(); });
      assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.deepEqual(cut.outcome.landed.map(row => row.index), [0, 1]);
      assert.equal(cut.journal[0]?.['landed'], 2);
      assert.deepEqual(cut.outcome.offSurfaceSeqs, [4, 6, 7, 10, 11, 12, 13, 15, 16, 17]);
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      assert.equal(cut.logLength, ENTRY_LENGTH + 7,
        'the price row, the replacement, two closers, the two rows, the foreign row');
      assert.deepEqual(cut.host.surfaceNodes, [2, 3, ENTRY_LENGTH + 1, ENTRY_LENGTH + 6]);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
        assert.ok(events[2]?.kind === 'applied');
        assert.equal(events[2].receipt.intentId, cut.begin.intentId);
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows[0]?.open, false, 'the row closed with the landed prefix');
        assert.equal(rows[0]?.finish?.landed.length, 2);
      } finally {
        await ledger.close();
      }
    });
  });

test('a foreign row over a cut inside a call: the false result gets its real content',
  async () => {
    await withRoot(async root => {
      const cut = await runForeignCut(root, 4, ['call_1'], host => { host.laterTurnRow(); });
      assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.contentFixedSeqs.length, 1);
      assert.deepEqual(cut.outcome.offSurfaceSeqs, [7, 10, 11, 12, 13, 15, 16, 17]);
      assert.equal(cut.logLength, ENTRY_LENGTH + 12,
        'four landed rows, three closers, the two rows, the foreign row, the price pair');
      const fixedSeq = cut.outcome.contentFixedSeqs[0];
      assert.ok(fixedSeq !== undefined);
      const fixed = cut.host.events[fixedSeq];
      assert.ok(fixed !== undefined);
      assert.equal(fixed.type, 'tool/result');
      const data = fixed.data as { message: { id: string; content: unknown }; error: unknown };
      assert.equal(data.message.id, 'host-resume-call_1');
      assert.deepEqual(data.message.content, [{ type: 'text', text: '10 hits' }]);
      assert.deepEqual(data.error, { name: 'Error', code: 'interrupted' });
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
      } finally {
        await ledger.close();
      }
    });
  });

test('a missing host closer is journaled on the abandoned line', async () => {
  await withRoot(async root => {
    const cut = await runForeignCut(root, 4, [], host => { host.laterTurnRow(); });
    assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
    assert.equal(cut.outcome.hostClosedError,
      'cremator: the host closed no result for call_1',
      'the reason the false result was not fixed rides the outcome');
    const line = cut.journal[0];
    assert.ok(line !== undefined);
    assert.equal(line.kind, 'rebuild-abandoned');
    assert.equal(line['hostClosedError'], 'cremator: the host closed no result for call_1',
      'the journal line names why the content fix did not run');
    assert.deepEqual(cut.outcome.contentFixedSeqs, []);
  });
});

test('after a native compaction the false result is left alone', async () => {
  await withRoot(async root => {
    const cut = await runForeignCut(root, 4, ['call_1'], host => {
      host.nativeCompaction(ENTRY_LENGTH + 4);
    });
    assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.reason, `foreign compaction/start at seq ${String(ENTRY_LENGTH + 9)}`);
    assert.deepEqual(cut.outcome.contentFixedSeqs, [],
      'the shadowed false result gets no content fix');
    assert.deepEqual(cut.outcome.offSurfaceSeqs, [6, 7, 10, 11, 12, 13, 15, 16, 17],
      'the call_1 result is a loss now: nothing restored it');
      assert.equal(cut.logLength, ENTRY_LENGTH + 12,
        'four landed rows, three closers, the two rows, the compaction\'s three rows');
    const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
    try {
      const events = await eventsOf(ledger);
      assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
    } finally {
      await ledger.close();
    }
  });
});

test('a foreign row over a whole block with no finish row: applied, nothing stays off',
  async () => {
    await withRoot(async root => {
      const cut = await runForeignCut(root, 'finish', [], host => { host.laterTurnRow(); });
      assert.ok(cut.outcome.kind === 'abandoned', JSON.stringify(cut.outcome));
      assert.deepEqual(cut.outcome.offSurfaceSeqs, [], 'every copy landed');
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows[0]?.open, false);
        assert.equal(rows[0]?.finish?.landed.length, 15);
      } finally {
        await ledger.close();
      }
    });
  });

test('an open row the repair could not close stands the pass down', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-foreign-open-'));
  try {
    const lines: JournalLine[] = [];
    const listeners = new Map<string, (payload: never, next: () => unknown) => unknown>();
    const handoffVerdicts: readonly RebuildPendingVerdict[] = [...VERDICTS];
    const plugin = createRacoonsPlugin({
      storage: { root },
      journal: line => lines.push(line as JournalLine),
      nowMs: () => 1,
      rebuildHandoffs: new Map([['s-open', {
        verdicts: handoffVerdicts, removedUnits: REMOVED_UNITS,
      }]]),
    });
    const cleanups: (() => unknown)[] = [];
    await plugin.apply({
      logger: { warn: () => undefined },
      on: (event, listener) => {
        listeners.set(event, listener as (payload: never, next: () => unknown) => unknown);
        return () => listeners.delete(event);
      },
      effect: register => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
    } as DshMountContext);
    try {
      const log: { type: string; data: unknown }[] = [
        { type: 'user/message', data: messageOf('user-1', 'user',
          [{ type: 'text', text: 'go' }], { kind: 'user' }) },
        { type: 'step/end', data: { turn: 1, step: 1 } },
      ];
      const session = {
        id: 's-open',
        header: { cwd: root },
        get seq(): number { return 3; },
        get surface(): { nodes: number[] } { return { nodes: [0] }; },
        eventAt: (seq: number) => log[seq],
        appendCount: 0,
        append(): void { session.appendCount += 1; throw new Error('nothing may append'); },
      };
      const preStep = listeners.get('agent/pre-step');
      assert.ok(preStep !== undefined, 'the plugin registered the pre-step listener');
      await (preStep as (payload: unknown, next: () => unknown) => Promise<unknown>)(
        { agent: { session }, messages: [], turn: 1, step: 1 }, () => CONFIG);
      const begin: RebuildBeginRecord = {
        sessionId: 's-open', boundarySeq: 1, lastSeq: 0, shadowedSeqs: [],
        intentId: 'i-open', removals: [], rows: [], openedAtMs: 1,
      };
      assert.equal(writeRebuildBegin(resolveSessionStorage(root, 's-open'), 's-open',
        begin, () => undefined), true);
      const request = listeners.get('agent/request');
      assert.ok(request !== undefined, 'the plugin registered the request listener');
      const returned = await (request as (payload: unknown, next: () => unknown) => Promise<unknown>)(
        { agent: { session }, turn: 2, step: 1 }, () => CONFIG);
      assert.equal(returned, CONFIG, 'the config next() gave rides out');
      assert.equal(session.appendCount, 0, 'the pass planned nothing');
      const skip = lines.find(line => line.kind === 'rebuild-skipped');
      assert.ok(skip !== undefined, 'the repair journaled its skip');
      assert.equal(skip['reason'], 'the log holds no event at seq 2');
      const off = lines.find(line => line.kind === 'prune-off');
      assert.ok(off !== undefined, 'the pass journaled its stand-down');
      assert.equal(off['reason'], 'rebuild-open');
      assert.equal(off['sessionId'], 's-open');
      assert.equal(off['turn'], 2);
      assert.equal(off['step'], 1);
      assert.ok(lines.every(line => line.kind !== 'rebuild-withheld'),
        'the hand-off was never consulted');
      const rows = readRebuildRows(resolveSessionStorage(root, 's-open'), 3);
      assert.equal(rows[0]?.open, true);
      assert.equal(rows[0]?.finish, null);
    } finally {
      for (const fn of cleanups) await fn();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an abandoned repair with the replacement landed releases the verdicts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-foreign-release-'));
  try {
    const durableRoot = resolveStorage({ root }, undefined).root ?? root;
    const target = resolveSessionStorage(durableRoot, 's');
    const host = fakeHost(2);
    const clock: Clock = { nowMs: () => 1234 };
    const ledger = await openLedger(target, clock);
    try {
      const hooks = rebuildLedgerHooks({ sessionId: 's', storage: target, ledger, clock, journal: () => undefined });
      await assert.rejects(commitRebuild(commitInput(host, hooks), () => CONFIG), /died/);
      host.disarm();
      host.resumeClosers([]);
      host.laterTurnRow();
      assert.equal(writePruneRound(target, 1, () => undefined, 's', undefined,
        ['unit-r1', 'unit-a3']), true);
    } finally {
      await ledger.close();
    }
    assert.ok(readWithheldUnitIds(target).includes('unit-r1'), 'the seed is on disk before the mount');
    const lines: JournalLine[] = [];
    const listeners = new Map<string, (payload: never, next: () => unknown) => unknown>();
    const plugin = createRacoonsPlugin({
      storage: { root }, journal: line => lines.push(line as JournalLine), nowMs: () => 1,
    });
    const cleanups: (() => unknown)[] = [];
    await plugin.apply({
      logger: { warn: () => undefined },
      on: (event, listener) => {
        listeners.set(event, listener as (payload: never, next: () => unknown) => unknown);
        return () => listeners.delete(event);
      },
      effect: register => { const fn = register(); if (typeof fn === 'function') cleanups.push(fn); },
    } as DshMountContext);
    try {
      const session = {
        id: 's',
        header: { cwd: root },
        get seq(): number { return host.repairSession.logLength; },
        get surface(): { nodes: number[] } { return { nodes: [...host.surfaceNodes] }; },
        eventAt: (seq: number) => {
          const event = host.events[seq];
          return event === undefined ? undefined : { type: event.type, seq: event.seq, data: event.data };
        },
        append(): void { throw new Error('nothing may append behind a foreign row'); },
      };
      const request = listeners.get('agent/request');
      assert.ok(request !== undefined, 'the plugin registered the request listener');
      const returned = await (request as (payload: unknown, next: () => unknown) => Promise<unknown>)(
        { agent: { session }, turn: 3, step: 1 }, () => CONFIG);
      assert.equal(returned, CONFIG, 'the config next() gave rides out');
      const abandoned = lines.find(line => line.kind === 'rebuild-abandoned');
      assert.ok(abandoned !== undefined, `the repair ended in rebuild-abandoned (lines: ${
        lines.map(line => line.kind).join(', ')})`);
      assert.equal(abandoned['landed'], 2, 'the line carries the landed count');
      const withheld = readWithheldUnitIds(target);
      assert.ok(!withheld.includes('unit-r1') && !withheld.includes('unit-a3'),
        `the verdicts left the withheld list (held: ${withheld.join(', ')})`);
      assert.equal(readRebuildRows(target, session.seq)[0]?.open, false, 'the row is closed');
      const after = await openLedger(target, { nowMs: () => 1 });
      try {
        assert.deepEqual((await eventsOf(after)).map(event => event.kind), ['prepared', 'prepared', 'applied']);
      } finally {
        await after.close();
      }
    } finally {
      for (const fn of cleanups) await fn();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

runSuite("test/rebuild-foreign.test.ts");

