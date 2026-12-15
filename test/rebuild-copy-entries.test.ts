import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import type { Ledger, LedgerEvent } from '@cremator/core';
import { sha256Sync, toBytes } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage, surfaceTranscript } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { isDshToolResultItem } from '../src/envelope.js';
import { openLedger } from '../src/storage.js';
import type { RebuildPendingVerdict } from '../src/rebuild-plan.js';
import type { RebuildRemovedUnit } from '../src/rebuild-events.js';
import { readRebuildRows } from '../src/mount-state.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const ARGS = '{"path":"src/a.ts"}';
const LIST_ARGS = '{"path":"src"}';
const BIG = 'export const a = 1;\n'.repeat(32);
const REASONING = 'chain of thought step by step';
const MODEL = 'deepseek-flash';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: MODEL };
const OFFICIAL_ROUTE = 'deepseek-official';

interface BlockTestSession {
  readonly id: string;
  readonly seq: number;
  readonly header: { readonly cwd?: string };
  readonly surface: { readonly nodes: readonly number[] };
  eventAt(seq: number):
    { readonly type: string; readonly seq: number; readonly data?: unknown } | undefined;
  deriveEventMessage(event: { readonly type: string; readonly seq: number }): unknown;
  snapshotEvents(): readonly HostEvent[];
  append(type: string, data: unknown, options?: Record<string, unknown>):
    { readonly seq: number; readonly type: string };
}

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  on(event: string, listener: unknown, options?: unknown): unknown;
  waterfall(scope: unknown, event: string, payload: unknown,
    next: () => Promise<unknown>): Promise<unknown>;
}

interface HostEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

interface RequestOptions {
  abortInsideNext?: boolean;
  route?: string;
  failAppendAt?: number;
}

interface BlockHarness {
  readonly live: BlockTestSession;
  readonly handoffs: Map<string, RebuildHandoff>;
  openStep(turn: number, step: number): void;
  closeStep(turn: number, step: number, turnEnd?: boolean): void;
  nextTurn(turn: number): void;
  user(text: string): { seq: number };
  assistant(turn: number, step: number, content: readonly unknown[],
    replay?: readonly unknown[]): { seq: number };
  toolCall(turn: number, step: number, callId: string, name: string, args: string, text: string): void;
  header(route?: string): void;
  closers(): void;
  mount(options?: { failBlockPrepare?: boolean }): Promise<void>;
  preStep(turn: number, step: number): Promise<unknown>;
  request(turn: number, step: number, options?: RequestOptions): Promise<unknown>;
  trace(): string;
  lines(kind: string): readonly Record<string, unknown>[];
  atRest(): string[];
  abandonedReasons(): Promise<(string | undefined)[]>;
  bankedRecallIds(): string[];
  pruneRequests(): number;
  resultText(callId: string): string | null;
  finishLanded(): { seq: number; originSeq: number | null }[];
  priceOf(seqs: readonly number[]): number;
}

