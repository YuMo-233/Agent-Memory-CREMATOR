import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { Clock, Ledger, LedgerEvent } from '@cremator/core';
import { sha256Sync, toBytes } from '@cremator/core';
import { commitRebuild, journalRepairOutcome, repairRebuild } from '../src/rebuild-commit.js';
import type {
  RebuildAppendIntent, RebuildCommitInput, RebuildHostSession,
  RebuildLandedRow, RebuildRepairInput, RebuildRepairLedger, RebuildRepairOutcome,
  RebuildRepairSession,
} from '../src/rebuild-commit.js';
import { MOUNT_STATE_FILE, readRebuildRows } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import type { RebuildOrigin, RebuildRemovedUnit, RebuildRowType }
  from '../src/rebuild-events.js';
import type { RebuildNode } from '../src/rebuild-plan.js';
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

function derivedMessage(event: FakeEvent | undefined): unknown {
  if (event === undefined) return null;
  const data = event.data as Record<string, unknown> | undefined;
  if (data === undefined) return null;
  switch (event.type) {
    case 'user/message': return data;
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      const message = data['message'] as { readonly content?: readonly unknown[] } | undefined;
      return message === undefined || (message.content?.length ?? 0) === 0 ? null : message;
    }
    case 'tool/result': return data['message'] ?? null;
    default: return null;
  }
}

