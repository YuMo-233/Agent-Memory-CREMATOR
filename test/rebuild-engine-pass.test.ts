import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { Ledger } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage, surfaceTranscript } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { isDshToolResultItem } from '../src/envelope.js';
import { openLedger } from '../src/storage.js';
import type { RebuildPendingVerdict } from '../src/rebuild-plan.js';
import type { RebuildRemovedUnit } from '../src/rebuild-events.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const ARGS = '{"path":"src/a.ts"}';
const LIST_ARGS = '{"path":"src"}';
const BIG = 'export const a = 1;\n'.repeat(32);
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

interface PassTestSession {
  readonly id: string;
  readonly seq: number;
  readonly header: { readonly cwd?: string };
  readonly surface: { readonly nodes: readonly number[] };
  eventAt(seq: number): { readonly type: string; readonly seq: number } | undefined;
  append(type: string, data: unknown, options?: Record<string, unknown>):
    { readonly seq: number; readonly type: string };
}

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  on(event: string, listener: unknown, options?: unknown): unknown;
  waterfall(scope: unknown, event: string, payload: unknown,
    next: () => Promise<unknown>): Promise<unknown>;
}

interface PassHarness {
  readonly live: PassTestSession;
  openStep(turn: number, step: number): void;
  closeStep(turn: number, step: number, turnEnd?: boolean): void;
  user(text: string): void;
  assistant(turn: number, step: number, content: readonly unknown[]): { seq: number };
  toolCall(turn: number, step: number, callId: string, name: string, args: string, text: string): void;
  mount(): Promise<void>;
  preStep(turn: number, step: number): Promise<unknown>;
  request(turn: number, step: number): Promise<unknown>;
  readonly sink: RacoonsJournalRecord[];
  readonly handoffs: Map<string, RebuildHandoff>;
  atRest(): string[];
  trace(): string;
  abandonedReasons(): Promise<(string | undefined)[]>;
  resultText(callId: string): string | null;
}

