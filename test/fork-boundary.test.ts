import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT, PRUNE_ASK_JSONL_20_SLOT } from '@cremator/core';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession, RacoonsJournalSink,
} from '../src/plugin.js';
import {
  createRacoonsMount, resolvePluginConfig, resolveSessionStorage, resolveStorage,
} from '../src/plugin.js';
import { DatabaseSync } from 'node:sqlite';
import { readPendingForgets, readTypedPruneRequest, writePendingForgets,
  writeTypedPruneRequest } from '../src/mount-state.js';
import { readKeptUnits, readPendingAppends, readPruneRound,
  readPruneTriggerState, readTableAskFired, type StoredTriggerState,
  writePendingAppends, writePruneRound,
  writeTableAskFired } from '../src/prune-round-store.js';
import { PREINSTALL_RECORD_FILE } from '../src/preinstall-record.js';
import { PRUNE_COMMAND } from '../src/prune.js';
import { SessionPolicyStore } from '../src/session-policy.js';

const ROUTE = { provider: 'p', model: 'm' };
const FORGET = '{"keepall":true}';
const MAIN_WIRE = {
  system: 'MAIN SYSTEM PROMPT',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'read the big file' }] }],
};

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    requestHeader: () => ({ config: { provider: ROUTE.provider, model: ROUTE.model } }),
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({ type, seq,
        data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp } });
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

const text = (value: string): { type: string; text: string } => ({ type: 'text', text: value });

function step(session: FakeSession, turn: number, callId: string, body: string): void {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('system/message', { turn, step: 1, message: { role: 'system',
    content: [text('system prompt')], source: { kind: 'system-prompt' },
    id: `sys-${String(turn)}` } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [text('read the big file')],
    source: { kind: 'user' }, role: 'user', id: `user-${String(turn)}` },
  { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn, step: 1, callId, name: 'read',
    arguments: JSON.stringify({ file_path: `${callId}.txt` }) }).seq;
  session.append('assistant/message', { turn, step: 1, message: {
    role: 'assistant', source: { kind: 'model', provider: ROUTE.provider, model: ROUTE.model },
    content: [{ type: 'tool-call', id: callId, name: 'read',
      arguments: JSON.stringify({ file_path: `${callId}.txt` }) }],
    id: `asst-${callId}` } }, { surfaceOp: 'append' });
  session.append('tool/result', { turn, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId }, toolCallId: callId,
    content: [text(body)], isError: false, id: `result-${callId}` } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn });
}

function oversizedBody(tag: string): string {
  return `${Array.from({ length: 640 }, (_, index) =>
    `${tag}-${String(index + 1)} ${'x'.repeat(63)}`).join('\n')}\n`;
}

function requestPrune(session: FakeSession, turn: number): void {
  session.append('user/message', { content: [text(PRUNE_COMMAND)],
    source: { kind: 'user' }, role: 'user', id: `user-prune-${String(turn)}` },
  { surfaceOp: 'append' });
}

function fakeLlm(): { calls: DshLlmStreamOptions[]; stream(options: DshLlmStreamOptions):
  AsyncIterable<DshLlmChunk> } {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() {
        yield { type: 'text-delta', index: 0, text: FORGET.slice(0, 5) };
        yield { type: 'text-delta', index: 0, text: FORGET.slice(5) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}
type JournalLine = { kind: string; [field: string]: unknown };
const kinds = (journal: readonly JournalLine[], kind: string): JournalLine[] =>
  journal.filter(line => line.kind === kind);

function mountOn(root: string, journal: JournalLine[], options: {
  readonly llm?: ReturnType<typeof fakeLlm>;
  readonly pruneThresholdTokens?: number;
  readonly hostRoute?: boolean;
} = {}) {
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ crematorStorageRoot: root, floorBytes: 64,
      barBytes: 64, contextWindowTokens: 200_000,
      ...(options.pruneThresholdTokens === undefined
        ? {} : { pruneThresholdTokens: options.pruneThresholdTokens }) }),
    storage: resolveStorage({ root }, root),
    journal: (record => journal.push(record as unknown as JournalLine)) as RacoonsJournalSink,
    llm: (options.llm ?? fakeLlm()) as never,
    ...(options.hostRoute === true ? {} : { judgeRoute: ROUTE }),
  });
  return mount;
}

function copySession(root: string, from: string, to: string): void {
  const source = dirname(resolveSessionStorage(root, from).databasePath);
  const target = dirname(resolveSessionStorage(root, to).databasePath);
  cpSync(source, target, { recursive: true });
}

function inheritedSession(id: string, parent: FakeSession): FakeSession {
  const child = fakeSession(id);
  for (const event of parent.log) {
    child.append(event.type, event.data,
      event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp });
  }
  return { ...child, inheritedEventCount: parent.log.length };
}