function ledgerFailingBlockPrepare(ledger: Ledger, armed: () => boolean): Ledger {
  return new Proxy(ledger, {
    get: (target, property) => {
      if (property === 'prepare') {
        return (application: Parameters<Ledger['prepare']>[0]) => {
          if (armed() && application.eventId.includes(':rebuild:')) {
            return Promise.reject(new Error('the ledger could not prepare the block'));
          }
          return target.prepare(application);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function withBlockHarness(run: (h: BlockHarness) => Promise<void>): Promise<void> {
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
  const { openTurnClosers } = await load('dsh-session/lib/types/repair.js') as {
    openTurnClosers: (events: readonly HostEvent[], cause: unknown) => readonly HostEvent[];
  };
  const { estimateMessage } = await load('dsh-token-meter/lib/types/estimate.js') as {
    estimateMessage: (message: unknown) => number;
  };

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-copy-entries-'));
  const outerHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  const sink: RacoonsJournalRecord[] = [];
  const handoffs = new Map<string, RebuildHandoff>();
  const ledgerFault = { failBlockPrepare: false };
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<BlockTestSession>(ctx, {
      id: 'rebuild-copy-entries-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const agent = { session: live, options: {} };
    const harness: BlockHarness = {
      live,
      handoffs,
      openStep: (turn, step) => {
        if (step === 1) live.append('turn/start', { turn });
        live.append('step/start', { turn, step });
      },
      closeStep: (turn, step, turnEnd = false) => {
        live.append('step/end', { turn, step });
        if (turnEnd) live.append('turn/end', { turn, reason: { kind: 'completed' } });
      },
      nextTurn: (turn) => {
        live.append('turn/start', { turn });
        live.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
        live.append('step/start', { turn, step: 1 });
      },
      user: (text) => live.append('user/message', llm.createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' }),
      assistant: (turn, step, content, replay) => live.append('assistant/message', { turn, step, stream: [],
        message: llm.createAssistantMessage({ content, ...(replay === undefined
          ? { source: MODEL_SOURCE }
          : { source: { ...MODEL_SOURCE, replayState: { blocks: replay } } }) }),
      }, { surfaceOp: 'append' }),
      toolCall: (turn, step, callId, name, args, text) => {
        const callRow = live.append('tool/call', { turn, step, callId, name, arguments: args });
        live.append('tool/result', { turn, step,
          message: llm.createToolResultMessage({
            callId, content: [{ type: 'text', text }], isError: false }),
        }, { surfaceOp: 'append', sourceEventSeqs: [callRow.seq] });
      },
      header: (route = 'deepseek') => {
        live.append('request/header', { reason: 'change',
          header: { config: { provider: route, model: MODEL },
            tools: [{ name: 'read_file', description: 'Reads one file.',
              parameters: { type: 'object', properties: {} } }] } });
      },
      closers: () => {
        for (const closer of openTurnClosers(live.snapshotEvents(), { kind: 'interrupted' })) {
          live.append(closer.type, closer.data, {
            surfaceOp: closer.surfaceOp,
            ...(closer.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: closer.sourceEventSeqs }),
          });
        }
      },
      mount: async (options = {}) => {
        ledgerFault.failBlockPrepare = options.failBlockPrepare === true;
        const root = join(home, 'storages', 'copy-entries');
        await createRacoonsPlugin({
          storage: { root },
          openLedger: async (sessionId: string): Promise<Ledger> => {
            const ledger = ledgerFailingBlockPrepare(await openLedger(
              resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, sessionId),
              { nowMs: () => Date.now() }), () => ledgerFault.failBlockPrepare);
            ledgers.push(ledger);
            return ledger;
          },
          journal: (record) => sink.push(record),
          rebuildHostBase: tree.packages,
          rebuildHandoffs: handoffs,
        }).apply(ctx as DshMountContext, {});
      },
      preStep: (turn, step) => ctx.waterfall(
        scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages: [], turn, step, signal: new AbortController().signal },
        async () => ({ kind: 'enter' })),
      request: (turn, step, options = {}) => {
        const controller = new AbortController();
        const own = live.append.bind(live);
        let appends = 0;
        if (options.failAppendAt !== undefined) {
          live.append = (type, data, intent) => {
            appends += 1;
            if (appends - 1 === options.failAppendAt) throw new Error('the host refused the append');
            return own(type, data, intent);
          };
        }
        const restore = (): void => { live.append = own; };
        return ctx.waterfall(scopeTarget(agent, agent), 'agent/request',
          { agent, turn, step, signal: controller.signal },
          () => {
            if (options.abortInsideNext === true) controller.abort();
            return Promise.resolve({ provider: options.route ?? 'deepseek', model: MODEL });
          }).then((config: unknown) => { restore(); return config; },
            (error: unknown) => { restore(); throw error; });
      },
      trace: () => sink.map((record) => `${record.kind}:${String(
        (record as Record<string, unknown>)['status'] ?? (record as Record<string, unknown>)['reason'] ?? '')}`)
        .join(', '),
      lines: (kind) => sink.filter((record) => record.kind === kind) as readonly Record<string, unknown>[],
      atRest: () => sink.filter((record) => record.kind === 'at-rest')
        .map((record) => String(record['status'])),
      abandonedReasons: async () => {
        const reasons: (string | undefined)[] = [];
        for (const ledger of ledgers) {
          for await (const entry of ledger.events(live.id)) {
            if (entry.event.kind === 'abandoned') reasons.push(entry.event.reason);
          }
        }
        return reasons;
      },
      bankedRecallIds: () => {
        const root = join(home, 'storages', 'copy-entries');
        const db = new DatabaseSync(
          resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, live.id).databasePath,
          { readOnly: true });
        try {
          return db.prepare('SELECT recall_id FROM application_removals '
            + "WHERE intent_id IN (SELECT intent_id FROM ledger_events WHERE kind = 'applied') "
            + 'ORDER BY recall_id').all()
            .map(row => String(row.recall_id));
        } finally { db.close(); }
      },
      pruneRequests: () => sink.filter((record) => record.kind === 'prune-requested').length,
      resultText: (callId) => {
        const item = surfaceTranscript(live, { sessionId: live.id }).items
          .find((candidate) => isDshToolResultItem(candidate) && candidate.callId === callId);
        return item === undefined ? null : new TextDecoder().decode(item.bytes);
      },
      finishLanded: () => {
        const root = join(home, 'storages', 'copy-entries');
        const target = resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, live.id);
        return readRebuildRows(target, 0, () => undefined, live.id)
          .flatMap(row => (row.finish?.landed ?? [])
            .map(record => ({ seq: record.seq, originSeq: record.originSeq })));
      },
      priceOf: (seqs) => {
        let total = 0;
        for (const seq of seqs) {
          const event = live.eventAt(seq);
          if (event === undefined) continue;
          const message = live.deriveEventMessage(event);
          if (message === null || message === undefined) continue;
          total += estimateMessage(message);
        }
        return total;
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

function seedTwoCalls(h: BlockHarness, turnEnds = true): number {
  h.openStep(1, 1);
  h.user('List src, read src/a.ts and tell me what it exports.');
  const a1 = h.assistant(1, 1, [
    { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
    { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
  ]).seq;
  h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
  h.toolCall(1, 1, 'call_1', 'read_file', ARGS, BIG);
  h.closeStep(1, 1, turnEnds);
  return a1;
}

function seedTextAnswer(h: BlockHarness): void {
  h.openStep(1, 2);
  h.assistant(1, 2, [{ type: 'text', text: 'It exports one constant.' }]);
  h.closeStep(1, 2, true);
}

function argsBatch(a1: number): RebuildHandoff {
  const unit: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'unit-args-0',
    nodeId: 'dsh:rebuild-copy-entries-session:arguments:call_0', bytes: toBytes(LIST_ARGS),
    callId: 'call_0', callOrdinal: 1, toolName: 'list_dir',
  };
  const verdict: RebuildPendingVerdict = {
    unitId: 'unit-args-0', kind: 'tool-call-arguments', action: 'forgetall',
    nodeSeq: a1, digest: sha256Sync(toBytes(LIST_ARGS)),
  };
  return { verdicts: [verdict], removedUnits: new Map([['unit-args-0', unit]]) };
}

test('ISSUE-822: a block the abort stops leaves no copy entry — the user\'s next /cremate is still read', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const a1 = seedTwoCalls(h);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before any block the at-rest pass is healthy (journal: ${h.trace()})`);

    h.handoffs.set(live.id, argsBatch(a1));
    const seqBeforeBlock = live.seq;
    await h.request(2, 1, { abortInsideNext: true });
    assert.equal(h.lines('rebuild-skipped').length, 1,
      `the abort is journaled (journal: ${h.trace()})`);
    assert.equal(h.lines('rebuild-applied').length, 0, 'no block landed');
    assert.equal(live.seq, seqBeforeBlock, 'the stopped block appended nothing');

    h.closeStep(2, 1, true);
    h.nextTurn(3);
    const asked = h.user('/cremate');
    assert.equal(asked.seq, seqBeforeBlock + 5, 'the message lands where a copy was predicted');
    await h.preStep(3, 1);
    assert.equal(h.pruneRequests(), 1,
      `a message the stopped block predicted is not a copy: the typed ask is read (journal: ${h.trace()})`);
  });
});

test('ISSUE-822: a block refused before its first row leaves no copy entry — the next engine pass still applies', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const a1 = seedTwoCalls(h);
    await h.mount({ failBlockPrepare: true });

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before any block the at-rest pass is healthy (journal: ${h.trace()})`);

    h.handoffs.set(live.id, argsBatch(a1));
    const seqBeforeBlock = live.seq;
    await h.request(2, 1);
    assert.equal(h.lines('rebuild-refused').length, 1,
      `the refusal is journaled (journal: ${h.trace()})`);
    assert.equal(h.lines('rebuild-applied').length, 0, 'no block landed');
    assert.equal(live.seq, seqBeforeBlock, 'the refused block appended nothing');
    assert.equal(h.handoffs.has(live.id), true, 'a passing refusal keeps the batch');

    h.header();
    h.assistant(2, 1, [{ type: 'tool-call', id: 'call_2', name: 'read_file', arguments: ARGS }]);
    h.toolCall(2, 1, 'call_2', 'read_file', ARGS, BIG);
    h.closeStep(2, 1);

    h.openStep(2, 2);
    await h.preStep(2, 2);
    assert.deepEqual(h.atRest().slice(-1), ['applied'],
      `the pass after the refused block is applied, not rejected as adjacency-changed (journal: ${h.trace()})`);
    assert.deepEqual(await h.abandonedReasons(), [],
      `no apply after the refused block was abandoned (journal: ${h.trace()})`);
    assert.notEqual(h.resultText('call_1'), BIG, 'the superseded read left the surface');
    assert.equal(h.resultText('call_2'), BIG, 'the later read stays, bytes whole');
  });
});

test('ISSUE-822: a block with no plan leaves no copy entry — the user\'s next /cremate is still read', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('List src, read src/a.ts and tell me what it exports.');
    const a1 = h.assistant(1, 1, [
      { type: 'reasoning', text: REASONING },
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
    ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' },
      { type: 'tool-call' }, { type: 'tool-call' }]).seq;
    h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.toolCall(1, 1, 'call_1', 'read_file', ARGS, BIG);
    h.closeStep(1, 1);
    seedTextAnswer(h);
    await h.mount();

    h.header(OFFICIAL_ROUTE);
    h.openStep(2, 1);
    await h.preStep(2, 1);
    h.handoffs.set(live.id, {
      verdicts: [{ unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: a1, digest: sha256Sync(toBytes('reasoning the message no longer holds')) }],
      removedUnits: new Map<string, RebuildRemovedUnit>([['unit-reason-1', {
        kind: 'assistant-reasoning', unitId: 'unit-reason-1',
        nodeId: `dsh:${live.id}:message:${String(a1)}`, bytes: toBytes(REASONING),
        blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
      }]]),
    });
    const seqBeforeBlock = live.seq;
    await h.request(2, 1, { route: OFFICIAL_ROUTE });
    assert.equal(h.lines('rebuild-withheld').length, 1,
      `the planner withholds the one verdict (journal: ${h.trace()})`);
    assert.equal(h.lines('rebuild-applied').length, 0, 'no block landed');
    assert.equal(h.lines('rebuild-refused').length, 0, 'nothing was refused');
    assert.equal(live.seq, seqBeforeBlock, 'the planless block appended nothing');

    h.header(OFFICIAL_ROUTE);
    h.assistant(2, 1, [{ type: 'text', text: 'It exports one constant.' }]);
    h.closeStep(2, 1, true);
    h.nextTurn(3);
    const asked = h.user('/cremate');
    assert.equal(asked.seq, seqBeforeBlock + 7, 'the message lands where a copy was predicted');
    await h.preStep(3, 1);
    assert.equal(h.pruneRequests(), 1,
      `a message the planless block predicted is not a copy: the typed ask is read (journal: ${h.trace()})`);
  });
});

test('ISSUE-822: a block a thrown append cuts leaves no copy entry for a row that never landed — the typed ask is still read', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const a1 = seedTwoCalls(h, false);
    seedTextAnswer(h);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    h.handoffs.set(live.id, argsBatch(a1));

    const seqBeforeBlock = live.seq;
    await assert.rejects(h.request(2, 1, { failAppendAt: 2 }), /the host refused the append/);
    assert.equal(live.seq, seqBeforeBlock + 2, 'the price row and the replacement landed, no copy');

    h.closers();
    h.nextTurn(3);
    const asked = h.user('/cremate');
    assert.equal(asked.seq, seqBeforeBlock + 7, 'the message lands where a copy was predicted');
    await h.preStep(3, 1);
    assert.equal(h.pruneRequests(), 1,
      `a row the cut block never landed is not a copy: the typed ask is read (journal: ${h.trace()})`);

    await h.request(3, 1);
    const abandoned = h.lines('rebuild-abandoned');
    assert.equal(abandoned.length, 1, `the cut block is repaired (journal: ${h.trace()})`);
    assert.equal(abandoned[0]?.['landed'], 2, 'the repair found the two rows that landed');
  });
});

