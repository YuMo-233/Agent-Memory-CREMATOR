
import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshMountContext, DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import {
  RacoonsClosingError, createRacoonsMount, createRacoonsPlugin, resolvePluginConfig,
} from '../src/plugin.js';
import { resolveStorage } from '../src/storage.js';
import type { DshToolHost } from '../src/tools.js';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: [], contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    append(type: string, data: unknown) {
      const event: DshMountEvent = Object.freeze({ type, seq: log.length,
        data: Object.freeze(structuredClone(data)) });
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

function tick(ms = 25): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

type Line = { kind: string; [field: string]: unknown };

test('ISSUE-454: a mount with no tools service names the absent outcome', async () => {
  const lines: Line[] = [];
  const plugin = createRacoonsPlugin({ journal: (record) => lines.push(record),
    storage: { databasePath: ':memory:' } });
  await plugin.apply({
    logger: { warn: () => {} },
    on: () => () => {},
    effect: () => {},
  } as unknown as DshMountContext, {});

  const outcome = lines.filter((line) => line.kind === 'tool-registration');
  assert.equal(outcome.length, 1, 'the absent service is named once');
  assert.equal(outcome[0]?.['status'], 'absent');
  assert.equal(outcome[0]?.['registered'], 0, 'no tool is advertised');
  assert.deepEqual(outcome[0]?.['offered'], ['forget', 'necromancy'],
    'the offered inventory is still named');
  assert.equal(outcome[0]?.['reason'], 'no-tools-service');
  assert.equal(lines.filter((line) => line.kind === 'mounted').length, 1,
    'the apply completed and journaled its mounted line');
});

test('ISSUE-454: a successful registration is distinguishable from an absent service', async () => {
  const lines: Line[] = [];
  const registered: string[] = [];
  const injected: string[][] = [];
  const host = {
    register(tool: unknown): () => void {
      registered.push((tool as { readonly name: string }).name);
      return () => {};
    },
  } as unknown as DshToolHost;
  const plugin = createRacoonsPlugin({ journal: (record) => lines.push(record),
    storage: { databasePath: ':memory:' } });
  await plugin.apply({
    logger: { warn: () => {} },
    tools: host,
    on: () => () => {},
    effect: () => {},
    inject: (deps: readonly string[]) => { injected.push([...deps]); },
  } as unknown as DshMountContext, {});

  const outcome = lines.filter((line) => line.kind === 'tool-registration');
  assert.equal(outcome.length, 1);
  assert.equal(outcome[0]?.['status'], 'registered');
  assert.equal(outcome[0]?.['registered'], 2);
  assert.deepEqual(outcome[0]?.['offered'], ['forget', 'necromancy']);
  assert.equal(outcome[0]?.['withheld'], undefined, 'no tool is withheld');
  assert.equal(outcome[0]?.['reason'], undefined, 'an absent service is not claimed');
  assert.deepEqual(registered, ['forget', 'necromancy'],
    'the whole inventory reached the host registry');
  assert.equal(injected.some(deps => deps.includes('tools')), false,
    'an already available host registers immediately without a second subscription');
  assert.equal(lines.filter((line) => line.kind === 'tool-registration-error').length, 0,
    'a successful registration writes no error line');
});

test('ISSUE-1450: tools register when the optional service becomes available', async () => {
  const lines: Line[] = [];
  const toolCallbacks: ((ctx: DshMountContext) => unknown)[] = [];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const plugin = createRacoonsPlugin({ journal: record => lines.push(record),
    storage: { databasePath: ':memory:' } });
  const ctx = {
    logger: { warn: () => {} },
    on: () => () => {},
    effect: () => {},
    inject: (deps: readonly string[], callback: (ctx: DshMountContext) => unknown) => {
      if (deps.includes('tools')) toolCallbacks.push(callback);
    },
  } as unknown as DshMountContext;

  await plugin.apply(ctx, {});

  assert.equal(toolCallbacks.length, 1, 'the optional tools service has one waiting registration');
  assert.deepEqual(lines.filter(line => line.kind === 'tool-registration').map(line => line['status']),
    ['pending'], 'the mount records that registration is waiting');
  assert.equal(lines.filter(line => line.kind === 'mounted').length, 1,
    'the mount completes while the tools service is absent');

  const host = {
    register(tool: unknown): () => void {
      const name = (tool as { readonly name: string }).name;
      registered.push(name);
      return () => { unregistered.push(name); };
    },
  } as unknown as DshToolHost;
  const disposers: (() => void)[] = [];
  const scoped = {
    get: (name: string) => name === 'tools' ? host : undefined,
    effect: (register: () => (() => unknown) | void) => {
      const dispose = register();
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
    },
  } as unknown as DshMountContext;
  toolCallbacks[0]?.(scoped);

  assert.deepEqual(registered, ['forget', 'necromancy'],
    'both tools register when the service arrives');
  assert.deepEqual(lines.filter(line => line.kind === 'tool-registration').map(line => line['status']),
    ['pending', 'registered'], 'the journal records the completed registration');

  for (const dispose of disposers.reverse()) dispose();
  assert.deepEqual(unregistered, ['necromancy', 'forget'],
    'Cordis removes the registrations in reverse order');
});

test('ISSUE-443: a refusing tool host is a named, fail-open mount', async () => {
  const lines: Line[] = [];
  const warnings: string[] = [];
  const registered: string[] = [];
  const host = {
    register(tool: unknown): () => void {
      const named = tool as { readonly name: string };
      throw new Error(`the host refused ${named.name}`);
    },
  } as unknown as DshToolHost;
  const plugin = createRacoonsPlugin({
    journal: (record) => lines.push(record),
    storage: { databasePath: ':memory:' },
  });
  const ctx = {
    logger: { warn: (message: string) => { warnings.push(message); } },
    tools: host,
    on: () => () => {},
    effect: () => {},
  } as unknown as DshMountContext;

  await plugin.apply(ctx, {});

  const failed = lines.filter((line) => line.kind === 'tool-registration-error');
  assert.equal(failed.length, 1, 'exactly one named registration line');
  assert.equal(failed[0]?.['registered'], 0, 'the line states that no tool is advertised');
  assert.deepEqual(failed[0]?.['offered'], ['forget', 'necromancy'],
    'the line names the inventory the mount tried to advertise');
  assert.equal(failed[0]?.['allOrNothing'], true);
  assert.match(String(failed[0]?.['message']), /refused forget/u);
  assert.deepEqual(registered, [], 'no tool stayed registered');
  assert.equal(warnings.length, 1, 'the host logger still sees the failure');
  assert.equal(lines.filter((line) => line.kind === 'mounted').length, 1,
    'the apply completed and journaled its mounted line');
});

test('ISSUE-435: endSession drains an in-flight recall before closing the ledger', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  try {
    const session = fakeSession('session-435-end');
    const entry = await mount.sessionFor(session.id, session);

    let closes = 0;
    const closeLedger = entry.ledger.close.bind(entry.ledger);
    entry.ledger.close = async () => { closes += 1; await closeLedger(); };
    const started = gate();
    const release = gate();
    const readRecall = entry.ledger.recall.bind(entry.ledger);
    entry.ledger.recall = async (id, options) => {
      started.open();
      await release.promise;
      return readRecall(id, options);
    };

    let settledAt = -1;
    const work = mount.runToolWork(entry.sessionId,
      () => entry.adapter.recall(`recall:sha256:${'0'.repeat(64)}` as never))
      .finally(() => { settledAt = lines.length; });
    await started.promise;

    const ending = mount.endSession(session);
    await tick();
    assert.equal(mount.sessions.has(session.id), true,
      'the entry stays while the tool boundary is in flight');
    assert.equal(closes, 0, 'the ledger is not closed under the recall');

    release.open();
    await assert.rejects(work, (error: unknown) => !/closed/iu.test(String(error)),
      'the recall never fails because its ledger closed underneath it');
    await ending;

    assert.equal(mount.sessions.has(session.id), false, 'the entry is released afterwards');
    assert.equal(closes, 1, 'the ledger closes exactly once, after the recall');
    const evictedAt = lines.findIndex((line) => line.kind === 'session-evicted');
    assert.ok(evictedAt >= settledAt, '`session-evicted` is written after the recall settled');
  } finally {
    await mount.close();
  }
});

