
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshMountEvent, DshMountSession, RacoonsApplicationRequest,
} from '../src/plugin.js';
import {
  createRacoonsMount, resolvePluginConfig, resolveSessionStorage, resolveStorage,
} from '../src/plugin.js';
import { createMainWireCapture } from '../src/main-wire.js';
import { readTypedPruneRequest, writeTypedPruneRequest } from '../src/mount-state.js';
import { readPendingAppends, writePruneRound } from '../src/prune-round-store.js';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  refuseRecords: boolean;
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    refuseRecords: false,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const source = (data as { source?: { kind?: string } } | null)?.source;
      if (session.refuseRecords && type === 'user/message' && source?.kind === 'racoons/negation') {
        throw new Error('the host refuses this record append');
      }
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

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-session-end-'));
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

type Line = { kind: string; [field: string]: unknown };

test('ISSUE-377: session/end drains owed appends, then releases the entry', async () => {
  const lines: Line[] = [];
  const mainWire = createMainWireCapture();
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), mainWire,
    journal: (record) => lines.push(record) });
  try {
    const ended = fakeSession('session-377-ended');
    const live = fakeSession('session-377-live');
    for (const session of [ended, live]) {
      session.on((sess, event) => { mount.observe(sess, event); });
    }
    const entry = await mount.sessionFor(ended.id, ended);
    await mount.sessionFor(live.id, live);
    let closes = 0;
    const originalClose = entry.ledger.close.bind(entry.ledger);
    entry.ledger.close = async () => { closes += 1; await originalClose(); };
    mount.observeWire({ sessionId: ended.id, messages: [
      { role: 'user', content: [{ type: 'text', text: 'main request' }] }] });
    entry.pendingAppends.push(owedAppend('rec-377-1', 'negative fact'));

    ended.append('session/end', {});
    await mount.endSession(ended);

    assert.equal(recordCount(ended, 'rec-377-1'), 1,
      'the owed append flushed to the surface BEFORE the release');
    assert.equal(mount.sessions.has(ended.id), false, 'the ended session left the open map');
    assert.equal(mount.sessions.has(live.id), true, 'the live session is unaffected');
    assert.equal(closes, 1, 'the owned ledger closed through the release path');
    assert.equal(mainWire.last(ended.id), null, 'the ended session leaves no capture');
    const evicted = lines.filter(line => line.kind === 'session-evicted');
    assert.equal(evicted.length, 1, 'the eviction is journalled once');
    assert.equal(evicted[0]?.['sessionId'], ended.id);
    assert.equal(evicted[0]?.['reason'], 'session/end');

    await mount.endSession(ended);
    await mount.endSession(fakeSession('session-377-never'));
    assert.equal(closes, 1, 'no second close on an already-released session');
    assert.equal(lines.filter(line => line.kind === 'session-evicted').length, 1,
      'no second eviction line');
    assert.equal(mount.sessions.has(live.id), true, 'the survivor still stands');
  } finally {
    await mount.close();
  }
});

test('ISSUE-377: reopen after end restores the durable baseline; a drained intent is cleared', async () => {
  const root = scratch();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-377-durable');
    session.on((sess, event) => { mount.observe(sess, event); });
    const entry = await mount.sessionFor(session.id, session);
    const target = resolveSessionStorage(root, session.id);
    writePruneRound(target, 2, (kind, fields) => { lines.push({ kind, ...fields }); },
      session.id, { lastFireUsage: 1000, belowSinceFire: false, baselinePending: false });
    entry.pendingAppends.push(owedAppend('rec-377-2', 'owed record'));
    entry.persistPendingAppends?.();
    assert.equal(readPendingAppends(target).length, 1, 'the intent is durable before the end');

    session.append('session/end', {});
    await mount.endSession(session);

    assert.equal(recordCount(session, 'rec-377-2'), 1, 'the graceful end flushed the owed record');
    assert.equal(readPendingAppends(target).length, 0,
      'a full drain clears the durable intent (ISSUE-374)');
    assert.equal(mount.sessions.has(session.id), false, 'the entry released');

    const reopened = await mount.sessionFor(session.id, session);
    assert.notEqual(reopened, entry, 'the reopen built a fresh entry');
    assert.equal(reopened.pruneRounds, 2, 'the round baseline came back from the round file');
    assert.equal(reopened.pruneTrigger.snapshot().lastFireUsage, 1000,
      'the latch baseline came back (ISSUE-336)');
    assert.ok(reopened.persistPendingAppends !== undefined,
      'the durable target was restored for the reopened entry');
  } finally {
    await mount.close();
    cleanup(root);
  }
});