function twoArgsBatch(liveId: string, a1: number): RebuildHandoff {
  const unit = (ordinal: number, callId: string, toolName: string, args: string): RebuildRemovedUnit => ({
    kind: 'tool-call-arguments', unitId: `unit-args-${String(ordinal)}`,
    nodeId: `dsh:${liveId}:arguments:${callId}`, bytes: toBytes(args),
    callId, callOrdinal: ordinal, toolName,
  });
  return {
    verdicts: [
      { unitId: 'unit-args-1', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: a1, digest: sha256Sync(toBytes(LIST_ARGS)) },
      { unitId: 'unit-args-2', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: a1, digest: sha256Sync(toBytes(ARGS)) },
    ],
    removedUnits: new Map<string, RebuildRemovedUnit>([
      ['unit-args-1', unit(1, 'call_0', 'list_dir', LIST_ARGS)],
      ['unit-args-2', unit(2, 'call_1', 'read_file', ARGS)]]),
  };
}

test('ISSUE-866: the rebuild-applied line names every recall id the block banked', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const a1 = seedTwoCalls(h);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before the block the at-rest pass is quiet (journal: ${h.trace()})`);
    h.handoffs.set(live.id, twoArgsBatch(live.id, a1));
    await h.request(2, 1);
    const applied = h.lines('rebuild-applied');
    assert.equal(applied.length, 1, `the block landed (journal: ${h.trace()})`);
    assert.equal(applied[0]?.['removed'], 2, 'two units left the context');

    const banked = h.bankedRecallIds();
    assert.equal(banked.length, 2, `the ledger holds one row per removed unit (${banked.join(', ')})`);
    const named = applied[0]?.['recallIds'];
    assert.ok(Array.isArray(named), `the line names its recall ids (journal: ${h.trace()})`);
    assert.deepEqual([...named].sort(), banked,
      'the line names exactly the ids the block banked, one per removed unit');
  });
});

function mixedBatch(liveId: string, a1: number, a2: number): RebuildHandoff {
  const reasoningUnit: RebuildRemovedUnit = {
    kind: 'assistant-reasoning', unitId: 'unit-reason-1',
    nodeId: `dsh:${liveId}:message:${String(a1)}`, bytes: toBytes(REASONING),
    blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
  };
  const argsUnit: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'unit-args-0',
    nodeId: `dsh:${liveId}:arguments:call_0`, bytes: toBytes(LIST_ARGS),
    callId: 'call_0', callOrdinal: 1, toolName: 'list_dir',
  };
  return {
    verdicts: [
      { unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: a1, digest: sha256Sync(toBytes(REASONING)) },
      { unitId: 'unit-args-0', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: a2, digest: sha256Sync(toBytes(LIST_ARGS)) },
    ],
    removedUnits: new Map<string, RebuildRemovedUnit>([
      ['unit-reason-1', reasoningUnit], ['unit-args-0', argsUnit]]),
  };
}

test('ISSUE-825: a mixed batch lands the commit\'s copies — each keeps the origin the commit planned', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const ARGS_B = '{"path":"src/b.ts"}';
    h.openStep(1, 1);
    h.user('List src, read src/b.ts and src/a.ts and tell me what they export.');
    const a1 = h.assistant(1, 1, [
      { type: 'reasoning', text: REASONING },
      { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: ARGS_B },
    ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'tool-call' }]).seq;
    h.toolCall(1, 1, 'call_a', 'read_file', ARGS_B, BIG);
    h.closeStep(1, 1);
    h.openStep(1, 2);
    const a2 = h.assistant(1, 2, [
      { type: 'reasoning', text: REASONING },
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
    ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' },
      { type: 'tool-call' }, { type: 'tool-call' }]).seq;
    h.toolCall(1, 2, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.toolCall(1, 2, 'call_1', 'read_file', ARGS, BIG);
    h.closeStep(1, 2);
    h.openStep(1, 3);
    h.assistant(1, 3, [{ type: 'text', text: 'It exports one constant.' }]);
    h.closeStep(1, 3, true);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    assert.deepEqual(h.atRest().slice(-1), ['unchanged'],
      `before the block the at-rest pass is quiet (journal: ${h.trace()})`);
    h.header(OFFICIAL_ROUTE);
    h.handoffs.set(live.id, mixedBatch(live.id, a1, a2));
    const seqBeforeBlock = live.seq;
    await h.request(2, 1, { route: OFFICIAL_ROUTE });
    assert.equal(h.lines('rebuild-withheld').length, 0,
      `no verdict is withheld (journal: ${h.trace()})`);
    assert.equal(h.lines('rebuild-applied').length, 1, `the block landed (journal: ${h.trace()})`);
    assert.equal(live.seq, seqBeforeBlock + 2 + 9,
      'the price row, the replacement, then the nine copies of the commit plan');

    const price = live.eventAt(seqBeforeBlock)?.data as {
      readonly shadowedSeqs: readonly number[]; readonly shadowedTokenCount: number;
    };
    const own = h.priceOf(price.shadowedSeqs);
    assert.ok(own > 0 && price.shadowedTokenCount === own,
      `the price row's count ${String(price.shadowedTokenCount)} is the harness's price ${String(own)} over the ${String(price.shadowedSeqs.length)} seqs the row names — a harness price of 0 would make this check blind (journal: ${h.trace()})`);

    h.closeStep(2, 1);
    h.openStep(2, 2);
    h.handoffs.set(live.id, {
      verdicts: [{ unitId: 'unit-reason-2', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: a2, digest: sha256Sync(toBytes(REASONING)) }],
      removedUnits: new Map<string, RebuildRemovedUnit>([['unit-reason-2', {
        kind: 'assistant-reasoning', unitId: 'unit-reason-2',
        nodeId: `dsh:${live.id}:message:${String(a2)}`, bytes: toBytes(REASONING),
        blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 2,
      }]]),
    });
    await h.request(2, 2);
    assert.equal(h.lines('rebuild-applied').length, 2,
      `the verdict naming the copy's origin lands a second block (journal: ${h.trace()})`);
  });
});

