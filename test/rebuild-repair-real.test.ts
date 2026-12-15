import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import { readRebuildRows } from '../src/mount-state.js';
import type { RebuildBeginRecord } from '../src/mount-state.js';
import { commitRebuild, repairRebuild } from '../src/rebuild-commit.js';
import type {
  RebuildAppendIntent, RebuildCommitInput, RebuildHostSession, RebuildRepairInput,
  RebuildRepairLedger, RebuildRepairOutcome, RebuildRepairSession,
} from '../src/rebuild-commit.js';
import type { RebuildContentBlock, RebuildMessage, RebuildOrigin, RebuildRemovedUnit } from '../src/rebuild-events.js';
import type { RebuildNode, RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { loadHostRebuildReaders } from '../src/rebuild-precheck.js';
import type { HostRebuildReaders, RebuildHeaderEvent } from '../src/rebuild-precheck.js';
import { rebuildLedgerHooks, rebuildRepairLedger } from '../src/rebuild-state.js';
import { openLedger, resolveSessionStorage } from '../src/storage.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const REASONING = 'chain of thought step by step';
const ARGS = '{"path":"src/a.ts"}';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };
const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };

interface RealSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  readonly surface: { readonly nodes: readonly number[] };
  eventAt(seq: number): RealEvent | undefined;
  snapshotEvents(): readonly RealEvent[];
  append(type: string, data: unknown, options?: Record<string, unknown>): { readonly seq: number };
}

interface RealEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
  readonly time?: unknown;
}

interface Host {
  readonly tree: ReturnType<typeof installedDshTree>;
  readonly readers: HostRebuildReaders;
  readonly openTurnClosers: (events: readonly RealEvent[], cause: unknown) => readonly RealEvent[];
  readonly llm: {
    createUserMessage: (input: unknown) => unknown;
    createAssistantMessage: (input: unknown) => Record<string, unknown>;
    createToolResultMessage: (input: unknown) => unknown;
  };
}

async function hostOf(): Promise<Host> {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const llm = await load('dsh-llm/lib/index.js') as Host['llm'];
  const repair = await load('dsh-session/lib/types/repair.js') as {
    openTurnClosers: Host['openTurnClosers'];
  };
  const readers = loadHostRebuildReaders(tree.packages);
  assert.ok(readers !== null, 'the host\'s two readers load by path');
  return { tree, readers, openTurnClosers: repair.openTurnClosers, llm };
}