test('ISSUE-377: a failed flush still releases; the durable intent replays on reopen', async () => {
  const root = scratch();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-377-refused');
    session.on((sess, event) => { mount.observe(sess, event); });
    const entry = await mount.sessionFor(session.id, session);
    const target = resolveSessionStorage(root, session.id);
    const callSeq = session.append('tool/call', { turn: 1, step: 1, callId: 'c1',
      name: 'read', arguments: '{"path":"a"}' }).seq;
    session.append('tool/result', { turn: 1, step: 1, message: { role: 'tool',
      source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
      content: [{ type: 'text', text: 'result bytes' }], id: 'result-c1' } },
    { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
    entry.pendingAppends.push(owedAppend('rec-377-3', 'owed record'));
    entry.persistPendingAppends?.();

    session.refuseRecords = true;
    session.append('session/end', {});
    await mount.endSession(session);

    assert.equal(mount.sessions.has(session.id), false,
      'fail-open: the entry released despite the failed flush');
    assert.ok(lines.some(line => line.kind === 'append-publish-failed'),
      'the failed flush is journalled');
    assert.equal(recordCount(session, 'rec-377-3'), 0, 'the host holds no record yet');
    assert.equal(readPendingAppends(target).length, 1,
      'the durable intent survived the failed flush (ISSUE-374)');

    session.refuseRecords = false;
    await mount.runStep(session, { turn: 1, step: 2 });
    assert.equal(recordCount(session, 'rec-377-3'), 1,
      'the reopened boundary replayed the owed record');
    await mount.runStep(session, { turn: 1, step: 3 });
    assert.equal(recordCount(session, 'rec-377-3'), 1, 'the replay is idempotent');
  } finally {
    await mount.close();
    cleanup(root);
  }
});

test('ISSUE-893: a live teardown reason flushes, clears the typed request, releases', async () => {
  const root = scratch();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-893-live');
    session.on((sess, event) => { mount.observe(sess, event); });
    const entry = await mount.sessionFor(session.id, session);
    const target = resolveSessionStorage(root, session.id);
    let closes = 0;
    const originalClose = entry.ledger.close.bind(entry.ledger);
    entry.ledger.close = async () => { closes += 1; await originalClose(); };
    entry.pendingAppends.push(owedAppend('rec-893-1', 'owed record'));
    entry.persistPendingAppends?.();
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-893' }, { surfaceOp: 'append' });
    assert.notEqual(readTypedPruneRequest(target), null,
      'the typed request is durable before the teardown');

    await mount.endSession(session, 'agent/disposed');

    assert.equal(recordCount(session, 'rec-893-1'), 1,
      'the live ending flushed the owed record');
    assert.equal(readTypedPruneRequest(target), null,
      'the same live ending cleared the stored typed request');
    assert.equal(mount.sessions.has(session.id), false, 'the entry released');
    assert.equal(closes, 1, 'the owned ledger closed once');
    const evicted = lines.filter(line => line.kind === 'session-evicted');
    assert.equal(evicted.length, 1, 'the eviction is journalled once');
    assert.equal(evicted[0]?.['reason'], 'agent/disposed',
      'the line names the live host event');

    await mount.endSession(session, 'session/disposed');
    assert.equal(closes, 1, 'the second disposal closed nothing twice');
    assert.equal(lines.filter(line => line.kind === 'session-evicted').length, 1,
      'one eviction line for the one life');
  } finally {
    await mount.close();
    cleanup(root);
  }
});

test('ISSUE-893: session/disposed evicts an id that only the store held', async () => {
  const root = scratch();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-893-entryless');
    mount.observe(session, { type: 'user/message', seq: 300, surfaceOp: 'append',
      data: { content: [{ type: 'text', text: '/cremate' }], source: { kind: 'user' } } });
    const item = mount.observe(session, { type: 'tool/result', seq: 301, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { role: 'tool',
        source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
        content: [{ type: 'text', text: 'stale result' }], isError: false, id: 'result-c1' } } });
    assert.ok(item !== null, 'the result was captured with no entry');
    assert.equal(mount.sessions.has(session.id), false, 'no entry was opened');
    const target = resolveSessionStorage(root, session.id);
    assert.notEqual(readTypedPruneRequest(target), null,
      'the typed request is durable before the disposal');

    await mount.endSession(session, 'session/disposed');

    assert.equal(mount.sessions.size, 0, 'the entryless id holds no entry');
    assert.equal(readTypedPruneRequest(target), null,
      'the disposal cleared the durable typed request too');
    await mount.sessionFor(session.id, session);
    const before = lines.length;
    const stepResult = await mount.runStep(session, { turn: 1, step: 1 });
    assert.equal(lines.slice(before).some(line => line.kind.startsWith('prune-')), false,
      'no unrequested paid pass runs on the reopened entry');
  } finally {
    await mount.close();
    cleanup(root);
  }
});

test('ISSUE-1127: a peer mount\'s pass leaves the typed request it did not write', async () => {
  const root = scratch();
  const id = 'session-1127-pass';
  const peerLines: Line[] = [];
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => peerLines.push(record) });
  const restartLines: Line[] = [];
  const mountC = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => restartLines.push(record) });
  try {
    const sessionA = fakeSession(id);
    await mountA.sessionFor(id, sessionA);
    const sessionB = fakeSession(id);
    sessionB.on((sess, event) => { mountB.observe(sess, event); });
    sessionB.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1127' }, { surfaceOp: 'append' });
    const target = resolveSessionStorage(root, id);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.owner, id, 'and names the session that wrote it');

    assert.notEqual(await mountA.runPrune(sessionA), null, 'A\'s pass ran');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s pass left B\'s request untouched');
    assert.equal(kept?.token, written?.token, 'the record still carries B\'s token');
    assert.equal(kept?.owner, written?.owner, 'and B\'s owner');

    const sessionC = fakeSession(id);
    await mountC.sessionFor(id, sessionC);
    const restored = restartLines.find(line => line.kind === 'prune-requested'
      && line['restored'] === true);
    assert.notEqual(restored, undefined, 'the restart replays the typed request');
    assert.equal(restored?.['seq'], written?.seq, 'naming the stored message');

    assert.equal(writeTypedPruneRequest(target,
      { seq: 9, token: 'peer-token', owner: id }, () => {}, id), true,
    'a peer replaced the record');
    assert.notEqual(await mountC.runPrune(sessionC), null, 'C\'s pass ran');
    const replaced = readTypedPruneRequest(target);
    assert.notEqual(replaced, null, 'C\'s pass left the peer\'s replacement');
    assert.equal(replaced?.token, 'peer-token', 'and its writer\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    await mountC.close();
    cleanup(root);
  }
});