function surfaceResultText(session: FakeSession, callId: string): string | null {
  for (const seq of [...(session.surface?.nodes ?? [])].reverse()) {
    const event = session.eventAt?.(seq);
    if (event?.type !== 'tool/result') continue;
    const data = event.data as { message?: { toolCallId?: string;
      content?: readonly { text?: string }[] } };
    if (data.message?.toolCallId !== callId) continue;
    return data.message.content?.map(block => block.text ?? '').join('') ?? null;
  }
  return null;
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

async function forkedFixture(beforeCopy?: (root: string) => void): Promise<{
  readonly dir: string;
  readonly root: string;
  readonly parent: FakeSession;
  readonly child: FakeSession;
  readonly body: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-fork-'));
  const root = join(dir, 'racoons');
  const first = mountOn(root, []);
  const parent = fakeSession('session-parent');
  const body = oversizedBody('PARENT');
  try {
    await first.sessionFor(parent.id, parent);
    await first.runStep(parent, { turn: 1, step: 1 });
    parent.on((live, event) => first.observe(live, event));
    step(parent, 1, 'c1', body);
    await first.runStep(parent, { turn: 1, step: 2 });
  } finally {
    await first.close();
  }
  beforeCopy?.(root);
  copySession(root, 'session-parent', 'session-child');
  return { dir, root, parent, child: inheritedSession('session-child', parent), body };
}

test('ISSUE-422: a forked child replays nothing and tables its inherited surface',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture();
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  try {
    const { child, parent } = fixture;
    const inheritedId = 'dsh:session-child:result:c1';
    await second.sessionFor(child.id, child);
    second.observeWire({ sessionId: child.id, provider: ROUTE.provider,
      model: ROUTE.model, ...MAIN_WIRE });
    child.on((live, event) => second.observe(live, event));

    const boundary = kinds(journal, 'install-boundary');
    assert.equal(boundary.length, 1, 'one install-boundary line');
    assert.equal(boundary[0]?.['state'], 'fork',
      'state naming another session is recognised as a fork by name');
    assert.equal(boundary[0]?.['parentSessionId'], 'session-parent',
      'the child names the session the copied state belongs to');
    assert.equal(boundary[0]?.['preInstall'], 1,
      'the inherited surface result is the child\'s pre-install history');
    assert.equal(boundary[0]?.['fresh'], false,
      'a copied state is not a fresh install');
    assert.deepEqual(
      (JSON.parse(readFileSync(join(dirname(resolveSessionStorage(fixture.root,
        'session-child').databasePath), 'mount-state.json'), 'utf8')) as
        { readonly install?: { readonly sessionId?: string } }).install?.sessionId,
      'session-child',
      'the child records its OWN install identity over the copy');

    await second.runStep(child, { turn: 2, step: 1 });
    requestPrune(child, 2);
    await second.runStep(child, { turn: 2, step: 2 });
    const inheritedPlan = kinds(journal, 'prune-plan')[0];
    assert.equal(inheritedPlan?.['units'], 1,
      'the bulk lane plans the inherited content like any other');
    assert.equal(inheritedPlan?.['askRows'], 1, 'and puts it on the table');
    assert.equal(kinds(journal, 'prune-table').length > 0, true,
      'the prune ask left the seam');
    assert.equal(surfaceResultText(child, 'c1'), fixture.body,
      'the inherited result keeps every byte because this answer kept it');

    step(child, 3, 'c2', oversizedBody('CHILD'));
    await second.runStep(child, { turn: 3, step: 2 });
    assert.equal(surfaceResultText(child, 'c2'), oversizedBody('CHILD'),
      'the child\'s own result lands whole: no landing asks about it');
    assert.notEqual(parent.id, child.id, 'the fixture really used two ids');
  } finally {
    await second.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-437: a fork drops the parent\'s owed forgets and appends',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture((root) => {
    const parentTarget = resolveSessionStorage(root, 'session-parent');
    writePendingForgets(parentTarget, [{ eventId: 'parent-forget', unitId: 'unit-parent',
      source: 'parent.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 2 }] }],
    () => {}, 'session-parent');
    writePendingAppends(parentTarget, [{ recordId: 'parent-append',
      bytesBase64: Buffer.from('parent record').toString('base64') }], () => {}, 'session-parent');
  });
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  const childJournal: JournalLine[] = [];
  const third = mountOn(fixture.root, childJournal);
  const parentJournal: JournalLine[] = [];
  const fourth = mountOn(fixture.root, parentJournal);
  const stateFile = (id: string): string =>
    join(dirname(resolveSessionStorage(fixture.root, id).databasePath), 'mount-state.json');
  const roundFile = (id: string): string =>
    join(dirname(resolveSessionStorage(fixture.root, id).databasePath), 'prune-round.json');
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    const dropped = kinds(journal, 'fork-state-dropped');
    assert.equal(dropped.length, 1, 'the fork names what it dropped, once');
    assert.equal(dropped[0]?.['parentSessionId'], 'session-parent',
      'the line names the session the facts belonged to');
    assert.equal(dropped[0]?.['forgets'], 1, 'one inherited forget');
    assert.equal(dropped[0]?.['appends'], 1, 'one inherited append');
    const childState = JSON.parse(readFileSync(stateFile('session-child'), 'utf8')) as
      { readonly forgets?: unknown };
    assert.equal(childState.forgets, undefined, 'the child carries no inherited forget');
    const childRound = JSON.parse(readFileSync(roundFile('session-child'), 'utf8')) as
      { readonly appends?: unknown };
    assert.equal(childRound.appends, undefined, 'the child carries no inherited append');
    await second.close();

    const childAgain = inheritedSession('session-child', fixture.parent);
    await third.sessionFor(childAgain.id, childAgain);
    await third.runStep(childAgain, { turn: 2, step: 1 });
    assert.equal(kinds(childJournal, 'forget-recovered').length, 0,
      'no inherited forget was re-queued');
    assert.equal(kinds(childJournal, 'forget').length, 0, 'no forget ran in the child');

    const parentAgain = inheritedSession('session-parent', fixture.parent);
    await fourth.sessionFor(parentAgain.id, parentAgain);
    await fourth.runStep(parentAgain, { turn: 2, step: 1 });
    assert.equal(kinds(parentJournal, 'forget-recovered')[0]?.['count'], 1,
      'the parent restart re-queues its own forget');
  } finally {
    await second.close();
    await third.close();
    await fourth.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-1027: a fork clears the parent\'s pending /cremate and never replays it',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture((root) => {
    assert.equal(writeTypedPruneRequest(resolveSessionStorage(root, 'session-parent'),
      { seq: 7 }, () => {}, 'session-parent'), true,
    'the parent\'s pending typed request is on the copy');
  });
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  const restartJournal: JournalLine[] = [];
  const third = mountOn(fixture.root, restartJournal);
  const stateFile = (id: string): string =>
    join(dirname(resolveSessionStorage(fixture.root, id).databasePath), 'mount-state.json');
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    const dropped = kinds(journal, 'fork-state-dropped');
    assert.equal(dropped.length, 1, 'the fork names what it dropped, once');
    assert.equal(dropped[0]?.['typedPruneRequest'], true,
      'the parent\'s pending typed request is named as dropped');
    const childState = JSON.parse(readFileSync(stateFile('session-child'), 'utf8')) as
      { readonly typedPruneRequest?: unknown };
    assert.equal(childState.typedPruneRequest, undefined,
      'the child copy carries no inherited typed request');
    await second.close();

    await third.sessionFor(fixture.child.id, fixture.child);
    assert.equal(kinds(restartJournal, 'prune-requested').length, 0,
      'the restart does not restore the parent\'s request');
    await third.runStep(fixture.child, { turn: 2, step: 1 });
    assert.equal(kinds(restartJournal, 'prune-requested').length, 0,
      'no pass was queued by the parent\'s command');
  } finally {
    await second.close();
    await third.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-1027: a failed typed-request clear keeps the fork identity withheld',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture((root) => {
    writeTypedPruneRequest(resolveSessionStorage(root, 'session-parent'),
      { seq: 11 }, () => {}, 'session-parent');
  });
  const stateFile = join(dirname(resolveSessionStorage(fixture.root,
    'session-child').databasePath), 'mount-state.json');
  chmodSync(stateFile, 0o444);
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    assert.equal(kinds(journal, 'fork-state-dropped')
      .some(line => line['typedPruneRequest'] === true), false,
    'a clear that returned false is never counted as dropped');
    const failed = kinds(journal, 'fork-clear-failed')
      .find(line => line['fact'] === 'typedPruneRequest');
    assert.notEqual(failed, undefined, 'the failed clear is named');
    assert.equal(failed?.['file'], 'mount-state.json', 'the line names the file that refused');
    assert.equal(kinds(journal, 'install-boundary').length, 0,
      'the child identity is withheld while the parent request remains');

    chmodSync(stateFile, 0o666);
    await second.runStep(fixture.child, { turn: 2, step: 1 });
    assert.equal(kinds(journal, 'fork-state-dropped')
      .find(line => line['typedPruneRequest'] === true)?.['typedPruneRequest'], true,
    'the retry drops the request it could not clear before');
    assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
      'the install identity lands only after the request is gone');
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as
      { readonly typedPruneRequest?: unknown };
    assert.equal(state.typedPruneRequest, undefined, 'the request is gone from the file');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await second.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-1037: a retry leaves the child\'s own typed request that shares the parent\'s seq',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      assert.equal(writeTypedPruneRequest(resolveSessionStorage(root, 'session-parent'),
        { seq: 11 }, () => {}, 'session-parent'), true);
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const stateFile = join(dirname(childTarget.databasePath), 'mount-state.json');
    chmodSync(stateFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    try {
      await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'fork-clear-failed')
        .some(line => line['fact'] === 'typedPruneRequest'), true,
      'the mount-time clear failed on the read-only file');
      chmodSync(stateFile, 0o666);
      second.requestPrune(fixture.child.id, 11);
      assert.equal(readTypedPruneRequest(childTarget)?.seq, 11,
        'the child\'s own request replaced the parent\'s copy');
      const beforeRetry = journal.length;
      await second.runTurnEnd(fixture.child, 2);
      const retryLines = journal.slice(beforeRetry);
      assert.equal(retryLines.some(line => line.kind === 'fork-state-dropped'
        && line['typedPruneRequest'] === true), false,
      'the child\'s request is never counted as the parent\'s dropped request');
      assert.equal(retryLines.some(line => line.kind === 'fork-clear-failed'
        && line['fact'] === 'typedPruneRequest'), false,
      'the child\'s request is not a failed clear either');
      assert.equal(readTypedPruneRequest(childTarget)?.seq, 11,
        'the child\'s durable request survives the retry');
      assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
        'the identity lands once the parent\'s request is no longer the one held');
    } finally {
      try { chmodSync(stateFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-1074: a fork keeps the typed /cremate the child wrote before its first mount',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      assert.equal(writeTypedPruneRequest(resolveSessionStorage(root, 'session-parent'),
        { seq: 3 }, () => {}, 'session-parent'), true);
    });
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    const restartJournal: JournalLine[] = [];
    const third = mountOn(fixture.root, restartJournal);
    try {
      fixture.child.on((live, event) => second.observe(live, event));
      const seq = fixture.child.seq;
      requestPrune(fixture.child, 2);
      assert.equal(readTypedPruneRequest(
        resolveSessionStorage(fixture.root, 'session-child'))?.seq, seq,
        'the child\'s own request is written before the mount opens');

      await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'fork-state-dropped')
        .some(line => line['typedPruneRequest'] === true), false,
        'the child\'s own request is never counted as the parent\'s dropped fact');
      const kept = readTypedPruneRequest(resolveSessionStorage(fixture.root, 'session-child'));
      assert.equal(kept?.seq, seq, 'the child\'s request survives its fork clear');
      assert.equal(kept?.owner, 'session-child',
        'the kept record still names the session that wrote it');
      assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
        'the clear completed, so the child identity lands');
      await second.close();

      await third.sessionFor(fixture.child.id, fixture.child);
      const restored = kinds(restartJournal, 'prune-requested')
        .find(line => line['restored'] === true);
      assert.notEqual(restored, undefined, 'the child\'s own request is replayed');
      assert.equal(restored?.['seq'], seq, 'the replay names the child\'s message');
    } finally {
      await second.close();
      await third.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-456: a failed append clear is never claimed dropped and a child never replays it',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      writePendingAppends(resolveSessionStorage(root, 'session-parent'),
        [{ recordId: 'parent-append',
          bytesBase64: Buffer.from('parent record').toString('base64') }], () => {}, 'session-parent');
    });
    const roundFile = join(dirname(resolveSessionStorage(fixture.root, 'session-child').databasePath),
      'prune-round.json');
    chmodSync(roundFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    const restartJournal: JournalLine[] = [];
    const third = mountOn(fixture.root, restartJournal);
    try {
      await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'fork-state-dropped').length, 0,
        'a clear that returned false is never counted as dropped');
      const failed = kinds(journal, 'fork-clear-failed');
      const appendFailure = failed.find(line => line['fact'] === 'appends');
      assert.notEqual(appendFailure, undefined, 'the failed clear is named');
      assert.equal(appendFailure?.['file'], 'prune-round.json', 'the line names the file that refused');
      assert.equal(appendFailure?.['count'], 1, 'and how many copies remain');
      assert.equal(kinds(journal, 'install-boundary').length, 0,
        'the child identity is withheld while the parent fact remains');

      chmodSync(roundFile, 0o666);
      await second.runStep(fixture.child, { turn: 2, step: 1 });
      assert.equal(kinds(journal, 'fork-state-dropped').at(-1)?.['appends'], 1,
        'the retry drops the append it could not clear before');
      assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
        'the install identity lands only after the fact is gone');
      await second.close();

      await third.sessionFor(fixture.child.id, fixture.child);
      await third.runStep(fixture.child, { turn: 2, step: 1 });
      assert.equal(readPendingAppends(resolveSessionStorage(fixture.root, fixture.child.id)).length, 0,
        'the parent append is never replayed into the child');
    } finally {
      try { chmodSync(roundFile, 0o666); } catch {  }
      await second.close();
      await third.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-1058: a re-fork that still owes the clear replays none of the parent\'s appends',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      writePendingAppends(resolveSessionStorage(root, 'session-parent'),
        [{ recordId: 'parent-append',
          bytesBase64: Buffer.from('parent record').toString('base64') }], () => {}, 'session-parent');
    });
    const roundFile = join(dirname(resolveSessionStorage(fixture.root, 'session-child').databasePath),
      'prune-round.json');
    chmodSync(roundFile, 0o444);
    const mountJournal: JournalLine[] = [];
    const firstChild = mountOn(fixture.root, mountJournal);
    try {
      await firstChild.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(mountJournal, 'fork-clear-failed')
        .some(line => line['fact'] === 'appends'), true,
      'the mount-time clear failed and left the parent append on the copy');
    } finally {
      try { chmodSync(roundFile, 0o666); } catch {  }
      await firstChild.close();
    }
    chmodSync(roundFile, 0o444);

    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    const childAgain = inheritedSession('session-child', fixture.parent);
    try {
      await second.sessionFor(childAgain.id, childAgain);
      assert.equal(kinds(journal, 'fork-clear-pending').length, 1,
        'the re-fork still owes the parent clear');
      await second.runStep(childAgain, { turn: 2, step: 1 });
      assert.equal(second.sessions.get(childAgain.id)?.pendingAppends.length, 0,
        'no replay request was queued');
      assert.equal(readPendingAppends(resolveSessionStorage(fixture.root, childAgain.id)).length, 1,
        'the parent record is still on disk, untouched');

      chmodSync(roundFile, 0o666);
      await second.runStep(childAgain, { turn: 2, step: 2 });
      assert.equal(kinds(journal, 'fork-state-dropped').at(-1)?.['appends'], 1,
        'the retry drops the append it could not clear before');
      assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
        'the install identity lands only after the fact is gone');
      assert.equal(second.sessions.get(childAgain.id)?.pendingAppends.length, 0,
        'no parent record is queued after the clear');
    } finally {
      try { chmodSync(roundFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-456: a failed forget clear is not applied to the child',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture((root) => {
    writePendingForgets(resolveSessionStorage(root, 'session-parent'),
      [{ eventId: 'parent-forget', unitId: 'unit-parent', source: 'parent.txt', label: null,
        ranges: [{ startLine: 1, endLineInclusive: 2 }] }], () => {}, 'session-parent');
  });
  const stateFile = join(dirname(resolveSessionStorage(fixture.root, 'session-child').databasePath),
    'mount-state.json');
  chmodSync(stateFile, 0o444);
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    assert.equal(kinds(journal, 'fork-state-dropped')
      .every(line => (line['forgets'] ?? 0) === 0), true,
    'the failed forget clear is not claimed dropped');
    const failed = kinds(journal, 'fork-clear-failed');
    const forgetFailure = failed.find(line => line['fact'] === 'forgets');
    assert.notEqual(forgetFailure, undefined, 'the failed clear is named');
    assert.equal(forgetFailure?.['file'], 'mount-state.json');
    assert.equal(forgetFailure?.['count'], 1);
    await second.runStep(fixture.child, { turn: 2, step: 1 });
    assert.equal(kinds(journal, 'forget').length, 0, 'no inherited forget is applied to the child');
    assert.equal(kinds(journal, 'forget-recovered').length, 0,
      'no inherited forget is re-queued in the child');
  } finally {
    try { chmodSync(stateFile, 0o666); } catch {  }
    await second.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-457: a fork resets the parent round and first-ask flag and carries its latch',
  { timeout: 20000 }, async () => {
  const fixture = await forkedFixture((root) => {
    const parentTarget = resolveSessionStorage(root, 'session-parent');
    writePruneRound(parentTarget, 3, () => {}, 'session-parent',
      { lastFireUsage: 100, belowSinceFire: true, baselinePending: false });
    writeTableAskFired(parentTarget, true, () => {}, 'session-parent');
  });
  const childTarget = resolveSessionStorage(fixture.root, 'session-child');
  const parentTarget = resolveSessionStorage(fixture.root, 'session-parent');
  const roundFile = (target: typeof childTarget): string =>
    join(dirname(target.databasePath), 'prune-round.json');
  const journal: JournalLine[] = [];
  const llm = fakeLlm();
  const second = mountOn(fixture.root, journal, { llm });
  const parentJournal: JournalLine[] = [];
  const fourth = mountOn(fixture.root, parentJournal);
  const firstPrefix = PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT.slice(0,
    PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT.indexOf(PRUNE_ASK_JSONL_20_SLOT));
  const lastText = (options: DshLlmStreamOptions): string => {
    const last = options.messages[options.messages.length - 1] as {
      readonly content?: readonly { readonly text?: string }[] } | undefined;
    return (last?.content ?? []).map(block => block.text ?? '').join('');
  };
  try {
    const entry = await second.sessionFor(fixture.child.id, fixture.child);
    assert.equal(entry.tableAskFired, false, 'and no table-ask history');
    assert.equal(readPruneRound(childTarget), 0,
      'the child\'s round file carries none of the parent\'s round');
    assert.equal(readTableAskFired(childTarget), false,
      'and none of the parent\'s first-ask history');
    const carried = readPruneTriggerState(childTarget);
    assert.deepEqual(
      { lastFireUsage: carried?.lastFireUsage, belowSinceFire: carried?.belowSinceFire },
      { lastFireUsage: 100, belowSinceFire: true },
      'the child starts from the parent\'s baseline, never from zero');
    assert.equal(readPruneRound(parentTarget), 3, 'the parent keeps its round');
    assert.notEqual(readPruneTriggerState(parentTarget), null, 'the parent keeps its latch');
    assert.equal(readTableAskFired(parentTarget), true,
      'the parent keeps its table-ask history');
    const dropped = kinds(journal, 'fork-state-dropped').at(-1);
    assert.equal(dropped?.['round'], 3, 'the drop line names the dropped round');
    assert.notEqual(dropped?.['latch'], true, 'the latch is not a drop (ISSUE-1349)');
    assert.equal(dropped?.['latchCarried'], true, 'and the line says it was carried');
    assert.equal(dropped?.['tableAskFired'], true, 'and the table-ask flag');

    second.observeWire({ sessionId: fixture.child.id, provider: ROUTE.provider,
      model: ROUTE.model, ...MAIN_WIRE });
    fixture.child.on((live, event) => second.observe(live, event));
    step(fixture.child, 2, 'c2', oversizedBody('CHILD'));
    requestPrune(fixture.child, 2);
    await second.runStep(fixture.child, { turn: 2, step: 2 });
    assert.ok(llm.calls.length >= 1, 'the child\'s first table ask left the seam');
    assert.equal(lastText(llm.calls[0] as DshLlmStreamOptions).slice(0, firstPrefix.length),
      firstPrefix, 'the child states the first-ask share line, not the parent\'s later one');
    await second.close();

    const parentAgain = inheritedSession('session-parent', fixture.parent);
    const parentEntry = await fourth.sessionFor(parentAgain.id, parentAgain);
    assert.equal(parentEntry.pruneRounds, 3, 'the parent restart resumes its own round');
    assert.equal(kinds(parentJournal, 'prune-trigger-resumed').length, 1,
      'and its own latch');
  } finally {
    await second.close();
    await fourth.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-994: a fork clears the parent\'s kept units from the copied file',
  { timeout: 20000 }, async () => {
  const keptRow = {
    unitId: 'unit:sha256:' + 'e'.repeat(64),
    nodeId: 'dsh:session-parent:result:c1',
    kind: 'tool-result' as const,
  };
  const fixture = await forkedFixture((root) => {
    const parentTarget = resolveSessionStorage(root, 'session-parent');
    writePruneRound(parentTarget, 3, () => {}, 'session-parent',
      { lastFireUsage: 100, belowSinceFire: true, baselinePending: false },
      undefined, [keptRow]);
  });
  const childTarget = resolveSessionStorage(fixture.root, 'session-child');
  const parentTarget = resolveSessionStorage(fixture.root, 'session-parent');
  const roundFile = (target: typeof childTarget): string =>
    join(dirname(target.databasePath), 'prune-round.json');
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  const third = mountOn(fixture.root, []);
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    const childFile = JSON.parse(readFileSync(roundFile(childTarget), 'utf8')) as {
      readonly keptUnits?: unknown;
    };
    assert.equal(childFile.keptUnits, undefined,
      'the child\'s copied file carries none of the parent\'s keeps');
    const dropped = kinds(journal, 'fork-state-dropped').at(-1);
    assert.equal(dropped?.['keptUnits'], 1, 'the cleared keep rows are counted');
    assert.deepEqual(readKeptUnits(parentTarget), [keptRow],
      'the parent keeps its own rows');

    const childAgain = inheritedSession('session-child', fixture.parent);
    const entry = await third.sessionFor(childAgain.id, childAgain);
    assert.equal(entry.keptUnits.size, 0, 'the child restart starts with no keeps');
    const restartedFile = JSON.parse(readFileSync(roundFile(childTarget), 'utf8')) as {
      readonly keptUnits?: unknown;
    };
    assert.equal(restartedFile.keptUnits, undefined);
  } finally {
    await second.close();
    await third.close();
    cleanup(fixture.dir);
  }
});

test('ISSUE-1349: a fork with no parent state notes its baseline at its first reading',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture();
    rmSync(dirname(resolveSessionStorage(fixture.root, 'session-child').databasePath),
      { recursive: true, force: true });
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    try {
      const entry = await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'install-boundary')[0]?.['state'], 'inherited',
        'with no copied folder the mount sees an inherited surface, not a fork');
      assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, null,
        'so its latch starts with no baseline, as any new session does');
      const first = entry.pruneTrigger.observeTier(150_000);
      assert.deepEqual({ fired: first.fired, reason: first.reason },
        { fired: false, reason: 'baseline' },
        'the first reading is the baseline, not a fire at the bar');
      assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 150_000,
        'and it is stored as that baseline');
    } finally {
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-1349: a fork carries the parent\'s per-session policy',
  { timeout: 20000 }, async () => {
  const store = new SessionPolicyStore();
  const parentPolicy = { t1TriggerRatio: 0.35, stopAutoTriggerNearCompaction: false };
  const fixture = await forkedFixture((root) => {
    store.write(root, 'session-parent', parentPolicy);
  });
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    assert.deepEqual(second.readSessionPolicy(fixture.child.id), parentPolicy,
      'the child reads the parent\'s popover settings, as they stood at the fork');
    assert.deepEqual(store.read(fixture.root, 'session-child'), parentPolicy,
      'and the child\'s own policy.json holds them');
    assert.deepEqual(store.read(fixture.root, 'session-parent'), parentPolicy,
      'the parent\'s file is untouched');
    assert.equal(kinds(journal, 'fork-state-dropped')
      .some(line => Object.keys(line).includes('policy')), false,
      'the fork clear never names the policy');
  } finally {
    await second.close();
    cleanup(fixture.dir);
  }
});

