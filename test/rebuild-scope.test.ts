import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { DshLlmChunk, DshLlmStreamOptions } from '../src/plugin.js';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { readWithheldUnitIds } from '../src/prune-round-store.js';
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

interface HarnessOptions {
  readonly config?: Record<string, unknown>;
  readonly answer: string;
  readonly route?: string;
  readonly rebuildHostBase?: string;
}

async function harness(options: HarnessOptions): Promise<{
  live: RebuildTestSession;
  sink: RacoonsJournalRecord[];
  handoffs: Map<string, RebuildHandoff>;
  llm: ReturnType<typeof fakeLlm>;
  durable: () => readonly string[];
  dispatchPreStep: Dispatch;
  dispatchRequest: Dispatch;
  a1Seq: number;
  a2Seq: number;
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

  const home = mkdtempSync(join(tmpdir(), 'dsh-rebuild-scope-'));
  process.env.DSH_HOME = home;
  const crematorRoot = join(home, 'storages', 'cremator');
  const disposes: (() => Promise<void> | void)[] = [];
  const ctx = new Context();
  const { sessions: store, live } = await openDshSession<RebuildTestSession>(ctx, {
    id: 'rebuild-scope-session', cwd: join(home, 'work'), packages: tree.packages,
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
  const seed = { provider: options.route ?? ROUTE.provider, model: ROUTE.model };
  const dispatchPreStep: Dispatch = () => (ctx as WaterfallContext).waterfall(
    scopeTarget(agent, agent), 'agent/pre-step',
    { agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }));
  const dispatchRequest: Dispatch = () => (ctx as WaterfallContext).waterfall(
    scopeTarget(agent, agent), 'agent/request',
    { agent, turn: 2, step: 1, signal: new AbortController().signal },
    () => Promise.resolve(seed));

  const sink: RacoonsJournalRecord[] = [];
  const handoffs = new Map<string, RebuildHandoff>();
  const llm = fakeLlm(options.answer);
  const ctxLike = Object.create(ctx) as DshMountContext;
  (ctxLike as unknown as { llm?: unknown }).llm = llm;
  (ctxLike as unknown as { effect: unknown }).effect =
    (register: () => unknown): unknown => {
      const result = register();
      if (typeof result === 'function') disposes.push(result as () => Promise<void> | void);
      return result;
    };
  await createRacoonsPlugin({
    storage: { root: crematorRoot },
    journal: (record) => { sink.push(record); },
    rebuildHostBase: options.rebuildHostBase ?? tree.packages,
    rebuildHandoffs: handoffs,
    judgeRoute: ROUTE,
    config: { contextWindowTokens: 400_000, pruneThresholdTokens: 1,
      episodeNoNewPathSteps: null,
      ...options.config },
  }).apply(ctxLike, {});

  await (ctx as WaterfallContext).waterfall(scopeTarget(agent, agent), 'llm/stream',
    { sessionId: live.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read_file', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read src/a.ts' }] }] },
    () => (async function* drain() {  })());

  const durableRoot = resolveStorage({ root: crematorRoot }, undefined).root ?? crematorRoot;
  const durable = (): readonly string[] =>
    readWithheldUnitIds(resolveSessionStorage(durableRoot, live.id));

  return {
    live, sink, handoffs, llm, durable, dispatchPreStep, dispatchRequest,
    a1Seq: a1.seq, a2Seq: a2.seq,
    dispose: async () => {
      for (const dispose of disposes.reverse()) await dispose();
      await store.flush(live);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function fakeReadersTree(root: string): string {
  const scope = join(root, 'node_modules', '@deepseek-ai');
  const format = join(scope, 'dsh-session-format-v3-to-v4');
  const session = join(scope, 'dsh-session');
  mkdirSync(format, { recursive: true });
  mkdirSync(session, { recursive: true });
  writeFileSync(join(format, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session-format-v3-to-v4', version: '0.0.0', main: 'index.js' }));
  writeFileSync(join(format, 'index.js'),
    'module.exports.assertV4RowAdmission = () => undefined;\n'
    + 'module.exports.assertReleasedV4Relationships = () => undefined;\n');
  writeFileSync(join(session, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session', version: '0.0.0', main: 'index.js' }));
  writeFileSync(join(session, 'index.js'),
    "module.exports.KNOWN_SESSION_EVENT_TYPES = new Set(['user/message']);\n");
  return join(root, 'entry.mjs');
}

test('rebuild-scope: the expanded pass hands both kinds to the listener, the default scope hands none', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      config: { pruneAskScope: 'expanded' },
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];

      const seqBeforePass = h.live.seq;
      const surfaceBefore = [...h.live.surface.nodes];
      await h.dispatchPreStep();
      const appended = [seqBeforePass, h.live.seq - 1].map((seq) =>
        h.live.eventAt(seq)).map((event) => event?.type);
      assert.deepEqual(appended, ['command/run', 'command/done'],
        'the record-only pass appended only its ask card');
      assert.deepEqual([...h.live.surface.nodes], surfaceBefore, 'the surface stood still');
      const withheldLines = kindsOf(h.sink, 'prune-withheld');
      assert.equal(withheldLines.length, 2, `both kinds were judged and withheld (plan: ${
        JSON.stringify(h.sink.find((record) => record.kind === 'prune-plan'))} recorded: ${
        JSON.stringify(h.sink.find((record) => record.kind === 'prune-recorded'))})`);
      const rebuildLines = h.sink.filter((record) => record.kind.startsWith('rebuild-'));
      assert.equal(rebuildLines.length, 0, 'the pass wrote no rebuild line');
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
      const argsVerdict = entry.verdicts.find((verdict) =>
        verdict.kind === 'tool-call-arguments');
      const reasonVerdict = entry.verdicts.find((verdict) =>
        verdict.kind === 'assistant-reasoning');
      assert.ok(argsVerdict !== undefined && reasonVerdict !== undefined,
        'one verdict on each of the two kinds');
      assert.equal(argsVerdict.action, 'forgetall');
      assert.equal(reasonVerdict.action, 'forgetall');
      assert.equal(argsVerdict.nodeSeq, h.a1Seq, 'the arguments verdict names its parent message');
      assert.equal(reasonVerdict.nodeSeq, h.a2Seq, 'the reasoning verdict names its parent message');
      assert.equal(argsVerdict.digest, sha256Sync(toBytes(ARGS)), 'the judged arguments bytes');
      assert.equal(reasonVerdict.digest, sha256Sync(toBytes(REASONING)), 'the judged reasoning bytes');
      const argsUnit = entry.removedUnits.get(argsVerdict.unitId);
      assert.ok(argsUnit !== undefined, 'the arguments verdict carries its judged facts');
      assert.ok(argsUnit.kind === 'tool-call-arguments');
      assert.equal(argsUnit.callId, 'call_1');
      assert.equal(argsUnit.callOrdinal, 1, 'the call number the ask table showed');
      assert.equal(argsUnit.toolName, 'read_file');
      assert.deepEqual(toBytes(ARGS), argsUnit.bytes);
      const reasonUnit = entry.removedUnits.get(reasonVerdict.unitId);
      assert.ok(reasonUnit !== undefined, 'the reasoning verdict carries its judged facts');
      assert.ok(reasonUnit.kind === 'assistant-reasoning');
      assert.deepEqual([...reasonUnit.blockOrdinals], [0]);
      assert.equal(reasonUnit.turnOrdinal, 1);
      assert.equal(reasonUnit.stepOrdinal, 2);
      const durableIds = h.durable();
      assert.ok(durableIds.includes(argsVerdict.unitId), 'the arguments id is durable');
      assert.ok(durableIds.includes(reasonVerdict.unitId), 'the reasoning id is durable');
      const argsId = argsVerdict.unitId;
      const reasonId = reasonVerdict.unitId;
      console.log('[rebuild-scope-handoff] the pass handed one forgetall per kind to the listener');

      h.live.append('user/message', {
        role: 'user', id: 'user-shadow', source: { kind: 'user' },
        content: [{ type: 'text', text: 'the reasoning node stands behind this one' }],
      }, { surfaceOp: { op: 'replace', startSeq: h.a2Seq, endSeq: h.a2Seq },
        sourceEventSeqs: [h.a2Seq] });
      const seqBeforeBlock = h.live.seq;
      await h.dispatchRequest();
      const applied = kindsOf(h.sink, 'rebuild-applied');
      assert.equal(applied.length, 1, `the block landed whole (sink: ${
        h.sink.map((record) => `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ')})`);
      assert.equal(kindsOf(h.sink, 'rebuild-no-plan').length, 0,
        'a pass with a forgetall planned a block: no no-plan row is written');
      assert.ok(h.live.seq > seqBeforeBlock, 'the block appended rows');
      const rebuildWithheld = kindsOf(h.sink, 'rebuild-withheld');
      assert.equal(rebuildWithheld.length, 1, 'one verdict the block leaves out');
      assert.equal(rebuildWithheld[0]?.['unitId'], reasonId);
      assert.equal(rebuildWithheld[0]?.['reason'], 'no-longer-visible');
      const durableAfter = h.durable();
      assert.ok(!durableAfter.includes(argsId),
        'the applied verdict left the durable withheld list');
      assert.ok(durableAfter.includes(reasonId), 'the reasoning verdict stays withheld');
      assert.equal(h.handoffs.has(h.live.id), false,
        'the spent batch left the hand-off map');
      console.log('[rebuild-scope-handoff] one dispatch applied the arguments verdict; the reasoning verdict stays withheld');
    } finally {
      await h.dispose();
    }
  });

test('rebuild-scope: single-tier results scope hands nothing to the listener', { timeout: 30_000 },
  async () => {
    const h = await harness({ answer: '{}', config: { tieredCompaction: false } });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      await h.dispatchPreStep();
      assert.equal(kindsOf(h.sink, 'prune-withheld').length, 0,
        'the default scope judges no scope kind');
      assert.equal(h.llm.calls.length, 0, 'a pass with nothing to ask makes no model call');
      assert.equal(h.handoffs.has(h.live.id), false, 'no hand-off entry under the default scope');
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-1246: a reasoning verdict is applied on the base profile\'s default route', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      config: { pruneAskScope: 'expanded' },
      route: 'deepseek-official',
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.sink.map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
      const argsId = entry.verdicts.find((verdict) =>
        verdict.kind === 'tool-call-arguments')?.unitId;
      const reasonId = entry.verdicts.find((verdict) =>
        verdict.kind === 'assistant-reasoning')?.unitId;
      const durableBefore = h.durable();
      assert.ok(argsId !== undefined && durableBefore.includes(argsId),
        'the arguments id is durable');
      assert.ok(reasonId !== undefined && durableBefore.includes(reasonId),
        'the reasoning id is durable');

      await h.dispatchRequest();
      assert.equal(kindsOf(h.sink, 'rebuild-withheld').length, 0,
        `no verdict is withheld for the route (journal: ${trace()})`);
      assert.equal(kindsOf(h.sink, 'rebuild-applied').length, 1, `the block landed whole (journal: ${
        trace()})`);
      const durableAfter = h.durable();
      assert.ok(!durableAfter.includes(argsId),
        'the removed arguments verdict left the durable withheld list');
      assert.ok(!durableAfter.includes(reasonId),
        'the removed reasoning verdict left the durable withheld list');
    } finally {
      await h.dispose();
    }
  });

const FINAL_REASONS: readonly string[] =
  ['unsupported-node', 'boundary-is-node-0', 'boundary-unbalanced'];

test('ISSUE-843: a verdict refused for good is journaled once and leaves the batch', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      config: { pruneAskScope: 'expanded' },
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.sink.map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
      const ids = entry.verdicts.map((verdict) => verdict.unitId);
      const durableBefore = h.durable();
      for (const id of ids) {
        assert.ok(durableBefore.includes(id),
          `the pass put verdict ${id} on the durable withheld list`);
      }

      h.live.append('tool/ptc-dispatch', {
        rootCallId: 'call_1', parentCallId: 'call_1', subCallId: 'call_1',
        name: 'read_file', isError: false,
      });

      await h.dispatchRequest();
      const refusedAfterFirst = kindsOf(h.sink, 'rebuild-refused').length;
      await h.dispatchRequest();
      const refused = kindsOf(h.sink, 'rebuild-refused');
      assert.deepEqual([refusedAfterFirst, refused.length], [1, 1],
        `one refusal line, and the second request wrote none (journal: ${
          trace()}; batch kept: ${String(h.handoffs.has(h.live.id))})`);
      assert.equal(refused[0]?.['reason'], 'unsupported-node',
        'the refusal names the final reason');
      const withheldForGood = kindsOf(h.sink, 'rebuild-withheld')
        .filter((line) => line['reason'] === 'unsupported-node');
      assert.deepEqual(withheldForGood.map((line) => String(line['unitId'])).sort(), [...ids].sort(),
        `one withheld line per verdict that was in the batch (journal: ${trace()})`);
      assert.equal(h.handoffs.has(h.live.id), false,
        'the final refusal spent the batch: its entry left the hand-off map');
      const durableAfter = h.durable();
      for (const id of ids) {
        assert.ok(durableAfter.includes(id),
          `verdict ${id} stays on the durable withheld list: withheld, not forgotten`);
      }
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-843: a refusal that can clear keeps the batch', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      config: { pruneAskScope: 'expanded' },
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.sink.map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');

      h.live.append('compaction/start', { turn: 2 });
      await h.dispatchRequest();
      const refused = kindsOf(h.sink, 'rebuild-refused');
      assert.equal(refused.length, 1, `the refusal is journaled (journal: ${trace()})`);
      assert.equal(refused[0]?.['reason'], 'native-compaction-open',
        'the refusal names the open compaction');
      const withheldForGood = kindsOf(h.sink, 'rebuild-withheld')
        .filter((line) => FINAL_REASONS.includes(String(line['reason'])));
      assert.deepEqual(withheldForGood, [],
        `a refusal that can clear withholds no verdict for good (journal: ${trace()})`);
      assert.equal(h.handoffs.has(h.live.id), true,
        'the batch stays in the hand-off map for the next request');
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-858: a precheck refusal that cannot clear spends the batch instead of re-planning it', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
        + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
      config: { pruneAskScope: 'expanded' },
      rebuildHostBase: join(tmpdir(), 'cremator-no-such-host-tree'),
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.sink.map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
      const ids = entry.verdicts.map((verdict) => verdict.unitId);

      const seqBeforeRequest = h.live.seq;
      await h.dispatchRequest();
      assert.equal(h.live.seq, seqBeforeRequest, 'the refused block appends nothing');
      const refused = kindsOf(h.sink, 'rebuild-refused');
      assert.equal(refused.length, 1, `one refusal line (journal: ${trace()})`);
      assert.equal(refused[0]?.['reason'], 'precheck-unavailable',
        'the refusal names the pre-check');
      const spent = kindsOf(h.sink, 'rebuild-withheld')
        .filter((line) => line['reason'] === 'precheck-unavailable');
      assert.deepEqual(spent.map((line) => String(line['unitId'])).sort(), [...ids].sort(),
        `one withheld line per verdict under the refusal's code (journal: ${trace()})`);
      assert.equal(h.handoffs.has(h.live.id), false,
        'the final refusal spent the batch: its entry left the hand-off map');
      const durableAfter = h.durable();
      for (const id of ids) {
        assert.ok(durableAfter.includes(id),
          `verdict ${id} stays on the durable withheld list: withheld, not forgotten`);
      }

      await h.dispatchRequest();
      assert.equal(kindsOf(h.sink, 'rebuild-refused').length, 1,
        `the next request does not re-plan the spent batch (journal: ${trace()})`);
      assert.equal(h.live.seq, seqBeforeRequest, 'the second request appends nothing');
    } finally {
      await h.dispose();
    }
  });

test('ISSUE-1066: a row type the host vocabulary lacks spends the batch and does not re-refuse', {
    timeout: 30_000,
  },
  async () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'cremator-fake-readers-'));
    try {
      const h = await harness({
        answer: '{"1":{"forgetall":true,"summary":"stale arguments"}}\n'
          + '{"2":{"forgetall":true,"summary":"private reasoning"}}',
        config: { pruneAskScope: 'expanded' },
        rebuildHostBase: fakeReadersTree(fakeRoot),
      });
      try {
        const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
          readonly Record<string, unknown>[] =>
          records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
        const trace = (): string => h.sink.map((record) =>
          `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

        await h.dispatchPreStep();
        const entry = h.handoffs.get(h.live.id);
        assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
        assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind');
        const ids = entry.verdicts.map((verdict) => verdict.unitId);

        const seqBeforeRequest = h.live.seq;
        await h.dispatchRequest();
        assert.equal(h.live.seq, seqBeforeRequest, 'the refused block appends nothing');
        const refused = kindsOf(h.sink, 'rebuild-refused');
        assert.equal(refused.length, 1, `one refusal line (journal: ${trace()})`);
        const reason = String(refused[0]?.['reason']);
        assert.match(reason, /^event type .+ is not in the host's known event types$/,
          'the refusal names the offending row type');
        const spent = kindsOf(h.sink, 'rebuild-withheld')
          .filter((line) => line['reason'] === reason);
        assert.deepEqual(spent.map((line) => String(line['unitId'])).sort(), [...ids].sort(),
          `one withheld line per verdict under the refusal's code (journal: ${trace()})`);
        assert.equal(h.handoffs.has(h.live.id), false,
          'the final refusal spent the batch: its entry left the hand-off map');

        await h.dispatchRequest();
        assert.equal(kindsOf(h.sink, 'rebuild-refused').length, 1,
          `the next request does not re-plan the spent batch (journal: ${trace()})`);
        assert.equal(h.live.seq, seqBeforeRequest, 'the second request appends nothing');
      } finally {
        await h.dispose();
      }
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
    }
  });