test('ISSUE-435: close() drains an in-flight forget before closing the ledger', async () => {
  const lines: Line[] = [];
  const mount = createRacoonsMount({ config: resolvePluginConfig({}),
    storage: resolveStorage(undefined), journal: (record) => lines.push(record) });
  const session = fakeSession('session-435-close');
  const entry = await mount.sessionFor(session.id, session);

  let closes = 0;
  const closeLedger = entry.ledger.close.bind(entry.ledger);
  entry.ledger.close = async () => { closes += 1; await closeLedger(); };
  const started = gate();
  const release = gate();
  const applyForget = entry.adapter.forget.bind(entry.adapter);
  entry.adapter.forget = async (request) => {
    started.open();
    await release.promise;
    return applyForget(request);
  };

  const work = mount.runToolWork(entry.sessionId,
    () => entry.adapter.forget({ path: 'big.txt' } as never));
  await started.promise;
  const closing = mount.close();
  await tick();

  assert.equal(mount.sessions.has(session.id), true, 'the entry stays during the drain');
  assert.equal(closes, 0, 'the ledger stays open for the in-flight forget');
  assert.throws(() => mount.runToolWork(session.id, async () => 0),
    (error: unknown) => error instanceof RacoonsClosingError,
    'a tool call that starts once close() began is refused by name');

  release.open();
  await work;
  await closing;
  assert.equal(closes, 1, 'the ledger closes exactly once, after the forget');
  assert.equal(lines.filter((line) => line.kind === 'session-evicted').length, 0,
    'close() is a shutdown: no end-of-session eviction is claimed before the tool settled');
});