function hostEstimate(event: FakeEvent | undefined): number {
  const message = derivedMessage(event);
  return message === null ? 0 : JSON.stringify(message).length;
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
  let cut = cutAt;
  const append = (type: string, data: unknown, intent?: RebuildAppendIntent): { readonly seq: number } => {
    if (armed && typeof cut === 'number' && appendCount === cut) {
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
    armAt(seq: number): void { cut = seq - ENTRY_LENGTH; armed = true; },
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
      append('session/end-seed', {});
      append('turn/start', { turn: 3 });
      append('step/start', { turn: 3, step: 1 });
    },
  };
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-repair-'));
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
  ledger: RebuildRepairLedger,
  readers: HostRebuildReaders | null = ACCEPTING_READERS): RebuildRepairInput {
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
    stored: {
      eventAt: (seq: number) => host.repairSession.eventAt(seq),
      length: host.repairSession.logLength,
      sessionId: 's',
      inheritedEventCount: 0,
    },
    flush: async () => undefined,
    shadowedTokenCount: (seqs: readonly number[]): number => seqs.reduce((sum, seq) =>
      sum + hostEstimate(host.repairSession.eventAt(seq)), 0),
    ...(readers === null ? {} : { readers }),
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

function surfaceOf(host: ReturnType<typeof fakeHost>): {
  seq: number; type: string; data: unknown;
}[] {
  return host.surfaceNodes.map(seq => {
    const event = host.events[seq];
    assert.ok(event !== undefined, `the surface names seq ${String(seq)} the log does not hold`);
    return { seq, type: event.type, data: event.data };
  });
}

function assertSameSurface(repaired: ReturnType<typeof surfaceOf>,
  whole: ReturnType<typeof surfaceOf>, hostClosedId: string | null): void {
  assert.equal(repaired.length, whole.length,
    'the repaired surface holds the whole block\'s nodes');
  let differences = 0;
  for (const [index, node] of repaired.entries()) {
    const expected = whole[index];
    assert.ok(expected !== undefined);
    if (JSON.stringify(comparableData(node.data)) === JSON.stringify(comparableData(expected.data))) {
      continue;
    }
    differences += 1;
    const data = node.data as { message?: { content?: unknown; id?: unknown }; error?: unknown };
    const expectedData = expected.data as { message?: { content?: unknown } };
    assert.ok(hostClosedId !== null, `surface node ${String(index)} differs with no cut inside a call`);
    assert.equal(data.message?.id, hostClosedId, 'only the host-closed node differs');
    assert.deepEqual(data.message?.content, expectedData.message?.content,
      'the host-closed node holds the real content');
    assert.ok(data.error !== undefined, 'the error flag the host wrote stays');
  }
  assert.equal(differences, hostClosedId === null ? 0 : 1,
    'exactly the call the host closed differs');
}

function comparableData(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  const copy = { ...(data as Record<string, unknown>) };
  delete copy['turn'];
  delete copy['step'];
  delete copy['id'];
  const message = copy['message'];
  if (typeof message === 'object' && message !== null) {
    const messageCopy = { ...(message as Record<string, unknown>) };
    delete messageCopy['id'];
    copy['message'] = messageCopy;
  }
  return copy;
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

async function wholeBlockSurface(): Promise<ReturnType<typeof surfaceOf>> {
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-repair-whole-'));
  try {
    const mount = await mountOf(root, false);
    try {
      const host = fakeHost(Number.MAX_SAFE_INTEGER);
      const result = await commitRebuild(commitInput(host, mount.hooks), () => CONFIG);
      assert.ok(result.outcome.kind === 'applied');
      return surfaceOf(host);
    } finally {
      await mount.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runCut(root: string, cutAt: CutAt,
  closedCallIds: readonly string[],
  readers: HostRebuildReaders | null = ACCEPTING_READERS,
  omitPriceMeter = false): Promise<{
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
    const openRow = readRebuildRows(mount.storage, ENTRY_LENGTH)[0];
    assert.ok(openRow !== undefined, 'the cut left no begin row');
    assert.equal(openRow.open, true, 'the begin row stands open after the cut');
    assert.equal(openRow.finish, null);
    const repair = await repairLedgerOf(root, openRow.begin);
    try {
      const input = repairInput(host, openRow.begin, repair.ledger, readers);
      const { shadowedTokenCount: _meter, ...withoutMeter } = input;
      const result = await repairRebuild(omitPriceMeter ? withoutMeter : input,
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

const BLOCK_ROWS = 15;

test('the cut before the price row is abandoned: landed 0, the ledger writes abandoned',
  async () => {
    await withRoot(async root => {
      const cut = await runCut(root, 0, []);
      assert.ok(cut.outcome.kind === 'abandoned');
      assert.deepEqual(cut.host.surfaceNodes, SURFACE);
      const line = cut.journal[0];
      assert.ok(line !== undefined);
      assert.equal(line.kind, 'rebuild-repaired');
      assert.equal(line['landed'], 0);
      assert.equal(line['boundarySeq'], 4);
      assert.equal(line['lastSeqBeforeBlock'], ENTRY_LENGTH - 1);
      assert.equal(line['lastSeq'], ENTRY_LENGTH - 1);
      assert.ok(Array.isArray(line['recallIds']), 'the line names the removed units\' recall ids');
      assert.equal(line['removed'], (line['recallIds'] as unknown[]).length);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'abandoned']);
        assert.ok(events[2]?.kind === 'abandoned');
        assert.equal(events[2].reason, 'nothing landed');
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows.length, 1);
        assert.ok(rows[0]?.finish !== null, 'the row is closed');
        assert.equal(rows[0]?.finish?.landed.length, 0);
      } finally {
        await ledger.close();
      }
    });
  });

test('ISSUE-1065: a repair the readers cannot pre-check closes a row with no landed replacement',
  async () => {
    await withRoot(async root => {
      const cut = await runCut(root, 1, [], null);
      assert.ok(cut.outcome.kind === 'skipped', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.reason, 'precheck-unavailable');
      assert.deepEqual(cut.journal, [{ kind: 'rebuild-skipped', sessionId: 's', turn: 2,
        step: 2, reason: 'precheck-unavailable' }], 'the refusal is named once');
      assert.deepEqual(cut.host.surfaceNodes, SURFACE);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'abandoned']);
        assert.ok(events[2]?.kind === 'abandoned');
        assert.equal(events[2].reason, 'precheck-unavailable');
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows.length, 1);
        assert.ok(rows[0]?.finish !== null, 'the row is closed');
        assert.equal(rows[0]?.finish?.landed.length, 0);
        assert.equal(rows.find(row => row.open && row.finish === null), undefined,
          'the next request finds no open row and plans a new block');
      } finally {
        await ledger.close();
      }
    });
  });