test('S-4 / ISSUE-1379: a fork keeps the inherited values that fit the child window, resets only the rest',
  { timeout: 20000 }, async () => {
  const store = new SessionPolicyStore();
  const parentPolicy = {
    t1TriggerRatio: 0.35, t2PostPassRatio: 0.4, stopAutoTriggerNearCompaction: false,
    pruneThresholdTokens: 300_000,
  };
  const fixture = await forkedFixture((root) => {
    store.write(root, 'session-parent', parentPolicy);
  });
  const journal: JournalLine[] = [];
  const second = mountOn(fixture.root, journal);
  try {
    await second.sessionFor(fixture.child.id, fixture.child);
    await second.runStep(fixture.child, { turn: 2, step: 1 });
    const kept = {
      t1TriggerRatio: 0.35, t2PostPassRatio: 0.4, stopAutoTriggerNearCompaction: false,
    };
    assert.deepEqual(second.readSessionPolicy(fixture.child.id), kept,
      'the inherited share and switch stay; only the bar above 200,000 reset');
    assert.deepEqual(store.read(fixture.root, 'session-child'), kept,
      'the child\'s own file is rewritten without that one field');
    assert.deepEqual(store.read(fixture.root, 'session-parent'), parentPolicy,
      'the parent\'s file is untouched: its window still allows the bar');
    assert.equal(second.sessions.get(fixture.child.id)?.pruneTrigger.threshold, 70_000,
      'the kept 35% share runs against the child window');
    const words = second.settingsResetsFor(fixture.child.id, true);
    assert.equal(words.length, 1, 'one reset is named');
    assert.match(words[0] ?? '', /above the context window 200000/u);
    assert.deepEqual(second.settingsResetsFor(fixture.child.id, true), [],
      'the first popover open consumes the words');
  } finally {
    await second.close();
    cleanup(fixture.dir);
  }
});
test('ISSUE-994: a retried fork clear drops the parent keep and keeps the child\'s',
  { timeout: 20000 }, async () => {
    const parentKept = {
      unitId: 'unit:sha256:' + 'e'.repeat(64),
      nodeId: 'dsh:session-parent:result:c1',
      kind: 'tool-result' as const,
    };
    const childKept = {
      unitId: 'unit:sha256:' + 'f'.repeat(64),
      nodeId: 'dsh:session-child:result:c2',
      kind: 'tool-result' as const,
    };
    const fixture = await forkedFixture((root) => {
      const parentTarget = resolveSessionStorage(root, 'session-parent');
      writePruneRound(parentTarget, 3, () => {}, 'session-parent',
        { lastFireUsage: 100, belowSinceFire: true, baselinePending: false },
        undefined, [parentKept]);
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const roundFile = join(dirname(childTarget.databasePath), 'prune-round.json');
    chmodSync(roundFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    try {
      await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'install-boundary').length, 0,
        'the identity is withheld while the parent keep remains');
      assert.equal(kinds(journal, 'fork-clear-failed')
        .find(line => line['fact'] === 'keptUnits')?.['count'], 1,
      'the failed keep clear is named');
      const copied = JSON.parse(readFileSync(roundFile, 'utf8')) as {
        readonly keptUnits?: readonly unknown[];
      };
      assert.deepEqual(copied.keptUnits, [parentKept],
        'the parent rows still stand in the child copy before the retry');

      chmodSync(roundFile, 0o666);
      writePruneRound(childTarget, 3, () => {}, 'session-child',
        { lastFireUsage: 100, belowSinceFire: true, baselinePending: false },
        undefined, [parentKept, childKept]);
      const before = journal.length;
      await second.runStep(fixture.child, { turn: 2, step: 1 });
      const retried = journal.slice(before);
      const dropped = kinds(retried, 'fork-state-dropped').at(-1);
      assert.equal(dropped?.['keptUnits'], 1,
        'the retry drops exactly the parent keep row');
      const cleared = JSON.parse(readFileSync(roundFile, 'utf8')) as {
        readonly keptUnits?: readonly unknown[];
      };
      assert.deepEqual(cleared.keptUnits, [childKept],
        'the re-forked child copy carries the child keep and none of the parent\'s');
      assert.deepEqual(readKeptUnits(childTarget), [childKept]);
      assert.equal(kinds(retried, 'install-boundary').at(-1)?.['state'], 'fork',
        'the identity lands once the parent keep is gone');
    } finally {
      try { chmodSync(roundFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-459: a parent prepared row sits under the parent id and never blocks the child',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture(() => {  });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const intentId = 'inherited-intent';
    const sha = 'a'.repeat(64);
    const raw = new DatabaseSync(childTarget.databasePath);
    try {
      const next = raw.prepare(
        'SELECT COALESCE(MAX(sequence), 0) + 1 AS seq FROM ledger_events').get() as { seq: number };
      raw.prepare('INSERT INTO applications VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        intentId, 'session-parent', 'event-fork', 'rev-0', 'entry', sha,
        JSON.stringify({ archives: [], appendRecords: [], sealedEpisodeIds: [] }), 1);
      raw.prepare('INSERT INTO ledger_events VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        next.seq, `engine-prepared:${intentId}`, 'session-parent', intentId, 'prepared', 1,
        JSON.stringify({ kind: 'prepared', sessionId: 'session-parent',
          eventKey: `engine-prepared:${intentId}`, atMs: 1, intentId, applicationSha256: sha }));
    } finally { raw.close(); }

    const journal: JournalLine[] = [];
    const mount = mountOn(fixture.root, journal);
    try {
      const entry = await mount.sessionFor(fixture.child.id, fixture.child);
      const childRows: unknown[] = [];
      for await (const row of entry.ledger.events(fixture.child.id)) childRows.push(row);
      assert.equal(childRows.length, 0, 'the child\'s own view of the copied ledger is empty');
      const parentRows: { readonly event: { readonly kind: string; readonly ok?: boolean } }[] = [];
      for await (const row of entry.ledger.events('session-parent')) parentRows.push(row);
      const parentKinds = parentRows.map(row => row.event.kind);
      assert.equal(parentRows.at(-1)?.event.kind, 'prepared',
        'the planted parent row sits under the parent id, newest last');
      assert.equal(parentKinds.filter(kind => kind === 'prepared').length, 1,
        'and it is the only prepared row in the copy');

      const parentCount = parentRows.length;
      await mount.runStep(fixture.child, { turn: 2, step: 1 });
      const parentAfter: { readonly event: { readonly kind: string } }[] = [];
      for await (const row of entry.ledger.events('session-parent')) parentAfter.push(row);
      assert.equal(parentAfter.length, parentCount,
        'the child writes nothing under the parent id');
      assert.notEqual(kinds(journal, 'at-rest').at(-1)?.['status'], 'recovery-pending',
        'the parent row never blocks the child');
    } finally {
      await mount.close();
    }

    const after = new DatabaseSync(childTarget.databasePath);
    try {
      const rows = after.prepare('SELECT kind FROM ledger_events WHERE intent_id = ?')
        .all(intentId) as { readonly kind: string }[];
      assert.deepEqual(rows.map(row => row.kind), ['prepared'],
        'the child never abandons or applies the parent\'s intent');
    } finally {
      after.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-475: a fork retry keeps the round and forget the child wrote',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      const parentTarget = resolveSessionStorage(root, 'session-parent');
      writePendingForgets(parentTarget, [{ eventId: 'parent-forget', unitId: 'unit-parent',
        source: 'parent.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 2 }] }],
      () => {}, 'session-parent');
      writePruneRound(parentTarget, 3, () => {}, 'session-parent',
        { lastFireUsage: 100, belowSinceFire: true, baselinePending: false });
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const stateFile = join(dirname(childTarget.databasePath), 'mount-state.json');
    chmodSync(stateFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    try {
      await second.sessionFor(fixture.child.id, fixture.child);
      assert.equal(kinds(journal, 'install-boundary').length, 0,
        'the identity is withheld while the parent forget remains');
      assert.notEqual(kinds(journal, 'fork-clear-failed')
        .find(line => line['fact'] === 'forgets'), undefined,
      'the failed parent forgot clear is named');

      chmodSync(stateFile, 0o666);
      writePruneRound(childTarget, 1, () => {}, 'session-child');
      writePendingForgets(childTarget, [{ eventId: 'child-forget', unitId: 'unit-child',
        source: 'child.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 1 }] }],
      () => {}, 'session-child');

      const before = journal.length;
      await second.runStep(fixture.child, { turn: 2, step: 1 });
      const retried = journal.slice(before);
      assert.equal(kinds(retried, 'fork-clear-failed').length, 0,
        'the retry names no child-written fact as the parent\'s');
      assert.deepEqual(kinds(retried, 'fork-state-dropped').map(line => line['forgets'] ?? 0),
        [1], 'the retry drops the inherited forget and no child row');
      assert.equal(readPruneRound(childTarget), 1, 'the child round survives the retry');
      assert.deepEqual(readPendingForgets(childTarget).map(record => record.eventId),
        ['child-forget'], 'the accepted forget survives the retry');
      assert.equal(kinds(journal, 'install-boundary').at(-1)?.['state'], 'fork',
        'the identity lands once nothing of the parent\'s is owed');
    } finally {
      try { chmodSync(stateFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-475: a fork retry keeps a latch the child wrote over a bare parent round',
  { timeout: 20000 }, async () => {
    const fixture = await forkedFixture((root) => {
      const parentTarget = resolveSessionStorage(root, 'session-parent');
      writePendingForgets(parentTarget, [{ eventId: 'parent-forget', unitId: 'unit-parent',
        source: 'parent.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 2 }] }],
      () => {}, 'session-parent');
      writePruneRound(parentTarget, 3, () => {}, 'session-parent');
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const stateFile = join(dirname(childTarget.databasePath), 'mount-state.json');
    const roundFile = join(dirname(childTarget.databasePath), 'prune-round.json');
    chmodSync(stateFile, 0o444);
    chmodSync(roundFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal);
    const childLatch = { lastFireUsage: 5, belowSinceFire: true, baselinePending: false };
    try {
      await second.sessionFor(fixture.child.id, fixture.child);
      assert.notEqual(kinds(journal, 'fork-clear-failed')
        .find(line => line['fact'] === 'round'), undefined,
      'the failed parent round clear is named');

      chmodSync(stateFile, 0o666);
      chmodSync(roundFile, 0o666);
      writePruneRound(childTarget, 3, () => {}, 'session-child', childLatch);

      const before = journal.length;
      await second.runStep(fixture.child, { turn: 2, step: 1 });
      assert.equal(kinds(journal.slice(before), 'fork-clear-failed').length, 0,
        'the retry clears the parent facts and names none');
      assert.equal(readPruneRound(childTarget), 0, 'the parent round is still reset');
      assert.deepEqual(readPruneTriggerState(childTarget), childLatch,
        'the latch the child wrote survives the retry');
    } finally {
      try { chmodSync(stateFile, 0o666); } catch {  }
      try { chmodSync(roundFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-1375: the subagent override reads the parent settings against the child window',
  { timeout: 20000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cremator-subagent-settings-'));
    const root = join(dir, 'root');
    let mount: ReturnType<typeof createRacoonsMount> | undefined;
    try {
      const store = new SessionPolicyStore();
      store.write(root, 'parent', { t1TriggerRatio: 0.1 });
      store.write(root, 'child', { t1TriggerRatio: 0.6 });
      let settings = {
        differentiateModels: true, subagentsInheritParent: true,
        models: {} as Record<string, never>,
      };
      mount = createRacoonsMount({
        config: resolvePluginConfig({ crematorStorageRoot: root, floorBytes: 64,
          barBytes: 64, contextWindowTokens: 200_000 }),
        storage: resolveStorage({ root }, root),
        llm: fakeLlm() as never,
        judgeRoute: ROUTE,
        readModelSettings: () => settings,
        subagentParentOf: id => (id === 'child' ? 'parent' : null),
      });
      const child = fakeSession('child');
      step(child, 1, 'read-1', oversizedBody('a'));
      await mount.runStep(child, { turn: 1, step: 1 });
      assert.equal(mount.sessions.get('child')?.pruneTrigger.threshold, 20_000,
        'on: the parent file answers, against the child window');
      settings = { ...settings, subagentsInheritParent: false };
      step(child, 2, 'read-2', oversizedBody('b'));
      await mount.runStep(child, { turn: 2, step: 1 });
      assert.equal(mount.sessions.get('child')?.pruneTrigger.threshold, 120_000,
        'off: the child file answers');
    } finally {
      await mount?.close();
      cleanup(dir);
    }
  });
test('ISSUE-1375: a refused T1 size drops alone, the off switch stays in force and the row is named once',
  { timeout: 20000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cremator-refused-size-'));
    const root = join(dir, 'root');
    let mount: ReturnType<typeof createRacoonsMount> | undefined;
    try {
      const events: string[] = [];
      const settings = { differentiateModels: true, subagentsInheritParent: false,
        models: { 'p/m': { enabled: false, t1Tokens: 300_000 } } };
      mount = createRacoonsMount({
        config: resolvePluginConfig({ crematorStorageRoot: root, floorBytes: 64,
          barBytes: 64, contextWindowTokens: 200_000 }),
        storage: resolveStorage({ root }, root),
        llm: fakeLlm() as never,
        judgeRoute: ROUTE,
        journal: record => events.push(record.kind),
        readDefaults: () => ({ t1TriggerRatio: 0.2 }),
        readModelSettings: () => settings,
      });
      const session = fakeSession('refused');
      step(session, 1, 'read-1', oversizedBody('a'));
      await mount.runStep(session, { turn: 1, step: 1 });
      step(session, 2, 'read-2', oversizedBody('b'));
      await mount.runStep(session, { turn: 2, step: 1 });
      assert.equal(mount.sessions.get('refused')?.pruneTrigger.autoEnabled, false,
        'the off switch is still in force after the refused size');
      assert.equal(mount.sessions.get('refused')?.pruneTrigger.threshold, 40_000,
        'the refused size falls to the next layer');
      assert.equal(events.filter(kind => kind === 'model-settings-refused').length, 1,
        'named once per session, not once per step');
    } finally {
      await mount?.close();
      cleanup(dir);
    }
  });

test('ISSUE-1375: a dsh fork is untouched by the subagent override',
  { timeout: 20000 }, async () => {
    let settings = {
      differentiateModels: true, subagentsInheritParent: true,
      models: { 'p/m': { t1Percent: 15 } },
    };
    const fixture = await forkedFixture((root) => {
      new SessionPolicyStore().write(root, 'session-parent',
        { t1TriggerRatio: 0.1, enabled: false });
    });
    const journal: JournalLine[] = [];
    const second = createRacoonsMount({
      config: resolvePluginConfig({ crematorStorageRoot: fixture.root, floorBytes: 64,
        barBytes: 64, contextWindowTokens: 200_000 }),
      storage: resolveStorage({ root: fixture.root }, fixture.root),
      journal: (record => journal.push(record as unknown as JournalLine)) as RacoonsJournalSink,
      llm: fakeLlm() as never,
      judgeRoute: ROUTE,
      readModelSettings: () => settings,
      subagentParentOf: () => null,
    });
    try {
      const { parent, child } = fixture;
      new SessionPolicyStore().write(fixture.root, child.id, { t1TriggerRatio: 0.6 });
      parent.on((live, event) => second.observe(live, event));
      await second.sessionFor(parent.id, parent);
      step(parent, 2, 'p2', oversizedBody('PARENT'));
      await second.runStep(parent, { turn: 2, step: 1 });
      const parentTrigger = second.sessions.get(parent.id)?.pruneTrigger;
      assert.equal(second.sessions.get(parent.id)?.windowModel, ROUTE.model,
        'the parent is live in the mount, on the fork\'s model');
      assert.equal(parentTrigger?.threshold, 20_000, 'with its own file: 10% of 200,000');
      assert.equal(parentTrigger?.autoEnabled, false, 'and its switch off');
      child.on((live, event) => second.observe(live, event));
      await second.sessionFor(child.id, child);
      const boundary = kinds(journal, 'install-boundary')
        .find((line) => line['sessionId'] === child.id);
      assert.equal(boundary?.['state'], 'fork', 'the child is a fork by name');
      assert.equal(boundary?.['parentSessionId'], parent.id, 'and the mount is given its parent');
      const forkNumbers = () => {
        const trigger = second.sessions.get(child.id)?.pruneTrigger;
        return { threshold: trigger?.threshold ?? null, autoEnabled: trigger?.autoEnabled ?? null };
      };
      step(child, 2, 'c2', oversizedBody('CHILD'));
      await second.runStep(child, { turn: 2, step: 1 });
      assert.deepEqual(forkNumbers(), { threshold: 120_000, autoEnabled: true },
        'override on: the fork reads its own file, never the parent\'s');
      settings = { ...settings, subagentsInheritParent: false };
      step(child, 3, 'c3', oversizedBody('CHILD'));
      await second.runStep(child, { turn: 3, step: 1 });
      assert.deepEqual(forkNumbers(), { threshold: 120_000, autoEnabled: true },
        'override off: the fork reads its own file');
    } finally {
      await second.close();
      cleanup(fixture.dir);
    }
  });
test('ISSUE-1377: an adopted fork latch is revalidated against the child\'s window and model',
  { timeout: 20000 }, async () => {
    const parentLatch: StoredTriggerState = { lastFireUsage: 50_000, belowSinceFire: true,
      baselinePending: false, windowTokens: 200_000, windowModel: 'm' };
    const fixture = await forkedFixture((root) => {
      const parentTarget = resolveSessionStorage(root, 'session-parent');
      writePendingForgets(parentTarget, [{ eventId: 'parent-forget', unitId: 'unit-parent',
        source: 'parent.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 2 }] }],
      () => {}, 'session-parent');
      writePruneRound(parentTarget, 3, () => {}, 'session-parent', parentLatch);
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const stateFile = join(dirname(childTarget.databasePath), 'mount-state.json');
    chmodSync(stateFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal,
      { pruneThresholdTokens: 40_000, hostRoute: true });
    const child: FakeSession = { ...inheritedSession('session-child', fixture.parent),
      requestHeader: () => ({ config: { provider: ROUTE.provider, model: 'm2' } }) };
    try {
      await second.sessionFor(child.id, child);
      const carried = readPruneTriggerState(childTarget);
      assert.deepEqual({ usage: carried?.lastFireUsage, window: carried?.windowTokens,
        model: carried?.windowModel }, { usage: 50_000, window: 200_000, model: 'm' },
      'the copied latch carries the parent\'s baseline and the pair it was measured under');
      assert.equal(kinds(journal, 'fork-state-dropped').at(-1)?.['latchCarried'], true,
        'the fork clear carries the latch and says so');

      chmodSync(stateFile, 0o666);
      const before = journal.length;
      await second.runStep(child, { turn: 2, step: 1 });
      assert.deepEqual(kinds(journal.slice(before), 'baseline-window-changed')
        .map(line => ({ sessionId: line['sessionId'], fromWindow: line['fromWindow'],
          toWindow: line['toWindow'], fromModel: line['fromModel'], toModel: line['toModel'] })),
      [{ sessionId: child.id, fromWindow: 200_000, toWindow: 200_000, fromModel: 'm',
        toModel: 'm2' }],
      'the adopted latch is revalidated against the child\'s model');
      const entry = second.sessions.get(child.id);
      assert.ok(entry !== undefined, 'the child has an entry');
      const cold = entry.pruneTrigger.snapshot();
      assert.deepEqual({ lastFireUsage: cold.lastFireUsage, baselinePending: cold.baselinePending },
        { lastFireUsage: null, baselinePending: true },
        'the parent\'s number is gone and the next reading is the cold baseline');
      const first = entry.pruneTrigger.observeTier(95_000);
      assert.deepEqual({ fired: first.fired, reason: first.reason },
        { fired: false, reason: 'baseline' },
        'the first 95,000 reading is the baseline, not a fire against the parent\'s number');
    } finally {
      try { chmodSync(stateFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });

test('ISSUE-1377: an adopted fork latch on the same window and model keeps the parent baseline',
  { timeout: 20000 }, async () => {
    const parentLatch: StoredTriggerState = { lastFireUsage: 50_000, belowSinceFire: true,
      baselinePending: false, windowTokens: 200_000, windowModel: 'm' };
    const fixture = await forkedFixture((root) => {
      const parentTarget = resolveSessionStorage(root, 'session-parent');
      writePendingForgets(parentTarget, [{ eventId: 'parent-forget', unitId: 'unit-parent',
        source: 'parent.txt', label: null, ranges: [{ startLine: 1, endLineInclusive: 2 }] }],
      () => {}, 'session-parent');
      writePruneRound(parentTarget, 3, () => {}, 'session-parent', parentLatch);
    });
    const childTarget = resolveSessionStorage(fixture.root, 'session-child');
    const stateFile = join(dirname(childTarget.databasePath), 'mount-state.json');
    chmodSync(stateFile, 0o444);
    const journal: JournalLine[] = [];
    const second = mountOn(fixture.root, journal,
      { pruneThresholdTokens: 40_000, hostRoute: true });
    const child = inheritedSession('session-child', fixture.parent);
    try {
      await second.sessionFor(child.id, child);
      assert.equal(kinds(journal, 'fork-state-dropped').at(-1)?.['latchCarried'], true,
        'the fork clear carries the latch and says so');

      chmodSync(stateFile, 0o666);
      const before = journal.length;
      await second.runStep(child, { turn: 2, step: 1 });
      assert.deepEqual(kinds(journal.slice(before), 'baseline-window-changed'), [],
        'the pair matches, so nothing is re-armed');
      const entry = second.sessions.get(child.id);
      assert.ok(entry !== undefined, 'the child has an entry');
      assert.equal(entry.pruneTrigger.snapshot().lastFireUsage, 50_000,
        'the parent\'s baseline survives the adoption');
      assert.equal(entry.pruneTrigger.observeTier(95_000).fired, true,
        'and the first 95,000 reading is judged against it, as before the fork');
    } finally {
      try { chmodSync(stateFile, 0o666); } catch {  }
      await second.close();
      cleanup(fixture.dir);
    }
  });
runSuite("test/fork-boundary.test.ts");