async function withSession<T>(body: (live: RealSession, home: string,
  flush: () => Promise<void>) => Promise<T>): Promise<T> {
  const { tree, llm } = await hostOf();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-repair-'));
  process.env.DSH_HOME = home;
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<RealSession>(ctx, {
      id: 'rebuild-repair-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });
    live.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'Read src/a.ts and tell me what it exports.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    const assistant = (turn: number, step: number, content: readonly unknown[]): { seq: number } =>
      live.append('assistant/message', {
        turn, step, stream: [],
        message: llm.createAssistantMessage({ content, source: {
          ...MODEL_SOURCE, replayState: {
            blocks: content.map(block => (block as { type: string }).type === 'reasoning'
              ? { type: 'reasoning', thinkingSignature: 'reasoning_content' } : { type: 'text' }),
          },
        } }),
      }, { surfaceOp: 'append' });
    assistant(1, 1, [
      { type: 'reasoning', text: REASONING },
      { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: ARGS },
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
    assistant(1, 2, [{ type: 'text', text: 'It exports one constant.' }]);
    live.append('step/end', { turn: 1, step: 2 });
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    live.append('turn/start', { turn: 2 });
    live.append('step/start', { turn: 2, step: 1 });
    return await body(live, home, async () => {
      await store.flush(live);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function logOf(live: RealSession): {
  readonly nodes: readonly RebuildNode[];
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
  readonly headerEvents: ReadonlyMap<number, RebuildHeaderEvent>;
} {
  const visible = new Set(live.surface.nodes);
  const nodes: RebuildNode[] = [];
  const origins = new Map<number, RebuildOrigin>();
  const headerEvents = new Map<number, RebuildHeaderEvent>();
  for (let seq = 0; seq < live.seq; seq += 1) {
    const event = live.eventAt(seq);
    if (event === undefined) continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const message = data['message'] as RebuildMessage | undefined;
    const content = (message?.content ?? []) as RebuildContentBlock[];
    switch (event.type) {
      case 'tool/call':
        nodes.push({ type: 'tool/call', seq, callId: String(data['callId']), name: String(data['name']) });
        break;
      case 'assistant/message':
        if (message === undefined) break;
        nodes.push({ type: 'assistant/message', seq, visible: visible.has(seq),
          contentBlocks: content.length,
          toolCallIds: content.filter(block => block.type === 'tool-call')
            .map(block => block['id'] as string),
          unitDigests: [sha256Sync(toBytes(REASONING)), sha256Sync(toBytes(ARGS))] });
        origins.set(seq, { seq, type: 'assistant/message', message });
        break;
      case 'tool/result':
        if (message === undefined) break;
        nodes.push({ type: 'tool/result', seq, visible: visible.has(seq),
          callId: message['toolCallId'] as string, contentBlocks: content.length });
        origins.set(seq, {
          seq, type: 'tool/result', message,
          ...(data['error'] === undefined ? {} : { error: data['error'] }),
          ...(data['meta'] === undefined ? {} : { meta: data['meta'] }),
        });
        break;
      case 'request/header':
        headerEvents.set(seq, { data: event.data });
        break;
      case 'user/message':
      case 'system/message':
      case 'developer/message': {
        const own = event.type === 'user/message' ? data as RebuildMessage : message;
        if (own === undefined) break;
        nodes.push({ type: event.type, seq, visible: visible.has(seq),
          contentBlocks: own.content.length });
        origins.set(seq, { seq, type: event.type, message: own } as RebuildOrigin);
        break;
      }
      default:
        break;
    }
  }
  return { nodes, origins, headerEvents };
}

const REASONING_UNIT: RebuildRemovedUnit = {
  kind: 'assistant-reasoning', unitId: 'unit-reason-1', nodeId: 'dsh:s:scope:3:reasoning:0',
  bytes: toBytes(REASONING), blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
};

const VERDICT: RebuildPendingVerdict = {
  unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
  nodeSeq: 3, digest: sha256Sync(toBytes(REASONING)),
};

const BLOCK_ROWS = 6;

type CutAt = number | 'flush';

async function runCut(cutAt: CutAt, handoffUnits: ReadonlyMap<string, RebuildRemovedUnit>,
  repairUnits: ReadonlyMap<string, RebuildRemovedUnit> = new Map()): Promise<{
  readonly outcome: RebuildRepairOutcome;
  readonly begin: RebuildBeginRecord;
  readonly live: RealSession;
  readonly assertLogAccepted: () => void;
}> {
  const { readers, openTurnClosers } = await hostOf();
  const root = mkdtempSync(join(tmpdir(), 'cremator-rebuild-repair-real-'));
  try {
    return await withSession(async (live, _home, flush) => {
      const storage = resolveSessionStorage(root, live.id);
      const clock = { nowMs: () => 1234 };
      const ledger = await openLedger(storage, clock);
      const hooks = rebuildLedgerHooks({
        sessionId: live.id, storage, ledger, clock, journal: () => undefined,
      });
      const log = logOf(live);
      let armed = true;
      let appends = 0;
      const append = (type: string, data: unknown, intent?: RebuildAppendIntent): { readonly seq: number } => {
        if (armed && cutAt === appends) {
          appends += 1;
          throw new Error('the process died mid-block');
        }
        appends += 1;
        return live.append(type, data,
          intent === undefined ? undefined : intent as Record<string, unknown>);
      };
      const session: RebuildHostSession = { surfaceNodes: () => [...live.surface.nodes], append };
      const input: RebuildCommitInput = {
        nodes: log.nodes,
        programmaticCallIds: new Set<string>(),
        imageOffloadSeqs: new Set<number>(),
        nativeCompactionOpen: false,
        verdicts: [VERDICT],
        sessionId: live.id,
        entryLength: live.seq,
        turn: 2,
        step: 1,
        shadowedTokenCount: () => 4242,
        origins: log.origins,
        removedUnits: handoffUnits,
        newMessageId: randomUUID,
        surfaceSeqs: [...live.surface.nodes],
        headerEvents: log.headerEvents,
        readers,
        session,
        flush: async () => {
          if (armed && cutAt === 'flush') throw new Error('the process died before the finish row');
          await flush();
        },
        ledger: hooks,
      };
      const commit = commitRebuild(input, () => CONFIG);
      if (cutAt === 0) {
        assert.ok((await commit).outcome.kind === 'refused');
      } else if (cutAt === 'flush') {
        const result = await commit;
        assert.ok(result.outcome.kind === 'refused');
        assert.equal(result.outcome.stage, 'finish');
      } else {
        await assert.rejects(commit, /died/);
      }
      armed = false;
      for (const closer of openTurnClosers(live.snapshotEvents(), { kind: 'interrupted' })) {
        live.append(closer.type, closer.data, {
          surfaceOp: closer.surfaceOp,
          ...(closer.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: closer.sourceEventSeqs }),
        });
      }
      live.append('turn/start', { turn: 3 });
      live.append('step/start', { turn: 3, step: 1 });
      const openRow = readRebuildRows(storage, live.seq)[0];
      assert.ok(openRow !== undefined && openRow.open && openRow.finish === null,
        'the cut left an open begin row');
      await ledger.close();
      const repairLedger = await openLedger(storage, { nowMs: () => 4321 });
      try {
        const repairSession: RebuildRepairSession = {
          surfaceNodes: () => [...live.surface.nodes],
          eventAt: seq => live.eventAt(seq),
          get logLength(): number { return live.seq; },
          append,
        };
        const repairLog = logOf(live);
        const repair: RebuildRepairInput = {
          sessionId: live.id,
          begin: openRow.begin,
          nodes: repairLog.nodes,
          origins: repairLog.origins,
          removedUnits: repairUnits,
          newMessageId: randomUUID,
          turn: 3,
          step: 1,
          shadowedTokenCount: () => 4242,
          session: repairSession,
          flush,
          headerEvents: repairLog.headerEvents,
          readers,
          stored: {
            eventAt: seq => live.eventAt(seq),
            length: live.seq,
            sessionId: live.id,
            inheritedEventCount: 0,
          },
          ledger: rebuildRepairLedger({
            sessionId: live.id, storage, ledger: repairLedger,
            clock: { nowMs: () => 4321 }, journal: () => undefined,
          }, openRow.begin) as RebuildRepairLedger,
        };
        const result = await repairRebuild(repair, () => CONFIG);
        assert.equal(result.config, CONFIG, 'the config next() gave rides out');
        return {
          outcome: result.outcome, begin: openRow.begin, live,
          assertLogAccepted: () => assertLogAccepted(readers, live),
        };
      } finally {
        await repairLedger.close();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertLogAccepted(readers: HostRebuildReaders, live: RealSession): void {
  const events = live.snapshotEvents();
  for (const event of events) readers.rowAdmission(event, readers.knownEventTypes);
  readers.relationships({ header: live.header, inheritedEventCount: 0, events },
    readers.knownEventTypes);
}

test('on a real log the cuts of ISSUE-689 end repaired: the scan starts at the block, not the last shadowed node',
  async () => {
    for (const cutAt of [1, 2, 4, 'flush'] as const) {
      const cut = await runCut(cutAt, new Map([['unit-reason-1', REASONING_UNIT]]));
      assert.equal(cut.begin.lastSeq, 8);
      assert.equal(cut.begin.entryLength, 13, 'the begin row carries the log length at entry');
      assert.equal(cut.begin.removals[0]?.unit?.bytesBase64,
        Buffer.from(REASONING, 'utf8').toString('base64'));
      assert.ok(cut.outcome.kind === 'repaired', `cut ${String(cutAt)}: ${JSON.stringify(cut.outcome)}`);
      assert.equal(cut.outcome.landed.length,
        cutAt === 4 ? BLOCK_ROWS - 1 : BLOCK_ROWS, `cut ${String(cutAt)}`);
      cut.assertLogAccepted();
      const receipt = cut.live.surface.nodes.map(seq => cut.live.eventAt(seq)?.data)
        .find(data => (data as { source?: { kind?: string } })?.source?.kind === 'cremator-receipt') as {
          content: readonly { text: string }[];
        };
      assert.ok(receipt.content[0]?.text.includes('reasoning turn 1 step 1'),
        `cut ${String(cutAt)}: ${String(receipt.content[0]?.text)}`);
    }
  });

test('a cut before a call copy: the call copy is not appended behind the host\'s not-started result',
  async () => {
    const cut = await runCut(3, new Map([['unit-reason-1', REASONING_UNIT]]));
    assert.ok(cut.outcome.kind === 'repaired', JSON.stringify(cut.outcome));
    cut.assertLogAccepted();
    assert.deepEqual(cut.outcome.landed.map(row => row.index), [0, 1, 2, 5]);
    assert.equal(cut.outcome.contentFixedSeqs.length, 1, 'the false result holds the real content');
    const log = cut.live.snapshotEvents().map(event => event.type);
    assert.equal(log.filter(type => type === 'tool/call').length, 1,
      'no call row lands behind the host\'s result');
  });

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
}

runSuite("test/rebuild-repair-real.test.ts");