test('ISSUE-1065: a repair the readers cannot pre-check keeps a landed replacement open',
  async () => {
    await withRoot(async root => {
      const cut = await runCut(root, 2, [], null);
      assert.ok(cut.outcome.kind === 'skipped', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.reason, 'precheck-unavailable');
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared'],
          'the close wrote no abandoned row');
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.finish, null, 'the half-written block stays open for a human');
      } finally {
        await ledger.close();
      }
    });
  });

test('the cut after the price row is repaired: the replacement and the copies are appended',
  async () => {
    await withRoot(async root => {
      const whole = await wholeBlockSurface();
      const cut = await runCut(root, 1, []);
      assert.ok(cut.outcome.kind === 'repaired', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.landed.length, BLOCK_ROWS);
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      assertSameSurface(surfaceOf(cut.host), whole, null);
      const landed: readonly RebuildLandedRow[] = cut.outcome.landed;
      assert.deepEqual(landed.map(row => row.index),
        Array.from({ length: BLOCK_ROWS }, (_, index) => index));
    });
  });

test('the cut inside a call is repaired: the host\'s false result holds the real content',
  async () => {
    await withRoot(async root => {
      const whole = await wholeBlockSurface();
      const cut = await runCut(root, 4, ['call_1']);
      assert.ok(cut.outcome.kind === 'repaired', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.landed.length, BLOCK_ROWS - 1,
        'the result copy the host closed does not land twice');
      assert.equal(cut.outcome.contentFixedSeqs.length, 1);
      assertSameSurface(surfaceOf(cut.host), whole, 'host-resume-call_1');
      const fixedSeq = cut.outcome.contentFixedSeqs[0];
      assert.ok(fixedSeq !== undefined);
      const fixed = cut.host.events[fixedSeq];
      assert.ok(fixed !== undefined);
      assert.equal(fixed.type, 'tool/result');
      const data = fixed.data as { message: { id: string; content: unknown }; error: unknown };
      assert.equal(data.message.id, 'host-resume-call_1');
      assert.deepEqual(data.message.content, [{ type: 'text', text: '10 hits' }]);
      assert.deepEqual(data.error, { name: 'Error', code: 'interrupted' });
      const falseSeq = cut.host.events.findIndex(event => event.type === 'tool/result'
        && (event.data as { message?: { id?: string } }).message?.id === 'host-resume-call_1'
        && (event.data as { error?: unknown }).error !== undefined);
      assert.ok(falseSeq >= 0, 'the host\'s false result is on the log');
      const priceEvent = cut.host.events[fixedSeq - 1];
      assert.equal(priceEvent?.type, 'compaction/prune',
        'the price row is the fix\'s immediate neighbour');
      assert.equal(priceEvent?.surfaceOp, undefined, 'a price row is not a surface event');
      assert.equal(priceEvent?.sourceEventSeqs, undefined, 'a price row names no sources');
      const price = priceEvent?.data as { shadowedRange: { start: number; end: number };
        shadowedSeqs: readonly number[]; shadowedTokenCount: number };
      assert.deepEqual(price.shadowedRange, { start: falseSeq, end: falseSeq },
        'the price range is the false result the fix replaces');
      assert.deepEqual(price.shadowedSeqs, [falseSeq],
        'the price names exactly the false result');
      assert.equal(price.shadowedTokenCount, hostEstimate(cut.host.events[falseSeq]),
        'the price is the host meter over the false result');
      assert.ok(price.shadowedTokenCount > 0, 'a real content price, never a zero');
      assert.ok(hostEstimate(fixed) < price.shadowedTokenCount,
        'the metered fold drops the bar when the real content lands');
    });
  });

