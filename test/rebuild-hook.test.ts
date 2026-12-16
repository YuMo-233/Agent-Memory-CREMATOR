import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { Ledger } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { openLedger } from '../src/storage.js';
import type { DshToolHost } from '../src/tools.js';
import { writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import type { RebuildPendingVerdict } from '../src/rebuild-plan.js';
import type { RebuildRemovedUnit } from '../src/rebuild-events.js';
import { installedDshTree } from './dsh-tree.js';
import { createDshSessionServices, openDshSession } from './support/dsh-session-fixture.js';


const REASONING = 'chain of thought step by step';
const ARGS = '{"path":"src/a.ts"}';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };
const ERROR_SENTINEL = { kind: 'retry' };

type Dispatch = () => Promise<unknown>;

test('rebuild-hook gates: the hook fires, the guard holds, the failure names the fork point', async () => {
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-hook-'));
  process.env.DSH_HOME = home;
  const mainLedgers: Ledger[] = [];
  const perturbedLedgers: Ledger[] = [];
  const guardlessLedgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
      id: 'rebuild-hook-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const user = (text: string): unknown =>
      live.append('user/message', llm.createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' });
    const assistant = (turn: number, step: number, content: readonly unknown[],
      replay?: readonly unknown[]): { seq: number } => {
      const message = llm.createAssistantMessage({
        content,
        ...(replay === undefined ? { source: MODEL_SOURCE }
          : { source: { ...MODEL_SOURCE, replayState: { blocks: replay } } }),
      });
      return live.append('assistant/message', { turn, step, message, stream: [] },
        { surfaceOp: 'append' });
    };

    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });
    user('Read src/a.ts and tell me what it exports.');
    const a1 = assistant(1, 1, [
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
      { type: 'text', text: 'Reading the file.' },
    ]);
    const callRow = live.append('tool/call', {
      turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: ARGS });
    live.append('tool/result', {
      turn: 1, step: 1,
      message: llm.createToolResultMessage({
        callId: 'call_1', content: [{ type: 'text', text: 'export const a = 1;' }], isError: false }),
    }, { surfaceOp: 'append', sourceEventSeqs: [callRow.seq] });
    live.append('step/end', { turn: 1, step: 1 });
    live.append('step/start', { turn: 1, step: 2 });
    const a2 = assistant(1, 2, [
      { type: 'reasoning', text: REASONING },
      { type: 'text', text: 'It exports one constant.' },
    ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }]);
    live.append('step/end', { turn: 1, step: 2 });
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    live.append('turn/start', { turn: 2 });
    live.append('step/start', { turn: 2, step: 1 });
    const gone = assistant(2, 1, [
      { type: 'reasoning', text: 'reasoning the surface lost' },
      { type: 'text', text: 'an answer the surface lost' },
    ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }]);
    live.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'the replaced-away node stands behind this one' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: gone.seq, endSeq: gone.seq },
      sourceEventSeqs: [gone.seq] });

    const agent = { session: live, options: {} };
    const seed = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    const dispatchRequest: Dispatch = () => (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 2, step: 1, signal: new AbortController().signal },
      () => Promise.resolve(seed));
    const dispatchError: Dispatch = () => (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/request-error',
      { agent, turn: 2, step: 1, provider: MODEL_SOURCE.provider,
        failure: { message: 'the provider refused', code: 'test-refused' },
        signal: new AbortController().signal },
      () => Promise.resolve(ERROR_SENTINEL));

    const toolNames: string[] = [];
    const toolHost = {
      register(tool: unknown): () => void {
        toolNames.push((tool as { readonly name: string }).name);
        return () => {};
      },
    } as unknown as DshToolHost;
    const applyPlugin = (journal: RacoonsJournalRecord[], handoffs: Map<string, RebuildHandoff>,
      ctxLike: DshMountContext, root: string, opened: Ledger[]): Promise<void> =>
      createRacoonsPlugin({
        storage: { root },
        tools: toolHost,
        openLedger: async (sessionId: string): Promise<Ledger> => {
          const ledger = await openLedger(
            resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, sessionId),
            { nowMs: () => Date.now() });
          opened.push(ledger);
          return ledger;
        },
        journal: (record) => journal.push(record),
        rebuildHostBase: tree.packages,
        rebuildHandoffs: handoffs,
      }).apply(ctxLike, {});

    const sink: RacoonsJournalRecord[] = [];
    const handoffs = new Map<string, RebuildHandoff>();
    const mainRoot = join(home, 'storages', 'main');
    await applyPlugin(sink, handoffs, ctx as DshMountContext, mainRoot, mainLedgers);
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string): readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];

    const seqAtGate = live.seq;
    const offVerdict: RebuildPendingVerdict = {
      unitId: 'unit-gone', kind: 'assistant-reasoning', action: 'forgetall',
      nodeSeq: gone.seq, digest: sha256Sync(toBytes('reasoning the surface lost')),
    };
    handoffs.set(live.id, { verdicts: [offVerdict], removedUnits: new Map() });
    const config = await dispatchRequest();
    console.log(`[rebuild-hook-fires] ran on dsh ${tree.version}: the dispatch returned the config, the journal holds the withheld line`);
    const withheld = kindsOf(sink, 'rebuild-withheld');
    assert.equal(withheld.length, 1);
    const withheldRecord = withheld[0];
    assert.ok(withheldRecord !== undefined);
    assert.equal(withheldRecord['reason'], 'no-longer-visible');
    assert.equal(withheldRecord['unitKind'], 'assistant-reasoning');
    assert.equal(config, seed, 'the config next() gave rides out');
    assert.equal(live.seq, seqAtGate, 'a withheld verdict appends nothing');

    const perturbedSink: RacoonsJournalRecord[] = [];
    const perturbedHandoffs = new Map<string, RebuildHandoff>();
    perturbedHandoffs.set(live.id, { verdicts: [offVerdict], removedUnits: new Map() });
    const misspelled: DshMountContext = {
      on: (event: string, listener: unknown, options?: { readonly prepend?: boolean }) =>
        (ctx as OnContext).on(
          event === 'agent/request' ? 'agent/requst' : event,
          listener as never, options),
      ...(ctx.sessions === undefined ? {} : { sessions: ctx.sessions }),
    } as unknown as DshMountContext;
    await applyPlugin(perturbedSink, perturbedHandoffs, misspelled,
      join(home, 'storages', 'perturbed'), perturbedLedgers);
    await dispatchRequest();
    assert.equal(kindsOf(perturbedSink, 'rebuild-withheld').length, 0, 'the perturbed run writes no rebuild line');
    console.log('[rebuild-hook-fires] perturb: hook name misspelled — the line is missing');

    const argsUnit: RebuildRemovedUnit = {
      kind: 'tool-call-arguments', unitId: 'unit-args-1',
      nodeId: `dsh:${live.id}:arguments:call_1`, bytes: toBytes(ARGS),
      callId: 'call_1', callOrdinal: 1, toolName: 'read_file',
    };
    const argsVerdict: RebuildPendingVerdict = {
      unitId: 'unit-args-1', kind: 'tool-call-arguments', action: 'forgetall',
      nodeSeq: a1.seq, digest: sha256Sync(toBytes(ARGS)),
    };
    const seqBeforeBlock = live.seq;
    handoffs.set(live.id, {
      verdicts: [argsVerdict], removedUnits: new Map([['unit-args-1', argsUnit]]),
    });
    await dispatchRequest();
    const applied = kindsOf(sink, 'rebuild-applied');
    assert.equal(applied.length, 1, `the batch wrote one block (sink: ${
      sink.map((record) => `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ')})`);
    const appliedRecord = applied[0];
    assert.ok(appliedRecord !== undefined);
    assert.equal(appliedRecord['lastSeqBeforeBlock'], seqBeforeBlock - 1,
      'the fork point is one below the log length at entry');
    assert.ok(live.seq > seqBeforeBlock, 'the block appended rows');
    assert.equal(kindsOf(sink, 'rebuild-refused').length, 0, 'the real readers took the rows');
    assert.ok(toolNames.includes('necromancy'),
      `the first stored copy offers the recall tool (registered: ${toolNames.join(', ')})`);

    const mainTarget = resolveSessionStorage(
      resolveStorage({ root: mainRoot }, undefined).root ?? mainRoot, live.id);
    const stateFile = join(dirname(mainTarget.databasePath), 'mount-state.json');
    const stateDoc = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      rebuilds?: readonly { readonly finish?: unknown }[];
    };
    assert.equal(stateDoc.rebuilds?.length, 1, 'the block wrote one rebuild row');
    assert.ok(stateDoc.rebuilds?.[0]?.finish !== undefined, 'the begin row is closed');
    const blockLedger = mainLedgers[0];
    assert.ok(blockLedger !== undefined, 'the block used the session ledger');
    const ledgerKinds: string[] = [];
    for await (const entry of blockLedger.events(live.id)) ledgerKinds.push(entry.event.kind);
    assert.deepEqual(ledgerKinds, ['prepared', 'prepared', 'applied'],
      'the archive rows were banked, the engine\'s row was written, then the block noted applied');
    console.log('[rebuild-hook-ledger] one closed row, ledger prepared then applied');

    const copiedReasoningSeq = [...live.surface.nodes]
      .filter((seq: number) => seq > seqBeforeBlock)
      .map((seq: number) => live.eventAt(seq))
      .find((event) => event?.type === 'assistant/message'
        && (event.data as Record<string, unknown>)['message'] !== undefined
        && ((event.data as { message: { content: unknown[] } }).message.content
          .some((block) => (block as { type: string }).type === 'reasoning')))
      ?.seq;
    assert.ok(typeof copiedReasoningSeq === 'number', 'the copied reasoning node is on the surface');
    const copiedSeq: number = copiedReasoningSeq;
    const reasonUnit: RebuildRemovedUnit = {
      kind: 'assistant-reasoning', unitId: 'unit-reason-2',
      nodeId: `dsh:${live.id}:message:${String(copiedSeq)}`,
      bytes: toBytes(REASONING), blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 2,
    };
    const reasonVerdict: RebuildPendingVerdict = {
      unitId: 'unit-reason-2', kind: 'assistant-reasoning', action: 'forgetall',
      nodeSeq: copiedSeq, digest: sha256Sync(toBytes(REASONING)),
    };

    const seqBeforeSecond = live.seq;
    handoffs.set(live.id, {
      verdicts: [reasonVerdict], removedUnits: new Map([['unit-reason-2', reasonUnit]]),
    });
    await dispatchRequest();
    assert.equal(live.seq, seqBeforeSecond, 'the guarded dispatch appended nothing');
    const skipped = kindsOf(sink, 'rebuild-skipped');
    assert.equal(skipped.length, 1);
    const skippedRecord = skipped[0];
    assert.ok(skippedRecord !== undefined);
    assert.equal(skippedRecord['reason'], 'same-step');
    assert.equal(applied.length, 1, 'no second block for one step');
    console.log('[rebuild-retry-guard] second dispatch in one step appended no row, reason same-step');

    const outcome = await dispatchError();
    assert.equal(outcome, ERROR_SENTINEL, 'the error listener returns what next() gives');
    assert.equal(live.seq, seqBeforeSecond, 'the error listener writes no row');
    const failed = kindsOf(sink, 'rebuild-request-failed');
    assert.equal(failed.length, 1);
    const failedRecord = failed[0];
    assert.ok(failedRecord !== undefined && appliedRecord !== undefined);
    assert.equal(failedRecord['lastSeqBeforeBlock'], appliedRecord['lastSeqBeforeBlock']);
    assert.equal(failedRecord['code'], 'test-refused');
    console.log('[rebuild-request-failed] journaled with lastSeqBeforeBlock and the failure code');

    const guardlessSink: RacoonsJournalRecord[] = [];
    const guardlessHandoffs = new Map<string, RebuildHandoff>();
    await applyPlugin(guardlessSink, guardlessHandoffs, ctx as DshMountContext,
      join(home, 'storages', 'guardless'), guardlessLedgers);
    guardlessHandoffs.set(live.id, {
      verdicts: [reasonVerdict], removedUnits: new Map([['unit-reason-2', reasonUnit]]),
    });
    const seqBeforePerturb = live.seq;
    await dispatchRequest();
    assert.ok(live.seq > seqBeforePerturb, 'without the guard record the dispatch appended rows');
    assert.equal(kindsOf(guardlessSink, 'rebuild-applied').length, 1, 'the guardless dispatch wrote a block');
    console.log('[rebuild-retry-guard] perturb: guard record absent — the second dispatch appended rows');

    const memorySink: RacoonsJournalRecord[] = [];
    const memoryHandoffs = new Map<string, RebuildHandoff>();
    await createRacoonsPlugin({
      storage: { databasePath: ':memory:' },
      journal: (record) => memorySink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: memoryHandoffs,
    }).apply(ctx as DshMountContext, {});
    memoryHandoffs.set(live.id, { verdicts: [offVerdict], removedUnits: new Map() });
    const seqBeforeRefusal = live.seq;
    await dispatchRequest();
    assert.equal(live.seq, seqBeforeRefusal, 'a refused block appends nothing');
    const refused = kindsOf(memorySink, 'rebuild-refused');
    assert.equal(refused.length, 1, 'the block was refused by name');
    assert.equal(refused[0]?.['reason'], 'no-storage-root');
    assert.equal(kindsOf(memorySink, 'rebuild-applied').length, 0, 'no block was written');
    console.log('[rebuild-refused] no storage root refused the block, nothing released');

    const memoryWithheld = kindsOf(memorySink, 'rebuild-withheld')
      .filter((line) => line['reason'] === 'no-storage-root');
    assert.deepEqual(memoryWithheld.map((line) => String(line['unitId'])), [offVerdict.unitId],
      'one withheld line per verdict under the refusal code');
    assert.equal(memoryHandoffs.has(live.id), false,
      'the final refusal spent the batch: its entry left the hand-off map');
    await dispatchRequest();
    assert.equal(kindsOf(memorySink, 'rebuild-refused').length, 1,
      'the next request does not re-plan the spent batch');

    await store.flush(live);
    assert.equal(kindsOf(sink, 'rebuild-withheld').length, 1, 'the whole run withheld exactly the lost node');
  } finally {
    for (const ledger of [...mainLedgers, ...perturbedLedgers, ...guardlessLedgers]) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('rebuild-hook: a skipped repair returns the config once', async () => {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
    scopeTarget: (target: unknown, agent: unknown) => unknown;
  };

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-skip-'));
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
      id: 'rebuild-skip-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const seed = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    const agent = { session: live, options: {} };
    live.append('turn/start', { turn: 1 });

    const root = join(home, 'storages', 'skip');
    const target = resolveSessionStorage(
      resolveStorage({ root }, undefined).root ?? root, live.id);
    const begin: RebuildBeginRecord = {
      sessionId: live.id, boundarySeq: 0, lastSeq: live.seq - 1,
      shadowedSeqs: [], intentId: 'intent-skip', removals: [], rows: [], openedAtMs: 1,
    };
    const stateSink: RacoonsJournalRecord[] = [];
    assert.ok(writeRebuildBegin(target, live.id, begin,
      (kind, fields) => { stateSink.push({ kind, ...fields } as RacoonsJournalRecord); }),
    'the open row stands before the dispatch');

    const sink: RacoonsJournalRecord[] = [];
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    await createRacoonsPlugin({
      storage: { root },
      openLedger: async (): Promise<Ledger> => {
        const inner = await openLedger(target, { nowMs: () => Date.now() });
        ledgers.push(inner);
        return new Proxy(inner, {
          get: (base, property) => {
            if (property === 'append') {
              return async (event: { readonly kind: string }): Promise<unknown> => {
                if (event.kind === 'abandoned') throw new Error('the ledger refused the write');
                return base.append(event as never);
              };
            }
            const value = Reflect.get(base, property) as unknown;
            return typeof value === 'function' ? value.bind(base) : value;
          },
        });
      },
      journal: (record) => sink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: new Map(),
    }).apply(ctx as DshMountContext, {});

    let nextCalls = 0;
    const config = await (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 1, step: 1, signal: new AbortController().signal },
      async () => { nextCalls += 1; return seed; });

    assert.equal(config, seed, 'the first next() config rides out');
    assert.equal(nextCalls, 1, 'exactly one next() on the skipped repair path');
    const skipped = kindsOf(sink, 'rebuild-skipped');
    assert.equal(skipped.length, 1, `the repair skipped by name (sink: ${
      sink.map((record) => record.kind).join(', ')})`);
    assert.equal(skipped[0]?.['reason'], 'the ledger refused the write');
    const off = kindsOf(sink, 'prune-off');
    assert.equal(off.length, 1);
    assert.equal(off[0]?.['reason'], 'rebuild-open');
    console.log('[rebuild-skipped] one next(), config returned, row named rebuild-open');
    await store.flush(live);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('rebuild-hook: the pre-step skips on an open rebuild row', async () => {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
    scopeTarget: (target: unknown, agent: unknown) => unknown;
  };

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-prestep-'));
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
      id: 'rebuild-prestep-session', cwd: join(home, 'work'), packages: tree.packages,
    });
    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });

    const root = join(home, 'storages', 'prestep');
    const target = resolveSessionStorage(
      resolveStorage({ root }, undefined).root ?? root, live.id);
    const begin: RebuildBeginRecord = {
      sessionId: live.id, boundarySeq: 0, lastSeq: live.seq - 1,
      shadowedSeqs: [], intentId: 'intent-open', removals: [], rows: [], openedAtMs: 1,
    };
    assert.ok(writeRebuildBegin(target, live.id, begin,
      () => {  }),
    'the open row stands before the pre-step');

    const sink: RacoonsJournalRecord[] = [];
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    await createRacoonsPlugin({
      storage: { root },
      openLedger: async (): Promise<Ledger> => {
        const ledger = await openLedger(target, { nowMs: () => Date.now() });
        ledgers.push(ledger);
        return ledger;
      },
      journal: (record) => sink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: new Map(),
    }).apply(ctx as DshMountContext, {});

    const agent = { session: live, options: {} };
    let nextCalls = 0;
    const before = live.seq;
    const config = await (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/pre-step',
      { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
      async () => { nextCalls += 1; return { kind: 'enter' }; });

    assert.deepEqual(config, { kind: 'enter' }, 'the config rides out');
    assert.equal(nextCalls, 1, 'the pass did not run behind the open row');
    assert.equal(live.seq, before, 'the step appended nothing');
    assert.equal(kindsOf(sink, 'prune-plan').length, 0, 'no pass planned');
    const off = kindsOf(sink, 'prune-off');
    assert.equal(off.length, 1);
    assert.equal(off[0]?.['reason'], 'rebuild-open');
    console.log('[rebuild-prestep] the open row skipped the pass by name');
    await store.flush(live);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('rebuild-hook: a copied /cremate message is not a new ask', async () => {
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-copy-ask-'));
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
      id: 'rebuild-copy-ask-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });
    live.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'Read src/a.ts and tell me what it exports.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    const a1Message = llm.createAssistantMessage({
      content: [
        { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
        { type: 'text', text: 'Reading the file.' },
      ],
      source: MODEL_SOURCE,
    });
    const a1 = live.append('assistant/message', { turn: 1, step: 1, message: a1Message,
      stream: [] }, { surfaceOp: 'append' });
    const callRow = live.append('tool/call', {
      turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: ARGS });
    live.append('tool/result', {
      turn: 1, step: 1,
      message: llm.createToolResultMessage({
        callId: 'call_1', content: [{ type: 'text', text: 'export const a = 1;' }], isError: false }),
    }, { surfaceOp: 'append', sourceEventSeqs: [callRow.seq] });
    live.append('step/end', { turn: 1, step: 1 });
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    const sink: RacoonsJournalRecord[] = [];
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    const handoffs = new Map<string, RebuildHandoff>();
    const root = join(home, 'storages', 'copy-ask');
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

    const agent = { session: live, options: {} };
    live.append('turn/start', { turn: 2 });
    live.append('step/start', { turn: 2, step: 1 });
    live.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: '/cremate' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' });

    await (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/pre-step',
      { agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter' }));
    assert.equal(kindsOf(sink, 'prune-requested').length, 1,
      'the typed ask is journaled once (sink: ' +
      sink.map((record) => record.kind).join(', ') + ')');

    const argsUnit: RebuildRemovedUnit = {
      kind: 'tool-call-arguments', unitId: 'unit-args-copy',
      nodeId: `dsh:${live.id}:arguments:call_1`, bytes: toBytes(ARGS),
      callId: 'call_1', callOrdinal: 1, toolName: 'read_file',
    };
    const argsVerdict: RebuildPendingVerdict = {
      unitId: 'unit-args-copy', kind: 'tool-call-arguments', action: 'forgetall',
      nodeSeq: a1.seq, digest: sha256Sync(toBytes(ARGS)),
    };
    handoffs.set(live.id, {
      verdicts: [argsVerdict], removedUnits: new Map([['unit-args-copy', argsUnit]]),
    });
    const seed = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    const config = await (ctx as WaterfallContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 2, step: 1, signal: new AbortController().signal },
      () => Promise.resolve(seed));
    assert.equal(config, seed, 'the config next() gave rides out');
    assert.equal(kindsOf(sink, 'rebuild-applied').length, 1, 'the block landed whole');

    assert.equal(kindsOf(sink, 'prune-requested').length, 1,
      'the journal holds prune-requested once (sink: ' +
      sink.map((record) => record.kind).join(', ') + ')');
    console.log('[rebuild-copy-ask] the block copied the typed ask; the line stands once');

    await store.flush(live);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('ISSUE-1109: a retried rebuild block drops the parked billed row', async () => {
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-retried-'));
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const services = await createDshSessionServices(ctx, tree.packages);
    const store = services.sessions;
    const open = async (id: string): Promise<RebuildTestSession> => {
      const { live } = await services.open<RebuildTestSession>(id, join(home, 'work'));
      return live;
    };
    const user = (live: RebuildTestSession, text: string): unknown =>
      live.append('user/message', llm.createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' });
    const assistant = (live: RebuildTestSession, turn: number, step: number,
      content: readonly unknown[], usage?: Record<string, unknown>): { seq: number } => {
      const message = llm.createAssistantMessage({ content, source: MODEL_SOURCE });
      return live.append('assistant/message', { turn, step, message, stream: [],
        ...(usage === undefined ? {} : { usage }) }, { surfaceOp: 'append' });
    };
    const seedTurnOne = (live: RebuildTestSession): number => {
      live.append('turn/start', { turn: 1 });
      live.append('step/start', { turn: 1, step: 1 });
      user(live, 'Read src/a.ts and tell me what it exports.');
      const a1 = assistant(live, 1, 1, [
        { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
        { type: 'text', text: 'Reading the file.' },
      ]);
      const callRow = live.append('tool/call', {
        turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: ARGS });
      live.append('tool/result', {
        turn: 1, step: 1,
        message: llm.createToolResultMessage({
          callId: 'call_1', content: [{ type: 'text', text: 'export const a = 1;' }], isError: false }),
      }, { surfaceOp: 'append', sourceEventSeqs: [callRow.seq] });
      live.append('step/end', { turn: 1, step: 1 });
      live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      return a1.seq;
    };
    const verdictOf = (live: RebuildTestSession, nodeSeq: number,
      suffix: string): { verdict: RebuildPendingVerdict; unit: RebuildRemovedUnit } => ({
      verdict: { unitId: `unit-args-1109-${suffix}`, kind: 'tool-call-arguments',
        action: 'forgetall', nodeSeq, digest: sha256Sync(toBytes(ARGS)) },
      unit: { kind: 'tool-call-arguments', unitId: `unit-args-1109-${suffix}`,
        nodeId: `dsh:${live.id}:arguments:call_1`, bytes: toBytes(ARGS),
        callId: 'call_1', callOrdinal: 1, toolName: 'read_file' },
    });

    const main = await open('issue-1109-main');
    const control = await open('issue-1109-control');
    const mainA1 = seedTurnOne(main);
    const controlA1 = seedTurnOne(control);

    const sink: RacoonsJournalRecord[] = [];
    const handoffs = new Map<string, RebuildHandoff>();
    const root = join(home, 'storages', 'retried');
    await createRacoonsPlugin({
      config: { barBytes: 64, contextWindowTokens: 1_000_000, pruneThresholdTokens: 100_000,
        tieredCompaction: true, nativeCompactionBackstop: false },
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

    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    const forSession = (records: readonly RacoonsJournalRecord[], kind: string,
      sessionId: string): readonly Record<string, unknown>[] =>
      kindsOf(records, kind).filter(record => record['sessionId'] === sessionId);
    const seedConfig = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    const agentOf = (live: RebuildTestSession): { session: RebuildTestSession; options: unknown } =>
      ({ session: live, options: {} });
    const dispatch = (live: RebuildTestSession, event: string, turn: number, step: number):
      Promise<unknown> => {
      const agent = agentOf(live);
      const next = async (): Promise<unknown> => event === 'agent/request'
        ? seedConfig : { kind: 'enter', messages: [] };
      return (ctx as WaterfallContext).waterfall(scopeTarget(agent, agent), event,
        { agent, messages: [], turn, step, signal: new AbortController().signal }, next);
    };
    const preStep = (live: RebuildTestSession, turn: number, step: number): Promise<unknown> =>
      dispatch(live, 'agent/pre-step', turn, step);
    const request = (live: RebuildTestSession, turn: number, step: number): Promise<unknown> =>
      dispatch(live, 'agent/request', turn, step);
    const arm = (live: RebuildTestSession, nodeSeq: number, suffix: string): void => {
      const { verdict, unit } = verdictOf(live, nodeSeq, suffix);
      handoffs.set(live.id, { verdicts: [verdict], removedUnits: new Map([[unit.unitId, unit]]) });
    };

    arm(main, mainA1, 'main');
    main.append('turn/start', { turn: 2 });
    main.append('step/start', { turn: 2, step: 1 });
    await preStep(main, 2, 1);
    main.append('compaction/start', { turn: 2, compactionId: 'cmp-main',
      sourceCommandId: 'cmd-main' });
    await request(main, 2, 1);
    assert.deepEqual(forSession(sink, 'rebuild-refused', main.id).map(line => line['reason']),
      ['native-compaction-open'], 'the first attempt refuses without spending the batch');
    assert.equal(handoffs.has(main.id), true, 'the retry batch survives the refusal');
    assistant(main, 2, 1, [{ type: 'text', text: 'I read it.' }],
      { inputTokens: 50_000, outputTokens: 10 });
    assert.equal(forSession(sink, 'usage-reconciled', main.id).length, 1,
      'the intervening usage row is reconciled');
    main.append('step/end', { turn: 2, step: 1 });
    main.append('step/start', { turn: 2, step: 2 });
    await preStep(main, 2, 2);
    const before = forSession(sink, 'prune-threshold', main.id).at(-1);
    assert.equal(before?.['billedPromptTokens'], 50_000,
      'the boundary before the retry still reads the parked row');
    assert.equal(before?.['crossed'], false, 'and it fires nothing');
    main.append('compaction/end', { turn: 2, compactionId: 'cmp-main',
      sourceCommandId: 'cmd-main', error: { message: 'closed' } });
    await request(main, 2, 2);
    assert.equal(forSession(sink, 'rebuild-applied', main.id)[0]?.['removed'], 1,
      'the retried block applied');
    assert.equal(handoffs.has(main.id), false, 'the applied batch is spent');
    assistant(main, 2, 2, [{ type: 'text', text: 'Done.' }]);
    assert.equal(forSession(sink, 'usage-missing', main.id).length, 1,
      'the applied request names its missing usage row');
    main.append('step/end', { turn: 2, step: 2 });
    main.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    await preStep(main, 3, 1);
    const mainThreshold = forSession(sink, 'prune-threshold', main.id).at(-1);
    assert.ok(mainThreshold !== undefined);
    assert.equal(mainThreshold['billedPromptTokens'], null,
      'the landed block dropped the parked row (ISSUE-816 at the request hook)');
    assert.equal(mainThreshold['barReading'], 'local-estimate');
    assert.equal(mainThreshold['crossed'], false, 'the post-removal estimate fires nothing');
    assert.equal(forSession(sink, 'prune-recorded', main.id).length, 0,
      'no pass runs on the removed depth');

    arm(control, controlA1, 'control');
    control.append('turn/start', { turn: 2 });
    control.append('step/start', { turn: 2, step: 1 });
    await preStep(control, 2, 1);
    control.append('compaction/start', { turn: 2, compactionId: 'cmp-control',
      sourceCommandId: 'cmd-control' });
    await request(control, 2, 1);
    assert.deepEqual(forSession(sink, 'rebuild-refused', control.id).map(line => line['reason']),
      ['native-compaction-open']);
    assistant(control, 2, 1, [{ type: 'text', text: 'I read it.' }],
      { inputTokens: 50_000, outputTokens: 10 });
    control.append('step/end', { turn: 2, step: 1 });
    control.append('step/start', { turn: 2, step: 2 });
    await preStep(control, 2, 2);
    const controlThreshold = forSession(sink, 'prune-threshold', control.id).at(-1);
    assert.ok(controlThreshold !== undefined);
    assert.equal(controlThreshold['billedPromptTokens'], 50_000,
      'a block that landed nothing keeps the parked row (ISSUE-092)');
    assert.equal(controlThreshold['barReading'], 'host-billed-prompt');
    assert.equal(controlThreshold['crossed'], false, 'the un-removed surface fires nothing');
    console.log('[ISSUE-1109] the retried apply dropped the row; the refused control kept it');
    await store.flush(main);
    await store.flush(control);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  on(event: string, listener: unknown, options?: unknown): unknown;
  sessions?: unknown;
  waterfall?(scope: unknown, event: string, payload: unknown, next: () => Promise<unknown>): Promise<unknown>;
}

type WaterfallContext = OnContext & { waterfall: NonNullable<OnContext['waterfall']> };

interface RebuildTestSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  readonly surface: { readonly nodes: readonly number[] };
  eventAt(seq: number): { type: string; seq: number; data?: unknown } | undefined;
  append(type: string, data: unknown, options?: Record<string, unknown>): { seq: number };
}

runSuite("test/rebuild-hook.test.ts");
