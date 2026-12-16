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
import type {
  RebuildMessage, RebuildOrigin, RebuildRemovedUnit,
} from '../src/rebuild-events.js';
import type { RebuildNode, RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { loadHostRebuildReaders } from '../src/rebuild-precheck.js';
import type { HostRebuildReaders, RebuildStoredLog } from '../src/rebuild-precheck.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const REASONING = 'chain of thought step by step';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };
const CONFIG = { provider: 'deepseek', model: 'deepseek-flash', route: 'fake-route' };
const HOST_SPAN_MESSAGE = 'compaction/prune shadowedSeqs do not name an exact current surface span';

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
  readonly replacementSeq: number;
}

async function withSession<T>(host: Host, body: (fixture: Fixture) => Promise<T>): Promise<T> {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-surface-order-'));
  process.env.DSH_HOME = home;
  let ctx: OnContext | undefined;
  try {
    ctx = new Context();
    const { live } = await openDshSession<RealSession>(ctx, {
      id: 'rebuild-surface-order-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    live.append('turn/start', { turn: 1 });
    live.append('step/start', { turn: 1, step: 1 });
    live.append('system/message', { turn: 1, step: 1, message: {
      id: randomUUID(), role: 'system',
      content: [{ type: 'text', text: 'You are a careful coding agent.' }],
      source: { kind: 'system-prompt' },
    } }, { surfaceOp: 'append' });
    const user = live.append('user/message', host.llm.createUserMessage({
      content: [{ type: 'text', text: 'Read src/a.ts and tell me what you see.' }],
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
    const boundary = assistant(1, 1, [
      { type: 'reasoning', text: REASONING },
      { type: 'text', text: 'Looking at the file.' },
    ]);
    live.append('step/end', { turn: 1, step: 1 });
    live.append('step/start', { turn: 1, step: 2 });
    assistant(1, 2, [{ type: 'text', text: 'It exports one constant.' }]);
    live.append('step/end', { turn: 1, step: 2 });
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    live.append('turn/start', { turn: 2 });
    live.append('step/start', { turn: 2, step: 1 });
    const replacement = live.append('user/message', host.llm.createUserMessage({
      content: [{ type: 'text', text: 'Turn 1, in summary: src/a.ts exports one constant.' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: user.seq },
      sourceEventSeqs: [user.seq] });
    return await body({ live, boundarySeq: boundary.seq, replacementSeq: replacement.seq });
  } finally {
    try { await ctx?.stop?.(); } catch {  }
    await new Promise(done => setTimeout(done, 300));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (existsSync(home)) {
      process.stderr.write(`rebuild-surface-order: the temp home outlived the run: ${home}\n`);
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
          contentBlocks: message.content.length, toolCallIds: [],
          unitDigests: message.content.some(block => block.type === 'reasoning')
            ? [sha256Sync(toBytes(REASONING))] : [] });
        origins.set(seq, { seq, type: 'assistant/message', message });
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

interface Run {
  readonly result: RebuildCommitResult;
  readonly appended: readonly string[];
  readonly ledger: { begins: number; finishes: number };
  readonly live: RealSession;
  readonly boundarySeq: number;
  readonly replacementSeq: number;
  readonly surfaceBefore: readonly number[];
  readonly priceSpan: readonly number[] | null;
}

async function runBlock(host: Host, order: 'surface' | 'log'): Promise<Run> {
  return withSession(host, async ({ live, boundarySeq, replacementSeq }) => {
    const surfaceBefore = [...live.surface.nodes];
    const log = logOf(live);
    const surfaceSeqs = order === 'surface'
      ? surfaceBefore : [...surfaceBefore].sort((left, right) => left - right);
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
    const unit: RebuildRemovedUnit = {
      kind: 'assistant-reasoning', unitId: 'unit-reason-1', nodeId: `dsh:${live.id}:message:${String(boundarySeq)}`,
      bytes: toBytes(REASONING), blockOrdinals: [0], turnOrdinal: 1, stepOrdinal: 1,
    };
    const verdict: RebuildPendingVerdict = {
      unitId: 'unit-reason-1', kind: 'assistant-reasoning', action: 'forgetall',
      nodeSeq: boundarySeq, digest: sha256Sync(toBytes(REASONING)),
    };
    const stored: RebuildStoredLog = {
      eventAt: seq => live.eventAt(seq), length: live.seq, sessionId: live.id,
      inheritedEventCount: live.inheritedEventCount ?? 0,
    };
    const input: RebuildCommitInput = {
      nodes: log.nodes,
      programmaticCallIds: new Set<string>(),
      imageOffloadSeqs: new Set<number>(),
      nativeCompactionOpen: false,
      verdicts: [verdict],
      sessionId: live.id,
      entryLength: live.seq,
      turn: 2,
      step: 1,
      shadowedTokenCount: () => 4242,
      origins: log.origins,
      removedUnits: new Map([['unit-reason-1', unit]]),
      newMessageId: randomUUID,
      surfaceSeqs,
      readers: host.readers,
      stored,
      session,
      flush: async () => undefined,
      ledger: {
        begin: async () => { ledger.begins += 1; },
        finish: async () => { ledger.finishes += 1; },
      },
    };
    const result = await commitRebuild(input, () => CONFIG);
    const price = result.outcome.kind === 'applied'
      ? live.eventAt(result.outcome.landed[0]?.seq ?? -1) : undefined;
    return {
      result, appended, ledger, live, boundarySeq, replacementSeq, surfaceBefore,
      priceSpan: price !== undefined && price.type === 'compaction/prune'
        ? (price.data as { readonly shadowedSeqs: readonly number[] }).shadowedSeqs : null,
    };
  });
}

test('on a stored log the pre-check refuses a log-ordered span by the host\'s message and writes nothing; the surface-ordered span lands and the host\'s readers take the log', async (t) => {
  const host = await hostOf(t);
  if (host === null) return;

  const landed = await runBlock(host, 'surface');
  assert.ok(landed.result.outcome.kind === 'applied', JSON.stringify(landed.result.outcome));
  assert.ok(landed.replacementSeq > landed.boundarySeq, 'the replacement is the later seq');
  assert.ok(landed.surfaceBefore.indexOf(landed.replacementSeq)
    < landed.surfaceBefore.indexOf(landed.boundarySeq), 'and the earlier surface position');
  assert.deepEqual(landed.priceSpan,
    landed.surfaceBefore.slice(landed.surfaceBefore.indexOf(landed.boundarySeq)));
  assert.deepEqual(landed.appended,
    ['compaction/prune', 'user/message', 'assistant/message', 'assistant/message']);
  assert.equal(landed.ledger.begins, 1);
  assertLogAccepted(host.readers, landed.live);

  const refused = await runBlock(host, 'log');
  assert.ok(refused.result.outcome.kind === 'refused', JSON.stringify(refused.result.outcome));
  assert.equal(refused.result.outcome.reason, HOST_SPAN_MESSAGE);
  assert.equal(refused.appended.length, 0, 'the refusal sits before the first append');
  assert.equal(refused.ledger.begins, 0, 'and before the begin row');

  const again = await runBlock(host, 'surface');
  assert.ok(again.result.outcome.kind === 'applied', JSON.stringify(again.result.outcome));
  assert.deepEqual(again.priceSpan, landed.priceSpan);
  assertLogAccepted(host.readers, again.live);
});

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  stop?(): Promise<void>;
}

runSuite("test/rebuild-surface-order.test.ts");
