
import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import { createMainWireCapture } from '../src/main-wire.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) {
          throw new Error(`surface replace: seq out of surface (${String(op.startSeq)}..${String(op.endSeq)})`);
        }
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const sourceEventSeqs = options['sourceEventSeqs'];
      const event: DshMountEvent = Object.freeze({
        type, seq, data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
        ...sourceEventSeqs === undefined ? {}
          : { sourceEventSeqs: Object.freeze([...(sourceEventSeqs as number[])]) },
      });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener: (session: FakeSession, event: DshMountEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

interface Gate {
  readonly promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: release };
}

function gatedLlm(): {
  readonly started: Promise<void>;
  open(): void;
  readonly llm: { stream(): AsyncIterable<DshLlmChunk> };
} {
  const entered = gate();
  const waiting = gate();
  return {
    started: entered.promise,
    open: () => waiting.open(),
    llm: {
      stream(): AsyncIterable<DshLlmChunk> {
        return (async function* emit() {
          entered.open();
          await waiting.promise;
          yield { type: 'text-delta', index: 0,
            text: '{"1":{"keeplines":[[1,1]],"summary":"kept the first line"}}' };
          yield { type: 'finish', reason: 'stop' };
        })();
      },
    },
  };
}

type Line = { kind: string; [field: string]: unknown };

function synthetic(type: string, seq: number, data: unknown): DshMountEvent {
  return { type, seq, surfaceOp: 'append', data };
}

test('ISSUE-433: a session that never opened an entry is evicted too', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-433-entryless');
    mount.observe(session, synthetic('user/message', 100,
      { content: [{ type: 'text', text: '/cremate' }], source: { kind: 'user' } }));
    const item = mount.observe(session, synthetic('tool/result', 101, { turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
        content: [{ type: 'text', text: 'stale result' }], isError: false, id: 'result-c1' } }));
    assert.ok(item !== null, 'the result was captured before any entry existed');
    assert.equal(mount.sessions.has(session.id), false, 'no entry was opened');

    await mount.endSession(session);
    assert.equal(mount.sessions.size, 0, 'the ended id holds no entry');

    await mount.sessionFor(session.id, session);
    const before = lines.length;
    const stepResult = await mount.runStep(session, { turn: 1, step: 1 });
    assert.equal(lines.filter((line) => line.kind === 'prune-requested').length, 1,
      'the request was recorded in the first life');
    const after = lines.slice(before);
    assert.equal(after.some((line) => line.kind.startsWith('prune-')), false,
      'no prune lane ran on the reopened entry');
  } finally {
    await mount.close();
  }
});

test('ISSUE-433: an opened session is evicted on session/end as before', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-433-opened');
    await mount.sessionFor(session.id, session);
    mount.observe(session, synthetic('user/message', 200,
      { content: [{ type: 'text', text: '/cremate' }], source: { kind: 'user' } }));
    assert.ok(mount.observe(session, synthetic('tool/result', 201, { turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId: 'c2' }, toolCallId: 'c2',
        content: [{ type: 'text', text: 'stale result' }], isError: false, id: 'result-c2' } }))
      !== null);

    await mount.endSession(session);
    assert.equal(mount.sessions.has(session.id), false, 'the opened entry was released');

    await mount.sessionFor(session.id, session);
    const before = lines.length;
    const stepResult = await mount.runStep(session, { turn: 1, step: 1 });
    const after = lines.slice(before);
    assert.equal(after.some((line) => line.kind.startsWith('prune-')), false,
      'no unrequested paid pass runs on the reopened entry');
  } finally {
    await mount.close();
  }
});

test('ISSUE-402: a pending /cremate request is cleared by eviction, not replayed on reopen', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const prunes = (): number => lines.filter((line) => line.kind === 'prune-recorded').length;
  try {
    const session = fakeSession('session-402-evicted');
    session.on((sess, event) => { mount.observe(sess, event); });
    await mount.sessionFor(session.id, session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1' });
    assert.equal(lines.filter((line) => line.kind === 'prune-requested').length, 1,
      'the request is recorded');
    session.append('session/end', {});
    await mount.endSession(session);

    await mount.sessionFor(session.id, session);
    await mount.runStep(session, { turn: 1, step: 1 });
    assert.equal(prunes(), 0, 'no unrequested pass runs on the reopened entry');

    const consumed = fakeSession('session-402-consumed');
    consumed.on((sess, event) => { mount.observe(sess, event); });
    await mount.sessionFor(consumed.id, consumed);
    consumed.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-2' });
    await mount.runStep(consumed, { turn: 1, step: 1 });
    assert.equal(prunes(), 1, 'a request in an open session fires exactly once');
    await mount.runStep(consumed, { turn: 1, step: 2 });
    assert.equal(prunes(), 1, 'a consumed request never fires a second time');

    consumed.append('session/end', {});
    await mount.endSession(consumed);
    await mount.sessionFor(consumed.id, consumed);
    await mount.runStep(consumed, { turn: 1, step: 3 });
    assert.equal(prunes(), 1, 'the consumed-then-evicted request leaves nothing to replay');
  } finally {
    await mount.close();
  }
});

