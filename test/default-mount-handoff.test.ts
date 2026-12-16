import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import type { Ledger, LedgerEvent } from '@cremator/core';
import defaultPlugin, { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshLlmChunk, DshLlmStreamOptions, DshMountContext, RacoonsJournalRecord,
  RacoonsPluginConfig, RebuildHandoff } from '../src/plugin.js';
import { readWithheldUnitIds } from '../src/prune-round-store.js';
import { openLedger } from '../src/storage.js';
import { preparedRemovedBytes } from '../src/cremated-bytes.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const REASONING = `${'chain of thought step by step '.repeat(20)}`.trim();
const ARGS = '{"path":"src/' + 'a'.repeat(560) + '.ts"}';
const RESULT = 'export const a = 1;';
const PROVIDER = 'deepseek-official';
const MODEL = 'deepseek-flash';
const MODEL_SOURCE = { kind: 'model', provider: PROVIDER, model: MODEL };
const ROUTE = { provider: PROVIDER, model: MODEL };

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

interface HarnessOptions {
  readonly answer: string;
  readonly handoffs?: Map<string, RebuildHandoff>;
  readonly built?: boolean;
}

interface LiveSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  append(type: string, data: unknown, options?: Record<string, unknown>): { seq: number };
  eventAt(seq: number): { type: string; seq: number; data?: unknown } | undefined;
  readonly surface: { readonly nodes: readonly number[] };
}

interface WaterfallContext {
  waterfall(target: unknown, event: string, input: unknown,
    next: (input: unknown) => Promise<unknown> | AsyncIterable<unknown>): Promise<unknown>;
  waterfall(target: unknown, event: string, input: unknown,
    next: (input: unknown) => Promise<unknown>): AsyncIterable<unknown>;
}

interface OnContext {
  plugin?: (options: unknown, apply: unknown) => { await(): Promise<void> } | undefined;
}