test('ISSUE-1127: a true ending leaves a peer mount\'s typed request', async () => {
  const root = scratch();
  const id = 'session-1127-end';
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const restartLines: Line[] = [];
  const mountC = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => restartLines.push(record) });
  try {
    const sessionA = fakeSession(id);
    await mountA.sessionFor(id, sessionA);
    const sessionB = fakeSession(id);
    sessionB.on((sess, event) => { mountB.observe(sess, event); });
    sessionB.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1127-end' }, { surfaceOp: 'append' });
    const target = resolveSessionStorage(root, id);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable');

    await mountA.endSession(sessionA, 'agent/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s true ending left B\'s request');
    assert.equal(kept?.token, written?.token, 'and its writer\'s token');

    await mountC.sessionFor(id, fakeSession(id));
    assert.notEqual(restartLines.find(line => line.kind === 'prune-requested'
      && line['restored'] === true), undefined, 'the next mount replays it');
  } finally {
    await mountA.close();
    await mountB.close();
    await mountC.close();
    cleanup(root);
  }
});

test('ISSUE-1127: a tokenless legacy record clears on the pass that captured it', async () => {
  const root = scratch();
  const id = 'session-1127-legacy';
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  try {
    const target = resolveSessionStorage(root, id);
    assert.equal(writeTypedPruneRequest(target, { seq: 7 }, () => {}, id), true,
      'a pre-1037 record carries no token');
    const session = fakeSession(id);
    assert.notEqual(await mount.runPrune(session), null, 'the pass ran');
    assert.equal(readTypedPruneRequest(target), null,
      'the pass that replayed and captured the tokenless record consumed it');
  } finally {
    await mount.close();
    cleanup(root);
  }
});

test('ISSUE-1142: a true ending clears a typed request a previous process wrote', async () => {
  const root = scratch();
  const id = 'sess-typed-pre';
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  try {
    const target = resolveSessionStorage(root, id);
    assert.equal(writeTypedPruneRequest(target,
      { seq: 7, token: 'dead-process', owner: id }, () => {}, id), true,
    'the previous process left a durable typed request');
    await mount.endSession(fakeSession(id), 'session/disposed');
    assert.equal(readTypedPruneRequest(target), null,
      'the true ending cleared the previous process\'s record');
  } finally {
    await mount.close();
  }
  const secondLines: Line[] = [];
  const second = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => secondLines.push(record) });
  try {
    const resumed = fakeSession(id);
    await second.sessionFor(id, resumed);
    assert.equal(secondLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the next mount replays nothing');
    await second.runStep(resumed, { turn: 1, step: 1 });
    assert.equal(secondLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the ended session');
  } finally {
    await second.close();
    cleanup(root);
  }
});

test('ISSUE-1154: a true ending on an id this mount never opened leaves a live peer\'s request', async () => {
  const root = scratch();
  const id = 'session-1154-unopened';
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  try {
    const sessionB = fakeSession(id);
    sessionB.on((sess, event) => { mountB.observe(sess, event); });
    sessionB.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1154' }, { surfaceOp: 'append' });
    const target = resolveSessionStorage(root, id);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.owner, id, 'and names the session that wrote it');

    assert.equal(mountA.sessions.has(id), false, 'A never opened the id');
    await mountA.endSession(fakeSession(id), 'session/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s true ending left the live peer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(root);
  }
});

test('ISSUE-1155: a peer spelling the root with a trailing separator still owns its request', async () => {
  const root = scratch();
  const id = 'session-1155-root-spelling';
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root: root + sep }), journal: () => {} });
  try {
    const sessionB = fakeSession(id);
    sessionB.on((sess, event) => { mountB.observe(sess, event); });
    sessionB.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1155' }, { surfaceOp: 'append' });
    const target = resolveSessionStorage(root, id);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.owner, id, 'and names the session that wrote it');

    await mountA.endSession(fakeSession(id), 'session/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s true ending left the live peer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(root);
  }
});

test('ISSUE-1156: a true ending on an opened id clears a closed writer\'s record', async () => {
  const root = scratch();
  const id = 'session-1156-closed-writer';
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  try {
    const sessionA = fakeSession(id);
    await mountA.sessionFor(id, sessionA);
    const sessionB = fakeSession(id);
    sessionB.on((sess, event) => { mountB.observe(sess, event); });
    sessionB.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1156' }, { surfaceOp: 'append' });
    const target = resolveSessionStorage(root, id);
    assert.notEqual(readTypedPruneRequest(target), null, 'B\'s typed request is durable');

    await mountB.close();
    assert.equal(mountA.sessions.has(id), true, 'A still has the id open');

    await mountA.endSession(sessionA, 'agent/disposed');
    assert.equal(readTypedPruneRequest(target), null,
      'the true ending cleared the closed writer\'s record');
  } finally {
    await mountA.close();
    await mountB.close();
  }
  const restartLines: Line[] = [];
  const mountC = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => restartLines.push(record) });
  try {
    const resumed = fakeSession(id);
    await mountC.sessionFor(id, resumed);
    assert.equal(restartLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'a later mount replays nothing');
    await mountC.runStep(resumed, { turn: 1, step: 1 });
    assert.equal(restartLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the ended session');
  } finally {
    await mountC.close();
    cleanup(root);
  }
});

test('ISSUE-1157: a rootless durable mount still owns its captured request', async () => {
  const dir = scratch();
  const id = 'session-1157-rootless';
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { ...plan }, journal: () => {} });
  try {
    mountB.requestPrune(id, 7);
    const written = readTypedPruneRequest(plan);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.seq, 7, 'and names the stored message');
    assert.equal(mountA.sessions.has(id), false, 'A never opened the id');

    await mountA.endSession(fakeSession(id), 'session/disposed');
    const kept = readTypedPruneRequest(plan);
    assert.notEqual(kept, null, 'A\'s true ending left the live rootless peer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(dir);
  }
});

test('ISSUE-1158: a rootless plan and the rooted mount over its session directory are peers', async () => {
  const root = scratch();
  const id = 'session-1158-rooted-rootless';
  const target = resolveSessionStorage(root, id);
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { databasePath: target.databasePath, blobRoot: target.blobRoot },
    journal: () => {} });
  try {
    mountB.requestPrune(id, 7);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.seq, 7, 'and names the stored message');
    assert.equal(mountA.sessions.has(id), false, 'A never opened the id');

    await mountA.endSession(fakeSession(id), 'session/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s true ending left the rootless peer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(root);
  }
});