test('a repair with no host meter skips the content fix by name and appends nothing',
  async () => {
    await withRoot(async root => {
      const cut = await runCut(root, 4, ['call_1'], ACCEPTING_READERS, true);
      assert.ok(cut.outcome.kind === 'skipped', JSON.stringify(cut.outcome));
      assert.match(cut.outcome.reason, /^price-unavailable/);
      const last = cut.host.events.at(-1);
      assert.equal(last?.type, 'step/start', 'the repair appended nothing');
      assert.deepEqual(last?.data, { turn: 3, step: 1 });
      const falseSeq = cut.host.events.findIndex(event => event.type === 'tool/result'
        && (event.data as { message?: { id?: string } }).message?.id === 'host-resume-call_1'
        && (event.data as { error?: unknown }).error !== undefined);
      assert.ok(falseSeq >= 0);
      assert.equal(cut.host.events[falseSeq + 1]?.type, 'step/end',
        'no price row was inserted after the false result');
      const falseData = cut.host.events[falseSeq]?.data as
        { message: { content: unknown[] } };
      assert.deepEqual(falseData.message.content,
        [{ type: 'text', text: 'The tool call was interrupted after it was requested.' }],
        'the false result is still the host\'s own content');
      const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
      assert.equal(rows[0]?.open, true, 'the begin row stays open for the next request');
    });
  });

test('the cut after the last copy, with no finish row, is repaired with no append',
  async () => {
    await withRoot(async root => {
      const whole = await wholeBlockSurface();
      const cut = await runCut(root, 'finish', []);
      assert.ok(cut.outcome.kind === 'repaired', JSON.stringify(cut.outcome));
      assert.equal(cut.outcome.landed.length, BLOCK_ROWS);
      assert.deepEqual(cut.outcome.contentFixedSeqs, []);
      assertSameSurface(surfaceOf(cut.host), whole, null);
      const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
      try {
        const events = await eventsOf(ledger);
        assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
        assert.ok(events[2]?.kind === 'applied');
        assert.equal(events[2].receipt.intentId, cut.begin.intentId);
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), cut.logLength);
        assert.equal(rows[0]?.open, false);
        assert.equal(rows[0]?.finish?.landed.length, BLOCK_ROWS);
        assert.equal(rows[0]?.finish?.finishedAtMs, 4321);
      } finally {
        await ledger.close();
      }
    });
  });

test('the repair journals rebuild-repaired, and the ledger holds applied', async () => {
  await withRoot(async root => {
    const cut = await runCut(root, 2, []);
    assert.ok(cut.outcome.kind === 'repaired', JSON.stringify(cut.outcome));
    assert.equal(cut.journal.length, 1);
    const line = cut.journal[0];
    assert.ok(line !== undefined);
    assert.equal(line.kind, 'rebuild-repaired');
    assert.equal(line['landed'], BLOCK_ROWS);
    assert.equal(line['boundarySeq'], 4);
    const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
    try {
      const events = await eventsOf(ledger);
      assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'applied']);
    } finally {
      await ledger.close();
    }
  });
});