test('ISSUE-435: a tool call after release refuses by name', async () => {
  const lines: Line[] = [];
  const tools = new Map<string, { execute(args: unknown): Promise<unknown> }>();
  const toolHost = {
    register(tool: unknown): () => void {
      const named = tool as { readonly name: string;
        execute(args: unknown): Promise<unknown> };
      tools.set(named.name, named);
      return () => { tools.delete(named.name); };
    },
  } as unknown as DshToolHost;
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const cleanups: unknown[] = [];
  const plugin = createRacoonsPlugin({ journal: (record) => lines.push(record),
    storage: { databasePath: ':memory:' } });
  await plugin.apply({
    logger: { warn: () => {} },
    tools: toolHost,
    on: (event: string, listener: (...args: never[]) => unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    effect: (run: () => unknown) => { cleanups.push(run()); },
  } as unknown as DshMountContext, {});
  try {
    const session = fakeSession('session-435-refuse');
    const off = session.on((current, event) => {
      const listener = listeners.get('session/event') as
        ((target: FakeSession, incoming: DshMountEvent) => void) | undefined;
      listener?.(current, event);
    });
    const preStep = listeners.get('agent/pre-step') as
      (payload: unknown, next: () => unknown) => Promise<unknown>;
    await preStep({ agent: { session }, messages: [], turn: 1, step: 1, signal: {} },
      async () => ({ kind: 'enter', messages: [] }));

    session.append('session/end', {});
    await tick(50);

    const forget = tools.get('forget');
    assert.ok(forget !== undefined, 'the forget tool stayed registered');
    assert.equal(tools.has('necromancy'), true,
      'the recall tool stays registered with no stored copy');
    await assert.rejects(forget.execute({ path: 'big.txt' }),
      (error: unknown) => (error as Error).name === 'CrematorToolSessionError',
      'a call after release refuses by its own name, not a driver error');
    off();
  } finally {
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') await (cleanup as () => unknown)();
    }
  }
});

test('ISSUE-984: a detached end whose release throws is logged, not left unhandled', async () => {
  const warnings: string[] = [];
  const mount = createRacoonsMount({
    config: resolvePluginConfig({}), storage: resolveStorage(undefined),
    warn: (message) => { warnings.push(message); },
    mainWire: {
      note: () => {}, last: () => null,
      evict: () => { throw new Error('the release threw'); },
      sessionIds: () => [],
    } as unknown as NonNullable<Parameters<typeof createRacoonsMount>[0]['mainWire']>,
  });
  try {
    const session = fakeSession('session-detached-end');
    await mount.sessionFor(session.id, session);
    await mount.endSession(session, 'agent/disposed');
    assert.equal(warnings.length, 1, 'the rejected release is logged once');
    assert.match(warnings[0] ?? '', /agent\/disposed[\s\S]*the release threw/u,
      'the log line names the reason and the error');
    assert.equal(mount.sessions.has(session.id), false, 'the entry left the map');
  } finally {
    await mount.close();
  }
});

runSuite("test/tool-lifecycle.test.ts");

