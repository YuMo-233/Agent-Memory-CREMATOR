import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import type {
  DshLlmChunk, DshLlmStreamOptions, DshMountEvent, DshMountSession,
} from '../src/plugin.js';
import { createRacoonsMount, resolvePluginConfig, resolveStorage } from '../src/plugin.js';
import { ESTIMATE_MESSAGE } from './support/fake-session.js';

const ROUTE = { provider: 'p', model: 'm' };
const CARD_NAME = 'Cremating memory trash';

interface FakeSession extends DshMountSession {
  readonly log: DshMountEvent[];
  on(listener: (session: FakeSession, event: DshMountEvent) => void): () => void;
}

function fakeSession(id: string): FakeSession {
  const log: DshMountEvent[] = [];
  const surfaceNodes: number[] = [];
  const listeners = new Set<(session: FakeSession, event: DshMountEvent) => void>();
  const session: FakeSession = {
    id,
    get seq() { return log.length; },
    get surface() { return { nodes: surfaceNodes, contentGeneration: log.length }; },
    get log() { return log; },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage: (event: unknown) =>
      (event as { data?: { message?: unknown } } | undefined)?.data?.message,
    append(type: string, data: unknown, options: Record<string, unknown> = {}) {
      const seq = log.length;
      const surfaceOp = options['surfaceOp'];
      if (surfaceOp === 'append') surfaceNodes.push(seq);
      else if (surfaceOp !== undefined) {
        const op = surfaceOp as { startSeq: number; endSeq: number };
        const start = surfaceNodes.indexOf(op.startSeq);
        const end = surfaceNodes.indexOf(op.endSeq);
        if (start < 0 || end < 0) throw new Error('surface replace out of range');
        surfaceNodes.splice(start, end - start + 1, seq);
      }
      const event: DshMountEvent = Object.freeze({
        type, seq, data: Object.freeze(structuredClone(data)),
        ...surfaceOp === undefined ? {} : { surfaceOp },
      });
      log.push(event);
      for (const listener of listeners) listener(session, event);
      return event;
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

function answerChunks(text: string): DshLlmChunk[] {
  return [
    { type: 'text-delta', index: 0, text: text.slice(0, 5) },
    { type: 'text-delta', index: 0, text: text.slice(5) },
    { type: 'finish', reason: 'stop' },
  ];
}

interface FakeLlm {
  readonly calls: DshLlmStreamOptions[];
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk>;
}

function fakeLlm(chunks: readonly DshLlmChunk[], onCall?: () => void): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      onCall?.();
      return (async function* emit() { for (const chunk of chunks) yield chunk; })();
    },
  };
}

function deadStreamLlm(): FakeLlm {
  const calls: DshLlmStreamOptions[] = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* boom(): AsyncGenerator<DshLlmChunk> {
        throw new Error('socket reset');
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
}

function landResult(session: FakeSession, body: string): void {
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('system/message', { turn: 1, step: 1,
    message: { role: 'system', content: [{ type: 'text', text: 'sys' }],
      source: { kind: 'system-prompt' }, id: 'sys-1' } }, { surfaceOp: 'append' });
  session.append('user/message', { content: [{ type: 'text', text: 'read big.txt' }],
    source: { kind: 'user' }, role: 'user', id: 'user-1' }, { surfaceOp: 'append' });
  const callSeq = session.append('tool/call', { turn: 1, step: 1, callId: 'c1',
    name: 'read', arguments: JSON.stringify({ file_path: 'big.txt' }) }).seq;
  session.append('assistant/message', { turn: 1, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'tool-call', id: 'c1', name: 'read',
        arguments: JSON.stringify({ file_path: 'big.txt' }) }], id: 'asst-c1' } },
  { surfaceOp: 'append' });
  session.append('tool/result', { turn: 1, step: 1,
    message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1',
      content: [{ type: 'text', text: body }], isError: false, id: 'result-c1' } },
  { surfaceOp: 'append', sourceEventSeqs: [callSeq] });
  session.append('step/end', { turn: 1, step: 1 });
}

const MAIN_WIRE = {
  system: 'MAIN SYSTEM PROMPT',
  tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read big.txt' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }] },
  ],
};

const BODY = `${Array.from({ length: 40 }, (_, index) =>
  `BODY-${String(index + 1)} ${'x'.repeat(24)}`).join('\n')}\n`;

function cardPair(session: FakeSession): { run: DshMountEvent; done: DshMountEvent } {
  const runs = session.log.filter(event => event.type === 'command/run');
  const dones = session.log.filter(event => event.type === 'command/done');
  assert.equal(runs.length, 1, 'exactly one command/run');
  assert.equal(dones.length, 1, 'exactly one command/done');
  const run = runs[0] as DshMountEvent, done = dones[0] as DshMountEvent;
  const runData = run.data as { commandId?: string; name?: string };
  const doneData = done.data as { commandId?: string; kind?: string; text?: string };
  assert.equal(runData.name, CARD_NAME, 'the card carries the custom title');
  assert.equal(typeof runData.commandId, 'string', 'the run mints a pairing id');
  assert.equal(doneData.commandId, runData.commandId, 'done pairs by commandId');
  assert.ok(doneData.kind === 'success' || doneData.kind === 'error', 'done names a kind');
  assert.equal(typeof doneData.text, 'string', 'done carries a text');
  return { run, done };
}