function keepAllLlm(): { calls: number; stream(): AsyncIterable<DshLlmChunk> } {
  let calls = 0;
  return {
    get calls() { return calls; },
    stream(): AsyncIterable<DshLlmChunk> {
      calls += 1;
      return (async function* emit() {
        yield { type: 'text-delta', index: 0,
          text: '{"1":{"keepall":true},"2":{"keepall":true},"3":{"keepall":true}}' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function seedReadTurns(session: FakeSession): void {
  for (let turn = 1; turn <= 3; turn += 1) {
    const callId = `c${String(turn)}`;
    const target = `f${String(turn)}.txt`;
    const body = `${target} line one is the first body line\n`
      + `${target} line two is the second body line\n`
      + `${target} line three is the third body line\n`;
    session.append('turn/start', { turn });
    session.append('step/start', { turn, step: 1 });
    session.append('system/message', { turn, step: 1, message: { role: 'system',
      content: [{ type: 'text', text: 'system prompt' }],
      source: { kind: 'system-prompt' }, id: `sys-${String(turn)}` } },
    { surfaceOp: 'append' });
    session.append('user/message', { content: [{ type: 'text', text: `read ${target}` }],
      source: { kind: 'user' }, role: 'user', id: `user-${String(turn)}` },
    { surfaceOp: 'append' });
    session.append('tool/call', { turn, step: 1, callId, name: 'read',
      arguments: JSON.stringify({ file_path: target }) });
    session.append('assistant/message', { turn, step: 1, message: { role: 'assistant',
      source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'text', text: 'reading' },
        { type: 'tool-call', id: callId, name: 'read',
          arguments: JSON.stringify({ file_path: target }) }],
      id: `asst-${callId}` } }, { surfaceOp: 'append' });
    session.append('tool/result', { turn, step: 1, message: { role: 'tool',
      source: { kind: 'tool', callId }, toolCallId: callId,
      content: [{ type: 'text', text: body }], isError: false,
      id: `result-${callId}` } }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step: 1 });
    session.append('turn/end', { turn });
  }
}

test('ISSUE-1159: a refused pass-start clear is retried before the record replays', async () => {
  const root = scratch();
  const id = 'session-1159-consume';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const session = fakeSession(id);
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    await mount.sessionFor(id, session);
    session.on((sess, event) => { mount.observe(sess, event); });
    seedReadTurns(session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1159' }, { surfaceOp: 'append' });
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'the typed request is durable and captured');

    chmodSync(stateFile, 0o444);
    await mount.runStep(session, { turn: 4, step: 1 });
    const refused = lines.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['recorded'] === false);
    assert.notEqual(refused.length, 0, 'the refused clear is named');
    assert.equal(lines.filter(line => line.kind === 'prune-recorded').length, 1,
      'the pass served the record once');
    assert.equal(llm.calls, 1, 'the pass paid one ask');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused clear left the record readable');

    chmodSync(stateFile, 0o666);
    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the release retried the clear and the record is gone');
    assert.equal(llm.calls, 1, 'no second ask was paid by the retry');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the served record');
    assert.equal(llm.calls, 1, 'exactly one ask was paid for the one record');
  } finally {
    await later.close();
    cleanup(root);
  }
});

test('ISSUE-1159: a refused true-ending clear is retried before the record replays', async () => {
  const root = scratch();
  const id = 'session-1159-ending';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const session = fakeSession(id);
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    await mount.sessionFor(id, session);
    session.on((sess, event) => { mount.observe(sess, event); });
    seedReadTurns(session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1159-ended' }, { surfaceOp: 'append' });
    assert.notEqual(readTypedPruneRequest(target), null, 'the typed request is durable');

    chmodSync(stateFile, 0o444);
    await mount.endSession(session, 'agent/disposed');
    const refused = lines.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['recorded'] === false);
    assert.notEqual(refused.length, 0, 'the refused clear is named');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused ending clear left the record readable');

    chmodSync(stateFile, 0o666);
    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the release retried the clear and the dead session\'s record is gone');
    assert.equal(llm.calls, 0, 'no pass ran for the ended session');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the ended session');
    assert.equal(llm.calls, 0, 'no ask was paid for the dead session\'s record');
  } finally {
    await later.close();
    cleanup(root);
  }
});

test('ISSUE-1158: rootless plans spelling one session directory differently are peers', async () => {
  const dir = scratch();
  const id = 'session-1158-rootless-spelling';
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { databasePath: dir + sep + sep + 'ledger.sqlite', blobRoot: join(dir, 'blobs') },
    journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  try {
    mountB.requestPrune(id, 7);
    const written = readTypedPruneRequest(plan);
    assert.notEqual(written, null, 'B\'s typed request is durable');

    await mountA.endSession(fakeSession(id), 'session/disposed');
    const kept = readTypedPruneRequest(plan);
    assert.notEqual(kept, null, 'A\'s true ending left the repeated-separator twin\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(dir);
  }
  if (process.platform !== 'win32') return;
  const cased = scratch();
  const caseId = 'session-1158-case-spelling';
  const casePlan = { databasePath: join(cased, 'ledger.sqlite'), blobRoot: join(cased, 'blobs') };
  const mountC = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { databasePath: join(cased.toUpperCase(), 'ledger.sqlite'),
      blobRoot: join(cased, 'blobs') }, journal: () => {} });
  const mountD = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: casePlan, journal: () => {} });
  try {
    mountD.requestPrune(caseId, 7);
    const written = readTypedPruneRequest(casePlan);
    assert.notEqual(written, null, 'D\'s typed request is durable');

    await mountC.endSession(fakeSession(caseId), 'session/disposed');
    const kept = readTypedPruneRequest(casePlan);
    assert.notEqual(kept, null, 'C\'s true ending left the case-spelled twin\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries D\'s token');
  } finally {
    await mountC.close();
    await mountD.close();
    cleanup(cased);
  }
});