test('a repeat crash leaves a seed between the block rows: the next repair passes it',
  async () => {
    await withRoot(async root => {
      const whole = await wholeBlockSurface();
      const mount = await mountOf(root, false);
      try {
        const host = fakeHost(1);
        await assert.rejects(commitRebuild(commitInput(host, mount.hooks), () => CONFIG), /died/);
        host.disarm();
        host.resumeClosers([]);
        const openRow = readRebuildRows(mount.storage, ENTRY_LENGTH)[0];
        assert.ok(openRow !== undefined);
        assert.equal(openRow.open, true, 'the begin row stands open after the cut');
        host.armAt(host.repairSession.logLength + 1);
        let firstOutcome: RebuildRepairOutcome | undefined;
        const first = await repairLedgerOf(root, openRow.begin);
        try {
          firstOutcome = (await repairRebuild(
            repairInput(host, openRow.begin, first.ledger), () => CONFIG)).outcome;
        } finally {
          await first.close();
        }
        assert.ok(firstOutcome !== undefined);
        assert.deepEqual(journalOf(firstOutcome, openRow.begin).map(line => line.kind),
          ['rebuild-skipped'], JSON.stringify(firstOutcome));
        assert.ok(firstOutcome.kind === 'skipped');
        assert.match(firstOutcome.reason, /died/);
        host.resumeClosers([]);
        const second = await repairLedgerOf(root, openRow.begin);
        try {
          const result = await repairRebuild(
            repairInput(host, openRow.begin, second.ledger), () => CONFIG);
          assert.ok(result.outcome.kind === 'repaired', JSON.stringify(result.outcome));
          assert.equal(result.outcome.landed.length, BLOCK_ROWS);
          assert.deepEqual(result.outcome.contentFixedSeqs, []);
        } finally {
          await second.close();
        }
        assertSameSurface(surfaceOf(host), whole, null);
        const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
        try {
          assert.deepEqual((await eventsOf(ledger)).map(event => event.kind),
            ['prepared', 'prepared', 'applied']);
        } finally {
          await ledger.close();
        }
        const rows = readRebuildRows(resolveSessionStorage(root, 's'), host.repairSession.logLength);
        assert.equal(rows[0]?.open, false, 'the row is closed');
        assert.equal(rows[0]?.finish?.landed.length, BLOCK_ROWS);
      } finally {
        await mount.close();
      }
    });
  });

test('ISSUE-1064: a repair cut after its content fix still completes on the next request',
  async () => {
    await withRoot(async root => {
      const whole = await wholeBlockSurface();
      const mount = await mountOf(root, false);
      try {
        const host = fakeHost(4);
        await assert.rejects(commitRebuild(commitInput(host, mount.hooks), () => CONFIG), /died/);
        host.disarm();
        host.resumeClosers(['call_1']);
        const openRow = readRebuildRows(mount.storage, ENTRY_LENGTH)[0];
        assert.ok(openRow !== undefined);
        assert.equal(openRow.open, true, 'the begin row stands open after the cut');
        host.armAt(host.repairSession.logLength + 3);
        const first = await repairLedgerOf(root, openRow.begin);
        let firstOutcome: RebuildRepairOutcome | undefined;
        try {
          firstOutcome = (await repairRebuild(
            repairInput(host, openRow.begin, first.ledger), () => CONFIG)).outcome;
        } finally {
          await first.close();
        }
        assert.ok(firstOutcome?.kind === 'skipped', JSON.stringify(firstOutcome));
        const fixedRows = host.events.filter(event => event.type === 'tool/result'
          && (event.data as { message?: { id?: string } } | undefined)?.message?.id
            === 'host-resume-call_1');
        assert.equal(fixedRows.length, 2, 'the first repair landed its content fix');
        host.disarm();
        const second = await repairLedgerOf(root, openRow.begin);
        try {
          const result = await repairRebuild(
            repairInput(host, openRow.begin, second.ledger), () => CONFIG);
          assert.ok(result.outcome.kind === 'repaired', JSON.stringify(result.outcome));
          assert.equal(result.outcome.contentFixedSeqs.length, 0,
            'the fix already landed is not appended again');
          assertSameSurface(surfaceOf(host), whole, 'host-resume-call_1');
        } finally {
          await second.close();
        }
      } finally {
        await mount.close();
      }
    });
  });