test('ISSUE-1282: a pass whose answers all keep writes rebuild-no-plan and no applied row', {
    timeout: 30_000,
  },
  async () => {
    const h = await harness({
      answer: '{"1":{"keeplines":[[1,1]],"summary":"None"}}\n'
        + '{"2":{"keeplines":[[1,1]],"summary":"None"}}',
      config: { pruneAskScope: 'expanded' },
    });
    try {
      const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
        readonly Record<string, unknown>[] =>
        records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
      const trace = (): string => h.sink.map((record) =>
        `${record.kind}:${String((record as Record<string, unknown>)['reason'] ?? '')}`).join(', ');

      await h.dispatchPreStep();
      const entry = h.handoffs.get(h.live.id);
      assert.ok(entry !== undefined, 'the hand-off entry exists after the pass');
      assert.equal(entry.verdicts.length, 2, 'one pending verdict per kind, both keeps');
      const ids = entry.verdicts.map((verdict) => verdict.unitId);

      const seqBeforeRequest = h.live.seq;
      await h.dispatchRequest();
      assert.equal(h.live.seq, seqBeforeRequest, 'a no-plan outcome appends nothing');
      const noPlan = kindsOf(h.sink, 'rebuild-no-plan');
      assert.equal(noPlan.length, 1, `one no-plan row (journal: ${trace()})`);
      const row = noPlan[0] ?? {};
      assert.equal(row['sessionId'], h.live.id, 'the row names the session');
      assert.equal(row['turn'], 2, 'the row names the turn');
      assert.equal(row['step'], 1, 'the row names the step');
      assert.equal(row['withheld'], 2, 'the withheld lines this firing already wrote');
      const kinds = Array.isArray(row['kinds']) ? (row['kinds'] as unknown[]).map(String) : [];
      assert.deepEqual([...kinds].sort(), ['assistant-reasoning', 'tool-call-arguments'],
        `the row names the unit kinds that left no plan (journal: ${trace()})`);
      assert.equal(kindsOf(h.sink, 'rebuild-withheld').length, 2,
        'one withheld line per kept unit, as before');
      assert.equal(kindsOf(h.sink, 'rebuild-applied').length, 0,
        `no block landed, so no applied row is claimed (journal: ${trace()})`);
      assert.equal(kindsOf(h.sink, 'rebuild-refused').length, 0, 'nothing was refused');

      const durableAfter = h.durable();
      for (const id of ids) {
        assert.ok(durableAfter.includes(id),
          `verdict ${id} stays on the durable withheld list: withheld, not forgotten`);
      }
      assert.equal(h.handoffs.has(h.live.id), false,
        'the no-plan outcome spent the batch: its entry left the hand-off map');
      console.log('[rebuild-no-plan] a keeps-only pass named itself and wrote no applied row');
    } finally {
      await h.dispose();
    }
  });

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

runSuite("test/rebuild-scope.test.ts");