function trailingReasoningBatch(liveId: string, a1: number, a2: number): RebuildHandoff {
  const argsUnit: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'unit-args-0',
    nodeId: `dsh:${liveId}:arguments:call_0`, bytes: toBytes(LIST_ARGS),
    callId: 'call_0', callOrdinal: 1, toolName: 'list_dir',
  };
  const reasoningUnit: RebuildRemovedUnit = {
    kind: 'assistant-reasoning', unitId: 'unit-reason-1',
    nodeId: `dsh:${liveId}:message:${String(a2)}`, bytes: toBytes(REASONING),
    blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 2,
  };
  return {
    verdicts: [
      { unitId: 'unit-args-0', kind: 'tool-call-arguments', action: 'forgetall',
        nodeSeq: a1, digest: sha256Sync(toBytes(LIST_ARGS)) },
      { unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
        nodeSeq: a2, digest: sha256Sync(toBytes(REASONING)) },
    ],
    removedUnits: new Map<string, RebuildRemovedUnit>([
      ['unit-args-0', argsUnit], ['unit-reason-1', reasoningUnit]]),
  };
}

test('ISSUE-854: a block that withholds a reasoning verdict still registers the /cremate copy, it is not read as a new ask', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('List src and tell me what it holds.');
    const a1 = h.assistant(1, 1, [
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
    ]).seq;
    h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.closeStep(1, 1);
    h.openStep(1, 2);
    const a2 = h.assistant(1, 2, [{ type: 'reasoning', text: REASONING }],
      [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }]).seq;
    h.closeStep(1, 2, true);
    await h.mount();

    h.nextTurn(2);
    h.user('/cremate');
    await h.preStep(2, 1);
    assert.equal(h.pruneRequests(), 1, `the typed ask is read once (journal: ${h.trace()})`);

    h.header(OFFICIAL_ROUTE);
    h.handoffs.set(live.id, trailingReasoningBatch(live.id, a1, a2));
    const seqBeforeBlock = live.seq;
    await h.request(2, 1, { route: OFFICIAL_ROUTE });
    assert.equal(h.lines('rebuild-withheld').length, 0,
      `no verdict is withheld (journal: ${h.trace()})`);
    assert.equal(h.lines('rebuild-applied').length, 1, `the block landed (journal: ${h.trace()})`);
    assert.equal(live.seq, seqBeforeBlock + 2 + 4,
      'the price row, the replacement, then the four copies of the commit plan');

    assert.equal(h.pruneRequests(), 1,
      `the copied /cremate is not read as a new ask (journal: ${h.trace()})`);
  });
});