test('a row in the seed slot that is not bookkeeping is foreign: the repair is abandoned by name',
  async () => {
    const slots: readonly { readonly type: string; readonly data: Record<string, unknown>;
      readonly surfaceOp?: RebuildAppendIntent }[] = [
      { type: 'compaction/start', data: { turn: 3 } },
      { type: 'user/message', surfaceOp: { surfaceOp: 'append' },
        data: { turn: 3, message: messageOf('late-user', 'user',
          [{ type: 'text', text: 'one more' }], { kind: 'user' }) } },
    ];
    for (const slot of slots) {
      await withRoot(async root => {
        const mount = await mountOf(root, false);
        try {
          const host = fakeHost(1);
          await assert.rejects(commitRebuild(commitInput(host, mount.hooks), () => CONFIG), /died/);
          host.disarm();
          host.resumeClosers([]);
          const openRow = readRebuildRows(mount.storage, ENTRY_LENGTH)[0];
          assert.ok(openRow !== undefined);
          assert.equal(openRow.open, true, 'the begin row stands open after the cut');
          const appended = host.repairSession.append(
            slot.type as RebuildRowType, slot.data, slot.surfaceOp);
          const repair = await repairLedgerOf(root, openRow.begin);
          try {
            const result = await repairRebuild(
              repairInput(host, openRow.begin, repair.ledger), () => CONFIG);
            assert.ok(result.outcome.kind === 'abandoned', JSON.stringify(result.outcome));
            const reason = `foreign ${slot.type} at seq ${String(appended.seq)}`;
            assert.equal(result.outcome.reason, reason);
            assert.match(result.outcome.reason,
              /foreign (compaction\/start|user\/message) at seq \d+/);
            assert.equal(host.repairSession.logLength, appended.seq + 1,
              'the repair appended nothing');
            assert.deepEqual(host.surfaceNodes,
              slot.surfaceOp === undefined ? SURFACE : [...SURFACE, appended.seq]);
            assert.deepEqual(journalOf(result.outcome, openRow.begin),
              [{ kind: 'rebuild-abandoned', sessionId: 's', turn: 2, step: 2, reason,
                boundarySeq: 4, lastSeq: ENTRY_LENGTH - 1, landed: 1,
                offSurfaceSeqs: [], contentFixedSeqs: [] }]);
            const ledger = await openLedger(resolveSessionStorage(root, 's'), { nowMs: () => 1 });
            try {
              const events = await eventsOf(ledger);
              assert.deepEqual(events.map(event => event.kind), ['prepared', 'prepared', 'abandoned']);
              assert.ok(events[2]?.kind === 'abandoned');
              assert.equal(events[2].reason, reason);
            } finally {
              await ledger.close();
            }
            const rows = readRebuildRows(resolveSessionStorage(root, 's'),
              host.repairSession.logLength);
            assert.equal(rows[0]?.open, false, 'the row is closed');
          } finally {
            await repair.close();
          }
        } finally {
          await mount.close();
        }
      });
    }
  });

test('a ledger throw at finish leaves the row open over a ledger at prepared: the repair closes it',
  async () => {
    await withRoot(async root => {
      const mount = await mountOf(root, false);
      const host = fakeHost(Number.MAX_SAFE_INTEGER);
      const clock: Clock = { nowMs: () => 1234 };
      try {
        let dying = true;
        const ledger: Ledger = {
          prepare: application => mount.ledger.prepare(application),
          append: async event => {
            if (dying && event.kind === 'applied') {
              dying = false;
              throw new Error('the ledger died');
            }
            return mount.ledger.append(event);
          },
          events: sessionId => mount.ledger.events(sessionId),
          recall: (id, options) => mount.ledger.recall(id, options),
          close: () => mount.ledger.close(),
        };
        const hooks = rebuildLedgerHooks({
          sessionId: 's', storage: mount.storage, ledger, clock, journal: () => undefined,
        });
        const result = await commitRebuild(commitInput(host, hooks), () => CONFIG);
        assert.ok(result.outcome.kind === 'refused');
        assert.equal(result.outcome.stage, 'finish');
        assert.equal(result.outcome.reason, 'the ledger died');
        assert.deepEqual((await eventsOf(mount.ledger)).map(event => event.kind),
          ['prepared', 'prepared'], 'the ledger holds no applied row');
        const openRow = readRebuildRows(mount.storage, host.repairSession.logLength)[0];
        assert.ok(openRow !== undefined);
        assert.equal(openRow.open, true, 'the begin row stays open');
        assert.equal(openRow.finish, null);
        host.resumeClosers([]);
        const repair = await repairLedgerOf(root, openRow.begin);
        try {
          const repaired = await repairRebuild(
            repairInput(host, openRow.begin, repair.ledger), () => CONFIG);
          assert.ok(repaired.outcome.kind === 'repaired', JSON.stringify(repaired.outcome));
          assert.equal(repaired.outcome.landed.length, BLOCK_ROWS);
        } finally {
          await repair.close();
        }
        assert.deepEqual((await eventsOf(mount.ledger)).map(event => event.kind),
          ['prepared', 'prepared', 'applied']);
        const rows = readRebuildRows(mount.storage, host.repairSession.logLength);
        assert.equal(rows[0]?.open, false, 'the row is closed');
        assert.equal(rows[0]?.finish?.landed.length, BLOCK_ROWS);
      } finally {
        await mount.close();
      }
    });
  });