async function withPassHarness(run: (h: PassHarness) => Promise<void>): Promise<void> {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const llm = await load('dsh-llm/lib/index.js') as {
    createUserMessage: (input: unknown) => unknown;
    createAssistantMessage: (input: unknown) => Record<string, unknown>;
    createToolResultMessage: (input: unknown) => unknown;
  };
  const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
    scopeTarget: (target: unknown, agent: unknown) => unknown;
  };

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-engine-pass-'));
  const outerHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  const sink: RacoonsJournalRecord[] = [];
  const handoffs = new Map<string, RebuildHandoff>();
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<PassTestSession>(ctx, {
      id: 'rebuild-engine-pass-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const agent = { session: live, options: {} };
    const preStep = (turn: number, step: number): Promise<unknown> => (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/pre-step',
      { agent, messages: [], turn, step, signal: new AbortController().signal },
      async () => ({ kind: 'enter' }));
    const request = (turn: number, step: number): Promise<unknown> => (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn, step, signal: new AbortController().signal },
      () => Promise.resolve({ provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model }));

    const harness: PassHarness = {
      live,
      openStep: (turn, step) => {
        if (step === 1) live.append('turn/start', { turn });
        live.append('step/start', { turn, step });
      },
      closeStep: (turn, step, turnEnd = false) => {
        live.append('step/end', { turn, step });
        if (turnEnd) live.append('turn/end', { turn, reason: { kind: 'completed' } });
      },
      user: (text) => {
        live.append('user/message', llm.createUserMessage({
          content: [{ type: 'text', text }], source: { kind: 'user' },
        }), { surfaceOp: 'append' });
      },
      assistant: (turn, step, content) => live.append('assistant/message', { turn, step, stream: [],
        message: llm.createAssistantMessage({ content, source: MODEL_SOURCE }),
      }, { surfaceOp: 'append' }),
      toolCall: (turn, step, callId, name, args, text) => {
        const callRow = live.append('tool/call', { turn, step, callId, name, arguments: args });
        live.append('tool/result', { turn, step,
          message: llm.createToolResultMessage({
            callId, content: [{ type: 'text', text }], isError: false }),
        }, { surfaceOp: 'append', sourceEventSeqs: [callRow.seq] });
      },
      mount: async () => {
        const root = join(home, 'storages', 'engine-pass');
        await createRacoonsPlugin({
          storage: { root },
          openLedger: async (sessionId: string): Promise<Ledger> => {
            const ledger = await openLedger(
              resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, sessionId),
              { nowMs: () => Date.now() });
            ledgers.push(ledger);
            return ledger;
          },
          journal: (record) => sink.push(record),
          rebuildHostBase: tree.packages,
          rebuildHandoffs: handoffs,
        }).apply(ctx as DshMountContext, {});
      },
      preStep,
      request,
      sink,
      handoffs,
      atRest: () => sink.filter((record) => record.kind === 'at-rest')
        .map((record) => String(record['status'])),
      trace: () => sink.map((record) => `${record.kind}:${String(
        (record as Record<string, unknown>)['status'] ?? (record as Record<string, unknown>)['reason'] ?? '')}`)
        .join(', '),
      abandonedReasons: async () => {
        const reasons: (string | undefined)[] = [];
        for (const ledger of ledgers) {
          for await (const entry of ledger.events(live.id)) {
            if (entry.event.kind === 'abandoned') reasons.push(entry.event.reason);
          }
        }
        return reasons;
      },
      resultText: (callId) => {
        const item = surfaceTranscript(live, { sessionId: live.id }).items
          .find((candidate) => isDshToolResultItem(candidate) && candidate.callId === callId);
        return item === undefined ? null : new TextDecoder().decode(item.bytes);
      },
    };
    try {
      await run(harness);
    } finally {
      try {
        await store.flush(live);
      } catch {  }
      for (const ledger of ledgers) {
        try { await ledger.close(); } catch {  }
      }
      if (outerHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = outerHome;
      rmSync(home, { recursive: true, force: true });
    }
  } catch (error) {
    if (outerHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = outerHome;
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}

test('ISSUE-812: a landed block does not stand the next engine pass down', async () => {
  await withPassHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('Read src/a.ts and tell me what it exports.');
    const a1 = h.assistant(1, 1, [
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
      { type: 'text', text: 'Reading the file.' },
    ]);
    h.toolCall(1, 1, 'call_1', 'read_file', ARGS, 'export const a = 1;');
    h.closeStep(1, 1, true);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before any block the at-rest pass is healthy (journal: ${h.trace()})`);

    const argsUnit: RebuildRemovedUnit = {
      kind: 'tool-call-arguments', unitId: 'unit-args-1',
      nodeId: `dsh:${live.id}:arguments:call_1`, bytes: toBytes(ARGS),
      callId: 'call_1', callOrdinal: 1, toolName: 'read_file',
    };
    const argsVerdict: RebuildPendingVerdict = {
      unitId: 'unit-args-1', kind: 'tool-call-arguments', action: 'forgetall',
      nodeSeq: a1.seq, digest: sha256Sync(toBytes(ARGS)),
    };
    h.handoffs.set(live.id, {
      verdicts: [argsVerdict], removedUnits: new Map([['unit-args-1', argsUnit]]),
    });
    const seqBeforeBlock = live.seq;
    await h.request(2, 1);
    const applied = h.sink.filter((record) => record.kind === 'rebuild-applied');
    assert.equal(applied.length, 1, `the block landed (journal: ${h.trace()})`);
    assert.ok(live.seq > seqBeforeBlock, 'the block appended its rows');

    h.closeStep(2, 1);
    h.openStep(2, 2);
    await h.preStep(2, 2);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `after a landed block the at-rest pass still runs (journal: ${h.trace()})`);
    assert.deepEqual(await h.abandonedReasons(), [],
      `no apply after the block was abandoned (journal: ${h.trace()})`);
  });
});

test('ISSUE-820: after a landed block the next engine apply is applied, not refused as stale', async () => {
  await withPassHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('List src, read src/a.ts and tell me what it exports.');
    const a1 = h.assistant(1, 1, [
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
    ]);
    h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.toolCall(1, 1, 'call_1', 'read_file', ARGS, BIG);
    h.closeStep(1, 1, true);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before any block the at-rest pass is healthy (journal: ${h.trace()})`);

    const argsUnit: RebuildRemovedUnit = {
      kind: 'tool-call-arguments', unitId: 'unit-args-0',
      nodeId: `dsh:${live.id}:arguments:call_0`, bytes: toBytes(LIST_ARGS),
      callId: 'call_0', callOrdinal: 1, toolName: 'list_dir',
    };
    const argsVerdict: RebuildPendingVerdict = {
      unitId: 'unit-args-0', kind: 'tool-call-arguments', action: 'forgetall',
      nodeSeq: a1.seq, digest: sha256Sync(toBytes(LIST_ARGS)),
    };
    h.handoffs.set(live.id, {
      verdicts: [argsVerdict], removedUnits: new Map([['unit-args-0', argsUnit]]),
    });
    const seqBeforeBlock = live.seq;
    await h.request(2, 1);
    const applied = h.sink.filter((record) => record.kind === 'rebuild-applied');
    assert.equal(applied.length, 1, `the block landed (journal: ${h.trace()})`);
    assert.ok(live.seq > seqBeforeBlock, 'the block appended its rows');

    h.assistant(2, 1, [{ type: 'tool-call', id: 'call_2', name: 'read_file', arguments: ARGS }]);
    h.toolCall(2, 1, 'call_2', 'read_file', ARGS, BIG);
    h.closeStep(2, 1);

    h.openStep(2, 2);
    await h.preStep(2, 2);
    assert.deepEqual(await h.abandonedReasons(), [],
      `the apply after the block is applied, not abandoned (journal: ${h.trace()})`);
    assert.deepEqual(h.atRest().slice(-1), ['applied'],
      `the at-rest pass after the block removed the superseded read (journal: ${h.trace()})`);
    assert.notEqual(h.resultText('call_1'), BIG, 'the copied read left the surface');
    assert.equal(h.resultText('call_2'), BIG, 'the later read stays, bytes whole');
  });
});

runSuite("test/rebuild-engine-pass.test.ts");
