import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshMountContext, DshMountSession } from '../src/plugin.js';
import { createRacoonsPlugin, resolveSessionStorage } from '../src/plugin.js';
import { CREMATE_MESSAGE_SOURCE, CREMATE_TURN_TEXT } from '../src/cremate-command.js';
import { writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';

type PreStep = (payload: unknown, next: () => unknown) => Promise<unknown>;

interface ListenerHost {
  readonly ctx: DshMountContext;
  readonly listeners: Map<string, PreStep>;
  close(): Promise<void>;
}

function listenerHost(): ListenerHost {
  const cleanups: (() => unknown)[] = [];
  const listeners = new Map<string, PreStep>();
  const ctx = {
    logger: { warn: () => {} },
    on: (event: string, listener: unknown) => {
      listeners.set(event, listener as PreStep);
      return () => { listeners.delete(event); };
    },
    effect: (register: () => unknown) => {
      const disposer = register();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
    commands: { register: () => () => {} },
  } as unknown as DshMountContext;
  return {
    ctx,
    listeners,
    close: async () => {
      for (const disposer of [...cleanups].reverse()) await disposer();
      cleanups.length = 0;
    },
  };
}

function preStepOf(host: ListenerHost): PreStep {
  const listener = host.listeners.get('agent/pre-step');
  assert.ok(listener !== undefined, 'the pre-step listener is registered');
  return listener;
}

const MARKER = {
  id: 'cremator-cremate-marker-1',
  role: 'user',
  content: [{ type: 'text', text: CREMATE_TURN_TEXT }],
  source: { kind: CREMATE_MESSAGE_SOURCE },
};

const USER_MESSAGE = {
  id: 'user-message-1',
  role: 'user',
  content: [{ type: 'text', text: 'continue from here' }],
  source: { kind: 'user' },
};

function openRebuildRow(root: string, sessionId: string): void {
  const begin: RebuildBeginRecord = {
    sessionId, boundarySeq: 0, lastSeq: 0,
    shadowedSeqs: [], intentId: 'intent-535', removals: [], rows: [], openedAtMs: 1,
  };
  assert.ok(writeRebuildBegin(resolveSessionStorage(root, sessionId), sessionId, begin,
    () => {}), 'the open rebuild row stands before the marker step');
}

test('ISSUE-535: a user message claimed with the marker runs after the reject', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-restore-claimed-'));
  const root = join(dir, 'racoons');
  const host = listenerHost();
  try {
    await createRacoonsPlugin({ storage: { root }, journal: () => {} }).apply(host.ctx, {});
    const sessionId = 'session-535-with-user';
    const session = { id: sessionId, seq: 0 } as unknown as DshMountSession;
    openRebuildRow(root, sessionId);

    const followups: unknown[] = [];
    const sent: { message: unknown; target: string; wakeup: boolean }[] = [];
    let releaseIdle = (): void => {};
    const idle = new Promise<void>((resolve) => { releaseIdle = resolve; });
    let idleCalls = 0;
    const agent = {
      session,
      whenIdle: () => { idleCalls += 1; return idle; },
      followup: (message: unknown) => { followups.push(message); },
      send: (message: unknown, target: string, wakeup: boolean) => {
        sent.push({ message, target, wakeup });
      },
      inbox: { prepend: () => { throw new Error('the prepend fallback must not run here'); } },
    };
    const before = session.seq;
    const result = await preStepOf(host)({
      agent, messages: [USER_MESSAGE, MARKER], turn: 1, step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }));
    assert.deepEqual(result, { kind: 'reject' }, 'the marker step is rejected');
    assert.equal(session.seq, before, 'the rejected step appended nothing');
    assert.equal(idleCalls, 1, 'the restore waits for the agent to go idle');
    assert.deepEqual(followups, [],
      'the rejected step is not held open while the turn closes');
    assert.deepEqual(sent, [], 'no plain queue insert is used when a turn seam exists');

    releaseIdle();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.deepEqual(followups, [USER_MESSAGE],
      'the user message opens its own follow-up turn');
    assert.deepEqual(sent, [], 'the marker is not re-queued either way');
    assert.equal(followups.length, 1, 'the marker never re-enters the inbox');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-535: a step that claims only the marker restores nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-restore-marker-only-'));
  const root = join(dir, 'racoons');
  const host = listenerHost();
  try {
    await createRacoonsPlugin({ storage: { root }, journal: () => {} }).apply(host.ctx, {});
    const sessionId = 'session-535-marker-only';
    const session = { id: sessionId, seq: 0 } as unknown as DshMountSession;
    openRebuildRow(root, sessionId);

    const followups: unknown[] = [];
    const sent: unknown[] = [];
    let idleCalls = 0;
    const agent = {
      session,
      whenIdle: () => { idleCalls += 1; return Promise.resolve(); },
      followup: (message: unknown) => { followups.push(message); },
      send: (message: unknown) => { sent.push(message); },
    };
    const result = await preStepOf(host)({
      agent, messages: [MARKER], turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }));
    assert.deepEqual(result, { kind: 'reject' }, 'the marker step is rejected');
    assert.equal(idleCalls, 0, 'nothing is restored, so no turn is scheduled');
    assert.deepEqual(followups, [], 'the marker opens no follow-up turn');
    assert.deepEqual(sent, [], 'the marker re-enters no inbox');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ISSUE-535: a host without a quiescence seam keeps the plain queue insert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-dsh-restore-fallback-'));
  const root = join(dir, 'racoons');
  const host = listenerHost();
  try {
    await createRacoonsPlugin({ storage: { root }, journal: () => {} }).apply(host.ctx, {});
    const sessionId = 'session-535-fallback';
    const session = { id: sessionId, seq: 0 } as unknown as DshMountSession;
    openRebuildRow(root, sessionId);

    const sent: { message: unknown; target: string; wakeup: boolean }[] = [];
    const agent = {
      session,
      send: (message: unknown, target: string, wakeup: boolean) => {
        sent.push({ message, target, wakeup });
      },
    };
    const result = await preStepOf(host)({
      agent, messages: [USER_MESSAGE, MARKER], turn: 1, step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }));
    assert.deepEqual(result, { kind: 'reject' }, 'the marker step is rejected');
    assert.deepEqual(sent, [{ message: USER_MESSAGE, target: 'next-step', wakeup: true }],
      'an older host still gets the structural restore, in order');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

runSuite(import.meta.url);

