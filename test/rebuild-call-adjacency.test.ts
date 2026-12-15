import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import type { TestContext } from 'node:test';
import { sha256Sync, toBytes } from '@cremator/core';
import { commitRebuild } from '../src/rebuild-commit.js';
import type {
  RebuildCommitInput, RebuildCommitResult, RebuildHostSession,
} from '../src/rebuild-commit.js';
import { buildRebuild } from '../src/rebuild-events.js';
import type {
  RebuildMessage, RebuildOrigin, RebuildRemovedUnit, RebuildRow,
} from '../src/rebuild-events.js';
import { planRebuild } from '../src/rebuild-plan.js';
import type {
  RebuildNode, RebuildPendingVerdict, RebuildPlan,
} from '../src/rebuild-plan.js';
import { loadHostRebuildReaders, precheckRebuild } from '../src/rebuild-precheck.js';
import type { HostRebuildReaders, RebuildStoredLog } from '../src/rebuild-precheck.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const REASONING = 'chain of thought step by step';
const ARGS_1 = '{"command":"1..100 | ForEach-Object { $_ }"}';
const ARGS_2 = '{"command":"Write-Output \'second step done\'"}';
const RESULT_1 = 'row 1\nrow 2\n';
const RESULT_2 = 'second step done\n';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };
const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };

interface RealSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  readonly surface: { readonly nodes: readonly number[] };
  readonly inheritedEventCount?: number;
  eventAt(seq: number): RealEvent | undefined;
  snapshotEvents(): readonly RealEvent[];
  append(type: string, data: unknown, options?: Record<string, unknown>): RealEvent;
}

interface RealEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

interface Host {
  readonly readers: HostRebuildReaders;
  readonly llm: {
    createUserMessage: (input: unknown) => unknown;
    createAssistantMessage: (input: unknown) => Record<string, unknown>;
    createToolResultMessage: (input: unknown) => Record<string, unknown>;
  };
}

async function hostOf(t: Pick<TestContext, 'skip'>): Promise<Host | null> {
  const skip = (why: string): null => {
    t.skip(why);
    return null;
  };
  let packages: string;
  try {
    packages = installedDshTree().packages;
  } catch (error) {
    return skip(`the installed dsh tree is absent: ${
      error instanceof Error ? error.message : String(error)}`);
  }
  const readers = loadHostRebuildReaders(packages);
  if (readers === null) return skip(`the host's two readers did not load by path from ${packages}`);
  const llm = await import(pathToFileURL(join(packages, 'dsh-llm', 'lib', 'index.js')).href) as Host['llm'];
  return { readers, llm };
}

interface Fixture {
  readonly live: RealSession;
  readonly boundarySeq: number;
}

