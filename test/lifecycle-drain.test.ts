
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteLedger } from '@cremator/core';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshMountEvent, DshMountSession, RacoonsApplicationRequest,
} from '../src/plugin.js';
import {
  RacoonsClosingError, createRacoonsMount, resolvePluginConfig, resolveStorage,
} from '../src/plugin.js';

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

function owedAppend(recordId: string, text: string): RacoonsApplicationRequest {
  return { application: { mode: 'append', appendRecords: [
    { recordId, bytes: new TextEncoder().encode(text) }] } } as unknown as RacoonsApplicationRequest;
}

function recordCount(session: FakeSession, recordId: string): number {
  let count = 0;
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'user/message') continue;
    const source = (event.data as { source?: { kind?: string; recordId?: string } }).source;
    if (source?.kind === 'racoons/negation' && source.recordId === recordId) count += 1;
  }
  return count;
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

function gatedLlm(gates: readonly Gate[], answers: readonly string[] = []): {
  readonly started: (index: number) => Promise<void>;
  readonly llm: { stream(): AsyncIterable<DshLlmChunk> };
} {
  const entered = gates.map(() => gate());
  let position = 0;
  return {
    started: (index: number) => entered[index]?.promise ?? Promise.resolve(),
    llm: {
      stream(): AsyncIterable<DshLlmChunk> {
        const index = position;
        position += 1;
        const waiting = gates[index];
        const wake = entered[index];
        const text = answers[index] ?? '{"keepall":true}';
        return (async function* emit() {
          wake?.open();
          if (waiting !== undefined) await waiting.promise;
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'finish', reason: 'stop' };
        })();
      },
    },
  };
}

function stepSurface(session: FakeSession): void {
  const body = `${Array.from({ length: 40 }, (_, index) =>
    `BODY-${String(index + 1)} ${'x'.repeat(24)}`).join('\n')}\n`;
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 2 });
  session.append('user/message', { content: [{ type: 'text', text: 'read big.txt' }],
    source: { kind: 'user' }, role: 'user', id: 'user-1' }, { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn: 1, step: 2, callId: 'c1',
    name: 'read', arguments: '{"file_path":"c1.txt"}' }).seq;
  session.append('assistant/message', { turn: 1, step: 2,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'read',
        arguments: '{"file_path":"c1.txt"}' }], id: 'asst-c1' } },
  { surfaceOp: 'append' });
  session.append('tool/result', { turn: 1, step: 2,
    message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
      content: [{ type: 'text', text: body }], isError: false, id: 'result-c1' } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn: 1, step: 2 });
}

function seedWire(mount: { observeWire(options: unknown): void }, sessionId: string): void {
  mount.observeWire({ sessionId, provider: 'p', model: 'm',
    system: 'MAIN SYSTEM PROMPT',
    tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }] });
}

function tick(ms = 25): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

type Line = { kind: string; [field: string]: unknown };

test('ISSUE-401: endSession drains a direct runPrune that is still inside its ask', async () => {
  const lines: Line[] = [];
  const pruneGate = gate();
  const model = gatedLlm([pruneGate], ['{"keeplines":[[1,40],"None"]}']);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ floorBytes: 512, barBytes: 128,
      contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined),
    journal: (record) => lines.push(record),
    llm: model.llm as never,
    judgeRoute: { provider: 'p', model: 'm' },
  });
  try {
    const session = fakeSession('session-401-order');
    session.on((sess, event) => { mount.observe(sess, event); });
    const entry = await mount.sessionFor(session.id, session);
    let closes = 0;
    const originalClose = entry.ledger.close.bind(entry.ledger);
    entry.ledger.close = async () => { closes += 1; await originalClose(); };
    seedWire(mount, session.id);
    stepSurface(session);

    const prunePromise = mount.runPrune(session);
    await model.started(0);
    const stepResult = await mount.runStep(session, { turn: 1, step: 2 });

    session.append('session/end', {});
    const endPromise = mount.endSession(session);

    assert.equal(mount.sessions.has(session.id), true,
      'the still-running prune keeps the session open (ISSUE-401)');
    assert.equal(closes, 0, 'no ledger was closed under a live boundary');

    pruneGate.open();
    const pruneOutcome = await prunePromise;
    await endPromise;

    assert.equal(pruneOutcome !== null, true, 'the prune boundary ran to its own end');
    assert.equal(stepResult.entry.sessionId, session.id, 'the step boundary ran to its own end');
    assert.equal(mount.sessions.has(session.id), false, 'the release ran after both boundaries');
    assert.equal(closes, 1, 'the owned ledger closed exactly once');
    assert.equal(lines.filter((line) => line.kind === 'session-evicted').length, 1,
      'the eviction is journalled once');
    assert.equal(lines.some((line) => line.kind === 'at-rest-error'), false,
      'no pass aborted against a closed ledger');
  } finally {
    pruneGate.open();
    await mount.close();
  }
});