test('ISSUE-1160: a true ending leaves a record a live mount wrote for another session', async () => {
  const dir = scratch();
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { ...plan }, journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  try {
    mountB.requestPrune('session-b', 7);
    const written = readTypedPruneRequest(plan);
    assert.notEqual(written, null, 'B\'s typed request is durable');
    assert.equal(written?.owner, 'session-b', 'and names the session that wrote it');
    assert.equal(mountA.sessions.has('session-a'), false, 'A never opened the ending id');

    await mountA.endSession(fakeSession('session-a'), 'session/disposed');
    const kept = readTypedPruneRequest(plan);
    assert.notEqual(kept, null, 'A\'s true ending left the live writer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
    assert.equal(kept?.owner, 'session-b', 'and B\'s owner');

    await mountA.endSession(fakeSession('session-b'), 'session/disposed');
    const peerKept = readTypedPruneRequest(plan);
    assert.notEqual(peerKept, null, 'the ending for the owner left the live peer\'s request');

    await mountB.close();
    await mountA.endSession(fakeSession('session-b'), 'session/disposed');
    assert.equal(readTypedPruneRequest(plan), null,
      'the ending cleared the closed writer\'s record');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(dir);
  }
});

test('ISSUE-1160: the rooted mount leaves the rootless plan\'s record for another session', async () => {
  const root = scratch();
  const target = resolveSessionStorage(root, 'session-a');
  const plan = { databasePath: target.databasePath, blobRoot: target.blobRoot };
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  try {
    mountB.requestPrune('session-b', 7);
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'B\'s typed request is durable in A\'s session directory');
    assert.equal(written?.owner, 'session-b', 'and names B\'s session');

    await mountA.endSession(fakeSession('session-a'), 'session/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'A\'s true ending left the live rootless writer\'s request');
    assert.equal(kept?.token, written?.token, 'and it still carries B\'s token');
    assert.equal(kept?.owner, 'session-b', 'and B\'s owner');
  } finally {
    await mountA.close();
    await mountB.close();
    cleanup(root);
  }
});

test('ISSUE-1160: a record naming the ending session and a legacy record still clear', async () => {
  const dir = scratch();
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { ...plan }, journal: () => {} });
  try {
    assert.equal(writeTypedPruneRequest(plan,
      { seq: 7, token: 'ended-writer', owner: 'session-a' }, () => {}, 'session-a'), true,
    'a dead writer\'s record names the ending session');
    await mountA.endSession(fakeSession('session-a'), 'session/disposed');
    assert.equal(readTypedPruneRequest(plan), null,
      'the ending cleared the record naming its own session');

    assert.equal(writeTypedPruneRequest(plan, { seq: 9 }, () => {}, 'session-a'), true,
      'a pre-1074 record carries no owner');
    await mountA.endSession(fakeSession('session-a'), 'session/disposed');
    assert.equal(readTypedPruneRequest(plan), null,
      'the owner fallback clears the legacy record as today');
  } finally {
    await mountA.close();
    cleanup(dir);
  }
});

test('ISSUE-1161: a true ending leaves the ending mount\'s capture under another id', async () => {
  const dir = scratch();
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  try {
    mount.requestPrune('session-x', 7);
    const written = readTypedPruneRequest(plan);
    assert.notEqual(written, null, 'the own capture\'s record is durable');
    assert.equal(written?.owner, 'session-x', 'and names the session it was written for');

    await mount.endSession(fakeSession('session-y'), 'session/disposed');
    const kept = readTypedPruneRequest(plan);
    assert.notEqual(kept, null, 'the ending for another id left the captured record');
    assert.equal(kept?.token, written?.token, 'and it still carries its token');
    assert.equal(kept?.owner, 'session-x', 'and its owner');

    await mount.endSession(fakeSession('session-x'), 'session/disposed');
    assert.equal(readTypedPruneRequest(plan), null,
      'the ending for the record\'s own owner cleared it');
  } finally {
    await mount.close();
    cleanup(dir);
  }
});

test('ISSUE-1161: a true ending leaves a replay capture keyed by the opening id', async () => {
  const dir = scratch();
  const plan = { databasePath: join(dir, 'ledger.sqlite'), blobRoot: join(dir, 'blobs') };
  const mountC = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: { ...plan }, journal: () => {} });
  const mountA = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: plan, journal: () => {} });
  try {
    assert.equal(writeTypedPruneRequest(plan,
      { seq: 7, token: 'old-writer', owner: 'session-x' }, () => {}, 'session-x'), true,
    'a previous process left a record naming another owner');
    await mountC.sessionFor('session-y', fakeSession('session-y'));
    const written = readTypedPruneRequest(plan);
    assert.notEqual(written, null, 'C replayed the record under the opening id');

    await mountA.endSession(fakeSession('session-y'), 'session/disposed');
    const kept = readTypedPruneRequest(plan);
    assert.notEqual(kept, null, 'the ending left the live replay capture\'s record');
    assert.equal(kept?.token, 'old-writer', 'and it still carries its token');
    assert.equal(kept?.owner, 'session-x', 'and its owner');

    await mountC.close();
    await mountA.endSession(fakeSession('session-y'), 'session/disposed');
    assert.equal(readTypedPruneRequest(plan), null,
      'the ending cleared the record once the replaying mount was closed');
  } finally {
    await mountA.close();
    await mountC.close();
    cleanup(dir);
  }
  const root = scratch();
  const target = resolveSessionStorage(root, 'session-a');
  const writerPlan = { databasePath: target.databasePath, blobRoot: target.blobRoot };
  const mountD = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  const mountB = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: () => {} });
  try {
    assert.equal(writeTypedPruneRequest(writerPlan,
      { seq: 7, token: 'old-writer', owner: 'session-b' }, () => {}, 'session-b'), true,
    'a previous process left a record naming another owner');
    await mountD.sessionFor('session-a', fakeSession('session-a'));
    const written = readTypedPruneRequest(target);
    assert.notEqual(written, null, 'D replayed the record under session-a');

    await mountB.endSession(fakeSession('session-a'), 'session/disposed');
    const kept = readTypedPruneRequest(target);
    assert.notEqual(kept, null, 'the rooted ending left the live replay capture\'s record');
    assert.equal(kept?.token, 'old-writer', 'and it still carries its token');
    assert.equal(kept?.owner, 'session-b', 'and its owner');

    await mountD.close();
    await mountB.endSession(fakeSession('session-a'), 'session/disposed');
    assert.equal(readTypedPruneRequest(target), null,
      'the rooted ending cleared the record once the replaying mount was closed');
  } finally {
    await mountB.close();
    await mountD.close();
    cleanup(root);
  }
});