async function withSession<T>(host: Host, body: (fixture: Fixture) => Promise<T>): Promise<T> {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-call-adjacency-'));
  process.env.DSH_HOME = home;
  let ctx: OnContext | undefined;
  try {
    ctx = new Context();
    const { live } = await openDshSession<RealSession>(ctx, {
      id: 'rebuild-call-adjacency-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });
    live.append('system/message', { turn: 1, step: 1, message: {
      id: randomUUID(), role: 'system',
      content: [{ type: 'text', text: 'You are a careful coding agent.' }],
      source: { kind: 'system-prompt' },
    } }, { surfaceOp: 'append' });
    live.append('user/message', host.llm.createUserMessage({
      content: [{ type: 'text', text: 'Run the command in this directory.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    const assistant = (turn: number, step: number, content: readonly unknown[]): { seq: number } =>
      live.append('assistant/message', {
        turn, step, stream: [],
        message: host.llm.createAssistantMessage({ content, source: {
          ...MODEL_SOURCE, replayState: {
            blocks: content.map(block => (block as { type: string }).type === 'reasoning'
              ? { type: 'reasoning', thinkingSignature: 'reasoning_content' } : { type: 'text' }),
          },
        } }),
      }, { surfaceOp: 'append' });
    const pair = (turn: number, step: number, callId: string, name: string,
      args: string, result: string): void => {
      live.append('tool/call', { turn, step, callId, name, arguments: args });
      live.append('tool/result', {
        turn, step,
        message: host.llm.createToolResultMessage({
          callId, content: [{ type: 'text', text: result }], isError: false }),
      }, { surfaceOp: 'append' });
    };
    const boundary = assistant(1, 1, [
      { type: 'reasoning', text: REASONING },
      { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: ARGS_1 },
    ]);
    pair(1, 1, 'call_1', 'pwsh', ARGS_1, RESULT_1);
    live.append('step/end', { turn: 1, step: 1 });
    live.append('step/start', { turn: 1, step: 2 });
    assistant(1, 2, [{ type: 'text', text: 'Checking the session is alive.' },
      { type: 'tool-call', id: 'call_2', name: 'pwsh', arguments: ARGS_2 }]);
    pair(1, 2, 'call_2', 'pwsh', ARGS_2, RESULT_2);
    live.append('step/end', { turn: 1, step: 2 });
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    live.append('turn/start', { turn: 2 });
    live.append('step/start', { turn: 2, step: 1 });
    return await body({ live, boundarySeq: boundary.seq });
  } finally {
    try { await ctx?.stop?.(); } catch {  }
    await new Promise(done => setTimeout(done, 300));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (existsSync(home)) {
      process.stderr.write(`rebuild-call-adjacency: the temp home outlived the run: ${home}\n`);
    }
  }
}

function logOf(live: RealSession): {
  readonly nodes: readonly RebuildNode[];
  readonly origins: ReadonlyMap<number, RebuildOrigin>;
} {
  const visible = new Set(live.surface.nodes);
  const nodes: RebuildNode[] = [];
  const origins = new Map<number, RebuildOrigin>();
  for (let seq = 0; seq < live.seq; seq += 1) {
    const event = live.eventAt(seq);
    if (event === undefined) continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    switch (event.type) {
      case 'assistant/message': {
        const message = data['message'] as RebuildMessage | undefined;
        if (message === undefined) break;
        nodes.push({ type: 'assistant/message', seq, visible: visible.has(seq),
          contentBlocks: message.content.length,
          toolCallIds: message.content.filter(block => block.type === 'tool-call')
            .map(block => block['id'] as string),
          unitDigests: message.content.some(block => block.type === 'reasoning')
            ? [sha256Sync(toBytes(REASONING))] : [] });
        origins.set(seq, { seq, type: 'assistant/message', message });
        break;
      }
      case 'tool/call': {
        nodes.push({ type: 'tool/call', seq, callId: data['callId'] as string,
          name: data['name'] as string });
        break;
      }
      case 'tool/result': {
        const message = data['message'] as RebuildMessage | undefined;
        if (message === undefined) break;
        nodes.push({ type: 'tool/result', seq, visible: visible.has(seq),
          callId: message['toolCallId'] as string, contentBlocks: message.content.length });
        origins.set(seq, { seq, type: 'tool/result', message });
        break;
      }
      case 'user/message':
      case 'system/message': {
        const own = event.type === 'user/message'
          ? data as RebuildMessage : data['message'] as RebuildMessage | undefined;
        if (own === undefined) break;
        nodes.push({ type: event.type, seq, visible: visible.has(seq),
          contentBlocks: own.content.length });
        if (event.type === 'user/message') {
          origins.set(seq, { seq, type: 'user/message', message: own } as RebuildOrigin);
        }
        break;
      }
      default:
        break;
    }
  }
  return { nodes, origins };
}

function assertLogAccepted(readers: HostRebuildReaders, live: RealSession): void {
  const events = live.snapshotEvents();
  for (const event of events) readers.rowAdmission(event, readers.knownEventTypes);
  readers.relationships({ header: live.header, inheritedEventCount: 0, events },
    readers.knownEventTypes);
}

test('on the rig scenario\'s shape the copies pair each call with its result at once, and the pre-check refuses a block whose results are swapped', async (t) => {
  const host = await hostOf(t);
  if (host === null) return;

  const planned = await withSession(host, async ({ live, boundarySeq }) => {
    const surfaceBefore = [...live.surface.nodes];
    const log = logOf(live);
    const stored: RebuildStoredLog = {
      eventAt: seq => live.eventAt(seq), length: live.seq, sessionId: live.id,
      inheritedEventCount: live.inheritedEventCount ?? 0,
    };
    const unit: RebuildRemovedUnit = {
      kind: 'assistant-reasoning', unitId: 'unit-reason-1', nodeId: `dsh:${live.id}:message:${String(boundarySeq)}`,
      bytes: toBytes(REASONING), blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
    };
    const verdict: RebuildPendingVerdict = {
      unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
      nodeSeq: boundarySeq, digest: sha256Sync(toBytes(REASONING)),
    };
    const outcome = planRebuild({
      nodes: log.nodes,
      programmaticCallIds: new Set<string>(),
      imageOffloadSeqs: new Set<number>(),
      nativeCompactionOpen: false,
      surfaceSeqs: surfaceBefore,
      verdicts: [verdict],
    });
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const plan = outcome.plan;
    assert.ok(plan !== null, 'one surviving verdict plans one block');
    assert.deepEqual(plan.shadowedSeqs,
      surfaceBefore.slice(surfaceBefore.indexOf(boundarySeq)));
    assert.deepEqual(plan.copies.map(copy => copy.kind),
      ['assistant', 'tool-call', 'tool-result', 'assistant', 'tool-call', 'tool-result']);
    assert.deepEqual(plan.copies.flatMap(copy => copy.kind === 'tool-call' ? [copy.callId] : []),
      ['call_1', 'call_2'], 'the calls keep the log\'s own order');
    assertAdjacent(plan.copies);

    const block = buildRebuild({
      plan, sessionId: live.id, turn: 2, step: 1, shadowedTokenCount: 4242,
      origins: log.origins, removedUnits: new Map([['unit-reason-1', unit]]),
      newMessageId: randomUUID,
    });
    assert.deepEqual(block.rows.map(row => row.kind),
      ['price', 'replacement', 'assistant-copy', 'call-copy', 'result-copy',
        'assistant-copy', 'call-copy', 'result-copy']);
    assertRowPairs(block.rows);

    const precheck = (rows: readonly RebuildRow[]): ReturnType<typeof precheckRebuild> =>
      precheckRebuild({
        rows, turn: 2, step: 1,
        leadingSurfaceSeqs: surfaceBefore.slice(0, surfaceBefore.indexOf(boundarySeq)),
        readers: host.readers, stored,
      });
    assert.deepEqual(precheck(block.rows), { ok: true }, 'the host takes the block whole');
    const seqAtPlan = live.seq;

    const swapped = structuredClone(block.rows) as RebuildRow[];
    const results = swapped
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.kind === 'result-copy');
    assert.equal(results.length, 2, 'the block carries both results');
    const first = results[0];
    const second = results[1];
    assert.ok(first !== undefined && second !== undefined);
    [swapped[first.index], swapped[second.index]] = [swapped[second.index]!, swapped[first.index]!];
    assert.deepEqual(precheck(swapped), {
      ok: false, code: 'tool/result call_2 has no advertised tool lifecycle',
    }, 'the perturb fails by the host\'s own name');

    assert.deepEqual(precheck(block.rows), { ok: true });
    assert.equal(live.seq, seqAtPlan, 'the pre-check appends nothing');
    return { live, surfaceBefore, log, stored, block, unit, verdict, plan };
  });

  const { live, surfaceBefore, log, stored, block, unit, verdict, plan } = planned;
  assert.ok(stored.length > 0);
  const ledger = { begins: 0, finishes: 0 };
  const appended: string[] = [];
  const session: RebuildHostSession = {
    surfaceNodes: () => [...live.surface.nodes],
    append: (type, data, intent) => {
      appended.push(type);
      return live.append(type, data,
        intent === undefined ? undefined : intent as Record<string, unknown>);
    },
  };
  const input: RebuildCommitInput = {
    nodes: log.nodes,
    programmaticCallIds: new Set<string>(),
    imageOffloadSeqs: new Set<number>(),
    nativeCompactionOpen: false,
    verdicts: [verdict],
    sessionId: live.id,
    entryLength: stored.length,
    turn: 2,
    step: 1,
    shadowedTokenCount: () => 4242,
    origins: log.origins,
    removedUnits: new Map([['unit-reason-1', unit]]),
    newMessageId: randomUUID,
    surfaceSeqs: surfaceBefore,
    readers: host.readers,
    stored,
    session,
    flush: async () => undefined,
    ledger: {
      begin: async () => { ledger.begins += 1; },
      finish: async () => { ledger.finishes += 1; },
    },
  };
  const result: RebuildCommitResult = await commitRebuild(input, () => CONFIG);
  assert.ok(result.outcome.kind === 'applied', JSON.stringify(result.outcome));
  assert.deepEqual(appended, ['compaction/prune', 'user/message',
    'assistant/message', 'tool/call', 'tool/result',
    'assistant/message', 'tool/call', 'tool/result']);
  assert.deepEqual(plan.copies.map(copy => copy.kind), block.rows.slice(2).map(row =>
    row.kind === 'assistant-copy' ? 'assistant'
      : row.kind === 'call-copy' ? 'tool-call' : 'tool-result'));
  const landed = result.outcome.landed.map(row => live.eventAt(row.seq));
  for (const [index, event] of landed.entries()) {
    if (event?.type !== 'tool/call') continue;
    const next = landed[index + 1];
    const callId = (event.data as { callId: string }).callId;
    assert.equal(next?.type, 'tool/result', `the call copy ${callId} is followed by its result copy`);
    assert.equal(((next.data as { message: { toolCallId: string } }).message).toolCallId, callId,
      `the result copy after ${callId} answers that call`);
  }
  assert.equal(ledger.begins, 1);
  assert.equal(ledger.finishes, 1);
  assertLogAccepted(host.readers, live);
});

function assertAdjacent(copies: RebuildPlan['copies']): void {
  for (const [index, copy] of copies.entries()) {
    if (copy.kind !== 'tool-call') continue;
    const next = copies[index + 1];
    assert.ok(next?.kind === 'tool-result', `the call copy ${copy.callId} is followed by its result copy`);
    assert.equal(next.callId, copy.callId, `the result copy after ${copy.callId} answers that call`);
  }
}

function assertRowPairs(rows: readonly RebuildRow[]): void {
  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'call-copy') continue;
    const next = rows[index + 1];
    assert.ok(next?.kind === 'result-copy', `the call copy ${row.data.callId} is followed by its result copy`);
    assert.equal(next.data.message.toolCallId, row.data.callId,
      `the result copy after ${row.data.callId} answers that call`);
  }
}

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  stop?(): Promise<void>;
}

runSuite("test/rebuild-call-adjacency.test.ts");