test('ISSUE-452: a session/end after a reopen releases the reopened life', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const firstClose = gate();
  try {
    const session = fakeSession('session-452-second-life');
    const first = await mount.sessionFor(session.id, session);
    const firstEntered = gate();
    const closeFirst = first.ledger.close.bind(first.ledger);
    let firstCloses = 0;
    first.ledger.close = async () => {
      firstCloses += 1;
      firstEntered.open();
      await firstClose.promise;
      await closeFirst();
    };

    const endingA = mount.endSession(session);
    await firstEntered.promise;

    const second = await mount.sessionFor(session.id, session);
    assert.notEqual(second, first, 'the reopen built a fresh entry');
    const closeSecond = second.ledger.close.bind(second.ledger);
    let secondCloses = 0;
    second.ledger.close = async () => { secondCloses += 1; await closeSecond(); };
    const endingB = mount.endSession(session);
    const settledBeforeGate = await Promise.race([
      endingB.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 50); }),
    ]);
    assert.equal(settledBeforeGate, true,
      'the reopened life releases without waiting on the old gated close');
    assert.equal(secondCloses, 1, 'the reopened ledger closed once');
    assert.equal(mount.sessions.has(session.id), false, 'the reopened life left the map');
    assert.ok(lines.some((line) => line.kind === 'session-evicted'
      && line['sessionId'] === session.id),
    'the second life named its eviction before the old close finished');

    firstClose.open();
    await Promise.all([endingA, endingB]);
    assert.equal(firstCloses, 1, 'the old ledger closed once');
    assert.equal(lines.filter((line) => line.kind === 'session-evicted').length, 2,
      'each life named its own eviction');
  } finally {
    firstClose.open();
    await mount.close();
  }
});

test('ISSUE-455: close() evicts a main-wire-only session id', async () => {
  const lines: Line[] = [];
  const mainWire = createMainWireCapture();
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), mainWire, journal: (record) => lines.push(record) });
  mount.observeWire({ sessionId: 'session-455-wire-only', messages: [
    { role: 'user', content: [{ type: 'text', text: 'main request' }] }] });
  assert.notEqual(mainWire.last('session-455-wire-only'), null,
    'the request was captured before any session event');
  assert.deepEqual(mainWire.sessionIds(), ['session-455-wire-only']);

  await mount.close();

  assert.equal(mainWire.last('session-455-wire-only'), null,
    'close() evicted the wire-only id');
  assert.deepEqual(mainWire.sessionIds(), [],
    'the store holds no id after the shutdown');
});

test('ISSUE-474: observation during close cannot repopulate an evicted session', async () => {
  const lines: Line[] = [];
  const mainWire = createMainWireCapture();
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), mainWire, journal: (record) => lines.push(record) });
  const releaseGate = gate();
  try {
    const session = fakeSession('session-474-late-observe');
    const entry = await mount.sessionFor(session.id, session);
    const entered = gate();
    entry.ledger.close = async () => {
      entered.open();
      await releaseGate.promise;
    };

    const closing = mount.close();
    await entered.promise;

    mount.observe(session, synthetic('tool/call', 401, { turn: 1, step: 1,
      callId: 'c1', name: 'read', arguments: '{"file_path":"c1.txt"}' }));
    mount.observe(session, synthetic('tool/result', 402, { turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
        content: [{ type: 'text', text: 'late result' }], isError: false, id: 'result-c1' } }));
    mount.observe(session, synthetic('user/message', 403,
      { content: [{ type: 'text', text: '/cremate' }], source: { kind: 'user' } }));
    mount.observeWire({ sessionId: session.id, messages: [
      { role: 'user', content: [{ type: 'text', text: 'late main request' }] }] });

    releaseGate.open();
    await closing;

    assert.equal(mainWire.last(session.id), null,
      'mainWire holds no id after close resolved');
    assert.deepEqual(mainWire.sessionIds(), [],
      'no observed id survives the shutdown');
    assert.equal(lines.filter((line) => line.kind === 'prune-requested').length, 0,
      'the late /cremate request was never recorded, so pruneRequests holds no id');
    assert.deepEqual(mount.observedSessionIds(), [],
      'no per-session map (calls, buffers, pruneRequests, …) holds the id after close');
    assert.equal(mount.sessions.size, 0, 'close released the entry');
  } finally {
    releaseGate.open();
    await mount.close();
  }
});

test('ISSUE-451: a gated release does not evict a reopen that lands during the await', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-451-reopen');
    const entry = await mount.sessionFor(session.id, session);
    const entered = gate();
    const release = gate();
    const closeLedger = entry.ledger.close.bind(entry.ledger);
    let closes = 0;
    entry.ledger.close = async () => {
      closes += 1;
      entered.open();
      await release.promise;
      await closeLedger();
    };

    const ending = mount.endSession(session);
    await entered.promise;

    const reopened = await mount.sessionFor(session.id, session);
    assert.notEqual(reopened, entry, 'the reopen built a fresh entry');
    const captured = mount.observe(session, synthetic('tool/result', 301, { turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId: 'c9' }, toolCallId: 'c9',
        content: [{ type: 'text', text: 'new life capture' }], isError: false,
        id: 'result-c9' } }));
    void captured;

    release.open();
    await ending;

    assert.equal(mount.sessions.get(session.id), reopened,
      'the old release did not evict the reopened entry');
    assert.equal(closes, 1, 'the old ledger closed once');
    await mount.runStep(session, { turn: 1, step: 1 });
    assert.equal(mount.sessions.get(session.id), reopened,
      'the reopened life still serves the boundary after the old ledger closed');
  } finally {
    await mount.close();
  }
});

runSuite("test/session-eviction.test.ts");