test('ISSUE-1162: a refused true-ending clear of an uncaptured record is retried at close', async () => {
  const root = scratch();
  const id = 'session-1162-uncaptured';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    assert.equal(writeTypedPruneRequest(target,
      { seq: 7, token: 'dead-token', owner: id }, () => {}, id), true,
    'a previous process left a durable typed request');
    assert.equal(mount.sessions.has(id), false, 'this mount never opened the id');

    chmodSync(stateFile, 0o444);
    await mount.endSession(fakeSession(id), 'agent/disposed');
    const refused = lines.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['recorded'] === false);
    assert.notEqual(refused.length, 0, 'the refused clear is named');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused ending clear left the record readable');

    chmodSync(stateFile, 0o666);
    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the close retried the owed clear and the dead session\'s record is gone');
    assert.equal(llm.calls, 0, 'no pass ran for the ended session');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the ended session');
    assert.equal(llm.calls, 0, 'no ask was paid for the dead session\'s record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1162-control';
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  const control = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root: controlRoot }), journal: () => {} });
  try {
    assert.equal(writeTypedPruneRequest(controlTarget,
      { seq: 7, token: 'dead-token', owner: controlId }, () => {}, controlId), true,
    'a previous process left a durable typed request');
    await control.endSession(fakeSession(controlId), 'agent/disposed');
    assert.equal(readTypedPruneRequest(controlTarget), null,
      'the writable ending cleared the uncaptured record (ISSUE-1142)');
  } finally {
    await control.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

test('ISSUE-1163: a refused second request does not shadow the served record\'s owed clear', async () => {
  const root = scratch();
  const id = 'session-1163-shadow';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const session = fakeSession(id);
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    await mount.sessionFor(id, session);
    session.on((sess, event) => { mount.observe(sess, event); });
    seedReadTurns(session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1163-first' }, { surfaceOp: 'append' });
    const first = readTypedPruneRequest(target);
    assert.notEqual(first, null, 'the first typed request is durable and captured');

    chmodSync(stateFile, 0o444);
    await mount.runStep(session, { turn: 4, step: 1 });
    assert.equal(lines.filter(line => line.kind === 'prune-recorded').length, 1,
      'the pass served the record once');
    assert.equal(llm.calls, 1, 'the pass paid one ask');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused pass-start clear left the served record readable');

    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1163-second' }, { surfaceOp: 'append' });
    const refusedSecond = lines.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['recorded'] === true);
    assert.notEqual(refusedSecond.length, 0, 'the second request\'s write was refused');
    const stillServed = readTypedPruneRequest(target);
    assert.equal(stillServed?.token, first?.token,
      'the record is still the served one, not the queued request');

    chmodSync(stateFile, 0o666);
    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the release retried the served record\'s clear despite the queued request');
    assert.equal(llm.calls, 1, 'no second ask was paid by the retry');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the served record');
    assert.equal(llm.calls, 1, 'exactly one ask was paid for the one record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1163-control';
  const controlLines: Line[] = [];
  const control = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root: controlRoot }), journal: (record) => controlLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const controlSession = fakeSession(controlId);
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  try {
    await control.sessionFor(controlId, controlSession);
    controlSession.on((sess, event) => { control.observe(sess, event); });
    seedReadTurns(controlSession);
    controlSession.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1163-cfirst' }, { surfaceOp: 'append' });
    const served = readTypedPruneRequest(controlTarget);
    assert.notEqual(served, null, 'the first typed request is durable');
    await control.runStep(controlSession, { turn: 4, step: 1 });
    assert.equal(controlLines.filter(line => line.kind === 'prune-recorded').length, 1,
      'the pass served the first record');
    controlSession.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1163-csecond' }, { surfaceOp: 'append' });
    const queued = readTypedPruneRequest(controlTarget);
    assert.notEqual(queued, null, 'the second request\'s write landed');
    assert.notEqual(queued?.token, served?.token, 'and replaced the served record');

    await control.close();
    const kept = readTypedPruneRequest(controlTarget);
    assert.notEqual(kept, null, 'the unserved queued request survived the close (ISSUE-947)');
    assert.equal(kept?.token, queued?.token, 'with its own token');
  } finally {
    await control.close();
  }
  const replayLines: Line[] = [];
  const replay = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root: controlRoot }), journal: (record) => replayLines.push(record) });
  try {
    await replay.sessionFor(controlId, fakeSession(controlId));
    assert.notEqual(replayLines.find(line => line.kind === 'prune-requested'
      && line['restored'] === true), undefined, 'the next mount replays the queued request');
  } finally {
    await replay.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

test('ISSUE-1164: a reopen after a refused true-ending clear does not replay the condemned record', async () => {
  const root = scratch();
  const id = 'session-1164-reopen';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const session = fakeSession(id);
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    await mount.sessionFor(id, session);
    session.on((sess, event) => { mount.observe(sess, event); });
    seedReadTurns(session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1164' }, { surfaceOp: 'append' });
    assert.notEqual(readTypedPruneRequest(target), null,
      'the typed request is durable and captured');

    chmodSync(stateFile, 0o444);
    await mount.endSession(session, 'agent/disposed');
    assert.notEqual(lines.filter(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['recorded'] === false).length, 0,
    'the refused ending clear is named');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused ending clear left the record readable');
    assert.notEqual(mount.observedSessionIds().indexOf(id), -1,
      'the ending left the owed clear naming the id');

    chmodSync(stateFile, 0o666);
    const fresh = fakeSession(id);
    seedReadTurns(fresh);
    await mount.sessionFor(id, fresh);
    fresh.on((sess, event) => { mount.observe(sess, event); });
    assert.equal(lines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the reopen replays no condemned record');
    assert.equal(readTypedPruneRequest(target), null, 'the reopen performed the owed clear');
    await mount.runStep(fresh, { turn: 4, step: 1 });
    assert.equal(lines.filter(line => line.kind === 'prune-recorded').length, 0,
      'the step runs no pass for the condemned record');
    assert.equal(llm.calls, 0, 'no ask is paid for the condemned record');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the next mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and pays nothing for the condemned record');
    assert.equal(llm.calls, 0, 'no ask was paid for the condemned record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1164-control';
  const controlLlm = keepAllLlm();
  const controlLines: Line[] = [];
  const control = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root: controlRoot }),
  journal: (record) => controlLines.push(record),
  llm: controlLlm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const controlSession = fakeSession(controlId);
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  try {
    await control.sessionFor(controlId, controlSession);
    controlSession.on((sess, event) => { control.observe(sess, event); });
    seedReadTurns(controlSession);
    controlSession.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1164-control' },
    { surfaceOp: 'append' });
    await control.endSession(controlSession, 'agent/disposed');
    assert.equal(readTypedPruneRequest(controlTarget), null,
      'the writable ending cleared the record');
    const reopened = fakeSession(controlId);
    seedReadTurns(reopened);
    await control.sessionFor(controlId, reopened);
    reopened.on((sess, event) => { control.observe(sess, event); });
    assert.equal(controlLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the reopen replays nothing');
    await control.runStep(reopened, { turn: 4, step: 1 });
    assert.equal(controlLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and pays nothing');
    assert.equal(controlLlm.calls, 0, 'no ask is paid in the control');
  } finally {
    await control.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

test('ISSUE-1165: a refused read at the owed-clear retry keeps the debt', async (t) => {
  const root = scratch();
  const id = 'session-1165-read';
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    assert.equal(writeTypedPruneRequest(target,
      { seq: 7, token: 'dead-token', owner: id }, () => {}, id), true,
    'a previous process left a durable typed request');
    assert.equal(mount.sessions.has(id), false, 'this mount never opened the id');

    chmodSync(stateFile, 0o444);
    await mount.endSession(fakeSession(id), 'agent/disposed');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused ending clear left the record readable');
    assert.notEqual(mount.observedSessionIds().indexOf(id), -1,
      'the ending left the owed clear naming the id');

    chmodSync(stateFile, 0o666);
    const realRead = fs.readFileSync.bind(fs);
    t.mock.method(fs, 'readFileSync', ((path: fs.PathLike, ...rest: unknown[]) => {
      if (String(path).endsWith('mount-state.json')) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return (realRead as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    await mount.close();
    t.mock.restoreAll();
    const refusal = lines.find(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['refused'] === true);
    assert.notEqual(refusal, undefined, 'the close retry named the refused read');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the record bytes are untouched by the refused read');
    assert.notEqual(mount.observedSessionIds().indexOf(id), -1,
      'the refused read kept the debt, not retired it');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    t.mock.restoreAll();
  }
  const laterLines: Line[] = [];
  const laterLlm = keepAllLlm();
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: laterLlm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const resumed = fakeSession(id);
  seedReadTurns(resumed);
  try {
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the next mount replays nothing');
    assert.equal(readTypedPruneRequest(target), null, 'it performed the owed clear');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the record');
    assert.equal(laterLlm.calls, 0, 'no ask was paid for the record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1165-control';
  const controlLines: Line[] = [];
  const control = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root: controlRoot }),
    journal: (record) => controlLines.push(record) });
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  const controlFile = join(dirname(controlTarget.databasePath), 'mount-state.json');
  try {
    assert.equal(writeTypedPruneRequest(controlTarget,
      { seq: 7, token: 'dead-token', owner: controlId }, () => {}, controlId), true,
    'a previous process left a durable typed request');
    chmodSync(controlFile, 0o444);
    await control.endSession(fakeSession(controlId), 'agent/disposed');
    chmodSync(controlFile, 0o666);
    await control.close();
    assert.equal(readTypedPruneRequest(controlTarget), null,
      'the readable retry cleared the record at the close');
    assert.equal(controlLines.some(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['refused'] === true), false,
    'no read refusal at the retry');
  } finally {
    try { chmodSync(controlFile, 0o666); } catch {  }
    await control.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

test('ISSUE-1166: a refused pass-start read keeps the served record owed', async (t) => {
  const root = scratch();
  const id = 'session-1166-consume';
  const llm = keepAllLlm();
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => lines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const session = fakeSession(id);
  const target = resolveSessionStorage(root, id);
  const stateFile = join(dirname(target.databasePath), 'mount-state.json');
  try {
    await mount.sessionFor(id, session);
    session.on((sess, event) => { mount.observe(sess, event); });
    seedReadTurns(session);
    session.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1166' }, { surfaceOp: 'append' });
    assert.notEqual(readTypedPruneRequest(target), null,
      'the typed request is durable and captured');

    const realRead = fs.readFileSync.bind(fs);
    let refusals = 0;
    t.mock.method(fs, 'readFileSync', ((path: fs.PathLike, ...rest: unknown[]) => {
      if (String(path).endsWith('mount-state.json') && refusals === 0) {
        refusals += 1;
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return (realRead as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    await mount.runStep(session, { turn: 4, step: 1 });
    t.mock.restoreAll();
    assert.equal(refusals, 1, 'the pass-start read was the refused read');
    assert.notEqual(lines.find(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['refused'] === true), undefined,
    'the refused read is named');
    assert.equal(lines.filter(line => line.kind === 'prune-recorded').length, 1,
      'the pass served the record once');
    assert.equal(llm.calls, 1, 'the pass paid one ask');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused read left the record readable');

    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the release retried the owed clear and the record is gone');
    assert.equal(llm.calls, 1, 'no second ask was paid by the retry');
  } finally {
    t.mock.restoreAll();
    try { chmodSync(stateFile, 0o666); } catch {  }
    await mount.close();
  }
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: llm as never, judgeRoute: { provider: 'p', model: 'm' } });
  try {
    const resumed = fakeSession(id);
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the served record');
    assert.equal(llm.calls, 1, 'exactly one ask was paid for the one record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1166-consume-control';
  const controlLines: Line[] = [];
  const controlLlm = keepAllLlm();
  const control = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root: controlRoot }), journal: (record) => controlLines.push(record),
  llm: controlLlm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const controlSession = fakeSession(controlId);
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  try {
    await control.sessionFor(controlId, controlSession);
    controlSession.on((sess, event) => { control.observe(sess, event); });
    seedReadTurns(controlSession);
    controlSession.append('user/message', { content: [{ type: 'text', text: '/cremate' }],
      source: { kind: 'user' }, role: 'user', id: 'cremate-1166-control' },
    { surfaceOp: 'append' });
    assert.notEqual(readTypedPruneRequest(controlTarget), null, 'the control request is durable');
    await control.runStep(controlSession, { turn: 4, step: 1 });
    assert.equal(controlLines.some(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['refused'] === true), false,
    'no read refusal at the consume');
    assert.equal(readTypedPruneRequest(controlTarget), null,
      'the readable consume cleared the record as today');
    await control.close();
    assert.equal(readTypedPruneRequest(controlTarget), null, 'the record stays gone');
    assert.equal(controlLlm.calls, 1, 'the control paid one ask');
  } finally {
    await control.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

test('ISSUE-1166: a refused true-ending read keeps the dead session\'s record owed', async (t) => {
  const root = scratch();
  const id = 'session-1166-ending';
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root }), journal: (record) => lines.push(record) });
  const target = resolveSessionStorage(root, id);
  try {
    assert.equal(writeTypedPruneRequest(target,
      { seq: 7, token: 'dead-token', owner: id }, () => {}, id), true,
    'a previous process left a durable typed request');
    assert.equal(mount.sessions.has(id), false, 'this mount never opened the id');

    const realRead = fs.readFileSync.bind(fs);
    let refusals = 0;
    t.mock.method(fs, 'readFileSync', ((path: fs.PathLike, ...rest: unknown[]) => {
      if (String(path).endsWith('mount-state.json') && refusals === 0) {
        refusals += 1;
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return (realRead as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    await mount.endSession(fakeSession(id), 'agent/disposed');
    t.mock.restoreAll();
    assert.equal(refusals, 1, 'the ending read was the refused read');
    assert.notEqual(lines.find(line => line.kind === 'mount-state-error'
      && line['fact'] === 'typedPruneRequest' && line['refused'] === true), undefined,
    'the refused read is named');
    assert.notEqual(readTypedPruneRequest(target), null,
      'the refused read left the record intact');
    assert.notEqual(mount.observedSessionIds().indexOf(id), -1,
      'the ending left the owed clear naming the id');

    await mount.close();
    assert.equal(readTypedPruneRequest(target), null,
      'the close retried the owed clear and the dead session\'s record is gone');
  } finally {
    t.mock.restoreAll();
    await mount.close();
  }
  const laterLlm = keepAllLlm();
  const laterLines: Line[] = [];
  const later = createRacoonsMount({ config: resolvePluginConfig({
    barBytes: 64, contextWindowTokens: 200000 }),
  storage: resolveStorage({ root }), journal: (record) => laterLines.push(record),
  llm: laterLlm as never, judgeRoute: { provider: 'p', model: 'm' } });
  const resumed = fakeSession(id);
  seedReadTurns(resumed);
  try {
    await later.sessionFor(id, resumed);
    assert.equal(laterLines.some(line => line.kind === 'prune-requested'
      && line['restored'] === true), false, 'the later mount replays nothing');
    assert.equal(readTypedPruneRequest(target), null, 'the record was cleared');
    await later.runStep(resumed, { turn: 4, step: 1 });
    assert.equal(laterLines.filter(line => line.kind === 'prune-recorded').length, 0,
      'and runs no paid pass for the ended session');
    assert.equal(laterLlm.calls, 0, 'no ask was paid for the dead session\'s record');
  } finally {
    await later.close();
  }
  const controlRoot = scratch();
  const controlId = 'session-1166-ending-control';
  const controlTarget = resolveSessionStorage(controlRoot, controlId);
  const control = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage({ root: controlRoot }), journal: () => {} });
  try {
    assert.equal(writeTypedPruneRequest(controlTarget,
      { seq: 7, token: 'dead-token', owner: controlId }, () => {}, controlId), true,
    'a previous process left a durable typed request');
    await control.endSession(fakeSession(controlId), 'agent/disposed');
    assert.equal(readTypedPruneRequest(controlTarget), null,
      'the readable ending cleared the record');
  } finally {
    await control.close();
    cleanup(controlRoot);
    cleanup(root);
  }
});

runSuite("test/session-end.test.ts");