async function harness(options: HarnessOptions): Promise<{
  live: LiveSession;
  llm: ReturnType<typeof fakeLlm>;
  journal: () => readonly RacoonsJournalRecord[];
  handoffs: Map<string, RebuildHandoff> | undefined;
  durable: () => readonly string[];
  removedBytes: () => Promise<readonly number[]>;
  dispatchPreStep: Dispatch;
  dispatchRequest: Dispatch;
  dispose: () => Promise<void>;
}> {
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-default-handoff-'));
  process.env.DSH_HOME = home;
  const crematorRoot = join(home, 'storages', 'cremator');
  const disposes: (() => Promise<void> | void)[] = [];
  const ctx = new Context();
  const { sessions: store, live } = await openDshSession<LiveSession>(ctx, {
    id: 'default-handoff-session', cwd: join(home, 'work'), packages: tree.packages,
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
  assistant(1, 1, [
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
  assistant(1, 2, [
    { type: 'reasoning', text: REASONING },
    { type: 'text', text: 'It exports one constant.' },
  ], [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }]);
  live.append('step/end', { turn: 1, step: 2 });
  live.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  live.append('turn/start', { turn: 2 });
  live.append('step/start', { turn: 2, step: 1 });

  const agent = { session: live, options: {} };
  const seed = { provider: ROUTE.provider, model: ROUTE.model };
  const dispatchPreStep: Dispatch = () => (ctx as WaterfallContext).waterfall(
    scopeTarget(agent, agent), 'agent/pre-step',
    { agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }));
  const dispatchRequest: Dispatch = () => (ctx as WaterfallContext).waterfall(
    scopeTarget(agent, agent), 'agent/request',
    { agent, turn: 2, step: 1, signal: new AbortController().signal },
    () => Promise.resolve(seed));

  const llm = fakeLlm(options.answer);
  const ctxLike = Object.create(ctx) as DshMountContext;
  (ctxLike as unknown as { llm?: unknown }).llm = llm;
  (ctxLike as unknown as { effect: unknown }).effect =
    (register: () => unknown): unknown => {
      const result = register();
      if (typeof result === 'function') disposes.push(result as () => Promise<void> | void);
      return result;
    };
  const row: RacoonsPluginConfig = {
    crematorStorageRoot: crematorRoot,
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 1,
    episodeNoNewPathSteps: null,
    pruneAskScope: 'expanded',
  };
  const savedArgv1 = process.argv[1];
  process.argv[1] = join(tree.packages, 'dsh-session', 'lib', 'index.js');
  if (options.built === true) {
    const here = dirname(fileURLToPath(import.meta.url));
    const built = await import(pathToFileURL(join(here, '..', 'dist', 'plugin.js')).href) as {
      default: { apply(context: unknown, options: unknown): Promise<unknown> } };
    await built.default.apply(ctxLike, row);
  } else if (options.handoffs === undefined) {
    await defaultPlugin.apply(ctxLike, row);
  } else {
    await createRacoonsPlugin({ rebuildHandoffs: options.handoffs }).apply(ctxLike, row);
  }

  live.append('request/header', { reason: 'step',
    header: { config: { provider: PROVIDER, model: MODEL } } });

  await (ctx as WaterfallContext).waterfall(scopeTarget(agent, agent), 'llm/stream',
    { sessionId: live.id, provider: PROVIDER, model: MODEL,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read_file', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read src/a.ts' }] }] },
    () => (async function* drain() {  })());

  const durableRoot = resolveStorage({ root: crematorRoot }, undefined).root ?? crematorRoot;
  const durable = (): readonly string[] =>
    readWithheldUnitIds(resolveSessionStorage(durableRoot, live.id));

  const journal = (): readonly RacoonsJournalRecord[] => {
    let text: string;
    try {
      text = readFileSync(join(dirname(resolveSessionStorage(durableRoot, live.id).databasePath),
        'cremator-events.jsonl'), 'utf8');
    } catch { return []; }
    return text.split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as RacoonsJournalRecord);
  };

  const removedBytes = async (): Promise<readonly number[]> => {
    let ledger: Ledger | undefined;
    const out: number[] = [];
    try {
      ledger = await openLedger(resolveSessionStorage(durableRoot, live.id),
        { nowMs: () => Date.now() });
      for await (const entry of ledger.events(live.id)) {
        if (entry.event.kind !== 'prepared') continue;
        const bytes = preparedRemovedBytes(entry.event as LedgerEvent);
        if (bytes !== null) out.push(bytes);
      }
    } finally {
      await ledger?.close();
    }
    return out;
  };

  return {
    live, llm, journal, handoffs: options.handoffs, durable, removedBytes,
    dispatchPreStep, dispatchRequest,
    dispose: async () => {
      if (savedArgv1 !== undefined) process.argv[1] = savedArgv1;
      for (const dispose of disposes.reverse()) await dispose();
      await store.flush(live);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const ARGS_BYTES = Buffer.byteLength(ARGS, 'utf8');
const REASONING_BYTES = Buffer.byteLength(REASONING, 'utf8');

test('ISSUE-1373: the default export applies the ask\'s forgetall on arguments and reasoning',
  { timeout: 60_000 }, async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
    });
    try {
      const kindsOf = (kind: string): readonly Record<string, unknown>[] =>
        h.journal().filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.journal().map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      assert.equal(h.llm.calls.length, 1, `the pass asked the model once (journal: ${trace()})`);
      assert.equal(kindsOf('prune-withheld').length, 2,
        `both kinds were judged and withheld (journal: ${trace()})`);
      assert.equal(kindsOf('rebuild-applied').length, 0, 'the pass removed nothing itself');

      const seqBeforeBlock = h.live.seq;
      await h.dispatchRequest();
      const applied = kindsOf('rebuild-applied');
      assert.equal(applied.length, 1, `the block landed whole (journal: ${trace()})`);
      assert.equal(kindsOf('rebuild-refused').length, 0, 'nothing was refused');
      assert.equal(kindsOf('rebuild-withheld').length, 0, `no verdict was withheld (journal: ${trace()})`);
      assert.equal(applied[0]?.['removed'], 2,
        'one archive per judged unit: the argument row and the reasoning row');
      const recallIds = Array.isArray(applied[0]?.['recallIds'])
        ? applied[0]?.['recallIds'] as unknown[] : [];
      assert.equal(recallIds.length, 2, 'both removals are recallable');
      assert.ok(h.live.seq > seqBeforeBlock, 'the block appended rows');

      const removed = await h.removedBytes();
      assert.deepEqual([...removed], [ARGS_BYTES + REASONING_BYTES],
        `one block removed the arguments' ${ARGS_BYTES} bytes and the reasoning's ${REASONING_BYTES}`);

      const surfaceText = [...h.live.surface.nodes]
        .map((seq) => JSON.stringify(h.live.eventAt(seq))).join('\n');
      assert.ok(!surfaceText.includes('a'.repeat(560)), 'the arguments left the visible row');
      assert.ok(!surfaceText.includes(REASONING), 'the reasoning left the visible row');

      const durableAfter = h.durable();
      assert.deepEqual([...durableAfter], [], 'the two verdicts are applied, not withheld');
      console.log('[default-mount-handoff] the default export removed 2 ask-only units, '
        + `${ARGS_BYTES + REASONING_BYTES} bytes, in one rebuild`);
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-1373: a mount that passes its own hand-off map is unchanged',
  { timeout: 60_000 }, async () => {
    const own = new Map<string, RebuildHandoff>();
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      handoffs: own,
    });
    try {
      const kindsOf = (kind: string): readonly Record<string, unknown>[] =>
        h.journal().filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.journal().map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = own.get(h.live.id);
      assert.ok(entry !== undefined, 'the caller\'s own map is the one the pass filled');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
      const ids = entry.verdicts.map((verdict) => verdict.unitId);
      const durableBefore = h.durable();
      for (const id of ids) assert.ok(durableBefore.includes(id), `verdict ${id} is durable`);

      await h.dispatchRequest();
      assert.equal(kindsOf('rebuild-applied').length, 1, `the block landed whole (journal: ${trace()})`);
      assert.equal(kindsOf('rebuild-applied')[0]?.['removed'], 2, 'both units removed');
      assert.equal(own.has(h.live.id), false, 'the spent batch left the caller\'s map');
      const durableAfter = h.durable();
      for (const id of ids) assert.ok(!durableAfter.includes(id), `verdict ${id} is applied`);
      const removed = await h.removedBytes();
      assert.deepEqual([...removed], [ARGS_BYTES + REASONING_BYTES],
        'a supplied map plans the same block with the same bytes');
      console.log('[default-mount-handoff] a mount with its own map acted through that map');
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-1372 + ISSUE-1373: the built default export applies both verdicts and journals the pass',
  { timeout: 90_000 }, async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      built: true,
    });
    try {
      const kindsOf = (kind: string): readonly Record<string, unknown>[] =>
        h.journal().filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.journal().map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      assert.equal(h.llm.calls.length, 1, `the pass asked the model once (journal: ${trace()})`);
      const withheld = kindsOf('prune-withheld');
      assert.equal(withheld.length, 2, `both kinds were judged and withheld (journal: ${trace()})`);
      assert.deepEqual([...withheld.map((row) => row['unitKind'])].sort(),
        ['assistant-reasoning', 'tool-call-arguments'],
        'the two withheld rows are the argument row and the reasoning row');
      assert.equal(kindsOf('rebuild-applied').length, 0, 'the pass removed nothing itself');

      await h.dispatchRequest();
      const applied = kindsOf('rebuild-applied');
      assert.equal(applied.length, 1, `the block landed whole (journal: ${trace()})`);
      assert.equal(kindsOf('rebuild-refused').length, 0, 'nothing was refused');
      assert.equal(kindsOf('rebuild-withheld').length, 0, `no verdict was withheld (journal: ${trace()})`);
      assert.equal(applied[0]?.['removed'], 2, 'both judged units were removed in one rebuild');

      const removed = await h.removedBytes();
      assert.deepEqual([...removed], [ARGS_BYTES + REASONING_BYTES],
        `one block removed the arguments' ${ARGS_BYTES} bytes and the reasoning's ${REASONING_BYTES}`);

      const surfaceText = [...h.live.surface.nodes]
        .map((seq) => JSON.stringify(h.live.eventAt(seq))).join('\n');
      assert.ok(!surfaceText.includes('a'.repeat(560)), 'the arguments left the visible row');
      assert.ok(!surfaceText.includes(REASONING), 'the reasoning left the visible row');
      assert.deepEqual([...h.durable()], [], 'the two verdicts are applied, not withheld');

      const onDisk = h.journal();
      assert.ok(onDisk.length >= 3,
        `the journal file holds the pass's rows (saw ${onDisk.length}: ${trace()})`);
      const diskWithheld = onDisk.filter((record) => record.kind === 'prune-withheld');
      const diskApplied = onDisk.filter((record) => record.kind === 'rebuild-applied');
      assert.equal(diskWithheld.length, 2, 'the file holds one withheld row per judged kind');
      assert.equal(diskApplied.length, 1, 'the file holds the one applied row');
      assert.equal(diskApplied[0]?.['removed'], 2, 'the file\'s applied row names both removals');
      for (const row of diskWithheld) {
        assert.equal(row['sessionId'], h.live.id, 'each withheld row names its session');
        assert.equal(typeof row['round'], 'number', 'each withheld row names its pass round');
      }
      console.log('[default-mount-handoff] the built default export applied 2 verdicts, '
        + `${ARGS_BYTES + REASONING_BYTES} bytes, and its journal file holds ${onDisk.length} rows`);
    } finally {
      await h.dispose();
    }
  });

runSuite('test/default-mount-handoff.test.ts');