function assertLogOnly(session: FakeSession, pair: { run: DshMountEvent; done: DshMountEvent }): void {
  for (const event of [pair.run, pair.done]) {
    assert.equal(event.surfaceOp, undefined, `${event.type} carries no surface op`);
    assert.equal((session.surface?.nodes ?? []).includes(event.seq), false,
      `${event.type} is not a surface node`);
  }
}

test('ISSUE-404: a prune pass with zero ask rows says no ask was sent', async () => {
  const session = fakeSession('session-card-prune-empty');
  const llm = fakeLlm(answerChunks('{"1":{"forgetall":true,"summary":"an old copy"}}'));
  const mount = createRacoonsMount({
    config: resolvePluginConfig({ barBytes: 1 << 20, capBytes: 1 << 20,
      episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000 }),
    storage: resolveStorage(undefined), journal: () => {},
    llm: llm as never, judgeRoute: ROUTE,
  });
  try {
    landResult(session, BODY);
    mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
      model: ROUTE.model, ...MAIN_WIRE,
      messages: [...MAIN_WIRE.messages,
        { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
    for (const event of session.log) mount.observe(session, event);
    const outcome = await mount.runPrune(session);
    assert.equal(outcome?.plan.askRows.length, 0, 'the pass had nothing to ask');
    assert.equal(llm.calls.length, 0, 'no model call was made');
    const pair = cardPair(session);
    const done = pair.done.data as { kind: string; text: string };
    assert.equal(done.kind, 'success', 'the pass did run');
    assert.equal(done.text, 'cremation pass: no ask was sent; nothing removed',
      'the card names the truth and its removal result');
  } finally {
    await mount.close();
  }
});

test('the bulk prune pass rides the same card, and closes it on a dead stream', async () => {
  const scenarios = [
    { name: 'answered pass', id: 'session-card-prune',
      llm: fakeLlm(answerChunks('{"1":{"forgetall":true,"summary":"an old copy"}}')), kind: 'success' },
    { name: 'dead stream', id: 'session-card-prune-dead',
      llm: deadStreamLlm(), kind: 'error' },
  ];
  for (const scenario of scenarios) {
    const session = fakeSession(scenario.id);
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
        episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000 }),
      storage: resolveStorage(undefined), journal: () => {},
      llm: scenario.llm as never, judgeRoute: ROUTE, estimateMessage: ESTIMATE_MESSAGE,
    });
    try {
      landResult(session, BODY);
      mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
        model: ROUTE.model, ...MAIN_WIRE,
        messages: [...MAIN_WIRE.messages,
          { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
      for (const event of session.log) mount.observe(session, event);
      const outcome = await mount.runPrune(session);
      assert.ok(outcome !== null, `${scenario.name}: the pass ran`);
      assert.ok(scenario.llm.calls.length >= 1, `${scenario.name}: the ask left the seam`);
      const pair = cardPair(session);
      const done = pair.done.data as { kind: string; text: string };
      assert.equal(done.kind, scenario.kind,
        `${scenario.name}: the card settles ${scenario.kind}`);
      if (scenario.kind === 'success') {
        assert.match(done.text, /^cremation ask settled; 1 result removed, \d+ bytes removed$/u,
          `${scenario.name}: the card carries its removal result`);
      } else {
        assert.equal(done.text, 'the model left rows undecided; nothing removed',
          `${scenario.name}: the card carries the failed status and no removals`);
      }
      assertLogOnly(session, pair);
    } finally {
      await mount.close();
    }
  }
});

test('an ask that forgets nothing still closes with nothing removed', async () => {
  const scenarios = [
    { name: 'whole-row keeplines', id: 'session-card-prune-keep-lines',
      config: {}, answer: '{"1":{"keeplines":[[1,640]],"summary":""}}' },
    { name: 'keepall in the 3-option grammar', id: 'session-card-prune-keepall',
      config: { pruneAskGrammar: '3option' as const }, answer: '{"1":{"keepall":true}}' },
  ];
  for (const scenario of scenarios) {
    const session = fakeSession(scenario.id);
    const llm = fakeLlm(answerChunks(scenario.answer));
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
        episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000, ...scenario.config }),
      storage: resolveStorage(undefined), journal: () => {},
      llm: llm as never, judgeRoute: ROUTE, estimateMessage: ESTIMATE_MESSAGE,
    });
    try {
      landResult(session, BODY);
      mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
        model: ROUTE.model, ...MAIN_WIRE,
        messages: [...MAIN_WIRE.messages,
          { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
      for (const event of session.log) mount.observe(session, event);
      const outcome = await mount.runPrune(session);
      assert.ok(outcome !== null, `${scenario.name}: the pass ran`);
      assert.equal(outcome.application?.removals.length ?? 0, 0,
        `${scenario.name}: the model kept everything`);
      assert.equal(llm.calls.length, 1, `${scenario.name}: the ask was made`);
      const done = cardPair(session).done.data as { kind: string; text: string };
      assert.equal(done.kind, 'success', `${scenario.name}: the ask settled`);
      assert.equal(done.text, 'cremation ask settled; nothing removed',
        `${scenario.name}: the card says nothing was removed`);
    } finally {
      await mount.close();
    }
  }
});