test('ISSUE-854: a block whose first append throws forgets every predicted copy', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('List src and tell me what it holds.');
    const a1 = h.assistant(1, 1, [
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
    ]).seq;
    h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.closeStep(1, 1);
    h.openStep(1, 2);
    const a2 = h.assistant(1, 2, [{ type: 'reasoning', text: REASONING }],
      [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }]).seq;
    h.closeStep(1, 2, true);
    await h.mount();

    h.nextTurn(2);
    h.user('/cremate');
    await h.preStep(2, 1);
    assert.equal(h.pruneRequests(), 1, `the typed ask is read once (journal: ${h.trace()})`);

    h.header(OFFICIAL_ROUTE);
    h.handoffs.set(live.id, trailingReasoningBatch(live.id, a1, a2));
    const seqBeforeBlock = live.seq;
    await h.request(2, 1, { route: OFFICIAL_ROUTE, failAppendAt: 0 });
    const refused = h.lines('rebuild-refused');
    assert.equal(refused.length, 1, `the refusal is journaled (journal: ${h.trace()})`);
    assert.equal(refused[0]?.['reason'], 'the host refused the append',
      'the first append is the one that threw');
    assert.equal(refused[0]?.['stage'], 'begin', 'the begin row is open and no row landed');
    assert.equal(h.lines('rebuild-applied').length, 0, 'no block landed');
    assert.equal(live.seq, seqBeforeBlock, 'the refused block appended nothing');

    h.closeStep(2, 1, true);
    h.nextTurn(3);
    const asked = h.user('/cremate');
    assert.equal(asked.seq, seqBeforeBlock + 5, 'the message lands where a copy was predicted');
    await h.preStep(3, 1);
    assert.equal(h.pruneRequests(), 2,
      `every predicted entry is forgotten: the typed ask is read (journal: ${h.trace()})`);
  });
});