test('ISSUE-453: close() waits for an in-flight session/end release', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const closeGate = gate();
  try {
    const session = fakeSession('session-453-close');
    const entry = await mount.sessionFor(session.id, session);
    const entered = gate();
    let closes = 0;
    entry.ledger.close = async () => {
      closes += 1;
      entered.open();
      await closeGate.promise;
    };

    const ending = mount.endSession(session);
    await entered.promise;
    const closing = mount.close();
    let resolved = false;
    void closing.then(() => { resolved = true; });
    await tick();
    assert.equal(resolved, false,
      'close() stays pending while an in-flight end release closes');
    assert.equal(lines.some((line) => line.kind === 'session-evicted'), false,
      'no eviction line lands before the end settles');

    closeGate.open();
    await Promise.all([ending, closing]);
    assert.equal(resolved, true, 'close() resolves once the end settled');
    assert.equal(closes, 1, 'the owned ledger closed exactly once');
    assert.equal(lines.filter((line) => line.kind === 'session-evicted').length, 1,
      'the eviction is journalled once, before close resolved');
  } finally {
    closeGate.open();
    await mount.close();
  }
});

test('ISSUE-473: a second end with no reopen waits for the gated release and close drains both', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const closeGate = gate();
  try {
    const session = fakeSession('session-473-second-end');
    const entry = await mount.sessionFor(session.id, session);
    const entered = gate();
    let closes = 0;
    entry.ledger.close = async () => {
      closes += 1;
      entered.open();
      await closeGate.promise;
    };

    const endingA = mount.endSession(session);
    await entered.promise;
    const endingB = mount.endSession(session);
    let bSettled = false;
    void endingB.then(() => { bSettled = true; });
    await tick();
    assert.equal(bSettled, false,
      'the second end waits for the first life\'s ledger close');

    const closing = mount.close();
    let resolved = false;
    void closing.then(() => { resolved = true; });
    await tick();
    assert.equal(resolved, false, 'close() stays pending while a gated end is live');
    assert.equal(lines.some((line) => line.kind === 'session-evicted'), false,
      'no eviction line lands before the gated release settles');

    closeGate.open();
    await Promise.all([endingA, endingB, closing]);
    assert.equal(bSettled, true, 'the second end settled after the gated release');
    assert.equal(closes, 1, 'the owned ledger closed exactly once');
    assert.equal(lines.filter((line) => line.kind === 'session-evicted').length, 1,
      'exactly one eviction line for the first life');
  } finally {
    closeGate.open();
    await mount.close();
  }
});

test('ISSUE-401: close drains an in-flight ask, then releases', async () => {
  const lines: Line[] = [];
  const pruneGate = gate();
  const model = gatedLlm([pruneGate], ['{"keeplines":[[1,40],"None"]}']);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ floorBytes: 512, barBytes: 128,
      contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined),
    journal: (record) => lines.push(record),
    llm: model.llm as never,
    judgeRoute: { provider: 'p', model: 'm' },
  });
  try {
    const session = fakeSession('session-401-close');
    session.on((sess, event) => { mount.observe(sess, event); });
    const entry = await mount.sessionFor(session.id, session);
    let closes = 0;
    const originalClose = entry.ledger.close.bind(entry.ledger);
    entry.ledger.close = async () => { closes += 1; await originalClose(); };
    seedWire(mount, session.id);
    stepSurface(session);

    const prunePromise = mount.runPrune(session);
    await model.started(0);

    const closePromise = mount.close();
    await tick();
    assert.equal(mount.sessions.has(session.id), true,
      'close waits for the in-flight boundary instead of releasing it');
    assert.equal(closes, 0, 'nothing closed while a boundary still runs');

    pruneGate.open();
    const pruneOutcome = await prunePromise;
    await closePromise;

    assert.equal(pruneOutcome !== null, true, 'the drained boundary completed');
    assert.equal(mount.sessions.has(session.id), false, 'close released every session');
    assert.equal(closes, 1, 'the owned ledger closed exactly once');
    assert.equal(lines.some((line) => line.kind === 'at-rest-error'), false,
      'no pass aborted against a closed ledger');
  } finally {
    pruneGate.open();
    await mount.close();
  }
});