test('ISSUE-429: a throwing command/run is journaled and the prune pass still runs and settles',
  async () => {
    const session = fakeSession('session-card-open-throws');
    const journal: { readonly kind: string; readonly [field: string]: unknown }[] = [];
    const llm = fakeLlm(answerChunks('{"1":{"forgetall":true,"summary":"an old copy"}}'));
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
        episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000 }),
      storage: resolveStorage(undefined), journal: record => journal.push(record),
      llm: llm as never, judgeRoute: ROUTE,
      warn: () => { throw new Error('warn sink exploded'); },
    });
    try {
      const realAppend = session.append;
      session.append = (type: string, data: unknown, options: Record<string, unknown> = {}) => {
        if (type === 'command/run') throw new Error('the card seam is down');
        return realAppend(type, data, options);
      };
      landResult(session, BODY);
      mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
        model: ROUTE.model, ...MAIN_WIRE,
        messages: [...MAIN_WIRE.messages,
          { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
      for (const event of session.log) mount.observe(session, event);
      const outcome = await mount.runPrune(session);
      assert.ok(outcome !== null, 'the pass ran');
      assert.ok(llm.calls.length >= 1, 'the ask still left the seam');
      const cardErrors = journal.filter(line => line.kind === 'ask-card-error');
      assert.equal(cardErrors.length, 1, 'the failed open is one named line');
      assert.equal(cardErrors[0]?.['phase'], 'open', 'the line names the open phase');
      assert.match(String(cardErrors[0]?.['message']), /card seam is down/u,
        'the seam\'s own message rides the line');
      assert.equal(session.log.some(event => event.type === 'command/run'), false,
        'the failed open wrote no card');
      assert.equal(session.log.some(event => event.type === 'command/done'), false,
        'nothing to close: no done is written');
    } finally {
      await mount.close();
    }
  });

test('ISSUE-429: a throwing command/done is journaled and cannot replace the pass outcome',
  async () => {
    const session = fakeSession('session-card-close-throws');
    const journal: { readonly kind: string; readonly [field: string]: unknown }[] = [];
    const llm = fakeLlm(answerChunks('{"1":{"forgetall":true,"summary":"an old copy"}}'));
    const mount = createRacoonsMount({
      config: resolvePluginConfig({ barBytes: 64, capBytes: 1 << 20,
        episodeNoNewPathSteps: null, contextWindowTokens: 1_000_000 }),
      storage: resolveStorage(undefined), journal: record => journal.push(record),
      llm: llm as never, judgeRoute: ROUTE,
      warn: () => { throw new Error('warn sink exploded'); },
    });
    try {
      const attempted: string[] = [];
      const realAppend = session.append;
      session.append = (type: string, data: unknown, options: Record<string, unknown> = {}) => {
        attempted.push(type);
        if (type === 'command/done') throw new Error('the close seam is down');
        return realAppend(type, data, options);
      };
      landResult(session, BODY);
      mount.observeWire({ sessionId: session.id, provider: ROUTE.provider,
        model: ROUTE.model, ...MAIN_WIRE,
        messages: [...MAIN_WIRE.messages,
          { role: 'tool', content: [{ type: 'text', text: BODY }] }] });
      for (const event of session.log) mount.observe(session, event);
      const outcome = await mount.runPrune(session);
      assert.ok(outcome !== null, 'the pass ran');
      assert.equal(session.log.filter(event => event.type === 'command/run').length, 1,
        'the card opened');
      assert.equal(session.log.some(event => event.type === 'command/done'), false,
        'the failed close wrote no done');
      const cardErrors = journal.filter(line => line.kind === 'ask-card-error');
      assert.equal(cardErrors.length, 1,
        `the failed close is one named line: ${JSON.stringify(journal.map(line => line.kind))}`
        + ` attempted=${JSON.stringify(attempted)}`);
      assert.equal(cardErrors[0]?.['phase'], 'close', 'the line names the close phase');
      assert.match(String(cardErrors[0]?.['message']), /close seam is down/u,
        'the seam\'s own message rides the line');
    } finally {
      await mount.close();
    }
  });

runSuite("test/ask-card.test.ts");