test('ISSUE-826: the content-fixed result of a repaired block keeps its origin — the copy after it does not send the pass backwards', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    const a1 = seedTwoCalls(h, false);
    seedTextAnswer(h);
    await h.mount();

    h.openStep(2, 1);
    await h.preStep(2, 1);
    h.handoffs.set(live.id, argsBatch(a1));
    await assert.rejects(h.request(2, 1, { failAppendAt: 6 }), /the host refused the append/);
    h.closers();
    h.openStep(3, 1);
    await h.request(3, 1);
    assert.equal(h.lines('rebuild-repaired').length, 1, `the block is repaired (journal: ${h.trace()})`);
    const repaired = h.lines('rebuild-repaired')[0] as Record<string, unknown> | undefined;
    assert.ok(repaired !== undefined);
    assert.equal(Number.isInteger(repaired['lastSeqBeforeBlock']), true,
      'the repair line names the seq before the block');
    assert.equal(Number.isInteger(repaired['lastSeq']), true,
      'the repair line names the block\'s last row');
    assert.ok((repaired['lastSeq'] as number) >= (repaired['lastSeqBeforeBlock'] as number));
    assert.ok(Array.isArray(repaired['recallIds']), 'the repair line names the recall ids');
    assert.equal(repaired['removed'], (repaired['recallIds'] as unknown[]).length);
    const fixed = live.surface.nodes.find(seq => {
      const event = live.eventAt(seq);
      return event?.type === 'tool/result' && seq > 21;
    });
    assert.ok(fixed !== undefined, 'the false result is replaced in place by the real content');
    assert.equal(h.resultText('call_1'), BIG, 'the replaced result holds the real content');
    assert.ok(fixed !== undefined);
    assert.deepEqual(h.finishLanded().filter(record => record.seq === fixed),
      [{ seq: fixed, originSeq: 7 }],
      'the stored finish row names the replaced result as the copy of the result it put back');

    h.assistant(3, 1, [{ type: 'tool-call', id: 'call_3', name: 'read_file', arguments: ARGS }]);
    h.toolCall(3, 1, 'call_3', 'read_file', ARGS, BIG);
    h.closeStep(3, 1);
    h.openStep(3, 2);
    await h.preStep(3, 2);
    assert.deepEqual(h.atRest().slice(-1), ['applied'],
      `the pass after the repair is applied, not rejected as adjacency-changed (journal: ${h.trace()})`);
    assert.notEqual(h.resultText('call_1'), BIG, 'the superseded copy left the surface');
    assert.equal(h.resultText('call_3'), BIG, 'the later read stays, bytes whole');
  });
});