test('a repair that finds the ledger row already held skips it and closes the row', async () => {
  await withRoot(async root => {
    const host = fakeHost(Number.MAX_SAFE_INTEGER);
    const mount = await mountOf(root, false);
    try {
      const result = await commitRebuild(commitInput(host, mount.hooks), () => CONFIG);
      assert.ok(result.outcome.kind === 'applied');
    } finally {
      await mount.close();
    }
    const storage = resolveSessionStorage(root, 's');
    const file = join(dirname(storage.databasePath), MOUNT_STATE_FILE);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      rebuilds: { finish?: unknown }[];
    };
    delete doc.rebuilds[0]?.finish;
    writeFileSync(file, JSON.stringify(doc));
    const ledger = await openLedger(storage, { nowMs: () => 1 });
    try {
      assert.deepEqual((await eventsOf(ledger)).map(event => event.kind), ['prepared', 'prepared', 'applied']);
    } finally {
      await ledger.close();
    }
    host.resumeClosers([]);
    const openRow = readRebuildRows(storage, host.repairSession.logLength)[0];
    assert.ok(openRow !== undefined);
    assert.equal(openRow.open, true);
    assert.equal(openRow.finish, null);
    const repair = await repairLedgerOf(root, openRow.begin);
    try {
      const repaired = await repairRebuild(
        repairInput(host, openRow.begin, repair.ledger), () => CONFIG);
      assert.ok(repaired.outcome.kind === 'repaired', JSON.stringify(repaired.outcome));
    } finally {
      await repair.close();
    }
    const after = await openLedger(storage, { nowMs: () => 1 });
    try {
      assert.deepEqual((await eventsOf(after)).map(event => event.kind),
        ['prepared', 'prepared', 'applied'], 'no second applied row');
    } finally {
      await after.close();
    }
    const rows = readRebuildRows(storage, host.repairSession.logLength);
    assert.equal(rows[0]?.open, false, 'the row is closed');
    assert.equal(rows[0]?.finish?.landed.length, BLOCK_ROWS);
  });
});

test('an aborted signal skips the repair by name and appends nothing', async () => {
  await withRoot(async root => {
    const mount = await mountOf(root, false);
    try {
      const host = fakeHost(Number.MAX_SAFE_INTEGER);
      const committed = await commitRebuild(commitInput(host, mount.hooks), () => CONFIG);
      assert.ok(committed.outcome.kind === 'applied');
      const begin = readRebuildRows(mount.storage, ENTRY_LENGTH)[0]?.begin;
      assert.ok(begin !== undefined);
      const before = host.repairSession.logLength;
      const beforeSurface = [...host.surfaceNodes];
      const controller = new AbortController();
      controller.abort();
      const repair = await repairLedgerOf(root, begin);
      try {
        const result = await repairRebuild(
          { ...repairInput(host, begin, repair.ledger), signal: controller.signal },
          () => CONFIG);
        assert.equal(result.config, CONFIG);
        assert.ok(result.outcome.kind === 'skipped', JSON.stringify(result.outcome));
        assert.equal(result.outcome.reason, 'aborted');
        assert.equal(host.repairSession.logLength, before, 'the repair appended nothing');
        assert.deepEqual(host.surfaceNodes, beforeSurface, 'the surface is untouched');
      } finally {
        await repair.close();
      }
    } finally {
      await mount.close();
    }
  });
});

runSuite("test/rebuild-repair.test.ts");

