import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import type {
  ArchiveRecord, Clock, Ledger, LedgerEntry, LedgerEvent, RecallManifest, RecallPart,
} from '@cremator/core';
import { canonicalManifestBytes, sha256Sync, toBytes } from '@cremator/core';
import { createRacoonsPlugin, resolveStorage, surfaceTranscript } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { isDshToolResultItem } from '../src/envelope.js';
import type { MountJournal } from '../src/journal-kinds.js';
import { readRebuildRows, writeRebuildBegin } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import type { RebuildLedgerBegin, RebuildLedgerFinish } from '../src/rebuild-commit.js';
import type { RebuildRemovedUnit, RebuildRow } from '../src/rebuild-events.js';
import type { RebuildPendingVerdict, RebuildPlan } from '../src/rebuild-plan.js';
import { backfillRebuildEngineRows, rebuildLedgerHooks, rebuildRepairLedger } from '../src/rebuild-state.js';
import type { RebuildLedgerDeps } from '../src/rebuild-state.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import type { ResolvedRacoonsStorage } from '../src/storage.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const ARGS = '{"path":"src/a.ts"}';
const LIST_ARGS = '{"path":"src"}';
const BIG = 'export const a = 1;\n'.repeat(32);
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

const ENGINE_ROW_KEY = 'rebuild-prepared:';
const BACKFILLED = 'rebuild-engine-row-backfilled';
const BACKFILL_FAILED = 'rebuild-engine-row-backfill-failed';


function oldShapeLedger(store: Ledger, onDropped: () => void): Ledger {
  const events: Ledger['events'] = sessionId => store.events(sessionId);
  const recall: Ledger['recall'] = (id, options) => store.recall(id, options);
  return {
    prepare: application => store.prepare(application),
    append: async event => {
      if (event.kind === 'prepared' && event.eventKey.startsWith(ENGINE_ROW_KEY)) {
        onDropped();
        return { sequence: -1, event };
      }
      return store.append(event);
    },
    events, recall,
    close: () => store.close(),
  };
}

function unreadableLedger(store: Ledger): Ledger {
  const recall: Ledger['recall'] = (id, options) => store.recall(id, options);
  return {
    prepare: application => store.prepare(application),
    append: event => store.append(event),
    async *events(): AsyncIterable<LedgerEntry> {
      throw new Error('the store is unavailable');
    },
    recall,
    close: () => store.close(),
  };
}

function countedLedger(store: Ledger, onRead: () => void): Ledger {
  const recall: Ledger['recall'] = (id, options) => store.recall(id, options);
  return {
    prepare: application => store.prepare(application),
    append: event => store.append(event),
    async *events(sessionId) {
      onRead();
      yield* store.events(sessionId);
    },
    recall,
    close: () => store.close(),
  };
}

async function intentRows(store: Ledger, sessionId: string, intentId: string): Promise<LedgerEvent[]> {
  const rows: LedgerEvent[] = [];
  for await (const { event } of store.events(sessionId)) {
    if ((event.kind === 'prepared' || event.kind === 'abandoned') && event.intentId === intentId) {
      rows.push(event);
    } else if (event.kind === 'applied' && event.receipt.intentId === intentId) {
      rows.push(event);
    }
  }
  return rows;
}

async function allRows(store: Ledger, sessionId: string): Promise<LedgerEntry[]> {
  const rows: LedgerEntry[] = [];
  for await (const entry of store.events(sessionId)) rows.push(entry);
  return rows;
}

function carriesEngine(event: LedgerEvent): boolean {
  return 'engine' in event;
}


interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  on(event: string, listener: unknown, options?: unknown): unknown;
  waterfall(scope: unknown, event: string, payload: unknown,
    next: () => Promise<unknown>): Promise<unknown>;
}

interface BackfillSession {
  readonly id: string;
  readonly seq: number;
  readonly header: { readonly cwd?: string };
  readonly surface: { readonly nodes: readonly number[] };
  append(type: string, data: unknown, options?: Record<string, unknown>):
    { readonly seq: number; readonly type: string };
}

interface Mounted {
  readonly release: () => Promise<void>;
  readonly stores: Ledger[];
  readonly dropped: () => number;
}

interface BackfillHarness {
  readonly live: BackfillSession;
  openStep(turn: number, step: number): void;
  closeStep(turn: number, step: number, turnEnd?: boolean): void;
  user(text: string): void;
  assistant(turn: number, step: number, content: readonly unknown[]): { seq: number };
  toolCall(turn: number, step: number, callId: string, name: string, args: string, text: string): void;
  mount(sink: RacoonsJournalRecord[], handoffs: Map<string, RebuildHandoff>,
    oldShape: boolean, wrap?: (store: Ledger) => Ledger): Promise<Mounted>;
  preStep(turn: number, step: number): Promise<unknown>;
  request(turn: number, step: number): Promise<unknown>;
  blockBegin(): RebuildBeginRecord;
  resultText(callId: string): string | null;
}