test('ISSUE-861: a repaired block registers its copies before the append — a copied /cremate is not read as a new ask', async () => {
  await withBlockHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('List src and tell me what it holds.');
    const a1 = h.assistant(1, 1, [
      { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
    ]).seq;
    h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
    h.closeStep(1, 1);
    h.openStep(1, 2);
    h.assistant(1, 2, [{ type: 'text', text: 'It holds two files.' }]);
    h.closeStep(1, 2, true);
    h.openStep(2, 1);
    const asked = h.user('/cremate');
    await h.mount();

    await h.preStep(2, 1);
    h.handoffs.set(live.id, argsBatch(a1));
    await assert.rejects(h.request(2, 1, { failAppendAt: 2 }), /the host refused the append/);
    h.closers();
    h.openStep(3, 1);
    await h.request(3, 1);
    assert.equal(h.lines('rebuild-repaired').length, 1, `the block is repaired (journal: ${h.trace()})`);

    const copyOfAsk = h.finishLanded().find((record) => record.originSeq === asked.seq);
    assert.ok(copyOfAsk !== undefined, 'the repair appended the ask\'s copy and stored its origin');
    assert.equal(live.eventAt(copyOfAsk.seq)?.type, 'user/message',
      'the landed row is the copied ask');
    assert.equal(h.pruneRequests(), 0,
      `the copied /cremate is registered before its append: it is not read as a new ask (journal: ${h.trace()})`);
  });
});

