import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import type { DshLlmChunk, DshLlmStreamOptions } from '../src/plugin.js';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { MOUNT_STATE_FILE } from '../src/mount-state.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';

const REASONING = `${'chain of thought step by step '.repeat(20)}`.trim();
const ARGS = `{"path":"src/${'a'.repeat(560)}.ts"}`;
const RESULT = 'export const a = 1;';
const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };
const ROUTE = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };

type Dispatch = () => Promise<unknown>;

function textChunks(text: string): DshLlmChunk[] {
  return [
    { type: 'text-delta', index: 0, text: text.slice(0, 9) },
    { type: 'text-delta', index: 0, text: text.slice(9) },
    { type: 'finish', reason: 'stop' },
  ];
}

function fakeLlm(answer: string): { calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> } {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* emit() { for (const chunk of textChunks(answer)) yield chunk; })();
    },
  };
}

test('rebuild-handoff-persist: a pass hands its batch across a fresh mount, the fact is spent with it', {
    timeout: 60_000,
  },
  async () => {
    const tree = installedDshTree();
    const load = (path: string): Promise<unknown> =>
      import(pathToFileURL(join(tree.packages, path)).href);
    const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
    const llmHost = await load('dsh-llm/lib/index.js') as {
      createUserMessage: (input: unknown) => unknown;
      createAssistantMessage: (input: unknown) => Record<string, unknown>;
      createToolResultMessage: (input: unknown) => unknown;
    };
    const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
      scopeTarget: (target: unknown, agent: unknown) => unknown;
    };

    const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-handoff-'));
    process.env.DSH_HOME = home;
    const disposes: (() => Promise<void> | void)[] = [];
    try {
      const ctx = new Context();
      const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
        id: 'rebuild-handoff-session', cwd: join(home, 'work'), packages: tree.packages,
      });

      const user = (text: string): unknown =>
        live.append('user/message', llmHost.createUserMessage({
          content: [{ type: 'text', text }], source: { kind: 'user' },
        }), { surfaceOp: 'append' });
      const assistant = (turn: number, step: number, content: readonly unknown[],
        replay?: readonly unknown[]): { seq: number } => {
        const message = llmHost.createAssistantMessage({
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
        message: llmHost.createToolResultMessage({
          callId: 'call_1', content: [{ type: 'text', text: RESULT }], isError: false }),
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

      const agent = { session: live, options: {} };
      const seed = { provider: ROUTE.provider, model: ROUTE.model };
      const dispatchRequest = (step: number): Dispatch => () =>
        (ctx as WaterfallContext).waterfall(
          scopeTarget(agent, agent), 'agent/request',
          { agent, turn: 2, step, signal: new AbortController().signal },
          () => Promise.resolve(seed));

      const crematorRoot = join(home, 'storages', 'cremator');
      const durableRoot = resolveStorage({ root: crematorRoot }, undefined).root ?? crematorRoot;
      const stateFile = join(dirname(resolveSessionStorage(durableRoot, live.id).databasePath),
        MOUNT_STATE_FILE);
      const stateOf = (): StateDoc =>
        JSON.parse(readFileSync(stateFile, 'utf8')) as StateDoc;

      const llm = fakeLlm('{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}');
      const ctxLike = Object.create(ctx) as DshMountContext;
      (ctxLike as unknown as { llm?: unknown }).llm = llm;
      (ctxLike as unknown as { effect: unknown }).effect =
        (register: () => unknown): unknown => {
          const result = register();
          if (typeof result === 'function') disposes.push(result as () => Promise<void> | void);
          return result;
        };

      const mountPlugin = async (journal: RacoonsJournalRecord[],
        handoffs: Map<string, RebuildHandoff>,
        extra: Record<string, unknown> = {}): Promise<() => Promise<void>> => {
        const before = disposes.length;
        await createRacoonsPlugin({
          storage: { root: crematorRoot },
          journal: (record) => journal.push(record),
          rebuildHostBase: tree.packages,
          rebuildHandoffs: handoffs,
          ...extra,
        }).apply(ctxLike, {});
        return async () => {
          for (const dispose of disposes.splice(before).reverse()) await dispose();
        };
      };
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];

      const sink: RacoonsJournalRecord[] = [];
      const handoffs = new Map<string, RebuildHandoff>();
      const releaseFirst = await mountPlugin(sink, handoffs, {
        judgeRoute: ROUTE,
        config: { contextWindowTokens: 400_000, pruneThresholdTokens: 1,
          episodeNoNewPathSteps: null,
          pruneAskScope: 'expanded' },
      });
      await (ctx as WaterfallContext).waterfall(scopeTarget(agent, agent), 'llm/stream',
        { sessionId: live.id, provider: ROUTE.provider, model: ROUTE.model,
          system: 'MAIN SYSTEM PROMPT',
          tools: [{ name: 'read_file', description: 'read a file',
            parameters: { type: 'object' } }],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'read src/a.ts' }] }] },
        () => (async function* drain() {  })());
      await (ctx as WaterfallContext).waterfall(
        scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }));
      assert.equal(kindsOf(sink, 'prune-withheld').length, 2, `both kinds were judged (sink: ${
        sink.map((record) => record.kind).join(', ')})`);
      const batch = handoffs.get(live.id);
      assert.ok(batch !== undefined, 'the pass filled the in-memory hand-off');
      assert.equal(batch.verdicts.length, 2, 'one pending verdict per kind');
      const fact = stateOf().rebuildHandoff;
      assert.equal(fact?.sessionId, live.id, 'the fact names the session');
      assert.equal(fact?.verdicts?.length, 2, 'the fact holds both verdicts');
      assert.equal(fact?.removedUnits?.length, 2, 'the fact holds both judged units');
      console.log('[rebuild-handoff-persist] the pass handed both kinds off and wrote the fact');

      handoffs.clear();
      await releaseFirst();
      live.append('user/message', {
        role: 'user', id: 'user-shadow', source: { kind: 'user' },
        content: [{ type: 'text', text: 'the reasoning node stands behind this one' }],
      }, { surfaceOp: { op: 'replace', startSeq: a2.seq, endSeq: a2.seq },
        sourceEventSeqs: [a2.seq] });

      const freshSink: RacoonsJournalRecord[] = [];
      const freshHandoffs = new Map<string, RebuildHandoff>();
      const releaseFresh = await mountPlugin(freshSink, freshHandoffs);
      const seqBeforeBlock = live.seq;
      await dispatchRequest(1)();
      const applied = kindsOf(freshSink, 'rebuild-applied');
      assert.equal(applied.length, 1, `the fresh mount landed the batch (sink: ${
        freshSink.map((record) => `${record.kind}:${
          String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ')})`);
      assert.ok(live.seq > seqBeforeBlock, 'the block appended rows');
      assert.equal(freshHandoffs.has(live.id), false, 'the consumed batch left the fresh map');
      assert.equal(kindsOf(freshSink, 'prune-requested').length
        + kindsOf(freshSink, 'prune-plan').length, 0,
        `the request asked nothing (sink: ${
          freshSink.map((record) => record.kind).join(', ')})`);
      assert.equal(llm.calls.length, 1, 'one ask for the whole run: the pass\'s own');
      console.log('[rebuild-handoff-persist] the fresh mount seeded the batch, landed one block, asked nothing');

      await releaseFresh();
      const thirdSink: RacoonsJournalRecord[] = [];
      const thirdHandoffs = new Map<string, RebuildHandoff>();
      const releaseThird = await mountPlugin(thirdSink, thirdHandoffs);
      await dispatchRequest(2)();
      assert.equal(thirdHandoffs.has(live.id), false, 'the spent batch did not come back');
      assert.equal(thirdSink.filter((record) => record.kind.startsWith('rebuild-')).length, 0,
        `a spent batch wrote no block (sink: ${
          thirdSink.map((record) => record.kind).join(', ')})`);
      assert.equal(llm.calls.length, 1, 'the later mount asked nothing');
      assert.equal(stateOf().rebuildHandoff, undefined,
        'the consumed batch left the durable fact');
      console.log('[rebuild-handoff-persist] the mount after the block seeded nothing');
      await releaseThird();
      await store.flush(live);
    } finally {
      for (const dispose of disposes.reverse()) await dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

interface StateDoc {
  readonly rebuildHandoff?: {
    readonly sessionId?: unknown;
    readonly verdicts?: readonly unknown[];
    readonly removedUnits?: readonly unknown[];
  };
}

interface OnContext {
  plugin?(apply: unknown, options: unknown): { await(): Promise<void> } | undefined;
  on(event: string, listener: unknown, options?: unknown): unknown;
  sessions?: unknown;
  waterfall?(scope: unknown, event: string, payload: unknown,
    next: () => unknown): Promise<unknown>;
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

runSuite("test/rebuild-handoff-persist.test.ts");