function trace(sink: readonly RacoonsJournalRecord[]): string {
  return sink.map(record => `${record.kind}:${String(
    (record as Record<string, unknown>)['status'] ?? (record as Record<string, unknown>)['reason'] ?? '')}`)
    .join(', ');
}

function atRestOf(sink: readonly RacoonsJournalRecord[]): string[] {
  return sink.filter(record => record.kind === 'at-rest').map(record => String(record['status']));
}

function linesOf(sink: readonly RacoonsJournalRecord[], kind: string): RacoonsJournalRecord[] {
  return sink.filter(record => record.kind === kind);
}

async function withBackfillHarness(run: (h: BackfillHarness) => Promise<void>): Promise<void> {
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-engine-backfill-'));
  const outerHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const mounted: Mounted[] = [];
  const settle = async (): Promise<void> => {
    for (const hold of mounted) {
      try { await hold.release(); } catch {  }
    }
  };
  const cleanup = async (): Promise<void> => {
    await settle();
    if (outerHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = outerHome;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<BackfillSession>(ctx, {
      id: 'rebuild-engine-backfill-session', cwd: join(home, 'work'), packages: tree.packages,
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

    const crematorRoot = join(home, 'storages', 'engine-backfill');
    const durableRoot = resolveStorage({ root: crematorRoot }, undefined).root ?? crematorRoot;
    const sessionTarget = (): ResolvedRacoonsStorage => resolveSessionStorage(durableRoot, live.id);

    const harness: BackfillHarness = {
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
      mount: async (sink, handoffs, oldShape, wrap) => {
        const stores: Ledger[] = [];
        let dropped = 0;
        const disposes: (() => Promise<void> | void)[] = [];
        const ctxLike = Object.create(ctx) as DshMountContext;
        (ctxLike as unknown as { effect: unknown }).effect =
          (register: () => unknown): unknown => {
            const result = register();
            if (typeof result === 'function') disposes.push(result as () => Promise<void> | void);
            return result;
          };
        await createRacoonsPlugin({
          storage: { root: crematorRoot },
          openLedger: async (): Promise<Ledger> => {
            const ledger = await openLedger(sessionTarget(), { nowMs: () => Date.now() });
            stores.push(ledger);
            const handed = oldShape ? oldShapeLedger(ledger, () => { dropped += 1; }) : ledger;
            return wrap === undefined ? handed : wrap(handed);
          },
          journal: (record) => sink.push(record),
          rebuildHostBase: tree.packages,
          rebuildHandoffs: handoffs,
        }).apply(ctxLike, {});
        let released = false;
        const hold: Mounted = {
          stores,
          dropped: () => dropped,
          release: async () => {
            if (released) return;
            released = true;
            for (const dispose of disposes.reverse()) await dispose();
            for (const ledger of stores) await ledger.close();
          },
        };
        mounted.push(hold);
        return hold;
      },
      preStep,
      request,
      blockBegin: (): RebuildBeginRecord => {
        const row = readRebuildRows(sessionTarget(), 0)[0];
        assert.ok(row !== undefined, 'the session state holds no rebuild row');
        return row.begin;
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
      await cleanup();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}

interface Landed {
  readonly first: Mounted;
  readonly firstSink: RacoonsJournalRecord[];
  readonly boundarySeq: number;
}

async function landedBlock(h: BackfillHarness, oldShape: boolean): Promise<Landed> {
  h.openStep(1, 1);
  h.user('List src, read src/a.ts and tell me what it exports.');
  const a1 = h.assistant(1, 1, [
    { type: 'tool-call', id: 'call_0', name: 'list_dir', arguments: LIST_ARGS },
    { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
  ]);
  h.toolCall(1, 1, 'call_0', 'list_dir', LIST_ARGS, 'a.ts\nb.ts');
  h.toolCall(1, 1, 'call_1', 'read_file', ARGS, BIG);
  h.closeStep(1, 1, true);

  const firstSink: RacoonsJournalRecord[] = [];
  const firstHandoffs = new Map<string, RebuildHandoff>();
  const first = await h.mount(firstSink, firstHandoffs, oldShape);
  h.openStep(2, 1);

  await h.preStep(2, 1);
  assert.deepEqual(atRestOf(firstSink), ['unchanged'],
    `before any block the at-rest pass is healthy (journal: ${trace(firstSink)})`);

  const argsUnit: RebuildRemovedUnit = {
    kind: 'tool-call-arguments', unitId: 'unit-args-0',
    nodeId: `dsh:${h.live.id}:arguments:call_0`, bytes: toBytes(LIST_ARGS),
    callId: 'call_0', callOrdinal: 1, toolName: 'list_dir',
  };
  const argsVerdict: RebuildPendingVerdict = {
    unitId: 'unit-args-0', kind: 'tool-call-arguments', action: 'forgetall',
    nodeSeq: a1.seq, digest: sha256Sync(toBytes(LIST_ARGS)),
  };
  firstHandoffs.set(h.live.id, {
    verdicts: [argsVerdict], removedUnits: new Map([['unit-args-0', argsUnit]]),
  });
  await h.request(2, 1);
  assert.equal(linesOf(firstSink, 'rebuild-applied').length, 1,
    `the block landed (journal: ${trace(firstSink)})`);

  h.assistant(2, 1, [{ type: 'tool-call', id: 'call_2', name: 'read_file', arguments: ARGS }]);
  h.toolCall(2, 1, 'call_2', 'read_file', ARGS, BIG);
  h.closeStep(2, 1);
  return { first, firstSink, boundarySeq: a1.seq };
}

test('ISSUE-817: a block that landed before ISSUE-812 heals when the session is opened again', async () => {
  await withBackfillHarness(async (h) => {
    const { live } = h;
    const { first, firstSink, boundarySeq } = await landedBlock(h, true);
    const { intentId } = h.blockBegin();

    assert.equal(first.dropped(), 1, 'the old begin left out the engine row, and only that one');
    const firstStore = first.stores[0];
    assert.ok(firstStore !== undefined, 'the first mount opened the session store');
    const oldRows = await intentRows(firstStore, live.id, intentId);
    assert.deepEqual(oldRows.map(row => row.kind), ['prepared', 'applied'],
      'the block intent holds the bare prepared row and the applied row');
    assert.equal(oldRows.some(carriesEngine), false, 'no row carries an engine block');

    h.openStep(2, 2);
    await h.preStep(2, 2);
    assert.deepEqual(atRestOf(firstSink).slice(-1), ['recovery-pending'],
      `the pass after an old-shape block stands down (journal: ${trace(firstSink)})`);
    assert.equal(h.resultText('call_1'), BIG, 'the stand-down removed nothing');

    h.closeStep(2, 2);
    await first.release();
    const secondSink: RacoonsJournalRecord[] = [];
    const second = await h.mount(secondSink, new Map<string, RebuildHandoff>(), false);
    h.openStep(2, 3);

    await h.preStep(2, 3);
    assert.deepEqual(atRestOf(secondSink).slice(-1), ['applied'],
      `after the reopen the at-rest pass removes (journal: ${trace(secondSink)})`);
    assert.notEqual(h.resultText('call_1'), BIG, 'the copied read left the surface');
    assert.equal(h.resultText('call_2'), BIG, 'the later read stays, bytes whole');

    const secondStore = second.stores[0];
    assert.ok(secondStore !== undefined, 'the second mount opened the session store');
    const healed = await intentRows(secondStore, live.id, intentId);
    assert.deepEqual(healed.map(row => row.kind), ['prepared', 'applied', 'prepared'],
      'the two old rows stand where they were, and the engine row follows them');
    const [bare, applied, engine] = healed;
    assert.ok(bare !== undefined && applied !== undefined && engine !== undefined,
      'the intent holds three rows');
    assert.ok(bare.kind === 'prepared', 'the first row is the bare prepared row');
    assert.ok(applied.kind === 'applied', 'the second row is the applied row');
    assert.ok(engine.kind === 'prepared' && carriesEngine(engine),
      'the new row carries the engine block');
    assert.equal(carriesEngine(bare), false, 'the bare row carries no engine block');
    assert.equal(engine.eventKey, `${ENGINE_ROW_KEY}${intentId}`,
      'the new row stands under the engine row\'s own key');
    assert.equal(engine.atMs, bare.atMs, 'the engine row carries the intent\'s own prepared time');
    assert.equal(engine.applicationSha256, bare.applicationSha256,
      'the new row names the intent\'s digest');
    const block = (engine as unknown as { engine: { intent: Record<string, unknown>;
      sealedEpisodeIds: readonly unknown[] } }).engine;
    assert.deepEqual(block.intent, { intentId, sessionId: live.id,
      eventId: `dsh:${live.id}:rebuild:${String(boundarySeq)}`,
      baseRevision: applied.receipt.baseRevision, applicationSha256: bare.applicationSha256 },
    'the row names the intent the begin row spells: the block\'s own event id and base revision');
    assert.deepEqual(block.sealedEpisodeIds, [], 'a block seals no episode');

    const named = linesOf(secondSink, BACKFILLED);
    assert.equal(named.length, 1, `one line names the backfilled row (journal: ${trace(secondSink)})`);
    assert.equal(named[0]?.['intentId'], intentId, 'the line names the block\'s intent');
    assert.equal(named[0]?.['boundarySeq'], boundarySeq, 'the line names the block\'s boundary');
    assert.deepEqual(linesOf(secondSink, BACKFILL_FAILED), [], 'no row failed to be written');
    const pass = secondSink.findIndex(record => record.kind === 'at-rest');
    assert.ok(secondSink.indexOf(named[0] as RacoonsJournalRecord) < pass,
      'the row was written before the pass read the ledger');

    h.closeStep(2, 3);
    const healedAll = await allRows(secondStore, live.id);
    assert.ok(healedAll.length > healed.length, 'the pass applied a removal of its own');
    await second.release();
    const thirdSink: RacoonsJournalRecord[] = [];
    const third = await h.mount(thirdSink, new Map<string, RebuildHandoff>(), false);
    h.openStep(2, 4);
    await h.preStep(2, 4);
    const thirdStore = third.stores[0];
    assert.ok(thirdStore !== undefined, 'the third mount opened the session store');
    assert.deepEqual(await allRows(thirdStore, live.id), healedAll,
      'the second open wrote nothing and rewrote nothing');
    assert.deepEqual(linesOf(thirdSink, BACKFILLED), [], 'the second open journaled no backfill');
    assert.deepEqual(linesOf(thirdSink, BACKFILL_FAILED), [], 'the second open journaled no failure');
  });
});

test('ISSUE-817: a ledger the fixed block wrote gains nothing when the session is opened again', async () => {
  await withBackfillHarness(async (h) => {
    const { live } = h;
    const { first, firstSink } = await landedBlock(h, false);
    const { intentId } = h.blockBegin();

    assert.equal(first.dropped(), 0, 'nothing was dropped: the block wrote its engine row');
    const firstStore = first.stores[0];
    assert.ok(firstStore !== undefined, 'the first mount opened the session store');
    const fixed = await intentRows(firstStore, live.id, intentId);
    assert.deepEqual(fixed.map(row => row.kind), ['prepared', 'prepared', 'applied'],
      'the fixed block wrote its bare row, its engine row and the applied row');
    assert.equal(fixed.filter(carriesEngine).length, 1, 'one row carries the engine block');

    h.closeStep(2, 1);
    await first.release();
    const secondSink: RacoonsJournalRecord[] = [];
    const second = await h.mount(secondSink, new Map<string, RebuildHandoff>(), false);
    h.openStep(2, 2);
    await h.preStep(2, 2);

    assert.deepEqual(atRestOf(secondSink).slice(-1), ['applied'],
      `the pass after the reopen removes (journal: ${trace(secondSink)})`);
    assert.notEqual(h.resultText('call_1'), BIG, 'the copied read left the surface');
    const secondStore = second.stores[0];
    assert.ok(secondStore !== undefined, 'the second mount opened the session store');
    assert.deepEqual(await intentRows(secondStore, live.id, intentId), fixed,
      'the block\'s rows are as the fixed block wrote them');
    assert.deepEqual(linesOf(secondSink, BACKFILLED), [], 'the open wrote no engine row');
    assert.deepEqual(linesOf(secondSink, BACKFILL_FAILED), [], 'the open journaled no failure');
  });
});

test('ISSUE-817: a session with no rebuild row opens with no read of the ledger for the backfill', async () => {
  await withBackfillHarness(async (h) => {
    const { live } = h;
    h.openStep(1, 1);
    h.user('Read src/a.ts and tell me what it exports.');
    h.assistant(1, 1, [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS }]);
    h.toolCall(1, 1, 'call_1', 'read_file', ARGS, BIG);
    h.closeStep(1, 1, true);

    const sink: RacoonsJournalRecord[] = [];
    const first = await h.mount(sink, new Map<string, RebuildHandoff>(), false, unreadableLedger);
    h.openStep(2, 1);
    await h.preStep(2, 1);
    const store = first.stores[0];
    assert.ok(store !== undefined, 'the mount opened the session store');

    assert.equal(atRestOf(sink).length, 1, `the open went on and the pass ran (journal: ${trace(sink)})`);
    assert.deepEqual(linesOf(sink, BACKFILL_FAILED), [],
      `the backfill read nothing, so nothing failed (journal: ${trace(sink)})`);
    assert.deepEqual(linesOf(sink, BACKFILLED), [], 'the backfill wrote no row');
    assert.equal((await allRows(store, live.id))
      .filter(entry => entry.event.eventKey.startsWith(ENGINE_ROW_KEY)).length, 0,
      'the ledger holds no engine row');
  });
});

test('ISSUE-817: through the mount, a ledger that cannot be read is named once and the open goes on', async () => {
  await withBackfillHarness(async (h) => {
    const { first } = await landedBlock(h, false);
    const { intentId, boundarySeq } = h.blockBegin();
    h.closeStep(2, 1);
    assert.ok(first.stores[0] !== undefined, 'the first mount opened the session store');
    const held = await allRows(first.stores[0], h.live.id);
    await first.release();

    const sink: RacoonsJournalRecord[] = [];
    const second = await h.mount(sink, new Map<string, RebuildHandoff>(), false, unreadableLedger);
    h.openStep(2, 2);
    await h.preStep(2, 2);

    assert.equal(atRestOf(sink).length, 1, `the open went on and the pass ran (journal: ${trace(sink)})`);
    assert.deepEqual(linesOf(sink, BACKFILLED), [], 'no row was written');
    const failed = linesOf(sink, BACKFILL_FAILED);
    assert.equal(failed.length, 1, `one line names the failed read (journal: ${trace(sink)})`);
    assert.equal(failed[0]?.['intentId'], intentId, 'the line names the block\'s intent');
    assert.equal(failed[0]?.['boundarySeq'], boundarySeq, 'the line names the block\'s boundary');
    assert.match(String(failed[0]?.['message']), /the store is unavailable/,
      'the line carries the failure\'s own words');
    assert.ok(second.stores[0] !== undefined, 'the second mount opened the session store');
    assert.deepEqual(await allRows(second.stores[0], h.live.id), held, 'nothing was written');
  });
});


const SESSION = 's';

type RemovedArguments = Extract<RebuildRemovedUnit, { readonly kind: 'tool-call-arguments' }>;

function unitAt(n: number): RemovedArguments {
  return {
    kind: 'tool-call-arguments', unitId: `unit-a${String(n)}`,
    nodeId: `dsh:${SESSION}:scope:${String(n)}:call:call_${String(n)}`,
    bytes: toBytes(`{"path":"src/a${String(n)}.ts","bytes":"export const x = ${String(n)}"}`),
    callId: `call_${String(n)}`, callOrdinal: 1, toolName: 'write_file',
  };
}

function archiveOf(unit: RemovedArguments): ArchiveRecord {
  const sha = sha256Sync(unit.bytes);
  const removedRanges = [{ range: { startByte: 0, endByteExclusive: unit.bytes.byteLength }, sha256: sha }];
  const source = { nodeId: unit.nodeId, sha256: sha, byteLength: unit.bytes.byteLength };
  const manifest: RecallManifest = {
    version: 1, sessionId: SESSION, parts: [{ source, blobSha256: sha, removedRanges }],
  };
  const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
  const parts: RecallPart[] = [{ source, bytes: unit.bytes, removedRanges }];
  return {
    ruleId: 'rebuild', removalId: `rebuild:${unit.nodeId}`, operationKind: 'verdict',
    episodeId: null, title: 'tool-call arguments',
    recall: { id: `recall:sha256:${manifestSha256}`, manifestSha256, manifest, parts },
  };
}

interface Block {
  readonly begin: RebuildLedgerBegin;
  readonly finish: RebuildLedgerFinish;
}

function blockAt(n: number): Block {
  const unit = unitAt(n);
  const shadowedRange = { start: n, end: n + 5 };
  const shadowedSeqs = [n, n + 2];
  const plan: RebuildPlan = { boundarySeq: n, shadowedRange, shadowedSeqs, copies: [],
    removals: [{ unitId: unit.unitId, kind: unit.kind, nodeSeq: n, digest: sha256Sync(unit.bytes) }] };
  const rows: readonly RebuildRow[] = [
    { kind: 'price', type: 'compaction/prune',
      data: { shadowedRange, shadowedSeqs, shadowedTokenCount: 42 },
      surfaceOp: null, sourceEventSeqs: [], ownSources: [] },
    { kind: 'replacement', type: 'user/message',
      data: { id: `new-${String(n)}`, role: 'user',
        content: [{ type: 'text', text: 'receipt line' }], source: { kind: 'cremator-receipt' } },
      surfaceOp: { op: 'replace', startSeq: n, endSeq: n + 5 },
      sourceEventSeqs: shadowedSeqs, ownSources: [0] },
  ];
  return {
    begin: { sessionId: SESSION, plan,
      block: { rows, archives: [archiveOf(unit)], receiptText: 'receipt line' },
      edits: [{ unitId: unit.unitId, callId: unit.callId, blockOrdinals: [] }],
      units: [unit], entryLength: 100 },
    finish: { landed: [
      { index: 0, kind: 'price', type: 'compaction/prune', seq: 100 },
      { index: 1, kind: 'replacement', type: 'user/message', seq: 101 },
    ] },
  };
}

interface Root {
  readonly storage: ResolvedRacoonsStorage;
  readonly store: Ledger;
  readonly deps: RebuildLedgerDeps;
  readonly lines: RacoonsJournalRecord[];
  rows(): Promise<LedgerEntry[]>;
}

async function withRoot(run: (root: Root) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-rebuild-backfill-'));
  const storage = resolveSessionStorage(dir, SESSION);
  let now = 1000;
  const clock: Clock = { nowMs: () => ++now };
  const store = await openLedger(storage, clock);
  const lines: RacoonsJournalRecord[] = [];
  const journal: MountJournal = (kind, fields): void => {
    lines.push({ kind, atMs: clock.nowMs(), ...fields } as RacoonsJournalRecord);
  };
  const deps: RebuildLedgerDeps = { sessionId: SESSION, storage, ledger: store, clock, journal };
  try {
    await run({ storage, store, deps, lines,
      rows: () => allRows(store, SESSION) });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function hooksOf(root: Root, oldShape: boolean) {
  return rebuildLedgerHooks(oldShape
    ? { ...root.deps, ledger: oldShapeLedger(root.store, () => undefined) }
    : root.deps);
}

async function landBlock(root: Root, block: Block, oldShape: boolean): Promise<void> {
  const hooks = hooksOf(root, oldShape);
  await hooks.begin(block.begin);
  await hooks.finish(block.finish);
}

function beginsOf(root: Root): RebuildBeginRecord[] {
  return readRebuildRows(root.storage, 0).map(row => row.begin);
}

async function eventsByKey(store: Ledger): Promise<LedgerEvent[]> {
  const events = (await allRows(store, SESSION)).map(entry => entry.event);
  return events.sort((left, right) => left.eventKey < right.eventKey ? -1 : 1);
}

test('the backfilled row is the row the fixed block writes, and the journal names it', async () => {
  await withRoot(async fixed => {
    await landBlock(fixed, blockAt(1), false);
    const expected = await eventsByKey(fixed.store);
    assert.deepEqual(expected.map(event => event.kind), ['prepared', 'applied', 'prepared'],
      'the fixed block wrote its bare row, the applied row and the engine row');

    await withRoot(async old => {
      await landBlock(old, blockAt(1), true);
      assert.deepEqual((await old.rows()).map(row => row.event.kind), ['prepared', 'applied'],
        'the ledger holds the old shape');
      const begin = beginsOf(old)[0];
      assert.ok(begin !== undefined, 'the block left its begin row');

      await backfillRebuildEngineRows(old.deps, beginsOf(old));

      assert.deepEqual(await eventsByKey(old.store), expected,
        'the backfilled ledger is the ledger the fixed block writes');
      assert.deepEqual((await old.rows()).map(row => row.event.kind), ['prepared', 'applied', 'prepared'],
        'the two old rows keep their places and the new row is appended');

      assert.equal(old.lines.length, 1, `one journal line (lines: ${old.lines.map(line => line.kind).join(', ')})`);
      assert.equal(old.lines[0]?.kind, BACKFILLED, 'the line names a backfilled row');
      assert.equal(old.lines[0]?.['intentId'], begin.intentId, 'the line names the block\'s intent');
      assert.equal(old.lines[0]?.['boundarySeq'], begin.boundarySeq, 'the line names the block\'s boundary');
    });
  });
});

test('the backfill is idempotent: a second run writes nothing', async () => {
  await withRoot(async root => {
    await landBlock(root, blockAt(1), true);
    await backfillRebuildEngineRows(root.deps, beginsOf(root));
    const held = await root.rows();
    assert.equal(held.length, 3, 'the first run wrote the row');
    assert.equal(root.lines.length, 1, 'the first run journaled one line');

    await backfillRebuildEngineRows(root.deps, beginsOf(root));

    assert.deepEqual(await root.rows(), held, 'the second run wrote nothing');
    assert.equal(root.lines.length, 1, 'the second run journaled nothing');
  });
});

test('only an applied block intent with the bare row is written; no other intent is touched', async () => {
  await withRoot(async root => {
    await landBlock(root, blockAt(1), true);
    const landed = beginsOf(root)[0];
    assert.ok(landed !== undefined, 'the landed block left its begin row');

    const other = await root.store.prepare({
      sessionId: SESSION, eventId: 'event-other', baseRevision: 'rev:1', phase: 'at-rest',
      applicationSha256: sha256Sync(toBytes('another application')),
      archives: [], appendRecords: [], sealedEpisodeIds: [],
    });
    await root.store.append({
      kind: 'applied', sessionId: SESSION, eventKey: `other-applied:${other.intentId}`,
      atMs: root.deps.clock.nowMs(),
      receipt: { intentId: other.intentId, sessionId: SESSION, baseRevision: other.baseRevision,
        resultRevision: 'rev:2', applicationSha256: other.applicationSha256,
        appliedAtMs: root.deps.clock.nowMs() },
    });

    await hooksOf(root, true).begin(blockAt(2).begin);
    const abandonedBegin = beginsOf(root).at(-1);
    assert.ok(abandonedBegin !== undefined, 'the abandoned block left its begin row');
    await rebuildRepairLedger(root.deps, abandonedBegin).abandon('the host closed the cut');

    await hooksOf(root, true).begin(blockAt(3).begin);
    const openBegin = beginsOf(root).at(-1);
    assert.ok(openBegin !== undefined, 'the open block left its begin row');

    const before = await root.rows();
    await backfillRebuildEngineRows(root.deps, beginsOf(root));
    const after = await root.rows();

    assert.deepEqual(after.slice(0, before.length), before, 'no row that stood was rewritten');
    assert.equal(after.length, before.length + 1, 'one row was written');
    const added = after[before.length];
    assert.ok(added !== undefined);
    assert.ok(added.event.kind === 'prepared', 'the one row written is a prepared row');
    assert.equal(added.event.intentId, landed.intentId, 'the one row written is the landed block\'s');
    assert.equal(carriesEngine(added.event), true, 'the one row written carries the engine block');

    const kindsOf = async (intentId: string): Promise<string[]> =>
      (await intentRows(root.store, SESSION, intentId)).map(event => event.kind);
    assert.deepEqual(await kindsOf(landed.intentId), ['prepared', 'applied', 'prepared'],
      'the landed block gained its engine row');
    assert.deepEqual(await kindsOf(abandonedBegin.intentId), ['prepared', 'abandoned'],
      'the abandoned block is as the repair left it');
    assert.deepEqual(await kindsOf(openBegin.intentId), ['prepared'],
      'the open block is as the old begin left it');
    assert.deepEqual(await kindsOf(other.intentId), ['prepared', 'applied'],
      'the intent no begin row names is as it was');

    assert.deepEqual(root.lines.map(line => line.kind), [BACKFILLED],
      'one line, and no failure');
    assert.equal(root.lines[0]?.['intentId'], landed.intentId, 'the line names the landed block');
  });
});

test('a row that already stands under the engine key is never rewritten; the refusal is named', async () => {
  await withRoot(async root => {
    await landBlock(root, blockAt(1), true);
    const begin = beginsOf(root)[0];
    assert.ok(begin !== undefined, 'the block left its begin row');
    const bare = (await intentRows(root.store, SESSION, begin.intentId))[0];
    assert.ok(bare !== undefined && bare.kind === 'prepared',
      'the intent\'s first row is the bare prepared row');

    await root.store.append({ kind: 'prepared', sessionId: SESSION,
      eventKey: `${ENGINE_ROW_KEY}${begin.intentId}`, atMs: bare.atMs,
      intentId: begin.intentId, applicationSha256: bare.applicationSha256 });
    const held = await root.rows();

    await backfillRebuildEngineRows(root.deps, beginsOf(root));

    assert.deepEqual(await root.rows(), held, 'the ledger is as it was');
    assert.equal(root.lines.length, 1, 'one line names the refusal');
    assert.equal(root.lines[0]?.kind, BACKFILL_FAILED, 'the line names a failed backfill');
    assert.equal(root.lines[0]?.['intentId'], begin.intentId, 'the line names the block\'s intent');
    assert.match(String(root.lines[0]?.['message']), /Conflicting event/,
      'the line carries the ledger\'s own refusal');
  });
});

test('a begin row that names another session is skipped before the ledger is read', async () => {
  await withRoot(async root => {
    writeRebuildBegin(root.storage, SESSION, {
      sessionId: 'parent', boundarySeq: 4, lastSeq: 9, shadowedSeqs: [4, 6],
      intentId: 'intent:parent', removals: [], rows: [], openedAtMs: 1000,
    }, root.deps.journal);
    const begins = beginsOf(root);
    assert.equal(begins.length, 1, 'the state holds the parent\'s row');
    assert.equal(begins[0]?.sessionId, 'parent', 'the row names the parent\'s session');

    await backfillRebuildEngineRows(
      { ...root.deps, ledger: unreadableLedger(root.store) }, begins);

    assert.deepEqual(root.lines, [], 'nothing was read and nothing was journaled');
    assert.deepEqual(await root.rows(), [], 'nothing was written');
  });
});

test('an unreadable ledger is named once, and the open goes on', async () => {
  await withRoot(async root => {
    await landBlock(root, blockAt(1), true);
    await landBlock(root, blockAt(2), true);
    const held = await root.rows();

    await backfillRebuildEngineRows(
      { ...root.deps, ledger: unreadableLedger(root.store) }, beginsOf(root));

    assert.deepEqual(await root.rows(), held, 'nothing was written');
    assert.deepEqual(root.lines.map(line => line.kind), [BACKFILL_FAILED],
      'a failed read is named once, not once per block');
    assert.equal(root.lines[0]?.['intentId'], beginsOf(root)[0]?.intentId,
      'the line names the first block the open could not read');
    assert.match(String(root.lines[0]?.['message']), /the store is unavailable/,
      'the line carries the failure\'s own words');
  });
});

test('the ledger is read once per open, whatever the block count', async () => {
  await withRoot(async root => {
    for (let n = 1; n <= 25; n += 1) await landBlock(root, blockAt(n), true);
    const begins = beginsOf(root);
    assert.equal(begins.length, 25, 'the state holds 25 begin rows');
    assert.equal((await root.rows()).length, 50, 'each block holds its bare row and its applied row');
    let reads = 0;
    const deps: RebuildLedgerDeps = { ...root.deps,
      ledger: countedLedger(root.store, () => { reads += 1; }) };

    await backfillRebuildEngineRows(deps, begins);
    assert.equal(reads, 1, `the healing open reads the ledger once (reads: ${String(reads)})`);
    assert.deepEqual(root.lines.map(line => [line.kind, line['intentId']]),
      begins.map(begin => [BACKFILLED, begin.intentId]),
      'one line per block, in the order of the begin rows, and no failure');
    const healed = await root.rows();
    assert.equal(healed.length, 75, 'every block gained its engine row');
    assert.equal(healed.filter(entry => carriesEngine(entry.event)).length, 25,
      'each of the 25 engine rows stands');

    reads = 0;
    root.lines.length = 0;
    await backfillRebuildEngineRows(deps, begins);
    assert.equal(reads, 1, `an open over a healed ledger reads the ledger once (reads: ${String(reads)})`);
    assert.deepEqual(await root.rows(), healed, 'nothing was written');
    assert.deepEqual(root.lines, [], 'nothing was journaled');
  });
});

test('three begin rows, two healed and one not: one read, one row written, the healed two untouched', async () => {
  await withRoot(async root => {
    await landBlock(root, blockAt(1), true);
    await landBlock(root, blockAt(2), true);
    await backfillRebuildEngineRows(root.deps, beginsOf(root));
    await landBlock(root, blockAt(3), true);
    const begins = beginsOf(root);
    assert.equal(begins.length, 3, 'the state holds three begin rows');
    const owed = begins[2];
    assert.ok(owed !== undefined, 'the third block left its begin row');
    const before = await root.rows();
    assert.equal(before.length, 8, 'the healed two hold three rows each, the third two');
    assert.equal((await intentRows(root.store, SESSION, owed.intentId)).some(carriesEngine), false,
      'the third block holds no engine row yet');

    let reads = 0;
    root.lines.length = 0;
    await backfillRebuildEngineRows(
      { ...root.deps, ledger: countedLedger(root.store, () => { reads += 1; }) }, begins);

    assert.equal(reads, 1, `one read judges all three (reads: ${String(reads)})`);
    const after = await root.rows();
    assert.deepEqual(after.slice(0, before.length), before,
      'no row that stood was rewritten: the healed two are untouched');
    assert.equal(after.length, before.length + 1, 'exactly one row was written');
    const written = after[before.length];
    assert.ok(written !== undefined, 'the row written exists');
    assert.equal(written.event.kind, 'prepared', 'the row written is a prepared row');
    assert.equal(written.event.intentId, owed.intentId, 'the row written is the third block\'s');
    assert.equal(carriesEngine(written.event), true, 'the row written carries the engine block');
    assert.deepEqual(root.lines.map(line => [line.kind, line['intentId']]),
      [[BACKFILLED, owed.intentId]], 'one line names the third block, and no failure');
  });
});

runSuite("test/rebuild-engine-backfill.test.ts");