async function landWithheldBlock(h: BlockHarness): Promise<void> {
  const { live } = h;
  h.openStep(1, 1);
  h.user('List src and tell me what it holds.');
  const a1 = h.assistant(1, 1, [
    { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
  ]).seq;
  h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
  h.closeStep(1, 1);
  h.openStep(1, 2);
  const a2 = h.assistant(1, 2, [{ type: 'reasoning', text: REASONING }],
    [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }]).seq;
  h.closeStep(1, 2, true);
  await h.mount();
  h.nextTurn(2);
  h.user('/cremate');
  await h.preStep(2, 1);
  h.header(OFFICIAL_ROUTE);
  h.handoffs.set(live.id, trailingReasoningBatch(live.id, a1, a2));
  await h.request(2, 1, { route: OFFICIAL_ROUTE });
  assert.equal(h.lines('rebuild-applied').length, 1, `the block landed (journal: ${h.trace()})`);
}

test('ISSUE-865: a rebuild copy writes no usage-missing line', async () => {
  await withBlockHarness(async (h) => {
    await landWithheldBlock(h);
    const copySeqs = new Set<unknown>(h.finishLanded()
      .filter((record) => record.originSeq !== null
        && h.live.eventAt(record.seq)?.type === 'assistant/message')
      .map((record) => record.seq));
    assert.equal(copySeqs.size, 1, `the block copied the step 1 message alone: the step 2 message's only block was the removed reasoning (journal: ${h.trace()})`);
    assert.deepEqual(h.lines('usage-missing').filter((line) => copySeqs.has(line['seq'])), [],
      `a copy is not a request: no usage-missing line names it (journal: ${h.trace()})`);
  });
});

test('ISSUE-865: a real turn without usage still writes usage-missing', async () => {
  await withBlockHarness(async (h) => {
    await landWithheldBlock(h);
    const real = h.assistant(2, 1, [{ type: 'text', text: 'It exports one constant.' }]);
    const lastSeq = Number(h.lines('rebuild-applied')[0]?.['lastSeq']);
    assert.equal(real.seq, lastSeq + 1, 'the answer lands one seq past the block');
    assert.equal(h.lines('usage-missing').map((line) => line['seq']).includes(real.seq), true,
      `the real turn without usage is journaled missing (journal: ${h.trace()})`);
  });
});

runSuite("test/rebuild-copy-entries.test.ts");