test('ISSUE-416: close flushes owed appends before releasing; a second close is a no-op', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const session = fakeSession('session-416-flush');
  session.on((sess, event) => { mount.observe(sess, event); });
  const entry = await mount.sessionFor(session.id, session);
  let closes = 0;
  const originalClose = entry.ledger.close.bind(entry.ledger);
  entry.ledger.close = async () => { closes += 1; await originalClose(); };
  entry.pendingAppends.push(owedAppend('rec-416-1', 'owed at close'));

  await mount.close();

  assert.equal(recordCount(session, 'rec-416-1'), 1,
    'close flushed the committed-but-unpublished record');
  assert.equal(mount.sessions.has(session.id), false, 'close released the session');
  assert.equal(closes, 1, 'the owned ledger closed exactly once');
  const failed = lines.filter((line) => line.kind === 'append-publish-failed');
  assert.equal(failed.length, 0, 'the close-time flush succeeded');

  await mount.close();
  assert.equal(closes, 1, 'the second close closed nothing');
});

test('ISSUE-416: a boundary arriving during close is refused by name, not served', async () => {
  const lines: Line[] = [];
  const pruneGate = gate();
  const model = gatedLlm([pruneGate]);
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ floorBytes: 512, barBytes: 128,
      contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined),
    journal: (record) => lines.push(record),
    llm: model.llm as never,
    judgeRoute: { provider: 'p', model: 'm' },
  });
  try {
    const session = fakeSession('session-416-guard');
    session.on((sess, event) => { mount.observe(sess, event); });
    await mount.sessionFor(session.id, session);
    seedWire(mount, session.id);
    stepSurface(session);

    const prunePromise = mount.runPrune(session);
    await model.started(0);
    const closePromise = mount.close();

    const other = fakeSession('session-416-late');
    await assert.rejects(mount.sessionFor(other.id, other),
      (error: unknown) => error instanceof RacoonsClosingError
        && error.name === 'RacoonsClosingError',
      'sessionFor refuses new work once close starts');
    assert.equal(mount.sessions.has(other.id), false,
      'a refused boundary never opens a session');
    await assert.rejects(mount.runStep(other, { turn: 1, step: 1 }),
      (error: unknown) => error instanceof RacoonsClosingError,
      'a pre-step arriving during close is refused, not served');
    await assert.rejects(mount.runTurnEnd(session, 1),
      (error: unknown) => error instanceof RacoonsClosingError,
      'a turn-end for a still-mapped entry is refused too');
    assert.equal(mount.sessions.size, 1,
      'the session count does not grow during close');

    pruneGate.open();
    const pruneOutcome = await prunePromise;
    await closePromise;
    assert.equal(pruneOutcome !== null, true,
      'the boundary that was in flight at close was awaited, not abandoned');
    assert.equal(mount.sessions.size, 0, 'close released every session');
  } finally {
    pruneGate.open();
    await mount.close();
  }
});

test('ISSUE-901: a close during an open installs no entry and closes its ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-close-open-'));
  const root = join(dir, 'racoons');
  const lines: Line[] = [];
  let closes = 0;
  const realClose = SqliteLedger.prototype.close;
  SqliteLedger.prototype.close = async function(this: SqliteLedger): Promise<void> {
    closes += 1;
    await realClose.call(this);
  };
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root }),
    storage: resolveStorage({ root }, root),
    journal: (record) => lines.push(record),
  });
  try {
    const session = fakeSession('session-901-open');
    const opening = mount.sessionFor(session.id, session);
    const closing = mount.close();
    await assert.rejects(opening,
      (error: unknown) => error instanceof RacoonsClosingError,
      'the open refuses by name instead of installing an entry');
    await closing;
    assert.equal(mount.sessions.has(session.id), false,
      'the close installed no entry after its release loop');
    assert.deepEqual(mount.observedSessionIds(), [],
      'the open left no bookkeeping for the refused id');
    assert.equal(closes, 1, 'the owned ledger the open built was closed');
    assert.equal(lines.filter(line => line.kind === 'session-evicted').length, 0,
      'the abandoned open journals no eviction');
  } finally {
    SqliteLedger.prototype.close = realClose;
    await mount.close();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; }
      catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
    }
  }
});

runSuite("test/lifecycle-drain.test.ts");

